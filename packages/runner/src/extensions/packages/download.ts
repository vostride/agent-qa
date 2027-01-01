// This is the only program sent into the download container. Input, including the
// registry sign-ins, arrives on the pipe of docker exec and never in its arguments.
import { cp, rm } from 'node:fs/promises'
import { json } from 'node:stream/consumers'
import { gitFolder, type repository } from './git.ts'
import { install, type Install } from './npm.ts'

type Job = { git: ReturnType<typeof repository> } | { npm: Install }

async function download(job: Job) {
  const output = '/var/tmp/out'
  await rm(output, { recursive: true, force: true })
  const signal = AbortSignal.timeout(600_000)
  if ('git' in job) return { source: await gitFolder(job.git, output, false, signal) }
  const result = await install(job.npm, '/tmp/install', signal)
  await cp('/tmp/install', output, { recursive: true })
  return result
}

try {
  const result = await download(await json(process.stdin) as Job)
  process.stdout.write(JSON.stringify(result))
} catch (error) {
  // System and parse errors can quote private data. Only our own explanations leave here.
  const problem = Error.isError(error) && !('code' in error) && error.name === 'Error' && error.message
  process.stdout.write(JSON.stringify({ problem: problem || 'The package download could not finish.' }))
}
