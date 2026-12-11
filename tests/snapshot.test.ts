import { describe, expect, it } from 'vitest'
import type { Sdk } from '@bilimusic/plugin-sdk'
import { artworkCandidates, artworkPermissions, safeArtworkUrl } from '../src/artwork'
import { downloadLatest } from '../src/feed'
import { pagedFeed } from '../src/paged-feed'
import { decodeCache, encodeCache } from '../src/cache'
import { acceptableRelease, billboardChartKey, chartKeys, type Chart, type Evidence, type Snapshot } from '../src/snapshot'

const artworkUrl = 'https://y.gtimg.cn/music/photo_new/T002R300x300M000000ABCD1234xyz.jpg'
const billboardArtwork = 'https://charts-static.billboard.com/img/1994/12/mariah-carey-qmg-alliwantforchristmasisyou-7ve-180x180.jpg'
const billboardUrl = 'https://www.billboard.com/charts/hot-100/'
const retiredKey = 'billboard-global-200'
const retiredChart: Chart = { title: 'Billboard Global 200', kind: 'official', rows: [] }

function release(legacy = false): Snapshot {
  const week = '2026-12-12'
  const catalogUrl = 'https://example.org/chart'
  const sourceIssues: Snapshot['sourceIssues'] = {}
  const charts: Record<string, Chart> = {}
  const song = { id: 'track', rank: 1, title: '示例', artists: [{ id: 'artist', name: '歌手' }] }
  const rowEvidence = (key: string, rank: number): Evidence[] => [
    { source: key, rank, label: key, url: catalogUrl, issue: week, depth: 100, sourceId: String(rank), family: key },
  ]
  for (const key of chartKeys) {
    sourceIssues[key] = { issue: week, complete: true, url: catalogUrl }
    if (key === billboardChartKey) continue
    charts[key] = key === 'artists' ? {
      title: key, kind: 'artists', rows: [{ id: 'artist', rank: 1, title: '歌手', count: 1 }],
    } : { title: key, kind: 'composite', rows: [{ ...song, evidence: rowEvidence(key, 1) }] }
  }
  const issueUrl = `${billboardUrl}${week}/`
  if (legacy) {
    charts[billboardChartKey] = { title: 'Billboard Hot 100', kind: 'official', officialUrl: billboardUrl, rows: [] }
  } else {
    sourceIssues[billboardChartKey] = { issue: week, complete: true, url: issueUrl }
    charts[billboardChartKey] = {
      title: 'Billboard', kind: 'official', issue: week,
      rows: Array.from({ length: 100 }, (_, index) => {
        const rank = index + 1
        const [evidence] = rowEvidence(billboardChartKey, rank)
        return { ...song, rank, id: `hot-${rank}`, artworkUrl: billboardArtwork,
          evidence: [{ ...evidence, url: issueUrl }] }
      }),
    }
  }
  return { week, preview: false, charts, artistSongs: { artist: [song] }, sourceIssues }
}

describe('weekly release', () => {
  it('accepts all categories with Hot 100 as the sole official chart', () => {
    expect(acceptableRelease(release())).toBe(true)
    expect(acceptableRelease(release(true))).toBe(true)
  })

  it('rejects partial data and preview exports', () => {
    const snapshot = release()
    snapshot.preview = true
    expect(acceptableRelease(snapshot)).toBe(false)
    snapshot.preview = false
    delete snapshot.charts.original
    expect(acceptableRelease(snapshot)).toBe(false)
  })

  it('requires all 100 official ranks with matching source evidence', () => {
    const snapshot = release()
    const chart = snapshot.charts[billboardChartKey]
    chart.rows[0].evidence![0].rank = 2
    expect(acceptableRelease(snapshot)).toBe(false)
    chart.rows[0].evidence![0].rank = 1
    chart.rows.pop()
    expect(acceptableRelease(snapshot)).toBe(false)
  })

  it('rejects wrong legacy destinations and unauthorized source links', () => {
    const legacy = release(true)
    legacy.charts[billboardChartKey].officialUrl = 'https://www.billboard.com/charts/billboard-global-200/'
    expect(acceptableRelease(legacy)).toBe(false)
    const snapshot = release()
    snapshot.charts.original.rows[0].evidence![0].url = 'https://wrong.example.org'
    expect(acceptableRelease(snapshot)).toBe(false)
  })
})

