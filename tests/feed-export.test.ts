import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { validPagedIndex } from '../src/paged-feed'
import { compareIssues } from '../src/snapshot'
import seed from '../src/generated/artist-index.json'

it.skipIf(!process.env.FEED)('accepts refreshed pages with the shipped client', () => {
  for (const file of ['latest-v2.json', 'latest-v3.json']) {
    const index = JSON.parse(readFileSync(join(process.env.FEED!, file), 'utf8'))
    expect(validPagedIndex(index)).toBe(true)
    if (index.version === 3) {
      expect(compareIssues(index, seed as any)).toBeGreaterThanOrEqual(0)
      expect(index.charts.artists.rows.some((row: { artworkUrl?: string }) => row.artworkUrl)).toBe(true)
    }
  }
})
