import type { FeatureRuntime } from '@auto-mas/plugin-sdk/server/features'
import { mysqlDriver } from './lib/storage-remote/mysql.ts'
import { driverFeature } from '../../../shared/storage-remote/shared.ts'

export const driver = mysqlDriver

export default function createFeature(runtime: FeatureRuntime) {
  return driverFeature('storage-mysql', 'MySQL', driver, runtime)
}
