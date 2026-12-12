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
type State = { issue: string; tab: string; artist?: string; title?: string }

export default defineView<State>((root, initial) => {
  const update = (state: State) => {
    const { issue, tab, artist, title } = state
    const other = more.some(([id]) => tab === id)
    const select = (id: string) => ({ action: 'select', payload: { issue, tab: id === 'more' ? 'acg' : id } })
    const header = artist
      ? [
          element(
            'Stack',
            { direction: 'row', gap: 'medium', padding: 'small' },
            element('Button', { label: '‹ 歌手榜', onPress: () => select('artists') }),
            element('Text', { value: title ?? '', lines: 1 }),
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
        ? { onPress: (id: string) => ({ action: 'select', payload: { issue, tab, artist: id } }) }
        : {}),
    })
    root.replaceChildren(...header, list)
  }
  update(initial)
  return { update }
})
