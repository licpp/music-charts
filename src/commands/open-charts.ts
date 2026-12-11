import {defineCommand} from '@bilimusic/vite-bmplugin/command'

export default defineCommand({
  title: '打开音乐榜',
  handler: async sdk => {
    await sdk.views.open('home')
  }
})
