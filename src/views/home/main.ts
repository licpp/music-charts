import { view } from '@bilimusic/plugin-sdk/view'
import { billboardChartKey, retiredChartKey, type Artist, type ArtistTop, type Row, type Snapshot as StoredSnapshot } from '../../snapshot'
import { browserPreview, cover, createPageArtwork } from './artwork'
import { button, el } from './dom'
import { createListControls } from './list-controls'
import { openSearch } from './song-dialog'
import './style.css'

const categories = [
  ['artists', '歌手榜'], ['mandarin', '华语'], ['cantonese', '粤语'], ['english', '英语'],
  ['japanese', '日语'], ['acg', 'ACG'], ['original', '原创'],
  [billboardChartKey, 'Billboard'],
] as const
type Category = typeof categories[number][0]
type Snapshot = Pick<StoredSnapshot, 'week' | 'preview' | 'charts' | 'artistSongs' | 'artistTop'>

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function integer(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value)
}

function rank(value: unknown): value is number {
  return integer(value) && value > 0
}

function validRows(value: unknown): value is readonly Row[] {
  return Array.isArray(value) && value.every(row =>
    record(row) && rank(row.rank) && typeof row.id === 'string' &&
    (row.tiedRank === undefined || (rank(row.tiedRank) && row.tiedRank <= row.rank)) &&
    typeof row.title === 'string' &&
    (row.delta === undefined || integer(row.delta)) &&
    (row.count === undefined || (integer(row.count) && row.count >= 0)) &&
    (row.supplemental === undefined || typeof row.supplemental === 'boolean') &&
    (row.artists === undefined || (Array.isArray(row.artists) && row.artists.every(artist =>
      record(artist) && typeof artist.id === 'string' && typeof artist.name === 'string'
    ))) &&
    (row.evidence === undefined || (Array.isArray(row.evidence) && row.evidence.every(entry =>
      record(entry) && typeof entry.source === 'string' && typeof entry.label === 'string' &&
      rank(entry.rank) && typeof entry.url === 'string'
    )))
  )
}

function validSnapshot(value: unknown): value is Snapshot {
  return record(value) && typeof value.week === 'string' && typeof value.preview === 'boolean' &&
    record(value.charts) && Object.entries(value.charts).every(([key, chart]) =>
      key === retiredChartKey || (record(chart) && typeof chart.title === 'string' &&
        (chart.kind === 'composite' || chart.kind === 'official' || chart.kind === 'artists') &&
        validRows(chart.rows))
    ) &&
    record(value.artistSongs) && Object.values(value.artistSongs).every(validRows)
}

function own<T>(items: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(items, key) ? items[key] : undefined
}

const navigation = document.querySelector<HTMLElement>('#categories .category-list')!
const meta = document.querySelector<HTMLElement>('#week')!
const notice = document.querySelector<HTMLElement>('#notice')!
const chartPanel = document.querySelector<HTMLElement>('#chart')!
const artistPanel = document.querySelector<HTMLElement>('#artist')!
const categoryButtons = new Map<Category, HTMLButtonElement>()
let snapshot: Snapshot | null = null
let category: Category = 'artists'
let loading = false
type Page = { pause(): void, resume(): void, dispose(): void }
type ArtistPage = { section: HTMLElement, page: Page, origin: HTMLButtonElement, scroll: number }
const artistHistory: ArtistPage[] = []
let chartPage: Page | undefined
const status = el('p')
status.setAttribute('role', 'status')
notice.append(status)

const themeTokens = {
  background: 'background', textPrimary: 'text-primary', textMuted: 'text-muted',
  surface: 'surface', accent: 'accent', focus: 'focus', danger: 'danger', success: 'success',
}

function applyAppearance(appearance: unknown) {
  if (!record(appearance) || (appearance.mode !== 'light' && appearance.mode !== 'dark')) return
  const root = document.documentElement
  root.dataset.mode = appearance.mode
  const variables = appearance.variables
  for (const [token, name] of Object.entries(themeTokens)) {
    const color = record(variables) ? variables[token] ?? variables[`--bm-${name}`] : undefined
    const property = `--host-${name}`
    if (typeof color === 'string' && CSS.supports('color', color)) {
      root.style.setProperty(property, color)
    } else {
      root.style.removeProperty(property)
    }
  }
}

