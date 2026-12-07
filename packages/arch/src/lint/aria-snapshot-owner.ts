// Only the web observation module takes an aria snapshot. A snapshot taken anywhere else, in
// another mode, empties Playwright's ref map between the check before an action and the action.
// Every workspace member's non-test sources are read as text, and comment lines are skipped.

import { readFileSync } from 'node:fs'
import { relative } from 'node:path'

import { isFullLineComment, sourceFilesFor } from './extract-specifiers.js'
import { workspaceMemberDirs } from './workspace-members.js'

export const ARIA_SNAPSHOT_OWNER_FILE = 'packages/web/src/observation.ts'

// This file is scanned too, so the API's name is never written here in one piece.
const SNAPSHOT_API = 'aria' + 'Snapshot'

const RULE = 'aria-snapshot-owner'

interface AriaSnapshotHit {
  file: string
  line: number
}

export interface AriaSnapshotOwnerScan {
  filesRead: number
  hits: AriaSnapshotHit[]
}

export function scanAriaSnapshotOwner(repoRoot: string): AriaSnapshotOwnerScan {
  let filesRead = 0
  const hits: AriaSnapshotHit[] = []
  for (const packageDir of workspaceMemberDirs(repoRoot)) {
    for (const absFile of sourceFilesFor(packageDir, repoRoot)) {
      filesRead += 1
      const file = relative(repoRoot, absFile).replaceAll('\\', '/')
      readFileSync(absFile, 'utf8')
        .split('\n')
        .forEach((text, index) => {
          if (text.includes(SNAPSHOT_API) && !isFullLineComment(text)) {
            hits.push({ file, line: index + 1 })
          }
        })
    }
  }
  return { filesRead, hits }
}

export function findAriaSnapshotOwnerOffenders(scan: AriaSnapshotOwnerScan): string[] {
  if (scan.filesRead === 0) {
    return [`${RULE}: no source file was scanned, so the rule checked nothing`]
  }

  const offenders: string[] = []
  if (!scan.hits.some((hit) => hit.file === ARIA_SNAPSHOT_OWNER_FILE)) {
    offenders.push(
      `${RULE}: ${ARIA_SNAPSHOT_OWNER_FILE} does not name the aria snapshot API,` +
        ' so the rule checked nothing',
    )
  }
  for (const hit of scan.hits) {
    if (hit.file === ARIA_SNAPSHOT_OWNER_FILE) continue
    offenders.push(
      `${RULE}: ${hit.file}:${hit.line} names the aria snapshot API;` +
        ` only ${ARIA_SNAPSHOT_OWNER_FILE} takes an aria snapshot`,
    )
  }
  return offenders
}
