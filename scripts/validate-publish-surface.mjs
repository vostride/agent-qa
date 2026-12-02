import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { workspacePackageDirs } from './release/packages.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const entryPackageName = 'agent-qa'
const scopedPrefix = '@vostride/agent-qa'
const repositoryHostPath = 'github.com/vostride/agent-qa'
const requiredLicense = 'FSL-1.1-ALv2'
const requiredCopyright = 'Copyright 2026 Pranshu Chittora'
const requiredNoticeSnippets = [
  'Pranshu Chittora',
  'Functional Source License, Version 1.1, ALv2 Future License',
  'FSL-1.1-ALv2',
  'Apache License, Version 2.0',
  'Third-party dependencies are distributed under their own license terms',
]
const sourceSkillsRoot = join(root, 'skills')
const packagedSkillsRoot = join(root, 'packages/cli/skills')
const ownershipContractMarker = '_OWNERSHIP_CONTRACT'
const pluginKitPackageName = '@vostride/agent-qa-plugin-kit'
const pluginKitSubpaths = ['protocol', 'testing']
const pluginKitPackFiles = ['dist/protocol.js', 'dist/testing.js', 'dist/scripted-plugin.js']
const ctrlPackageName = '@vostride/agent-qa-ctrl'
const ctrlSubpaths = ['adapter', 'testing']
const ctrlPackFiles = ['dist/adapter.js', 'dist/testing.js']
const ctrlEntryFiles = ['dist/index.js', 'dist/adapter.js', 'dist/testing.js']
const pluginKeyword = 'agent-qa-plugin'
const pluginInstallScripts = ['preinstall', 'install', 'postinstall']
const forbiddenPackPatterns = [
  /^\.env($|\.)/,
  /^\.npmrc$/,
  /^\.git($|\/)/,
  /^\.turbo($|\/)/,
  /^\.planning($|\/)/,
  /^node_modules($|\/)/,
  /(^|\/)agent-qa\.local\.yaml$/,
  /(^|\/)\.env($|\.|\/)/,
  /(^|\/)\.env\.secrets\.local$/,
]

const args = new Set(process.argv.slice(2))
const quick = args.has('--quick')
const fixtures = args.has('--fixtures')

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf-8'))
}

function packageRecords() {
  return workspacePackageDirs(root).map(packageDir => {
    const dir = join(root, packageDir)
    return { dir, pkg: readJson(join(dir, 'package.json')) }
  })
}

function isPluginRecord(record) {
  return relative(root, record.dir).split(/[\\/]/)[0] === 'plugins'
}

function publicPackageRecords() {
  return packageRecords().filter(record => record.pkg.private !== true)
}

function label(record) {
  return record.pkg.name ?? relative(root, record.dir)
}

function assert(condition, message, errors) {
  if (!condition) errors.push(message)
}

function validateRootPackage(errors, options = { checkFiles: true }) {
  const pkg = readJson(join(root, 'package.json'))
  assert(pkg.name === 'agent-qa-monorepo', 'root package must remain named agent-qa-monorepo', errors)
  assert(pkg.private === true, 'root package must remain private', errors)
  assert(pkg.name !== entryPackageName, 'root package must not claim the public agent-qa package name', errors)
  assert(!Object.hasOwn(pkg, 'author'), 'root package must not declare author metadata', errors)
  assert(pkg.license === requiredLicense, `root package license must be ${requiredLicense}`, errors)
  if (options.checkFiles) {
    validateLicenseFile(join(root, 'LICENSE.md'), 'root', errors)
    validateNoticeFile(join(root, 'NOTICE.md'), 'root', errors)
  }
}

function validateLicenseFile(path, name, errors) {
  assert(existsSync(path), `${name} LICENSE.md is missing`, errors)
  if (!existsSync(path)) return
  const body = readFileSync(path, 'utf-8')
  assert(body.includes(requiredCopyright), `${name} LICENSE.md must identify ${requiredCopyright}`, errors)
  assert(!body.includes('Copyright 2026 Vostride'), `${name} LICENSE.md must not retain Vostride copyright`, errors)
  assert(body.includes('FSL-1.1-ALv2'), `${name} LICENSE.md must identify FSL-1.1-ALv2`, errors)
}

