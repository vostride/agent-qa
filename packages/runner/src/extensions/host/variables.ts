import { place } from './explain.ts'

// The variables of the app are only there in a test. While the extension loads, a value would be missing without a word.
export function withoutVariables() {
  const variables = process.env
  let over = false
  process.env = new Proxy(variables, {
    get(all, name: string) {
      // The third line of the stack is whoever reads it. Node and packages look for many that needn't be there.
      const reader = over || name in all ? undefined : place(new Error().stack?.split('\n')[2])
      if (reader) throw new Error(`process.env.${name} is only there in a handler, such as test_start or execute`)
      return all[name]
    },
    set: (all, name: string, value) => Reflect.set(all, name, value),
  })
  return {
    [Symbol.dispose]() {
      over = true
      process.env = variables
    },
  }
}
