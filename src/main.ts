import type { ArtworkRef, Json, Sdk } from '@bilimusic/plugin-sdk'
import { registerCommands } from 'virtual:bmplugin/commands'
import { createArtistBioReader } from './artistProfiles'
import { artworkCandidates } from './artwork'
import { payloadObject, songActions } from './song-actions'
import { installContent, matchSearchArtists, matchSearchSongs } from './content'
import { listPlayback } from './list-playback'
import { decodeCache, encodeCache } from './cache'
import { downloadLatest } from './feed'
import { pagedFeed, validPagedIndex, type PagedIndex, type SearchCatalog } from './paged-feed'
import packagedIndex from './generated/artist-index.json'
import { compareIssues, koreanChartKey, legacyCantoneseKey, retiredChartKey, rowBatch, validKoreanIssue, type ArtistTop, type Row, type Snapshot } from './snapshot'

const files = import.meta.glob('./generated/snapshot.json', { eager: true, import: 'default' })
const seed = validPagedIndex(packagedIndex) ? packagedIndex : undefined
const localSnapshot = files['./generated/snapshot.json'] as Snapshot | undefined
const bundled = localSnapshot?.preview === true ? localSnapshot : decodeCache(localSnapshot)

function validKey(key: unknown, data: object): key is string {
  return typeof key === 'string' && Object.prototype.hasOwnProperty.call(data, key)
}

