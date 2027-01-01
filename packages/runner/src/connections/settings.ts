import { explain } from '@vostride/protocol/base'
import { Connections, serverForm, type NewConnection } from '@vostride/protocol/grants'
import { privateFile } from '../extensions/private.ts'

type Settings = Connections[number]

// The tools that each project of this person may use. They lie in the home folder, because a build can be anybody's.
const file = privateFile('connections.json', rows => Connections.safeParse(rows).data)

const own = (rows: Connections, project: string): Settings =>
  rows.find(row => row.project === project) ?? { project, connections: [], grants: [] }

export const settings = async (project: string) => own(await file.read(), project)

export async function change<T>(project: string, edit: (settings: Settings) => T) {
  let result: T
  await file.change(project, rows => {
    const row = own(rows, project)
    result = edit(row)
    return [...rows.filter(other => other !== row), ...(row.connections.length || row.grants.length ? [row] : [])]
  })
  return result!
}

// Everything that may be shown. The key and the values of the variables stay in the file.
export async function configured(project: string) {
  const { connections, grants } = await settings(project)
  return {
    connections: connections.map(connection => {
      const { id, name } = connection
      if ('image' in connection) return { id, name, image: connection.image, args: connection.args, variables: Object.keys(connection.environment) }
      return { id, name, endpoint: connection.endpoint, hasKey: connection.key !== undefined }
    }),
    grants,
  }
}

// With its key, only for whoever opens this connection.
export async function privateConnection(project: string, name: string) {
  const found = (await settings(project)).connections.find(connection => connection.name === name)
  if (!found) throw new Error(`This project has no connection “${name}”.`)
  return found
}

// A grant was given for this very server and key, so it goes with them.
function drop(settings: Settings, name: string) {
  const gone = new Set(settings.grants.filter(({ grant }) => 'connection' in grant && grant.connection === name))
  settings.connections = settings.connections.filter(connection => connection.name !== name)
  settings.grants = settings.grants.filter(grant => !gone.has(grant))
  return Array.from(gone, ({ id }) => id)
}

export async function addConnection(project: string, input: NewConnection) {
  // One way to write an address, so it shows exactly where the key goes.
  const written = 'endpoint' in input ? { ...input, endpoint: URL.parse(input.endpoint)?.href ?? input.endpoint } : input
  const { data, error } = serverForm(input).safeParse(written)
  if (!data) throw new Error(explain(error))
  const id = crypto.randomUUID()
  const revoked = await change(project, settings => {
    const gone = drop(settings, data.name)
    settings.connections.push({ id, ...data })
    return gone
  })
  return { id, revoked }
}

export async function removeConnection(project: string, name: string) {
  return await change(project, settings => {
    if (!settings.connections.some(connection => connection.name === name)) throw new Error(`This project has no connection “${name}”.`)
    return { revoked: drop(settings, name) }
  })
}
