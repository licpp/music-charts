import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { validateProtocolPayload } from '@bilimusic/plugin-sdk/contract'
import type { Sdk } from '@bilimusic/plugin-sdk'
import { chartSource, contentRow, installContent } from '../src/content'
import { artistProfile } from '../src/artistProfiles'
import { openCharts } from '../src/open'
import { listPlayback } from '../src/list-playback'
import seed from '../src/generated/artist-index.json'
import type { PagedIndex } from '../src/paged-feed'
import type { Row } from '../src/snapshot'

const artist = 'artist-' + 'a'.repeat(24)
const makeRow = (index: number): Row => ({
  id: 'same-recording',
  title: '同一录音',
  rank: index + 1,
  artists: [{ id: artist, name: '表演者' }],
})
const rows = Array.from({ length: 51 }, (_, i) => ({ ...makeRow(i), ...(i >= 49 && { tiedRank: 50 }) }))

function index() {
  const data = structuredClone(seed) as PagedIndex
  data.charts.mandarin.count = 758
  const page = vi.fn(async (_issue: PagedIndex, _key: string, offset: number) =>
    Array.from({ length: Math.min(40, 758 - offset) }, (_, i) => makeRow(offset + i)),
  )
  const source = chartSource({ issue: async () => data, page, top: async () => ({ rows, sources: [] }) })
  const prefix = source.remember(data)
  return { source, page, chart: prefix + ':chart:mandarin', top: prefix + ':artist:' + artist }
}

