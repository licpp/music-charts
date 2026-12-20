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
  navigation?: boolean
  artist?: string
  title?: string
  avatar?: string
  bio?: string
  visit?: number
  profile?: boolean
}

export default defineView<State>((root, initial) => {
  // A cached profile can arrive before the route commits. Only the matching
  // visit may append it, and the TrackList must keep its identity and scroll.
  let active: { key: string; text: HTMLElement } | undefined
  let pending: { key: string; bio: string } | undefined
  const description = (value: string) => element('Text', { value, tone: 'secondary', lines: 3 })
  const update = (state: State) => {
    const key = [state.issue, state.artist, state.visit].join(':')
    if (state.profile) {
      if (!state.bio) return
      if (active?.key === key) active.text.append(description(state.bio))
      else pending = { key, bio: state.bio }
      return
    }
    active = undefined
    const resolvedBio = state.bio ?? (pending?.key === key ? pending.bio : undefined)
    pending = undefined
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
      const text = element('Stack', { direction: 'column', gap: 'small' },
        element('Text', { value: title ?? '', lines: 1, tone: 'primary' }),
        ...(resolvedBio ? [description(resolvedBio)] : []),
      )
      active = { key, text }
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
    const searchBar = element(
      'Stack',
      { direction: 'row', gap: 'small' },
      element('Input', {
        label: '搜索歌手或上榜歌曲',
        placeholder: '搜索歌手或上榜歌曲',
        value: query ?? '',
        onInput: (value: string) => search(value, searchTab),
        onSubmit: (value: string) => search(value, searchTab),
      }),
      ...(trimmed
        ? [element('Button', { label: '清空', tone: 'secondary', onPress: () => search('') })]
        : []),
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
          message: activeSearchTab === 'artists' ? '未找到匹配歌手' : '未找到匹配上榜歌曲',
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
    root.replaceChildren(searchBar, ...tabs, body)
  }
  update(initial)
  return { update }
})
