import type { Sdk, Track } from '@bilimusic/plugin-sdk'
import type { Row } from './snapshot'
import { payloadObject } from './song-actions'

export type SongSelection = { list: number, id: string }
export type PlayResult = 'played' | 'missing' | 'empty' | 'limited'

type MatchJob = { id: string, abort: AbortController, result: Promise<Track | undefined> }
type SongList = {
  rows: readonly Row[]
  attempted: Set<string>
  job?: MatchJob
  play?: AbortController
}
type WindowState = {
  version: number
  list?: SongList
  tracks: Map<string, Track>
}

// The host player accepts up to 500 tracks in one operation.
const queueLimit = 500
const retryDelay = 60_000

function sourceKey(track: Track): string | undefined {
  const { provider, videoId, partId } = track.source ?? {}
  if (track.ref && provider === 'bilibili' && videoId && /^BV[\dA-Za-z]{10}$/.test(videoId) &&
      partId && /^[1-9]\d*$/.test(partId)) return videoId + ':' + partId
}

function errorCode(error: unknown) {
  return typeof error === 'object' && error && 'code' in error ? error.code : undefined
}

function abortList(list?: SongList) {
  list?.job?.abort.abort()
  list?.play?.abort()
}

export function listPlayback(
  sdk: Sdk,
  getRows: (window: string, target: Record<string, unknown>) => readonly Row[] | undefined,
  hasView: (window: string) => boolean,
) {
  const windows = new Map<string, WindowState>()
  let retryAt = 0

  function active(window: string, version: unknown) {
    const state = windows.get(window)
    const list = state?.list
    if (!state || !list || state.version !== version) throw new Error('榜单已切换')
    return { state, list }
  }

  function match(state: WindowState, list: SongList, row: Row): Promise<Track | undefined> {
    const cached = state.tracks.get(row.id)
    if (cached) return Promise.resolve(cached)
    if (list.job?.id === row.id) return list.job.result
    list.job?.abort.abort()
    const abort = new AbortController()
    const job: MatchJob = { id: row.id, abort, result: resolveTrack() }
    list.job = job
    void job.result.then(clear, clear)
    return job.result

    function clear() {
      if (list.job === job) list.job = undefined
    }

    async function resolveTrack() {
      const { signal } = abort
      try {
        const result = await sdk.catalog.matchExternal({
          title: row.title,
          artists: (row.artists ?? []).map(artist => artist.name),
        }, {}, { signal })
        signal.throwIfAborted()
        const selected = result.decision === 'matched' && result.chosen
          ? result.candidates.find(item => item.track.ref === result.chosen)?.track
          : undefined
        // A manual selection can arrive while a match for this row is in flight.
        const track = state.tracks.get(row.id) ?? (selected && sourceKey(selected) ? selected : undefined)
        if (track) state.tracks.set(row.id, track)
        list.attempted.add(row.id)
        return track
      } catch (error) {
        signal.throwIfAborted()
        if (errorCode(error) === 'cancelled') throw error
        if (errorCode(error) === 'rate_limited') {
          const retryAtMs = (error as { retryAtMs?: number }).retryAtMs
          retryAt = Math.max(retryAt, Date.now() + retryDelay, retryAtMs ?? 0)
          throw error
        }
        // Leave explicit clicks able to retry this row.
        list.attempted.add(row.id)
        return state.tracks.get(row.id)
      }
    }
  }

  async function play(window: string, version: unknown, id?: string, manual?: Track): Promise<PlayResult> {
    const { state, list } = active(window, version)
    const rows = list.rows
    const selected = id === undefined ? undefined : rows.find(row => row.id === id)
    if (id !== undefined && !selected) throw new Error('歌曲已不在当前榜单')
    if (manual && (!selected || !sourceKey(manual))) throw new Error('该分 P 无法播放')

    list.play?.abort()
    const controller = new AbortController()
    const { signal } = controller
    list.play = controller
    try {
      if (manual && selected) state.tracks.set(selected.id, manual)
      // Capture the ready tracks at the gesture. Only its own match can join later.
      const ready = new Map(state.tracks)
      if (selected && !ready.has(selected.id)) {
        if (retryAt > Date.now() && list.job?.id !== selected.id) return 'limited'
        const track = await match(state, list, selected)
        signal.throwIfAborted()
        if (!track) return 'missing'
        ready.set(selected.id, track)
      }

      const selection = id === undefined ? undefined : ready.get(id)
      const entries: { track: Track, key: string }[] = []
      const keys = new Set<string>()
      const refs = new Set<string>()
      for (const row of rows) {
        const track = ready.get(row.id)
        const key = track && sourceKey(track)
        if (!track || !key || keys.has(key) || refs.has(track.ref)) continue
        keys.add(key)
        refs.add(track.ref)
        entries.push({ track, key })
      }

      if (!entries.length) return 'empty'
      const position = selection
        ? entries.findIndex(({ track, key }) => track.ref === selection.ref || key === sourceKey(selection))
        : 0
      if (position < 0) return 'missing'
      if (selection) entries[position].track = selection
      const from = Math.max(0, position - queueLimit + 1)
      const batch = entries.slice(from, from + queueLimit)
      signal.throwIfAborted()
      try {
        await sdk.player.run({ kind: 'play', tracks: batch.map(({ track }) => track.ref), startAt: position - from }, { signal })
      } catch (error) {
        // The host resolves every ref before replacing the queue. Clear rejected
        // handles so a later match can recover without persisting them.
        if (errorCode(error) === 'stale_context' || errorCode(error) === 'not_found') {
          const rejected = new Set(batch.map(({ track }) => track.ref))
          for (const [song, track] of ready) {
            if (rejected.has(track.ref) && state.tracks.get(song) === track) {
              state.tracks.delete(song)
              list.attempted.delete(song)
            }
          }
        }
        throw error
      }
      signal.throwIfAborted()
      return 'played'
    } catch (error) {
      signal.throwIfAborted()
      if (errorCode(error) === 'rate_limited') return 'limited'
      throw error
    } finally {
      if (list.play === controller) list.play = undefined
    }
  }

  return {
    play,
    reset(window: string) {
      abortList(windows.get(window)?.list)
      windows.delete(window)
    },
    handlers: {
      listUpdate(payload: unknown, window: string) {
        const input = payloadObject(payload)
        const { list: version, loaded } = input
        if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1 ||
            typeof loaded !== 'number' || !Number.isSafeInteger(loaded) || loaded < 0) {
          throw new Error('榜单状态无效')
        }
        const rows = getRows(window, input)
        if (!rows || loaded > rows.length) throw new Error('榜单条目无效')
        const state = windows.get(window) ?? { version: 0, tracks: new Map<string, Track>() }
        if (version < state.version || (version === state.version && !state.list)) throw new Error('榜单已切换')
        if (version > state.version) {
          abortList(state.list)
          state.version = version
          state.list = { rows: [], attempted: new Set() }
          windows.set(window, state)
        }
        const list = state.list!
        const loadedRows = rows.slice(0, loaded)
        if (list.rows.length > loaded ||
            list.rows.some((row, index) => row !== loadedRows[index])) throw new Error('榜单顺序已变更')
        list.rows = loadedRows
        return loadedRows.filter(row => state.tracks.has(row.id)).map(row => row.id)
      },
      listStop(payload: unknown, window: string) {
        const { list: version } = payloadObject(payload)
        if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) return
        const state = windows.get(window) ?? { version: 0, tracks: new Map<string, Track>() }
        if (version < state.version || !hasView(window)) return
        abortList(state.list)
        state.version = version
        state.list = undefined
        windows.set(window, state)
      },
      async matchNext(payload: unknown, window: string) {
        const { list: version } = payloadObject(payload)
        const { state, list } = active(window, version)
        if (list.job) return { more: true }
        const row = list.rows.find(item => !state.tracks.has(item.id) && !list.attempted.has(item.id))
        if (!row) return { more: false }
        if (retryAt > Date.now()) return { more: true, retryAt }
        try {
          const track = await match(state, list, row)
          active(window, version)
          return { more: true, id: row.id, matched: Boolean(track) }
        } catch (error) {
          active(window, version)
          return { more: true, retryAt: errorCode(error) === 'rate_limited' ? retryAt : undefined }
        }
      },
      playList(payload: unknown, window: string) {
        const { list, id } = payloadObject(payload)
        if (id !== undefined && typeof id !== 'string') throw new Error('歌曲无效')
        return play(window, list, id)
      },
    },
  }
}
