import { defineCommand } from '@bilimusic/vite-bmplugin/command'

import { openCharts } from '../open.ts'

export default defineCommand({
  title: '打开音乐榜',
  icon: { kind: 'plugin', id: 'entry' },
  handler: openCharts,
})
