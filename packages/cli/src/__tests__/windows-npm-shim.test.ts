import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { spawnRunner } from '../commands/project-host.js'

const onWindows = process.platform === 'win32'
const folders: string[] = []

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

function envWithoutProxy(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'NODE_USE_ENV_PROXY']) {
    delete env[name]
  }
  return env
}

function scratch(label: string): string {
  const folder = mkdtempSync(join(tmpdir(), `agent-qa-${label}-`))
  folders.push(folder)
  return folder
}

describe('spawnRunner and npm.cmd', () => {
  it.skipIf(!onWindows)(
    'npm --version does not resolve %~dp0 to the project folder',
    async () => {
      const result = await spawnRunner('npm', ['--version'], {
        cwd: scratch('npm-version'),
        env: envWithoutProxy(),
        stdio: 'capture',
      })
      expect(result.missing).not.toBe(true)
      expect(result.code).toBe(0)
      expect(result.output).not.toMatch(/MODULE_NOT_FOUND/)
      expect(result.output).not.toMatch(/node_modules\\npm\\bin/u)
      expect(result.output).toMatch(/\d+\.\d+/u)
    },
  )

  it.skipIf(!onWindows)(
    'npm install in an empty folder does not look for npx-cli.js under cwd',
    async () => {
      const cwd = scratch('npm-install')
      writeFileSync(join(cwd, 'package.json'), '{"name":"agent-qa-npm-shim","private":true}\n')
      const result = await spawnRunner('npm', ['install'], {
        cwd,
        env: envWithoutProxy(),
        stdio: 'capture',
      })
      expect(result.missing).not.toBe(true)
      expect(result.code).toBe(0)
      expect(result.output).not.toMatch(/MODULE_NOT_FOUND/)
      expect(result.output).not.toMatch(/npx-cli\.js/u)
    },
  )
})
