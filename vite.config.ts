import { createReadStream, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig } from 'vite'
import { bilimusic } from '@bilimusic/vite-bmplugin'

export default defineConfig(({ command }) => ({
  build: { modulePreload: false },
  plugins: [
    {
      name: 'music-charts-local-preview',
      configureServer(server) {
        const preview = resolve(server.config.root, process.env.MUSIC_CHARTS_PREVIEW ?? '.local/current-preview.json')
        server.middlewares.use('/preview.json', (_request, response, next) => {
          if (existsSync(preview)) {
            response.setHeader('Content-Type', 'application/json; charset=utf-8')
            createReadStream(preview).pipe(response)
          } else {
            next()
          }
        })
      },
    },
    command === 'build' && bilimusic({ entry: './src/main.ts', views: './src/views' }),
  ],
}))
