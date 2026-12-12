const numberedOrigins = (host: (index: number) => string, count: number) =>
  Array.from({ length: count }, (_, index) => `https://${host(index + 1)}`)

const imageRoutes = [
  {
    origins: ['https://circlechart.kr'], pathPrefix: '/uploadDir/albumImg/thumb/',
    path: /^\/uploadDir\/albumImg\/thumb\/(?:[0-9]{8}_)?[A-F0-9]{32}\.(?:jpg|png)$/,
  },
  {
    origins: ['https://y.gtimg.cn'], pathPrefix: '/music/photo_new/',
    path: /^\/music\/photo_new\/(?:T002R\d+x\d+M000[A-Za-z0-9]+\.(?:jpg|jpeg|png|webp)|T001R(?:150x150|300x300)M000[A-Za-z0-9]{14}\.jpg)$/,
  },
  {
    origins: numberedOrigins(index => `p${index}.music.126.net`, 4), pathPrefix: '/',
    path: /^\/[A-Za-z0-9_-]+={0,2}\/[0-9]+\.(?:jpg|jpeg|png|webp)$/,
  },
  {
    origins: ['https://imgessl.kugou.com'], pathPrefix: '/stdmusic/',
    path: /^\/stdmusic\/[1-9][0-9]*\/[0-9]{8}\/[0-9]+\.(?:jpg|jpeg|png|webp)$/,
  },
  {
    origins: numberedOrigins(index => `is${index}-ssl.mzstatic.com`, 5), pathPrefix: '/image/thumb/',
    path: /^\/image\/thumb\/.+$/,
  },
  {
    origins: ['https://www.billboard-japan.com'], pathPrefix: '/scale/rankinfo/',
    path: /^\/scale\/rankinfo\/\d+\/[^/]+\.(?:jpg|jpeg|png|webp)$/,
  },
  {
    origins: ['https://charts-static.billboard.com'], pathPrefix: '/img/',
    path: /^\/img\/[0-9]{4}\/[0-9]{2}\/[A-Za-z0-9.-]+-180x180\.jpg$/,
  },
]

export const artworkPermissions = imageRoutes.flatMap(({ origins, pathPrefix }) =>
  origins.map(origin => ({ origin, pathPrefix, methods: ['GET'] as ['GET'] })))

export function safeArtworkUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 2048 || /[^\x21-\x7e]|[\\#]/.test(value)) return
  // The plugin runtime does not need a browser URL parser to match these fixed origins.
  const match = /^(https:\/\/[^/]+)(\/[^?]*)(?:\?.*)?$/.exec(value)
  if (!match) return
  const [, origin, path] = match
  if (/(?:^|\/)\.{1,2}(?:\/|$)|%(?:2e|2f|5c|25)/i.test(path)) return
  if (imageRoutes.some(route => route.origins.includes(origin) && route.path.test(path))) return value
}

function thumbnail(url: string): string {
  if (/^https:\/\/p[1-4]\.music\.126\.net\//.test(url)) {
    return url.split('?')[0] + '?param=160y160'
  }
  if (url.startsWith('https://y.gtimg.cn/')) {
    return url.replace(/(T00[12]R)\d+x\d+(?=M000)/, (_match, prefix: string) => prefix + '150x150')
  }
  if (/^https:\/\/is[1-5]-ssl\.mzstatic\.com\//.test(url)) {
    return url.replace(/\/(\d+)x(\d+)(bb\.(?:jpg|png|webp))$/, (original, width, height, suffix) => {
      const largest = Math.max(Number(width), Number(height))
      if (largest <= 160) return original
      return '/' + Math.max(1, Math.round(Number(width) * 160 / largest)) + 'x' +
        Math.max(1, Math.round(Number(height) * 160 / largest)) + suffix
    })
  }
  if (url.startsWith('https://imgessl.kugou.com/')) {
    return url.replace(/\/stdmusic\/\d+\//, '/stdmusic/150/')
  }
  return url
}

export function artworkCandidates(values: readonly unknown[], size: 'thumbnail' | 'preview' = 'preview'): string[] {
  const urls = values.slice(0, 3).flatMap(value => safeArtworkUrl(value) ?? [])
  if (size === 'preview') return [...new Set(urls)]
  // Match the size of the list tiles so the SDK's retained budget can hold the viewport.
  // Every fallback stays a separate, verified source for the same recording.
  return [...new Set(urls.map(thumbnail))]
}

// Use the original from the same authorized artist record, keeping its list
// thumbnail as a fallback when the source or host only supports the small size.
export function portraitCandidates(values: readonly unknown[]) {
  const [original] = artworkCandidates(values, 'preview')
  return original ? [...new Set([original, thumbnail(original)])] : []
}
