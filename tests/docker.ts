import { checkDocker, findImage } from '../packages/runner/src/rooms/docker.ts'

// Once and before all tests, because on a new computer the download takes longer than any of them may
export default async function setup() {
  const { signal } = new AbortController()
  await checkDocker(signal)
  await Promise.all([
    'node:24',
    'node:26',
    'node:26-slim',
  ].map(image => findImage(image, signal, console.log)))
}
