import type { DatabaseConnection, DatabaseSession, Row, StorageCursor, StorageDriver } from '@auto-mas/plugin-sdk/server/database'
import { deserializeRow, digest, identifier, keyBytes, runSession, SerialOperations, serializedRow, sqlOptions, storageNamespace,
  type Parameters } from './shared.ts'

type RecordHead = { storage_key: string; collection_key: Buffer; chunk_count: number }
type Chunk = { payload: Buffer }

export interface SqlConnection {
  query<T>(sql: string, parameters?: Parameters): Promise<T[]>
  close(): Promise<void>
}

export interface SqlDialect {
  backend: 'mysql' | 'postgres'
  defaultPort: number
  connect(options: ReturnType<typeof sqlOptions>): Promise<SqlConnection>
  prepare(client: SqlConnection): Promise<void>
  lock(client: SqlConnection, key: string): Promise<boolean>
  begin(client: SqlConnection, readOnly: boolean): Promise<void>
  upsert: string
  placeholder?: (index: number) => string
}

function session(query: SqlConnection['query'], namespace: string, generation: string, upsert: string): DatabaseSession {
  const scope = [namespace, generation]
  const key = (collection: string, id: string) => digest(...scope, collection, id)
  async function read(head: RecordHead) {
    const chunks: Buffer[] = []
    for (let index = 0; index < head.chunk_count; index++) {
      const [entry] = await query<Chunk>('SELECT payload FROM mas_storage_chunks WHERE storage_key = ? AND chunk_no = ?',
        [head.storage_key, index])
      if (!entry) throw new Error('存储记录缺少数据分片')
      chunks.push(entry.payload)
    }
    return deserializeRow(chunks)
  }
  const headColumns = 'storage_key, collection_key, chunk_count'
  return {
    async get(collection, id) {
      const [row] = await query<RecordHead>(`SELECT ${headColumns} FROM mas_storage_records WHERE storage_key = ?`, [key(collection, id)])
      return row ? read(row) : undefined
    },
    async list(collection) {
      const results = await query<RecordHead>(`SELECT ${headColumns} FROM mas_storage_records
        WHERE namespace = ? AND generation = ? AND collection_key = ? ORDER BY record_key`, [...scope, keyBytes(collection)])
      const rows: Row[] = []
      for (const result of results) rows.push(await read(result))
      return rows
    },
    async put(collection, row) {
      const chunks = serializedRow(row)
      const storageKey = key(collection, row.id)
      await query(upsert, [storageKey, ...scope, keyBytes(collection), keyBytes(row.id), chunks.length])
      await query('DELETE FROM mas_storage_chunks WHERE storage_key = ?', [storageKey])
      for (const [index, payload] of chunks.entries()) {
        await query('INSERT INTO mas_storage_chunks (storage_key, chunk_no, payload) VALUES (?, ?, ?)', [storageKey, index, payload])
      }
    },
    async remove(collection, id) {
      await query('DELETE FROM mas_storage_records WHERE storage_key = ?', [key(collection, id)])
    },
    async scan(after: StorageCursor | undefined, limit: number) {
      const predicate = after ? 'AND (collection_key > ? OR (collection_key = ? AND record_key > ?))' : ''
      const cursor = after ? [keyBytes(after.collection), keyBytes(after.collection), keyBytes(after.id)] : []
      const results = await query<RecordHead>(`SELECT ${headColumns} FROM mas_storage_records
        WHERE namespace = ? AND generation = ? ${predicate} ORDER BY collection_key, record_key LIMIT ?`,
      [...scope, ...cursor, limit])
      const records = []
      for (const result of results) records.push({ collection: result.collection_key.toString(), row: await read(result) })
      return records
    },
  }
}

export const upsertSql =
  'INSERT INTO mas_storage_records (storage_key, namespace, generation, collection_key, record_key, chunk_count) VALUES (?, ?, ?, ?, ?, ?)'