async function connectAppearance() {
  try {
    const { appearance } = await view.getContext()
    applyAppearance(appearance)
    view.on('appearanceChanged', applyAppearance)
  } catch {
    // The CSS also follows the system theme.
  }
}

function updateNavigation() {
  for (const [key, control] of categoryButtons) {
    if (key === category) control.setAttribute('aria-current', 'true')
    else control.removeAttribute('aria-current')
  }
}

function selectCategory(key: Category) {
  if (key === category) {
    while (artistHistory.length) backToResults()
    return
  }
  for (const entry of artistHistory.splice(0)) entry.page.dispose()
  artistPanel.replaceChildren()
  artistPanel.hidden = true
  chartPanel.hidden = false
  category = key
  renderChart()
  updateNavigation()
  window.scrollTo(0, 0)
}

for (const [key, name] of categories) {
  const control = button(name, () => selectCategory(key))
  control.setAttribute('aria-controls', 'chart')
  categoryButtons.set(key, control)
  navigation.append(control)
}
updateNavigation()

function backToResults() {
  const entry = artistHistory.pop()
  if (!entry) return
  entry.page.dispose()
  entry.section.remove()
  const previous = artistHistory.at(-1)
  artistPanel.hidden = !previous
  if (previous) {
    previous.section.hidden = false
    previous.page.resume()
  } else {
    chartPanel.hidden = false
    chartPage?.resume()
  }
  entry.origin.focus({ preventScroll: true })
  window.scrollTo(0, entry.scroll)
}

function showArtist(artist: Artist, origin: HTMLButtonElement) {
  if (!snapshot) return
  const scroll = window.scrollY
  const previous = artistHistory.at(-1)
  if (previous) {
    previous.page.pause()
    previous.section.hidden = true
  } else {
    chartPage?.pause()
    chartPanel.hidden = true
  }

  const section = el('section')
  const heading = el('h2', artist.name)
  heading.id = 'artist-title-' + artistHistory.length
  heading.tabIndex = -1
  section.setAttribute('aria-labelledby', heading.id)
  const back = button(previous ? '‹ 返回上一位歌手' : '‹ 返回榜单', backToResults, 'action back')
  const top = snapshot.artistTop && own(snapshot.artistTop, artist.id)
  const songs = top?.rows ?? own(snapshot.artistSongs, artist.id)
  const portrait = own(snapshot.charts, 'artists')?.rows.find(row => row.id === artist.id)
  const intro = el('header', '', 'artist-heading')
  intro.append(cover({ urls: [portrait?.artworkUrl], initial: artist.name, artist: artist.id }), heading)
  const content = el('div')
  section.append(back, intro, content)
  artistPanel.append(section)
  artistPanel.hidden = false

  const page = renderRows(content, { artist: artist.id }, false, songs, intro, artist.id, top)
  artistHistory.push({ section, page, origin, scroll })
  window.scrollTo(0, 0)
  heading.focus({ preventScroll: true })
}

function artistLink(artist: Artist, className: string) {
  const control = button(artist.name, () => showArtist(artist, control), className)
  control.setAttribute('aria-label', `查看 ${artist.name} 的热门歌曲`)
  return control
}

function hostAction(
  label: string, payload: { source: string; url: string },
) {
  const error = el('span', '', 'action-error')
  error.setAttribute('role', 'status')
  let pending = false
  const control = button(label, async () => {
    if (pending) return
    pending = true
    error.textContent = ''
    try {
      await view.request('source', payload)
    } catch {
      error.textContent = '原榜打开失败，请重试。'
    } finally {
      pending = false
    }
  }, 'action')
  const group = el('span', '', 'action-group')
  group.append(control, error)
  return group
}

function safeSource(url: string) {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password
  } catch {
    return false
  }
}

function rankLabel(row: Row) {
  return row.tiedRank === undefined ? `第 ${row.rank} 名` : `并列第 ${row.tiedRank} 名`
}

