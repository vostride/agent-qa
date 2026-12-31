import { realpath } from 'node:fs/promises'
import { isBuiltin } from 'node:module'
import { basename, resolve, sep } from 'node:path'
import { build, type BuildFailure, type Plugin } from 'esbuild'

// Never bundle the app's packages or code from elsewhere on the computer.
function local(folder: string): Plugin {
  const inside = (path: string) => path.startsWith(folder + sep)
  const outside = { errors: [{ text: 'Keep the extension and its imports inside .vostride/.' }] }
  return {
    name: 'extension',
    setup(builder) {
      builder.onResolve({ filter: /.*/ }, ({ kind, path, resolveDir }) => {
        if (isBuiltin(path)) return { external: true }
        if (kind !== 'entry-point' && !path.startsWith('./') && !path.startsWith('../')) return outside
        if (!inside(resolve(resolveDir, path))) return outside
      })
      builder.onLoad({ filter: /.*/ }, async ({ path }) => {
        if (!inside(await realpath(path))) return outside
      })
    },
  }
}

// One file out of an extension and its helpers, so that it runs without the rest of its folder. Only an extension,
// which has a folder, keeps the names of its files. An error shows them, and a line of ours would help nobody.
export async function bundle(file: string, folder?: string) {
  try {
    const { outputFiles } = await build({
      entryPoints: [file], bundle: true, platform: 'node', format: 'esm', target: 'node22', write: false,
      absWorkingDir: folder, plugins: folder ? [local(folder)] : [],
      sourcemap: folder ? 'inline' : false, sourcesContent: false, logLevel: 'silent', tsconfigRaw: '{}',
    })
    return outputFiles[0]!.text
  } catch (error) {
    const { errors } = error as BuildFailure
    if (!errors) throw error
    throw new Error(errors.map(({ text, location }) => text + (location ? ` (${basename(location.file)}:${location.line})` : '')).join('\n'), { cause: error })
  }
}
