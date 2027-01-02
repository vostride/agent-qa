import { hash } from 'node:crypto'
import { closeSync, constants, fsyncSync, lstatSync, openSync, writeSync } from 'node:fs'
import { mkdir, mkdtempDisposable, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync, type SQLTagStore } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { privateHome } from './private.ts'

export type Store = { project: string; history: string }

const schema = `
  CREATE TABLE store (
    project TEXT PRIMARY KEY,
    generation TEXT NOT NULL,
    file TEXT NOT NULL,
    rows INTEGER NOT NULL,
    commits INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE bug (
    id TEXT PRIMARY KEY,
    identity TEXT NOT NULL CHECK (json_valid(identity)),
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    text TEXT NOT NULL,
    main INTEGER NOT NULL,
    seen TEXT NOT NULL,
    build TEXT NOT NULL,
    fixed TEXT,
    repaired TEXT,
    CHECK ((fixed IS NULL) = (repaired IS NULL))
  ) STRICT;
  CREATE TABLE delivery (
    operation TEXT PRIMARY KEY,
    destination TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('open', 'close', 'reply', 'summary')),
    subject TEXT NOT NULL,
    verification TEXT NOT NULL,
    build TEXT NOT NULL,
    grant TEXT NOT NULL,
    grantRevision TEXT NOT NULL,
    transport TEXT NOT NULL CHECK (transport IN ('extension', 'mcp')),
    target TEXT NOT NULL,
    payload TEXT NOT NULL CHECK (json_valid(payload)),
    state TEXT NOT NULL CHECK (state IN ('pending', 'delivered', 'not sent', 'unresolved')),
    attempt TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    receipt TEXT CHECK (json_valid(receipt)),
    reason TEXT,
    closed INTEGER NOT NULL DEFAULT 0,
    UNIQUE (destination, action, subject)
  ) STRICT;
  CREATE TABLE request (
    operation TEXT NOT NULL REFERENCES delivery(operation),
    attempt TEXT NOT NULL,
    handler INTEGER NOT NULL,
    sequence INTEGER NOT NULL,
    effect INTEGER NOT NULL,
    content TEXT NOT NULL CHECK (json_valid(content)),
    since INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'delivered', 'not sent', 'unresolved')),
    status INTEGER,
    receipt TEXT CHECK (json_valid(receipt)),
    reason TEXT,
    PRIMARY KEY (operation, attempt, handler, sequence),
    UNIQUE (operation, attempt, effect)
  ) STRICT;
`

const unavailable = 'Cannot use this project’s delivery history. Restore the original private store before sending reports.'
const folderOf = (root: string, project: string) => join(root, hash('sha256', project))
const fileOf = (folder: string) => join(folder, 'history.db')
const commitsOf = (folder: string) => join(folder, 'commits')

function privateEntry(path: string, directory = false) {
  const info = lstatSync(path, { bigint: true })
  if (info.uid !== BigInt(process.geteuid!()) || (info.mode & 0o777n) !== (directory ? 0o700n : 0o600n) ||
      !(directory ? info.isDirectory() : info.isFile() && info.nlink === 1n)) {
    throw new Error('Delivery history needs private files (600) and folders (700) owned by you, without links.')
  }
  // Without the number of its disk, which can change when the computer restarts.
  return { id: `${info.ino}:${info.birthtimeNs}`, size: info.size }
}

// Copying an old backup over a live file can preserve its inode and generation. Before a send
// can leave, mark the commit outside SQLite. Writing at its own offset never shortens a newer
// writer's mark. A crash before the mark can leave the database ahead, never behind.
function mark(folder: string, offset: number) {
  const file = openSync(commitsOf(folder), constants.O_WRONLY | constants.O_NOFOLLOW)
  try {
    if (writeSync(file, Uint8Array.of(0), 0, 1, offset) !== 1) throw new Error(unavailable)
    fsyncSync(file)
  } finally {
    closeSync(file)
  }
}

// A copied database has the same generation, but its writers no longer share a lock.
function transaction<T>(folder: string, project: string, generation: string | undefined, write: boolean,
  read: (sql: SQLTagStore, id: string) => T) {
  privateEntry(folder, true)
  const path = fileOf(folder)
  const file = privateEntry(path).id
  // mode=rw never creates a database. A reader may still have to recover a hot journal.
  using db = new DatabaseSync(pathToFileURL(path).href + '?mode=rw', { timeout: 2000 })
  db.exec(write ? 'BEGIN IMMEDIATE' : 'PRAGMA query_only = ON; BEGIN')
  const sql = db.createTagStore()
  const saved = sql.get`SELECT * FROM store WHERE project = ${project}`
  if (!saved || saved.file !== file || privateEntry(path).id !== file ||
      typeof saved.commits !== 'number' || privateEntry(commitsOf(folder)).size > saved.commits ||
      typeof saved.generation !== 'string' || (generation !== undefined && saved.generation !== generation)) {
    throw new Error(unavailable)
  }
  const count = () => sql.get`SELECT (SELECT count(*) FROM bug) + (SELECT count(*) FROM delivery) +
    (SELECT count(*) FROM request) AS rows`!.rows!
  if (count() !== saved.rows || sql.get`PRAGMA quick_check`?.quick_check !== 'ok' || sql.get`PRAGMA foreign_key_check`) {
    throw new Error('The delivery history is incomplete. Restore it before sending reports.')
  }
  const result = read(sql, saved.generation)
  if (write) sql.run`UPDATE store SET rows = ${count()}, commits = commits + 1`
  if (privateEntry(path).id !== file) throw new Error(unavailable)
  db.exec('COMMIT')
  if (write) mark(folder, saved.commits)
  return result
}

function problem(error: unknown): never {
  const { code, errcode } = error as NodeJS.ErrnoException & { errcode?: number }
  if (errcode === 5 || errcode === 6) throw new Error('Delivery history is locked. Try again when the other writer finishes.')
  if (code || errcode) throw new Error(unavailable)
  throw error
}

// Publish a complete store once, on explicit setup only. A project folder with no database is a loss.
export async function setup(project: string, previous?: string) {
  try {
    const root = join(await privateHome(project), 'tickets')
    if (previous === undefined) await mkdir(root, { mode: 0o700, recursive: true })
    privateEntry(root, true)
    const folder = folderOf(root, project)
    if (previous === undefined && !lstatSync(folder, { throwIfNoEntry: false })) {
      await using next = await mkdtempDisposable(join(root, 'new-'))
      const path = fileOf(next.path)
      await writeFile(path, '', { flag: 'wx', mode: 0o600 })
      await writeFile(commitsOf(next.path), '', { flag: 'wx', mode: 0o600 })
      {
        using db = new DatabaseSync(path)
        db.exec('BEGIN IMMEDIATE;' + schema)
        db.createTagStore().run`INSERT INTO store VALUES (${project}, ${crypto.randomUUID()}, ${privateEntry(path).id}, 0, 0)`
        db.exec('COMMIT')
      }
      try {
        await rename(next.path, folder)
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code!)) throw error
      }
    }
    return transaction(folder, project, previous, false, (_, generation) => generation)
  } catch (error) {
    problem(error)
  }
}

export async function receipts<T>({ project, history }: Store, mode: 'read' | 'write', use: (sql: SQLTagStore) => T) {
  if (!history) throw new Error(unavailable)
  try {
    const root = join(await privateHome(), 'tickets')
    privateEntry(root, true)
    return transaction(folderOf(root, project), project, history, mode === 'write', use)
  } catch (error) {
    problem(error)
  }
}
