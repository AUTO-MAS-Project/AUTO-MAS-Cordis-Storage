import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

async function verifyVendorFiles(plugin, packedFiles) {
  const expected = new Set(packedFiles.map(file => file.path))
  const vendor = 'dist/shared/vendor/node_modules'
  async function walk(directory) {
    for (const entry of await readdir(join(plugin, directory), { withFileTypes: true })) {
      if (entry.isDirectory()) await walk(directory + '/' + entry.name)
      else if (entry.name === 'package.json' && /(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+$/.test(directory)) {
        const manifest = directory + '/package.json'
        if (!expected.has(manifest)) throw new Error('Missing vendored package in npm archive: ' + manifest)
      }
    }
  }
  await walk(vendor)
}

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
  await verifyVendorFiles(cwd, item.files)
  const bytes = await readFile(join(release, item.filename))
  const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64')
  if (integrity !== item.integrity) throw new Error('Unexpected archive digest: ' + item.filename)
  result.push({ id, repository, commit, name: item.name, version: item.version, file: item.filename, bytes: bytes.length, integrity })
}
await writeFile(join(release, 'index.json'), JSON.stringify(result, null, 2) + '\n')
