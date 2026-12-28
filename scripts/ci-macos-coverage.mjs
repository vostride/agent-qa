import { appendFileSync } from 'node:fs'

const passed = (entry) => entry.status === 'completed' && entry.conclusion === 'success'

// Only trust push CI, which always runs on a Mac. Never search past a failed or pending run,
// and never take a job from a different attempt as proof of what passed.
export async function macosCoverage(env, request = fetch) {
  const { GITHUB_REPOSITORY: repo, GITHUB_REF_NAME: branch, GITHUB_SHA: sha } = env
  if (env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || env.GITHUB_REF_TYPE !== 'branch') return
  if (!repo || !branch || !sha || !env.GH_TOKEN) return

  const api = `${env.GITHUB_API_URL}/repos/${repo}/actions`
  const read = async (path) => {
    const response = await request(api + path, {
      headers: { Authorization: `Bearer ${env.GH_TOKEN}` },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) throw new Error('CI lookup unavailable')
    return response.json()
  }

  try {
    const query = new URLSearchParams({ event: 'push', branch, head_sha: sha, per_page: '1' })
    const { workflow_runs } = await read(`/workflows/ci.yml/runs?${query}`)
    const run = workflow_runs[0]
    if (
      !run ||
      !passed(run) ||
      run.event !== 'push' ||
      run.path !== '.github/workflows/ci.yml' ||
      run.repository?.full_name !== repo ||
      run.head_repository?.full_name !== repo ||
      run.head_sha !== sha ||
      run.head_branch !== branch ||
      !Number.isSafeInteger(run.id) ||
      !Number.isSafeInteger(run.run_attempt)
    )
      return

    const { jobs, total_count } = await read(`/runs/${run.id}/jobs?filter=latest&per_page=100`)
    if (jobs.length !== total_count) return
    const macs = jobs.filter((job) => job.name.startsWith('ps-host legs (macos, '))
    const matching = (job) =>
      passed(job) &&
      job.head_sha === sha &&
      job.head_branch === branch &&
      job.run_id === run.id &&
      job.run_attempt === run.run_attempt
    if (!jobs.some((job) => job.name === 'CI result' && matching(job))) return
    if (!macs.length) return
    for (const job of macs) {
      if (
        !matching(job) ||
        !job.runner_name ||
        !job.labels.some((label) => label.startsWith('macos-'))
      )
        return
      for (const name of [
        'Test daemon and lease packages',
        'Typecheck daemon and lease packages',
      ]) {
        if (!job.steps.some((step) => step.name === name && passed(step))) return
      }
    }
    return `${env.GITHUB_SERVER_URL}/${repo}/actions/runs/${run.id}/attempts/${run.run_attempt}`
  } catch {
    // A missing, inaccessible or malformed record is a cache miss. Run on macOS as usual.
    return
  }
}

if (import.meta.main) {
  const proof = await macosCoverage(process.env)
  if (proof) {
    console.log(`macOS tests and typechecks already passed on this push: ${proof}`)
    appendFileSync(process.env.GITHUB_OUTPUT, `sha=${process.env.GITHUB_SHA}\n`)
  } else {
    console.log('Scheduling macOS tests and typechecks.')
  }
}
