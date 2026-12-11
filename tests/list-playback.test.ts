import { AsyncLocalStorage } from 'node:async_hooks'
import { createSdk, PluginError, type Json, type SongIdentity, type SongMatch, type Track } from '@bilimusic/plugin-sdk'
import { describe, expect, it, vi } from 'vitest'
import { listPlayback } from '../src/list-playback'
import { songActions } from '../src/song-actions'
import type { Row } from '../src/snapshot'

const rows = ['我不难过', '無人駕駛 (Live)', '一眼万年', '谢谢一辈子', '春日'].map((title, index): Row => ({
  title, id: String(index + 1), rank: index + 1, artists: [{ id: 'credited-artist', name: '歌手' }],
}))
const sources = ['BV1234567890', 'BVabcdefghij', 'BV0987654321']
const video = (ref: string, partId = '1', videoId = sources[0]): Track =>
  ({ ref, title: ref, source: { provider: 'bilibili', videoId, partId } })
const matched = (track: Track, ...others: Track[]): SongMatch => ({
  decision: 'matched', chosen: track.ref,
  candidates: [...others, track].map(track => ({ track, score: 0, evidence: [] })),
})
function deferredMatch() {
  let resolve!: (value: SongMatch) => void
  const promise = new Promise<SongMatch>(finish => { resolve = finish })
  return { promise, resolve }
}

function harness(
  match: (identity: SongIdentity, signal: AbortSignal) => SongMatch | Promise<SongMatch>,
  artistRows = [rows[2], rows[0]],
) {
  const gesture = new AsyncLocalStorage<string>()
  const player = vi.fn()
  const matchCalls = vi.fn(match)
  const candidate = video('manual-part', '8', sources[2])
  const queue = vi.fn()
  const engine = createSdk({
    async request(method, args, options): Promise<Json> {
      switch (method) {
        case 'catalog.matchExternal':
          expect(args[1]).toEqual({})
          return matchCalls(args[0] as SongIdentity, options!.signal!)
        case 'catalog.search':
          return { items: [{ candidate: 'manual-video', title: '手选视频', artwork: 'video-art', playCount: 12000, durationMs: 230000 }], next: 'next' }
        case 'catalog.resolve':
          expect(args[0]).toEqual({ candidate: 'manual-video' })
          return { tracks: [candidate] }
        case 'player.run':
          expect(gesture.getStore()).toMatch(/^user-/)
          player(args[0], gesture.getStore())
          return null
        case 'player.getState':
          return { queueRevision: 'revision-1' }
        case 'player.editQueue':
          queue(args[0])
          return 'revision-2'
        default: throw new Error(method)
      }
    },
  })
  const mandarin = rows
  const billboard = [{ ...rows[4], id: 'official', rank: 1 }]
  const playback = listPlayback(engine.sdk, (_window, target) => {
    if (target.chart === 'mandarin') return mandarin
    if (target.chart === 'billboard') return billboard
    if (target.artist === 'credited-artist') return artistRows
  }, () => true)
  const manual = songActions(engine.sdk, () => true, playback.play)
  engine.sdk.views.handle('home', { ...playback.handlers, ...manual.handlers })
  const call = (action: string, payload: Record<string, Json>, click?: string) => gesture.run(click ?? 'background', () =>
    engine.dispatch('view', { id: 'home', action, payload, window: 'view-1' }))
  const load = (list: number, loaded: number, target: Record<string, Json> = { chart: 'mandarin' }) =>
    call('listUpdate', { list, loaded, ...target })
  const play = (list: number, id: string, click = 'user-play') =>
    call('playList', { list, id }, click)
  return { player, matchCalls, queue, call, load, play }
}

