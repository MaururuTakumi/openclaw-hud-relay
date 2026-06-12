import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

const localManifest = new URL('../app.local.json', import.meta.url)
const manifest = process.env.EVENAPP_MANIFEST || (existsSync(localManifest) ? 'app.local.json' : 'app.json')
const args = ['pack', manifest, './dist', ...process.argv.slice(2)]

console.error(`evenapp pack: using ${manifest}`)

const result = spawnSync('evenhub', args, {
  stdio: 'inherit',
  shell: process.platform === 'win32',
})

if (result.error) {
  console.error(result.error.message)
  process.exit(1)
}

process.exit(result.status ?? 1)