describe('weekly snapshot cache', () => {
  it('loads old plain and encoded caches with an additional retired chart', () => {
    const snapshot = release(true)
    snapshot.charts[retiredKey] = retiredChart
    snapshot.artistSongs.artist = [{ ...snapshot.charts.acg.rows[0] }]
    const cache = encodeCache(snapshot)
    expect(cache.artistSongs.artist).toEqual([['acg', 0]])
    for (const value of [snapshot, cache]) {
      const restored = decodeCache(value)
      expect(restored?.charts['billboard-hot-100']).toEqual(snapshot.charts['billboard-hot-100'])
      expect(restored?.artistSongs).toEqual(snapshot.artistSongs)
    }
  })

  it('restores artist rows after storing references with a different artist rank', () => {
    const snapshot = release()
    const first = snapshot.charts.acg.rows[0]
    first.artworkUrl = artworkUrl
    const second = { ...first, rank: 2, id: 'another-song' }
    snapshot.charts.acg.rows.push(second)
    snapshot.artistSongs.artist = [{ ...second, rank: 1, tiedRank: 1 }, { ...first, rank: 2, tiedRank: 1 }]
    snapshot.charts.artists.rows[0].count = 2
    const cache = encodeCache(snapshot)
    expect(cache.artistSongs.artist).toEqual([['acg', 1, 1], ['acg', 0, 1]])
    expect(decodeCache(JSON.parse(JSON.stringify(cache)))).toEqual(snapshot)
    expect(decodeCache(snapshot)).toEqual(snapshot)
    cache.artistSongs.artist[0] = ['acg', 2]
    expect(decodeCache(cache)).toBeNull()
  })
})

describe('feed transport', () => {
  function server(dropLast: boolean, retired?: 'indexed' | 'part-only', legacy = false, artworkRevision?: number) {
    const snapshot = { ...release(legacy), artworkRevision }
    snapshot.charts.mandarin.rows[0].artworkUrl = artworkUrl
    snapshot.artistSongs.artist[0].artworkUrl = artworkUrl
    const files = ['a'.repeat(64) + '.json', 'b'.repeat(64) + '.json']
    const index = {
      ...snapshot, artistSongs: {}, parts: files,
      charts: Object.fromEntries(Object.entries(snapshot.charts).map(([key, chart]) =>
        [key, { ...chart, rows: [], expectedRows: chart.rows.length }])),
    }
    if (retired === 'indexed') {
      index.charts[retiredKey] = { ...retiredChart, rows: [], expectedRows: 200 }
    }
    const chartRows = Object.fromEntries(Object.entries(snapshot.charts)
      .filter(([key]) => !dropLast || key !== 'original').map(([key, chart]) => [key, chart.rows]))
    if (retired) chartRows[retiredKey] = [{ id: 'old-track', rank: 1, title: '旧榜歌曲' }]
    const response = {
      'latest.json': index,
      [files[0]]: { week: snapshot.week, charts: chartRows },
      [files[1]]: { week: snapshot.week, artistSongs: snapshot.artistSongs },
    }
    const sdk = { http: { request: async ({ url }: { url: string }) => {
      const file = url.split('/').at(-1)!
      return { status: 200, data: structuredClone(response[file]) }
    } } } as unknown as Sdk
    return sdk
  }

  it('loads the full index and transports official rows, artwork and ranks', async () => {
    const data = await downloadLatest(server(false))
    expect(data?.charts[billboardChartKey].rows.map(row => row.rank))
      .toEqual(Array.from({ length: 100 }, (_, index) => index + 1))
    expect(data?.charts[billboardChartKey].rows[0].artworkUrl).toBe(billboardArtwork)
    expect(data?.artistSongs.artist).toHaveLength(1)
    expect(data?.charts.mandarin.rows[0].artworkUrl).toBe(artworkUrl)
    expect(data?.artistSongs.artist[0].artworkUrl).toBe(artworkUrl)
  })

  it('rejects a part whose tail omits a row counted in the index', async () => {
    await expect(downloadLatest(server(true))).rejects.toThrow('omitted rows')
  })

  it.each(['indexed', 'part-only'] as const)('ignores retired chart entries in an old %s feed', async retired => {
    const data = await downloadLatest(server(false, retired, true))
    expect(data?.charts[retiredKey]).toBeUndefined()
    expect(data?.charts[billboardChartKey].rows).toEqual([])
    expect(data?.charts.original.rows).toHaveLength(1)
    expect(data?.artistSongs.artist).toHaveLength(1)
  })

  it('refreshes a link-only cache when the same week gains 100 Billboard rows', async () => {
    const data = await downloadLatest(server(false), release(true))
    expect(data?.charts[billboardChartKey].rows).toHaveLength(100)
    await expect(downloadLatest(server(false), release())).resolves.toBeNull()
    await expect(downloadLatest(server(false, undefined, true), release(true))).resolves.toBeNull()
  })

  it('refreshes verified artwork for the already cached issue only when its revision increases', async () => {
    const prior = release()
    const updated = await downloadLatest(server(false, undefined, false, 1), prior)
    expect(updated?.artworkRevision).toBe(1)
    await expect(downloadLatest(server(false, undefined, false, 1), updated)).resolves.toBeNull()
    await expect(downloadLatest(server(false), updated)).resolves.toBeNull()
  })
})

