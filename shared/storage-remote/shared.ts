import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import type { DatabaseSession, Row, StorageDriver } from '@auto-mas/plugin-sdk/server/database'
import type { Feature, FeatureRuntime } from '@auto-mas/plugin-sdk/server/features'

export type DriverOptions = Record<string, unknown>
export type Parameters = readonly unknown[]
export const chunkSize = 256 * 1024
export const keySize = 8192
export const connectionTimeout = 10_000
export const queryTimeout = 15_000

const require = createRequire(new URL('../vendor/entry.cjs', import.meta.url))

export function clientLibrary<T>(name: string): T {
  return require(name) as T
}

export function driverFeature(id: string, label: string, driver: StorageDriver, runtime: FeatureRuntime): Feature {
  return { id, name: `${label} 存储驱动`, description: `在 storage.yml 中选择并配置 ${label} 后端，重启后生效`,
    required: runtime.storageStatus.backend === driver.backend,
    component: { inject: ['mas.storage-drivers'], apply(ctx) {
      const drivers = ctx.get('mas.storage-drivers') as { register(driver: StorageDriver): () => void }
      ctx.effect(() => drivers.register(driver))
    } } }
}

export function digest(...parts: string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

export function optionText(options: DriverOptions, key: string) {
  const value = options[key]
  if (typeof value !== 'string' || !value.trim()) throw new Error(`存储驱动需要有效的 ${key}`)
  return value
}

export function identifier(value: unknown, key: string) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_.-]{1,128}$/u.test(value)) {
    throw new Error(`存储驱动的 ${key} 需要 1 至 128 个英文字母、数字、下划线、连字符或点`)
  }
  return value
}

export function storageNamespace(options: DriverOptions) {
  return identifier(options.namespace ?? 'default', 'namespace')
}

export function keyBytes(value: string) {
  const bytes = Buffer.from(value)
  if (!value.isWellFormed() || bytes.length > keySize) throw new Error(`存储记录键必须是至多 ${keySize} 字节的有效 UTF-8`)
  return bytes
}

export function serializedRow(row: Row) {
  const payload = Buffer.from(JSON.stringify(row))
  const chunks: Buffer[] = []
  for (let offset = 0; offset < payload.length; offset += chunkSize) {
    chunks.push(payload.subarray(offset, offset + chunkSize))
  }
  return chunks
}

export function deserializeRow(chunks: Buffer[]): Row {
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Row
}

export class SerialOperations {
  private tail = Promise.resolve()

  run<T>(work: () => Promise<T>): Promise<T> {
    const task = this.tail.then(work)
    this.tail = task.then(() => undefined, () => undefined)
    return task
  }
}

export async function runSession<T>(session: DatabaseSession, work: (tx: DatabaseSession) => Promise<T>) {
  const operations = new SerialOperations()
  let active = true
  let failure: { cause: unknown } | undefined
  function run<S>(callback: () => Promise<S>) {
    if (!active) return Promise.reject(new Error('数据库事务已经结束'))
    return operations.run(async () => {
      if (failure) throw failure.cause
      try {
        return await callback()
      } catch (cause) {
        failure = { cause }
        throw cause
      }
    })
  }
  const ordered: DatabaseSession = {
    get: (collection, id) => run(() => session.get(collection, id)),
    list: collection => run(() => session.list(collection)),
    put: (collection, row) => run(() => session.put(collection, row)),
    remove: (collection, id) => run(() => session.remove(collection, id)),
    scan: (after, limit) => run(() => session.scan(after, limit)),
  }
  let result: T
  try {
    result = await work(ordered)
  } finally {
    active = false
    await operations.run(async () => {})
  }
  if (failure) throw failure.cause
  return result
}

export function sqlOptions(options: DriverOptions, defaultPort: number) {
  const { user, password, ssl } = options
  const port = options.port ?? defaultPort
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('存储驱动的 port 无效')
  if (typeof user !== 'string' || !user) throw new Error('存储驱动需要有效的 user')
  if (password !== undefined && typeof password !== 'string') throw new Error('存储驱动的 password 无效')
  if (ssl !== undefined && typeof ssl !== 'boolean' && (ssl === null || typeof ssl !== 'object' || Array.isArray(ssl))) {
    throw new Error('存储驱动的 ssl 无效')
  }
  const host = optionText(options, 'host').replace(/^\[(.*)\]$/u, '$1')
  return { host, database: optionText(options, 'database'), port, user, password,
    ssl: ssl === true ? {} : ssl as Record<string, unknown> | false | undefined }
}
