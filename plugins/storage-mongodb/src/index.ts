import type { FeatureRuntime } from '@auto-mas/plugin-sdk/server/features'
import { mongodbDriver } from './lib/storage-remote/mongodb.ts'
import { driverFeature } from '../../../shared/storage-remote/shared.ts'

export const driver = mongodbDriver

export default function createFeature(runtime: FeatureRuntime) {
  return driverFeature('storage-mongodb', 'MongoDB', driver, runtime)
}
