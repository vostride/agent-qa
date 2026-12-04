import { resolve } from 'node:path'

export const RECORDING_STAGING_DIRNAME = 'recording-staging'

export function resolveRecordingStagingDir(configDir: string): string {
  return resolve(configDir, '.agent-qa', RECORDING_STAGING_DIRNAME)
}
