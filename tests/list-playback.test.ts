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

function harness(match: (identity: SongIdentity, signal: AbortSignal) => SongMatch | Promise<SongMatch>) {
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
          return { items: [{ candidate: 'manual-video', title: '手选视频' }] }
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
  const artist = [rows[2], rows[0]]
  const playback = listPlayback(engine.sdk, (_window, target) => {
    if (target.chart === 'mandarin') return mandarin
    if (target.chart === 'billboard') return billboard
    if (target.artist === 'credited-artist') return artist
  }, () => true)
  const manual = songActions(engine.sdk, () => true, playback.play)
  engine.sdk.views.handle('home', { ...playback.handlers, ...manual.handlers })
  const call = (action: string, payload: Record<string, Json>, click?: string) => gesture.run(click ?? 'background', () =>
    engine.dispatch('view', { id: 'home', action, payload, window: 'view-1' }))
  const load = (list: number, loaded: number, target: Record<string, Json> = { chart: 'mandarin' }) =>
    call('listUpdate', { list, loaded, ...target })
  const next = (list = 1) => call('matchNext', { list })
  const play = (list: number, id?: string, click = 'user-play') =>
    call('playList', { list, ...(id !== undefined && { id }) }, click)
  return { player, matchCalls, queue, call, load, next, play }
}

