import { Name } from '@vostride/protocol/extension'
import { address } from './address.ts'
import { privateFile } from './private.ts'

type Request = { project: string; extension: string; key: string; origin: string }
type Saved = Request & { value: string }
type Result = { value: string; from: 'home' | 'ci' } | { problem: string }

const badName = 'Use lowercase letters and digits, with single hyphens between them, for extension and key names.'

const name = (value: unknown) => Name.safeParse(value).success

function valid(value: string) {
  return typeof value === 'string' && !!value.trim() && !/\p{Cc}/u.test(value)
}

function same(a: Request, b: Request) {
  return a.project === b.project && a.extension === b.extension && a.key === b.key
}

const keys = privateFile('keys.json', (rows): Saved[] | undefined => {
  if (Array.isArray(rows) && rows.every(row => typeof row?.project === 'string' &&
      name(row.extension) && name(row.key) && address(row.origin).origin === row.origin && valid(row.value))) return rows
})

export async function readKey(request: Request): Promise<Result> {
  const { extension, key } = request
  if (!name(extension) || !name(key)) return { problem: badName }
  let requested
  try {
    requested = address(request.origin)
  } catch {
    return { problem: 'The key needs a valid HTTP or HTTPS address.' }
  }
  const { origin, shown } = requested
  // No name has two hyphens in a row, so two underscores only stand between them. Keep team-chat/bot distinct from team/chat-bot.
  const variable = `VOSTRIDE_${extension}__${key}`.toUpperCase().replaceAll('-', '_')
  const input = process.env[variable]
  if (input !== undefined) {
    const parts = /^(\S+) +(\S+)$/.exec(input)
    const problem = `Give ${variable} the address and then the key, separated by a space.`
    if (!parts || !valid(parts[2]!)) return { problem }
    try {
      if (address(parts[1]!).origin !== origin) {
        return { problem: `${variable} is for a different address. Check it before sending a key to ${shown}.` }
      }
    } catch {
      return { problem }
    }
    return { value: parts[2]!, from: 'ci' }
  }

  let known
  try {
    known = (await keys.read()).find(row => same(row, request))
  } catch (error) {
    return { problem: (error as Error).message }
  }
  const command = `pnpm extension key ${extension}`
  if (!known) return { problem: `No key “${key}” for ${shown}. Enter it with ${command}, or in CI set ${variable} to the address and the key.` }
  if (known.origin !== origin) {
    return { problem: `The key “${key}” is for ${address(known.origin).shown}. To approve ${shown}, enter it again with ${command}.` }
  }
  return { value: known.value, from: 'home' }
}

export async function saveKey({ project, extension, key, origin, value }: Saved) {
  if (!name(extension) || !name(key)) throw new Error(badName)
  if (!valid(value)) throw new Error('Give a nonempty key on one line.')
  const entry = { project, extension, key, origin: address(origin).origin, value }
  await keys.change(project, rows => [...rows.filter(row => !same(row, entry)), entry])
}
