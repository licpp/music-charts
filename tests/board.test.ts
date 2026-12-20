import { expect, it } from 'vitest'
import { validateProtocolPayload } from '@bilimusic/plugin-sdk/contract'
import config from '../bmplugin.config'
import board from '../src/ui/board'

it('declares every component used when entering and leaving an artist page', async () => {
  const view = config.manifest.contributes?.views?.find((view) => view.id === 'board')
  const components = view && 'components' in view ? view.components : []
  const initial = { issue: '2026-12-11-3-1', tab: 'artists' }
  const ui = await board('board', initial)
  const texts: string[] = []
  async function send(message: unknown) {
    let result = await ui(message)
    const lists: string[] = []
    while (result && typeof result === 'object' && 'batch' in result && result.batch) {
      const { page, sequence, revision, changes } = validateProtocolPayload('StandardBatch', result.batch)
      for (const change of changes) {
        if (change.kind !== 'create' && change.kind !== 'update') continue
        expect(components).toContain(change.value.component)
        if (change.value.component === 'Text') texts.push(String(change.value.props.value))
        if (change.value.component === 'TrackList') lists.push(change.value.props.snapshot)
      }
      result = await ui({ kind: 'ack', page, sequence, revision })
    }
    return lists
  }
  const artist = 'artist-' + 'a'.repeat(24)
  expect(await send({ kind: 'open' })).toContain(initial.issue + ':chart:artists')
  expect(
    await send({ kind: 'state', value: { ...initial, query: '王菲', searchTab: 'artists', artistCount: 1, songCount: 2 } }),
  ).toContain(initial.issue + ':search:artists:' + encodeURIComponent('王菲'))
  expect(await send({ kind: 'state', value: { ...initial, query: '不存在', searchTab: 'artists', artistCount: 0, songCount: 0 } })).toEqual([])
  expect(await send({ kind: 'state', value: { ...initial, artist, title: '歌手甲', bio: '完整简介内容' } })).toContain(
    initial.issue + ':artist:' + artist,
  )
  const profile = { profile: true, issue: initial.issue, artist, visit: 5, bio: '新简介' }
  await send({ kind: 'state', value: { ...initial, artist, visit: 5, title: '歌手甲' } })
  expect(await send({ kind: 'state', value: profile })).toEqual([])
  expect(texts).toContain('新简介')
  await send({ kind: 'state', value: { ...profile, visit: 4, bio: '过期' } })
  expect(texts).not.toContain('过期')
  await send({ kind: 'state', value: initial })
  await send({ kind: 'state', value: { ...profile, visit: 6, bio: '先到的缓存' } })
  expect(texts).not.toContain('先到的缓存')
  await send({ kind: 'state', value: { ...initial, artist, visit: 6, title: '歌手甲' } })
  expect(texts).toContain('先到的缓存')
  expect(await send({ kind: 'state', value: initial })).toContain(initial.issue + ':chart:artists')
})
