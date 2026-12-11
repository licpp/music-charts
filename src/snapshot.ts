export const billboardChartKey = 'billboard-hot-100'
export const billboardDepth = 100
const billboardUrl = 'https://www.billboard.com/charts/hot-100/'

export const chartKeys = ['mandarin', 'cantonese', 'english', 'japanese', 'acg', 'original',
  billboardChartKey, 'artists'] as const
export const retiredChartKey = 'billboard-global-200'

export type Artist = { id: string, name: string }
export type Evidence = {
  source: string, label: string, rank: number, url: string, issue: string,
  depth: number, sourceId: string, family: string
}
export type Availability = {
  source: string, label: string, state: 'outside_chart' | 'restricted' | 'unresolved' | 'source_unavailable',
  limit?: number, evidence?: string
}
export type Row = {
  id: string, title: string, rank: number, count?: number, durationMs?: number,
  artists?: Artist[], evidence?: Evidence[], availability?: Availability[], delta?: number,
  tiedRank?: number, supplemental?: boolean, artworkUrl?: string, artworkFallbacks?: string[]
}
export type ArtistSource = { source: string, label: string, url: string, issue: string, family: string }
export type ArtistTop = { sources: ArtistSource[], rows: Row[] }
export type Chart = { title: string, kind: 'composite' | 'official' | 'artists', rows: Row[], count?: number, issue?: string, officialUrl?: string }
export type Snapshot = {
  week: string
  preview: boolean
  artworkRevision?: number
  charts: Record<string, Chart>
  artistSongs: Record<string, Row[]>
  artistTop?: Record<string, ArtistTop>
  sourceIssues: Record<string, { issue: string, complete: boolean, url: string }>
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function calendarDate(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value))
}

export function rankedRows(value: unknown, issues: Record<string, unknown>, offset = 0): value is Row[] {
  const ids = new Set<string>()
  return Array.isArray(value) && value.every((row, index) => {
    if (!record(row) || row.rank !== offset + index + 1 || typeof row.id !== 'string' ||
        !row.id || ids.has(row.id) || typeof row.title !== 'string' || !row.title ||
        (row.supplemental !== undefined && typeof row.supplemental !== 'boolean') ||
        (row.durationMs !== undefined && (typeof row.durationMs !== 'number' ||
          !Number.isSafeInteger(row.durationMs) || row.durationMs < 1))) return false
    ids.add(row.id)
    if (row.tiedRank !== undefined && (typeof row.tiedRank !== 'number' || !Number.isSafeInteger(row.tiedRank) ||
        row.tiedRank < 1 || row.tiedRank > row.rank)) return false
    if (row.artists !== undefined && (!Array.isArray(row.artists) ||
        !row.artists.every(artist => record(artist) && typeof artist.id === 'string' && typeof artist.name === 'string'))) {
      return false
    }
    return row.evidence === undefined || (Array.isArray(row.evidence) &&
      row.evidence.every(entry => {
        if (!record(entry) || typeof entry.source !== 'string') return false
        const issue = issues[entry.source]
        return record(issue) && issue.url === entry.url && issue.issue === entry.issue &&
          Number.isSafeInteger(entry.rank) && typeof entry.rank === 'number' && entry.rank > 0
      }))
  })
}

export function acceptableRelease(value: unknown): value is Snapshot {
  if (!record(value) || value.preview !== false || !calendarDate(value.week) ||
      !record(value.charts) || !record(value.artistSongs) || !record(value.sourceIssues)) return false
  const { charts, artistSongs, sourceIssues } = value
  if (!Object.entries(sourceIssues).every(([key, issue]) => key === retiredChartKey ||
      (record(issue) && calendarDate(issue.issue) && typeof issue.url === 'string' &&
       issue.url.startsWith('https://')))) return false
  return chartKeys.every(key => {
    const chart = charts[key]
    if (!record(chart) || typeof chart.title !== 'string' || !rankedRows(chart.rows, sourceIssues)) {
      return false
    }
    if (key === billboardChartKey) {
      if (chart.kind !== 'official') return false
      // Older releases only stored the link. Their other categories are still usable.
      if (!chart.rows.length) return chart.officialUrl === billboardUrl
      const issue = sourceIssues[key]
      return chart.rows.length === billboardDepth && record(issue) && issue.complete === true &&
        calendarDate(chart.issue) && chart.issue === issue.issue &&
        (issue.url === billboardUrl || issue.url === `${billboardUrl}${chart.issue}/`) &&
        chart.rows.every(row => row.artists?.length && row.artists.every(artist => artist.name) &&
          row.evidence?.length === 1 && row.evidence[0].source === key &&
          row.evidence[0].rank === row.rank && row.evidence[0].depth === billboardDepth)
    }
    if (!chart.rows.length) return false
    if (key === 'artists') {
      return chart.kind === 'artists' && chart.rows.every(row => {
        const songs = artistSongs[row.id]
        return rankedRows(songs, sourceIssues) && songs.length > 0 && row.count === songs.length
      })
    }
    return chart.kind === 'composite' && chart.rows.every(row => Boolean(row.evidence?.length))
  })
}
