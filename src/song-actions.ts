import type { Cursor, Handle, Sdk, Track, TrackRef } from '@bilimusic/plugin-sdk'

import type { listPlayback, SongSelection } from './list-playback'

export function payloadObject(payload: unknown): Record<string, unknown> {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new Error('Invalid chart request')
  }
  return payload as Record<string, unknown>
}

type Search = {
  version: number
  abort: AbortController
  candidates: Set<Handle>
  tracks: Map<TrackRef, Track>
  selection?: SongSelection
  query: string
  next?: Cursor
  busy: boolean
}

export function songActions(
  sdk: Sdk, hasView: (window: string) => boolean, play: ReturnType<typeof listPlayback>['play'],
) {
  const windows = new Map<string, Search>()
  let playlistOperation = 0

  function active(window: string, version: unknown) {
    const search = windows.get(window)
    if (!search || search.version !== version || search.abort.signal.aborted) {
      throw new Error('搜索结果已失效')
    }
    return search
  }

  async function run<T>(search: Search, action: (signal: AbortSignal) => Promise<T>) {
    if (search.busy) throw new Error('操作正在进行')
    search.busy = true
    try {
      const result = await action(search.abort.signal)
      search.abort.signal.throwIfAborted()
      return result
    } finally {
      search.busy = false
    }
  }

  return {
    close(window: string) {
      windows.get(window)?.abort.abort()
      windows.delete(window)
    },
    handlers: {
      async songSearch(payload: unknown, window: string) {
        const input = payloadObject(payload)
        const previous = windows.get(window)
        if (!hasView(window) || typeof input.version !== 'number' || !Number.isSafeInteger(input.version)) throw new Error('无效的搜索请求')
        if (!input.more) {
          const query = typeof input.query === 'string' ? input.query.trim() : ''
          if (!query || query.length > 1024 || input.version <= (previous?.version ?? 0)) {
            throw new Error('无效的搜索关键词')
          }
          let selection: SongSelection | undefined
          if (input.selection !== undefined) {
            const { list, id } = payloadObject(input.selection)
            if (typeof list !== 'number' || !Number.isSafeInteger(list) || typeof id !== 'string') {
              throw new Error('歌曲无效')
            }
            selection = { list, id }
          }
          previous?.abort.abort()
          windows.set(window, {
            query, version: input.version, abort: new AbortController(), busy: false,
            candidates: new Set(), tracks: new Map(), selection,
          })
        }
        const search = active(window, input.version)
        if (input.more && !search.next) return { items: [], more: false }
        return run(search, async signal => {
          const result = await sdk.catalog.search({
            kind: 'video', provider: 'bilibili', query: search.query, cursor: search.next,
          }, { signal })
          signal.throwIfAborted()
          search.next = result.next
          const items = result.items.flatMap(({ candidate, title, uploader, durationMs, playCount, artwork }) => {
            if (search.candidates.has(candidate)) return []
            search.candidates.add(candidate)
            return [{ candidate, title, uploader, durationMs, playCount, artwork }]
          })
          return { items, more: Boolean(search.next) }
        })
      },
      songResolve(payload: unknown, window: string) {
        const input = payloadObject(payload)
        const search = active(window, input.version)
        const candidate = input.candidate
        if (typeof candidate !== 'string' || !search.candidates.has(candidate)) throw new Error('视频已失效')
        return run(search, async signal => {
          const result = await sdk.catalog.resolve({ candidate }, { signal })
          signal.throwIfAborted()
          search.tracks = new Map(result.tracks.map(track => [track.ref, track]))
          if (input.preview === true && result.tracks.length === 1) {
            await sdk.player.run({ kind: 'play', tracks: [result.tracks[0].ref] }, { signal })
          }
          return result.tracks.map(({ ref, title, durationMs }) => ({ ref, title, durationMs }))
        })
      },
      songUse(payload: unknown, window: string) {
        const input = payloadObject(payload)
        const search = active(window, input.version)
        const ref = input.ref
        if (typeof ref !== 'string') throw new Error('分 P 已失效')
        const track = search.tracks.get(ref)
        if (!track) throw new Error('分 P 已失效')
        return run(search, async signal => {
          if (input.action === 'play' && search.selection) {
            const { list, id } = search.selection
            if (await play(window, list, id, track) !== 'played') throw new Error('该分 P 无法播放')
          } else if (input.action === 'play' || input.action === 'preview') {
            await sdk.player.run({ kind: 'play', tracks: [ref] }, { signal })
          } else if (input.action === 'queue') {
            const player = await sdk.player.getState({ signal })
            signal.throwIfAborted()
            await sdk.player.editQueue({
              revision: player.queueRevision, edit: { kind: 'add', tracks: [ref] },
            }, { signal })
          } else if (input.action === 'playlist') {
            const operationId = 'charts-' + window + '-' + Date.now() + '-' + ++playlistOperation
            const playlist = await sdk.library.choosePlaylist({ title: '选择歌单' }, { signal })
            signal.throwIfAborted()
            if (!playlist) return false
            const result = await sdk.library.commit({
              operationId,
              actions: [{ kind: 'playlist.add', playlist: playlist.ref, revision: playlist.revision, tracks: [ref] }],
            }, { signal })
            const addition = result.applied.find(item => item.index === 0)
            if (!addition || addition.items?.some(item => item.code)) throw new Error('歌单未更新')
          } else {
            throw new Error('无效的播放器操作')
          }
          return true
        })
      },
      songClose(payload: unknown, window: string) {
        const input = payloadObject(payload)
        const search = windows.get(window)
        if (search && search.version === input.version) search.abort.abort()
      },
    },
  }
}
