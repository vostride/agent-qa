import type { Recipe } from '@vostride/protocol/base'
import { dataFolder } from './rooms/data.ts'

export type Addresses = Map<string, { host: string, port: number }>

// Also finds a name that no extension can have, so that somebody hears of it.
const place = /\{([\w-]+)\.(host|port)\}/g

// Puts in {port}, {data} and the address of an extension, such as {webhooks.host}.
export function fill(text: string, extensions?: Addresses) {
  return text.replaceAll('{port}', '8080').replaceAll('{data}', dataFolder)
    .replaceAll(place, (token, name, part: 'host' | 'port') => String(extensions?.get(name)?.[part] ?? token))
}

// The extensions that the recipe leads the app to.
export function named({ start, environment, ready }: Recipe) {
  const names = new Set<string>()
  for (const text of [...start, ...Object.values(environment), ready]) {
    for (const [, name] of text.matchAll(place)) names.add(name!)
  }
  return names
}
