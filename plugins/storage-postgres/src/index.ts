import type { FeatureRuntime } from '@auto-mas/plugin-sdk/server/features'
import { postgresDriver } from './lib/storage-remote/postgres.ts'
import { driverFeature } from '../../../shared/storage-remote/shared.ts'

export const driver = postgresDriver

export default function createFeature(runtime: FeatureRuntime) {
  return driverFeature('storage-postgres', 'PostgreSQL', driver, runtime)
}
