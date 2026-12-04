import { randomUUID } from 'node:crypto'
import type { Binary, ClientSession, Db, MongoClient } from 'mongodb'
import type { DatabaseConnection, DatabaseSession, Row, StorageDriver } from '@auto-mas/plugin-sdk/server/database'
import { clientLibrary, connectionTimeout, deserializeRow, digest, identifier, keyBytes, optionText, queryTimeout,
  runSession, SerialOperations, serializedRow, storageNamespace, type DriverOptions } from '../../../../../shared/storage-remote/shared.ts'

type Head = { _id: string; namespace: string; generation: string; collection_key: string; record_key: string; chunk_count: number }
type Chunk = { _id: string; record: string; number: number; payload: Binary | Buffer }
type LeaseDocument = { _id: string; owner: string; expires: Date }
type Lease = { owner: string; active: boolean; operations: SerialOperations }

const collation = { locale: 'simple' }
const records = (db: Db) => db.collection<Head>('mas_storage_records')
const chunks = (db: Db) => db.collection<Chunk>('mas_storage_chunks')
const leases = (db: Db) => db.collection<LeaseDocument>('mas_storage_leases')
const leaseTime = 60_000
const requiresTransactions = 'MongoDB 存储需要支持事务的副本集或分片集群'
const nextExpiration = [{ $set: { expires: { $add: ['$$NOW', leaseTime] } } }]
const live = { $expr: { $gt: ['$expires', '$$NOW'] } }
const transactionOptions = { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } } as const

function settings(options: DriverOptions) {
  return { uri: optionText(options, 'uri'), database: optionText(options, 'database'), namespace: storageNamespace(options) }
}

async function open({ uri, database }: ReturnType<typeof settings>) {
  const { MongoClient } = clientLibrary<typeof import('mongodb')>('mongodb')
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: connectionTimeout, connectTimeoutMS: connectionTimeout,
    socketTimeoutMS: queryTimeout,
    readPreference: 'primary', writeConcern: { w: 'majority' } })
  try {
    await client.connect()
    const hello = await client.db('admin').command({ hello: 1 })
    if (typeof hello.logicalSessionTimeoutMinutes !== 'number' || !hello.setName && hello.msg !== 'isdbgrid') {
      throw new Error(requiresTransactions)
    }
    const db = client.db(database)
    await records(db).createIndex({ namespace: 1, generation: 1, collection_key: 1, record_key: 1 }, { collation })
    await chunks(db).createIndex({ record: 1, number: 1 }, { unique: true, collation })
    return { client, db }
  } catch (error) {
    await client.close().catch(() => {})
    throw error
  }
}

async function transaction<T>(client: MongoClient, work: (session: ClientSession) => Promise<T>) {
  const session = client.startSession()
  try {
    session.startTransaction(transactionOptions)
    const result = await work(session)
    await session.commitTransaction()
    return result
  } catch (error) {
    if (session.inTransaction()) await session.abortTransaction().catch(() => {})
    throw error
  } finally {
    await session.endSession()
  }
}

async function verifyRollback(client: MongoClient, db: Db) {
  const data = chunks(db)
  const record = `probe:${randomUUID()}`
  const documents = [0, 1].map(number => ({ _id: `${record}:${number}`, record, number, payload: Buffer.from([number]) }))
  const filter = { _id: { $in: documents.map(document => document._id) } }
  const session = client.startSession()
  try {
    session.startTransaction(transactionOptions)
    await data.insertMany(documents, { session })
    if (await data.countDocuments(filter, { session }) !== documents.length || await data.findOne(filter)) {
      throw new Error(requiresTransactions)
    }
    await session.abortTransaction()
    if (await data.findOne(filter)) throw new Error(requiresTransactions)
  } catch {
    if (session.inTransaction()) await session.abortTransaction().catch(() => {})
    await data.deleteMany(filter).catch(() => {})
    throw new Error(requiresTransactions)
  } finally {
    await session.endSession()
  }
}

function session(db: Db, namespace: string, generation: string, mongo: ClientSession, lease?: Lease): DatabaseSession {
  const scope = { namespace, generation }
  const options = { session: mongo, collation }
  const heads = records(db)
  const data = chunks(db)
  const key = (collection: string, id: string) => digest(namespace, generation, collection, id)
  let writeGranted = false
  async function ensureOwnership() {
    if (!lease || writeGranted) return
    if (!lease.active) throw new Error('MongoDB 存储命名空间租约已失效')
    const result = await leases(db).updateOne({ _id: namespace, owner: lease.owner, ...live }, nextExpiration, options)
    if (!result.matchedCount) {
      lease.active = false
      throw new Error('MongoDB 存储命名空间租约已失效')
    }
    writeGranted = true
  }
  async function read(head: Head) {
    const buffers: Buffer[] = []
    for await (const entry of data.find({ record: head._id }, options).sort({ number: 1 })) {
      if (entry.number !== buffers.length) throw new Error('存储记录缺少数据分片')
      buffers.push(Buffer.isBuffer(entry.payload) ? entry.payload : Buffer.from(entry.payload.value()))
    }
    if (buffers.length !== head.chunk_count) throw new Error('存储记录缺少数据分片')
    return deserializeRow(buffers)
  }
  return {
    async get(collection, id) {
      const head = await heads.findOne({ _id: key(collection, id) }, options)
      return head ? read(head) : undefined
    },
    async list(collection) {
      const rows: Row[] = []
      for await (const head of heads.find({ ...scope, collection_key: collection }, options).sort({ record_key: 1 })) {
        rows.push(await read(head))
      }
      return rows
    },
    async put(collection, row) {
      await ensureOwnership()
      keyBytes(collection)
      keyBytes(row.id)
      const _id = key(collection, row.id)
      const payloads = serializedRow(row)
      await heads.updateOne({ _id }, { $set: { ...scope, collection_key: collection, record_key: row.id,
        chunk_count: payloads.length } }, { ...options, upsert: true })
      await data.deleteMany({ record: _id }, options)
      for (const [number, payload] of payloads.entries()) {
        await data.insertOne({ _id: `${_id}:${number}`, record: _id, number, payload }, { session: mongo })
      }
    },
    async remove(collection, id) {
      await ensureOwnership()
      const _id = key(collection, id)
      await heads.deleteOne({ _id }, options)
      await data.deleteMany({ record: _id }, options)
    },
    async scan(after, limit) {
      if (limit <= 0) return []
      const predicate = after ? { $or: [
        { collection_key: { $gt: after.collection } }, { collection_key: after.collection, record_key: { $gt: after.id } },
      ] } : {}
      const result = []
      for await (const head of heads.find({ ...scope, ...predicate }, options).sort({ collection_key: 1, record_key: 1 }).limit(limit)) {
        result.push({ collection: head.collection_key, row: await read(head) })
      }
      return result
    },
  }
}

