import type { Action, ScreenState } from '@vostride/agent-qa-schema'

import type { ActionResult } from '../../action-result.js'
import type { ExecuteOptions, PlatformAdapter } from '../../adapter/platform.js'
import { makeScreenState } from '../../testing/screen-fixtures.js'

export interface FakeAdapterOptions {
  observeResults?: ScreenState[]
  executeResult?: ActionResult
  executeResults?: ActionResult[]
  screenshot?: () => Promise<Buffer | undefined>
  captureShot?: PlatformAdapter['captureShot']
}

interface ExecutedCall {
  action: Action
  options: ExecuteOptions | undefined
}

// The port's capabilities are readonly; the fake drops that so a test can add one later.
type FakePlatformAdapter = { -readonly [K in keyof PlatformAdapter]: PlatformAdapter[K] }

export interface FakeAdapter {
  adapter: FakePlatformAdapter
  executed: ExecutedCall[]
  calls: Array<'observe' | 'execute' | 'screenshot' | 'captureShot'>
}

// Members are plain properties, so a test can replace or add one after a session wraps the adapter.
export function makeFakeAdapter(options?: FakeAdapterOptions): FakeAdapter {
  let observeCall = 0
  let executeCall = 0
  const observeResults = options?.observeResults ?? [makeScreenState()]
  const executeResults = options?.executeResults
  const singleExecute = options?.executeResult ?? { success: true }
  const executed: ExecutedCall[] = []
  const calls: FakeAdapter['calls'] = []

  const adapter: FakePlatformAdapter = {
    platform: 'web',
    async setup() {},
    async cleanup() {},
    async observe() {
      calls.push('observe')
      const idx = Math.min(observeCall, observeResults.length - 1)
      observeCall++
      return observeResults[idx]
    },
    async execute(action: Action, executeOptions?: ExecuteOptions) {
      calls.push('execute')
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
  const screenshot = options?.screenshot
  if (screenshot) {
    adapter.screenshot = async () => {
      calls.push('screenshot')
      return await screenshot()
    }
  }
  const captureShot = options?.captureShot
  if (captureShot) {
    adapter.captureShot = async (request) => {
      calls.push('captureShot')
      return await captureShot(request)
    }
  }
  return { adapter, executed, calls }
}
