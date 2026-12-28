import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { loadCiWorkflow } from '../check-ci-matrix.mjs'
import { macosCoverage } from '../ci-macos-coverage.mjs'

const dispatch = {
  GITHUB_API_URL: 'https://api.github.com',
  GITHUB_SERVER_URL: 'https://github.com',
  GITHUB_EVENT_NAME: 'workflow_dispatch',
  GITHUB_REF_TYPE: 'branch',
  GITHUB_REPOSITORY: 'example/project',
  GITHUB_REF_NAME: 'maintenance/standalone',
  GITHUB_SHA: 'a'.repeat(40),
  GH_TOKEN: 'fixture',
}
const success = { status: 'completed', conclusion: 'success' }
const push = {
  ...success,
  id: 123,
  event: 'push',
  repository: { full_name: dispatch.GITHUB_REPOSITORY },
  head_repository: { full_name: dispatch.GITHUB_REPOSITORY },
  path: '.github/workflows/ci.yml',
  head_branch: dispatch.GITHUB_REF_NAME,
  head_sha: dispatch.GITHUB_SHA,
  run_attempt: 2,
}
const job = {
  ...success,
  run_id: push.id,
  run_attempt: push.run_attempt,
  head_sha: push.head_sha,
  head_branch: push.head_branch,
}
const ci = loadCiWorkflow()
const aggregate = { ...job, name: ci.jobs['ci-result'].name }
const hosts = ci.jobs['ps-hosts']
const checks = hosts.steps.filter((step) => /turbo (test|typecheck)\b/.test(step.run))
const mac = {
  ...job,
  name: hosts.name.replace('${{ matrix.leg.group }}', hosts.strategy.matrix.leg[0].group),
  labels: [hosts['runs-on']],
  runner_name: 'hosted Mac',
  steps: checks.map(({ name }) => ({ ...success, name })),
}

function lookup(runs = [push], jobs = [aggregate, mac], total = jobs.length) {
  return macosCoverage(dispatch, async (url) =>
    Response.json(
      url.includes('/workflows/') ? { workflow_runs: runs } : { total_count: total, jobs },
    ),
  )
}

test('only a dispatch on a branch looks up the most recent push for the same commit', async () => {
  for (const change of [
    { GITHUB_EVENT_NAME: 'push' },
    { GITHUB_EVENT_NAME: 'pull_request' },
    { GITHUB_REF_TYPE: 'tag' },
    { GH_TOKEN: '' },
  ]) {
    const requests = []
    assert.equal(
      await macosCoverage({ ...dispatch, ...change }, (url) => requests.push(url)),
      undefined,
    )
    assert.deepEqual(requests, [])
  }
  const requests = []
  const proof = await macosCoverage(dispatch, async (url) => {
    requests.push(url)
    return Response.json(
      requests.length === 1
        ? { workflow_runs: [push] }
        : { jobs: [aggregate, mac], total_count: 2 },
    )
  })
  const api = 'https://api.github.com/repos/example/project/actions'
  assert.deepEqual(requests, [
    `${api}/workflows/ci.yml/runs?event=push&branch=maintenance%2Fstandalone&head_sha=${push.head_sha}&per_page=1`,
    `${api}/runs/123/jobs?filter=latest&per_page=100`,
  ])
  assert.equal(proof, 'https://github.com/example/project/actions/runs/123/attempts/2')
})

test('a missing or untrusted run never permits reuse, even with an older success', async () => {
  assert.equal(await lookup([]), undefined)
  for (const change of [
    { status: 'in_progress' },
    { conclusion: 'failure' },
    { conclusion: 'cancelled' },
    { event: 'pull_request' },
    { path: '.github/workflows/other.yml' },
    { repository: { full_name: 'elsewhere/project' } },
    { head_repository: { full_name: 'elsewhere/project' } },
    { head_branch: 'other' },
    { head_sha: 'b'.repeat(40) },
  ]) {
    assert.equal(await lookup([{ ...push, ...change }, push]), undefined, JSON.stringify(change))
  }
  for (const request of [
    () => {
      throw new Error('offline')
    },
    () => new Response(null, { status: 403 }),
    () => new Response('invalid JSON'),
  ]) {
    assert.equal(await macosCoverage(dispatch, request), undefined)
  }
})

test('both the final check and the actual Mac tests and typechecks must have passed', async () => {
  for (const jobs of [
    [mac],
    [aggregate],
    [{ ...aggregate, conclusion: 'failure' }, mac],
    [aggregate, { ...mac, run_attempt: 1 }],
    [aggregate, { ...mac, run_id: 456 }],
    [aggregate, { ...mac, head_sha: 'b'.repeat(40) }],
    [aggregate, { ...mac, runner_name: null }],
    [aggregate, { ...mac, labels: ['ubuntu-latest'] }],
    [aggregate, { ...mac, steps: mac.steps.slice(1) }],
    [aggregate, { ...mac, steps: [mac.steps[0], { ...mac.steps[1], conclusion: 'skipped' }] }],
    [aggregate, mac, { ...mac, conclusion: 'cancelled' }],
  ]) {
    assert.equal(await lookup([push], jobs), undefined)
  }
  assert.equal(await lookup([push], [aggregate, mac], 101), undefined)
})

test('CI accepts only an intentional Mac skip backed by matching evidence on a branch dispatch', () => {
  const command = ci.jobs['ci-result'].steps[0].run
  const program = command.match(/^node -e '([\s\S]+)'\s*$/)?.[1]
  assert.ok(program)
  function check(result, env = {}, sha = dispatch.GITHUB_SHA, other = 'success') {
    const needs = {
      build: { result: 'success', outputs: { macos_sha: sha } },
      'ps-hosts': { result },
      workspace: { result: other },
    }
    const child = spawnSync(process.execPath, ['-e', program], {
      cwd: tmpdir(),
      env: { ...dispatch, ...env, RESULTS: JSON.stringify(needs) },
    })
    assert.ifError(child.error)
    return child.status
  }
  assert.equal(check('success', {}, ''), 0)
  assert.equal(check('skipped'), 0)
  assert.equal(check('skipped', {}, ''), 1)
  assert.equal(check('skipped', {}, 'another'), 1)
  assert.equal(check('skipped', { GITHUB_EVENT_NAME: 'push' }), 1)
  assert.equal(check('skipped', { GITHUB_EVENT_NAME: 'pull_request' }), 1)
  assert.equal(check('skipped', { GITHUB_REF_TYPE: 'tag' }), 1)
  assert.equal(check('skipped', {}, dispatch.GITHUB_SHA, 'skipped'), 1)
  assert.equal(check('failure'), 1)
  assert.equal(check('cancelled'), 1)
})
