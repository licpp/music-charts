import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'

const args = process.argv.slice(2)
const feedBase = 'https://licpp.github.io/music-charts/data/standard/'
if (!args.includes('--dry-run') && !args.includes('--help')) {
  for (const name of ['latest-v3.json', 'latest-v2.json', 'latest.json']) {
    const expected = await readFile('.local/release-feed-standard/' + name)
    const response = await fetch(feedBase + name, { signal: AbortSignal.timeout(15_000), redirect: 'error' })
    if (!response.ok || JSON.parse(expected.toString()).preview !== false ||
        !expected.equals(Buffer.from(await response.arrayBuffer()))) {
      throw new Error('The production feed does not match the verified issue: ' + name)
    }
  }
}
const published = spawnSync('vite-bmplugin', ['publish', '--release-repo', 'licpp/music-charts', ...args], {
  stdio: 'inherit',
})
if (published.error) throw published.error
process.exitCode = published.status ?? 1
