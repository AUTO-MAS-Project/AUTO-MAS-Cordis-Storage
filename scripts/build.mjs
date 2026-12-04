import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = fileURLToPath(new URL('../', import.meta.url))
const workspace = join(root, 'plugins')
const write = async (path, contents) => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, contents) }
const extension = /(['"])(\.\.?\/[^'"\r\n]+?\.ts)\1/gu
const storageClients = { 'storage-mysql': 'mysql2', 'storage-postgres': 'pg', 'storage-mongodb': 'mongodb' }

async function build(id) {
  const plugin = join(workspace, id)
  const sourceRoot = join(plugin, 'src')
  const dist = join(plugin, 'dist')
  const shared = join(root, 'shared')
  const entry = join(sourceRoot, 'index.ts')
  const done = new Set()
  const output = path => {
    if (path.startsWith(sourceRoot + sep)) return join(dist, relative(sourceRoot, path)).replace(/\.ts$/, '.js')
    if (path.startsWith(shared + sep)) return join(dist, 'shared', relative(shared, path)).replace(/\.ts$/, '.js')
    throw new Error('Source outside the plugin workspace: ' + path)
  }
  async function compile(path) {
    if (done.has(path)) return
    done.add(path)
    const code = await readFile(path, 'utf8')
    const target = output(path)
    const compiled = ts.transpileModule(code, { fileName: path, compilerOptions: {
      target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.ESNext, verbatimModuleSyntax: true,
    } }).outputText
    const dependencies = new Set()
    await write(target, compiled.replace(extension, (_, quote, specifier) => {
      const dependency = resolve(dirname(path), specifier)
      dependencies.add(dependency)
      const link = relative(dirname(target), output(dependency)).split(sep).join('/')
      return quote + (link.startsWith('.') ? link : './' + link) + quote
    }))
    for (const dependency of dependencies) await compile(dependency)
  }
  await rm(dist, { recursive: true, force: true })
  await compile(entry)
  const sources = await readdir(sourceRoot, { withFileTypes: true })
  for (const item of sources) if (item.isDirectory() && item.name === 'assets') {
    await cp(join(sourceRoot, item.name), join(dist, item.name), { recursive: true })
  }
  await cp(join(root, 'LICENSE'), join(dist, 'LICENSE'))
  if (storageClients[id]) await vendorDependency(storageClients[id], plugin, join(dist, 'shared', 'vendor', 'node_modules'))
  const metadata = JSON.parse(await readFile(join(plugin, 'package.json'), 'utf8'))
  console.log('Built ' + metadata.name + '@' + metadata.version)
}

const readJson = async path => JSON.parse(await readFile(path, 'utf8'))

async function dependencyDirectory(name, from) {
  const lookup = createRequire(join(from, 'package.json'))
  try {
    return dirname(lookup.resolve(`${name}/package.json`))
  } catch (error) {
    if (error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED' && error.code !== 'MODULE_NOT_FOUND') throw error
    const path = lookup.resolve(name)
    let directory = dirname(path)
    while (directory !== dirname(directory)) {
      try {
        if ((await readJson(join(directory, 'package.json'))).name === name) return directory
      } catch (cause) {
        if (cause.code !== 'ENOENT') throw cause
      }
      directory = dirname(directory)
    }
    throw new Error(`Cannot find the installed package directory for ${name}`)
  }
}

async function vendorDependency(name, from, modules, ancestors = new Set()) {
  const directory = await dependencyDirectory(name, from)
  if (ancestors.has(directory)) throw new Error(`Cyclic storage client dependency: ${name}`)
  const target = join(modules, ...name.split('/'))
  await cp(directory, target, { recursive: true, dereference: true,
    // Installed packages already contain their published files. Their own publish filters
    // must not hide dependencies we place inside the driver archive later.
    filter: source => source !== join(directory, 'node_modules') && !['.npmignore', '.gitignore'].includes(basename(source)) })
  const manifest = await readJson(join(directory, 'package.json'))
  const parents = new Set([...ancestors, directory])
  for (const dependency of Object.keys(manifest.dependencies ?? {})) {
    await vendorDependency(dependency, directory, join(target, 'node_modules'), parents)
  }
  for (const dependency of Object.keys(manifest.optionalDependencies ?? {})) {
    // A platform-specific optional package can be absent from the locked installation.
    const installed = await dependencyDirectory(dependency, directory).catch(error => {
      if (error.code !== 'MODULE_NOT_FOUND') throw error
    })
    if (installed) await vendorDependency(dependency, directory, join(target, 'node_modules'), parents)
  }
}

for (const id of process.argv.length > 2 ? process.argv.slice(2) : await readdir(workspace)) {
  if (!/^[a-z][a-z0-9-]*$/.test(id)) throw new Error('Invalid plugin ID: ' + id)
  await build(id)
}