export function sqlDriver(dialect: SqlDialect): StorageDriver {
  const leases = new Map<string, { client: SqlConnection; operations: SerialOperations }>()
  const settings = (options: Record<string, unknown>) => sqlOptions(options, dialect.defaultPort)
  async function open(options: ReturnType<typeof settings>) {
    const client = await dialect.connect(options)
    try {
      await dialect.prepare(client)
      return client
    } catch (error) {
      await client.close().catch(() => {})
      throw error
    }
  }
  function leaseKey(options: ReturnType<typeof settings>, namespace: string) {
    return JSON.stringify([options.host, options.port, options.database, namespace])
  }
  return {
    backend: dialect.backend,
    async lease(options) {
      const config = settings(options)
      const namespace = storageNamespace(options)
      const location = leaseKey(config, namespace)
      if (leases.has(location)) throw new Error('该数据库命名空间已被另一个存储连接占用')
      const client = await dialect.connect(config)
      try {
        if (!await dialect.lock(client, digest('mas.storage', config.database, namespace))) {
          throw new Error('该数据库命名空间已被另一个 Cordis 实例占用')
        }
      } catch (error) {
        await client.close().catch(() => {})
        throw error
      }
      const operations = new SerialOperations()
      leases.set(location, { client, operations })
      let released = false
      let timer: ReturnType<typeof setTimeout>
      function keepAlive() {
        timer = setTimeout(async () => {
          try {
            await operations.run(async () => { if (!released) await client.query('SELECT 1') })
          } catch {
            // The same connection holds the lock and performs writes, so a lost connection cannot continue writing.
            return
          }
          if (!released) keepAlive()
        }, 30_000)
        timer.unref()
      }
      keepAlive()
      return async () => {
        if (released) return
        released = true
        clearTimeout(timer)
        leases.delete(location)
        await operations.run(() => client.close())
      }
    },
    async generations(options) {
      const namespace = storageNamespace(options)
      const client = await open(settings(options))
      try {
        const p = dialect.placeholder?.(1) ?? '?'
        return (await client.query<{ generation: string }>(`SELECT DISTINCT generation FROM mas_storage_records WHERE namespace = ${p}`,
          [namespace])).map(entry => entry.generation)
      } finally {
        await client.close()
      }
    },
    async connect(options, name) {
      const config = settings(options)
      const generation = identifier(name, 'generation')
      const namespace = storageNamespace(options)
      const leased = leases.get(leaseKey(config, namespace))
      const client = leased?.client ?? await open(config)
      const operations = leased?.operations ?? new SerialOperations()
      if (leased) await operations.run(() => dialect.prepare(client))
      const reads = new SerialOperations()
      let reader: SqlConnection | undefined
      let closed = false
      async function inTransaction<T>(connection: SqlConnection, readOnly: boolean, work: (tx: DatabaseSession) => Promise<T>) {
        const query: SqlConnection['query'] = async (sql, parameters) => {
          let index = 0
          return connection.query(dialect.placeholder ? sql.replaceAll('?', () => dialect.placeholder!(++index)) : sql, parameters)
        }
        await dialect.begin(connection, readOnly)
        try {
          const result = await runSession(session(query, namespace, generation, dialect.upsert), work)
          await connection.query('COMMIT')
          return result
        } catch (error) {
          await connection.query('ROLLBACK').catch(() => {})
          throw error
        }
      }
      async function read<T>(work: (tx: DatabaseSession) => Promise<T>) {
        if (closed) throw new Error('数据库连接已关闭')
        return reads.run(async () => {
          reader ??= await dialect.connect(config)
          try {
            return await inTransaction(reader, true, work)
          } catch (error) {
            await reader.close().catch(() => {})
            reader = undefined
            throw error
          }
        })
      }
      const connection: DatabaseConnection = {
        async transaction<T>(work: (tx: DatabaseSession) => Promise<T>) {
          if (closed) throw new Error('数据库连接已关闭')
          return operations.run(() => inTransaction(client, false, work))
        },
        get(collection, id) { return read(tx => tx.get(collection, id)) },
        list(collection) { return read(tx => tx.list(collection)) },
        put(collection, row) { return this.transaction(tx => tx.put(collection, row)) },
        remove(collection, id) { return this.transaction(tx => tx.remove(collection, id)) },
        scan(after, limit) { return read(tx => tx.scan(after, limit)) },
        async close() {
          if (closed) return
          closed = true
          await Promise.all([reads.run(async () => { await reader?.close() }),
            operations.run(async () => { if (!leased) await client.close() })])
        },
      }
      return connection
    },
  }
}