export function activate(sdk: Sdk): void {
  registerCommands(sdk)
  const feed = pagedFeed(sdk)
  type Issue = Snapshot | PagedIndex
  type Session = {
    data: Issue
    artwork: Map<string, Promise<ArtworkRef>>
    loaded: Map<string, Row[]>
    tops: Map<string, ArtistTop>
  }
  const views = new Map<string, Session>()
  const opening = new Map<string, object>()
  let snapshot: Snapshot | null = bundled ?? null
  let cacheRead: Promise<Snapshot | null> | undefined
  let refresh: Promise<Snapshot | null> | undefined
  let lastAttempt = -Infinity

  function legacyCache() {
    return cacheRead ??= sdk.storage.get(['standard-latest-snapshot'], { partition: 'device' })
      .then(([previous]) => {
        const cached = decodeCache(previous?.value)
        if (cached && (!snapshot || compareIssues(cached, snapshot) > 0)) snapshot = cached
        return snapshot
      }, () => snapshot)
  }

  function legacyRefresh() {
    if (refresh) return refresh
    if (Date.now() - lastAttempt < 300_000) return Promise.resolve(snapshot)
    lastAttempt = Date.now()
    refresh = (async () => {
      try {
        const latest = await downloadLatest(sdk, snapshot)
        if (latest) {
          snapshot = latest
          void sdk.storage.commit({
            partition: 'device', set: { 'standard-latest-snapshot': encodeCache(latest) as Json },
          }).catch(() => undefined)
        }
      } catch {
        // Keep the previous complete legacy issue.
      }
      return snapshot
    })().finally(() => { refresh = undefined })
    return refresh
  }

  function bestIssue(...issues: (Issue | null | undefined)[]): Issue | null {
    return issues.reduce<Issue | null>((best, issue) =>
      issue && (!best || compareIssues(issue, best) > 0) ? issue : best, null)
  }

  async function getIssue(): Promise<Issue | null> {
    if (snapshot?.preview) return snapshot
    const indexed = feed.current()
    // Give the packaged issue a short window to supply the first page with no storage round trip.
    // After that, prefer a stored issue on startup, including when the device is offline.
    const seedAge = seed ? Date.now() - Date.parse(seed.week) : Infinity
    if (seed && seedAge < 7 * 86_400_000) {
      void legacyCache()
      const available = await Promise.race([feed.stored(), Promise.resolve(undefined)])
      return bestIssue(available, snapshot, seed)
    }
    const [stored, cached] = await Promise.all([feed.stored(), legacyCache()])
    const usable = bestIssue(stored, cached, seed)
    if (usable) {
      void indexed.then(value => { if (!value) void legacyRefresh() })
      return usable
    }
    return await indexed ?? await legacyRefresh()
  }

  async function artistTop(data: Issue, artist: string): Promise<ArtistTop | undefined> {
    if (!('version' in data)) return data.artistTop?.[artist]
    try {
      return await feed.artistPage(data, artist)
    } catch (error) {
      // While migrating, a packaged index may reference pages absent from an older deployment.
      if (data !== seed) throw error
      const current = await feed.legacy(seed.week)
      if (!current) throw error
      return feed.artistPage(current, artist)
    }
  }

  function listKey({ chart, artist }: Record<string, unknown>, data: Issue) {
    if (chart !== retiredChartKey && chart !== legacyCantoneseKey && validKey(chart, data.charts)) return 'chart:' + chart
    if (typeof artist === 'string' && /^artist-[a-f0-9]{24}$/.test(artist)) return 'artist:' + artist
  }

  const readArtistBio = createArtistBioReader(sdk)

  async function searchCatalog(data: Issue): Promise<SearchCatalog> {
    if (!('version' in data)) {
      return { artists: data.charts.artists?.rows ?? [], songs: [] }
    }
    return feed.searchCatalog(data)
  }

  const content = installContent(sdk, {
    issue: getIssue,
    page: feed.chartPage,
    top: artistTop,
    search: searchCatalog,
    bio: readArtistBio,
  })

  const hasView = (window: string) => views.has(window)
  const playback = listPlayback(sdk, (window, target) => {
    const view = views.get(window)
    const key = view && listKey(target, view.data)
    if (key && key !== 'chart:artists') return view?.loaded.get(key)
  }, hasView,(window,target)=>{
    const data=views.get(window)?.data
    const key=data && listKey(target,data)
    if(data && key) return content.remember(data)+':'+key
  })
  const songs = songActions(sdk, hasView, playback.play)
  sdk.views.handle('home', {
    ...songs.handlers,
    ...playback.handlers,
    async snapshot(_payload, window) {
      const request = {}
      opening.set(window, request)
      try {
        const previous = views.get(window)
        const data = previous?.data ?? await getIssue()
        if (!data || opening.get(window) !== request) return null
        if (!previous) {
          views.set(window, { data, artwork: new Map(), loaded: new Map(), tops: new Map() })
        }
        const { [retiredChartKey]: _retired, [legacyCantoneseKey]: _cantonese, ...activeCharts } = data.charts
        const charts = Object.fromEntries(Object.entries(activeCharts).map(([key, chart]) =>
          [key, { title: chart.title, kind: chart.kind, issue: chart.issue ?? null,
            ...(chart.kind === 'official' && { officialUrl: data.sourceIssues[key]?.url ?? chart.officialUrl }),
            count: chart.count ?? chart.rows.length,
            rows: key === 'artists' ? chart.rows.slice(0, rowBatch) : [] }]))
        if (!previous) views.get(window)!.loaded.set('chart:artists', charts.artists.rows)
        return { week: data.week, preview: data.preview, charts, artistSongs: {} }
      } finally {
        if (opening.get(window) === request) opening.delete(window)
      }
    },
    async rows(payload, window) {
      const target = payloadObject(payload)
      const { chart, artist, offset } = target
      const session = views.get(window)
      const key = session && listKey(target, session.data)
      if (!session || !key || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset % rowBatch) {
        throw new Error('Invalid chart request')
      }
      const previous = session.loaded.get(key) ?? []
      if (offset > previous.length) throw new Error('Invalid chart page offset')
      const { data } = session
      let rows: Row[]
      let total: number
      let artistInfo: Omit<ArtistTop, 'rows'> | undefined
      if (key.startsWith('chart:') && validKey(chart, data.charts)) {
        const entry = data.charts[chart]
        total = entry.count ?? entry.rows.length
        rows = 'version' in data
          ? await feed.chartPage(data, chart, offset, chart === koreanChartKey ? previous.slice(0, offset) : undefined)
          : entry.rows.slice(offset, offset + rowBatch)
      } else if (typeof artist === 'string') {
        const top = session.tops.get(artist) ?? await artistTop(data, artist)
        const weekly = 'version' in data ? [] : data.artistSongs[artist] ?? []
        const list = top?.rows ?? weekly
        if (top) {
          const { rows: _rows, ...info } = top
          artistInfo = info
          session.tops.set(artist, top)
        }
        total = list.length
        rows = list.slice(offset, offset + rowBatch)
      } else {
        throw new Error('Invalid chart request')
      }
      if (views.get(window) !== session) throw new Error('Chart session closed')
      const loaded = session.loaded.get(key) ?? []
      if (offset === loaded.length && rows.length) session.loaded.set(key, loaded.concat(rows))
      return { total, rows, ...(artistInfo && { artistInfo }) } as Json
    },
    async artwork(payload, window) {
      const session = views.get(window)
      if (!session) return []
      const { data, artwork } = session
      const { urls, artist, size } = payloadObject(payload)
      const portrait = typeof artist === 'string'
        ? (session.loaded.get('chart:artists') ?? data.charts.artists?.rows)?.find(row => row.id === artist)?.artworkUrl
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
        if (artwork.size > 320) artwork.delete(artwork.keys().next().value!)
        return reference
      }))
      return references.flatMap(result => result.status === 'fulfilled' ? [result.value] : [])
    },
    async artistBio(payload, window) {
      const session = views.get(window)
      const { artist } = payloadObject(payload)
      if (!session || typeof artist !== 'string' || !/^artist-[a-f0-9]{24}$/.test(artist)) return null
      const top = session.tops.get(artist) ?? (await artistTop(session.data, artist).catch(() => undefined))
      if (top) session.tops.set(artist, top)
      return (await readArtistBio(artist, top?.sources)) ?? null
    },
    async searchCharts(payload, window) {
      const session = views.get(window)
      const { query } = payloadObject(payload)
      if (!session || typeof query !== 'string' || !query.trim()) return { artists: [], songs: [] }
      const catalog = await content.catalog(content.remember(session.data), session.data)
      return {
        artists: matchSearchArtists(catalog.artists, query).slice(0, 40),
        songs: matchSearchSongs(catalog.songs, query).slice(0, 60),
      } as Json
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
      const session = views.get(window)
      const data = session?.data
      const issues = data?.sourceIssues
      const korean = data?.charts[koreanChartKey]
      if (typeof url === 'string' && (source === koreanChartKey || url.startsWith('https://circlechart.kr/')) &&
          (!data || !korean || source !== koreanChartKey || issues?.[koreanChartKey]?.url !== url ||
            !validKoreanIssue(issues[koreanChartKey], data.week, korean, korean.count ?? korean.rows.length))) {
        throw new Error('Unknown chart source')
      }
      const allowed = source !== retiredChartKey && typeof url === 'string' && (
        (typeof source === 'string' && [...session?.tops.values() ?? []].some(top =>
          top.sources.some(entry => entry.source === source && entry.url === url))) ||
        (issues && validKey(source, issues) && issues[source].url === url) ||
        (data && validKey(source, data.charts) && data.charts[source].kind === 'official' &&
          data.charts[source].officialUrl === url)
      )
      if (!allowed) throw new Error('Unknown chart source')
      await sdk.workspace.open({ kind: 'external', url })
    },
  })
  sdk.views.on('closed', ({ value }) => {
    opening.delete(value.instance)
    views.delete(value.instance)
    songs.close(value.instance)
    playback.reset(value.instance)
  })
  sdk.views.on('slotVisibilityChanged', ({ value }) => {
    if (value.id !== 'charts' || !value.visible) return
    return sdk.views.publishSlot('charts', {
      title: '音乐榜', description: '流行歌曲与歌手',
      action: { command: 'open-charts' },
    })
  })
}
