import type { SdkValue } from '@bilimusic/plugin-sdk'
import { view } from '@bilimusic/plugin-sdk/view'
import type { SongSelection } from '../../list-playback'
import type { Row } from '../../snapshot'
import { browserPreview } from './artwork'
import { button, el } from './dom'

type Candidate = { candidate: string, title: string, uploader?: string, durationMs?: number }
type Part = { ref: string, title: string, durationMs?: number }

function duration(value?: number) {
  if (!value || value < 0) return ''
  const seconds = Math.floor(value / 1000)
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0')
}

export function openSong(row: Row, origin: HTMLButtonElement, selection?: SongSelection, onPlayed?: () => void, onClose?: () => void) {
  const credits = (row.artists ?? []).map(artist => artist.name)
  const query = [row.title, ...credits].join(' ').slice(0, 1024)
  openSearch(query, origin, row.title, credits.join('、'), selection, onPlayed, onClose)
}

let operation = 0

export function openSearch(
  query: string, origin: HTMLButtonElement, title: string, credits = '',
  selection?: SongSelection, onPlayed?: () => void, onClose?: () => void,
) {
  const dialog = el('dialog', '', 'song-dialog')
  const header = el('header', '', 'dialog-heading')
  const heading = el('h2', title)
  heading.id = 'song-title'
  const subtitle = el('p', credits, 'credits')
  const copy = el('div')
  copy.append(heading, subtitle)
  header.append(copy, button('关闭', () => dialog.close(), 'action'))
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
  const status = el('p', '', 'empty')
  status.setAttribute('role', 'status')
  const results = el('ul', '', 'video-results')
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
  dialog.append(header, form, status, results, footer)

  const lifetime = new AbortController()
  let version = 0
  let busy = false
  let expanded: HTMLElement | undefined

  function request<T extends SdkValue>(action: string, payload: Record<string, SdkValue>) {
    return view.request<T>(action, { ...payload, version }, { signal: lifetime.signal })
  }

  async function run(action: () => Promise<void>) {
    if (busy || lifetime.signal.aborted) return
    busy = true
    dialog.setAttribute('aria-busy', 'true')
    try {
      await action()
    } catch (error) {
      if (dialog.open) status.textContent = error instanceof Error && 'code' in error && error.code === 'permission_denied'
        ? '该操作需要宿主权限。也可以打开全局搜索。'
        : '操作失败，请重试或打开全局搜索。'
    } finally {
      busy = false
      dialog.removeAttribute('aria-busy')
    }
  }

  function append(item: Candidate) {
    const row = el('li')
    const label = el('strong', item.title)
    const facts = el('small', [item.uploader, duration(item.durationMs)].filter(Boolean).join(' · '))
    const partList = el('div', '', 'video-parts')
    partList.hidden = true
    const resolve = button('选择', () => {
      void run(async () => {
        if (expanded) expanded.hidden = true
        status.textContent = '正在读取视频分 P…'
        const parts = await request<Part[]>('songResolve', { candidate: item.candidate })
        if (!dialog.open) return
        partList.replaceChildren()
        for (const part of parts) {
          const option = el('div', '', 'part')
          const name = el('span', [part.title, duration(part.durationMs)].filter(Boolean).join(' · '))
          const actions = el('div', '', 'part-actions')
          for (const [action, text, success] of [
            ['play', '播放', '已开始播放。'],
            ['queue', '加入队列', '已加入队列。'],
            ['playlist', '加入歌单', '已加入歌单。'],
          ] as const) {
            const control = button(text, () => {
              void run(async () => {
                status.textContent = '正在' + text + '…'
                const applied = await request<boolean>('songUse', { ref: part.ref, action })
                if (applied && action === 'play') onPlayed?.()
                if (dialog.open) status.textContent = applied ? success : '已取消选择歌单。'
              })
            }, 'action')
            control.setAttribute('aria-label', text + ' ' + part.title)
            actions.append(control)
          }
          option.append(name, actions)
          partList.append(option)
        }
        status.textContent = parts.length ? '' : '该视频暂无可播放分 P。'
        expanded = partList
        partList.hidden = !parts.length
        partList.querySelector('button')?.focus()
      })
    }, 'action')
    resolve.setAttribute('aria-label', '选择视频 ' + item.title)
    const info = el('div', '', 'video-copy')
    info.append(label, facts)
    const line = el('div', '', 'video-line')
    line.append(info, resolve)
    row.append(line, partList)
    results.append(row)
  }

  async function searchVideos(appendPage = false) {
    const value = input.value.trim()
    if (!value) return
    return run(async () => {
      if (!appendPage) {
        version = ++operation
        more.hidden = true
        expanded = undefined
        results.replaceChildren()
      }
      status.textContent = '正在搜索 B 站视频…'
      const page = await request<{ items: Candidate[], more: boolean }>(
        'songSearch', appendPage ? { more: true } : { query: value, ...(selection && { selection }) },
      )
      if (!dialog.open) return
      const hadFocus = document.activeElement === more
      const firstNew = results.childElementCount
      for (const result of page.items) append(result)
      more.hidden = !page.more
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
    if (version && !browserPreview) void view.request('songClose', { version }).catch(() => undefined)
    dialog.remove()
    onClose?.()
    origin.focus({ preventScroll: true })
  }, { once: true })
  document.body.append(dialog)
  dialog.showModal()
  if (!browserPreview) void searchVideos()
}
