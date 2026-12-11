import { view } from '@bilimusic/plugin-sdk/view'
import type { Row } from '../../snapshot'
import type { PlayResult } from '../../list-playback'
import { browserPreview } from './artwork'
import { openSong } from './song-dialog'

type ListTarget = { chart: string } | { artist: string }
type Session = { version: number, abort: AbortController, ready?: Promise<unknown>, play?: AbortController }
let sequence = 0

const feedback: Record<PlayResult, string> = {
  played: '',
  missing: '未匹配到视频，可手选视频。',
  limited: '匹配请求较多，请稍后重试。',
}

export function createListControls(target: ListTarget) {
  let loaded = 0
  let shown = true
  let session: Session | undefined
  let lastNotice: { row: HTMLElement, status: HTMLElement } | undefined

  function clearNotice() {
    lastNotice?.row.removeAttribute('data-matching')
    if (lastNotice) {
      lastNotice.status.textContent = ''
      lastNotice.status.className = 'sr-only'
    }
    lastNotice = undefined
  }

  function syncList() {
    if (browserPreview || !shown || document.hidden || !loaded) return
    const current = session ??= { version: ++sequence, abort: new AbortController() }
    current.ready = view.request('listUpdate', { ...target, list: current.version, loaded }, { signal: current.abort.signal })
    void current.ready.catch(() => undefined)
  }

  function suspend() {
    const current = session
    if (!current) return
    session = undefined
    current.play?.abort()
    current.abort.abort()
    clearNotice()
    void view.request('listStop', { list: current.version }).catch(() => undefined)
  }

  function visibility() {
    if (document.hidden) suspend()
    else syncList()
  }

  async function play(item: HTMLElement, status: HTMLElement, row: Row, origin: HTMLButtonElement) {
    if (browserPreview) {
      openSong(row, origin)
      return
    }
    const current = session
    if (!current) return
    current.play?.abort()
    const request = new AbortController()
    current.play = request
    clearNotice()
    lastNotice = { row: item, status }
    item.dataset.matching = ''
    status.textContent = '正在匹配…'
    try {
      await current.ready
      request.signal.throwIfAborted()
      const result = await view.request<PlayResult>('playList', {
        list: current.version, id: row.id,
      }, { signal: request.signal })
      if (!request.signal.aborted) status.textContent = feedback[result]
    } catch {
      if (!request.signal.aborted) status.textContent = '播放失败，请重试。'
    } finally {
      if (current.play === request) {
        current.play = undefined
        item.removeAttribute('data-matching')
        if (status.textContent && !request.signal.aborted) status.className = 'row-feedback'
      }
    }
  }

  if (!browserPreview) document.addEventListener('visibilitychange', visibility)
  return {
    update(total: number) {
      loaded = total
      syncList()
    },
    play,
    choose(row: Row, origin: HTMLButtonElement, currentArtist?: string) {
      const current = session
      const selection = current && { list: current.version, id: row.id }
      openSong(row, origin, selection, currentArtist)
    },
    pause() {
      shown = false
      suspend()
    },
    resume() {
      shown = true
      syncList()
    },
    dispose() {
      shown = false
      suspend()
      document.removeEventListener('visibilitychange', visibility)
    },
  }
}
