// plugins add uses host.run. On Windows that is createSpawnRunner's shell line.
import type { spawn as NodeSpawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { getAgentQaVersion } from '@vostride/agent-qa-core'
import { Command } from 'commander'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'

import { createPluginsCommand } from '../commands/plugins.js'
import { createSpawnRunner } from '../commands/project-host.js'
import {
  cleanupTempProjects,
  tempProject,
  writeInstalledPackage,
} from './project-fixtures.js'

const VERSION = getAgentQaVersion().trim()
const KERNEL = '@vostride/agent-qa-plugin-kernel'
const WORKSPACE = [
  'workspace:',
  '  testMatch:',
  '    - tests/**/*.yaml',
  '  suiteMatch:',
  '    - suites/**/*.suite.yaml',
  '  hooksFile: hooks.yaml',
  '  envFile: .env',
  '  secretsFile: .env.secrets.local',
]

const spawn = vi.fn()
let log: MockInstance<typeof console.log>

beforeEach(() => {
  log = vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  spawn.mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
  cleanupTempProjects()
})

function closingChild(output = ''): EventEmitter {
  const stdout = new EventEmitter()
  const stderr = new EventEmitter()
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter
    stderr: EventEmitter
  }
  child.stdout = stdout
  child.stderr = stderr
  queueMicrotask(() => {
    if (output !== '') stdout.emit('data', Buffer.from(output))
    child.emit('close', 0, null)
  })
  return child
}

describe('plugins add on Windows', () => {
  it('hands npm to cmd.exe unquoted, the same line builder init uses', async () => {
    const { root, home } = tempProject('plugins-add-windows-shell')
    writeFileSync(
      join(root, 'agent-qa.config.yaml'),
      ['# the project settings agent-qa reads', ...WORKSPACE, 'plugins: []', ''].join('\n'),
    )

    spawn.mockImplementation((line: unknown, options?: { cwd?: string }) => {
      const text = String(line)
      if (typeof options?.cwd === 'string' && text.includes('"install"')) {
        writeInstalledPackage(options.cwd, KERNEL, VERSION)
      }
      return closingChild(text.includes('--version') ? '11.16.0\n' : '')
    })

    const run = createSpawnRunner({
      platform: 'win32',
      spawn: spawn as unknown as typeof NodeSpawn,
    })
    const argv = [
      '--config',
      join(root, 'agent-qa.config.yaml'),
      'plugins',
      'add',
      KERNEL,
      '--pm',
      'npm',
    ]
    const program = new Command()
    program.exitOverride()
    program.option('--config <path>', 'config file path', 'agent-qa.config.yaml')
    program.addCommand(
      createPluginsCommand({ host: { cwd: root, homedir: home, env: {}, run, argv } }),
    )
    await program.parseAsync(['node', 'agent-qa', ...argv])

    const lines = spawn.mock.calls.map((call) => call[0] as string)
    expect(lines.length).toBeGreaterThan(0)
    expect(lines.every((line) => line.startsWith('npm '))).toBe(true)
    expect(lines).toContain('npm "--version"')
    expect(lines).toContain('npm "install"')
    expect(log.mock.calls.join(' ')).toContain('kernel')
  })
})