function validateNoticeFile(path, name, errors) {
  assert(existsSync(path), `${name} NOTICE.md is missing`, errors)
  if (!existsSync(path)) return
  const body = readFileSync(path, 'utf-8')
  for (const snippet of requiredNoticeSnippets) {
    assert(body.includes(snippet), `${name} NOTICE.md must mention ${snippet}`, errors)
  }
  assert(!body.includes('Vostride'), `${name} NOTICE.md must not claim Vostride ownership`, errors)
}

function validateWorkspaceRanges(record, errors) {
  const dependencyBlocks = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']
  for (const blockName of dependencyBlocks) {
    const block = record.pkg[blockName]
    if (!block || typeof block !== 'object') continue
    for (const [name, version] of Object.entries(block)) {
      if (name.startsWith(scopedPrefix)) {
        assert(version === 'workspace:*', `${label(record)} ${blockName}.${name} must remain workspace:*`, errors)
      }
    }
  }
}

function hasPublicRepositoryMetadata(pkg) {
  return pkg.repository?.type === 'git'
    && typeof pkg.repository?.url === 'string'
    && pkg.repository.url.includes(repositoryHostPath)
    && typeof pkg.repository?.directory === 'string'
    && typeof pkg.homepage === 'string'
    && pkg.homepage.includes(repositoryHostPath)
    && typeof pkg.bugs?.url === 'string'
    && pkg.bugs.url.includes(`${repositoryHostPath}/issues`)
}

function validateFilesAllowlist(record, errors) {
  const files = record.pkg.files
  assert(Array.isArray(files) && files.length > 0, `${label(record)} must declare a non-empty files allowlist`, errors)
  if (!Array.isArray(files)) return

  assert(files.includes('LICENSE.md'), `${label(record)} files must include LICENSE.md`, errors)
  assert(files.includes('NOTICE.md'), `${label(record)} files must include NOTICE.md`, errors)
  assert(!files.includes('.') && !files.includes('*'), `${label(record)} files must not publish the package root broadly`, errors)
  for (const file of files) {
    assert(!String(file).startsWith('src'), `${label(record)} files must not include source directories`, errors)
    assert(!String(file).includes('node_modules'), `${label(record)} files must not include node_modules`, errors)
    assert(!String(file).includes('.turbo'), `${label(record)} files must not include .turbo`, errors)
  }
}

// A plugin is spawned by path, never imported: it exports only its manifest, runs no install
// scripts and reaches agent-qa only through the kit.
export function pluginPackageErrors(record) {
  const errors = []
  const pkg = record.pkg
  const name = label(record)
  const files = Array.isArray(pkg.files) ? pkg.files : []
  const exportKeys = pkg.exports && typeof pkg.exports === 'object' ? Object.keys(pkg.exports) : []
  const manifest = pkg['agent-qa']?.plugin

  assert(pkg.private === false, `${name} must be public with private: false`, errors)
  assert(pkg.license === requiredLicense, `${name} license must be ${requiredLicense}`, errors)
  assert(!Object.hasOwn(pkg, 'main'), `${name} must not declare main`, errors)
  assert(
    exportKeys.length === 1 && pkg.exports['./package.json'] === './package.json',
    `${name} must export only ./package.json`,
    errors,
  )
  for (const file of ['dist', 'skill', 'LICENSE.md', 'NOTICE.md']) {
    assert(files.includes(file), `${name} files must include ${file}`, errors)
  }
  assert(pkg.keywords?.includes(pluginKeyword), `${name} keywords must include ${pluginKeyword}`, errors)
  for (const script of pluginInstallScripts) {
    assert(!Object.hasOwn(pkg.scripts ?? {}, script), `${name} must not declare a ${script} script`, errors)
  }
  assert(!Object.hasOwn(pkg, 'peerDependencies'), `${name} must not declare peerDependencies`, errors)
  if (manifest?.kind === 'remote') {
    assert(
      typeof manifest.entry === 'string' && manifest.entry.startsWith('./dist/'),
      `${name} agent-qa.plugin entry must sit under ./dist/`,
      errors,
    )
  } else {
    errors.push(`${name} agent-qa.plugin must be a remote plugin manifest`)
  }
  for (const blockName of ['dependencies', 'optionalDependencies']) {
    for (const [dependency, range] of Object.entries(pkg[blockName] ?? {})) {
      if (!dependency.startsWith(scopedPrefix)) continue
      if (dependency !== pluginKitPackageName) {
        errors.push(`${name} ${blockName}.${dependency} is an agent-qa package other than the plugin kit`)
      } else {
        assert(range === 'workspace:*', `${name} ${blockName}.${dependency} must remain workspace:*`, errors)
      }
    }
  }
  const directory = `plugins/${basename(record.dir)}`
  assert(pkg.repository?.directory === directory, `${name} repository.directory must be ${directory}`, errors)
  return errors
}

