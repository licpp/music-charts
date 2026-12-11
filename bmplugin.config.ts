import { defineBmpluginConfig } from '@bilimusic/vite-bmplugin/config'
import { artworkPermissions } from './src/artwork.ts'

export default defineBmpluginConfig({
  manifest: {
    id: 'licpp.music-charts',
    platforms: ['macos', 'windows', 'linux', 'android', 'ios'],
    permissions: [
      'views.contribute', 'views.open',
      {
        name: 'workspace.external', required: false,
        scope: { origins: [
          'https://y.qq.com', 'https://music.163.com', 'https://music.apple.com',
          'https://www.kugou.com', 'https://www.officialcharts.com', 'https://www.billboard.com',
          'https://www.billboard-japan.com', 'https://music.bilibili.com',
          'https://www.rthk.hk',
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
        id: 'charts', title: '音乐榜', placement: 'explore.rankings', template: 'rankedList',
        tabLabel: '音乐榜', command: 'open-charts',
      }],
    },
  },
  marketplace: {
    name: '音乐榜',
    description: 'licpp 的个人音乐榜插件。浏览华语、粤语、英语、日语、ACG、原创、Billboard 和歌手榜。',
    category: 'tool',
    repository: 'https://github.com/licpp/music-charts',
    supportUrl: 'https://github.com/licpp/music-charts/issues',
  },
})