describe('artwork transport', () => {
  it('keeps artist and same-recording candidates bounded and uses compact renditions for list tiles', () => {
    const portrait = 'https://y.gtimg.cn/music/photo_new/T001R300x300M000001BLpXF2DyJe2.jpg'
    const album = 'https://y.gtimg.cn/music/photo_new/T002R500x500M000000TuW8h0AH2n4.jpg'
    const backup = 'https://p1.music.126.net/Pzxy6py26NgNmhJjYMf2RQ==/109951169724216323.jpg?param=480y480'
    expect(artworkCandidates([portrait], 'thumbnail')).toEqual([portrait.replace('300x300', '150x150')])
    expect(artworkCandidates([album, backup, backup], 'thumbnail')).toEqual([
      album.replace('500x500', '150x150'), backup.replace('480y480', '160y160'),
    ])
    expect(artworkCandidates([album, backup], 'preview')).toEqual([album, backup])
    expect(safeArtworkUrl(portrait.replace('300x300', '900x900'))).toBeUndefined()
  })

  it.each([
    artworkUrl,
    billboardArtwork,
    'https://p4.music.126.net/a_-Z/109951166666666666.jpg?param=300y300',
    'https://p2.music.126.net/pvktHNC7hTN_2dKL7Is0kw==/109951174237859282.jpg?param=480y480',
    'https://p1.music.126.net/abc_12-=/109951160000000000.jpg',
    'https://imgessl.kugou.com/stdmusic/400/20230413/20230413131617714479.jpg',
    'https://is5-ssl.mzstatic.com/image/thumb/Music/1/100x100bb.jpg',
    'https://www.billboard-japan.com/scale/rankinfo/00000123/202x_image123456.jpg',
  ])('permits %s', url => expect(safeArtworkUrl(url)).toBe(url))

  it.each([
    null,
    'http://p4.music.126.net/a/109951166666666666.jpg',
    'https://p5.music.126.net/a/109951166666666666.jpg',
    'https://p2.music.126.net/pvktHNC7hTN_2dKL7Is0kw===/109951174237859282.jpg',
    'https://p2.music.126.net/pvkt=HNC7hTN_2dKL7Is0kw/109951174237859282.jpg',
    'https://imgessl.kugou.com/stdmusic/400/20230413/../20230413131617714479.jpg',
    'https://imgessl.kugou.com/stdmusic/400/20230413/cover.svg',
    'https://imgessl.kugou.com/album/400/20230413/20230413131617714479.jpg',
    'https://imge.kugou.com/stdmusic/400/20230413/20230413131617714479.jpg',
    'https://y.gtimg.cn.other.example/music/photo_new/T002R300x300M000abc.jpg',
    'https://www.billboard-japan.com/scale/rankinfo/../../other.jpg',
    'https://charts-static.billboard.com/img/1994/12/cover.svg',
    'https://charts-static.billboard.com/other/1994/12/cover-180x180.jpg',
    'https://is5-ssl.mzstatic.com/image/thumb/%2e%2e/other.jpg',
    'https://username@is5-ssl.mzstatic.com/image/thumb/Music/100x100bb.jpg',
  ])('omits invalid or out-of-scope artwork %s', url => {
    expect(safeArtworkUrl(url)).toBeUndefined()
    const snapshot = release()
    Object.assign(snapshot.charts.mandarin.rows[0], { artworkUrl: url })
    expect(acceptableRelease(snapshot)).toBe(true)
  })

  it('scopes Kugou artwork permission to GET on stdmusic', () => {
    expect(artworkPermissions.filter(rule => rule.origin.includes('kugou'))).toEqual([
      { origin: 'https://imgessl.kugou.com', pathPrefix: '/stdmusic/', methods: ['GET'] },
    ])
  })

  it('scopes Billboard artwork permission to GET on img', () => {
    expect(artworkPermissions.filter(rule => rule.origin.includes('charts-static.billboard.com'))).toEqual([
      { origin: 'https://charts-static.billboard.com', pathPrefix: '/img/', methods: ['GET'] },
    ])
  })
})