// The control core publishes the adapter port and the conformance helpers as subpaths.
export function ctrlPackageErrors(record) {
  const errors = []
  const name = label(record)
  for (const subpath of ctrlSubpaths) {
    const entry = record.pkg.exports?.[`./${subpath}`]
    assert(entry?.import?.types === `./dist/${subpath}.d.ts`, `${name} ${subpath} must export dist ESM types`, errors)
    assert(entry?.import?.default === `./dist/${subpath}.js`, `${name} ${subpath} must export dist ESM`, errors)
    assert(entry?.require?.types === `./dist/${subpath}.d.cts`, `${name} ${subpath} must export dist CJS types`, errors)
    assert(entry?.require?.default === `./dist/${subpath}.cjs`, `${name} ${subpath} must export dist CJS`, errors)
  }
  assert(record.pkg.exports?.['./package.json'] === './package.json', `${name} must export ./package.json`, errors)
  return errors
}

// The bundler writes a class as `var Name = class …`; a hand-written one reads `class Name`.
const definedClassPattern =
  /\b(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=\s*class\b|\bclass\s+(?!extends\b)([A-Za-z_$][\w$]*)/g

function ctrlRecord() {
  return publicPackageRecords().find(record => record.pkg.name === ctrlPackageName)
}

// Each entry is bundled alone, so a class reached from two entries would be two classes and
// `instanceof` would fail across them.
export function ctrlSharedClassErrors(record = ctrlRecord()) {
  if (!record) return [`${ctrlPackageName} is not among the public packages`]

  const errors = []
  const name = label(record)
  const definedIn = new Map()
  for (const file of ctrlEntryFiles) {
    const path = join(record.dir, file)
    if (!existsSync(path)) {
      errors.push(`${name} has no ${file} to check for shared classes; run \`pnpm build\` first`)
      continue
    }
    const classes = new Set(
      [...readFileSync(path, 'utf-8').matchAll(definedClassPattern)].map(match => match[1] ?? match[2]),
    )
    for (const className of classes) {
      definedIn.set(className, [...(definedIn.get(className) ?? []), file])
    }
  }
  for (const [className, files] of definedIn) {
    if (files.length > 1) {
      errors.push(`${name} defines class ${className} in ${files.join(' and ')}; one entry must own it`)
    }
  }
  return errors
}

function validatePublicPackage(record, allVersions, errors, options = { checkFiles: true }) {
  const name = label(record)
  assert(record.pkg.private === false, `${name} must be public with private: false`, errors)
  assert(typeof record.pkg.version === 'string' && /^0\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(record.pkg.version), `${name} version must be valid v0 semver`, errors)
  allVersions.add(record.pkg.version)

  if (record.pkg.name === entryPackageName) {
    assert(record.pkg.bin?.['agent-qa'] === './dist/cli.js', 'agent-qa must keep bin.agent-qa pointing at ./dist/cli.js', errors)
    assert(record.pkg.files?.includes('skills'), 'agent-qa files must include skills', errors)
    assert(record.pkg.keywords?.includes('pi-package'), 'agent-qa keywords must include pi-package for the Pi package gallery', errors)
    assert(record.pkg.keywords?.includes('pi-skill'), 'agent-qa keywords must include pi-skill for the Pi gallery skill badge', errors)
    assert(Array.isArray(record.pkg.pi?.skills) && record.pkg.pi.skills.includes('./skills'), 'agent-qa pi.skills must include ./skills', errors)
  } else {
    assert(typeof record.pkg.name === 'string' && record.pkg.name.startsWith(`${scopedPrefix}-`), `${name} must be scoped under @vostride/*`, errors)
  }

  assert(typeof record.pkg.description === 'string' && record.pkg.description.length > 0, `${name} must have a description`, errors)
  assert(Array.isArray(record.pkg.keywords) && record.pkg.keywords.length > 0, `${name} must have keywords`, errors)
  assert(!Object.hasOwn(record.pkg, 'author'), `${name} must not declare author metadata`, errors)
  assert(record.pkg.license === requiredLicense, `${name} license must be ${requiredLicense}`, errors)
  assert(record.pkg.engines?.node === '>=24', `${name} must require Node >=24`, errors)
  assert(record.pkg.publishConfig?.access === 'public', `${name} publishConfig.access must be public`, errors)
  assert(record.pkg.publishConfig?.registry === 'https://registry.npmjs.org/', `${name} publishConfig.registry must be npm`, errors)
  assert(hasPublicRepositoryMetadata(record.pkg), `${name} must have repository, homepage, and bugs metadata`, errors)
  validateFilesAllowlist(record, errors)
  validateWorkspaceRanges(record, errors)

  if (
    record.pkg.name !== entryPackageName &&
    record.pkg.name !== '@vostride/agent-qa-dashboard-ui' &&
    !isPluginRecord(record)
  ) {
    assert(record.pkg.exports?.['.']?.import?.types === './dist/index.d.ts', `${name} must export dist ESM types`, errors)
    assert(record.pkg.exports?.['.']?.import?.default === './dist/index.js', `${name} must export dist ESM`, errors)
    assert(record.pkg.exports?.['.']?.require?.types === './dist/index.d.cts', `${name} must export dist CJS types`, errors)
    assert(record.pkg.exports?.['.']?.require?.default === './dist/index.cjs', `${name} must export dist CJS`, errors)
  }

  // The packages that publish a `./reader` subpath beside their main entry.
  const READER_SUBPATH_PACKAGES = ['@vostride/agent-qa-knowledge-local']
  if (READER_SUBPATH_PACKAGES.includes(record.pkg.name)) {
    assert(record.pkg.exports?.['./reader']?.import?.types === './dist/reader.d.ts', `${name} reader must export dist ESM types`, errors)
    assert(record.pkg.exports?.['./reader']?.import?.default === './dist/reader.js', `${name} reader must export dist ESM`, errors)
    assert(record.pkg.exports?.['./reader']?.require?.types === './dist/reader.d.cts', `${name} reader must export dist CJS types`, errors)
    assert(record.pkg.exports?.['./reader']?.require?.default === './dist/reader.cjs', `${name} reader must export dist CJS`, errors)
  }

  // The plugin kit publishes its protocol and testing helpers as subpaths, and its package.json for hosts.
  if (record.pkg.name === pluginKitPackageName) {
    for (const subpath of pluginKitSubpaths) {
      const entry = record.pkg.exports?.[`./${subpath}`]
      assert(entry?.import?.types === `./dist/${subpath}.d.ts`, `${name} ${subpath} must export dist ESM types`, errors)
      assert(entry?.import?.default === `./dist/${subpath}.js`, `${name} ${subpath} must export dist ESM`, errors)
      assert(entry?.require?.types === `./dist/${subpath}.d.cts`, `${name} ${subpath} must export dist CJS types`, errors)
      assert(entry?.require?.default === `./dist/${subpath}.cjs`, `${name} ${subpath} must export dist CJS`, errors)
    }
    assert(record.pkg.exports?.['./package.json'] === './package.json', `${name} must export ./package.json`, errors)
  }

  if (record.pkg.name === ctrlPackageName) {
    errors.push(...ctrlPackageErrors(record))
  }

  // Core publishes its run-text output helper as a subpath the firewalled surfaces may import.
  if (record.pkg.name === '@vostride/agent-qa-core') {
    assert(record.pkg.exports?.['./run-text-output']?.import?.types === './dist/run-text-output.d.ts', `${name} run-text-output must export dist ESM types`, errors)
    assert(record.pkg.exports?.['./run-text-output']?.import?.default === './dist/run-text-output.js', `${name} run-text-output must export dist ESM`, errors)
    assert(record.pkg.exports?.['./run-text-output']?.require?.types === './dist/run-text-output.d.cts', `${name} run-text-output must export dist CJS types`, errors)
    assert(record.pkg.exports?.['./run-text-output']?.require?.default === './dist/run-text-output.cjs', `${name} run-text-output must export dist CJS`, errors)
  }

  if (record.pkg.name === '@vostride/agent-qa-dashboard-ui') {
    assert(!record.pkg.exports, '@vostride/agent-qa-dashboard-ui must not add exports unless package.json is exported for dashboard resolution', errors)
  }

  if (options.checkFiles) {
    validateLicenseFile(join(record.dir, 'LICENSE.md'), name, errors)
    validateNoticeFile(join(record.dir, 'NOTICE.md'), name, errors)
  }
}

function validateManifestSurface(errors, options = { checkFiles: true }) {
  validateRootPackage(errors, options)

  const records = publicPackageRecords()
  const entryPackages = records.filter(record => record.pkg.name === entryPackageName)
  assert(entryPackages.length === 1, 'exactly one public entry package named agent-qa is required', errors)

  const allVersions = new Set()
  for (const record of records) {
    validatePublicPackage(record, allVersions, errors, options)
  }
  for (const record of packageRecords().filter(isPluginRecord)) {
    errors.push(...pluginPackageErrors(record))
  }
  assert(allVersions.size === 1, `public package versions must match, found: ${[...allVersions].join(', ')}`, errors)
}

function validateNoArchSymbolInDist(errors, records = publicPackageRecords()) {
  for (const record of records) {
    for (const file of ['dist/index.d.ts', 'dist/index.d.cts', 'dist/index.js', 'dist/index.cjs']) {
      const path = join(record.dir, file)
      if (!existsSync(path)) continue

      const body = readFileSync(path, 'utf-8')
      if (body.includes(ownershipContractMarker)) {
        errors.push(
          `${label(record)} dist must not ship the ownership contract (found ${ownershipContractMarker} in ${file})`,
        )
      }
    }
  }
}

const sourceMapUrlPattern = /^(?:\/\/|\/\*)[#@] sourceMappingURL=([^\s*]+)/gm
const sourceMappedFilePattern = /\.(?:[cm]?js|d\.[cm]?ts|css)$/

function listFiles(dir) {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { recursive: true })
    .map(entry => join(dir, entry))
    .filter(path => statSync(path).isFile())
}

export function danglingSourceMapUrls(distDir) {
  const dangling = []
  for (const path of listFiles(distDir)) {
    if (!sourceMappedFilePattern.test(path)) continue
    for (const [, url] of readFileSync(path, 'utf-8').matchAll(sourceMapUrlPattern)) {
      if (url.startsWith('data:')) continue
      if (!existsSync(join(dirname(path), url))) dangling.push({ file: relative(distDir, path), url })
    }
  }
  return dangling
}

export function builtPackageSourceMapErrors(records = publicPackageRecords()) {
  const errors = []
  for (const record of records) {
    const distDir = join(record.dir, 'dist')
    if (!existsSync(distDir)) {
      errors.push(
        `${label(record)} has no dist to check source map URLs in; run \`pnpm build\` first`,
      )
      continue
    }
    for (const { file, url } of danglingSourceMapUrls(distDir)) {
      errors.push(`${label(record)} dist/${file} points at source map ${url}, which is not emitted`)
    }
  }
  return errors
}

export function sourceSkillNames(skillsRoot) {
  const names = existsSync(skillsRoot)
    ? readdirSync(skillsRoot, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && entry.name !== 'scripts')
        .filter(entry => existsSync(join(skillsRoot, entry.name, 'SKILL.md')))
        .map(entry => entry.name)
        .sort()
    : []
  if (names.length === 0) throw new Error(`no skill folders with a SKILL.md under ${skillsRoot}`)
  return names
}

function quotedReferences(body) {
  const names = [...body.matchAll(/references\/[A-Za-z0-9._-]+/gu)].map(match => match[0].replace(/\.+$/u, ''))
  return [...new Set(names)]
}

export function copiedSkillErrors(sourceRoot, packagedRoot) {
  const errors = []
  for (const skillName of sourceSkillNames(sourceRoot)) {
    const skillDir = join(packagedRoot, skillName)
    assert(existsSync(join(skillDir, 'SKILL.md')), `agent-qa packaged skill missing ${skillName}/SKILL.md`, errors)
    assert(existsSync(join(skillDir, 'agents/openai.yaml')), `agent-qa packaged skill missing ${skillName}/agents/openai.yaml`, errors)
    for (const ref of quotedReferences(readFileSync(join(sourceRoot, skillName, 'SKILL.md'), 'utf-8'))) {
      const refPath = join(skillDir, ref)
      assert(existsSync(refPath), `agent-qa packaged skill missing ${skillName}/${ref}`, errors)
      if (existsSync(refPath)) assert(statSync(refPath).size > 0, `agent-qa packaged skill has empty ${skillName}/${ref}`, errors)
    }
  }
  assert(!existsSync(join(packagedRoot, 'scripts')), 'agent-qa packaged skills must not include skills/scripts', errors)
  return errors
}

function validateCopiedSkills(errors, packagedRoot = packagedSkillsRoot) {
  try {
    errors.push(...copiedSkillErrors(sourceSkillsRoot, packagedRoot))
  } catch (err) {
    errors.push(err.message)
  }
}

function collectTextFiles(dir) {
  if (!existsSync(dir)) return []
  const files = []
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist' || entry === '.turbo') continue
    const path = join(dir, entry)
    const stat = statSync(path)
    if (stat.isDirectory()) {
      files.push(...collectTextFiles(path))
    } else if (/\.(md|json|ts|tsx|js|mjs|yaml|yml)$/.test(entry)) {
      files.push(path)
    }
  }
  return files
}

