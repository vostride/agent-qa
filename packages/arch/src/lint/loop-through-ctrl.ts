// The loop reaches a platform adapter only through the ctrl session, so no file in the loop's
// import closure names the adapter entry, not even for a type. Test files are outside the rule
// because the loader reads non-test sources only.

import { resumePathClosureOf, resumePathModules } from './resume-path-model-free.js'
import type { ResumePathClosure, ResumePathModule } from './resume-path-model-free.js'

export const LOOP_THROUGH_CTRL_PACKAGE_DIR = 'packages/runner'
export const LOOP_THROUGH_CTRL_SELF_PACKAGE_NAME = '@vostride/agent-qa-runner'
export const LOOP_THROUGH_CTRL_LOOP_DIR = `${LOOP_THROUGH_CTRL_PACKAGE_DIR}/src/loop`
export const LOOP_THROUGH_CTRL_FORBIDDEN_SPECIFIER = '@vostride/agent-qa-ctrl/adapter'

const RULE = 'loop-through-ctrl'

const normalizeRepoPath = (file: string): string => file.replaceAll('\\', '/')

export function loopThroughCtrlModules(repoRoot: string): ResumePathModule[] {
  return resumePathModules(LOOP_THROUGH_CTRL_PACKAGE_DIR, repoRoot)
}

function loopEntries(modules: readonly ResumePathModule[]): string[] {
  return modules
    .map((module) => normalizeRepoPath(module.file))
    .filter((file) => file.startsWith(`${LOOP_THROUGH_CTRL_LOOP_DIR}/`))
}

export function loopThroughCtrlClosureOf(modules: readonly ResumePathModule[]): ResumePathClosure {
  return resumePathClosureOf(
    modules,
    loopEntries(modules),
    LOOP_THROUGH_CTRL_PACKAGE_DIR,
    LOOP_THROUGH_CTRL_SELF_PACKAGE_NAME,
  )
}

export function findLoopThroughCtrlOffenders(modules: readonly ResumePathModule[]): string[] {
  const offenders: string[] = []
  const entries = new Set(loopEntries(modules))
  const closure = loopThroughCtrlClosureOf(modules)
  const byFile = new Map(modules.map((module) => [normalizeRepoPath(module.file), module]))

  if (entries.size === 0) {
    offenders.push(
      `${RULE}: no file under ${LOOP_THROUGH_CTRL_LOOP_DIR} was scanned,` +
        ' so the rule checked nothing',
    )
  } else if (closure.files.every((file) => entries.has(file))) {
    offenders.push(
      `${RULE}: the closure of ${LOOP_THROUGH_CTRL_LOOP_DIR} reaches no file outside it,` +
        ' so the walk is not following imports',
    )
  }

  for (const { from, hit } of closure.unresolved) {
    offenders.push(
      `${RULE}: ${from}:${hit.line} imports ${hit.specifier}, which could not be resolved` +
        ` inside ${LOOP_THROUGH_CTRL_PACKAGE_DIR}, so part of the closure was not read`,
    )
  }

  for (const file of closure.files) {
    for (const hit of byFile.get(file)!.specifiers) {
      if (hit.specifier !== LOOP_THROUGH_CTRL_FORBIDDEN_SPECIFIER) continue
      offenders.push(
        `${RULE}: ${file}:${hit.line} names ${hit.specifier}` +
          ` (reached from ${closure.reachedFrom.get(file) ?? file});` +
          ' the loop reaches a platform adapter only through the ctrl session',
      )
    }
  }

  return offenders
}
