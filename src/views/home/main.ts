import { view } from '@bilimusic/plugin-sdk/view'
import { billboardChartKey, retiredChartKey, type Artist, type Row, type Snapshot as StoredSnapshot } from '../../snapshot'
import { browserPreview, cover, loadArtwork, stopArtwork } from './artwork'
import './style.css'

const categories = [
  ['mandarin', '华语'], ['cantonese', '粤语'], ['english', '英语'],
  ['japanese', '日语'], ['acg', 'ACG'], ['original', '原创'],
  [billboardChartKey, 'Billboard'], ['artists', '歌手榜'],
] as const
type Category = typeof categories[number][0]
type Snapshot = Pick<StoredSnapshot, 'week' | 'preview' | 'charts' | 'artistSongs'>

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

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K, text = '', className = '',
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag)
  element.textContent = text
  element.className = className
  return element
}

function button(text: string, click: () => void, className = '') {
  const control = el('button', text, className)
  control.type = 'button'
  control.addEventListener('click', click)
  return control
}

const navigation = document.querySelector<HTMLElement>('#categories .category-list')!
const meta = document.querySelector<HTMLElement>('#week')!
const notice = document.querySelector<HTMLElement>('#notice')!
const chartPanel = document.querySelector<HTMLElement>('#chart')!
const artistPanel = document.querySelector<HTMLElement>('#artist')!
const categoryButtons = new Map<Category, HTMLButtonElement>()
let snapshot: Snapshot | null = null
let category: Category = 'mandarin'
let loading = false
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
    if (key === category && artistPanel.hidden) control.setAttribute('aria-current', 'true')
    else control.removeAttribute('aria-current')
  }
}

function selectCategory(key: Category) {
  const changed = key !== category
  const wasArtist = !artistPanel.hidden
  category = key
  if (!changed && wasArtist) stopArtwork()
  artistPanel.hidden = true
  artistPanel.replaceChildren()
  chartPanel.hidden = false
  if (changed) {
    renderChart()
    window.scrollTo(0, 0)
  } else if (wasArtist) {
    loadArtwork(chartPanel)
  }
  updateNavigation()
}

for (const [key, name] of categories) {
  const control = button(name, () => selectCategory(key))
  control.setAttribute('aria-controls', 'chart')
  categoryButtons.set(key, control)
  navigation.append(control)
}
updateNavigation()

function showArtist(artist: Artist, origin: HTMLButtonElement) {
  if (!snapshot) return
  stopArtwork()
  const previousResults = artistPanel.hidden ? null : Array.from(artistPanel.childNodes)
  const previousScroll = window.scrollY
  const heading = el('h2', artist.name)
  heading.id = 'artist-title'
  heading.tabIndex = -1
  const back = button(previousResults ? '‹ 返回上一位歌手' : '‹ 返回榜单', () => {
    stopArtwork()
    artistPanel.replaceChildren(...(previousResults ?? []))
    artistPanel.hidden = !previousResults
    chartPanel.hidden = Boolean(previousResults)
    updateNavigation()
    loadArtwork(previousResults ? artistPanel : chartPanel)
    origin.focus({ preventScroll: true })
    window.scrollTo(0, previousScroll)
  }, 'action back')
  const content = el('div')
  artistPanel.replaceChildren(back, heading, content)
  chartPanel.hidden = true
  artistPanel.hidden = false
  renderRows(content, { artist: artist.id }, false, own(snapshot.artistSongs, artist.id), artist.id)
  updateNavigation()
  window.scrollTo(0, 0)
  heading.focus({ preventScroll: true })
}

function artistLink(artist: Artist, className: string) {
  const control = button(artist.name, () => showArtist(artist, control), className)
  control.setAttribute('aria-label', `查看 ${artist.name} 的上榜歌曲`)
  return control
}

