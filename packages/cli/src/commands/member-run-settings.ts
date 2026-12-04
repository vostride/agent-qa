// A member's run settings from one merge of the project's, the suite's and the test's `use`, flags last.
import { DEFAULT_VIDEO_MODE, VIDEO_MODES } from '@vostride/agent-qa-schema'
import type { VideoMode } from '@vostride/agent-qa-schema'
import { mergeUseBlocks } from '../config.js'

export interface MemberUseBlocks {
  readonly project?: unknown
  readonly suite?: unknown
  readonly test?: unknown
}

export interface MemberRunSettings {
  retries: number
  video: VideoMode
  testTimeout?: number
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

export function resolveMemberRunSettings(
  blocks: MemberUseBlocks,
  flags: Record<string, unknown>,
): MemberRunSettings {
  const merged = mergeUseBlocks(
    asRecord(blocks.project),
    asRecord(blocks.suite),
    asRecord(blocks.test),
    flags,
  )
  const retries = merged['retries']
  const video = merged['video']
  const testTimeout = asRecord(merged['timeout'])?.['test']
  return {
    retries: typeof retries === 'number' && Number.isInteger(retries) && retries >= 0 ? retries : 0,
    video: (VIDEO_MODES as readonly unknown[]).includes(video)
      ? (video as VideoMode)
      : DEFAULT_VIDEO_MODE,
    ...(typeof testTimeout === 'number' && Number.isFinite(testTimeout) && testTimeout > 0
      ? { testTimeout }
      : {}),
  }
}
