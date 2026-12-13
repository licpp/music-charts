import sources from './icons/sources.json' with { type: 'json' }

const prefixes: [string, keyof typeof sources.icons][] = [
  ['Apple Music', 'apple'], ['网易云', 'netease'], ['QQ ', 'qq'],
  ['Billboard', 'billboard'], ['酷狗', 'kugou'], ['Circle', 'circle'],
  ['JOOX', 'chart'], ['全球华语', 'chart'], ['英国官方', 'chart'],
  ['香港电台', 'chart'], ['哔哩哔哩', 'chart'],
]

// Field icon IDs use the label prefix's Unicode code points. No markup in
// the subtitle, so legacy readers still show the original names.
export const fieldIcons = prefixes.map(([prefix, name]) => ({
  id: 'field-' + Array.from(prefix, c => c.codePointAt(0)!.toString(16)).join('-'),
  entry: 'icons/sources.json',
  name,
}))

export function sourceIcon(label: string) {
  const key = prefixes.find(([prefix]) => label.startsWith(prefix))?.[1]
  if (!key) return
  const ns = 'http://www.w3.org/2000/svg'
  const icon = document.createElementNS(ns, 'svg')
  icon.setAttribute('viewBox', '0 0 24 24')
  icon.setAttribute('aria-hidden', 'true')
  icon.setAttribute('stroke-linecap', 'round')
  for (const paint of sources.icons[key]) {
    const path = document.createElementNS(ns, 'path')
    path.setAttribute('d', paint.d)
    path.setAttribute('fill', paint.fill)
    if ('stroke' in paint && paint.stroke) {
      path.setAttribute('stroke', paint.stroke)
      path.setAttribute('stroke-width', String(paint.strokeWidth))
    }
    icon.append(path)
  }
  return icon
}
