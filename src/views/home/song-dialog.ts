import type { SdkValue, VideoCandidate } from '@bilimusic/plugin-sdk'
import { view } from '@bilimusic/plugin-sdk/view'
import type { SongSelection } from '../../list-playback'
import type { Row } from '../../snapshot'
import { browserPreview, cover, createPageArtwork } from './artwork'
import { button, el } from './dom'

type Candidate = Pick<VideoCandidate, 'candidate' | 'title' | 'uploader' | 'durationMs' | 'playCount' | 'artwork'>

function playCount(value?: number) {
  if (value === undefined || value < 0) return ''
  if (value < 10_000) return value.toLocaleString('zh-CN') + ' 次播放'
  return (value / 10_000).toLocaleString('zh-CN', { maximumFractionDigits: 1 }) + ' 万次播放'
}
type Part = { ref: string, title: string, durationMs?: number }

function duration(value?: number) {
  if (!value || value < 0) return ''
  const seconds = Math.floor(value / 1000)
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0')
}

export function openSong(row: Row, origin: HTMLButtonElement, selection?: SongSelection, currentArtist?: string) {
  const artists = row.artists ?? []
  const first = artists.find(artist => artist.id === currentArtist) ?? artists[0]
  const credits = (artists.length > 4
    ? [first, artists.find(artist => artist !== first)].flatMap(artist => artist ? [artist.name] : [])
    : artists.map(artist => artist.name))
  const query = [row.title, ...credits].join(' ').slice(0, 1024)
  openSearch(query, origin, row.title, credits.join('、'), selection)
}

let operation = 0

