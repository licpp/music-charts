import { sourceRank, type Evidence, type Row } from './snapshot'

type Item = ReturnType<typeof sourceRank> & { entry: Evidence }
type Group = { title: string; personal: boolean; items: Item[] }

// Personal list IDs include the provider's artist ID. A platform can also
// supply public charts, so neither its family nor its display name identifies a list.
const platforms = new Map([['qq', 'QQ 音乐'], ['netease', '网易云音乐'], ['apple', 'Apple Music']])

export function rankGroups(row: Row, artist?: string): Group[] {
  const charts: Item[] = []
  const personal: Item[] = []
  // A recording can appear under multiple release IDs in one list.
  // Match the scoring rule without dropping the underlying observations.
  const best = new Map<string, Evidence>()
  for (const entry of row.evidence ?? []) {
    const key = JSON.stringify([entry.source, entry.issue])
    const prior = best.get(key)
    if (!prior || entry.rank < prior.rank) best.set(key, entry)
  }
  for (const entry of best.values()) {
    const item = { entry, ...sourceRank(entry) }
    const provider = /^([a-z0-9_-]+)-artist-.+$/i.exec(entry.source)?.[1]
    if (provider) {
      // The artist endpoint has a capture date, not a chart issue.
      const label = platforms.get(provider) ?? (item.label.replace(/热门歌曲$/, '').trim() || item.label)
      personal.push({ ...item, label, date: '' })
    } else {
      charts.push(item)
    }
  }
  const groups: Group[] = []
  if (charts.length) groups.push({ title: '公共榜单', personal: false, items: charts })
  if (personal.length) {
    // Keep providers in the same position as the listener opens adjacent songs.
    personal.sort((a, b) => a.entry.source < b.entry.source ? -1 : a.entry.source > b.entry.source ? 1 : 0)
    const name = row.artists?.find(a => a.id === artist)?.name.replace(/[\s\u0000-\u001f\u007f]+/gu, ' ').trim()
    const title = name && name.length <= 60 ? name + '的热门歌曲' : '歌手热门歌曲'
    groups.push({ title, personal: true, items: personal })
  }
  return groups
}

// Keep three cells per row for existing standard pages. New hosts also
// recognize a heading and can collapse the unused note column.
export function rankSubtitle(row: Row, artist?: string) {
  const blocks = rankGroups(row, artist).map(group => ({
    heading: '# ' + group.title + '\t名次\t' + (group.personal ? '' : '榜期'),
    lines: group.items.map(item => [item.label, item.rank, item.date].join('\t')),
    accepted: [] as string[],
  }))
  // Reserve space for both sections even when one source has a very long name.
  // Include a line break before each line, except the very first one.
  let remaining = 512 + 1
  for (let i = 0; blocks.some(block => i < block.lines.length); i++) {
    for (const block of blocks) {
      const line = block.lines[i]
      if (!line) continue
      const cost = line.length + 1 + (block.accepted.length ? 0 : block.heading.length + 1)
      if (cost > remaining) continue
      block.accepted.push(line)
      remaining -= cost
    }
  }
  return blocks.flatMap(group => group.accepted.length ? [group.heading, ...group.accepted] : []).join('\n')
}
