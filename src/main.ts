import type { Json, Sdk } from '@bilimusic/plugin-sdk'
import { registerCommands } from 'virtual:bmplugin/commands'
import { safeArtworkUrl } from './artwork'
import { decodeCache, encodeCache } from './cache'
import { downloadLatest } from './feed'
import { chartKeys, retiredChartKey, type Snapshot } from './snapshot'

const files = import.meta.glob('./generated/snapshot.json', { eager: true, import: 'default' })
const bundled = files['./generated/snapshot.json'] as Snapshot | undefined
const visibleRows = 12
const rowBatch = 40

function payloadObject(payload: unknown): Record<string, unknown> {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new Error('Invalid chart request')
  }
  return payload as Record<string, unknown>
}

function validKey(key: unknown, data: object): key is string {
  return typeof key === 'string' && Object.prototype.hasOwnProperty.call(data, key)
}

export function activate(sdk: Sdk): void {
  registerCommands(sdk)
  let snapshot: Snapshot | null = bundled ?? null
  let refresh: Promise<Snapshot | null> | undefined
  let lastAttempt = 0
  const views = new Map<string, Snapshot | null>()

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

  sdk.views.handle('home', {
    async snapshot(_payload, window) {
      const data = await getSnapshot()
      views.set(window, data)
      if (!data) return null
      const { [retiredChartKey]: _retired, ...activeCharts } = data.charts
      const charts = Object.fromEntries(Object.entries(activeCharts).map(([key, chart]) =>
        [key, { ...chart, count: chart.rows.length, rows: [] }]))
      return { week: data.week, preview: data.preview, charts, artistSongs: {} }
    },
    rows(payload, window) {
      const { chart, artist, offset } = payloadObject(payload)
      const data = views.get(window)
      if (!data || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
        throw new Error('Invalid chart request')
      }
      const rows = chart !== retiredChartKey && validKey(chart, data.charts) ? data.charts[chart].rows :
        validKey(artist, data.artistSongs) ? data.artistSongs[artist] : []
      return { total: rows.length, rows: rows.slice(offset, offset + rowBatch) } as Json
    },
    artwork(payload, window) {
      const url = safeArtworkUrl(payloadObject(payload).url)
      return url && views.get(window) ? sdk.views.referenceArtwork({ url }) : null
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
      const issues = views.get(window)?.sourceIssues
      const allowed = source !== retiredChartKey && typeof url === 'string' &&
        issues && validKey(source, issues) && issues[source].url === url
      if (!allowed) throw new Error('Unknown chart source')
      await sdk.workspace.open({ kind: 'external', url })
    },
  })
  sdk.views.on('closed', ({ value }) => { views.delete(value.instance) })
  sdk.views.on('slotVisibilityChanged', async ({ value }) => {
    if (value.id !== 'charts' || !value.visible) return
    const current = await getSnapshot()
    const featured = current?.charts[chartKeys[0]].rows.slice(0, visibleRows) ?? []
    const action = { command: 'open-charts' }
    await sdk.views.publishSlot('charts', {
      status: featured.length ? 'ready' : 'empty',
      message: featured.length ? undefined : '暂无周榜数据',
      rows: featured.map(row => ({
        id: row.id,
        title: row.title,
        subtitle: row.artists?.map(artist => artist.name).join('、'),
        action,
      })),
      more: action,
    })
  })
}
