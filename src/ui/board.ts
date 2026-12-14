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
type State = {
  issue: string
  tab: string
  navigation?: boolean
  artist?: string
  title?: string
  avatar?: string
  bio?: string
}

export default defineView<State>((root, initial) => {
  const update = (state: State) => {
    const { issue, tab, artist, title, avatar, bio, navigation } = state
    const other = more.some(([id]) => tab === id)
    const select = (id: string) => ({ action: 'select', payload: { issue, tab: id === 'more' ? 'acg' : id } })
    const header = artist
      ? [
          element(
            'Stack',
            { direction: 'row', gap: 'medium', padding: 'small' },
            ...(!navigation
              ? [element('Button', { label: '‹ 歌手榜', tone: 'secondary', onPress: () => select('artists') })]
              : []),
            ...(avatar ? [element('Artwork', { artwork: avatar, shape: 'avatar', label: title ?? '歌手头像' })] : []),
            element(
              'Stack',
              { direction: 'column', gap: 'small' },
              element('Text', { value: title ?? '', lines: 1, tone: 'primary' }),
              ...(bio ? [element('Text', { value: bio, tone: 'secondary', lines: 2 })] : []),
            ),
          ),
        ]
      : [
          element('Tabs', {
            items: items([...groups, ['more', '其他']]),
            selected: other ? 'more' : tab,
            onChange: select,
          }),
          ...(other ? [element('Tabs', { items: items(more), selected: tab, onChange: select })] : []),
        ]
    const snapshot = issue + ':' + (artist ? 'artist:' + artist : 'chart:' + tab)
    const list = element('TrackList', {
      snapshot,
      ranked: true,
      ...(tab === 'artists' && !artist
        ? {
            onPress: (id: string) => ({
              action: 'select',
              payload: { issue, tab, artist: id },
              ...(navigation && { navigation: 'push' }),
            }),
          }
        : {}),
    })
    root.replaceChildren(...header, list)
  }
  update(initial)
  return { update }
})
