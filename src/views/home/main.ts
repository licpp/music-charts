import { view } from '@bilimusic/plugin-sdk/view'
import { sourceIcon } from '../../sourceIcons'
import { rankGroups } from '../../rankDetails'
import { artistSubtitle, billboardChartKey, koreanChartKey, retiredChartKey, rowBatch, rankedRows, validKoreanIssue, validKoreanRows, type Artist, type Row, type Snapshot as StoredSnapshot } from '../../snapshot'
import { portraitCandidates } from '../../artwork'
import { browserPreview, cover, createPageArtwork } from './artwork'
import { button, el } from './dom'
import { createListControls } from './list-controls'
import { openSearch } from './song-dialog'
import './style.css'

const categories = [
  ['artists', '歌手榜'], ['mandarin', '华语'], ['english', '英语'], ['japanese', '日语'],
  [koreanChartKey, '韩语'], ['acg', 'ACG'], ['original', '原创'],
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
  if (browserPreview && record(value) && record(value.charts)) {
    const chart = value.charts[koreanChartKey]
    if (chart !== undefined && (!record(chart) || chart.kind !== 'official' || !record(value.sourceIssues) ||
        typeof value.week !== 'string' || !rankedRows(chart.rows, value.sourceIssues) ||
        !validKoreanIssue(value.sourceIssues[koreanChartKey], value.week, chart, chart.rows.length) ||
        !validKoreanRows(chart.rows))) return false
  }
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
const searchPanel = document.querySelector<HTMLElement>('#search-results')!
const searchInput = document.querySelector<HTMLInputElement>('#chart-search')!
const searchClear = document.querySelector<HTMLButtonElement>('#chart-search-clear')!
const backToTopButton = document.querySelector<HTMLButtonElement>('#back-to-top')!
const artistPanel = document.querySelector<HTMLElement>('#artist')!
const categoryButtons = new Map<Category, HTMLButtonElement>()
let snapshot: Snapshot | null = null
let category: Category = 'artists'
let loading = false
type Page = { pause(): void, resume(): void, dispose(): void }
type ArtistPage = { section: HTMLElement, page: Page, origin: HTMLButtonElement, scroll: number }
const artistHistory: ArtistPage[] = []
type ChartPage = { section: HTMLElement, page?: Page, scroll: number }
const chartPages = new Map<Category, ChartPage>()
let chartPage: ChartPage | undefined
const chartCacheSize = 5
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
  if (!searchForm.hidden) showSearch(false)
  if (key === category) {
    while (artistHistory.length) backToResults()
    return
  }
  if (chartPage) {
    if (!artistHistory.length) chartPage.scroll = window.scrollY
    chartPage.page?.pause()
    chartPage.section.hidden = true
  }
  for (const entry of artistHistory.splice(0)) entry.page.dispose()
  artistPanel.replaceChildren()
  artistPanel.hidden = true
  chartPanel.hidden = false
  category = key
  renderChart()
  updateNavigation()
  window.scrollTo(0, chartPage?.scroll ?? 0)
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
    chartPanel.hidden = searchPanel.childElementCount > 0
    searchPanel.hidden = !chartPanel.hidden
    chartPage?.page?.resume()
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
    if (chartPage) chartPage.scroll = scroll
    chartPage?.page?.pause()
    chartPanel.hidden = true
    searchPanel.hidden = true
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
  const details = el('div', '', 'artist-copy')
  details.append(heading)
  const urls = portraitCandidates([portrait?.artworkUrl, ...(portrait?.artworkFallbacks ?? [])])
  intro.append(cover({ urls, initial: artist.name, artist: artist.id }), details)
  const content = el('div')
  section.append(back, intro, content)
  artistPanel.append(section)
  artistPanel.hidden = false

  const page = renderRows(content, { artist: artist.id }, false, songs, intro, artist.id)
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
  const body = el('div', '', 'evidence')
  body.id = 'song-sources-' + ++nextDetailsId
  body.hidden = true
  for (const group of rankGroups(row)) {
    const section = el('section', '', group.personal ? 'personal-ranks' : 'public-ranks')
    const heading = el('h3', group.title)
    const list = el('ul')
    const shared = group.items.every(item => item.date === group.items[0].date) && group.items[0].date
    if (shared) heading.append(el('time', shared, 'source-issue'))
    for (const { entry, label: name, rank, date } of group.items) {
      const item = el('li')
      const label = safeSource(entry.url) ? sourceLink(name, entry.source, entry.url) : el('span', name)
      const action = label instanceof HTMLAnchorElement ? label : label.querySelector('button')
      action?.setAttribute('aria-label', '打开' + group.title + ' · ' + name)
      const icon = sourceIcon(name)
      const source = el('div', '', 'source-label')
      if (icon) source.append(icon)
      source.append(label)
      if (date && !shared) source.append(el('time', date, 'source-issue'))
      const value = el('span', rank, 'source-rank')
      if (entry.rank === 1) item.classList.add('first-place')
      item.append(source, value)
      list.append(item)
    }
    section.append(heading, list)
    body.append(section)
  }
  const control = button('', () => toggleDetails(Boolean(body.hidden)), 'action details-toggle')
  function toggleDetails(open: boolean) {
    body.hidden = !open
    body.closest('.song-row')?.classList.toggle('expanded', open)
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

function songCredits(row: Row, linkArtists: boolean, currentArtist?: string) {
  const artists = row.artists ?? []
  const ordered = [...artists.filter(artist => artist.id === currentArtist),
    ...artists.filter(artist => artist.id !== currentArtist)]
  const credits = el('div', '', 'credits')
  function credit(artist: Artist, dialog?: HTMLDialogElement) {
    if (artist.id === currentArtist) return el('span', artist.name)
    const control = button(artist.name, () => {
      dialog?.close()
      const origin = dialog ? more : control
      if (linkArtists) showArtist(artist, origin)
      else openSearch(artist.name, origin, artist.name)
    }, 'artist-link')
    control.setAttribute('aria-label', linkArtists
      ? '查看 ' + artist.name + ' 的热门歌曲' : '在 B 站搜索艺人：' + artist.name)
    control.title = artist.name
    return control
  }
  const more = button('+' + (artists.length - 2), () => {
    const dialog = el('dialog', '', 'song-dialog credits-dialog')
    const heading = el('h2', row.title + ' · 歌手')
    heading.id = 'credits-title-' + ++nextDetailsId
    dialog.setAttribute('aria-labelledby', heading.id)
    const close = button('关闭', () => dialog.close(), 'action dialog-close')
    const header = el('header', '', 'dialog-heading')
    header.append(heading, close)
    const list = el('ul', '', 'credits-list')
    for (const artist of artists) {
      const item = el('li')
      item.append(credit(artist, dialog))
      list.append(item)
    }
    dialog.append(header, list)
    dialog.addEventListener('close', () => dialog.remove(), { once: true })
    document.body.append(dialog)
    dialog.showModal()
  }, 'action more-credits')
  credits.append(...ordered.slice(0, 2).map(artist => credit(artist)))
  if (artists.length > 2) {
    more.setAttribute('aria-label', '查看《' + row.title + '》的全部 ' + artists.length + ' 位歌手')
    more.setAttribute('aria-haspopup', 'dialog')
    credits.append(more)
  }
  return credits
}

function rankItem(
  row: Row, linkArtists: boolean, playback?: ReturnType<typeof createListControls>, currentArtist?: string,
) {
  const isArtist = !playback
  const item = el('li', '', 'rank-row')
  if ((row.tiedRank ?? row.rank) <= 3) item.classList.add('leading')
  if (isArtist) item.classList.add('artist-row')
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
  const feedback = el('span', '', 'sr-only')
  feedback.setAttribute('role', 'status')
  const details = playback && row.evidence?.length ? rowDetails(row) : undefined
  const action = playback
    ? button(row.title, () => { void playback.play(item, feedback, row, action) }, 'track-link')
    : artistLink({ id: row.id, name: row.title }, 'track-link')
  if (playback) {
    item.classList.add('song-row')
    action.title = browserPreview ? '在 B 站找歌' : '播放'
    action.setAttribute('aria-label', action.title + ' ' + row.title)
  }
  title.append(action)
  primary.append(title)
  if (isArtist && row.count !== undefined) {
    primary.append(el('p', artistSubtitle(row), 'credits'))
  } else if (row.artists?.length) {
    primary.append(songCredits(row, linkArtists, currentArtist))
  }

  if (playback) item.append(feedback)

  const actions = el('div', '', 'row-actions')
  if (row.delta !== undefined) actions.append(movementFor(row.delta))
  if (playback) {
    const choose = button('', () => playback.choose(row, choose, currentArtist), 'action choose-video')
    choose.title = '手选视频'
    choose.append(videoSearchIcon())
    choose.setAttribute('aria-label', '为《' + row.title + '》手选视频')
    actions.append(choose)
  }
  if (isArtist) {
    const arrow = el('span', '', 'directory-arrow')
    arrow.setAttribute('aria-hidden', 'true')
    actions.append(arrow)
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

function skeleton(isFeatured: boolean) {
  const list = el('ol', '', 'ranking skeleton')
  list.setAttribute('aria-hidden', 'true')
  for (let index = 0; index < 10; index++) {
    const row = el('li', '', 'rank-row')
    if (!index && isFeatured) row.classList.add('skeleton-featured')
    row.append(el('span', '', 'skeleton-rank'), el('span', '', 'skeleton-cover'),
      el('span', '', 'skeleton-copy'))
    list.append(row)
  }
  return list
}

function renderChart() {
  const cached = chartPages.get(category)
  if (cached) {
    chartPages.delete(category)
    chartPages.set(category, cached)
    chartPage = cached
    cached.section.hidden = false
    chartPanel.setAttribute('aria-labelledby', 'chart-title-' + category)
    cached.page?.resume()
    return
  }

  const chart = snapshot && own(snapshot.charts, category)
  const title = category !== billboardChartKey && chart ? chart.title : categoryButtons.get(category)!.textContent!
  const heading = el('h2', title)
  heading.id = 'chart-title-' + category
  chartPanel.setAttribute('aria-labelledby', heading.id)
  const header = el('header', '', 'chart-heading')
  header.append(heading)
  const section = el('div')
  section.append(header)
  chartPanel.append(section)
  chartPage = { section, scroll: 0 }
  chartPages.set(category, chartPage)
  if (chartPages.size > chartCacheSize) {
    const [oldKey, oldPage] = chartPages.entries().next().value!
    oldPage.page?.dispose()
    oldPage.section.remove()
    chartPages.delete(oldKey)
  }
  if (!snapshot) {
    if (loading) section.append(skeleton(category !== 'artists'))
    return
  }
  if (!chart || (category === billboardChartKey && chart.officialUrl && (chart.count ?? chart.rows.length) === 0)) {
    section.append(el('p', '本周暂无该分类的榜单数据。', 'empty'))
    return
  }
  const content = el('div')
  section.append(content)
  chartPage.page = renderRows(content, { chart: category }, chart.kind === 'artists', chart.rows, header)
}

function renderRows(
  content: HTMLElement,
  target: { chart: Category } | { artist: string },
  isArtist: boolean,
  localRows: readonly Row[] = [],
  header: HTMLElement,
  currentArtist?: string,
): Page {
  const featured = rankingList('featured', '榜首')
  const list = rankingList('ranking', '上榜条目')
  const status = el('p', '', 'empty')
  status.setAttribute('role', 'status')
  const artwork = createPageArtwork()
  const playback = isArtist ? undefined : createListControls(target)
  if (currentArtist) artwork.add(header, 'preview')

  const placeholder = skeleton(!currentArtist && !isArtist)
  let offset = 0
  let total: number | undefined
  let pending: AbortController | undefined
  let failed = false
  let active = true
  const linkArtists = !('chart' in target && (target.chart === billboardChartKey || target.chart === koreanChartKey))
  const more = button('加载更多', () => { void nextPage() }, 'action load-more')
  more.hidden = true
  const progress = el('span', '', 'sr-only')
  progress.setAttribute('role', 'status')
  content.append(placeholder, featured, list, status, more, progress)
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
    more.classList.add('loading')
    if (!offset && !failed) placeholder.hidden = false
    sentinel?.unobserve(more)
    progress.textContent = offset ? '正在加载更多…' : '正在读取榜单…'
    try {
      const page = browserPreview
        ? { total: localRows.length, rows: localRows.slice(offset, offset + rowBatch) }
        : await view.request('rows', { ...target, offset }, { signal: request.signal })
      if (request.signal.aborted) return
      if (!record(page) || !integer(page.total) || !validRows(page.rows) ||
          page.total !== (total ?? page.total) || page.rows.length !== Math.min(rowBatch, page.total - offset) ||
          !page.rows.every((row, index) => row.rank === offset + index + 1)) {
        throw new Error('Invalid chart page')
      }
      const hadFocus = document.activeElement === more
      const items = appendRows(page.rows, page.total)
      if (hadFocus) items[0]?.querySelector('button')?.focus({ preventScroll: true })
    } catch {
      if (!request.signal.aborted) {
        failed = true
        placeholder.hidden = true
        status.textContent = '榜单加载失败。'
        more.textContent = '重试'
      }
    } finally {
      if (pending === request) {
        pending = undefined
        more.removeAttribute('aria-disabled')
        more.classList.remove('loading')
        progress.textContent = ''
        syncMore()
      }
    }
  }
  function appendRows(rows: readonly Row[], count: number) {
    placeholder.hidden = true
    const items = rows.map(row => rankItem(row, linkArtists, playback, currentArtist))
    if (!offset && !isArtist && 'chart' in target && items.length) {
      featured.append(items.shift()!)
      featured.hidden = false
      artwork.add(featured, 'preview')
    }
    list.append(...items)
    list.hidden = !list.childElementCount
    for (const item of items) artwork.add(item)
    list.start = featured.hidden ? 1 : 2
    offset += rows.length
    playback?.update(offset)
    total = count
    failed = false
    status.textContent = offset ? '' : currentArtist ? '暂无歌曲。' : '本期没有上榜条目。'
    more.textContent = '加载更多'
    return items
  }

  function pause() {
    active = false
    playback?.pause()
    artwork.pause()
    sentinel?.unobserve(more)
    pending?.abort()
    pending = undefined
    more.removeAttribute('aria-disabled')
    more.classList.remove('loading')
    progress.textContent = ''
  }

  if (isArtist && localRows.length) {
    const count = 'chart' in target ? snapshot?.charts[target.chart]?.count : undefined
    appendRows(localRows.slice(0, rowBatch), count ?? localRows.length)
    syncMore()
  } else {
    void nextPage()
  }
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
  status.classList.add('sr-only')
  if (!snapshot) {
    chartPage?.section.remove()
    chartPages.delete(category)
    renderChart()
  }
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
  for (const entry of chartPages.values()) {
    entry.page?.dispose()
    entry.section.remove()
  }
  chartPages.clear()
  renderChart()
}

let searchToken = 0
async function runChartSearch() {
  const query = searchInput.value.trim()
  const token = ++searchToken
  if (!query) {
    searchPanel.hidden = true
    searchPanel.replaceChildren()
    if (!artistHistory.length) chartPanel.hidden = false
    return
  }
  while (artistHistory.length) backToResults()
  chartPanel.hidden = true
  searchPanel.hidden = false
  searchPanel.replaceChildren(el('p', '正在搜索…', 'empty'))
  try {
    const response = browserPreview
      ? { artists: [], songs: [] }
      : (await view.request('searchCharts', { query })) as { artists?: Row[], songs?: Row[] }
    if (token !== searchToken) return
    const artists = Array.isArray(response?.artists) ? response.artists : []
    const songs = Array.isArray(response?.songs) ? response.songs : []
    searchPanel.replaceChildren()
    if (!artists.length && !songs.length) {
      const more = el('button', '去 B 站搜索', 'song-action')
      more.onclick = () => { void openSearch(query, more, query) }
      searchPanel.append(el('p', '本期榜单未收录匹配的歌手或歌曲。', 'empty'), more)
      return
    }
    if (artists.length) {
      searchPanel.append(el('h3', `歌手（${artists.length}）`, 'search-group-title'))
      const list = el('div', '', 'search-artist-list')
      for (const row of artists) {
        const control = button(`${row.title}`, () => {
          showArtist({ id: row.id, name: row.title }, control)
        }, 'search-artist-chip')
        list.append(control)
      }
      searchPanel.append(list)
    }
    if (songs.length) {
      searchPanel.append(el('h3', `上榜歌曲（${songs.length}）`, 'search-group-title'))
      const list = el('ul', '', 'search-song-list')
      for (const row of songs) {
        const item = el('li', '', 'search-song-item')
        const credit = row.artists?.map(a => a.name).join(' / ') ?? ''
        const label = [row.title, credit, 'chartLabel' in row ? row.chartLabel : ''].filter(Boolean).join(' — ')
        const control = button(label, () => {
          void openSearch(credit ? `${row.title} ${credit}` : row.title, control, row.title, credit)
        }, 'search-song-btn')
        item.append(control)
        list.append(item)
      }
      searchPanel.append(list)
    }
  } catch {
    if (token === searchToken) searchPanel.replaceChildren(el('p', '搜索暂时不可用，请重试。', 'empty'))
  }
}

const searchForm = document.querySelector<HTMLFormElement>('#chart-form')!
const openChartSearch = document.querySelector<HTMLButtonElement>('#open-search')!
function showSearch(open: boolean) {
  searchForm.hidden = !open
  openChartSearch.hidden = open
  openChartSearch.setAttribute('aria-expanded', String(open))
  searchForm.parentElement?.classList.toggle('searching', open)
  if (open) searchInput.focus()
  else {
    searchInput.value = ''
    void runChartSearch()
    openChartSearch.focus()
  }
}
openChartSearch.addEventListener('click', () => showSearch(true))
searchForm.addEventListener('submit', event => {
  event.preventDefault()
  void runChartSearch()
})
searchForm.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !event.isComposing) {
    event.preventDefault()
    showSearch(false)
  }
})
searchClear.addEventListener('click', () => showSearch(false))
function syncBackToTop() {
  backToTopButton.hidden = window.scrollY < window.innerHeight * 0.8
}
window.addEventListener('scroll', syncBackToTop, { passive: true })
backToTopButton.addEventListener('click', () => {
  window.scrollTo({ top: 0, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
})

if (!browserPreview) void connectAppearance()
void load()
