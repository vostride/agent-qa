import { readFile, realpath } from 'node:fs/promises'
import { isBuiltin } from 'node:module'
import { sep } from 'node:path'
import { build, type BuildFailure, type Plugin } from 'esbuild'

// Never bundle the app's packages or code from elsewhere on the computer.
function local(folder: string): Plugin {
  const inside = (path: string) => path.startsWith(folder + sep)
  const refuse = (text: string) => ({ errors: [{ text }] })
  const outside = refuse('Keep the extension and its imports inside .vostride/')
  const again = {}
  return {
    name: 'extension',
    setup(builder) {
      builder.onResolve({ filter: /.*/ }, async ({ path, pluginData, ...from }) => {
        if (pluginData === again) return
        if (isBuiltin(path)) return { external: true }
        if (path.startsWith('node:')) return refuse(`Node has no module “${path}”`)
        if (from.kind !== 'entry-point' && !/^\.\.?(?:\/|$)/.test(path)) {
          return refuse(`“${path}” is neither a module of Node nor a file inside .vostride/`)
        }
        // This follows links. Returning only the path keeps a package.json of the app from leaving out an import.
        const { errors, path: found } = await builder.resolve(path, { ...from, pluginData: again })
        if (errors.length) return { errors }
        return inside(found) ? { path: found } : outside
      })
      // An import with a variable in its path doesn't ask above.
      builder.onLoad({ filter: /.*/ }, async ({ path }) => {
        if (!inside(await realpath(path))) return outside
      })
    },
  }
}

// A helper can come first. Look for the function that takes the registration API, or the call itself.
function registrationLine(source: string) {
  const call = /\b(\w+)\.(?:register[A-Z]\w*\s*\(|on\s*\(\s*['"](?:test_start|run_end)['"])/.exec(source)
  const lines = source.slice(0, call?.index).split(/\r\n?|\n/)
  if (!call) return Math.max(1, lines.findIndex(text => /^\s*(?:async\s+)?function\b/.test(text)) + 1)
  const line = lines.findLastIndex(text => /^\s*(?:async\s+)?function\s+\w+\s*\(\s*(\w+)/.exec(text)?.[1] === call[1])
  return line < 0 ? lines.length : line + 1
}

// One file out of an extension and its helpers, so that it runs without the rest of its folder. Only an extension,
// which has a folder, keeps the names of its files. An error shows them, and a line of ours would help nobody.
export async function bundle(file: string, folder?: string) {
  const root = folder && await realpath(folder)
  try {
    const { outputFiles, metafile } = await build({
      entryPoints: [file], bundle: true, platform: 'node', format: 'esm', target: 'node22', write: false, logLevel: 'silent', tsconfigRaw: '{}',
      ...(root && {
        absWorkingDir: root, plugins: [local(root)], sourcemap: 'inline', sourcesContent: false, metafile: true,
        // Older code asks for modules of Node with require, and an ES module has none.
        banner: { js: "import { createRequire as $require } from 'node:module'; const require = $require(import.meta.url);" },
      }),
    })
    // Without an export, esbuild can remove the entire function, including its source map.
    const entry = metafile && Object.values(metafile.outputs)[0]
    if (entry?.entryPoint && !entry.exports.length) {
      const line = registrationLine(await readFile(file, 'utf8'))
      const name = entry.entryPoint.replace(/^extensions\//, '')
      throw new Error(`It exports no function. Write: export default function (vostride) { … } (${name}:${line})`)
    }
    return outputFiles[0]!.text
  } catch (error) {
    const { errors } = error as BuildFailure
    if (!errors) throw error
    throw new Error(errors.map(({ text, location, notes }) => {
      const hint = notes.find(note => note.text.startsWith('Did you mean'))?.text
      const place = location && ` (${location.file.replace(/^extensions\//, '')}:${location.line})`
      return text + (hint ? '. ' + hint : '') + (place ?? '')
    }).join('\n'), { cause: error })
  }
}