function validateNoStaleMcpToolPrefix(errors) {
  const scanned = [
    ...sourceSkillNames(sourceSkillsRoot).map(skillName => join(sourceSkillsRoot, skillName)),
    packagedSkillsRoot,
    join(root, 'packages/mcp/src'),
  ]
  for (const target of scanned) {
    if (!existsSync(target)) {
      errors.push(`publish surface scan target missing: ${relative(root, target)}`)
      continue
    }
    const files = statSync(target).isDirectory() ? collectTextFiles(target) : [target]
    for (const file of files) {
      const body = readFileSync(file, 'utf-8')
      assert(!body.includes('agentqa_'), `${relative(root, file)} contains stale agentqa_ MCP tool prefix`, errors)
    }
  }
}

function runSourceSkillsValidation(errors) {
  try {
    execFileSync(process.execPath, [join(root, 'skills/scripts/validate-skills.mjs')], {
      cwd: root,
      stdio: 'pipe',
      encoding: 'utf-8',
    })
  } catch (err) {
    errors.push(`source skills validation failed: ${err.stderr || err.message}`)
  }
}

function runCopySkills(errors) {
  try {
    execFileSync(process.execPath, [join(root, 'packages/cli/scripts/copy-skills.mjs')], {
      cwd: root,
      stdio: 'pipe',
      encoding: 'utf-8',
    })
  } catch (err) {
    errors.push(`copy skills failed: ${err.stderr || err.message}`)
  }
}

