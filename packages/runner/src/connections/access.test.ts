import { cp, mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { press } from '../../../../tests/connections/project.ts'
import { revision } from '../extensions/git.ts'
import { accessFor, rememberBase, type Invocation } from './access.ts'
import { addConnection, configured } from './settings.ts'

const endpoint = 'https://work.example.com/Press/mcp'
const started = (folder: string) => ({ folder, principal: 'robin', audience: 'private' }) satisfies Invocation

test('the worktrees of a repository share their project, and nothing else gets it', async () => {
  await using made = await press()
  const { path, shop, feature, clone, project, commit } = made
  await addConnection(project, { name: 'work', endpoint })
  for (const folder of [shop, feature]) {
    expect(await accessFor(started(folder), { folder: shop, commit }, { folder: feature, commit, branch: 'edits' })).toEqual({
      ...started(folder), project, base: { folder: shop, commit }, head: { folder: feature, commit, branch: 'edits' }, outside: undefined, notice: undefined,
    })
  }

  // The checks of somebody else can name any folder, and a folder can claim to be a checkout of any repository.
  const upload = join(path, 'upload')
  await mkdir(upload)
  const claimed = join(path, 'claimed')
  await mkdir(claimed)
  await writeFile(join(claimed, '.git'), `gitdir: ${project}\n`)
  const linked = join(shop, 'latest')
  await symlink(clone, linked)
  for (const folder of [clone, upload, claimed, linked]) {
    const access = await accessFor(started(shop), { folder: shop, commit }, { folder, commit, branch: 'main', hash: 'a'.repeat(64) })
    expect(access, folder).toMatchObject({ project, outside: expect.stringContaining('does not belong to the project') })
    // It may also lie about its commit and its branch.
    expect(access.head, folder).toEqual({ folder, hash: 'a'.repeat(64) })
    const old = await accessFor(started(shop), { folder, commit }, { folder: shop, commit, branch: 'main' })
    expect(old, folder).toMatchObject({ base: { folder }, outside: expect.stringContaining('The old build does not belong to this project') })
    expect(old.base).not.toHaveProperty('commit', commit)
  }
})

test('a check started elsewhere gets no access and is told where to start', async () => {
  await using made = await press()
  const { path, shop, feature, clone, project } = made
  const file = join(path, 'downloads')
  await mkdir(file)
  const before = await accessFor(started(file), { folder: shop }, { folder: feature })
  expect(before).toMatchObject({ project: file, outside: expect.stringContaining('does not belong'), notice: undefined })
  await addConnection(project, { name: 'work', endpoint })
  for (const folder of [file, clone]) {
    const access = await accessFor(started(folder), { folder: shop }, { folder: feature })
    expect(access.project).not.toBe(project)
    expect(access.notice).toContain('start the check from ' + feature)
    expect(await configured(access.project)).toEqual({ connections: [], grants: [] })
  }
})

test('a repair knows the saved base of an earlier check by its content', async () => {
  await using made = await press()
  const { path, shop, feature, project } = made
  const saved = join(path, 'runs', 'before')
  await cp(join(shop, 'server.mjs'), join(saved, 'server.mjs'))
  const hash = 'b'.repeat(64)
  const check = (base: string) => accessFor(started(feature), { folder: saved, hash: base }, { folder: feature })
  expect((await check(hash)).outside).toContain('no earlier check of it used it. A worktree of its repository does, a copy')
  // Neither a foreign base nor a check of a foreign build makes it known.
  await rememberBase(await check(hash))
  await rememberBase(await accessFor(started(feature), { folder: shop, hash }, { folder: saved }))
  expect((await check(hash)).outside).toBeTruthy()

  await rememberBase(await accessFor(started(feature), { folder: shop, hash }, { folder: feature }))
  expect((await check(hash)).outside).toBeUndefined()
  expect((await check('c'.repeat(64))).outside).toBeTruthy()
  const elsewhere = await accessFor(started(made.clone), { folder: saved, hash }, { folder: made.clone })
  expect(elsewhere).toMatchObject({ outside: expect.stringContaining('no earlier check of it used it') })
  expect(elsewhere.project).not.toBe(project)
  await writeFile(join(made.home, '.vostride', 'bases.json'), '{')
  await expect(check(hash)).rejects.toThrow('Cannot read ~/.vostride/bases.json')
})

const pull = (head: string | null, base = 'press/shop') => ({
  pull_request: { head: { repo: head && { full_name: head } }, base: { repo: { full_name: base } } }, repository: { full_name: base },
})
const after = (event: string, head = 'press/shop') => ({
  workflow_run: { event, head_repository: { full_name: head } }, repository: { full_name: 'press/shop' },
})
test('in CI a pull request is from a fork unless its event names one repository for both sides', async () => {
  await using made = await press()
  const { path, shop, feature, commit } = made
  const file = join(path, 'event.json')
  // Git knows the commit either way, because somebody has fetched it.
  expect(await revision(feature)).toMatchObject({ commit })
  const jobs: [string, Record<string, string>, object | undefined, boolean][] = [
    ['a push', { GITHUB_EVENT_NAME: 'push' }, {}, false],
    ['a branch of the team', { GITHUB_EVENT_NAME: 'pull_request' }, pull('press/shop'), false],
    ['a fork', { GITHUB_EVENT_NAME: 'pull_request' }, pull('stranger/shop'), true],
    ['a fork in a job with the rights of the team', { GITHUB_EVENT_NAME: 'pull_request_target' }, pull('stranger/shop'), true],
    ['a fork that is gone', { GITHUB_EVENT_NAME: 'pull_request' }, pull(null), true],
    ['an event without names', { GITHUB_EVENT_NAME: 'pull_request' }, { pull_request: { head: { repo: {} }, base: { repo: {} } } }, true],
    ['a comment below a pull request', { GITHUB_EVENT_NAME: 'issue_comment' }, { issue: { pull_request: {} } }, true],
    ['a job after one of the team', { GITHUB_EVENT_NAME: 'workflow_run' }, after('push'), false],
    ['a job after one of a fork', { GITHUB_EVENT_NAME: 'workflow_run' }, after('pull_request', 'stranger/shop'), true],
    ['a job after a pull request of the team', { GITHUB_EVENT_NAME: 'workflow_run' }, after('pull_request'), false],
    ['a job after a comment, which can be below any pull request', { GITHUB_EVENT_NAME: 'workflow_run' }, after('issue_comment'), true],
    ['an event that nobody can read', { GITHUB_EVENT_NAME: 'pull_request' }, undefined, true],
    ['only the pull request ref', { GITHUB_REF: 'refs/pull/7/head' }, undefined, true],
    ['only the proposed branch', { GITHUB_HEAD_REF: 'topic' }, undefined, true],
    ['a merge request of the team', { CI_MERGE_REQUEST_IID: '7', CI_MERGE_REQUEST_PROJECT_ID: '12', CI_MERGE_REQUEST_SOURCE_PROJECT_ID: '12' }, undefined, false],
    ['a merge request of a fork', { CI_MERGE_REQUEST_IID: '7', CI_MERGE_REQUEST_PROJECT_ID: '12', CI_MERGE_REQUEST_SOURCE_PROJECT_ID: '13' }, undefined, true],
    ['a merge request without its source', { CI_MERGE_REQUEST_IID: '7', CI_MERGE_REQUEST_PROJECT_ID: '12' }, undefined, true],
    ['only the kind of pipeline', { CI_PIPELINE_SOURCE: 'merge_request_event' }, undefined, true],
    ['a branch with an open merge request', { CI_COMMIT_BRANCH: 'edits', CI_OPEN_MERGE_REQUESTS: 'press/shop!7' }, undefined, false],
    ['a pull request on another service', { CI: 'true', BITBUCKET_PR_ID: '7' }, undefined, true],
    ['a pull request on a third service', { CI: 'true', CIRCLE_PULL_REQUEST: 'https://git.example.com/press/shop/pull/7' }, undefined, true],
    ['a branch on another service', { CI: 'true', BUILDKITE_PULL_REQUEST: 'false' }, undefined, false],
    ['a branch on a service that writes it large', { SYSTEM_PULLREQUEST_ISFORK: 'False', BITBUCKET_PR_ID: '' }, undefined, false],
    ['a branch with the key of an extension', { CI: 'true', VOSTRIDE_PR_COMMENT__TOKEN: 'chat.example.com made-up' }, undefined, false],
    ['a pull request on Jenkins', { CHANGE_ID: '7' }, undefined, true],
    ['a pull request with an older plugin of Jenkins', { ghprbPullId: '7' }, undefined, true],
    ['a merge request with the GitLab plugin of Jenkins', { gitlabMergeRequestIid: '7', gitlabMergeRequestLastCommit: commit }, undefined, true],
    ['a push with the GitLab plugin of Jenkins', { gitlabMergeRequestIid: '', gitlabMergeRequestLastCommit: commit }, undefined, false],
    ['a pull request on Bamboo', { bamboo_repository_pr_key: '7' }, undefined, true],
    ['a pull request on Prow', { JOB_TYPE: 'presubmit', PULL_NUMBER: '7' }, undefined, true],
    ['a pull request on CodeBuild', { CODEBUILD_WEBHOOK_TRIGGER: 'pr/7' }, undefined, true],
    ['a branch on CodeBuild', { CODEBUILD_WEBHOOK_TRIGGER: 'branch/edits' }, undefined, false],
  ]
  for (const [name, variables, event, fork] of jobs) {
    for (const [variable, value] of Object.entries(variables)) vi.stubEnv(variable, value)
    vi.stubEnv('GITHUB_EVENT_PATH', file)
    await writeFile(file, event ? JSON.stringify(event) : '{')
    const access = await accessFor(started(feature), { folder: shop, commit }, { folder: feature, commit })
    expect.soft(access, name).toMatchObject({ head: { commit }, outside: fork ? expect.stringMatching(/may come from a fork\. \w+ is set/) : undefined })
    for (const variable of Object.keys(variables)) vi.stubEnv(variable, undefined)
  }
})

test('a host names its project itself and has to approve the builds', async () => {
  await using made = await press()
  const { shop, feature, clone, project } = made
  const host = { project: 'press-shop', approved: true, caseUrl: () => 'https://check.example.com/7', canRead: () => Promise.resolve(true) }
  await addConnection(host.project, { name: 'work', endpoint })
  const job = { ...started(clone), audience: 'public' as const, host }
  const access = await accessFor(job, { folder: clone }, { folder: clone })
  expect(access).toMatchObject({ project: 'press-shop', audience: 'public', outside: undefined })
  expect(access.host).toBe(host)
  expect((await configured(access.project)).connections).toHaveLength(1)
  // Its environment is not the one of the person who asked.
  vi.stubEnv('GITHUB_EVENT_NAME', 'push')
  const upload = { ...job, host: { ...host, approved: false } }
  expect((await accessFor(upload, { folder: clone }, { folder: clone })).outside).toBe('Nobody in this project has approved these builds.')
  expect((await accessFor(job, { folder: shop }, { folder: feature })).outside).toContain('does not belong')
  const { host: _, ...own } = job
  expect((await accessFor(own, { folder: shop }, { folder: shop })).project).not.toBe(project)
})

test('a build that holds the home folder is never copied, once there are keys', async () => {
  await using made = await press()
  const { path, home, shop, project } = made
  expect((await accessFor(started(shop), { folder: path }, { folder: shop })).outside).toBeTruthy()
  await addConnection(project, { name: 'work', endpoint })
  for (const folder of [path, home]) {
    await expect(accessFor(started(shop), { folder }, { folder: shop })).rejects.toThrow(folder + ' also holds ~/.vostride')
    await expect(accessFor(started(shop), { folder: shop }, { folder })).rejects.toThrow('Check a folder without it')
  }
  const own = join(home, '.vostride')
  await mkdir(join(own, 'tickets'))
  for (const folder of [own, join(own, 'tickets')]) {
    await expect(accessFor(started(shop), { folder }, { folder: shop })).rejects.toThrow('with your keys')
  }
})