describe('paged feed', () => {
  function fixture() {
    const snapshot = release()
    const files = new Map<string, unknown>()
    const { artistSongs: _artistSongs, ...metadata } = snapshot
    const charts = Object.fromEntries(Object.entries(snapshot.charts).map(([key, chart]) => {
      const rows = key === 'artists' ? chart.rows : []
      const pages = []
      for (let offset = rows.length; offset < chart.rows.length; offset += 40) {
        const file = (files.size + 1).toString(16).padStart(64, '0') + '.json'
        files.set('pages/' + file, { week: snapshot.week, key, offset, rows: chart.rows.slice(offset, offset + 40) })
        pages.push(file)
      }
      return [key, { ...chart, count: chart.rows.length, pages, rows }]
    }))
    const index = { ...metadata, version: 2, charts, artistTop: { featured: {}, groups: {} } }
    files.set('latest-v2.json', index)
    return { index, files }
  }

  function client(files: Map<string, unknown>, disk = new Map<string, unknown>()) {
    const requests: string[] = []
    const sdk = {
      http: { async request({ url }: { url: string }) {
        const path = new URL(url).pathname.replace('/music-charts/data/', '')
        requests.push(path)
        return files.has(path) ? { status: 200, data: files.get(path) } : { status: 404 }
      } },
      storage: {
        async get(keys: string[]) { return keys.filter(key => disk.has(key)).map(key => ({ key, value: disk.get(key) })) },
        async commit({ set, delete: remove }: { set: Record<string, unknown>, delete?: string[] }) {
          for (const key of remove ?? []) disk.delete(key)
          for (const [key, value] of Object.entries(set)) disk.set(key, value)
        },
      },
    } as unknown as Sdk
    return { feed: pagedFeed(sdk), disk, requests }
  }

  it('loads the default artist rows from the index and downloads only the requested chart page', async () => {
    const { files, index } = fixture()
    const { feed, requests } = client(files)
    const issue = (await feed.current())!
    expect(await feed.chartPage(issue, 'artists', 0)).toEqual(index.charts.artists.rows)
    expect(requests).toEqual(['latest-v2.json'])
    const pending = feed.chartPage(issue, billboardChartKey, 40)
    expect(feed.chartPage(issue, billboardChartKey, 40)).toBe(pending)
    expect((await pending).map(row => row.rank)).toEqual(Array.from({ length: 40 }, (_, i) => i + 41))
    expect(requests).toEqual(['latest-v2.json', 'pages/' + index.charts[billboardChartKey].pages[1]])
  })

  it('uses the prior index and browsed pages offline, isolates bad pages, and retries a failed part', async () => {
    const { files, index } = fixture()
    const online = client(files)
    const issue = (await online.feed.current())!
    await online.feed.chartPage(issue, 'mandarin', 0)
    await new Promise(resolve => setTimeout(resolve, 0))
    const offline = client(new Map(), online.disk)
    const prior = (await offline.feed.current())!
    expect(await offline.feed.chartPage(prior, 'mandarin', 0)).toHaveLength(1)
    const file = 'pages/' + index.charts.english.pages[0]
    const correct = files.get(file)
    files.set(file, { ...(correct as object), week: '2026-12-05' })
    await expect(online.feed.chartPage(issue, 'english', 0)).rejects.toThrow('Invalid chart page')
    files.set(file, correct)
    expect(await online.feed.chartPage(issue, 'english', 0)).toHaveLength(1)
  })
})