function parsePackOutput(output, record, errors) {
  const start = output.indexOf('[')
  const end = output.lastIndexOf(']')
  if (start === -1 || end === -1 || end < start) {
    errors.push(`${label(record)} npm pack did not return JSON output`)
    return []
  }

  try {
    const parsed = JSON.parse(output.slice(start, end + 1))
    return parsed[0]?.files?.map(file => file.path) ?? []
  } catch (err) {
    errors.push(`${label(record)} npm pack JSON parse failed: ${err.message}`)
    return []
  }
}

function validatePackFiles(record, files, errors) {
  const name = label(record)
  const noticeExists = existsSync(join(root, 'NOTICE.md'))
  assert(files.includes('package.json'), `${name} tarball must include package.json`, errors)
  assert(files.includes('LICENSE.md'), `${name} tarball must include LICENSE.md`, errors)
  if (noticeExists) {
    assert(files.includes('NOTICE.md'), `${name} tarball must include NOTICE.md because root NOTICE.md exists`, errors)
  }
  assert(files.some(file => file.startsWith('dist/')), `${name} tarball must include dist output after build`, errors)

  if (record.pkg.name === entryPackageName) {
    // The update notice starts this entry as a detached child.
    assert(files.includes('dist/version-refresh.js'), 'agent-qa tarball must include dist/version-refresh.js', errors)
    for (const skillName of sourceSkillNames(sourceSkillsRoot)) {
      assert(files.some(file => file.startsWith(`skills/${skillName}/`)), `agent-qa tarball must include skills/${skillName}`, errors)
    }
  }

  if (isPluginRecord(record)) {
    assert(files.some(file => file.startsWith('skill/')), `${name} tarball must include skill`, errors)
  }

  if (record.pkg.name === pluginKitPackageName) {
    for (const file of pluginKitPackFiles) {
      assert(files.includes(file), `${name} tarball must include ${file}`, errors)
    }
  }

  if (record.pkg.name === ctrlPackageName) {
    for (const file of ctrlPackFiles) {
      assert(files.includes(file), `${name} tarball must include ${file}`, errors)
    }
  }

  if (record.pkg.name === '@vostride/agent-qa-dashboard-ui') {
    assert(files.some(file => file === 'dist/index.html' || file.startsWith('dist/assets/')), '@vostride/agent-qa-dashboard-ui tarball must include built dashboard assets', errors)
  }

  for (const file of files) {
    for (const pattern of forbiddenPackPatterns) {
      assert(!pattern.test(file), `${name} tarball includes forbidden path ${file}`, errors)
    }
  }
}

