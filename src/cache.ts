import { acceptableRelease, type Chart, type Row, type Snapshot } from './snapshot'

type SongReference = [chart: string, index: number, tiedRank?: number]
type CachedSnapshot = Omit<Snapshot, 'artistSongs'> & {
  cacheVersion: 1
  artistSongs: Record<string, (SongReference | Row)[]>
}

function songContent({ rank: _rank, tiedRank: _tiedRank, ...row }: Row): string {
  return JSON.stringify(row)
}

export function encodeCache(snapshot: Snapshot): CachedSnapshot {
  const index = new Map<string, SongReference>()
  for (const [chart, { rows, kind }] of Object.entries(snapshot.charts)) {
    if (kind !== 'composite') continue
    rows.forEach((row, position) => index.set(songContent(row), [chart, position]))
  }
  const artistSongs = Object.fromEntries(Object.entries(snapshot.artistSongs).map(([artist, rows]) =>
    [artist, rows.map(row => {
      const reference = index.get(songContent(row))
      if (!reference || row.tiedRank === undefined) return reference ?? row
      const tied: SongReference = [reference[0], reference[1], row.tiedRank]
      return tied
    })]))
  return { ...snapshot, cacheVersion: 1, artistSongs }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function decodeCache(value: unknown): Snapshot | null {
  if (!record(value) || value.cacheVersion !== 1) return acceptableRelease(value) ? value : null
  const { cacheVersion: _version, artistSongs: encoded, charts, ...metadata } = value
  if (!record(encoded) || !record(charts)) return null

  const artistSongs: Record<string, unknown[]> = Object.create(null)
  for (const [artist, entries] of Object.entries(encoded)) {
    if (!Array.isArray(entries)) return null
    artistSongs[artist] = entries.map((entry, rank) => {
      if (!Array.isArray(entry)) return entry
      const [chart, index, tiedRank] = entry
      if (typeof chart !== 'string' || !Number.isSafeInteger(index) || index < 0 ||
          !Object.prototype.hasOwnProperty.call(charts, chart)) return null
      const source = charts[chart] as Partial<Chart> | null
      const row = source?.kind === 'composite' && Array.isArray(source.rows) ? source.rows[index] : null
      if (!record(row)) return null
      const { tiedRank: _chartTie, ...song } = row
      return { ...song, rank: rank + 1, ...(tiedRank === undefined ? {} : { tiedRank }) }
    })
  }
  const snapshot = { ...metadata, charts, artistSongs }
  return acceptableRelease(snapshot) ? snapshot : null
}
