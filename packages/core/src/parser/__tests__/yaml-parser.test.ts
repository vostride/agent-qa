import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import pc from 'picocolors'
import { afterEach, describe, it, expect, vi } from 'vitest'
import { parseAllTestBindings, parseAllTests, parseTestFile } from '../yaml-parser.js'
import { formatParseError } from '../errors.js'

const fixturesDir = resolve(__dirname, 'fixtures')

function readFixture(name: string): string {
  return readFileSync(resolve(fixturesDir, name), 'utf-8')
}

const temporaryRoots: string[] = []

function writeTemporaryTestFile(name: string, content: string): string {
  const root = mkdtempSync(join(tmpdir(), 'agent-qa-yaml-parser-'))
  temporaryRoots.push(root)
  const filePath = join(root, name)
  writeFileSync(filePath, content)
  return filePath
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

describe('parseTestFile', () => {
  describe('valid single test', () => {
    it('parses valid-test.yaml into 1 TestDefinition with correct structure', () => {
      const content = readFixture('valid-test.yaml')
      const result = parseTestFile(content, 'valid-test.yaml')

      expect(result.errors).toHaveLength(0)
      expect(result.tests).toHaveLength(1)

      const test = result.tests[0]
      expect(test.name).toBe('Login with valid credentials')
      expect(test.target).toBe('my-app')
      expect(test.use?.timeout?.test).toBe(60000) // '1m' -> 60000ms
      expect(test.steps).toHaveLength(5)
      expect(test.steps.every((s: unknown) => typeof s === 'string')).toBe(true)
    })
  })

  describe('multi-document', () => {
    it('parses multi-test.yaml into 2 TestDefinition objects', () => {
      const content = readFixture('multi-test.yaml')
      const result = parseTestFile(content, 'multi-test.yaml')

      expect(result.errors).toHaveLength(0)
      expect(result.tests).toHaveLength(2)
      expect(result.tests[0].name).toBe('Add item to cart')
      expect(result.tests[1].name).toBe('Remove item from cart')
    })
  })

  describe('hybrid steps', () => {
    it('parses structured-steps.yaml with both string and object steps', () => {
      const content = readFixture('structured-steps.yaml')
      const result = parseTestFile(content, 'structured-steps.yaml')

      expect(result.errors).toHaveLength(0)
      expect(result.tests).toHaveLength(1)

      const steps = result.tests[0].steps
      expect(steps).toHaveLength(8)

      // Plain string steps
      expect(steps[0]).toBe('Navigate to the products page')
      expect(steps[1]).toBe('Click "Add to Cart" on the first product')

      // Structured step with timeout ('15s' -> 15000ms via Zod transform)
      expect(steps[2]).toEqual({
        step: 'Wait for the cart to update',
        timeout: 15000,
      })

      // Structured step with a capture block
      expect(steps[6]).toEqual({
        step: 'Complete the checkout',
        capture: {
          variable: 'orderNumber',
          method: 'regex',
          pattern: 'Order #(\\d+)',
        },
      })
    })
  })

  describe('hook reference in step', () => {
    it('preserves ${hooks:...} syntax as-is', () => {
      const content = readFixture('structured-steps.yaml')
      const result = parseTestFile(content, 'structured-steps.yaml')

      expect(result.tests[0].steps[3]).toBe('${hooks:Prepare Payment}')
    })
  })

  describe('file reference in step', () => {
    it('preserves ${file:...} syntax as-is', () => {
      const content = readFixture('structured-steps.yaml')
      const result = parseTestFile(content, 'structured-steps.yaml')

      expect(result.tests[0].steps[4]).toBe(
        'Upload ${file:receipt.pdf} to the receipt field',
      )
    })
  })

  describe('variable reference in step', () => {
    it('preserves {{env:variable}} syntax as-is', () => {
      const content = readFixture('structured-steps.yaml')
      const result = parseTestFile(content, 'structured-steps.yaml')

      expect(result.tests[0].steps[5]).toBe(
        'Save the order number as {{env:orderNumber}}',
      )
      expect(result.tests[0].steps[7]).toBe(
        'Verify confirmation shows order {{env:orderNumber}}',
      )
    })
  })

  describe('YAML syntax error', () => {
    it('returns errors with line and column numbers for malformed YAML', () => {
      const content = readFixture('malformed-syntax.yaml')
      const result = parseTestFile(content, 'malformed-syntax.yaml')

      expect(result.errors.length).toBeGreaterThan(0)

      for (const error of result.errors) {
        expect(error.line).toBeGreaterThan(0)
        expect(error.column).toBeGreaterThan(0)
        expect(error.file).toBe('malformed-syntax.yaml')
        expect(error.severity).toBe('error')
      }
    })
  })

  describe('schema validation error', () => {
    it('returns errors for missing required fields and wrong types', () => {
      const content = readFixture('malformed-schema.yaml')
      const result = parseTestFile(content, 'malformed-schema.yaml')

      expect(result.tests).toHaveLength(0)
      expect(result.errors.length).toBeGreaterThan(0)

      // Should mention missing 'name' field
      const messages = result.errors.map((e) => e.message.toLowerCase())
      const mentionsRequired = messages.some(
        (m) => m.includes('required') || m.includes('name'),
      )
      expect(mentionsRequired).toBe(true)

      // Errors should have line/column positions
      for (const error of result.errors) {
        expect(error.line).toBeGreaterThan(0)
        expect(error.column).toBeGreaterThan(0)
        expect(error.file).toBe('malformed-schema.yaml')
      }
    })
  })

  describe('error format', () => {
    it('produces Rust-style formatted output with -->, |, and ^', () => {
      const content = readFixture('malformed-schema.yaml')
      const result = parseTestFile(content, 'malformed-schema.yaml')

      expect(result.errors.length).toBeGreaterThan(0)

      const formatted = formatParseError(result.errors[0], { noColor: true })
      expect(formatted).toContain('-->')
      expect(formatted).toContain('|')
      expect(formatted).toContain('^')
    })

    // picocolors decides at its own load, and this package's tests load it with NO_COLOR=1, so the
    // formatter is loaded fresh over a colour-enabled picocolors to see what NO_COLOR alone does.
    async function formatWithNoColor(
      value: string | undefined,
      opts?: Parameters<typeof formatParseError>[1],
    ): Promise<string> {
      const error = parseTestFile(readFixture('malformed-schema.yaml'), 'malformed-schema.yaml')
        .errors[0]
      vi.doMock('picocolors', async () => {
        const actual = await vi.importActual<{
          default: { createColors: (enabled: boolean) => unknown }
        }>('picocolors')
        return { default: actual.default.createColors(true) }
      })
      vi.resetModules()
      vi.stubEnv('NO_COLOR', value)
      try {
        const { formatParseError: format } = await import('../errors.js')
        return format(error, opts)
      } finally {
        vi.unstubAllEnvs()
        vi.doUnmock('picocolors')
        vi.resetModules()
      }
    }

    it('formats a parse error with an empty NO_COLOR as it does with NO_COLOR unset', async () => {
      const unset = await formatWithNoColor(undefined)
      expect(unset).toContain('\u001b[')
      expect(await formatWithNoColor('')).toBe(unset)
    })

    it('formats a parse error with NO_COLOR=1 with no escape code', async () => {
      expect(await formatWithNoColor('1')).not.toContain('\u001b[')
    })

    function malformedSchemaError() {
      return parseTestFile(readFixture('malformed-schema.yaml'), 'malformed-schema.yaml').errors[0]
    }

    it('colours a parse error with the colours it is handed, whatever the process colours', () => {
      const error = malformedSchemaError()
      const formatted = formatParseError(error, { colors: pc.createColors(true) })
      expect(formatted).toContain('\u001b[1m\u001b[31merror\u001b[39m\u001b[22m: ')
      expect(formatted).toContain('\u001b[1m\u001b[34m-->\u001b[39m\u001b[22m ')
      expect(formatted.replace(/\u001b\[[0-9;]*m/g, '')).toBe(
        formatParseError(error, { noColor: true }),
      )
    })

    it('prints a parse error plain when the colours it is handed are off', async () => {
      const formatted = await formatWithNoColor(undefined, { colors: pc.createColors(false) })
      expect(formatted).not.toContain('\u001b[')
      expect(formatted).toBe(formatParseError(malformedSchemaError(), { noColor: true }))
    })

    it('formats a parse error handed no colours with the process colours', async () => {
      expect(await formatWithNoColor(undefined)).toBe(
        formatParseError(malformedSchemaError(), { colors: pc.createColors(true) }),
      )
    })

    it('keeps a parse error plain when it is told no colour and handed colours', () => {
      const error = malformedSchemaError()
      expect(formatParseError(error, { noColor: true, colors: pc.createColors(true) })).toBe(
        formatParseError(error, { noColor: true }),
      )
    })
  })

  describe('empty steps array', () => {
    it('rejects a test with steps: []', () => {
      const content = `name: Empty test\ntarget: test-app\nsteps: []\n`
      const result = parseTestFile(content, 'empty-steps.yaml')

      expect(result.tests).toHaveLength(0)
      expect(result.errors.length).toBeGreaterThan(0)
    })
  })

  describe('use retries config', () => {
    it('parses retries from use', () => {
      const content = readFixture('structured-steps.yaml')
      const result = parseTestFile(content, 'structured-steps.yaml')

      expect(result.tests).toHaveLength(1)
      expect(result.tests[0].use?.retries).toBe(5)
    })
  })

  describe('use video config', () => {
    it('reports a value that is not one of the three with the values to write and no help line', () => {
      const content = 'test-id: t_brick-cinder-dawn-echo-forest-grove-harvest-isle-jade-kite\nname: checkout\ntarget: shop-app\nuse:\n  video: on\nsteps:\n  - Open the cart\n'
      const result = parseTestFile(content, 'video-on.yaml')

      expect(result.tests).toHaveLength(0)
      const text = result.errors.map((error) => formatParseError(error, { noColor: true })).join('\n')
      expect(text).toContain('use.video: Invalid option: expected one of "always"|"on-failure"|"never"')
      expect(text).not.toContain('help:')
    })
  })

  describe('removed step fields', () => {
    it("reports a step's retries with its path and the removal message", () => {
      const content = 'test-id: t_brick-cinder-dawn-echo-forest-grove-harvest-isle-jade-kite\nname: checkout\ntarget: shop-app\nsteps:\n  - Open the cart\n  - step: Pay\n    retries: 2\n'
      const result = parseTestFile(content, 'step-retries.yaml')

      expect(result.tests).toHaveLength(0)
      const text = result.errors.map((error) => formatParseError(error, { noColor: true })).join('\n')
      expect(text).toContain('steps.1.retries')
      expect(text).toContain(
        'steps[].retries was removed: a test retries as a whole; set use.retries. Delete this line.',
      )
      expect(text).toContain('7 |     retries: 2')
      expect(text).not.toContain('help:')
    })

    it('keeps the suggestion under an ordinary mistake such as a missing name', () => {
      const content = 'test-id: t_brick-cinder-dawn-echo-forest-grove-harvest-isle-jade-kite\ntarget: shop-app\nsteps:\n  - Open the cart\n'
      const result = parseTestFile(content, 'no-name.yaml')

      expect(result.tests).toHaveLength(0)
      const text = result.errors.map((error) => formatParseError(error, { noColor: true })).join('\n')
      expect(text).toContain('name:')
      expect(text).toContain("= help: check that 'name' has the correct type")
    })
  })

  describe('removed meta block', () => {
    it("reports a meta block's retries with its path, the line to write and the key's line", () => {
      const content = 'test-id: t_brick-cinder-dawn-echo-forest-grove-harvest-isle-jade-kite\nname: checkout\ntarget: shop-app\nmeta:\n  retries: 2\nsteps:\n  - Open the cart\n'
      const result = parseTestFile(content, 'meta-retries.yaml')

      expect(result.tests).toHaveLength(0)
      const text = result.errors.map((error) => formatParseError(error, { noColor: true })).join('\n')
      expect(text).toContain(
        'meta.retries: meta.retries was removed: write use.retries: 2. Delete this line.',
      )
      expect(text).toContain('--> meta-retries.yaml:5:')
      expect(text).toContain('5 |   retries: 2')
      expect(text).not.toContain('help:')
    })
  })
})

describe('parseAllTestBindings', () => {
  it('preserves source path and exact file bytes for equal-named tests', async () => {
    const firstContent = 'test-id: t_amber-birch-coral-delta-ember-falcon-garden-harbor-island-jungle\nname: checkout succeeds\ntarget: storefront\nsteps:\n  - Open checkout\n'
    const secondContent = 'test-id: t_amber-birch-coral-delta-ember-falcon-garden-harbor-island-jungle\nname: checkout succeeds\ntarget: storefront\nsteps:\n  - Confirm checkout\n'
    const firstPath = writeTemporaryTestFile('first.yaml', firstContent)
    const secondPath = writeTemporaryTestFile('second.yaml', secondContent)

    const result = await parseAllTestBindings([firstPath, secondPath])

    expect(result.errors).toEqual([])
    expect(result.bindings.map(({ filePath }) => filePath)).toEqual([firstPath, secondPath])
    expect(result.bindings.map(({ test }) => test.name)).toEqual([
      'checkout succeeds',
      'checkout succeeds',
    ])
    expect(result.bindings.map(({ fileContent }) => fileContent)).toEqual([
      firstContent,
      secondContent,
    ])
  })

  it('keeps valid bindings when a later file has parse errors', async () => {
    const validContent = 'test-id: t_brick-cinder-dawn-echo-forest-grove-harvest-isle-jade-kite\nname: login works\ntarget: storefront\nsteps:\n  - Log in\n'
    const validPath = writeTemporaryTestFile('valid.yaml', validContent)
    const invalidPath = writeTemporaryTestFile(
      'invalid.yaml',
      'name: malformed\ntarget: storefront\nsteps: [unterminated\n',
    )

    const result = await parseAllTestBindings([validPath, invalidPath])

    expect(result.bindings).toHaveLength(1)
    expect(result.bindings[0]).toMatchObject({ filePath: validPath, fileContent: validContent })
    expect(result.errors.length).toBeGreaterThan(0)
    expect(result.errors.every(({ file }) => file === invalidPath)).toBe(true)
  })

  it('keeps parseAllTests byte-compatible with the flattened binding result', async () => {
    const firstPath = writeTemporaryTestFile(
      'first.yaml',
      'test-id: t_amber-birch-coral-delta-ember-falcon-garden-harbor-island-jungle\nname: first test\ntarget: storefront\nsteps:\n  - First step\n',
    )
    const secondPath = writeTemporaryTestFile(
      'second.yaml',
      'test-id: t_brick-cinder-dawn-echo-forest-grove-harvest-isle-jade-kite\nname: second test\ntarget: storefront\nsteps:\n  - Second step\n',
    )

    const bindingsResult = await parseAllTestBindings([firstPath, secondPath])
    const flattenedResult = await parseAllTests([firstPath, secondPath])

    expect(flattenedResult).toEqual({
      tests: bindingsResult.bindings.map(({ test }) => test),
      errors: bindingsResult.errors,
    })
  })
})
