import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { loadWorkflow } from '../check-ci-matrix.mjs'
import { sentryCliDeadlineMs } from '../release/sentry.mjs'

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

function readWorkflow(file = 'release.yml') {
  const workflowPath = join(rootDir, `.github/workflows/${file}`)
  assert.ok(existsSync(workflowPath), 'Release workflow file is missing: .github/workflows/release.yml')
  return readFileSync(workflowPath, 'utf8')
}

function assertBefore(text, before, after) {
  const beforeIndex = text.indexOf(before)
  const afterIndex = text.indexOf(after)
  assert.notEqual(beforeIndex, -1, `Expected workflow to contain ${before}`)
  assert.notEqual(afterIndex, -1, `Expected workflow to contain ${after}`)
  assert.ok(beforeIndex < afterIndex, `Expected ${before} before ${after}`)
}

// Every place a parsed workflow names the pattern: its own env, a job's fields or a step's.
function placesNaming(workflow, pattern) {
  const names = (value) => pattern.test(JSON.stringify(value ?? null))
  const places = names(workflow.env) ? ['env'] : []
  for (const [id, job] of Object.entries(workflow.jobs)) {
    for (const [field, value] of Object.entries(job)) {
      if (field !== 'steps' && names(value)) places.push(`${id}: ${field}`)
    }
    for (const step of job.steps ?? []) {
      for (const [field, value] of Object.entries(step)) {
        if (names(value)) places.push(`${id}: ${step.name}: ${field}`)
      }
    }
  }
  return places
}

const posthogWrite = 'pnpm exec node scripts/release/posthog.mjs --write'
const sentryWrite = 'pnpm exec node scripts/release/sentry.mjs --write'
const sentryInject = 'pnpm exec node scripts/release/sentry.mjs --inject'
const sentryUpload =
  'pnpm exec node scripts/release/sentry.mjs --upload --release "agent-qa@$RELEASE_VERSION"'
const releaseVersion = '${{ steps.version.outputs.version || steps.resume.outputs.version }}'

const truthy = (value) => ![false, null, undefined, '', 0].includes(value) && !Number.isNaN(value)
const folded = (value) => (typeof value === 'string' ? value.toLowerCase() : value)
const equal = (left, right) =>
  typeof left === typeof right
    ? folded(left) === folded(right)
    : Number(left ?? 0) === Number(right ?? 0)

// The expression language as far as the release jobs' conditions use it. Anything else throws,
// so a condition this cannot read never passes. The run is never cancelled.
function evaluate(expression, context) {
  const text = String(expression).trim().replace(/^\$\{\{([\s\S]*)\}\}$/, '$1').trim()
  const lexer = /\s*(?:'((?:[^']|'')*)'|([A-Za-z_][\w-]*(?:\.[\w-]+)*)|(==|!=|&&|\|\||[!(),]))/y
  const tokens = []
  while (lexer.lastIndex < text.length) {
    const at = lexer.lastIndex
    const match = lexer.exec(text)
    if (!match) throw new Error(`cannot read ${text.slice(at)} in ${text}`)
    if (match[1] !== undefined) tokens.push({ value: match[1].replaceAll("''", "'") })
    else if (match[2] !== undefined) tokens.push({ name: match[2] })
    else tokens.push({ op: match[3] })
  }
  const functions = {
    always: () => true,
    cancelled: () => false,
    contains: (items, item) => items.some((candidate) => equal(candidate, item)),
    fromjson: (json) => JSON.parse(json),
  }
  let index = 0
  const peek = () => tokens[index]?.op
  const take = (op) => {
    const token = tokens[index++]
    if (token === undefined || (op !== undefined && token.op !== op)) {
      throw new Error(`expected ${op ?? 'more'} in ${text}`)
    }
    return token
  }
  const primary = () => {
    const token = take()
    if ('value' in token) return token.value
    if (token.op === '(') {
      const value = or()
      take(')')
      return value
    }
    if (token.op !== undefined) throw new Error(`unexpected ${token.op} in ${text}`)
    if (peek() !== '(') {
      const [root, ...path] = token.name.split('.')
      if (!Object.hasOwn(context, root)) throw new Error(`no ${root} context for ${text}`)
      return path.reduce((value, key) => value?.[key], context[root])
    }
    take('(')
    const args = []
    while (peek() !== ')') {
      args.push(or())
      if (peek() === ',') take(',')
    }
    take(')')
    const call = functions[token.name.toLowerCase()]
    if (!call) throw new Error(`unsupported function ${token.name} in ${text}`)
    return call(...args)
  }
  const unary = () => (peek() === '!' ? (take('!'), !truthy(unary())) : primary())
  const comparison = () => {
    let left = unary()
    while (peek() === '==' || peek() === '!=') {
      const negated = take().op === '!='
      left = equal(left, unary()) !== negated
    }
    return left
  }
  const and = () => {
    let left = comparison()
    while (peek() === '&&') {
      take('&&')
      const right = comparison()
      left = truthy(left) ? right : left
    }
    return left
  }
  const or = () => {
    let left = and()
    while (peek() === '||') {
      take('||')
      const right = and()
      left = truthy(left) ? left : right
    }
    return left
  }
  const value = or()
  if (index !== tokens.length) throw new Error(`unread input in ${text}`)
  return value
}

