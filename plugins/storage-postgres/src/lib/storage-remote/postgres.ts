import { clientLibrary, connectionTimeout, queryTimeout } from '../../../../../shared/storage-remote/shared.ts'
import { sqlDriver, upsertSql } from '../../../../../shared/storage-remote/sql.ts'

function lockNumber(key: string) {
  return Buffer.from(key.slice(0, 16), 'hex').readBigInt64BE().toString()
}

export const postgresDriver = sqlDriver({
  backend: 'postgres',
  defaultPort: 5432,
  async connect(options) {
    const { Client } = clientLibrary<typeof import('pg')>('pg')
    const client = new Client({ ...options, connectionTimeoutMillis: connectionTimeout, keepAlive: true,
      statement_timeout: queryTimeout, query_timeout: queryTimeout + 3000 })
    client.on('error', () => {}) // Queries report connection loss to the caller.
    try {
      await client.connect()
    } catch (error) {
      await client.end().catch(() => {})
      throw error
    }
    return {
      async query<T>(source: string, parameters?: readonly unknown[]) {
        const result = await client.query(source, [...parameters ?? []])
        return result.rows as T[]
      },
      close: () => client.end(),
    }
  },
  async prepare(client) {
    await client.query('BEGIN')
    try {
      await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockNumber('905ae2c653164601')])
      await client.query(`CREATE TABLE IF NOT EXISTS mas_storage_records (
        storage_key TEXT PRIMARY KEY, namespace TEXT COLLATE "C" NOT NULL,
        generation TEXT COLLATE "C" NOT NULL, collection_key BYTEA NOT NULL, record_key BYTEA NOT NULL,
        chunk_count INTEGER NOT NULL
      )`)
      await client.query('CREATE INDEX IF NOT EXISTS mas_storage_generation ON mas_storage_records (namespace, generation)')
      await client.query(`CREATE TABLE IF NOT EXISTS mas_storage_chunks (
        storage_key TEXT REFERENCES mas_storage_records (storage_key) ON DELETE CASCADE,
        chunk_no INTEGER NOT NULL, payload BYTEA NOT NULL, PRIMARY KEY (storage_key, chunk_no)
      )`)
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {})
      throw error
    }
  },
  async lock(client, key) {
    const [result] = await client.query<{ acquired: boolean }>('SELECT pg_try_advisory_lock($1::bigint) AS acquired', [lockNumber(key)])
    return result.acquired
  },
  async begin(client, readOnly) {
    await client.query(`BEGIN ISOLATION LEVEL REPEATABLE READ${readOnly ? ' READ ONLY' : ''}`)
  },
  placeholder: index => `$${index}`,
  upsert: `${upsertSql} ON CONFLICT (storage_key) DO UPDATE SET chunk_count = EXCLUDED.chunk_count`,
})
