import type { BrowseRequest, BrowseResult, ContentEntry, Json, Sdk } from '@bilimusic/plugin-sdk'
import { start } from './open.ts'
import { hash } from '@stablelib/sha256'
import { artistProfile } from './artistProfiles'
import { artworkCandidates, portraitCandidates } from './artwork'
import { matchingCredits } from './list-playback'
import type { PagedIndex } from './paged-feed'
import { artistSubtitle, sourceRank, rowBatch, koreanChartKey, type Row, type Snapshot, type ArtistTop } from './snapshot'

type Issue = Snapshot | PagedIndex
type Read = {
  issue(): Promise<Issue | null>
  page(index: PagedIndex, chart: string, offset: number, previous: Row[]): Promise<Row[]>
  top(data: Issue, artist: string): Promise<ArtistTop | undefined>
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

// Send complete TSV rows as ordinary text so older standard pages can
// still display them. A missing issue leaves the third field empty.
function sourceRanks(row: Row) {
  let subtitle = ''
  for (const entry of row.evidence ?? []) {
    const { label, rank, date } = sourceRank(entry)
    const line = [label, rank, date].join('\t')
    const next = subtitle ? subtitle + '\n' + line : line
    if (next.length <= 512) subtitle = next
  }
  return subtitle
}

export function contentRow(row: Row, id: string, artist?: string): ContentEntry {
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
  const subtitle = sourceRanks(row)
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
  const tops = new Map<string, Row[]>()
  function remember(data: Issue) {
    const key = revision(data)
    issues.set(key, data)
    if (issues.size > 3) {
      const stale = issues.keys().next().value!
      issues.delete(stale)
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
  async function directory(name: string) {
    const [key, kind, id, ...extra] = name.split(':')
    if (extra.length) throw new Error('榜单不存在')
    const data = await issue(key)
    if (kind === 'artist' && /^artist-[a-f0-9]{24}$/.test(id)) {
      let rows = tops.get(name)
      if (!rows) {
        const top = await read.top(data, id)
        rows = top?.rows ?? ('version' in data ? [] : (data.artistSongs[id] ?? []))
        tops.set(name, rows)
        if (tops.size > 24) tops.delete(tops.keys().next().value!)
      }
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
  return { remember, artists, browse, issue }
}

export function installContent(sdk: Sdk, read: Read) {
  const source = chartSource(read)
  sdk.extensions.provide(
    { id: 'library', contract: 'bilimusic.content.browse', version: 1 },
    async ({ input }) => (await source.browse(input as BrowseRequest)) as Json,
  )
  let navigation = false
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
    navigation = info.protocols['standard-navigation'] === 1
    await sdk.views.open('board', { issue: source.remember(data), tab: 'artists', ...(navigation && { navigation }) })
  })
  sdk.views.handle('board', {
    async select(input, window) {
      const { issue, tab, artist } = input as { issue: string; tab: string; artist?: string }
      await source.issue(issue)
      if (!charts.includes(tab)) throw new Error('未知榜单')
      const state = { issue, tab, ...(navigation && { navigation }) }
      if (!artist) return state
      const row = source.artists.get(issue + ':' + artist)
      if (!row || tab !== 'artists') throw new Error('未知歌手')
      const { title, portraits } = row
      if (!navigation) return { issue, tab, artist, title }
      if (window !== page) {
        page = window
        avatars.clear()
      }
      const bio = artistProfile(artist, title)
      let avatar: string | undefined
      for (const url of portraits) {
        avatar = avatars.get(url) ?? await sdk.views.referenceArtwork({ url }).catch(() => undefined)
        if (window !== page) break
        if (avatar) {
          avatars.set(url, avatar)
          break
        }
      }
      return { ...state, artist, title, ...(avatar && { avatar }), ...(bio && { bio }) }
    },
  })
  return source
}