describe('chart list matching and playback via the SDK', () => {
  it('matches loaded rows only, honors the chosen part, filters and deduplicates in chart order', async () => {
    const replies = [
      matched(video('first'), video('wrong-choice', '5')),
      { ...matched(video('unconfirmed')), decision: 'review' } as SongMatch,
      matched(video('other-part', '2')),
      matched(video('duplicate')),
      matched({ ...video('unavailable'), source: { provider: 'bilibili', videoId: sources[0] } }),
    ]
    const h = harness(identity => replies[rows.findIndex(row => row.title === identity.title)])
    await h.load(1, 1)
    expect(await h.next()).toEqual({ more: true, id: '1', matched: true })
    expect(await h.next()).toEqual({ more: false })
    expect(h.matchCalls).toHaveBeenCalledTimes(1)
    expect(h.matchCalls.mock.calls[0][0]).toEqual({ title: rows[0].title, artists: ['歌手'] })

    expect(await h.load(1, 5)).toEqual(['1'])
    await h.next()
    await h.next()
    await h.next()
    await h.next()
    expect(await h.next()).toEqual({ more: false })
    expect(h.player).not.toHaveBeenCalled()

    expect(await h.play(1)).toBe('played')
    expect(await h.play(1, '3')).toBe('played')
    expect(await h.play(1, '4')).toBe('played')
    expect(await h.play(1, '2')).toBe('missing')
    expect(h.player.mock.calls).toEqual([
      [{ kind: 'play', tracks: ['first', 'other-part'], startAt: 0 }, 'user-play'],
      [{ kind: 'play', tracks: ['first', 'other-part'], startAt: 1 }, 'user-play'],
      [{ kind: 'play', tracks: ['duplicate', 'other-part'], startAt: 0 }, 'user-play'],
    ])
  })

  it('promotes an explicit click and reuses that in-flight match for the latest click', async () => {
    const first = deferredMatch()
    const clicked = deferredMatch()
    const h = harness(identity => identity.title === rows[0].title ? first.promise : clicked.promise)
    await h.load(1, 2)
    const background = h.next()
    const firstSignal = h.matchCalls.mock.calls[0][1]
    const superseded = h.play(1, '2', 'user-earlier')
    void superseded.catch(() => undefined)
    const latest = h.play(1, '2', 'user-latest')
    expect(firstSignal.aborted).toBe(true)
    expect(h.matchCalls).toHaveBeenCalledTimes(2)
    clicked.resolve(matched(video('clicked', '3')))
    expect(await latest).toBe('played')
    await expect(superseded).rejects.toThrow()
    first.resolve(matched(video('late')))
    await background
    expect(h.player.mock.calls).toEqual([
      [{ kind: 'play', tracks: ['clicked'], startAt: 0 }, 'user-latest'],
    ])
  })

  it('isolates chart switches and hidden lists and reuses confirmed results within an artist list', async () => {
    const slow = deferredMatch()
    const h = harness(identity => identity.title === rows[0].title
      ? matched(video('same-recording')) : slow.promise)
    await h.load(1, 3)
    await h.next()
    const pending = h.play(1, '3')
    void pending.catch(() => undefined)
    await h.call('listStop', { list: 1 })
    await h.load(2, 1, { chart: 'billboard' })
    expect(await h.play(2)).toBe('empty')
    await expect(h.load(1, 3)).rejects.toThrow()
    slow.resolve(matched(video('obsolete', '4')))
    await expect(pending).rejects.toThrow()
    expect(h.player).not.toHaveBeenCalled()

    await expect(h.load(3, 1, { chart: 'artists' })).rejects.toThrow()
    expect(await h.load(3, 2, { artist: 'credited-artist' })).toEqual(['1'])
    expect(await h.play(3)).toBe('played')
    await h.next(3)
    expect(await h.play(3, '1')).toBe('played')
    expect(h.player.mock.calls).toEqual([
      [{ kind: 'play', tracks: ['same-recording'], startAt: 0 }, 'user-play'],
      [{ kind: 'play', tracks: ['obsolete', 'same-recording'], startAt: 1 }, 'user-play'],
    ])
  })

  it('keeps the queue for empty, failed, and rate-limited matches and supports explicit retry', async () => {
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
      expect(await h.next()).toEqual({ more: true, retryAt })
      await h.load(2, 1)
      expect(await h.play(2, '1')).toBe('limited')
      expect(await h.play(2)).toBe('empty')
      expect(attempt).toBe(1)
      now.mockReturnValue(retryAt)
      expect(await h.play(2, '1')).toBe('missing')
      expect(h.player).not.toHaveBeenCalled()
      expect(await h.play(2, '1')).toBe('played')
      expect(h.player).toHaveBeenCalledTimes(1)
    } finally {
      now.mockRestore()
    }
  })

  it('drops an SDK-rejected handle and rematches on a later click', async () => {
    let attempt = 0
    const h = harness(() => matched(video(++attempt === 1 ? 'expired' : 'current')))
    await h.load(1, 1)
    await h.next()
    h.player.mockImplementationOnce(() => { throw new PluginError('stale_context', '引用已失效') })
    await expect(h.play(1)).rejects.toThrow()
    expect(await h.play(1)).toBe('empty')
    expect(await h.play(1, '1')).toBe('played')
    expect(h.player.mock.calls).toEqual([
      [{ kind: 'play', tracks: ['expired'], startAt: 0 }, 'user-play'],
      [{ kind: 'play', tracks: ['current'], startAt: 0 }, 'user-play'],
    ])
  })

  it('uses a manually chosen part in the list and preserves separate queue-add semantics', async () => {
    const h = harness(() => matched(video('automatic')))
    await h.load(1, 2)
    await h.next()
    await h.call('songSearch', { version: 1, query: rows[1].title, selection: { list: 1, id: '2' } })
    await h.call('songResolve', { version: 1, candidate: 'manual-video' })
    await h.call('songUse', { version: 1, ref: 'manual-part', action: 'queue' }, 'user-queue')
    expect(h.queue).toHaveBeenCalledWith({ revision: 'revision-1', edit: { kind: 'add', tracks: ['manual-part'] } })
    expect(h.player).not.toHaveBeenCalled()
    await h.call('songUse', { version: 1, ref: 'manual-part', action: 'play' }, 'user-manual')
    expect(h.player).toHaveBeenLastCalledWith({ kind: 'play', tracks: ['automatic', 'manual-part'], startAt: 1 }, 'user-manual')
    expect(await h.play(1)).toBe('played')
    await h.load(2, 2, { artist: 'credited-artist' })
    await expect(h.call('songUse', { version: 1, ref: 'manual-part', action: 'play' }, 'user-stale')).rejects.toThrow()
    expect(h.player).toHaveBeenCalledTimes(2)
  })
})
