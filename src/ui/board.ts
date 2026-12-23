import { defineView, element } from '@bilimusic/plugin-ui'

const groups = [
  ['artists', '歌手'],
  ['mandarin', '华语'],
  ['english', '英语'],
  ['japanese', '日语'],
  ['korean', '韩语'],
]
const more = [
  ['acg', 'ACG'],
  ['original', '原创'],
  ['billboard-hot-100', 'Billboard'],
]
const items = (values: string[][]) => values.map(([id, label]) => ({ id, label }))
type SearchScope = 'artists' | 'songs'
type State = {
  issue: string
  tab: string
  query?: string
  searchTab?: SearchScope
  artistCount?: number
  songCount?: number
  headerSearch?: boolean
  navigation?: boolean
  artist?: string
  title?: string
  avatar?: string
}

export default defineView<State>((root, initial) => {
  const update = (state: State) => {
    const { issue, tab, query, searchTab, artistCount, songCount, artist, title, avatar, navigation } = state
    const other = more.some(([id]) => tab === id)
    const trimmed = (query ?? '').trim()
    const activeSearchTab: SearchScope = searchTab === 'songs' ? 'songs' : 'artists'
    const select = (id: string) => ({ action: 'select', payload: { issue, tab: id === 'more' ? 'acg' : id } })
    const search = (nextQuery: string, nextScope?: SearchScope, explicitScope = false) => ({
      action: 'search',
      payload: {
        issue,
        tab,
        query: nextQuery,
        ...(nextScope ? { searchTab: nextScope } : {}),
        ...(explicitScope ? { explicitScope: true } : {}),
      },
    })
    if (artist) {
      const text = element('Text', { value: title ?? '', lines: 1, tone: 'primary' })
      const header = [
        element(
          'Stack',
          { direction: 'row', gap: 'medium', padding: 'small' },
          ...(!navigation
            ? [element('Button', { label: '‹ 返回', tone: 'secondary', onPress: () => select(tab) })]
            : []),
          ...(avatar ? [element('Artwork', { artwork: avatar, shape: 'avatar', label: title ?? '歌手头像' })] : []),
          text,
        ),
      ]
      const list = element('TrackList', {
        snapshot: issue + ':artist:' + artist,
        ranked: true,
      })
      root.replaceChildren(...header, list)
      return
    }
    // Submit-only field. Editing stays local to the host, including IME input.
    const searchProps = {
      label: '搜索歌手或上榜歌曲',
      placeholder: '搜索歌手或上榜歌曲',
      value: query ?? '',
      ...(state.headerSearch && { enterKeyHint: 'search' as const }),
      onSubmit: (value: string) => search(value.trim(), searchTab),
    }
    let draft = query ?? ''
    const searchBar = state.headerSearch
      ? element('Input', searchProps)
      : element('Stack', { direction: 'row', gap: 'small' },
          element('Input', { ...searchProps, onInput: (value: string) => { draft = value } }),
          element('Button', { label: '搜索', tone: 'secondary', onPress: () => search(draft.trim(), searchTab) }),
          ...(trimmed ? [element('Button', { label: '清空', tone: 'secondary', onPress: () => search('') })] : []),
        )
    const tabs = trimmed
      ? [
          element('Tabs', {
            items: [
              { id: 'artists', label: artistCount !== undefined ? `歌手 (${artistCount})` : '歌手' },
              { id: 'songs', label: songCount !== undefined ? `歌曲 (${songCount})` : '歌曲' },
            ],
            selected: activeSearchTab,
            onChange: (id: string) => search(query ?? trimmed, id === 'songs' ? 'songs' : 'artists', true),
          }),
        ]
      : [
          element('Tabs', {
            items: items([...groups, ['more', '其他']]),
            selected: other ? 'more' : tab,
            onChange: select,
          }),
          ...(other ? [element('Tabs', { items: items(more), selected: tab, onChange: select })] : []),
        ]
    const emptySearch =
      trimmed &&
      ((activeSearchTab === 'artists' && artistCount === 0) || (activeSearchTab === 'songs' && songCount === 0))
    const body = emptySearch
      ? element('Status', {
          state: 'empty',
          message: artistCount === 0 && songCount === 0 ? '本期榜单未收录匹配的歌手或歌曲' : activeSearchTab === 'artists' ? '未找到匹配歌手' : '未找到匹配上榜歌曲',
        })
      : element('TrackList', {
          snapshot: trimmed
            ? `${issue}:search:${activeSearchTab}:${encodeURIComponent(trimmed)}`
            : `${issue}:chart:${tab}`,
          ranked: true,
          ...((!trimmed && tab === 'artists') || (trimmed && activeSearchTab === 'artists')
            ? {
                onPress: (id: string) => ({
                  action: 'select',
                  payload: {
                    issue,
                    tab,
                    artist: id,
                    ...(trimmed ? { query: trimmed, searchTab: activeSearchTab } : {}),
                  },
                  ...(navigation && { navigation: 'push' }),
                }),
              }
            : {}),
        })
    root.replaceChildren(searchBar, ...tabs, body,
      ...(trimmed && artistCount === 0 && songCount === 0 ? [
        element('Button', { label: '去 B 站搜索', tone: 'secondary', onPress: () => ({
          action: 'searchVideos', payload: { issue, tab, query: trimmed },
        }) }),
      ] : []),
    )
  }
  update(initial)
  return { update }
})
