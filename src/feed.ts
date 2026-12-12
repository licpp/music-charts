import type { Sdk } from '@bilimusic/plugin-sdk'
import { acceptableRelease, billboardChartKey, billboardDepth, koreanChartKey, retiredChartKey, type Snapshot } from './snapshot'

export const feedBase = 'https://licpp.github.io/music-charts/data/standard/'

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export async function downloadLatest(sdk: Sdk, prior?: Snapshot | null): Promise<Snapshot | null> {
  const get = async (path: string) => {
    const response = await sdk.http.request({ url: feedBase + path, method: 'GET', responseType: 'json' })
    if (response.status !== 200) throw new Error('Music chart data is unavailable')
    return response.data
  }
  const index = await get('latest.json')
  if (!record(index) || !Array.isArray(index.parts) || index.parts.length === 0 ||
      index.parts.length > 32 || index.parts.some(path => typeof path !== 'string' || !/^[a-f0-9]{64}\.json$/.test(path)) ||
      new Set(index.parts).size !== index.parts.length ||
      typeof index.week !== 'string' || !record(index.charts) || !record(index.artistSongs)) {
    throw new Error('Invalid music chart feed index')
  }
  if (prior && index.week < prior.week) return null
  if (prior && index.week === prior.week) {
    if (prior.charts[koreanChartKey] && !index.charts[koreanChartKey]) return null
    const billboard = index.charts[billboardChartKey]
    const hasBillboard = record(billboard) && billboard.expectedRows === billboardDepth
    const completePrior = prior.charts[billboardChartKey]?.rows.length === billboardDepth
    const artworkUpdate = typeof index.artworkRevision === 'number' &&
      Number.isSafeInteger(index.artworkRevision) && index.artworkRevision > (prior.artworkRevision ?? 0)
    if (!hasBillboard || (completePrior && !artworkUpdate)) return null
  }
  const { [retiredChartKey]: _retired, ...charts } = index.charts
  if (Object.values(charts).some(chart => !record(chart) || !Array.isArray(chart.rows) || chart.rows.length > 0 ||
      typeof chart.expectedRows !== 'number' || !Number.isSafeInteger(chart.expectedRows) || chart.expectedRows < 0) ||
      Object.keys(index.artistSongs).length > 0) {
    throw new Error('Invalid music chart feed index')
  }

  const artistSongs = Object.create(null) as Record<string, unknown[]>
  for (let start = 0; start < index.parts.length; start += 3) {
    const batch = await Promise.all(index.parts.slice(start, start + 3).map(path => get(`parts/${path}`)))
    for (const part of batch) {
      if (!record(part) || part.week !== index.week) throw new Error('Invalid music chart feed part')
      const group = part.charts ?? part.artistSongs
      if (!record(group) || (part.charts !== undefined && part.artistSongs !== undefined)) {
        throw new Error('Invalid music chart feed part')
      }
      for (const [key, rows] of Object.entries(group)) {
        if (part.charts !== undefined && key === retiredChartKey) continue
        if (!Array.isArray(rows)) throw new Error('Invalid music chart feed part')
        if (part.charts !== undefined) {
          if (!Object.prototype.hasOwnProperty.call(charts, key)) throw new Error('Unrecognized chart key')
          const chart = charts[key] as { rows: unknown[] }
          chart.rows = chart.rows.concat(rows)
        } else {
          artistSongs[key] = (artistSongs[key] ?? []).concat(rows)
        }
      }
    }
  }
  for (const value of Object.values(charts)) {
    const chart = value as { rows: unknown[], expectedRows: number }
    if (chart.rows.length !== chart.expectedRows) throw new Error('Music chart feed omitted rows')
  }
  const { parts: _parts, ...metadata } = index
  const snapshot = { ...metadata, charts, artistSongs }
  if (!acceptableRelease(snapshot)) throw new Error('Incomplete music chart feed')
  return snapshot
}