function sourceLink(label: string, source: string, url: string) {
  if (!browserPreview) {
    return hostAction(label, { source, url })
  }
  const link = el('a', label, 'action')
  link.href = url
  link.target = '_blank'
  link.rel = 'noopener noreferrer'
  return link
}

function movementFor(delta: number) {
  const change = el('span', '', 'movement')
  if (delta === 0) {
    change.textContent = '持平'
  } else {
    const direction = delta > 0 ? '上升' : '下降'
    const value = el('span', (delta > 0 ? '↑' : '↓') + Math.abs(delta))
    value.setAttribute('aria-hidden', 'true')
    change.classList.add(delta > 0 ? 'up' : 'down')
    change.append(value, el('span', direction + ' ' + Math.abs(delta) + ' 名', 'sr-only'))
  }
  return change
}

let nextDetailsId = 0

function rowDetails(row: Row) {
  const body = el('ul', '', 'evidence')
  body.id = 'song-sources-' + ++nextDetailsId
  body.hidden = true
  for (const entry of row.evidence ?? []) {
    const item = el('li')
    const name = entry.label || entry.source
    const label = safeSource(entry.url) ? sourceLink(name, entry.source, entry.url) : el('span', name)
    label.querySelector('button')?.setAttribute('aria-label', '打开原榜：' + name)
    if (label instanceof HTMLAnchorElement) label.setAttribute('aria-label', '打开原榜：' + name)
    item.append(label, el('span', '第 ' + entry.rank + ' 名', 'source-rank'))
    if (typeof entry.issue === 'string' && entry.issue) {
      item.append(el('span', entry.issue, 'source-issue'))
    }
    body.append(item)
  }
  const control = button('', () => toggleDetails(Boolean(body.hidden)), 'action details-toggle')
  function toggleDetails(open: boolean) {
    body.hidden = !open
    control.setAttribute('aria-expanded', String(open))
  }
  control.append(el('span', '', 'chevron'))
  control.title = '展开来源'
  control.setAttribute('aria-label', '展开《' + row.title + '》的来源')
  control.setAttribute('aria-controls', body.id)
  toggleDetails(false)
  return { control, body }
}

function videoSearchIcon() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('focusable', 'false')
  const shape = document.createElementNS(svg.namespaceURI, 'path')
  shape.setAttribute('d', 'M10 16H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2v3M3 9h17m-12-4 2 4m3-4 2 4m3.6 8.6L22 21m-2-6a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z')
  svg.append(shape)
  return svg
}

function rankItem(
  row: Row, linkArtists: boolean, playback?: ReturnType<typeof createListControls>, currentArtist?: string,
) {
  const isArtist = !playback
  const item = el('li', '', 'rank-row')
  const position = el('span', '', 'rank')
  const number = el('span', String(row.tiedRank ?? row.rank))
  number.setAttribute('aria-hidden', 'true')
  if (row.tiedRank !== undefined) {
    const tie = el('span', '并列', 'tie')
    tie.setAttribute('aria-hidden', 'true')
    position.append(tie)
  }
  position.append(number, el('span', rankLabel(row), 'sr-only'))

  const image = cover({
    urls: [row.artworkUrl, ...(Array.isArray(row.artworkFallbacks) ? row.artworkFallbacks : [])],
    initial: isArtist ? row.title : undefined,
  })
  const primary = el('div', '', 'primary')
  const title = el('h3', '', 'track')
  const feedback = el('span', '', 'row-feedback')
  feedback.setAttribute('role', 'status')
  const details = playback && row.evidence?.length ? rowDetails(row) : undefined
  const action = playback
    ? button(row.title, () => { void playback.play(feedback, row, action) }, 'track-link')
    : artistLink({ id: row.id, name: row.title }, 'track-link')
  if (playback) {
    item.classList.add('song-row')
    action.title = browserPreview ? '在 B 站找歌' : '播放'
    action.setAttribute('aria-label', action.title + ' ' + row.title)
  }
  title.append(action)
  primary.append(title)
  if (isArtist && row.count !== undefined) {
    primary.append(el('p', row.count + ' 首上榜歌曲', 'credits'))
  } else if (row.artists?.length) {
    const credits = el('div', '', 'credits')
    for (const artist of row.artists) {
      if (artist.id === currentArtist) {
        credits.append(el('span', artist.name))
      } else if (linkArtists) {
        credits.append(artistLink(artist, 'artist-link'))
      } else {
        const credit = button(artist.name, () => openSearch(artist.name, credit, artist.name), 'artist-link')
        credit.setAttribute('aria-label', '在 B 站搜索艺人：' + artist.name)
        credits.append(credit)
      }
    }
    primary.append(credits)
  }

  if (playback) primary.append(feedback)

  const actions = el('div', '', 'row-actions')
  if (row.delta !== undefined) actions.append(movementFor(row.delta))
  if (playback) {
    const choose = button('', () => playback.choose(row, choose), 'action choose-video')
    choose.title = '手选视频'
    choose.append(videoSearchIcon())
    choose.setAttribute('aria-label', '为《' + row.title + '》手选视频')
    actions.append(choose)
  }
  if (details) actions.append(details.control)
  item.append(position, image, primary, actions)
  if (details) item.append(details.body)
  item.addEventListener('click', event => {
    const target = event.target
    if (target instanceof Element && !target.closest('button, a, .evidence') && !window.getSelection()?.toString()) {
      action.click()
    }
  })
  return item
}

