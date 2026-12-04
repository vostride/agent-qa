import { basename, join } from 'node:path'
import { expect, it } from 'vitest'
import { RECORDING_STAGING_DIRNAME, resolveRecordingStagingDir } from '../commands/recording-setting.js'

it('stages recordings under .agent-qa/recording-staging in the project folder, whatever its name', () => {
  expect(RECORDING_STAGING_DIRNAME).toBe('recording-staging')
  for (const configDir of ['/tmp/project', '/tmp/videos', '/tmp/project with spaces']) {
    const staging = resolveRecordingStagingDir(configDir)
    expect(staging).toBe(join(configDir, '.agent-qa', 'recording-staging'))
    expect(basename(staging)).not.toBe('videos')
  }
})
