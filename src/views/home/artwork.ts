import type { ArtworkRef } from '@bilimusic/plugin-sdk'
import { view } from '@bilimusic/plugin-sdk/view'
import { artworkCandidates } from '../../artwork'

export const browserPreview = import.meta.env.DEV && !('__bilimusicPluginView' in globalThis)

type CoverRequest = { urls: string[] } | { artist: string } | { ref: ArtworkRef }
type CoverOptions = { urls?: readonly unknown[], initial?: string, artist?: string, ref?: ArtworkRef }
type Size = 'thumbnail' | 'preview'
type Entry = {
  target: Element, request: CoverRequest, size: Size, key: string,
  visible: boolean, near: boolean, failed: boolean, job?: AbortController, image?: Picture
}
type Picture = { key: string, image: HTMLImageElement, url?: string, bytes: number, owner?: Entry }

const requests = new WeakMap<Element, CoverRequest>()
const pending = new Set<Entry>()
const running = new Set<Entry>()
const pictures = new Set<Picture>()
const budget = 8 * 1024 * 1024
const bodyReservation = 2 * 768 * 1024
let bytes = 0
let frame = 0

export function cover({ urls = [], initial, artist, ref }: CoverOptions): HTMLElement {
  const target = document.createElement('span')
  target.className = initial === undefined ? 'cover' : 'cover artist-cover'
  target.setAttribute('aria-hidden', 'true')
  if (initial !== undefined) target.textContent = Array.from(initial.trim())[0] ?? '♪'
  const candidates = artworkCandidates(urls)
  if (ref && !browserPreview) requests.set(target, { ref })
  else if (candidates.length) requests.set(target, { urls: candidates })
  else if (artist && !browserPreview) requests.set(target, { artist })
  return target
}

function release(url: string) {
  void view.releaseArtwork(url).catch(() => undefined)
}

function evict(picture: Picture) {
  pictures.delete(picture)
  bytes -= picture.bytes
  if (picture.owner) picture.owner.image = undefined
  picture.image.remove()
  picture.image.removeAttribute('src')
  if (picture.url) release(picture.url)
}

function attach(entry: Entry, picture: Picture) {
  if (picture.owner) picture.owner.image = undefined
  picture.owner = entry
  entry.image = picture
  entry.target.append(picture.image)
  pictures.delete(picture)
  pictures.add(picture)
}

function cached(entry: Entry) {
  const picture = [...pictures].reverse().find(item => item.key === entry.key &&
    (!item.owner || !item.owner.target.isConnected || (!item.owner.visible && !item.owner.near)))
  if (!picture) return false
  attach(entry, picture)
  return true
}

function decode(image: HTMLImageElement, source: string, signal: AbortSignal) {
  return new Promise<boolean>(resolve => {
    function finish(ready: boolean) {
      signal.removeEventListener('abort', abort)
      image.onload = null
      image.onerror = null
      resolve(ready)
    }
    function abort() {
      finish(false)
      image.removeAttribute('src')
    }
    if (signal.aborted) return finish(false)
    signal.addEventListener('abort', abort, { once: true })
    image.onerror = () => finish(false)
    if (typeof image.decode !== 'function') image.onload = () => finish(true)
    image.src = source
    if (typeof image.decode === 'function') void image.decode().then(() => finish(true), () => finish(false))
  })
}

async function render(entry: Entry, { signal }: AbortController) {
  const { target, request, size, key } = entry
  const active = () => !signal.aborted && target.isConnected
  let lease: string | undefined
  try {
    const refs = browserPreview ? ('urls' in request ? request.urls : [])
      : 'ref' in request ? [request.ref]
      : await view.request<ArtworkRef[]>('artwork', { ...request, size }, { signal })
    for (const ref of refs) {
      if (!active()) return
      try {
        const result = browserPreview ? undefined : await view.resolveArtwork(ref, { metadata: true, size, signal })
        lease = result?.url
        const address = browserPreview ? ref : lease
        if (!address || !active()) continue
        const image = new Image()
        image.alt = ''
        image.decoding = 'async'
        image.referrerPolicy = 'no-referrer'
        if (await decode(image, address, signal) && active()) {
          const cost = result?.cost ?? image.naturalWidth * image.naturalHeight * 4 + 64 * 1024
          if (cost <= budget) {
            const picture = { key, image, url: lease, bytes: cost }
            bytes += cost
            lease = undefined
            attach(entry, picture)
            trim(0)
            return
          }
        }
      } catch {
        // Try the next provider's image.
      } finally {
        if (lease) release(lease)
        lease = undefined
      }
    }
    if (active()) entry.failed = true
  } catch {
    if (active()) entry.failed = true
  }
}