function validatePackDryRuns(errors) {
  let packed = 0
  runCopySkills(errors)
  const npmCache = mkdtempSync(join(tmpdir(), 'agent-qa-npm-pack-cache-'))
  const npmEnv = {
    ...process.env,
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_cache: npmCache,
    npm_config_logs_dir: join(npmCache, 'logs'),
  }
  delete npmEnv.npm_config_verify_deps_before_run

  try {
    for (const record of publicPackageRecords()) {
      let output = ''
      try {
        output = execFileSync('npm', ['pack', '--dry-run', '--json'], {
          cwd: record.dir,
          encoding: 'utf-8',
          env: npmEnv,
        })
      } catch (err) {
        errors.push(`${label(record)} npm pack dry-run failed: ${err.stderr || err.message}`)
        continue
      }

      const files = parsePackOutput(output, record, errors)
      validatePackFiles(record, files, errors)
      packed += 1
    }
  } finally {
    rmSync(npmCache, { recursive: true, force: true })
  }
  return packed
}

function expectFixtureFailure(name, fn, expectedText) {
  const errors = []
  fn(errors)
  if (!errors.some(error => error.includes(expectedText))) {
    throw new Error(`${name} fixture did not fail with ${expectedText}. Errors: ${errors.join('; ') || 'none'}`)
  }
}

