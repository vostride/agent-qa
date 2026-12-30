import { challenge, replacement } from './challenge.ts'
import { serveSession } from './channel.ts'
import { reviewCoverage } from './coverage.ts'
import { discover } from './discover.ts'

await serveSession((job, context) => {
  switch (job.mode) {
    case 'challenge': return challenge(job, context)
    case 'coverage': return reviewCoverage(job, context)
    case 'discover': return discover(job, context)
    case 'replacement': return replacement(job, context)
  }
})