function reservation({ size }: Entry) {
  const side = size === 'preview' ? 640 : 512
  return bodyReservation + side * side * 4
}

function trim(reserved: number) {
  while (bytes + reserved > budget || pictures.size > 96) {
    const cold = [...pictures].find(item => !item.owner?.visible)
    if (!cold) break
    evict(cold)
  }
}

function schedule() {
  if (!frame) frame = requestAnimationFrame(drain)
}

function drain() {
  frame = 0
  const queue = [...pending].filter(entry =>
    !entry.image && !entry.job && !entry.failed && entry.target.isConnected && (entry.visible || entry.near))
  queue.sort((a, b) => Number(b.visible) - Number(a.visible) || Number(a.size === 'preview') - Number(b.size === 'preview'))
  for (const entry of queue) {
    if (cached(entry)) continue
    if (entry.visible) {
      // Free a lane occupied by a now-offscreen prefetch before admitting visible work.
      const prefetch = [...running].find(item => !item.visible && !item.job?.signal.aborted)
      if (prefetch) prefetch.job?.abort()
    }
    if (running.size >= 2 || (!entry.visible && running.size) ||
        (entry.size === 'preview' && [...running].some(item => item.size === 'preview'))) continue
    const reserved = reservation(entry) + [...running].reduce((sum, item) => sum + reservation(item), 0)
    // Wait for the first request to settle before evicting decoded pictures
    // just to reserve space for a second request.
    if (entry.visible && !running.size) trim(reserved)
    if (bytes + reserved > budget) continue
    const job = new AbortController()
    const timeout = window.setTimeout(() => {
      entry.failed = true
      job.abort()
    }, 12_000)
    entry.job = job
    running.add(entry)
    void render(entry, job).finally(() => {
      window.clearTimeout(timeout)
      running.delete(entry)
      entry.job = undefined
      schedule()
    })
  }
}

export function createPageArtwork(root: HTMLElement | null = null) {
  const entries = new Map<Element, Entry>()
  const update = (key: 'near' | 'visible') => (changes: IntersectionObserverEntry[]) => {
    for (const { target, isIntersecting } of changes) {
      const entry = entries.get(target)
      if (!entry) continue
      entry[key] = isIntersecting
      if (isIntersecting) {
        if (entry.image) attach(entry, entry.image)
        else if (!entry.job) cached(entry)
        pending.add(entry)
      } else if (!entry.visible && !entry.near) {
        pending.delete(entry)
        entry.failed = false
        entry.job?.abort()
      }
    }
    schedule()
  }
  const visible = typeof IntersectionObserver !== 'undefined' ? new IntersectionObserver(update('visible'), { root }) : undefined
  const near = visible ? new IntersectionObserver(update('near'), { root, rootMargin: '64px' }) : undefined
  let paused = false

  function observe(entry: Entry) {
    if (visible) {
      visible.observe(entry.target)
      near?.observe(entry.target)
    } else {
      entry.visible = true
      pending.add(entry)
      schedule()
    }
  }
  function pause() {
    if (paused) return
    paused = true
    visible?.disconnect()
    near?.disconnect()
    for (const entry of entries.values()) {
      pending.delete(entry)
      entry.visible = false
      entry.near = false
      entry.job?.abort()
    }
  }
  return {
    add(container: HTMLElement, size: Size = 'thumbnail') {
      for (const target of container.querySelectorAll('.cover')) {
        let request = requests.get(target)
        if (!request || entries.has(target)) continue
        if ('urls' in request) request = { urls: artworkCandidates(request.urls, size) }
        const key = JSON.stringify([size, request])
        const entry = { target, size, request, key, visible: false, near: false, failed: false }
        entries.set(target, entry)
        cached(entry)
        if (!paused) observe(entry)
      }
    },
    pause,
    resume() {
      if (!paused) return
      paused = false
      for (const entry of entries.values()) {
        if (!entry.image) cached(entry)
        observe(entry)
      }
    },
    dispose() {
      pause()
      for (const entry of entries.values()) {
        if (entry.image) {
          entry.image.image.remove()
          entry.image.owner = undefined
          entry.image = undefined
        }
      }
      entries.clear()
    },
  }
}
