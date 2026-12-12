import type { Sdk, Track } from '@bilimusic/plugin-sdk'
import type { Row } from './snapshot'
import { payloadObject } from './song-actions'

export type SongSelection = { list: number, id: string }
export type PlayResult = 'played' | 'missing' | 'limited'

type WindowState = {
  version: number
  rows?: readonly Row[]
  target?: Record<string, unknown>
  artist?: string
  tracks: Map<string, Track>
  play?: AbortController
}

// The catalog.matchExternal SDK contract accepts at most 48 credited artists.
const matchCreditLimit = 48

export function matchingCredits(row: Row, artist?: string) {
  const credits = row.artists ?? []
  const selected = credits.slice(0, matchCreditLimit)
  if (credits.length > matchCreditLimit && artist && !selected.some(credit => credit.id === artist)) {
    const current = credits.find(credit => credit.id === artist)
    if (current) selected[matchCreditLimit - 1] = current
  }
  return selected.map(credit => credit.name)
}

function playable(track: Track): boolean {
  const { provider, videoId, partId } = track.source ?? {}
  return Boolean(track.ref && provider === 'bilibili' && videoId && /^BV[\dA-Za-z]{10}$/.test(videoId) &&
      partId && /^[1-9]\d*$/.test(partId))
}

function errorCode(error: unknown) {
  return typeof error === 'object' && error && 'code' in error ? error.code : undefined
}

export function listPlayback(
  sdk: Sdk,
  getRows: (window: string, target: Record<string, unknown>) => readonly Row[] | undefined,
  hasView: (window: string) => boolean,
  snapshot?: (window:string,target:Record<string,unknown>)=>string | undefined,
) {
  const windows = new Map<string, WindowState>()
  let retryAt = 0

  function windowState(window: string) {
    if (!hasView(window)) throw new Error('榜单已关闭')
    let state = windows.get(window)
    if (!state) {
      state = { version: 0, tracks: new Map() }
      windows.set(window, state)
    }
    return state
  }

  async function play(window: string, version: unknown, id: string, manual?: Track): Promise<PlayResult> {
    const state = windowState(window)
    const row = state.version === version && state.rows?.find(item => item.id === id)
    if (!row) throw new Error('榜单已切换')
    if (manual && !playable(manual)) throw new Error('该分 P 无法播放')

    state.play?.abort()
    const controller = new AbortController()
    const { signal } = controller
    state.play = controller
    try {
      const directory=state.target && snapshot?.(window,state.target)
      if(directory && (await sdk.host.getInfo({signal})).protocols?.['player.queue-entries']===1){
        signal.throwIfAborted()
        const sourceEntryId='r'+state.rows!.indexOf(row)
        const suffix=manual?'/'+sourceEntryId+'-'+manual.source.videoId+'-'+manual.source.partId:''
        await sdk.player.playList({snapshot:directory+suffix,sourceEntryId},{signal})
        return 'played'
      }
      let track = manual ?? state.tracks.get(id)
      if (!track) {
        if (retryAt > Date.now()) return 'limited'
        try {
          const result = await sdk.catalog.matchExternal({
            title: row.title,
            artists: matchingCredits(row, state.artist),
            ...(row.durationMs && { durationMs: row.durationMs }),
          }, {}, { signal })
          signal.throwIfAborted()
          track = result.decision === 'matched' && result.chosen
            ? result.candidates.find(item => item.track.ref === result.chosen)?.track
            : undefined
        } catch (error) {
          signal.throwIfAborted()
          if (errorCode(error) === 'rate_limited') {
            retryAt = Math.max(Date.now() + 60_000, (error as { retryAtMs?: number }).retryAtMs ?? 0)
            return 'limited'
          }
          throw error
        }
      }
      if (!track || !playable(track)) return 'missing'
      signal.throwIfAborted()
      try {
        await sdk.player.run({ kind: 'play', tracks: [track.ref] }, { signal })
      } catch (error) {
        signal.throwIfAborted()
        if (errorCode(error) === 'stale_context' || errorCode(error) === 'not_found') state.tracks.delete(id)
        throw error
      }
      signal.throwIfAborted()
      state.tracks.delete(id)
      state.tracks.set(id, track)
      if (state.tracks.size > 200) state.tracks.delete(state.tracks.keys().next().value!)
      return 'played'
    } finally {
      if (state.play === controller) state.play = undefined
    }
  }

  return {
    play,
    reset(window: string) {
      windows.get(window)?.play?.abort()
      windows.delete(window)
    },
    handlers: {
      listUpdate(payload: unknown, window: string) {
        const input = payloadObject(payload)
        const { list: version, loaded } = input
        if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1 ||
            typeof loaded !== 'number' || !Number.isSafeInteger(loaded) || loaded < 1) {
          throw new Error('榜单状态无效')
        }
        const rows = getRows(window, input)
        if (!rows || loaded > rows.length) throw new Error('榜单条目无效')
        const state = windowState(window)
        if (version < state.version || (version === state.version && !state.rows)) throw new Error('榜单已切换')
        if (version > state.version) state.play?.abort()
        const loadedRows = rows.slice(0, loaded)
        if (version === state.version && state.rows?.some((row, index) => row !== loadedRows[index])) {
          throw new Error('榜单顺序已变更')
        }
        state.version = version
        state.target=input
        state.rows = loadedRows
        state.artist = typeof input.chart !== 'string' && typeof input.artist === 'string' ? input.artist : undefined
        return null
      },
      listStop(payload: unknown, window: string) {
        const { list: version } = payloadObject(payload)
        if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1 || !hasView(window)) return
        const state = windowState(window)
        if (version < state.version) return
        state.play?.abort()
        state.version = version
        state.rows = undefined
      },
      playList(payload: unknown, window: string) {
        const { list, id } = payloadObject(payload)
        if (typeof id !== 'string') throw new Error('歌曲无效')
        return play(window, list, id)
      },
    },
  }
}