function rankingList(className: string, label: string) {
  const list = el('ol', '', className)
  list.hidden = true
  list.setAttribute('role', 'list')
  list.setAttribute('aria-label', label)
  return list
}

function renderChart() {
  chartPage?.dispose()
  chartPage = undefined
  const chart = snapshot && own(snapshot.charts, category)
  const title = category !== billboardChartKey && chart ? chart.title : categoryButtons.get(category)!.textContent!
  const heading = el('h2', title)
  heading.id = 'chart-title'
  const header = el('header', '', 'chart-heading')
  header.append(heading)
  chartPanel.replaceChildren(header)
  if (!snapshot) return
  if (!chart || (category === billboardChartKey && chart.officialUrl && (chart.count ?? chart.rows.length) === 0)) {
    chartPanel.append(el('p', '本周暂无该分类的榜单数据。', 'empty'))
    return
  }
  const content = el('div')
  chartPanel.append(content)
  chartPage = renderRows(content, { chart: category }, chart.kind === 'artists', chart.rows, header)
}

function renderRows(
  content: HTMLElement,
  target: { chart: Category } | { artist: string },
  isArtist: boolean,
  localRows: readonly Row[] = [],
  header: HTMLElement,
  currentArtist?: string,
  localTop?: ArtistTop,
): Page {
  const featured = rankingList('featured', '榜首')
  const list = rankingList('ranking', '上榜条目')
  const status = el('p', '', 'empty')
  status.setAttribute('role', 'status')
  const artwork = createPageArtwork()
  const playback = isArtist ? undefined : createListControls(target)
  if (currentArtist) artwork.add(header)

  const artistSource = el('p', '', 'artist-source')
  if (currentArtist) content.append(artistSource)
  let offset = 0
  let total: number | undefined
  let pending: AbortController | undefined
  let failed = false
  let active = true
  const linkArtists = !('chart' in target && target.chart === billboardChartKey)
  const more = button('加载更多', () => { void nextPage() }, 'action load-more')
  more.hidden = true
  content.append(featured, list, status, more)
  const sentinel = typeof IntersectionObserver === 'undefined' ? undefined : new IntersectionObserver(entries => {
    if (!failed && entries.some(entry => entry.isIntersecting)) void nextPage()
  }, { rootMargin: '120px' })

  function syncMore() {
    sentinel?.unobserve(more)
    more.hidden = !failed && (total === undefined || offset >= total)
    if (active && !failed && !more.hidden) sentinel?.observe(more)
  }

  async function nextPage() {
    if (!active || pending || (total !== undefined && offset >= total)) return
    const request = new AbortController()
    pending = request
    more.setAttribute('aria-disabled', 'true')
    sentinel?.unobserve(more)
    status.textContent = offset ? '正在加载更多…' : '正在读取榜单…'
    try {
      const page = browserPreview
        ? { total: localRows.length, rows: localRows.slice(offset, offset + 40), artistInfo: localTop }
        : await view.request('rows', { ...target, offset }, { signal: request.signal })
      if (request.signal.aborted) return
      if (!record(page) || !integer(page.total) || !validRows(page.rows) ||
          page.total < offset + page.rows.length || (!page.rows.length && offset < page.total)) {
        throw new Error('Invalid chart page')
      }
      if (!offset && currentArtist) {
        if (record(page.artistInfo) && page.total) artistSource.textContent = '热门歌曲'
        else if (page.total) artistSource.textContent = '本期上榜歌曲'
      }
      const hadFocus = document.activeElement === more
      const items = page.rows.map(row => rankItem(row, linkArtists, playback, currentArtist))
      if (!offset && !isArtist && 'chart' in target && items.length) {
        featured.append(items.shift()!)
        featured.hidden = false
        artwork.add(featured, 'preview')
      }
      list.append(...items)
      list.hidden = !list.childElementCount
      for (const item of items) artwork.add(item)
      list.start = featured.hidden ? 1 : 2
      offset += page.rows.length
      playback?.update(offset)
      total = page.total
      failed = false
      status.textContent = offset ? '' : currentArtist ? '暂无歌曲。' : '本期没有上榜条目。'
      more.textContent = '加载更多'
      if (hadFocus) items[0]?.querySelector('button')?.focus({ preventScroll: true })
    } catch {
      if (!request.signal.aborted) {
        failed = true
        status.textContent = '榜单加载失败。'
        more.textContent = '重试'
      }
    } finally {
      if (pending === request) {
        pending = undefined
        more.removeAttribute('aria-disabled')
        syncMore()
      }
    }
  }
  function pause() {
    active = false
    playback?.pause()
    artwork.pause()
    sentinel?.unobserve(more)
    pending?.abort()
    pending = undefined
    more.removeAttribute('aria-disabled')
    if (!failed) status.textContent = ''
  }

  void nextPage()
  return {
    pause,
    resume() {
      active = true
      playback?.resume()
      artwork.resume()
      if (total === undefined && !failed) void nextPage()
      else syncMore()
    },
    dispose() {
      pause()
      playback?.dispose()
      sentinel?.disconnect()
      artwork.dispose()
    },
  }
}