function runFixtures() {
  const records = packageRecords()
  const entry = records.find(record => record.pkg.name === entryPackageName)
  const scoped = records.find(record => record.pkg.name !== entryPackageName)
  if (!entry || !scoped) throw new Error('fixture setup could not find entry and scoped packages')

  expectFixtureFailure('missing metadata', (errors) => {
    const record = { ...entry, pkg: { ...entry.pkg, license: undefined } }
    validatePublicPackage(record, new Set(), errors, { checkFiles: false })
  }, 'license')

  expectFixtureFailure('private public package', (errors) => {
    const record = { ...scoped, pkg: { ...scoped.pkg, private: true } }
    validatePublicPackage(record, new Set(), errors, { checkFiles: false })
  }, 'private: false')

  expectFixtureFailure('package name drift', (errors) => {
    const record = { ...scoped, pkg: { ...scoped.pkg, name: 'agent-qa-core' } }
    validatePublicPackage(record, new Set(), errors, { checkFiles: false })
  }, '@vostride')

  expectFixtureFailure('version drift', (errors) => {
    const versions = new Set()
    validatePublicPackage(entry, versions, errors, { checkFiles: false })
    validatePublicPackage({ ...scoped, pkg: { ...scoped.pkg, version: '0.2.0' } }, versions, errors, { checkFiles: false })
    assert(versions.size === 1, `public package versions must match, found: ${[...versions].join(', ')}`, errors)
  }, 'versions must match')

  expectFixtureFailure('major version drift', (errors) => {
    validatePublicPackage({ ...entry, pkg: { ...entry.pkg, version: '1.0.0' } }, new Set(), errors, { checkFiles: false })
  }, 'v0 semver')

  expectFixtureFailure('missing copied skills', (errors) => {
    const temp = mkdtempSync(join(tmpdir(), 'agent-qa-publish-fixture-'))
    try {
      validateCopiedSkills(errors, temp)
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  }, 'packaged skill missing')

  const sourceRefs = skillName => quotedReferences(readFileSync(join(sourceSkillsRoot, skillName, 'SKILL.md'), 'utf-8'))
  const referencingSkill = sourceSkillNames(sourceSkillsRoot)
    .map(skillName => ({ skillName, refs: sourceRefs(skillName) }))
    .find(({ refs }) => refs.length > 0)
  if (!referencingSkill) throw new Error('fixture setup found no source skill that quotes a reference')
  const emptiedRef = `${referencingSkill.skillName}/${referencingSkill.refs[0]}`
  expectFixtureFailure('empty packaged skill reference', (errors) => {
    const temp = mkdtempSync(join(tmpdir(), 'agent-qa-publish-fixture-'))
    try {
      for (const skillName of sourceSkillNames(sourceSkillsRoot)) {
        const skillDir = join(temp, skillName)
        mkdirSync(join(skillDir, 'agents'), { recursive: true })
        writeFileSync(join(skillDir, 'SKILL.md'), `---\nname: ${skillName}\n---\n`)
        writeFileSync(join(skillDir, 'agents/openai.yaml'), 'interface: {}\n')
        for (const ref of sourceRefs(skillName)) {
          mkdirSync(dirname(join(skillDir, ref)), { recursive: true })
          writeFileSync(join(skillDir, ref), `${skillName}/${ref}` === emptiedRef ? '' : 'x')
        }
      }
      validateCopiedSkills(errors, temp)
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  }, `empty ${emptiedRef}`)

  expectFixtureFailure('ownership contract marker in dist', (errors) => {
    const temp = mkdtempSync(join(tmpdir(), 'agent-qa-arch-symbol-fixture-'))
    try {
      const dist = join(temp, 'dist')
      mkdirSync(dist, { recursive: true })
      writeFileSync(join(dist, 'index.d.ts'), `export const BAD${ownershipContractMarker}: string\n`)
      validateNoArchSymbolInDist(errors, [
        { dir: temp, pkg: { name: '@vostride/agent-qa-fixture', private: false } },
      ])
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  }, ownershipContractMarker)

  console.log('publish surface validation fixtures passed')
}

function runValidation() {
  const errors = []
  validateManifestSurface(errors)
  validateNoArchSymbolInDist(errors)
  errors.push(...builtPackageSourceMapErrors())
  errors.push(...ctrlSharedClassErrors())
  validateCopiedSkills(errors)
  validateNoStaleMcpToolPrefix(errors)
  runSourceSkillsValidation(errors)

  if (!quick) validatePackDryRuns(errors)

  if (errors.length > 0) {
    console.error('publish surface validation failed:')
    for (const error of errors) {
      console.error(`- ${error}`)
    }
    process.exitCode = 1
    return
  }

  console.log(`publish surface validation passed (${quick ? 'quick' : 'full'})`)
}

// Realpaths on both sides: Node resolves symlinks in `import.meta.url` but not in `argv[1]`.
function invokedDirectly() {
  const entry = process.argv[1]
  if (entry === undefined || !existsSync(entry)) return false
  return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
}

if (invokedDirectly()) {
  if (fixtures) {
    runFixtures()
  } else {
    runValidation()
  }
}