describe('standard and webview chart content', () => {
  it.each([false, true])('uses only the return control supported by the host (navigation=%s)', async navigation => {
    const data = structuredClone(seed) as PagedIndex
    const artist = {
      id: 'artist-b0d649d96e706a834bf215ca',
      title: '孙燕姿',
      rank: 1,
      artworkUrl: 'https://p2.music.126.net/test/1.jpg?param=300y300',
    }
    const open = vi.fn()
    const handle = vi.fn()
    const referenceArtwork = vi.fn().mockResolvedValue('portrait')
    const sdk = {
      host: { getInfo: async () => ({ protocols: {
        'standard-ui': 1,
        'player.queue-entries': 1,
        ...(navigation && { 'standard-navigation': 1 }),
      } }) },
      extensions: { provide: vi.fn() },
      views: { open, handle, referenceArtwork },
    } as unknown as Sdk
    const source = installContent(sdk, {
      issue: async () => data,
      page: async () => [artist],
      top: async () => undefined,
    })
    await openCharts(sdk)
    const issue = source.remember(data)
    const board = { issue, tab: 'artists', ...(navigation && { navigation }) }
    expect(open).toHaveBeenCalledWith('board', board)
    const { select } = handle.mock.calls[0][1]
    const input = { issue, tab: 'artists', artist: artist.id }
    await expect(select(input, 'page1')).rejects.toThrow('未知歌手')
    const list = await source.browse({ directory: issue + ':chart:artists', limit: 1 })
    const thumbnail = 'https://p2.music.126.net/test/1.jpg?param=160y160'
    expect(list.items[0].artworkUrls).toEqual([thumbnail])
    const detail = { ...board, title: artist.title, artist: artist.id }
    if (navigation) {
      const state = await select(input, 'page1')
      expect(state).toEqual({ ...detail, avatar: 'portrait', bio: expect.stringContaining('新加坡') })
      expect(artistProfile(artist.id, '另一个名字')).toBeUndefined()
      expect(artistProfile('other', artist.title)).toBeUndefined()
      expect(await select(input, 'page1')).toEqual(state)
      expect(referenceArtwork).toHaveBeenCalledTimes(1)
      expect(referenceArtwork).toHaveBeenCalledWith({ url: artist.artworkUrl })
      referenceArtwork.mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce('small')
      expect(await select(input, 'page2')).toEqual({ ...detail, bio: state.bio, avatar: 'small' })
      expect(referenceArtwork).toHaveBeenLastCalledWith({ url: thumbnail })
      referenceArtwork.mockRejectedValue(new Error('unavailable'))
      expect(await select(input, 'page3')).toEqual({ ...detail, bio: state.bio })
    } else {
      expect(await select(input, 'page1')).toEqual(detail)
      expect(referenceArtwork).not.toHaveBeenCalled()
    }
    expect(await select({ issue, tab: 'artists' }, 'page1')).toEqual(board)
  })
  it('resumes the previous browsing position on reopen and preserves the selected tab across issue updates', async () => {
    let data = structuredClone(seed) as PagedIndex
    const open = vi.fn()
    const handle = vi.fn()
    const sdk = {
      host: { getInfo: async () => ({ protocols: { 'standard-ui': 1, 'player.queue-entries': 1, 'standard-navigation': 1 } }) },
      extensions: { provide: vi.fn() },
      views: { open, handle, referenceArtwork: vi.fn() },
    } as unknown as Sdk
    const source = installContent(sdk, {
      issue: async () => data,
      page: async () => [],
      top: async () => undefined,
    })
    await openCharts(sdk)
    const firstIssue = source.remember(data)
    expect(open).toHaveBeenLastCalledWith('board', { issue: firstIssue, tab: 'artists', navigation: true })

    // User switches to Mandarin chart, leaves, and reopens Music Charts -> omit initial so host restores state & scroll.
    const { select } = handle.mock.calls[0][1]
    await select({ issue: firstIssue, tab: 'mandarin' }, 'page1')
    await openCharts(sdk)
    expect(open).toHaveBeenLastCalledWith('board')

    // When a newer weekly issue arrives, reopen refreshes the issue while keeping the last selected tab.
    data = { ...structuredClone(seed) as PagedIndex, week: '2026-12-21' }
    await openCharts(sdk)
    expect(open).toHaveBeenLastCalledWith('board', { issue: source.remember(data), tab: 'mandarin', navigation: true })
  })
  it('shows the number of ranked recordings and the leading song, including older issues', () => {
    const row = { id: artist, rank: 2, title: '歌手甲', count: 8 }
    const directory = contentRow({ ...row, leadTitle: '歌名' }, artist, 'directory')
    expect(validateProtocolPayload('ContentEntry', directory).subtitle).toBe('本期上榜 8 首 · 歌名')
    expect(contentRow(row, artist, 'directory').subtitle).toBe('本期上榜 8 首')
    expect(contentRow({ ...row, count: undefined }, artist, 'directory')).not.toHaveProperty('subtitle')
  })
  it('keeps per-source ranks out of playback metadata in charts and artist lists', () => {
    const base = { source: 'A', label: '榜单甲', url: '', rank: 8, issue: '2026-12-10', depth: 100, sourceId: '1', family: 'a' }
    const evidence = [base, { ...base, source: '榜单乙', label: '', rank: 12, issue: '2026-12-11' }]
    for (const directory of [undefined, artist]) {
      const plain = contentRow(rows[0], 'r0', directory)
      const entry = contentRow({ ...rows[0], evidence }, 'r0', directory)
      expect(validateProtocolPayload('ContentEntry', entry)).toEqual({
        ...plain,
        subtitle: '# 平台榜单\t名次\t榜期\n榜单甲\t第 8 名\t2026-12-10\n榜单乙\t第 12 名\t2026-12-11',
      })
    }
  })
  it('preserves three fields without inventing a missing date or cutting a row in half', () => {
    const item = { source: 'A', label: '榜\t单\r\n甲', url: '', rank: 8, issue: '', depth: 100, sourceId: '1', family: 'a' }
    const evidence = [item, { ...item, source: 'B', label: '异常日期', issue: '2026-02-31' }, { ...item, source: 'C', label: '榜'.repeat(510) }]
    const entry = contentRow({ ...rows[0], evidence }, 'r0')
    expect(validateProtocolPayload('ContentEntry', entry).subtitle).toEqual('# 平台榜单\t名次\t榜期\n榜 单 甲\t第 8 名\t\n异常日期\t第 8 名\t')
  })
  it('separates dated public positions from the current artist’s personal lists, even on the same platform', () => {
    const base = { source: 'qq-artist-x', label: 'QQ 音乐热门歌曲', url: '', rank: 1, issue: '2026-12-11', depth: 50, sourceId: '1', family: 'tme' }
    const chart = { ...base, source: 'qq-hot', label: 'QQ 音乐热歌榜', rank: 103 }
    const duet = { ...rows[0], artists: [{ id: 'other', name: '合作者' }, { id: artist, name: '孙燕姿' }] }
    const subtitle = (evidence: typeof base[]) =>
      validateProtocolPayload('ContentEntry', contentRow({ ...duet, evidence }, 'r0', artist)).subtitle
    const personal = '# 歌手热门歌曲\t名次\t\nQQ 音乐\t第 1 名\t'
    const publicList = '# 平台榜单\t名次\t榜期\nQQ 音乐热歌榜\t第 103 名\t2026-12-11'
    expect(subtitle([base, chart])).toBe(publicList + '\n' + personal)
    expect(subtitle([base])).toBe(personal)
    const other = { ...base, source: 'netease-artist-123', rank: 16 }
    expect(subtitle([base, other])).toBe(subtitle([other, base]))
    expect(subtitle([base, other])).toContain('网易云音乐\t第 16 名\t\nQQ 音乐\t第 1 名')
    expect(subtitle([chart])).toBe(publicList)
    expect(subtitle([])).toBeUndefined()
    const duplicate = { ...base, sourceId: 'alternate', rank: 7 }
    expect(subtitle([duplicate, base])).toBe(personal)
    expect(subtitle([base, duplicate])).toBe(personal)
    const earlier = { ...chart, issue: '2026-12-10' }
    expect(subtitle([chart, earlier])).toContain('2026-12-10')
    expect(subtitle([...Array.from({ length: 40 }, (_, i) => ({ ...chart, source: 'chart-' + i })), base])).toMatch(/歌手热门歌曲.*\nQQ 音乐\t第 1 名\t$/)
  })
  it('reads 40 visible rows, checks all 758 positions and jumps directly to the last page', async () => {
    const { source, page, chart: directory } = index()
    const read = async (orderOffset?: number) =>
      validateProtocolPayload('BrowseResult', await source.browse({ directory, orderOffset }))
    const first = await read()
    expect(first.items).toHaveLength(40)
    const ids = [...first.order!.ids]
    while (ids.length < first.total!) ids.push(...(await read(ids.length)).order!.ids)
    expect(new Set(ids).size).toBe(758)
    expect(createHash('sha256').update(JSON.stringify(ids)).digest('hex')).toBe(first.order!.digest)
    expect(page).toHaveBeenCalledTimes(1)
    const last = await source.browse({ directory, entries: ['r757', 'r756'], limit: 2 })
    expect(last.items.map((row) => row.rank)).toEqual([758, 757])
    expect(page.mock.calls.map((call) => call[2])).toEqual([0, 720])
    await expect(source.browse({ directory, listRevision: 'old' })).rejects.toThrow()
    await expect(source.browse({ directory, entries: ['r758'] })).rejects.toThrow()
  })
  it('retains every occurrence at rank 50, including the next page', async () => {
    const { source, top: directory } = index()
    const first = await source.browse({ directory })
    const tail = await source.browse({ directory, cursor: first.next, listRevision: first.listRevision })
    expect(tail.items.slice(-2).map((row) => [row.rank, row.sourceEntryId])).toEqual([
      [50, 'r49'],
      [50, 'r50'],
    ])
    expect(tail.next).toBeUndefined()
  })
  it('displays full credits while matching with up to 48 names including the selected artist', () => {
    const artists = Array.from({ length: 80 }, (_, i) => ({ id: String(i), name: '歌手' + i }))
    const entry = contentRow({ ...rows[0], artists }, 'r0', '79')
    expect(entry.artists).toHaveLength(48)
    expect(entry.artists?.at(-1)).toBe('歌手79')
    expect(entry.artistCredit?.split(' / ')).toHaveLength(80)
  })
  it('uses the same position and manual part in the host queue after the webview closes', async () => {
    const { source, top } = index()
    const playList = vi.fn(async () => ({}))
    const sdk = {
      host: { getInfo: async () => ({ protocols: { 'player.queue-entries': 1 } }) },
      player: { playList },
    } as unknown as Sdk
    const playback = listPlayback(
      sdk,
      () => rows,
      () => true,
      () => top,
    )
    playback.handlers.listUpdate({ list: 1, loaded: rows.length, artist }, 'view')
    await playback.play('view', 1, rows[0].id, {
      ref: 'ref',
      title: 'title',
      source: { provider: 'bilibili', videoId: 'BV1234567890', partId: '9' },
    })
    playback.reset('view')
    const call = vi.mocked(sdk.player.playList).mock.calls[0][0]
    const result = await source.browse({ directory: call.snapshot })
    expect(call.sourceEntryId).toBe('r0')
    expect(result.items[0].playback).toEqual({
      kind: 'source',
      source: { provider: 'bilibili', videoId: 'BV1234567890', partId: '9' },
    })
    expect(result.items[1].playback?.kind).toBe('match')
    for (const suffix of ['/r51-BV1234567890-9', '/r0-BV1234567890-9/other', '/']) {
      await expect(source.browse({ directory: top + suffix })).rejects.toThrow()
    }
  })
})