export function openSearch(
  query: string, origin: HTMLButtonElement, title: string, credits = '',
  selection?: SongSelection,
) {
  const dialog = el('dialog', '', 'song-dialog')
  const header = el('header', '', 'dialog-heading')
  const heading = el('h2', title)
  heading.id = 'song-title'
  heading.tabIndex = -1
  heading.setAttribute('autofocus', '')
  const subtitle = el('p', credits, 'credits')
  const copy = el('div')
  copy.append(heading)
  if (credits) copy.append(subtitle)
  header.append(copy, button('关闭', () => dialog.close(), 'action dialog-close'))
  dialog.setAttribute('aria-labelledby', heading.id)

  const form = el('form', '', 'search-form')
  const input = el('input')
  input.type = 'search'
  input.value = query
  input.maxLength = 1024
  input.setAttribute('aria-label', 'B 站视频关键词')
  const search = el('button', browserPreview ? '在 B 站搜索' : '搜索 B 站', 'action filled')
  search.type = 'submit'
  form.append(input, search)
  const status = el('p', '', 'dialog-status')
  status.setAttribute('role', 'status')
  const results = el('ul', '', 'video-results')
  const scroll = el('div', '', 'video-scroll')
  scroll.append(results)
  let artwork = createPageArtwork(scroll)
  const more = button('加载更多视频', () => { void searchVideos(true) }, 'action')
  more.hidden = true
  const fallback = browserPreview
    ? el('a', '在 B 站搜索', 'action')
    : button('打开全局搜索', () => {
        if (input.value.trim()) void run(async () => {
          await view.request('search', { query: input.value.trim() })
          dialog.close()
        })
      }, 'action')
  if (fallback instanceof HTMLAnchorElement) {
    const link = fallback
    const updateLink = () => { link.href = 'https://search.bilibili.com/all?keyword=' + encodeURIComponent(input.value.trim()) }
    updateLink()
    input.addEventListener('input', updateLink)
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
    link.hidden = true
    form.append(link)
  }
  const footer = el('footer', '', 'dialog-actions')
  if (!browserPreview) footer.append(more, fallback)
  dialog.append(header, form, status, scroll, footer)

  const lifetime = new AbortController()
  let version = 0
  let busy = false
  let expanded: { list: HTMLElement, control: HTMLButtonElement } | undefined
  let selected: string | undefined
  let activeQuery = ''
  let hasMore = false

  function syncMore() {
    more.hidden = !hasMore || input.value.trim() !== activeQuery
    more.disabled = busy
    search.disabled = busy || !input.value.trim()
  }
  input.addEventListener('input', syncMore)

  function request<T extends SdkValue>(action: string, payload: Record<string, SdkValue>) {
    return view.request<T>(action, { ...payload, version }, { signal: lifetime.signal })
  }

  async function run(action: () => Promise<void>) {
    if (busy || lifetime.signal.aborted) return
    busy = true
    dialog.setAttribute('aria-busy', 'true')
    syncMore()
    try {
      await action()
    } catch (error) {
      if (dialog.open) status.textContent = error instanceof Error && 'code' in error && error.code === 'permission_denied'
        ? '该操作需要宿主权限。也可以打开全局搜索。'
        : '操作失败，请重试或打开全局搜索。'
    } finally {
      busy = false
      dialog.removeAttribute('aria-busy')
      syncMore()
    }
  }

  function append(item: Candidate) {
    const row = el('li')
    const facts = [playCount(item.playCount), duration(item.durationMs)].filter(Boolean).join(' · ')
    const partList = el('div', '', 'video-parts')
    partList.id = 'video-parts-' + version + '-' + results.childElementCount
    partList.hidden = true

    function showParts(preview: boolean) {
      void run(async () => {
        status.textContent = '正在读取视频分 P…'
        const parts = await request<Part[]>('songResolve', { candidate: item.candidate, preview })
        if (!dialog.open) return
        if (expanded) {
          expanded.list.hidden = true
          expanded.control.setAttribute('aria-expanded', 'false')
        }
        partList.replaceChildren()
        if (parts.length > 1) partList.append(el('p', '选择分 P', 'parts-label'))
        for (const part of parts) {
          const option = el('div', '', 'part')
          const name = el('div', '', 'video-copy')
          name.append(el('strong', part.title), el('small', duration(part.durationMs)))
          const actions = el('div', '', 'part-actions')
          for (const [action, text, success] of [
            ['preview', '试听', '正在试听。'],
            ['play', '播放', '已开始播放。'],
            ['queue', '加入队列', '已加入队列。'],
            ['playlist', '加入歌单', '已加入歌单。'],
          ] as const) {
            const control = button(text, () => {
              void run(async () => {
                status.textContent = '正在' + text + '…'
                const applied = await request<boolean>('songUse', { ref: part.ref, action })
                if (applied && action === 'play') {
                  selected = part.ref
                  for (const previous of results.querySelectorAll('[data-selected]')) previous.removeAttribute('data-selected')
                  control.dataset.selected = 'true'
                }
                if (dialog.open) status.textContent = applied ? success : '已取消选择歌单。'
              })
            }, action === 'play' ? 'action part-play' : 'action')
            control.setAttribute('aria-label', text + ' ' + part.title)
            if (action === 'play' && selected === part.ref) control.dataset.selected = 'true'
            actions.append(control)
          }
          option.append(name, actions)
          partList.append(option)
        }
        status.textContent = parts.length ? (preview && parts.length === 1 ? '正在试听。' : '') : '该视频暂无可播放分 P。'
        expanded = { list: partList, control: resolve }
        partList.hidden = !parts.length
        resolve.setAttribute('aria-expanded', String(!partList.hidden))
        if (parts.length) partList.querySelector('button')?.focus()
      })
    }

    const resolve = button('选择', () => showParts(false), 'action video-select')
    resolve.setAttribute('aria-label', '选择视频 ' + item.title)
    resolve.setAttribute('aria-controls', partList.id)
    resolve.setAttribute('aria-expanded', 'false')
    const preview = button('', () => showParts(true), 'action video-preview')
    preview.setAttribute('aria-label', '试听 ' + item.title)
    const icon = el('span', '▶', 'preview-icon')
    icon.setAttribute('aria-hidden', 'true')
    preview.append(cover({ ref: item.artwork }), icon)
    const info = el('div', '', 'video-copy')
    const title = el('strong', item.title)
    title.title = item.title
    info.append(title)
    if (item.uploader) info.append(el('span', item.uploader, 'video-uploader'))
    if (facts) info.append(el('small', facts, 'video-facts'))
    const line = el('div', '', 'video-line')
    line.append(preview, info, resolve)
    row.append(line, partList)
    results.append(row)
    artwork.add(row)
  }

  async function searchVideos(appendPage = false) {
    const value = input.value.trim()
    if (!value || (appendPage && (!hasMore || value !== activeQuery))) return
    return run(async () => {
      if (!appendPage) {
        version = ++operation
        activeQuery = value
        hasMore = false
        syncMore()
        expanded = undefined
        artwork.dispose()
        artwork = createPageArtwork(scroll)
        results.replaceChildren()
        scroll.scrollTop = 0
      }
      status.textContent = '正在搜索 B 站视频…'
      const page = await request<{ items: Candidate[], more: boolean }>(
        'songSearch', appendPage ? { more: true } : { query: value, ...(selection && { selection }) },
      )
      if (!dialog.open) return
      const hadFocus = document.activeElement === more
      const firstNew = results.childElementCount
      for (const result of page.items) append(result)
      hasMore = page.more
      syncMore()
      if (hadFocus) {
        const nextControl = results.children[firstNew]?.querySelector('button')
        if (nextControl || more.hidden) (nextControl ?? input).focus({ preventScroll: true })
      }
      status.textContent = results.childElementCount ? '' : '没有找到视频。可以更换关键词或打开全局搜索。'
    })
  }

  form.addEventListener('submit', event => {
    event.preventDefault()
    if (fallback instanceof HTMLAnchorElement) fallback.click()
    else void searchVideos()
  })
  dialog.addEventListener('close', () => {
    lifetime.abort()
    artwork.dispose()
    if (version && !browserPreview) void view.request('songClose', { version }).catch(() => undefined)
    dialog.remove()
    origin.focus({ preventScroll: true })
  }, { once: true })
  document.body.append(dialog)
  dialog.showModal()
  if (!browserPreview) void searchVideos()
}
