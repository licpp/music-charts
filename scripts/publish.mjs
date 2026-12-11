import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'

const args = process.argv.slice(2)
const indexUrl = 'https://licpp.github.io/music-charts/data/latest.json'
if (!args.includes('--dry-run') && !args.includes('--help')) {
  const expected = JSON.parse(await readFile('.local/release-feed/latest.json', 'utf8'))
  const response = await fetch(indexUrl, { signal: AbortSignal.timeout(10_000), redirect: 'error' })
  if (!response.ok) throw new Error('The production feed is unavailable')
  const published = await response.json()
  if (published.preview !== false || expected.preview !== false ||
      expected.week !== published.week || JSON.stringify(expected.parts) !== JSON.stringify(published.parts)) {
    throw new Error('The production feed does not match the verified issue')
  }
}
const published = spawnSync('vite-bmplugin', ['publish', '--release-repo', 'licpp/music-charts', ...args], {
  stdio: 'inherit',
})
if (published.error) throw published.error
process.exitCode = published.status ?? 1
