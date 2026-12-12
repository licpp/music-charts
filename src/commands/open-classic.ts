import { defineCommand } from '@bilimusic/vite-bmplugin/command'
export default defineCommand({
  title: '音乐榜 · 经典视图',
  icon: { kind: 'plugin', id: 'entry' },
  async handler(sdk) {
    await sdk.views.open('home')
  },
})
