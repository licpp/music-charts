import type { ArtworkRef } from '@bilimusic/plugin-sdk'
import { createArtworkObserver, view } from '@bilimusic/plugin-sdk/view'
import { safeArtworkUrl } from '../../artwork'

export const browserPreview = import.meta.env.DEV && !('__bilimusicPluginView' in globalThis)

const urls = new WeakMap<HTMLElement, string>()
const references = new Map<string, ArtworkRef>()
let observer: ReturnType<typeof createArtworkObserver> | undefined

export function cover(value: unknown, initial?: string): HTMLElement {
  const target = document.createElement('span')
  target.className = initial ? 'cover artist-cover' : 'cover'
  target.setAttribute('aria-hidden', 'true')
  if (initial) target.textContent = Array.from(initial.trim())[0] ?? ''
  const url = safeArtworkUrl(value)
  if (url) urls.set(target, url)
  return target
}

export function stopArtwork() {
  observer?.disconnect()
}

export function loadArtwork(container: HTMLElement) {
  if (!container.isConnected || container.closest('[hidden]')) return
  for (const target of container.querySelectorAll<HTMLElement>('.cover')) {
    const url = urls.get(target)
    if (!url) continue
    if (browserPreview) {
      if (target.firstElementChild) continue
      const image = new Image()
      image.alt = ''
      image.loading = 'lazy'
      image.decoding = 'async'
      image.referrerPolicy = 'no-referrer'
      image.addEventListener('error', () => {
        urls.delete(target)
        image.remove()
      }, { once: true })
      target.append(image)
      image.src = url
    } else if (typeof IntersectionObserver !== 'undefined') {
      observer ??= createArtworkObserver({ rootMargin: '64px' })
      observer.observe(target, async signal => {
        const existing = references.get(url)
        if (existing) return existing
        const ref = await view.request<ArtworkRef | null>('artwork', { url }, { signal })
        if (ref) references.set(url, ref)
        return ref
      }, { size: target.closest('.featured') ? 'preview' : 'thumbnail' })
    }
  }
}
