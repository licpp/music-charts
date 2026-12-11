import type { ArtworkRef, Json, Sdk } from '@bilimusic/plugin-sdk'
import { registerCommands } from 'virtual:bmplugin/commands'
import { artworkCandidates } from './artwork'
import { payloadObject, songActions } from './song-actions'
import { listPlayback } from './list-playback'
import { decodeCache, encodeCache } from './cache'
import { downloadLatest } from './feed'
import { retiredChartKey, type Snapshot } from './snapshot'

const files = import.meta.glob('./generated/snapshot.json', { eager: true, import: 'default' })
const bundled = files['./generated/snapshot.json'] as Snapshot | undefined
const rowBatch = 40

function validKey(key: unknown, data: object): key is string {
  return typeof key === 'string' && Object.prototype.hasOwnProperty.call(data, key)
}

export function activate(sdk: Sdk): void {
  registerCommands(sdk)
  let snapshot: Snapshot | null = bundled ?? null
  let refresh: Promise<Snapshot | null> | undefined
  let lastAttempt = 0
  const views = new Map<string, { data: Snapshot, artwork: Map<string, Promise<ArtworkRef>> }>()

  async function getSnapshot() {
    if (snapshot?.preview) return snapshot
    if (refresh) return refresh
    if (Date.now() - lastAttempt < 300_000) return snapshot
    lastAttempt = Date.now()
    refresh = (async () => {
      if (!snapshot) {
        try {
          const [previous] = await sdk.storage.get(['latest-snapshot'], { partition: 'device' })
          snapshot = decodeCache(previous?.value)
        } catch {
          // A full new issue may still be available on the feed.
        }
      }
      try {
        const latest = await downloadLatest(sdk, snapshot)
        if (latest) {
          snapshot = latest
          await sdk.storage.commit({
            partition: 'device', set: { 'latest-snapshot': encodeCache(latest) as Json },
          }).catch(() => undefined)
        }
      } catch {
        // Keep the last complete issue if the next issue cannot be loaded.
      }
      return snapshot
    })().finally(() => { refresh = undefined })
    return refresh
  }

  function rowsFor(data: Snapshot, { chart, artist }: Record<string, unknown>) {
    if (chart !== retiredChartKey && validKey(chart, data.charts)) return data.charts[chart].rows
    if (validKey(artist, data.artistSongs)) return data.artistSongs[artist]
  }

  const hasView = (window: string) => views.has(window)
  const playback = listPlayback(sdk, (window, target) => {
    const data = views.get(window)?.data
    if (data && target.chart !== 'artists') return rowsFor(data, target)
  }, hasView)
  const songs = songActions(sdk, hasView, playback.play)
  sdk.views.handle('home', {
    ...songs.handlers,
    ...playback.handlers,
    async snapshot(_payload, window) {
      const data = await getSnapshot()
      if (!data) return null
      const previous = views.get(window)
      if (previous && previous.data !== data) playback.reset(window)
      const artwork = previous?.artwork ?? new Map<string, Promise<ArtworkRef>>()
      views.set(window, { data, artwork })
      const { [retiredChartKey]: _retired, ...activeCharts } = data.charts
      const charts = Object.fromEntries(Object.entries(activeCharts).map(([key, chart]) =>
        [key, { ...chart, ...(chart.kind === 'official' && { officialUrl: data.sourceIssues[key]?.url ?? chart.officialUrl }),
          count: chart.rows.length, rows: [] }]))
      return { week: data.week, preview: data.preview, charts, artistSongs: {} }
    },
    rows(payload, window) {
      const { chart, artist, offset } = payloadObject(payload)
      const data = views.get(window)?.data
      if (!data || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
        throw new Error('Invalid chart request')
      }
      const rows = rowsFor(data, { chart, artist }) ?? []
      return { total: rows.length, rows: rows.slice(offset, offset + rowBatch) } as Json
    },
    async artwork(payload, window) {
      const session = views.get(window)
      if (!session) return []
      const { data, artwork } = session
      const { urls, artist, size } = payloadObject(payload)
      const portrait = typeof artist === 'string'
        ? data.charts.artists?.rows.find(row => row.id === artist)?.artworkUrl
        : undefined
      const candidates = artworkCandidates(Array.isArray(urls) ? urls : [portrait],
        size === 'preview' ? 'preview' : 'thumbnail')
      const references = await Promise.allSettled(candidates.map(url => {
        // Handles belong to this native view instance. Reuse them when the SDK
        // evicts a decoded image and reacquires its proxy URL.
        const existing = artwork.get(url)
        if (existing) return existing
        const reference = sdk.views.referenceArtwork({ url }).catch(error => {
          artwork.delete(url)
          throw error
        })
        artwork.set(url, reference)
        return reference
      }))
      return references.flatMap(result => result.status === 'fulfilled' ? [result.value] : [])
    },
    async search(payload) {
      const { query } = payloadObject(payload)
      if (typeof query !== 'string' || !query.trim() || query.length > 1024) {
        throw new Error('Invalid song search')
      }
      await sdk.workspace.open({ kind: 'search', query: query.trim() })
    },
    async source(payload, window) {
      const { source, url } = payloadObject(payload)
      const data = views.get(window)?.data
      const issues = data?.sourceIssues
      const allowed = source !== retiredChartKey && typeof url === 'string' && (
        (issues && validKey(source, issues) && issues[source].url === url) ||
        (data && validKey(source, data.charts) && data.charts[source].kind === 'official' &&
          data.charts[source].officialUrl === url)
      )
      if (!allowed) throw new Error('Unknown chart source')
      await sdk.workspace.open({ kind: 'external', url })
    },
  })
  sdk.views.on('closed', ({ value }) => {
    views.delete(value.instance)
    songs.close(value.instance)
    playback.reset(value.instance)
  })
  sdk.views.on('slotVisibilityChanged', ({ value }) => {
    if (value.id !== 'charts' || !value.visible) return
    return sdk.views.publishSlot('charts', {
      title: '音乐榜', label: '周榜', description: '流行歌曲与歌手',
      action: { command: 'open-charts' },
    })
  })
}
