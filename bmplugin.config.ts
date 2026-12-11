import { defineBmpluginConfig } from '@bilimusic/vite-bmplugin/config'
import { artworkPermissions } from './src/artwork.ts'

export default defineBmpluginConfig({
  manifest: {
    id: 'licpp.music-charts',
    platforms: ['macos', 'windows', 'linux', 'android', 'ios'],
    permissions: [
      'views.contribute', 'views.open',
      { name: 'catalog.search', scope: { providers: ['bilibili'], kinds: ['video'] } },
      { name: 'player.control', scope: { actions: ['play'] } },
      'player.read',
      { name: 'player.queue.write', scope: { actions: ['add'] } },
      { name: 'library.write', required: false, scope: { actions: ['playlist.add'] } },
      {
        name: 'workspace.external', required: false,
        scope: { origins: [
          'https://y.qq.com', 'https://music.163.com', 'https://music.apple.com',
          'https://www.kugou.com', 'https://www.officialcharts.com', 'https://www.billboard.com',
          'https://www.billboard-japan.com', 'https://music.bilibili.com',
          'https://www.rthk.hk', 'https://circlechart.kr',
        ] },
      },
      {
        name: 'http.request',
        scope: { allow: [
          { origin: 'https://licpp.github.io', pathPrefix: '/music-charts/data/', methods: ['GET'] },
          ...artworkPermissions,
        ] },
      },
    ],
    contributes: {
      slots: [{
        id: 'charts', title: '音乐榜', placement: 'explore.cards', template: 'card',
        command: 'open-charts',
      }],
    },
  },
  marketplace: {
    name: '音乐榜',
    description: 'licpp 的个人音乐榜插件。浏览歌手、华语、英语、日语、韩语、ACG、原创和 Billboard 榜。',
    category: 'tool',
    repository: 'https://github.com/licpp/music-charts',
    supportUrl: 'https://github.com/licpp/music-charts/issues',
  },
})
