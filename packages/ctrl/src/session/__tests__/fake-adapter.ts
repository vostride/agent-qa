import type { Action, ScreenState } from '@vostride/agent-qa-schema'

import type { ActionResult } from '../../action-result.js'
import type { ExecuteOptions, PlatformAdapter } from '../../adapter/platform.js'
import { makeScreenState } from '../../testing/screen-fixtures.js'

export interface FakeAdapterOptions {
  observeResults?: ScreenState[]
  executeResult?: ActionResult
  executeResults?: ActionResult[]
  screenshot?: () => Promise<Buffer | undefined>
}

export interface ExecutedCall {
  action: Action
  options: ExecuteOptions | undefined
}

export interface FakeAdapter {
  adapter: PlatformAdapter
  executed: ExecutedCall[]
}

// Methods are plain properties, so a test can replace one after a session wraps the adapter.
export function makeFakeAdapter(options?: FakeAdapterOptions): FakeAdapter {
  let observeCall = 0
  let executeCall = 0
  const observeResults = options?.observeResults ?? [makeScreenState()]
  const executeResults = options?.executeResults
  const singleExecute = options?.executeResult ?? { success: true }
  const executed: ExecutedCall[] = []

  const adapter: PlatformAdapter = {
    platform: 'web',
    async setup() {},
    async cleanup() {},
    async observe() {
      const idx = Math.min(observeCall, observeResults.length - 1)
      observeCall++
      return observeResults[idx]
    },
    async execute(action: Action, executeOptions?: ExecuteOptions) {
      executed.push({ action, options: executeOptions })
      if (executeResults) {
        const idx = Math.min(executeCall, executeResults.length - 1)
        executeCall++
        return executeResults[idx]
      }
      executeCall++
      return singleExecute
    },
  }
  if (options?.screenshot) adapter.screenshot = options.screenshot
  return { adapter, executed }
}
