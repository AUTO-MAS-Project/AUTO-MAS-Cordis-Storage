import { clientLibrary, connectionTimeout, keySize, queryTimeout } from '../../../../../shared/storage-remote/shared.ts'
import { sqlDriver, upsertSql } from '../../../../../shared/storage-remote/sql.ts'

export const mysqlDriver = sqlDriver({
  backend: 'mysql',
  defaultPort: 3306,
  async connect(options) {
    const mysql = clientLibrary<typeof import('mysql2/promise')>('mysql2/promise')
    const connection = await mysql.createConnection({ ...options, ssl: options.ssl || undefined, connectTimeout: connectionTimeout,
      enableKeepAlive: true, supportBigNumbers: true })
    return {
      async query<T>(source: string, parameters?: readonly unknown[]) {
        const query = { sql: source, timeout: queryTimeout }
        try {
          const [rows] = parameters ? await connection.execute(query, [...parameters] as never[]) : await connection.query(query)
          return rows as T[]
        } catch (error) {
          if ((error as { code?: string })?.code === 'PROTOCOL_SEQUENCE_TIMEOUT') connection.destroy()
          throw error
        }
      },
      close: () => connection.end(),
    }
  },
  async prepare(client) {
    await client.query(`CREATE TABLE IF NOT EXISTS mas_storage_records (
      storage_key CHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
      namespace VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      generation VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      collection_key VARBINARY(${keySize}) NOT NULL, record_key VARBINARY(${keySize}) NOT NULL,
      chunk_count INTEGER NOT NULL, INDEX mas_storage_generation (namespace, generation)
    ) ENGINE=InnoDB ROW_FORMAT=DYNAMIC`)
    await client.query(`CREATE TABLE IF NOT EXISTS mas_storage_chunks (
      storage_key CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      chunk_no INTEGER NOT NULL, payload MEDIUMBLOB NOT NULL, PRIMARY KEY (storage_key, chunk_no),
      FOREIGN KEY (storage_key) REFERENCES mas_storage_records (storage_key) ON DELETE CASCADE
    ) ENGINE=InnoDB`)
  },
  async lock(client, key) {
    const [result] = await client.query<{ acquired: number | string | null }>('SELECT GET_LOCK(?, 0) AS acquired', [key])
    return Number(result.acquired) === 1
  },
  async begin(client, readOnly) {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
    await client.query(readOnly ? 'START TRANSACTION READ ONLY' : 'START TRANSACTION')
  },
  upsert: `${upsertSql} ON DUPLICATE KEY UPDATE chunk_count = VALUES(chunk_count)`,
})
