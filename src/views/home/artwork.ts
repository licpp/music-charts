import type { ArtworkRef } from '@bilimusic/plugin-sdk'
import { createArtworkObserver, view } from '@bilimusic/plugin-sdk/view'
import { artworkCandidates } from '../../artwork'

export const browserPreview = import.meta.env.DEV && !('__bilimusicPluginView' in globalThis)

type CoverRequest = { urls: string[] } | { artist: string }
type CoverOptions = { urls?: readonly unknown[], initial?: string, artist?: string }
const requests = new WeakMap<Element, CoverRequest>()

export function cover({ urls = [], initial, artist }: CoverOptions): HTMLElement {
  const target = document.createElement('span')
  target.className = initial === undefined ? 'cover' : 'cover artist-cover'
  target.setAttribute('aria-hidden', 'true')
  if (initial !== undefined) target.textContent = Array.from(initial.trim())[0] ?? '♪'
  const candidates = artworkCandidates(urls)
  if (candidates.length) requests.set(target, { urls: candidates })
  else if (artist && !browserPreview) requests.set(target, { artist })
  return target
}

export function createPageArtwork() {
  const mounted = new WeakSet<Element>()
  const previewCleanup: (() => void)[] = []
  const observer = !browserPreview && typeof IntersectionObserver !== 'undefined'
    ? createArtworkObserver({ rootMargin: '64px' })
    : undefined

  return {
    add(container: HTMLElement, size: 'thumbnail' | 'preview' = 'thumbnail') {
      for (const target of container.querySelectorAll('.cover')) {
        const request = requests.get(target)
        if (!request || mounted.has(target)) continue
        if (observer) {
          observer.observe(target, signal => view.request<ArtworkRef[]>('artwork', { ...request, size }, { signal }), { size })
          mounted.add(target)
        } else if (browserPreview && 'urls' in request) {
          const urls = artworkCandidates(request.urls, size)
          const image = new Image()
          image.alt = ''
          image.loading = 'lazy'
          image.decoding = 'async'
          image.referrerPolicy = 'no-referrer'
          let next = 0
          function loadNext() {
            const url = urls[next++]
            if (url) image.src = url
            else image.remove()
          }
          image.addEventListener('error', loadNext)
          mounted.add(target)
          previewCleanup.push(() => {
            image.removeEventListener('error', loadNext)
            image.removeAttribute('src')
            image.remove()
          })
          target.append(image)
          loadNext()
        }
      }
    },
    dispose() {
      observer?.disconnect()
      for (const cleanup of previewCleanup.splice(0)) cleanup()
    },
  }
}