describe('explicit chart playback via the SDK', () => {
  it('loads and switches lists without matching or playing and only sends the chosen reference', async () => {
    const h = harness(identity => identity.title === rows[0].title
      ? matched(video('chosen'), video('decoy', '2'))
      : { ...matched(video('review')), decision: 'review' } as SongMatch)
    await h.load(1, 2)
    await h.load(1, 4)
    await h.call('listStop', { list: 1 })
    await h.load(2, 5)
    expect(h.matchCalls).not.toHaveBeenCalled()
    expect(h.player).not.toHaveBeenCalled()
    await expect(h.call('matchNext', { list: 2 })).rejects.toThrow()
    expect(await h.play(2, '1')).toBe('played')
    expect(h.matchCalls.mock.calls[0][0]).toEqual({ title: rows[0].title, artists: ['歌手'] })
    expect(await h.play(2, '2')).toBe('missing')
    expect(h.player.mock.calls).toEqual([[{ kind: 'play', tracks: ['chosen'] }, 'user-play']])
  })

  it('keeps the current artist within the SDK credit limit for a large collaboration', async () => {
    const credits = Array.from({ length: 61 }, (_, i) => ({ id: String(i), name: '合唱者 ' + i }))
    credits.push({ id: 'credited-artist', name: '歌手' })
    const collaboration = { ...rows[0], title: '合唱', artists: credits }
    const h = harness(() => matched(video('chosen')), [collaboration])
    await h.load(1, 1, { artist: 'credited-artist' })
    expect(await h.play(1, collaboration.id)).toBe('played')
    expect(h.matchCalls.mock.calls[0][0].artists).toEqual([
      ...credits.slice(0, 47).map(credit => credit.name), '歌手',
    ])
    expect(collaboration.artists).toHaveLength(62)
  })

  it('cancels a superseded play without letting its result change the queue', async () => {
    const first = deferredMatch()
    const clicked = deferredMatch()
    const h = harness(identity => identity.title === rows[0].title ? first.promise : clicked.promise)
    await h.load(1, 2)
    const superseded = h.play(1, '1', 'user-earlier')
    const settled = expect(superseded).rejects.toThrow()
    const latest = h.play(1, '2', 'user-latest')
    expect(h.matchCalls.mock.calls[0][1].aborted).toBe(true)
    clicked.resolve(matched(video('clicked', '3')))
    expect(await latest).toBe('played')
    first.resolve(matched(video('late')))
    await settled
    expect(h.player.mock.calls).toEqual([[{ kind: 'play', tracks: ['clicked'] }, 'user-latest']])
  })

  it('rejects requests for a disposed list and reuses the successful reference on a later click', async () => {
    const slow = deferredMatch()
    const h = harness(identity => identity.title === rows[0].title
      ? matched(video('same-recording')) : slow.promise)
    await h.load(1, 3)
    await h.play(1, '1')
    const pending = h.play(1, '3')
    const settled = expect(pending).rejects.toThrow()
    await h.call('listStop', { list: 1 })
    await h.load(2, 1, { chart: 'billboard' })
    await expect(h.play(1, '1')).rejects.toThrow()
    await expect(h.load(1, 3)).rejects.toThrow()
    slow.resolve(matched(video('obsolete', '4')))
    await settled
    await h.load(3, 2, { artist: 'credited-artist' })
    expect(await h.play(3, '1')).toBe('played')
    expect(h.matchCalls).toHaveBeenCalledTimes(2)
    expect(h.player.mock.calls).toEqual([
      [{ kind: 'play', tracks: ['same-recording'] }, 'user-play'],
      [{ kind: 'play', tracks: ['same-recording'] }, 'user-play'],
    ])
  })

  it('preserves the queue for failed and rate-limited requests and retries explicit clicks', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
    const retryAt = Date.now() + 145_000
    let attempt = 0
    const h = harness(() => {
      if (++attempt === 1) throw new PluginError('rate_limited', '稍后再试', { retryAtMs: retryAt })
      if (attempt === 2) throw new Error('临时失败')
      return matched(video('recovered', '2'))
    })
    try {
      await h.load(1, 1)
      expect(await h.play(1, '1')).toBe('limited')
      expect(await h.play(1, '1')).toBe('limited')
      expect(attempt).toBe(1)
      now.mockReturnValue(retryAt)
      await expect(h.play(1, '1')).rejects.toThrow()
      expect(h.player).not.toHaveBeenCalled()
      expect(await h.play(1, '1')).toBe('played')
    } finally {
      now.mockRestore()
    }
  })

  it('drops an SDK-rejected handle and rematches on a later click', async () => {
    let attempt = 0
    const h = harness(() => matched(video(++attempt === 1 ? 'expired' : 'current')))
    await h.load(1, 1)
    await h.play(1, '1')
    h.player.mockImplementationOnce(() => { throw new PluginError('stale_context', '引用已失效') })
    await expect(h.play(1, '1')).rejects.toThrow()
    expect(await h.play(1, '1')).toBe('played')
    expect(h.matchCalls).toHaveBeenCalledTimes(2)
  })

  it('keeps video metadata and resolves the user-selected part without pre-matching', async () => {
    const h = harness(() => matched(video('automatic')))
    await h.load(1, 2)
    const page = await h.call('songSearch', { version: 1, query: rows[1].title, selection: { list: 1, id: '2' } })
    expect(page).toEqual({ more: true, items: [{
      candidate: 'manual-video', title: '手选视频', artwork: 'video-art', playCount: 12000, durationMs: 230000,
    }] })
    await h.call('songResolve', { version: 1, candidate: 'manual-video' })
    await h.call('songUse', { version: 1, ref: 'manual-part', action: 'queue' }, 'user-queue')
    expect(h.queue).toHaveBeenCalledWith({ revision: 'revision-1', edit: { kind: 'add', tracks: ['manual-part'] } })
    expect(h.player).not.toHaveBeenCalled()
    await h.call('songUse', { version: 1, ref: 'manual-part', action: 'preview' }, 'user-preview')
    await h.call('songUse', { version: 1, ref: 'manual-part', action: 'play' }, 'user-manual')
    expect(h.player.mock.calls).toEqual([
      [{ kind: 'play', tracks: ['manual-part'] }, 'user-preview'],
      [{ kind: 'play', tracks: ['manual-part'] }, 'user-manual'],
    ])
    await h.load(2, 2, { artist: 'credited-artist' })
    await expect(h.call('songUse', { version: 1, ref: 'manual-part', action: 'play' }, 'user-stale')).rejects.toThrow()
    expect(h.matchCalls).not.toHaveBeenCalled()
  })
})
