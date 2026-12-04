import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const release = join(root, 'release')
await mkdir(release, { recursive: true })
const repository = "AUTO-MAS-Cordis-Storage"
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
const result = []
for (const id of await readdir(join(root, 'plugins'))) {
  const cwd = join(root, 'plugins', id)
  await stat(join(cwd, 'dist', 'index.js'))
  const windows = process.platform === 'win32'
  const command = windows ? 'cmd.exe' : 'npm'
  const args = windows ? ['/d', '/s', '/c', 'npm.cmd'] : []
  const raw = execFileSync(command, [...args, 'pack', '--json', '--pack-destination', '../../release'], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
  })
  const [item] = JSON.parse(raw)
  const bytes = await readFile(join(release, item.filename))
  const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64')
  if (integrity !== item.integrity) throw new Error('Unexpected archive digest: ' + item.filename)
  result.push({ id, repository, commit, name: item.name, version: item.version, file: item.filename, bytes: bytes.length, integrity })
}
await writeFile(join(release, 'index.json'), JSON.stringify(result, null, 2) + '\n')
