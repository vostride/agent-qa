import type { JsonSchemaType } from '@modelcontextprotocol/client'
import { addFormats, Ajv, AjvJsonSchemaValidator } from '@modelcontextprotocol/client/validators/ajv'
import { Ajv2019 } from 'ajv/dist/2019.js'
import { Ajv2020 } from 'ajv/dist/2020.js'
import draft6 from 'ajv/dist/refs/json-schema-draft-06.json' with { type: 'json' }
import { Problem } from './problem.ts'

// The SDK's default engines print field names on stderr and reuse a schema by $id.
// A new list can change the definition without changing its $id.
const options = {
  strict: false, strictNumbers: true, logger: false, ownProperties: true, addUsedSchema: false, code: { regExp: pattern() },
} as const

// Some servers escape punctuation such as “\-” or “\_”. Dropping the u flag would change the meaning of “\p{L}”.
function pattern() {
  const regExp = (source: string, flags: string) => {
    const escaped = source.replaceAll(/\\([^a-zA-Z0-9])/gu, (_, sign: string) => RegExp.escape(sign))
    return new RegExp(escaped, flags)
  }
  return Object.assign(regExp, { code: 'new RegExp' })
}

export const schemas = {
  getValidator<T>(schema: JsonSchemaType) {
    if ('$async' in schema && schema.$async) throw new Error('An MCP schema must be synchronous.')
    const dialect = schema.$schema?.replace(/^http:/, 'https:').replace(/#$/, '')
    const older = dialect === 'https://json-schema.org/draft-07/schema' || dialect === 'https://json-schema.org/draft-06/schema'
    const engine = older ? new Ajv(options).addMetaSchema(draft6)
      : dialect === 'https://json-schema.org/draft/2019-09/schema' ? new Ajv2019(options) : new Ajv2020(options)
    addFormats(engine)
    // The SDK accepts both spellings. Ajv registers each meta-schema under just one.
    const canonical = older ? dialect.replace(/^https:/, 'http:') : dialect
    try {
      return new AjvJsonSchemaValidator(engine).getValidator<T>(canonical ? { ...schema, $schema: canonical } : schema)
    } catch {
      throw new Problem('Its schema is not valid in a supported dialect.')
    }
  },
}
