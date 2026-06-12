import { existsSync, readFileSync, rmSync } from 'node:fs'
import { defineConfig } from 'vite'

const localManifestUrl = new URL('./app.local.json', import.meta.url)
const manifestUrl = existsSync(localManifestUrl)
  ? localManifestUrl
  : new URL('./app.json', import.meta.url)
const appJson = JSON.parse(
  readFileSync(manifestUrl, 'utf8'),
) as { version?: string }

export default defineConfig({
  server: { host: true, port: 5173 },
  build: { target: 'esnext' },
  plugins: [
    {
      name: 'omit-private-runtime-config',
      apply: 'build',
      closeBundle() {
        rmSync(new URL('./dist/evenapp.config.json', import.meta.url), { force: true })
      },
    },
  ],
  define: {
    __APP_VERSION__: JSON.stringify(appJson.version ?? 'dev'),
  },
})