function hostAction(
  label: string, action: 'search' | 'source',
  payload: { query: string } | { source: string; url: string }, failure: string,
  className = 'action',
) {
  const error = el('span', '', 'action-error')
  error.setAttribute('role', 'status')
  let pending = false
  const control = button(label, async () => {
    if (pending) return
    pending = true
    error.textContent = ''
    try {
      await view.request(action, payload)
    } catch {
      error.textContent = failure
    } finally {
      pending = false
    }
  }, className)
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
    return hostAction(label, 'source', { source, url }, '原榜打开失败，请重试。')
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
  if (!row.evidence?.length) return
  const body = el('ul', '', 'evidence')
  body.id = 'song-sources-' + ++nextDetailsId
  body.hidden = true
  for (const entry of row.evidence) {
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
  const control = button('详情', () => toggleDetails(Boolean(body.hidden)), 'action details-toggle')
  function toggleDetails(open: boolean) {
    body.hidden = !open
    control.setAttribute('aria-expanded', String(open))
  }
  control.setAttribute('aria-label', row.title + ' 的来源名次')
  control.setAttribute('aria-controls', body.id)
  toggleDetails(false)
  return { control, body, toggleDetails }
}

function rankItem(row: Row, isArtist: boolean, linkArtists: boolean, currentArtist?: string) {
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

  const image = cover(row.artworkUrl, isArtist ? row.title : undefined)
  const primary = el('div', '', 'primary')
  const title = el('h3', '', 'track')
  const details = isArtist ? undefined : rowDetails(row)
  if (isArtist) {
    title.append(artistLink({ id: row.id, name: row.title }, 'track-link'))
  } else if (!browserPreview) {
    const query = [row.title, ...(row.artists ?? []).map(artist => artist.name)].join(' ')
    const search = hostAction(row.title, 'search', { query }, '搜索失败，请重试。', 'track-link')
    search.querySelector('button')?.setAttribute('aria-label', '搜索：' + row.title)
    title.append(search)
  } else if (details) {
    const disclosure = button(row.title, () => {
      details.control.click()
      details.control.focus()
    }, 'track-link')
    disclosure.setAttribute('aria-label', '来源名次：' + row.title)
    disclosure.setAttribute('aria-controls', details.body.id)
    title.append(disclosure)
  } else {
    title.textContent = row.title
  }
  primary.append(title)
  if (isArtist && row.count !== undefined) {
    primary.append(el('p', row.count + ' 首上榜歌曲', 'credits'))
  } else if (row.artists?.length) {
    const credits = el('div', '', 'credits')
    for (const artist of row.artists) {
      credits.append(linkArtists && artist.id !== currentArtist ? artistLink(artist, 'artist-link') : el('span', artist.name))
    }
    primary.append(credits)
  }

  const actions = el('div', '', 'row-actions')
  if (row.delta !== undefined) actions.append(movementFor(row.delta))
  if (details) actions.append(details.control)
  item.append(position, image, primary, actions)
  if (details) item.append(details.body)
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
  stopArtwork()
  const chart = snapshot && own(snapshot.charts, category)
  const title = category !== billboardChartKey && chart ? chart.title : categoryButtons.get(category)!.textContent!
  const heading = el('h2', title)
  heading.id = 'chart-title'
  chartPanel.replaceChildren(heading)
  if (!snapshot) return
  if (!chart || (category === billboardChartKey && chart.officialUrl && !chart.rows.length)) {
    chartPanel.append(el('p', '本周暂无该分类的榜单数据。', 'empty'))
    return
  }
  const content = el('div')
  chartPanel.append(content)
  renderRows(content, { chart: category }, chart.kind === 'artists', chart.rows)
}

function renderRows(
  content: HTMLElement,
  target: { chart: Category } | { artist: string },
  isArtist: boolean,
  localRows: readonly Row[] = [],
  currentArtist?: string,
) {
  const featured = rankingList('featured', '榜单前三')
  const list = rankingList('ranking', '上榜条目')
  const message = el('p', '', 'empty')
  message.setAttribute('role', 'status')
  let offset = 0
  const linkArtists = !('chart' in target && target.chart === billboardChartKey)
  let loadingRows = false
  const more = button('加载更多', () => { void nextPage() }, 'action load-more')
  more.hidden = true
  content.append(featured, list, message, more)

  async function nextPage() {
    if (loadingRows) return
    loadingRows = true
    more.setAttribute('aria-disabled', 'true')
    message.textContent = offset === 0 ? '正在读取榜单…' : ''
    try {
      const page = browserPreview
        ? { total: localRows.length, rows: localRows.slice(offset, offset + 40) }
        : await view.request('rows', { ...target, offset })
      if (!record(page) || !integer(page.total) || !validRows(page.rows) ||
          page.total < offset + page.rows.length) {
        throw new Error('Invalid chart page')
      }
      if (!page.rows.length && offset < page.total) throw new Error('Empty chart page')
      const hadFocus = document.activeElement === more
      const items = page.rows.map(row => rankItem(row, isArtist, linkArtists, currentArtist))
      const featuredCount = !isArtist && 'chart' in target ? Math.max(0, 3 - offset) : 0
      featured.append(...items.slice(0, featuredCount))
      list.append(...items.slice(featuredCount))
      featured.hidden = !featured.childElementCount
      list.hidden = !list.childElementCount
      for (const item of items) loadArtwork(item)
      offset += page.rows.length
      message.textContent = offset === 0 ? '本期没有上榜条目。' : ''
      more.hidden = offset >= page.total
      more.textContent = '加载更多'
      if (hadFocus && items[0]) {
        items[0].tabIndex = -1
        items[0].focus()
      }
    } catch {
      message.textContent = '榜单加载失败。'
      more.hidden = false
      more.textContent = '重试'
    } finally {
      loadingRows = false
      more.removeAttribute('aria-disabled')
    }
  }
  void nextPage()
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

  meta.textContent = snapshot?.week ?? ''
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
