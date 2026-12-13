export const billboardChartKey = 'billboard-hot-100'
export const billboardDepth = 100
export const koreanChartKey = 'korean'
export const legacyCantoneseKey = 'cantonese'
const circleDepth = 200
const circlePage = 'https://circlechart.kr/page_chart/onoff.circle'
const circleWeek = /^[0-9]{4}(?:0[1-9]|[1-4][0-9]|5[0-3])$/
export const rowBatch = 40
const billboardUrl = 'https://www.billboard.com/charts/hot-100/'

export const chartKeys = ['mandarin', 'english', 'japanese', 'acg', 'original', billboardChartKey, 'artists'] as const
export const legacyChartKeys = [...chartKeys, legacyCantoneseKey] as const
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
  id: string, title: string, rank: number, count?: number, leadTitle?: string, durationMs?: number,
  artists?: Artist[], evidence?: Evidence[], availability?: Availability[], delta?: number,
  tiedRank?: number, supplemental?: boolean, artworkUrl?: string, artworkFallbacks?: string[]
}
export function sourceRank(entry: Evidence) {
  const clean = (text: string) => typeof text === 'string' ? text.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim() : ''
  const issue = clean(entry.issue)
  return {
    label: clean(entry.label) || clean(entry.source),
    rank: '第 ' + entry.rank + ' 名',
    date: calendarDate(issue) ? issue : '',
  }
}

export function artistSubtitle(row: Row) {
  const count = row.count ? '本期上榜 ' + row.count + ' 首' : ''
  const title = typeof row.leadTitle === 'string' && row.leadTitle.length <= 160 ? row.leadTitle : ''
  return [count, title].filter(Boolean).join(' · ')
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
  sourceIssues: Record<string, { issue: string, complete: boolean, url: string,
    periodBegin?: string, timeKey?: string, depth?: number, observed?: number, count?: number }>
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function calendarDate(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value
}

export function validKoreanIssue(issue: unknown, week: string, chart: { issue?: unknown }, count: number): boolean {
  if (!record(issue) || issue.complete !== true || !calendarDate(week) ||
      !calendarDate(issue.issue) || !calendarDate(issue.periodBegin) ||
      typeof issue.timeKey !== 'string' || !circleWeek.test(issue.timeKey) ||
      issue.issue !== chart.issue || issue.depth !== circleDepth || issue.observed !== circleDepth ||
      issue.count !== count || !Number.isInteger(count) || count < 1 || count > circleDepth) return false
  const begin = Date.parse(issue.periodBegin)
  const end = Date.parse(issue.issue)
  const day = 86_400_000
  const lag = Date.parse(week) - end
  const [year, target] = [issue.timeKey.slice(0, 4), issue.timeKey.slice(4)]
  return new Date(begin).getUTCDay() === 0 && end - begin === 6 * day && lag >= 0 && lag <= 7 * day &&
    issue.url === `${circlePage}?nationGbn=T&serviceGbn=ALL&targetTime=${target}&hitYear=${year}&termGbn=week&yearTime=3`
}

export function validKoreanRows(rows: readonly Row[], previous: readonly Row[] = []): boolean {
  const sources = new Set(previous.map(row => row.evidence?.[0]?.sourceId))
  const ids = new Set(previous.map(row => row.id))
  const recordings = new Set(previous.map(koreanRecording))
  let rank = previous.at(-1)?.evidence?.[0]?.rank ?? 0
  return rows.every(row => {
    const evidence = row.evidence?.[0]
    const recording = koreanRecording(row)
    if (!row.artists?.length || row.artists.some(artist => !artist.name) || row.tiedRank !== undefined ||
        row.evidence?.length !== 1 || !evidence || evidence.source !== koreanChartKey ||
        evidence.family !== 'circle' || evidence.depth !== circleDepth ||
        evidence.rank <= rank || evidence.rank > circleDepth ||
        typeof evidence.sourceId !== 'string' || !/^[1-9][0-9]*$/.test(evidence.sourceId) ||
        sources.has(evidence.sourceId) || ids.has(row.id) || recordings.has(recording)) return false
    rank = evidence.rank
    ids.add(row.id)
    sources.add(evidence.sourceId)
    recordings.add(recording)
    return true
  })
}

function koreanRecording(row: Row): string {
  return JSON.stringify([row.title, row.artists?.[0]?.name ?? ''].map(text => text.normalize('NFKC').toLowerCase()))
}

export function compareIssues(
  candidate: Pick<Snapshot, 'week' | 'charts' | 'artworkRevision'> & { version?: number },
  current: Pick<Snapshot, 'week' | 'charts' | 'artworkRevision'> & { version?: number },
): number {
  return candidate.week.localeCompare(current.week) ||
    Number(Object.prototype.hasOwnProperty.call(candidate.charts, koreanChartKey)) -
      Number(Object.prototype.hasOwnProperty.call(current.charts, koreanChartKey)) ||
    (candidate.version ?? 0) - (current.version ?? 0) ||
    (candidate.artworkRevision ?? 0) - (current.artworkRevision ?? 0)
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
  const korean = charts[koreanChartKey]
  if (korean !== undefined || sourceIssues[koreanChartKey] !== undefined) {
    if (!record(korean) || typeof korean.title !== 'string' || korean.kind !== 'official' ||
        !rankedRows(korean.rows, sourceIssues) || !validKoreanIssue(sourceIssues[koreanChartKey], value.week, korean, korean.rows.length) ||
        !validKoreanRows(korean.rows)) return false
  }
  const required = korean === undefined || charts[legacyCantoneseKey] !== undefined ? legacyChartKeys : chartKeys
  return required.every(key => {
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
