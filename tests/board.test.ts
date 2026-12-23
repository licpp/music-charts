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
  expect(await send({ kind: 'state', value: { ...initial, artist, title: '歌手甲' } })).toContain(
    initial.issue + ':artist:' + artist,
  )
  expect(texts).toContain('歌手甲')
  expect(await send({ kind: 'state', value: initial })).toContain(initial.issue + ':chart:artists')
})

it.each([true, false])('submits only explicit queries (header search %s)', async headerSearch => {
  const ui = await board('board', { issue: 'test', tab: 'artists', headerSearch })
  const opened = await ui({ kind: 'open' }) as { batch: { page: string; sequence: number; revision: number; changes: Array<{ kind: string; event?: string; action?: string; value?: { component: string; props: { enterKeyHint?: string } } }> } }
  const { page, sequence, revision, changes } = opened.batch
  const input = changes.find(change => change.value?.component === 'Input')
  expect(input?.value?.props.enterKeyHint).toBe(headerSearch ? 'search' : undefined)
  const action = (event: string) => changes.find(change => change.kind === 'listen' && change.event === event)?.action
  await ui({ kind: 'ack', page, sequence, revision })
  if (headerSearch) expect(action('input')).toBeUndefined()
  else {
    for (const value of ['王菲菲', '王菲']) {
      expect(await ui({ kind: 'event', action: action('input'), revision, value })).toMatchObject({ result: undefined })
    }
  }
  expect(await ui({ kind: 'event', action: action(headerSearch ? 'submit' : 'press'), revision, value: ' 王菲 ' }))
    .toMatchObject({ result: { action: 'search', payload: { query: '王菲' } } })
})