// A job whose condition holds gets the result and outputs `given` names, success and none by
// default; any other job is skipped. A condition without a status function also needs every job
// it needs to have succeeded, as Actions prefixes success().
function jobResults(workflow, inputs, given = {}) {
  const results = {}
  const outputs = {}
  for (const [id, job] of Object.entries(workflow.jobs)) {
    const needs = [job.needs ?? []].flat()
    for (const need of needs) assert.ok(need in results, `${id} needs ${need}, defined after it`)
    const condition = String(job.if ?? '')
    const needed = needs.map((need) => [need, { result: results[need], outputs: outputs[need] }])
    const context = { inputs, needs: Object.fromEntries(needed) }
    const statusChecked = /\b(always|cancelled|success|failure)\(/.test(condition)
    const runs =
      (statusChecked || needs.every((need) => results[need] === 'success')) &&
      (condition === '' || truthy(evaluate(condition, context)))
    results[id] = runs ? (given[id]?.result ?? 'success') : 'skipped'
    outputs[id] = runs ? (given[id]?.outputs ?? {}) : {}
  }
  return results
}

const releaseJobs = (ci, npm, subscriptionAuth, docker, githubRelease) => ({
  ci,
  npm,
  'subscription-auth': subscriptionAuth,
  docker,
  'github-release': githubRelease,
})
const fullRelease = {
  bump: 'patch',
  npm_target_version: '',
  subscription_auth_target_version: '',
  github_release_target_version: '',
}
const resumeRelease = { ...fullRelease, npm_target_version: '0.2.0' }
const resumedNpm = (subscriptionAuthOnNpm, result = 'success') => ({
  result,
  outputs: { version: '0.2.0', subscription_auth_on_npm: subscriptionAuthOnNpm },
})

test('release workflow is manual-only with patch/minor bump choices', () => {
  const workflow = readWorkflow()

  assert.match(workflow, /workflow_dispatch:/)
  assert.doesNotMatch(workflow, /^\s{2}(push|pull_request|release|schedule):/m)
  assert.match(workflow, /bump:/)
  assert.match(workflow, /type:\s*choice/)
  assert.match(workflow, /options:\s*\n(?:\s+-\s+\w+\s*\n)*\s+-\s+patch/)
  assert.match(workflow, /options:\s*\n(?:\s+-\s+\w+\s*\n)*\s+-\s+minor/)
  assert.match(workflow, /npm_target_version:/)
  assert.match(workflow, /subscription_auth_target_version:/)
  assert.match(workflow, /github_release_target_version:/)
  assert.doesNotMatch(workflow, /-\s+major\b/)
})

test('release workflow uses trusted publishing prerequisites without npm tokens', () => {
  const workflow = readWorkflow()

  assert.match(workflow, /runs-on:\s*ubuntu-latest/)
  assert.match(workflow, /permissions:/)
  assert.match(workflow, /contents:\s*write/)
  assert.match(workflow, /id-token:\s*write/)
  assert.match(workflow, /attestations:\s*write/)
  assert.match(workflow, /scripts\/release\/publish\.mjs/)
  assert.match(workflow, /SUBSCRIPTION_AUTH_RELEASE_TOKEN/)
  assert.match(
    workflow,
    /npm:\s*\n\s+name:\s*Publish npm packages[\s\S]*?- name:\s*Checkout\s*\n\s+uses:\s*actions\/checkout@v6\s*\n\s+with:\s*\n(?:\s+ref:.*\n)?\s+fetch-depth:\s*0\s*\n\s+persist-credentials:\s*false\s*\n\s+- name:\s*Validate release push token\s*\n(?:\s+if:.*\n)?\s+env:\s*\n\s+RELEASE_PUSH_TOKEN:\s*\$\{\{ secrets\.RELEASE_PUSH_TOKEN \}\}/,
  )
  assert.match(workflow, /::error::Set RELEASE_PUSH_TOKEN in the vostride\/agent-qa repository Actions secrets\./)
  assert.match(
    workflow,
    /- name:\s*Push release commit and tag\s*\n(?:\s+if:.*\n)?\s+env:\s*\n\s+RELEASE_PUSH_TOKEN:\s*\$\{\{ secrets\.RELEASE_PUSH_TOKEN \}\}\s*\n(?:\s+[A-Z_]+:.*\n)*\s+run:/,
  )
  assert.doesNotMatch(workflow, /push origin/)
  assert.doesNotMatch(workflow, /NPM_TOKEN/)
  assert.doesNotMatch(workflow, /docker\/build-push-action|DOCKERHUB_TOKEN/)
})

test('release workflow gates the key writes, build, debug IDs, staging, commit, tag, push, publish and source-map upload in order', () => {
  const workflow = readWorkflow()
  const orderedCommands = [
    'uses: ./.github/workflows/ci.yml',
    'name: Publish npm packages',
    'persist-credentials: false',
    'if [ -z "$RELEASE_PUSH_TOKEN" ]; then',
    'name: Install pnpm',
    'uses: actions/setup-node@v6',
    'pnpm install --frozen-lockfile',
    'pnpm audit --prod --audit-level high',
    'pnpm exec node scripts/release/verify.mjs --bump "${{ inputs.bump }}" --stage preflight',
    'pnpm exec node scripts/release/version.mjs --bump "${{ inputs.bump }}" --write',
    posthogWrite,
    sentryWrite,
    'pnpm exec turbo build --force',
    sentryInject,
    'pnpm run validate:skills',
    'pnpm run validate:agents',
    'pnpm run validate:publish',
    'pnpm exec node scripts/release/stage-packages.mjs --target-version "$RELEASE_VERSION" --out .release/staged-packages',
    'pnpm exec node scripts/release/verify.mjs --bump "${{ inputs.bump }}" --stage postbuild --target-version "$RELEASE_VERSION" --staged-dir .release/staged-packages',
    'pnpm exec node scripts/release/git.mjs --commit-tag',
    'git -c credential.helper= -c \'credential.helper=!f() { echo username=x-access-token; echo "password=$RELEASE_PUSH_TOKEN"; }; f\' push --atomic https://github.com/${{ github.repository }}.git HEAD:refs/heads/${{ github.ref_name }} "refs/tags/v$RELEASE_VERSION"',
    'pnpm exec node scripts/release/publish.mjs --staged-dir .release/staged-packages',
    sentryUpload,
  ]

  for (const command of orderedCommands) assert.match(workflow, new RegExp(command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  for (let index = 0; index < orderedCommands.length - 1; index += 1) {
    assertBefore(workflow, orderedCommands[index], orderedCommands[index + 1])
  }
})

test('release workflow writes the PostHog key and the Sentry DSN in one step after CI passed and before a forced build, and validates staged packages before publish', () => {
  const workflow = readWorkflow()
  const npm = loadWorkflow('release.yml').jobs.npm
  const keyWrite = npm.steps.find((step) =>
    [posthogWrite, sentryWrite].every((write) => String(step.run ?? '').includes(write)),
  )

  assert.ok(keyWrite, 'one step writes both the PostHog key and the Sentry DSN')
  assert.deepEqual(keyWrite.run.trim().split('\n'), [posthogWrite, sentryWrite])
  assert.deepEqual(keyWrite.env, {
    POSTHOG_PROJECT_KEY: '${{ secrets.POSTHOG_PROJECT_KEY }}',
    SENTRY_DSN: '${{ secrets.SENTRY_DSN }}',
  })
  assert.equal(keyWrite.if, undefined, 'the key write runs in a resume too')
  assert.ok([npm.needs].flat().includes('ci'))
  assert.match(npm.if, /needs\.ci\.result == 'success'/)
  assertBefore(workflow, posthogWrite, 'pnpm exec turbo build --force')
  assertBefore(workflow, sentryWrite, 'pnpm exec turbo build --force')
  assertBefore(
    workflow,
    'pnpm exec node scripts/release/stage-packages.mjs --target-version "$RELEASE_VERSION" --out .release/staged-packages',
    'pnpm exec node scripts/release/verify.mjs --bump "${{ inputs.bump }}" --stage postbuild --target-version "$RELEASE_VERSION" --staged-dir .release/staged-packages',
  )
  assertBefore(
    workflow,
    'pnpm exec node scripts/release/verify.mjs --bump "${{ inputs.bump }}" --stage postbuild --target-version "$RELEASE_VERSION" --staged-dir .release/staged-packages',
    'pnpm exec node scripts/release/publish.mjs --staged-dir .release/staged-packages',
  )
})

test('the Sentry DSN secret reaches only the preflight, the key write and the postbuild verification, each through its own env', () => {
  const release = loadWorkflow('release.yml')
  const holders = [
    'Release preflight',
    'Write PostHog project key and Sentry DSN',
    'Release postbuild verification',
  ]

  assert.deepEqual(
    placesNaming(release, /\bsecrets\.SENTRY_DSN\b/),
    holders.map((name) => `npm: ${name}: env`),
  )
  for (const name of holders) {
    const step = release.jobs.npm.steps.find((candidate) => candidate.name === name)
    assert.equal(step.env.SENTRY_DSN, '${{ secrets.SENTRY_DSN }}', name)
  }
})

test('only the source-map upload step receives the Sentry upload token, organisation and project', () => {
  const release = loadWorkflow('release.yml')
  const upload = release.jobs.npm.steps.find((step) => step.name === 'Upload source maps')

  assert.deepEqual(placesNaming(release, /\bsecrets\.SENTRY_AUTH_TOKEN\b/), [
    'npm: Upload source maps: env',
  ])
  assert.deepEqual(placesNaming(release, /\bvars\.SENTRY_(?:ORG|PROJECT)\b/), [
    'npm: Upload source maps: env',
  ])
  // sentry-cli gets only the environment the script builds, which keeps .env loading off itself.
  assert.deepEqual(upload.env, {
    SENTRY_AUTH_TOKEN: '${{ secrets.SENTRY_AUTH_TOKEN }}',
    SENTRY_ORG: '${{ vars.SENTRY_ORG }}',
    SENTRY_PROJECT: '${{ vars.SENTRY_PROJECT }}',
    RELEASE_VERSION: releaseVersion,
  })
})

test('debug IDs are injected with no credential, in a resume too, and a failed inject fails the release', () => {
  const steps = loadWorkflow('release.yml').jobs.npm.steps
  const inject = steps.find((step) => step.run === sentryInject)

  assert.ok(inject, 'the npm job injects debug IDs')
  assert.equal(inject.env, undefined)
  assert.equal(inject.if, undefined)
  assert.equal(inject['continue-on-error'], undefined)
})

test('the source-map upload is the last npm step, names the release agent-qa@<version> and never fails the release', () => {
  const upload = loadWorkflow('release.yml').jobs.npm.steps.at(-1)

  assert.equal(upload.name, 'Upload source maps')
  assert.equal(upload['continue-on-error'], true)
  assert.equal(upload.run, sentryUpload)
})

test('a hung source-map upload stops at the script deadline, or at the step limit just after it, well inside the npm job limit', () => {
  const npm = loadWorkflow('release.yml').jobs.npm
  const upload = npm.steps.find((step) => step.name === 'Upload source maps')
  const stepLimitMs = upload['timeout-minutes'] * 60_000

  assert.equal(upload['continue-on-error'], true)
  assert.ok(stepLimitMs > sentryCliDeadlineMs, 'the script stops sentry-cli before the step limit')
  assert.ok(stepLimitMs <= sentryCliDeadlineMs + 5 * 60_000, 'the step limit is only a backstop')
  // A job limit that fired during the upload would fail the job and hold Docker and the GitHub
  // release, so it leaves the steps before the upload half an hour.
  assert.ok(npm['timeout-minutes'] >= upload['timeout-minutes'] + 30, `${npm['timeout-minutes']}`)
})

// The built cli starts through its dist entry or as the agent-qa command. A release name such as
// "agent-qa@1.2.3" and a package filter such as `--filter agent-qa` start neither.
const startsAgentQa =
  /\bdist\/cli\.c?js\b|\.bin\/agent-qa\b|(?:(?:^|[;&|(`])[ \t]*|\b(?:exec|npx|dlx|bunx|pnpm|yarn|bun)[ \t]+)agent-qa(?=$|[\s;&|)`@])/m

test('no npm step after the Sentry DSN write runs the built cli or the agent-qa command, so a release reports nothing of its own', () => {
  const steps = loadWorkflow('release.yml').jobs.npm.steps
  const dsnWrite = steps.findIndex((step) => String(step.run ?? '').includes(sentryWrite))

  for (const run of [
    'node packages/cli/dist/cli.js doctor',
    'pnpm exec agent-qa run',
    'npx agent-qa@latest init',
  ]) {
    assert.match(run, startsAgentQa, run)
  }
  for (const run of [sentryUpload, 'pnpm --filter agent-qa run copy:skills']) {
    assert.doesNotMatch(run, startsAgentQa, run)
  }
  assert.notEqual(dsnWrite, -1, 'the npm job writes the Sentry DSN')
  for (const step of steps.slice(dsnWrite + 1)) {
    assert.doesNotMatch(String(step.run ?? ''), startsAgentQa, step.name)
  }
})

test('release workflow publishes Docker from the release tag after npm publish', () => {
  const workflow = readWorkflow()

  assert.match(workflow, /outputs:\s*\n\s+version:\s*\$\{\{ steps\.version\.outputs\.version \|\| steps\.resume\.outputs\.version \}\}/)
  assert.match(workflow, /npm:\s*\n\s+name:\s*Publish npm packages\s*\n\s+needs:\s*ci\s*\n\s+if:\s*\$\{\{ !cancelled\(\) && inputs\.subscription_auth_target_version == '' && inputs\.github_release_target_version == '' && \(needs\.ci\.result == 'success' \|\| \(inputs\.npm_target_version != '' && needs\.ci\.result == 'skipped'\)\) \}\}/)
  assert.match(workflow, /docker:\s*\n\s+name:\s*Publish Docker images/)
  assert.match(workflow, /docker:\s*\n\s+name:\s*Publish Docker images\s*\n\s+if:\s*\$\{\{ !cancelled\(\) && inputs\.subscription_auth_target_version == '' && inputs\.github_release_target_version == '' && needs\.npm\.result == 'success' && \(needs\.subscription-auth\.result == 'success' \|\| \(needs\.subscription-auth\.result == 'skipped' && needs\.npm\.outputs\.subscription_auth_on_npm == 'true'\)\) \}\}/)
  assert.match(workflow, /needs:\s*\n\s+- npm\s*\n\s+- subscription-auth/)
  assert.match(workflow, /uses:\s*\.\/\.github\/workflows\/docker-release\.yml/)
  assert.match(workflow, /ref:\s*v\$\{\{ needs\.npm\.outputs\.version \}\}/)
  assert.match(workflow, /move_latest:\s*true/)
  assert.match(workflow, /secrets:\s*inherit/)
  assertBefore(workflow, 'pnpm exec node scripts/release/publish.mjs --staged-dir .release/staged-packages', 'uses: ./.github/workflows/docker-release.yml')
})

test('release workflow publishes subscription auth from the main release version before Docker', () => {
  const workflow = readWorkflow()
  const orderedCommands = [
    'gh workflow run release.yml',
    '--repo vostride/agent-qa-subscription-auth',
    '-f target_version="$SUBSCRIPTION_AUTH_TARGET_VERSION"',
    'gh run list',
    'gh run watch "$run_id"',
    'uses: ./.github/workflows/docker-release.yml',
  ]

  assert.match(workflow, /subscription-auth:\s*\n\s+name:\s*Publish subscription auth/)
  assert.match(workflow, /if:\s*\$\{\{ always\(\) && inputs\.github_release_target_version == '' && \(inputs\.subscription_auth_target_version != '' \|\| \(needs\.npm\.result == 'success' && needs\.npm\.outputs\.subscription_auth_on_npm != 'true'\)\) \}\}/)
  assert.match(workflow, /SUBSCRIPTION_AUTH_TARGET_VERSION:\s*\$\{\{ inputs\.subscription_auth_target_version \|\| needs\.npm\.outputs\.version \}\}/)
  assert.match(workflow, /GH_TOKEN:\s*\$\{\{ secrets\.SUBSCRIPTION_AUTH_RELEASE_TOKEN \}\}/)
  assert.match(workflow, /Actions: read and write/)
  assert.doesNotMatch(workflow, /working-directory:\s*agent-qa-subscription-auth/)
  assert.match(workflow, /docker:\s*\n\s+name:\s*Publish Docker images\s*\n\s+if:\s*\$\{\{ !cancelled\(\) && inputs\.subscription_auth_target_version == '' && inputs\.github_release_target_version == '' && needs\.npm\.result == 'success' && \(needs\.subscription-auth\.result == 'success' \|\| \(needs\.subscription-auth\.result == 'skipped' && needs\.npm\.outputs\.subscription_auth_on_npm == 'true'\)\) \}\}\s*\n\s+needs:\s*\n\s+- npm\s*\n\s+- subscription-auth/)
  for (const command of orderedCommands) assert.match(workflow, new RegExp(command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  for (let index = 0; index < orderedCommands.length - 1; index += 1) {
    assertBefore(workflow, orderedCommands[index], orderedCommands[index + 1])
  }
})

test('release workflow publishes the GitHub Release after package and subscription-auth release', () => {
  const workflow = readWorkflow()
  const jobStart = workflow.indexOf('github-release:')
  assert.notEqual(jobStart, -1, 'expected github-release job')
  const job = workflow.slice(jobStart)

  assert.match(job, /github-release:\s*\n\s+name:\s*Publish GitHub release/)
  assert.match(job, /if:\s*\$\{\{ always\(\) && \(inputs\.github_release_target_version != '' \|\| \(inputs\.subscription_auth_target_version == '' && needs\.npm\.result == 'success' && \(needs\.subscription-auth\.result == 'success' \|\| \(needs\.subscription-auth\.result == 'skipped' && needs\.npm\.outputs\.subscription_auth_on_npm == 'true'\)\)\)\) \}\}/)
  assert.match(job, /needs:\s*\n\s+- npm\s*\n\s+- subscription-auth/)
  assert.doesNotMatch(job, /needs:\s*\n\s+- npm\s*\n\s+- subscription-auth\s*\n\s+- docker/)
  assert.match(job, /contents:\s*write/)
  assert.match(job, /uses:\s*actions\/checkout@v6/)
  assert.match(job, /ref:\s*v\$\{\{ inputs\.github_release_target_version \|\| needs\.npm\.outputs\.version \}\}/)
  assert.match(job, /node-version-file:\s*\.nvmrc/)
  assert.match(job, /pnpm install --frozen-lockfile/)
  assert.match(job, /GH_TOKEN:\s*\$\{\{ github\.token \}\}/)
  assert.match(job, /GITHUB_RELEASE_TARGET_VERSION:\s*\$\{\{ inputs\.github_release_target_version \|\| needs\.npm\.outputs\.version \}\}/)
  assert.match(job, /node scripts\/release\/github-release\.mjs --version "\$GITHUB_RELEASE_TARGET_VERSION" --repo "\$\{\{ github\.repository \}\}"/)
  assert.doesNotMatch(job, /GITHUB_RELEASE_TOKEN|PAT|secrets\./)
})

test('release workflow can repair a missing GitHub Release for an existing version', () => {
  const workflow = readWorkflow()

  assert.match(workflow, /github_release_target_version:\s*\n\s+description:\s*Existing agent-qa version to publish only the GitHub Release/)
  assert.match(workflow, /npm:\s*\n\s+name:\s*Publish npm packages\s*\n\s+needs:\s*ci\s*\n\s+if:\s*\$\{\{ !cancelled\(\) && inputs\.subscription_auth_target_version == '' && inputs\.github_release_target_version == '' && \(needs\.ci\.result == 'success' \|\| \(inputs\.npm_target_version != '' && needs\.ci\.result == 'skipped'\)\) \}\}/)
  assert.match(workflow, /subscription-auth:\s*\n\s+name:\s*Publish subscription auth\s*\n\s+needs:\s*npm\s*\n\s+if:\s*\$\{\{ always\(\) && inputs\.github_release_target_version == ''/)
  assert.match(workflow, /docker:\s*\n\s+name:\s*Publish Docker images\s*\n\s+if:\s*\$\{\{ !cancelled\(\) && inputs\.subscription_auth_target_version == '' && inputs\.github_release_target_version == '' && needs\.npm\.result == 'success' && \(needs\.subscription-auth\.result == 'success' \|\| \(needs\.subscription-auth\.result == 'skipped' && needs\.npm\.outputs\.subscription_auth_on_npm == 'true'\)\) \}\}/)
  assert.match(workflow, /github-release:\s*\n\s+name:\s*Publish GitHub release\s*\n\s+if:\s*\$\{\{ always\(\) && \(inputs\.github_release_target_version != ''/)
  assert.match(workflow, /github-release:\s*\n\s+name:\s*Publish GitHub release[\s\S]*?needs:\s*\n\s+- npm\s*\n\s+- subscription-auth/)
  assert.match(workflow, /ref:\s*v\$\{\{ inputs\.github_release_target_version \|\| needs\.npm\.outputs\.version \}\}/)
  assert.match(workflow, /GITHUB_RELEASE_TARGET_VERSION:\s*\$\{\{ inputs\.github_release_target_version \|\| needs\.npm\.outputs\.version \}\}/)
})

test('a resume whose subscription auth npm already has skips that release and still runs Docker and the GitHub release', () => {
  const release = loadWorkflow('release.yml')

  assert.equal(
    release.jobs.npm.outputs.subscription_auth_on_npm,
    '${{ steps.resume.outputs.subscription_auth_on_npm }}',
  )
  // Were it dispatched, the subscription-auth release would refuse a version npm already has.
  const given = { npm: resumedNpm('true'), 'subscription-auth': { result: 'failure' } }
  assert.deepEqual(
    jobResults(release, resumeRelease, given),
    releaseJobs('skipped', 'success', 'skipped', 'success', 'success'),
  )
})

test('each dispatch runs the release jobs it asks for, and a failed job stops the jobs that need it', () => {
  const release = loadWorkflow('release.yml')
  const cases = [
    [
      'a full release',
      fullRelease,
      { npm: { outputs: { version: '0.2.1' } } },
      releaseJobs('success', 'success', 'success', 'success', 'success'),
    ],
    [
      'a full release whose CI fails',
      fullRelease,
      { ci: { result: 'failure' } },
      releaseJobs('failure', 'skipped', 'skipped', 'skipped', 'skipped'),
    ],
    [
      'a resume whose subscription auth npm lacks',
      resumeRelease,
      { npm: resumedNpm('false') },
      releaseJobs('skipped', 'success', 'success', 'success', 'success'),
    ],
    [
      'a resume whose subscription auth release fails',
      resumeRelease,
      { npm: resumedNpm('false'), 'subscription-auth': { result: 'failure' } },
      releaseJobs('skipped', 'success', 'failure', 'skipped', 'skipped'),
    ],
    [
      'a resume whose npm publish fails',
      resumeRelease,
      { npm: resumedNpm('true', 'failure') },
      releaseJobs('skipped', 'failure', 'skipped', 'skipped', 'skipped'),
    ],
    [
      'a subscription-auth repair',
      { ...fullRelease, subscription_auth_target_version: '0.2.0' },
      {},
      releaseJobs('skipped', 'skipped', 'success', 'skipped', 'skipped'),
    ],
    [
      'a GitHub release repair',
      { ...fullRelease, github_release_target_version: '0.2.0' },
      {},
      releaseJobs('skipped', 'skipped', 'skipped', 'skipped', 'success'),
    ],
  ]
  for (const [name, inputs, given, expected] of cases) {
    assert.deepEqual(jobResults(release, inputs, given), expected, name)
  }
})

test('release npm and GitHub release jobs take Node from .nvmrc and pnpm from a commit-pinned pnpm/action-setup, with no cache', () => {
  const workflow = readWorkflow()
  const { jobs } = loadWorkflow('release.yml')

  for (const id of ['npm', 'github-release']) {
    const steps = jobs[id].steps
    const pnpmIndex = steps.findIndex((step) => String(step.uses ?? '').startsWith('pnpm/action-setup@'))
    const nodeIndex = steps.findIndex((step) => String(step.uses ?? '').startsWith('actions/setup-node@'))
    assert.ok(pnpmIndex !== -1 && nodeIndex !== -1 && pnpmIndex < nodeIndex, `${id} installs pnpm before Node`)
    assert.match(steps[pnpmIndex].uses, /^pnpm\/action-setup@[0-9a-f]{40}$/)
    assert.equal(steps[pnpmIndex].with, undefined)
    assert.equal(steps[nodeIndex].with['node-version-file'], '.nvmrc')
    assert.equal(steps[nodeIndex].with['node-version'], undefined)
    assert.equal(steps[nodeIndex].with.cache, undefined)
    assert.ok(steps.every((step) => !String(step.uses ?? '').startsWith('actions/cache')), `${id} restores no cache`)
  }
  for (const line of workflow.split('\n').filter((text) => text.includes('pnpm/action-setup@'))) {
    assert.match(line, /pnpm\/action-setup@[0-9a-f]{40} # v\d+\.\d+\.\d+$/)
  }
  assert.doesNotMatch(workflow, /corepack/i)
})

test('a release calls read-only CI with no secrets and publishes npm only after CI succeeded', () => {
  const release = loadWorkflow('release.yml')
  const ci = loadWorkflow('ci.yml')

  assert.equal(release.jobs.ci.uses, './.github/workflows/ci.yml')
  assert.deepEqual(release.jobs.ci.permissions, { contents: 'read', actions: 'read' })
  assert.equal(release.jobs.ci.secrets, undefined)
  assert.ok('workflow_call' in ci.on)
  assert.deepEqual(ci.permissions, { contents: 'read' })
  for (const [id, job] of Object.entries(ci.jobs)) {
    assert.ok(!job.permissions || !('id-token' in job.permissions), `ci.yml job ${id} asks for no id-token`)
  }
  assert.ok([release.jobs.npm.needs].flat().includes('ci'))
  assert.match(release.jobs.npm.if, /needs\.ci\.result == 'success'/)
})

test('the Mac is scheduled unless a branch dispatch found coverage for its own commit', () => {
  const { build, 'ps-hosts': hosts } = loadWorkflow('ci.yml').jobs
  const lookup = build.steps.find((step) => step.run === 'node scripts/ci-macos-coverage.mjs')
  assert.equal(build.outputs.macos_sha, '${{ steps.' + lookup.id + '.outputs.sha }}')
  function scheduled(event, proof, refType = 'branch') {
    return evaluate(hosts.if, {
      github: { event_name: event, ref_type: refType, sha: 'current' },
      needs: { build: { outputs: { macos_sha: proof } } },
    })
  }
  assert.equal(scheduled('workflow_dispatch', 'current'), false)
  assert.equal(scheduled('workflow_dispatch', 'current', 'tag'), true)
  assert.equal(scheduled('workflow_dispatch', 'other'), true)
  assert.equal(scheduled('workflow_dispatch', ''), true)
  assert.equal(scheduled('push', 'current'), true)
  assert.equal(scheduled('pull_request', 'current'), true)
})

const sentryCredential = /\bsecrets\.SENTRY_(?:DSN|AUTH_TOKEN)\b/
const runsSentryRelease = /scripts\/release\/sentry\.mjs|\bsentry-cli\b/

test('the release ci job stays keyless: it passes ci.yml no secret, and ci.yml names no Sentry credential and runs no Sentry release script', () => {
  const release = loadWorkflow('release.yml')
  const ci = loadWorkflow('ci.yml')
  const steps = Object.values(ci.jobs).flatMap((job) => job.steps ?? [])

  assert.equal(release.jobs.ci.uses, './.github/workflows/ci.yml')
  assert.equal(release.jobs.ci.secrets, undefined, 'neither secrets: inherit nor a secrets map')
  assert.deepEqual(placesNaming(ci, sentryCredential), [])
  assert.ok(steps.some((step) => step.run), 'ci.yml has steps that run commands')
  for (const step of steps) {
    assert.doesNotMatch(String(step.run ?? ''), runsSentryRelease, step.name)
  }
})

test('no release job runs a test, a typecheck or a browser install, and none downloads a build artifact', () => {
  const release = loadWorkflow('release.yml')
  const forbidden = /\b(pnpm|turbo)\b[^\n]*\b(test|typecheck)\b|playwright(-core)? install|apt-get install/

  for (const [id, job] of Object.entries(release.jobs)) {
    for (const step of job.steps ?? []) {
      assert.doesNotMatch(String(step.run ?? ''), forbidden, `${id}: ${step.name}`)
      assert.ok(!String(step.uses ?? '').startsWith('actions/download-artifact'), `${id}: ${step.name}`)
    }
  }
})

test('a blank npm_target_version runs the full release and a version resumes it from its tag', () => {
  const release = loadWorkflow('release.yml')
  const steps = release.jobs.npm.steps
  const fullOnly = "${{ inputs.npm_target_version == '' }}"
  const step = (name) => {
    const found = steps.find((candidate) => candidate.name === name)
    assert.ok(found, `expected step ${name}`)
    return found
  }

  assert.ok('npm_target_version' in release.on.workflow_dispatch.inputs)
  assert.match(release.jobs.ci.if, /inputs\.npm_target_version == ''/)
  assert.match(
    release.jobs.npm.if,
    /needs\.ci\.result == 'success' \|\| \(inputs\.npm_target_version != '' && needs\.ci\.result == 'skipped'\)/,
  )
  for (const name of [
    'Validate release push token',
    'Audit dependencies (fail on high)',
    'Release preflight',
    'Write release version',
    'Create release commit and tag',
    'Push release commit and tag',
  ]) {
    assert.equal(step(name).if, fullOnly, name)
  }
  const resume = step('Resume preflight')
  assert.equal(resume.id, 'resume')
  assert.equal(resume.if, "${{ inputs.npm_target_version != '' }}")
  assert.equal(resume.env.NPM_TARGET_VERSION, '${{ inputs.npm_target_version }}')
  assert.match(resume.run, /verify\.mjs --stage resume --target-version "\$NPM_TARGET_VERSION"$/)
  assert.ok(steps.indexOf(step('Install dependencies')) < steps.indexOf(resume))
  assert.equal(step('Publish packages').if, undefined)
  for (const [id, job] of Object.entries(release.jobs)) {
    for (const candidate of job.steps ?? []) {
      assert.ok(!String(candidate.run ?? '').includes('inputs.npm_target_version'), `${id}: ${candidate.name}`)
    }
  }
})

test('a resume publishes the commit it was dispatched on, and its input says to dispatch it on the tag', () => {
  const release = loadWorkflow('release.yml')
  const { inputs } = release.on.workflow_dispatch
  const checkout = release.jobs.npm.steps.find((step) => step.name === 'Checkout')

  assert.equal(checkout.with.ref, undefined, 'the npm job checks out the ref and commit the run was dispatched on')
  assert.ok(
    inputs.npm_target_version.description.includes(
      'gh workflow run release.yml --ref v<version> -f npm_target_version=<version>',
    ),
  )
  assert.equal(inputs.bump.default, 'patch', 'the resume command needs no bump')
})

test('docker release workflow is manual and reusable with Docker Hub preflight', () => {
  const workflow = readWorkflow('docker-release.yml')

  assert.match(workflow, /name:\s*Docker Release/)
  assert.match(workflow, /workflow_dispatch:/)
  assert.match(workflow, /workflow_call:/)
  assert.match(workflow, /ref:/)
  assert.match(workflow, /move_latest:/)
  assert.match(workflow, /default:\s*true/)
  assert.doesNotMatch(workflow, /^\s{2}(push|pull_request|release|schedule):/m)
  assert.match(workflow, /contents:\s*read/)
  assert.match(workflow, /id-token:\s*write/)
  assert.match(workflow, /attestations:\s*write/)
  assert.match(workflow, /pnpm install --frozen-lockfile/)
  assert.match(workflow, /scripts\/release\/docker\.mjs --check-tags --require-env --github-output/)
  assert.match(workflow, /DOCKERHUB_USERNAME:\s*\$\{\{ vars\.DOCKERHUB_USERNAME \}\}/)
  assert.match(workflow, /DOCKERHUB_NAMESPACE:\s*\$\{\{ vars\.DOCKERHUB_NAMESPACE \}\}/)
  assert.match(workflow, /DOCKERHUB_TOKEN:\s*\$\{\{ secrets\.DOCKERHUB_TOKEN \}\}/)
  assert.match(workflow, /ref:\s*\$\{\{ inputs\.ref \|\| github\.ref \}\}/)
})

test('docker release workflow uses official Docker actions with metadata and attestations', () => {
  const workflow = readWorkflow('docker-release.yml')

  assert.match(workflow, /docker\/login-action@v4/)
  assert.match(workflow, /docker\/setup-qemu-action@v4/)
  assert.match(workflow, /docker\/setup-buildx-action@v4/)
  assert.match(workflow, /docker\/metadata-action@v6/)
  assert.match(workflow, /docker\/build-push-action@v7/)
  assert.match(workflow, /file:\s*\$\{\{ matrix\.image\.dockerfile \}\}/)
  assert.match(workflow, /platforms:\s*\$\{\{ matrix\.image\.platforms \}\}/)
  assert.match(workflow, /type=raw,value=\$\{\{ needs\.preflight\.outputs\.version \}\}/)
  assert.match(workflow, /type=raw,value=v\$\{\{ needs\.preflight\.outputs\.version \}\}/)
  assert.match(workflow, /org\.opencontainers\.image\.title=\$\{\{ matrix\.image\.title \}\}/)
  assert.match(workflow, /org\.opencontainers\.image\.description=\$\{\{ matrix\.image\.description \}\}/)
  assert.match(workflow, /org\.opencontainers\.image\.version=\$\{\{ needs\.preflight\.outputs\.version \}\}/)
  assert.match(workflow, /org\.opencontainers\.image\.revision=\$\{\{ github\.sha \}\}/)
  assert.match(workflow, /org\.opencontainers\.image\.source=\$\{\{ github\.server_url \}\}\/\$\{\{ github\.repository \}\}/)
  assert.match(workflow, /org\.opencontainers\.image\.licenses=FSL-1\.1-ALv2/)
  assert.match(workflow, /provenance:\s*mode=max/)
  assert.match(workflow, /sbom:\s*true/)
  assert.match(workflow, /build-args:\s*\$\{\{ matrix\.image\.buildArgs \}\}/)
  assert.doesNotMatch(workflow, /secret-envs:|secret-files:/)
})

test('docker release preflight takes Node from .nvmrc and pnpm from a commit-pinned pnpm/action-setup', () => {
  const workflow = readWorkflow('docker-release.yml')
  const preflight = workflow.slice(workflow.indexOf('\n  preflight:\n'), workflow.indexOf('\n  docker:\n'))

  assert.match(preflight, /uses: pnpm\/action-setup@[0-9a-f]{40} # v\d+\.\d+\.\d+\n/)
  assert.doesNotMatch(preflight, /pnpm\/action-setup@[^\n]*\n\s+with:/)
  assertBefore(preflight, 'uses: pnpm/action-setup@', 'uses: actions/setup-node@')
  assert.match(preflight, /uses: actions\/setup-node@v6\n\s+with:\n\s+node-version-file: \.nvmrc\n/)
  assert.doesNotMatch(workflow, /corepack|node-version:/)
})

test('docker release workflow builds only the images Docker Hub lacks', () => {
  const workflow = readWorkflow('docker-release.yml')

  assert.match(workflow, /build:\s*\$\{\{ steps\.docker\.outputs\.build \}\}/)
  assert.match(workflow, /retag:\s*\$\{\{ steps\.docker\.outputs\.retag \}\}/)
  assert.match(
    workflow,
    /\n  docker:\n[\s\S]*?needs: preflight\n\s+if: \$\{\{ needs\.preflight\.outputs\.build != '\[\]' \}\}\n[\s\S]*?image: \$\{\{ fromJson\(needs\.preflight\.outputs\.build\) \}\}\n/,
  )
})

test('docker release workflow adds a half-pushed image\'s missing version tag from its present one', () => {
  const workflow = readWorkflow('docker-release.yml')

  assert.match(
    workflow,
    /\n  retag:\n\s+name: Add missing version tag for \$\{\{ matrix\.retag\.image \}\}\n[\s\S]*?needs: preflight\n\s+if: \$\{\{ needs\.preflight\.outputs\.retag != '\[\]' \}\}\n[\s\S]*?retag: \$\{\{ fromJson\(needs\.preflight\.outputs\.retag\) \}\}\n/,
  )
  assert.match(workflow, /docker buildx imagetools create -t "\$\{\{ matrix\.retag\.image \}\}:\$\{\{ matrix\.retag\.missing \}\}" "\$\{\{ matrix\.retag\.image \}\}:\$\{\{ matrix\.retag\.present \}\}"/)
})

test('docker release workflow moves latest for all six images once the builds and retags succeeded or were skipped, and only when the preflight allows it', () => {
  const workflow = readWorkflow('docker-release.yml')
  const latest = workflow.slice(workflow.indexOf('\n  latest:\n'))

  assert.equal(
    loadWorkflow('docker-release.yml').jobs.preflight.outputs.may_move_latest,
    '${{ steps.docker.outputs.may_move_latest }}',
  )
  assert.match(latest, /needs:\s*\[preflight, docker, retag\]/)
  assert.ok(
    latest.includes(`if: \${{ !cancelled() && inputs.move_latest && needs.preflight.result == 'success' && needs.preflight.outputs.may_move_latest == 'true' && contains(fromJSON('["success","skipped"]'), needs.docker.result) && contains(fromJSON('["success","skipped"]'), needs.retag.result) }}`),
    'latest must wait for preflight success with may_move_latest true, and for the docker and retag jobs to succeed or be skipped',
  )
  assert.match(latest, /image: \$\{\{ fromJson\(needs\.preflight\.outputs\.images\) \}\}/)
  assert.match(latest, /docker buildx imagetools create -t "\$\{\{ matrix\.image\.image \}\}:latest" "\$\{\{ matrix\.image\.image \}\}:\$\{\{ needs\.preflight\.outputs\.version \}\}"/)
})

test('docker-release.yml stays keyless: no job or step names the Sentry DSN or upload token, and no build argument holds a secret', () => {
  const docker = loadWorkflow('docker-release.yml')
  const buildArgs = Object.values(docker.jobs)
    .flatMap((job) => job.steps ?? [])
    .filter((step) => step.with && 'build-args' in step.with)
    .map((step) => String(step.with['build-args']))

  assert.deepEqual(placesNaming(docker, sentryCredential), [])
  assert.ok(buildArgs.length > 0, 'docker-release.yml passes build arguments')
  for (const value of buildArgs) assert.doesNotMatch(value, /\bsecrets\./)
})

test('docker-release.yml stays keyless: no step runs the Sentry release script or sentry-cli', () => {
  const { jobs } = loadWorkflow('docker-release.yml')
  const steps = Object.values(jobs).flatMap((job) => job.steps ?? [])

  assert.ok(steps.some((step) => step.run), 'docker-release.yml has steps that run commands')
  for (const step of steps) {
    assert.doesNotMatch(String(step.run ?? ''), runsSentryRelease, step.name)
  }
})
