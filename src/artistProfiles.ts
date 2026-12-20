import type { Sdk } from '@bilimusic/plugin-sdk'
import type { ArtistSource } from './snapshot'

export type ArtistApiIds = {
  neteaseId?: string
  qqMid?: string
}

const neteaseSourcePattern = /^netease-artist-(\d+)$/
const neteaseUrlPattern = /^https:\/\/music\.163\.com\/artist\?id=(\d+)$/
const qqSourcePattern = /^qq-artist-([A-Za-z0-9]+)$/
const qqUrlPattern = /^https:\/\/y\.qq\.com\/n\/ryqq\/singer\/([A-Za-z0-9]+)$/

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function extractArtistApiIds(sources?: readonly ArtistSource[]): ArtistApiIds {
  let neteaseId: string | undefined
  let qqMid: string | undefined
  for (const entry of sources ?? []) {
    if (!neteaseId) {
      neteaseId = neteaseSourcePattern.exec(entry.source)?.[1] ?? neteaseUrlPattern.exec(entry.url)?.[1]
    }
    if (!qqMid) {
      qqMid = qqSourcePattern.exec(entry.source)?.[1] ?? qqUrlPattern.exec(entry.url)?.[1]
    }
  }
  return { ...(neteaseId ? { neteaseId } : {}), ...(qqMid ? { qqMid } : {}) }
}

export function normalizeArtistBio(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const text = raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return text || undefined
}

async function fetchNeteaseBio(sdk: Sdk, neteaseId: string): Promise<string | undefined> {
  try {
    const response = await sdk.http.request({
      url: `https://music.163.com/api/artist/head/info/get?id=${neteaseId}`,
      method: 'GET',
      responseType: 'json',
    })
    if (response.status !== 200 || !record(response.data)) return undefined
    const data = record(response.data.data) ? response.data.data : undefined
    const artist = data && record(data.artist) ? data.artist : undefined
    return normalizeArtistBio(artist?.briefDesc)
  } catch {
    return undefined
  }
}

async function fetchQqBio(sdk: Sdk, qqMid: string): Promise<string | undefined> {
  try {
    const payload = JSON.stringify({
      req: {
        module: 'music.musichallSinger.SingerInfoInter',
        method: 'GetSingerDetail',
        param: {
          singer_mids: [qqMid],
          ex_singer: 1,
          wiki_singer: 0,
          group_singer: 0,
          pic: 0,
          photos: 0,
        },
      },
    })
    const response = await sdk.http.request({
      url: `https://u.y.qq.com/cgi-bin/musicu.fcg?data=${encodeURIComponent(payload)}`,
      method: 'GET',
      responseType: 'json',
    })
    if (response.status !== 200 || !record(response.data)) return undefined
    const req = record(response.data.req) ? response.data.req : undefined
    const data = req && record(req.data) ? req.data : undefined
    const list = Array.isArray(data?.singer_list) ? data.singer_list : undefined
    const first = list && record(list[0]) ? list[0] : undefined
    const ex = first && record(first.ex_info) ? first.ex_info : undefined
    return normalizeArtistBio(ex?.desc)
  } catch {
    return undefined
  }
}

export function createArtistBioReader(sdk: Sdk, timeoutMs = 3500) {
  const cache = new Map<string, Promise<string | undefined>>()

  async function resolve(sources?: readonly ArtistSource[]): Promise<string | undefined> {
    const { neteaseId, qqMid } = extractArtistApiIds(sources)
    if (neteaseId) {
      const bio = await fetchNeteaseBio(sdk, neteaseId)
      if (bio) return bio
    }
    if (qqMid) {
      const bio = await fetchQqBio(sdk, qqMid)
      if (bio) return bio
    }
    return undefined
  }

  return async function readArtistBio(artistId: string, sources?: readonly ArtistSource[]): Promise<string | undefined> {
    const { neteaseId, qqMid } = extractArtistApiIds(sources)
    if (!neteaseId && !qqMid) return undefined
    const key = `${artistId}:${neteaseId ?? ''}:${qqMid ?? ''}`
    let pending = cache.get(key)
    if (!pending) {
      pending = resolve(sources).then(bio => {
        if (!bio && cache.get(key) === pending) cache.delete(key)
        return bio
      })
      cache.set(key, pending)
      while (cache.size > 128) cache.delete(cache.keys().next().value!)
    }
    if (timeoutMs <= 0) return pending
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        pending,
        new Promise<undefined>(resolveTimeout => {
          timer = setTimeout(() => resolveTimeout(undefined), timeoutMs)
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
}
