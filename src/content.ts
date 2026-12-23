import type { BrowseRequest, BrowseResult, ContentEntry, Json, Sdk } from '@bilimusic/plugin-sdk'
import { start } from './open.ts'
import { hash } from '@stablelib/sha256'
import { artworkCandidates, portraitCandidates } from './artwork'
import { matchingCredits } from './list-playback'
import type { PagedIndex, SearchCatalog, SearchSongRow } from './paged-feed'
import { rankSubtitle } from './rankDetails'
import {
  artistSubtitle,
  rowBatch,
  koreanChartKey,
  type Row,
  type Snapshot,
  type ArtistTop,
} from './snapshot'

type Issue = Snapshot | PagedIndex
export type SearchScope = 'artists' | 'songs'
type Read = {
  issue(): Promise<Issue | null>
  page(index: PagedIndex, chart: string, offset: number, previous: Row[]): Promise<Row[]>
  top(data: Issue, artist: string): Promise<ArtistTop | undefined>
  search?(data: Issue): Promise<SearchCatalog>
}
const charts = ['artists', 'mandarin', 'english', 'japanese', 'korean', 'acg', 'original', 'billboard-hot-100']

function revisionKey(name: string) {
  return name.split(':')[0]
}
function hashAscii(value: string) {
  return Array.from(hash(Uint8Array.from(value, (ch) => ch.charCodeAt(0))), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')
}
export function revision(data: Issue) {
  return data.week + '-' + ('version' in data ? data.version : 1) + '-' + (data.artworkRevision ?? 0)
}

function normalizeQuery(query: string) {
  const compact = query.normalize('NFKC').toLowerCase().replace(/\s+/g, '')
  // Ignore typographic separators, but preserve punctuation-only titles.
  return compact.replace(/[.·・_’'‐‑–—-]/g, '') || compact
}

export function fallbackSearchCatalog(data: Issue): SearchCatalog {
  const artists = data.charts.artists?.rows ?? []
  const byId = new Map<string, { row: Row; labels: string[] }>()
  for (const key of charts) {
    if (key === 'artists') continue
    const chart = data.charts[key]
    if (!chart) continue
    for (const row of chart.rows) {
      const label = `${chart.title} #${row.tiedRank ?? row.rank}`
      const existing = byId.get(row.id)
      if (!existing) {
        byId.set(row.id, { row, labels: [label] })
      } else {
        if (!existing.labels.includes(label)) existing.labels.push(label)
        if (row.rank < existing.row.rank) existing.row = row
      }
    }
  }
  const songs: SearchSongRow[] = [...byId.values()]
    .sort((a, b) => a.row.rank - b.row.rank || a.row.title.localeCompare(b.row.title))
    .map(({ row, labels }) => ({ ...row, chartLabel: labels.join(' · ') }))
  return { artists, songs }
}

export function matchSearchArtists(artists: readonly Row[], rawQuery: string): Row[] {
  const query = normalizeQuery(rawQuery)
  if (!query) return []
  const hits: { row: Row; score: number }[] = []
  for (const row of artists) {
    const title = normalizeQuery(row.title)
    const lead = row.leadTitle ? normalizeQuery(row.leadTitle) : ''
    let score = -1
    if (title === query) score = 0
    else if (title.startsWith(query)) score = 1
    else if (title.includes(query)) score = 2
    else if (lead && lead.includes(query)) score = 3
    if (score >= 0) hits.push({ row, score })
  }
  hits.sort((a, b) => a.score - b.score || a.row.rank - b.row.rank)
  return hits.map((hit) => hit.row)
}

export function matchSearchSongs(songs: readonly SearchSongRow[], rawQuery: string): SearchSongRow[] {
  const query = normalizeQuery(rawQuery)
  if (!query) return []
  const terms = rawQuery.trim().split(/\s+/).map(normalizeQuery).filter(Boolean)
  const hits: { row: SearchSongRow; score: number }[] = []
  for (const row of songs) {
    const title = normalizeQuery(row.title)
    const credits = (row.artists ?? []).map((item) => normalizeQuery(item.name))
    let score = -1
    if (title === query) score = 0
    else if (title.startsWith(query)) score = 1
    else if (credits.some((name) => name === query)) score = 2
    else if (title.includes(query)) score = 3
    else if (credits.some((name) => name.includes(query))) score = 4
    else if (terms.length > 1 && terms.every(term => title.includes(term) || credits.some(name => name.includes(term)))) score = 5
    if (score >= 0) hits.push({ row, score })
  }
  hits.sort((a, b) => a.score - b.score || a.row.rank - b.row.rank)
  return hits.map((hit) => hit.row)
}

export function contentRow(row: SearchSongRow, id: string, artist?: string): ContentEntry {
  const urls = artworkCandidates([row.artworkUrl, ...(row.artworkFallbacks ?? [])], 'thumbnail')
  const display = {
    title: row.title,
    sourceEntryId: id,
    rank: row.tiedRank ?? row.rank,
    ...(urls.length ? { artworkUrls: urls } : {}),
  }
  if (artist === 'directory') {
    const subtitle = artistSubtitle(row)
    return { ...display, directory: 'artist:' + row.id, ...(subtitle ? { subtitle } : {}) }
  }
  const subtitle = rankSubtitle(row) || row.chartLabel
  const artists = matchingCredits(row, artist)
  const credit = row.artists?.map((item) => item.name).join(' / ')
  const duration = row.durationMs ? { durationMs: row.durationMs } : {}
  return {
    ...display,
    artists,
    ...(subtitle ? { subtitle } : {}),
    ...duration,
    ...(credit && credit.length <= 8192 ? { artistCredit: credit } : {}),
    playback: { kind: 'match', title: row.title, artists, ...duration },
  }
}

// The published issue fixes the order. Only the requested 40-row files are read.
// The source key identifies a position, even if two positions share a recording.
export function chartSource(read: Read) {
  const issues = new Map<string, Issue>()
  const artists = new Map<string, { title: string; portraits: string[] }>()
  const orders = new Map<string, { ids: string[]; digest: string }>()
  const tops = new Map<string, ArtistTop>()
  const loading = new Map<string, Promise<ArtistTop | undefined>>()
  const catalogs = new Map<string, Promise<SearchCatalog>>()
  function remember(data: Issue) {
    const key = revision(data)
    issues.set(key, data)
    if (issues.size > 3) {
      const stale = issues.keys().next().value!
      issues.delete(stale)
      catalogs.delete(stale)
      for (const id of artists.keys()) if (id.startsWith(stale + ':')) artists.delete(id)
    }
    return key
  }
  async function issue(key: string) {
    const data = issues.get(key) ?? (await read.issue())
    if (!data || revision(data) !== key) throw new Error('榜单已更新')
    remember(data)
    return data
  }
  function catalog(key: string, data: Issue): Promise<SearchCatalog> {
    let pending = catalogs.get(key)
    if (!pending) {
      pending = (read.search ? read.search(data) : Promise.resolve(fallbackSearchCatalog(data))).catch(() => {
        if (catalogs.get(key) === pending) catalogs.delete(key)
        throw new Error('榜单搜索数据加载失败，请重新搜索')
      })
      catalogs.set(key, pending)
    }
    return pending
  }
  async function artistTop(name: string, data: Issue, id: string): Promise<ArtistTop | undefined> {
    const cached = tops.get(name)
    if (cached) return cached
    const existing = loading.get(name)
    if (existing) return existing
    const task = read.top(data, id).then(top => {
      if (top) {
        tops.set(name, top)
        if (tops.size > 24) tops.delete(tops.keys().next().value!)
      }
      return top
    }).finally(() => loading.delete(name))
    loading.set(name, task)
    return task
  }
  async function directory(name: string) {
    const [key, kind, id, fourth, ...extra] = name.split(':')
    if (extra.length) throw new Error('榜单不存在')
    const data = await issue(key)
    if (kind === 'search' && (id === 'artists' || id === 'songs') && typeof fourth === 'string') {
      let decoded = ''
      try {
        decoded = decodeURIComponent(fourth)
      } catch {
        throw new Error('无效搜索词')
      }
      const index = await catalog(key, data)
      const rows: SearchSongRow[] =
        id === 'artists' ? matchSearchArtists(index.artists, decoded) : matchSearchSongs(index.songs, decoded)
      return {
        total: rows.length,
        artist: id === 'artists' ? 'directory' : undefined,
        read: async (position: number) => rows[position],
      }
    }
    if (fourth !== undefined) throw new Error('榜单不存在')
    if (kind === 'artist' && /^artist-[a-f0-9]{24}$/.test(id)) {
      const top = await artistTop(name, data, id)
      const rows = top?.rows ?? ('version' in data ? [] : (data.artistSongs[id] ?? []))
      return { total: rows.length, artist: id, read: async (index: number) => rows[index] }
    }
    const chart = charts.includes(id) && data.charts[id]
    if (kind !== 'chart' || !chart) throw new Error('榜单不存在')
    const total = chart.count ?? chart.rows.length
    const pages = new Map<number, Promise<Row[]>>()
    const page = (offset: number): Promise<Row[]> => {
      const pending = pages.get(offset)
      if (pending) return pending
      const load = async () => {
        if (!('version' in data)) return chart.rows.slice(offset, offset + rowBatch)
        const previous: Row[] = []
        if (id === koreanChartKey) for (let i = 0; i < offset; i += rowBatch) previous.push(...(await page(i)))
        return read.page(data, id, offset, previous)
      }
      const task = load()
      pages.set(offset, task)
      return task
    }
    return {
      total,
      artist: id === 'artists' ? 'directory' : undefined,
      read: async (index: number) => (await page(index - (index % rowBatch)))[index % rowBatch],
    }
  }
  async function browse(request: BrowseRequest): Promise<BrowseResult> {
    const { directory: name, entries, orderOffset, limit = 40 } = request
    const [baseKey, manual, ...extra] = name.split('/')
    const binding = manual?.match(/^r(0|[1-9]\d*)-(BV[a-zA-Z0-9]{10})-([1-9]\d*)$/)
    if (extra.length || (manual !== undefined && !binding)) throw new Error('无效分 P')
    const list = await directory(baseKey)
    const directoryOnly = list.artist === 'directory'
    const total = list.total
    if (binding && (directoryOnly || Number(binding[1]) >= total)) throw new Error('无效分 P')
    const base = { directory: name, listRevision: name, reread: !directoryOnly, total }
    if (request.listRevision && request.listRevision !== name) throw new Error('榜单已更新')
    const offset = Number(request.cursor ?? 0)
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > total) throw new Error('无效分页')
    const end = Math.min(total, offset + Math.min(rowBatch, limit))
    const rows = async (indices: number[]) =>
      Promise.all(
        indices.map(async (index) => {
          if (!Number.isSafeInteger(index) || index < 0 || index >= total) throw new Error('无效歌曲位置')
          const row = await list.read(index)
          if (!row) throw new Error('榜单不完整')
          const entry = contentRow(row, directoryOnly ? row.id : 'r' + index, list.artist)
          if (directoryOnly) {
            const portraits = portraitCandidates([row.artworkUrl, ...(row.artworkFallbacks ?? [])])
            artists.set(revisionKey(name) + ':' + row.id, { title: row.title, portraits })
          }
          if (binding && !directoryOnly && Number(binding[1]) === index) {
            entry.playback = {
              kind: 'source',
              source: { provider: 'bilibili', videoId: binding[2], partId: binding[3] },
            }
          }
          return entry
        }),
      )
    if (entries)
      return {
        ...base,
        items: await rows(entries.map((id) => (/^r(0|[1-9]\d*)$/.test(id) ? Number(id.slice(1)) : -1))),
      }
    let order
    if (!directoryOnly && total && offset === 0) {
      let cache = orders.get(name)
      if (!cache) {
        const ids = Array.from({ length: total }, (_, i) => 'r' + i)
        cache = { ids, digest: hashAscii(JSON.stringify(ids)) }
        orders.set(name, cache)
        if (orders.size > 24) orders.delete(orders.keys().next().value!)
      }
      const from = orderOffset ?? 0
      order = { offset: from, digest: cache.digest, ids: cache.ids.slice(from, from + 200) }
    }
    if (orderOffset !== undefined) return { ...base, order, items: [] }
    const items = await rows(Array.from({ length: end - offset }, (_, i) => i + offset))
    return { ...base, items, ...(order ? { order } : {}), ...(end < total ? { next: String(end) } : {}) }
  }
  return { remember, artists, browse, issue, catalog, artistTop }
}

export function installContent(sdk: Sdk, read: Read) {
  const source = chartSource(read)
  sdk.extensions.provide(
    { id: 'library', contract: 'bilimusic.content.browse', version: 1 },
    async ({ input }) => (await source.browse(input as BrowseRequest)) as Json,
  )
  let headerSearch = false
  let navigation = false
  let openedIssue = ''
  let lastTab = 'artists'
  // Artwork handles belong to a page instance. Never reuse them across pages.
  let page = ''
  const avatars = new Map<string, string>()
  start.set(sdk, async () => {
    const info = await sdk.host.getInfo()
    if (!info.protocols?.['standard-ui'] || !info.protocols['player.queue-entries']) {
      await sdk.views.open('home')
      return
    }
    const data = await read.issue()
    if (!data) throw new Error('榜单暂时无法读取')
    headerSearch = info.features?.includes('standard-ui.header-search') ?? false
    const nextNavigation = info.protocols['standard-navigation'] === 1
    const rev = source.remember(data)
    if (openedIssue === rev && navigation === nextNavigation) {
      await sdk.views.open('board')
      return
    }
    navigation = nextNavigation
    await sdk.views.open('board', { issue: rev, tab: lastTab, ...(headerSearch && { headerSearch: true }), ...(navigation && { navigation }) })
    openedIssue = rev
  })
  sdk.views.handle('board', {
    async select(input, window) {
      const { issue, tab, artist, query, searchTab } = input as {
        issue: string
        tab: string
        artist?: string
        query?: string
        searchTab?: SearchScope
      }
      const data = await source.issue(issue)
      if (!charts.includes(tab)) throw new Error('未知榜单')
      lastTab = tab
      const state = {
        issue,
        tab,
        ...(query ? { query } : {}),
        ...(searchTab ? { searchTab } : {}),
        ...(headerSearch && { headerSearch: true }), ...(navigation && { navigation }),
      }
      if (!artist) return { issue, tab, ...(headerSearch && { headerSearch: true }), ...(navigation && { navigation }) }
      let row = source.artists.get(issue + ':' + artist)
      if (!row && query) {
        const index = await source.catalog(issue, data)
        const found = index.artists.find((item) => item.id === artist)
        if (found) {
          row = {
            title: found.title,
            portraits: portraitCandidates([found.artworkUrl, ...(found.artworkFallbacks ?? [])]),
          }
          source.artists.set(issue + ':' + artist, row)
        }
      }
      if (!row || (tab !== 'artists' && !query)) throw new Error('未知歌手')
      const { title, portraits } = row
      if (!navigation) return { ...state, artist, title }
      if (window !== page) {
        page = window
        avatars.clear()
      }
      const avatarTask = (async () => {
        for (const url of portraits) {
          const ref = avatars.get(url) ?? (await sdk.views.referenceArtwork({ url }).catch(() => undefined))
          if (window !== page) break
          if (ref) {
            avatars.set(url, ref)
            return ref
          }
        }
        return undefined
      })()
      // A local artwork handle is cheap. Network requests must never gate navigation.
      const avatar = await avatarTask
      return { ...state, artist, title, ...(avatar && { avatar }) }
    },
    async searchVideos(input) {
      const { query, issue, tab } = input as { query: string; issue: string; tab: string }
      if (typeof query !== 'string' || !query.trim() || query.length > 120 || !charts.includes(tab)) throw new Error('无效搜索词')
      await source.issue(issue)
      await sdk.workspace.open({ kind: 'search', query: query.trim() })
      return { issue, tab, query, artistCount: 0, songCount: 0, searchTab: 'songs', headerSearch, navigation }
    },
    async search(input) {
      const { issue, tab, query, searchTab, explicitScope } = input as {
        issue: string
        tab: string
        query?: string
        searchTab?: SearchScope
        explicitScope?: boolean
      }
      const data = await source.issue(issue)
      if (!charts.includes(tab)) throw new Error('未知榜单')
      const raw = typeof query === 'string' ? query.slice(0, 120) : ''
      const trimmed = raw.trim()
      if (!trimmed) {
        return { issue, tab, query: '', ...(headerSearch && { headerSearch: true }), ...(navigation && { navigation }) }
      }
      const index = await source.catalog(issue, data)
      const matchedArtists = matchSearchArtists(index.artists, trimmed)
      const matchedSongs = matchSearchSongs(index.songs, trimmed)
      let scope: SearchScope = searchTab === 'artists' || searchTab === 'songs' ? searchTab : tab === 'artists' ? 'artists' : 'songs'
      if (!explicitScope) {
        if (scope === 'artists' && matchedArtists.length === 0 && matchedSongs.length > 0) scope = 'songs'
        else if (scope === 'songs' && matchedSongs.length === 0 && matchedArtists.length > 0) scope = 'artists'
      }
      return {
        issue,
        tab,
        query: raw,
        searchTab: scope,
        artistCount: matchedArtists.length,
        songCount: matchedSongs.length,
        ...(headerSearch && { headerSearch: true }), ...(navigation && { navigation }),
      }
    },
  })
  return source
}
