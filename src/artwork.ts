const numberedOrigins = (host: (index: number) => string, count: number) =>
  Array.from({ length: count }, (_, index) => `https://${host(index + 1)}`)

const imageRoutes = [
  {
    origins: ['https://y.gtimg.cn'], pathPrefix: '/music/photo_new/',
    path: /^\/music\/photo_new\/T002R\d+x\d+M000[A-Za-z0-9]+\.(?:jpg|jpeg|png|webp)$/,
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