const activeLeases = new Map<string, Lease>()
const leaseKey = (config: ReturnType<typeof settings>) => digest(config.uri, config.database, config.namespace)

export const mongodbDriver: StorageDriver = {
  backend: 'mongodb',
  async lease(options) {
    const config = settings(options)
    const location = leaseKey(config)
    const { namespace } = config
    if (activeLeases.has(location)) throw new Error('该 MongoDB 命名空间已被另一个存储连接占用')
    const { client, db } = await open(config)
    const lease: Lease = { owner: randomUUID(), active: true, operations: new SerialOperations() }
    const collection = leases(db)
    let acquired = false
    try {
      const expired = { $lte: [{ $ifNull: ['$expires', new Date(0)] }, '$$NOW'] }
      const current = await collection.findOneAndUpdate({ _id: namespace },
        [{ $set: { owner: { $cond: [expired, lease.owner, '$owner'] },
          expires: { $cond: [expired, { $add: ['$$NOW', leaseTime] }, '$expires'] } } }],
        { upsert: true, returnDocument: 'after' })
      if (current?.owner !== lease.owner) throw new Error('该 MongoDB 命名空间已被另一个 Cordis 实例占用')
      acquired = true
      await verifyRollback(client, db)
      const refreshed = await collection.updateOne({ _id: namespace, owner: lease.owner, ...live }, nextExpiration)
      if (!refreshed.matchedCount) throw new Error('该 MongoDB 命名空间已被另一个 Cordis 实例占用')
    } catch (error) {
      if (acquired) await collection.deleteOne({ _id: namespace, owner: lease.owner }).catch(() => {})
      await client.close().catch(() => {})
      if ((error as { code?: number })?.code === 11000) throw new Error('该 MongoDB 命名空间已被另一个 Cordis 实例占用')
      throw error
    }
    activeLeases.set(location, lease)
    let released = false
    let timer: ReturnType<typeof setTimeout>
    function renew() {
      timer = setTimeout(async () => {
        try {
          await lease.operations.run(async () => {
            if (released) return
            const result = await collection.updateOne({ _id: namespace, owner: lease.owner, ...live }, nextExpiration)
            if (!result.matchedCount) lease.active = false
          })
        } catch {
          // A later renewal or transaction checks whether the lease is still valid.
        }
        if (!released && lease.active) renew()
      }, leaseTime / 5)
      timer.unref()
    }
    renew()
    return async () => {
      if (released) return
      released = true
      activeLeases.delete(location)
      clearTimeout(timer)
      await lease.operations.run(async () => {
        lease.active = false
        try {
          await collection.deleteOne({ _id: namespace, owner: lease.owner })
        } finally {
          await client.close()
        }
      })
    }
  },
  async generations(options) {
    const config = settings(options)
    const { client, db } = await open(config)
    try {
      return await records(db).distinct('generation', { namespace: config.namespace }, { collation })
    } finally {
      await client.close()
    }
  },
  async connect(options, name) {
    const config = settings(options)
    const generation = identifier(name, 'generation')
    const { client, db } = await open(config)
    const lease = activeLeases.get(leaseKey(config))
    const operations = lease?.operations ?? new SerialOperations()
    let closed = false
    try {
      if (!lease) await verifyRollback(client, db)
    } catch (error) {
      await client.close().catch(() => {})
      throw error
    }
    const reads = new SerialOperations()
    async function read<T>(work: (tx: DatabaseSession) => Promise<T>) {
      if (closed) throw new Error('数据库连接已关闭')
      return reads.run(() => transaction(client, s => work(session(db, config.namespace, generation, s))))
    }
    const connection: DatabaseConnection = {
      async transaction<T>(work: (tx: DatabaseSession) => Promise<T>) {
        if (closed) throw new Error('数据库连接已关闭')
        return operations.run(() => transaction(client, s => runSession(session(db, config.namespace, generation, s, lease), work)))
      },
      get(collection, id) { return read(tx => tx.get(collection, id)) },
      list(collection) { return read(tx => tx.list(collection)) },
      put(collection, row) { return this.transaction(tx => tx.put(collection, row)) },
      remove(collection, id) { return this.transaction(tx => tx.remove(collection, id)) },
      scan(after, limit) { return read(tx => tx.scan(after, limit)) },
      async close() {
        if (closed) return
        closed = true
        await Promise.all([reads.run(async () => {}), operations.run(async () => {})])
        await client.close()
      },
    }
    return connection
  },
}
