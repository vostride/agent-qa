import { expectTypeOf, test } from 'vitest'
import type { Case, CaseStep } from '@vostride/sdk'
import type { Check, Read, Step } from '../packages/protocol/src/cases.ts'

// The fields of each form, whatever its type is made of. Any value can be a body until it is sent.
type Fields<T, Left extends string = never> = T extends object ? T extends unknown[] ? T : {
  [Key in keyof T as T[Key] extends undefined ? never : Exclude<Key, Left>]: Key extends 'body' ? unknown : Fields<T[Key]>
} : T

test('an extension writes a case with exactly the fields of check.json', () => {
  // A misspelled type in the SDK would turn every step into any, and that equals everything.
  expectTypeOf<CaseStep>().not.toBeAny()
  expectTypeOf<Case['steps']>().toEqualTypeOf<CaseStep[]>()
  expectTypeOf<Fields<CaseStep>>().toEqualTypeOf<Fields<Step>>()
  expectTypeOf<Fields<Case['readings'][string]>>().toEqualTypeOf<Fields<Read>>()
  // vostride gives each check its ID, and only a session can replace one.
  expectTypeOf<Fields<Case['checks'][number]>>().toEqualTypeOf<Fields<Check, 'id' | 'replaces'>>()
})
