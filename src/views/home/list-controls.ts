import { view } from '@bilimusic/plugin-sdk/view'
import type { Row } from '../../snapshot'
import type { PlayResult } from '../../list-playback'
import { browserPreview } from './artwork'
import { button, el } from './dom'
import { openSong } from './song-dialog'

type ListTarget = { chart: string } | { artist: string }
type MatchProgress = { more: boolean, id?: string, matched?: boolean, retryAt?: number }
type Session = {
  version: number
  abort: AbortController
  timer?: number
  poll?: AbortController
  play?: AbortController
  update: number
}
const interval = 700
let sequence = 0

const feedback: Record<PlayResult, string> = {
  played: '',
  missing: '未匹配到视频，可在更多中手选。',
  empty: '暂无已匹配歌曲。',
  limited: '匹配请求较多，请稍后重试。',
}

export function createListControls(target: ListTarget) {
  let loaded = 0
  let shown = true
  let session: Session | undefined
  let paging = false
  let choosing = false
  let lastNotice: HTMLElement | undefined
  const matched = new Set<string>()
  const count = el('span', '', 'match-count')
  const notice = el('p', '', 'empty')
  notice.setAttribute('role', 'status')
  const all = button('▶ 播放全部', () => { void play(notice) }, 'action play-all')
  const controls = el('div', '', 'list-controls')
  controls.hidden = true
  controls.append(count, all, notice)

  function syncCount() {
    count.textContent = browserPreview || !loaded ? '' : matched.size + ' 首已匹配'
  }

  function mark(id: string) {
    matched.add(id)
    syncCount()
  }

  function interruptPoll(current: Session) {
    window.clearTimeout(current.timer)
    current.poll?.abort()
    current.poll = undefined
  }

  function schedule(current: Session, delay = interval) {
    if (current !== session || current.poll || current.play || paging || choosing) return
    window.clearTimeout(current.timer)
    current.timer = window.setTimeout(async () => {
      if (current !== session || document.hidden) return
      const request = new AbortController()
      current.poll = request
      let progress: MatchProgress | undefined
      try {
        progress = await view.request<MatchProgress>('matchNext', { list: current.version }, { signal: request.signal })
        if (!request.signal.aborted && progress?.id && progress.matched) mark(progress.id)
      } catch {
        // An explicit play attempt is still available if background work is interrupted.
      } finally {
        if (current.poll === request) current.poll = undefined
      }
      if (!request.signal.aborted && progress?.more) {
        const wait = progress.retryAt === undefined ? interval : progress.retryAt - Date.now()
        schedule(current, Math.min(600_000, Math.max(interval, wait)))
      }
    }, delay)
  }

  function syncList(refresh = false) {
    controls.hidden = !loaded
    syncCount()
    if (browserPreview || !shown || document.hidden || !loaded) return
    const current = session ??= { version: ++sequence, abort: new AbortController(), update: 0 }
    const update = ++current.update
    void view.request<string[]>('listUpdate', { ...target, list: current.version, loaded }, { signal: current.abort.signal })
      .then(ids => {
        if (current !== session || update !== current.update) return
        if (update === 1 || refresh) matched.clear()
        for (const id of ids) matched.add(id)
        syncCount()
        schedule(current)
      }).catch(() => undefined)
  }

  function suspend() {
    const current = session
    if (!current) return
    session = undefined
    interruptPoll(current)
    current.play?.abort()
    current.abort.abort()
    lastNotice?.replaceChildren()
    void view.request('listStop', { list: current.version }).catch(() => undefined)
  }

  function visibility() {
    if (document.hidden) suspend()
    else syncList()
  }

  async function play(status: HTMLElement, row?: Row, origin?: HTMLButtonElement) {
    if (browserPreview) {
      if (row && origin) openSong(row, origin)
      else status.textContent = '请在 BiliMusic 中播放。'
      return
    }
    const current = session
    if (!current) return
    // Desktop serializes worker invocations. Cancel the background view request
    // before sending the click so the host can release that invocation.
    interruptPoll(current)
    current.play?.abort()
    const request = new AbortController()
    current.play = request
    lastNotice?.replaceChildren()
    lastNotice = status
    if (row && !matched.has(row.id)) status.textContent = '正在匹配…'
    try {
      // Keep the player call in this click's request, including its own match.
      const result = await view.request<PlayResult>('playList', {
        list: current.version, ...(row && { id: row.id }),
      }, { signal: request.signal })
      if (request.signal.aborted) return
      if (result === 'played' && row) mark(row.id)
      status.textContent = feedback[result]
    } catch {
      if (request.signal.aborted) return
      status.textContent = '播放失败，请重试。'
      syncList(true)
    } finally {
      if (current.play === request) {
        current.play = undefined
        schedule(current)
      }
    }
  }

  if (!browserPreview) document.addEventListener('visibilitychange', visibility)

  return {
    controls,
    update(total: number) {
      loaded = total
      syncList()
    },
    setPaging(value: boolean) {
      paging = value
      if (!session) return
      if (paging) interruptPoll(session)
      else schedule(session)
    },
    play,
    choose(row: Row, origin: HTMLButtonElement) {
      const current = session
      const selection = current && { list: current.version, id: row.id }
      choosing = true
      if (current) interruptPoll(current)
      openSong(row, origin, selection, () => {
        if (current === session) mark(row.id)
      }, () => {
        choosing = false
        if (session) schedule(session)
      })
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
