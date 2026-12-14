import type { Json, Sdk } from '@bilimusic/plugin-sdk'
import { billboardChartKey, billboardDepth, chartKeys, compareIssues, koreanChartKey, legacyChartKeys, legacyCantoneseKey, rankedRows, rowBatch, validKoreanIssue, validKoreanRows, type ArtistSource, type ArtistTop, type Chart, type Row, type Snapshot } from './snapshot'
import { feedBase } from './feed'

const hash = /^[a-f0-9]{64}\.json$/
const artistId = /^artist-[a-f0-9]{24}$/
const date = /^\d{4}-\d{2}-\d{2}$/
const device = { partition: 'device' } as const
const indexKeys = ['standard-paged-index-v3', 'standard-paged-index'] as const
// Leave room for the compressed snapshot kept for legacy/offline rollback.
const partBudget = 420 * 1024
const diskDirectory = 'paged-part-directory'

export type SearchSongRow = Row & { chartLabel?: string }
export type SearchCatalog = { artists: Row[], songs: SearchSongRow[] }

type IndexedChart = Chart & { count: number, pages: string[] }
export type PagedIndex = Pick<Snapshot, 'week' | 'preview' | 'sourceIssues' | 'artworkRevision'> & {
  version: 2 | 3
  charts: Record<string, IndexedChart>
  artistTop: { featured: Record<string, string>, groups: Record<string, string> }
  search?: string[]
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function path(value: unknown): value is string {
  return typeof value === 'string' && hash.test(value)
}
function isDate(value: unknown): value is string {
  return typeof value === 'string' && date.test(value) && !Number.isNaN(Date.parse(value))
}
function https(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('https://')
}
function jsonBytes(value: unknown) {
  const json = JSON.stringify(value)
  let size = 0
  for (let index = 0; index < json.length; index++) {
    const code = json.charCodeAt(index)
    size += code < 0x80 ? 1 : code < 0x800 ? 2 : 3
    if (code >= 0xd800 && code <= 0xdbff) {
      size++
      index++ // JSON.stringify escapes lone surrogates.
    }
  }
  return size
}
function own<T>(values: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(values, key) ? values[key] : undefined
}

function artistPaths(value: unknown): value is Record<string, string> {
  return record(value) && Object.entries(value).every(([id, file]) => artistId.test(id) && path(file))
}

export function validPagedIndex(value: unknown): value is PagedIndex {
  if (!record(value) || (value.version !== 2 && value.version !== 3) || !isDate(value.week) || value.preview !== false ||
      !record(value.charts) || Object.keys(value.charts).length !== legacyChartKeys.length ||
      !record(value.sourceIssues) || !record(value.artistTop) ||
      !artistPaths(value.artistTop.featured) || Object.keys(value.artistTop.featured).length > rowBatch ||
      !record(value.artistTop.groups) ||
      !Object.entries(value.artistTop.groups).every(([prefix, file]) => /^[a-f0-9]$/.test(prefix) && path(file)) ||
      (value.search !== undefined && (!Array.isArray(value.search) || value.search.length > 16 || !value.search.every(path)))) return false
  const { charts, sourceIssues } = value
  if (!Object.values(sourceIssues).every(issue =>
    record(issue) && isDate(issue.issue) && https(issue.url))) return false
  const korean = own(charts, koreanChartKey) !== undefined
  if ((korean && (value.version !== 3 || own(charts, legacyCantoneseKey) !== undefined)) ||
      (!korean && own(sourceIssues, koreanChartKey) !== undefined)) return false
  const keys = korean ? [...chartKeys, koreanChartKey] : legacyChartKeys
  return keys.every(key => {
    const chart = own(charts, key)
    const kind = key === 'artists' ? 'artists' : (key === billboardChartKey || key === koreanChartKey) ? 'official' : 'composite'
    if (!record(chart) || chart.kind !== kind || typeof chart.title !== 'string' ||
        typeof chart.count !== 'number' || !Number.isSafeInteger(chart.count) || chart.count < 1 ||
        !rankedRows(chart.rows, sourceIssues) || !Array.isArray(chart.pages) || !chart.pages.every(path)) return false
    const embedded = (key === 'artists' || key === koreanChartKey) ? Math.min(rowBatch, chart.count) : 0
    if (chart.rows.length !== embedded || chart.pages.length !== Math.ceil((chart.count - embedded) / rowBatch)) return false
    if (new Set(chart.pages).size !== chart.pages.length) return false
    if (key === koreanChartKey) {
      return validKoreanIssue(sourceIssues[key], value.week as string, chart, chart.count) && validKoreanRows(chart.rows)
    }
    if (key !== billboardChartKey) return true
    const issue = sourceIssues[key]
    const url = 'https://www.billboard.com/charts/hot-100/'
    return chart.count === billboardDepth && record(issue) && issue.complete === true && issue.issue === chart.issue &&
      (issue.url === url || issue.url === url + chart.issue + '/')
  })
}

function validArtistRanks(rows: readonly Row[], version: PagedIndex['version']): boolean {
  if (version === 2) return rows.length <= 50
  return rows.every((row, index) => {
    const displayed = row.tiedRank ?? row.rank
    if (displayed > 50) return false
    if (row.tiedRank === undefined) return true
    return displayed === row.rank
      ? rows[index + 1]?.tiedRank === displayed
      : rows[index - 1]?.tiedRank === displayed
  })
}

function prefer(candidate: PagedIndex, current?: PagedIndex) {
  return !current || compareIssues(candidate, current) >= 0
}

export function pagedFeed(sdk: Sdk) {
  let index: PagedIndex | undefined
  let refresh: Promise<PagedIndex | undefined> | undefined
  let legacyIndex: PagedIndex | undefined
  let storedIndex: Promise<PagedIndex | undefined> | undefined
  let diskWrite = Promise.resolve()
  let diskParts: Promise<Map<string, number>> | undefined
  let lastAttempt = -Infinity
  const parts = new Map<string, Promise<unknown>>()

  async function read(key: string) {
    const [entry] = await sdk.storage.get([key], device)
    return entry?.value
  }

  function write(key: string, value: unknown) {
    return sdk.storage.commit({ ...device, set: { [key]: value as Json } }).catch(() => undefined)
  }

  async function get(relative: string) {
    const response = await sdk.http.request({ url: feedBase + relative, method: 'GET', responseType: 'json' })
    if (response.status !== 200) throw new Error('Music chart data unavailable')
    return response.data
  }

  function stored() {
    return index ? Promise.resolve(index) : storedIndex ??= sdk.storage.get([...indexKeys], device).then(entries => {
      for (const { value } of entries) {
        if (!validPagedIndex(value)) continue
        if (prefer(value, index)) index = value
        if (value.version === 2 && prefer(value, legacyIndex)) legacyIndex = value
      }
      return index
    }, () => undefined)
  }

  async function requestIndex(version: PagedIndex['version']) {
    try {
      const value = await get(`latest-v${version}.json`)
      if (validPagedIndex(value) && value.version === version) return value
    } catch {
      // The deployment may expose an older index or be offline.
    }
  }

  async function legacy(week: string) {
    await stored()
    if (legacyIndex?.week === week) return legacyIndex
    const value = await requestIndex(2)
    if (value?.week === week) return value
  }

  function current() {
    if (refresh) return refresh
    if (Date.now() - lastAttempt < 300_000) return Promise.resolve(index)
    lastAttempt = Date.now()
    refresh = (async () => {
      const previous = stored()
      const latest = await requestIndex(3) ?? await requestIndex(2)
      await previous
      if (latest?.version === 2 && prefer(latest, legacyIndex)) legacyIndex = latest
      if (latest && prefer(latest, index)) {
        index = latest
        void write(indexKeys[latest.version === 3 ? 0 : 1], latest)
      }
      return index
    })().finally(() => { refresh = undefined })
    return refresh
  }

  function remember(file: string, value: unknown) {
    const size = jsonBytes(value) + 160
    if (size > partBudget) return
    diskWrite = diskWrite.then(async () => {
      diskParts ??= read(diskDirectory).then(value => new Map(Object.entries(record(value) ? value : {}).filter(
        (entry): entry is [string, number] => path(entry[0]) && Number.isSafeInteger(entry[1]) && Number(entry[1]) > 0
      )), () => new Map())
      const directory = await diskParts
      if (directory.has(file)) return
      const next = new Map(directory)
      next.set(file, size)
      let usage = [...next.values()].reduce((sum, cost) => sum + cost, 0)
      const remove: string[] = []
      for (const [key, cost] of next) {
        if (usage <= partBudget) break
        next.delete(key)
        remove.push('paged-part-' + key)
        usage -= cost
      }
      await sdk.storage.commit({
        ...device, delete: remove,
        set: { [diskDirectory]: Object.fromEntries(next), ['paged-part-' + file]: value as Json },
      })
      diskParts = Promise.resolve(next)
    }).catch(() => undefined)
  }

  function part<T>(file: string, parse: (value: unknown) => T | undefined, cacheKey = file): Promise<T> {
    const existing = parts.get(cacheKey)
    if (existing) {
      parts.delete(cacheKey)
      parts.set(cacheKey, existing)
      return existing as Promise<T>
    }
    const pending = (async () => {
      const cached = await read('paged-part-' + file).catch(() => undefined)
      const prior = parse(cached)
      if (prior !== undefined) return prior
      const value = await get('pages/' + file)
      const result = parse(value)
      if (result === undefined) throw new Error('Invalid chart page')
      remember(file, value)
      return result
    })()
    parts.set(cacheKey, pending)
    void pending.catch(() => { if (parts.get(cacheKey) === pending) parts.delete(cacheKey) })
    while (parts.size > 96) parts.delete(parts.keys().next().value!)
    return pending
  }

  function chartPage(issue: PagedIndex, key: string, offset: number, previous: readonly Row[] = []): Promise<Row[]> {
    const chart = own(issue.charts, key)
    if (!chart || offset >= chart.count) return Promise.resolve([])
    if (offset === 0 && chart.rows.length) return Promise.resolve(chart.rows)
    if (key === koreanChartKey && previous.length !== offset) return Promise.reject(new Error('Invalid chart page offset'))
    const file = chart.pages[(offset - chart.rows.length) / rowBatch]
    return part(file, value => {
      if (!record(value) || value.week !== issue.week || value.key !== key || value.offset !== offset ||
          !rankedRows(value.rows, issue.sourceIssues, offset) ||
          value.rows.length !== Math.min(rowBatch, chart.count - offset)) return
      if (key === billboardChartKey && !value.rows.every(row =>
        row.artists?.length && row.evidence?.length === 1 && row.evidence[0].source === key &&
        row.evidence[0].rank === row.rank && row.evidence[0].depth === billboardDepth)) return
      if (key === koreanChartKey && !validKoreanRows(value.rows, previous)) return
      return value.rows
    }, `chart/${issue.week}/${key}/${offset}/${file}`)
  }

  async function artistPage(issue: PagedIndex, key: string): Promise<ArtistTop | undefined> {
    if (!artistId.test(key)) return
    let file = own(issue.artistTop.featured, key)
    if (!file) {
      const prefix = key['artist-'.length]
      const group = own(issue.artistTop.groups, prefix)
      if (!group) return
      const paths = await part(group, value => {
        if (!record(value) || value.week !== issue.week || value.prefix !== prefix) return
        const weekly = value.weekly ?? {}
        if (artistPaths(value.artists) && artistPaths(weekly) &&
            [...Object.keys(value.artists), ...Object.keys(weekly)].every(id => id.startsWith('artist-' + prefix))) {
          return { direct: value.artists, weekly }
        }
      }, `artist-group/${issue.week}/${prefix}/${group}`)
      file = own(paths.direct, key)
      if (!file) {
        const weekly = issue.version === 3 && own(paths.weekly, key)
        if (!weekly) return
        return part(weekly, value => {
          if (!record(value) || value.week !== issue.week || value.key !== key ||
              !rankedRows(value.rows, issue.sourceIssues) || !value.rows.length ||
              !validArtistRanks(value.rows, issue.version) ||
              !value.rows.every(row => row.evidence?.length && row.artists?.some(artist => artist.id === key))) return
          return { sources: [], rows: value.rows }
        }, `artist-weekly/${issue.week}/${key}/${weekly}`)
      }
    }
    return part(file, value => {
      if (!record(value) || value.week !== issue.week || value.key !== key ||
          !Array.isArray(value.sources) || !value.sources.length || !record(value.evidenceSources) ||
          !Array.isArray(value.rows) || !value.rows.length) return
      const metadata = new Map<string, ArtistSource>()
      for (const [source, entry] of Object.entries(value.evidenceSources)) {
        if (!record(entry) || entry.source !== source || typeof entry.label !== 'string' ||
            typeof entry.family !== 'string' || !https(entry.url) || !isDate(entry.issue)) return
        const weekly = own(issue.sourceIssues, source)
        if (weekly && (weekly.url !== entry.url || weekly.issue !== entry.issue)) return
        metadata.set(source, { source, label: entry.label, family: entry.family, url: entry.url, issue: entry.issue })
      }
      const sources: ArtistSource[] = []
      for (const source of new Set(value.sources)) {
        const entry = metadata.get(source)
        if (!entry || own(issue.sourceIssues, source)) return
        sources.push(entry)
      }
      const direct = new Set(sources.map(source => source.source))
      const rows: unknown[] = []
      for (const row of value.rows) {
        if (!record(row) || !Array.isArray(row.sightings)) return
        const { sightings, ...fields } = row
        const evidence = []
        for (const sighting of sightings) {
          if (!Array.isArray(sighting) || sighting.length !== 4) return
          const [source, rank, depth, sourceId] = sighting
          const info = metadata.get(source)
          if (!info || !Number.isSafeInteger(rank) || !Number.isSafeInteger(depth) ||
              rank < 1 || rank > depth || typeof sourceId !== 'string') return
          evidence.push({ ...info, rank, depth, sourceId })
        }
        if (!evidence.some(entry => direct.has(entry.source))) return
        rows.push({ ...fields, evidence })
      }
      if (!rankedRows(rows, Object.fromEntries(metadata)) || !validArtistRanks(rows, issue.version) ||
          !rows.every(row => row.artists?.some(artist => artist.id === key))) return
      return { sources, rows }
    }, `artist-v${issue.version}/${file}`)
  }

  function validSearchRow(value: unknown): value is SearchSongRow {
    return record(value) && typeof value.id === 'string' && typeof value.title === 'string' &&
      typeof value.rank === 'number' && Number.isSafeInteger(value.rank) && value.rank > 0 &&
      (value.chartLabel === undefined || typeof value.chartLabel === 'string') &&
      (value.durationMs === undefined || (typeof value.durationMs === 'number' && value.durationMs > 0)) &&
      (value.artists === undefined || (Array.isArray(value.artists) && value.artists.every(item =>
        record(item) && typeof item.id === 'string' && typeof item.name === 'string')))
  }

  async function searchCatalog(issue: PagedIndex): Promise<SearchCatalog> {
    if (!issue.search?.length) {
      return { artists: issue.charts.artists?.rows ?? [], songs: [] }
    }
    const loaded = await Promise.all(issue.search.map(file => part(file, value => {
      if (!record(value) || value.week !== issue.week || value.kind !== 'search' ||
          !Array.isArray(value.artists) || !value.artists.every(validSearchRow) ||
          !Array.isArray(value.songs) || !value.songs.every(validSearchRow)) return
      return { artists: value.artists as Row[], songs: value.songs as SearchSongRow[] }
    }, `search/${issue.week}/${file}`)))
    return {
      artists: loaded.flatMap(entry => entry.artists),
      songs: loaded.flatMap(entry => entry.songs),
    }
  }

  return { current, stored, legacy, chartPage, artistPage, searchCatalog }
}