async function load(retry?: HTMLButtonElement) {
  if (loading) return
  loading = true
  const restoreFocus = document.activeElement === retry
  status.textContent = '正在读取榜单…'
  status.classList.remove('sr-only')
  notice.classList.add('has-message')
  retry?.setAttribute('aria-disabled', 'true')
  let message = ''
  try {
    let data: unknown
    if (browserPreview) {
      const response = await fetch('/preview.json', { cache: 'no-store', redirect: 'error' })
      if (response.status === 404 ||
          (response.ok && response.headers.get('content-type')?.includes('text/html'))) {
        message = '暂无榜单。'
        data = null
      } else {
        if (!response.ok) throw new Error('Preview response failed')
        data = await response.json()
      }
    } else {
      data = await view.request('snapshot')
    }
    if (data !== null && !validSnapshot(data)) throw new Error('Invalid chart snapshot')
    snapshot = data
    if (!snapshot && !message) message = '暂无周榜快照。'
  } catch {
    message = '读取周榜失败，请重试。'
  } finally {
    loading = false
  }

  meta.textContent = snapshot ? snapshot.week + ' 周榜' : ''
  status.textContent = message || '周榜已加载。'
  status.classList.toggle('sr-only', !message)
  notice.classList.toggle('has-message', Boolean(message))
  retry?.removeAttribute('aria-disabled')
  if (message && !retry) {
    const control = button('重新读取', () => { void load(control) }, 'action')
    notice.append(control)
  }
  if (retry && !message) {
    if (restoreFocus && document.activeElement === retry) {
      categoryButtons.get(category)?.focus({ preventScroll: true })
    }
    retry.remove()
  }
  renderChart()
}

renderChart()
if (!browserPreview) void connectAppearance()
void load()
