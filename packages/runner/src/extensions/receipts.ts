import { hash } from 'node:crypto'
import { lstat, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync, type SQLTagStore } from 'node:sqlite'
import { privateHome } from './private.ts'

const schema = `
  CREATE TABLE IF NOT EXISTS bug (
    id TEXT PRIMARY KEY,
    identity TEXT NOT NULL CHECK (json_valid(identity)),
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    text TEXT NOT NULL,
    main INTEGER NOT NULL,
    open INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS ticket (
    bug TEXT NOT NULL REFERENCES bug(id),
    tracker TEXT NOT NULL,
    origins TEXT NOT NULL CHECK (json_valid(origins)),
    state TEXT NOT NULL CHECK (state IN ('opening', 'open', 'closing', 'closed')),
    since INTEGER,
    ticket TEXT CHECK (json_valid(ticket)),
    PRIMARY KEY (bug, tracker),
    CHECK ((state = 'opening') = (ticket IS NULL))
  ) STRICT;
`

export async function receipts(project: string) {
  const folder = join(await privateHome(project), 'tickets')
  await mkdir(folder, { mode: 0o700, recursive: true })
  const info = await lstat(folder)
  if (!info.isDirectory() || info.uid !== process.geteuid!() || info.mode & 0o077) {
    throw new Error('Use a private folder you own at ~/.vostride/tickets. It cannot be a link.')
  }
  const file = join(folder, hash('sha256', project) + '.db')
  try {
    await writeFile(file, '', { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const saved = await lstat(file)
  if (!saved.isFile() || saved.uid !== process.geteuid!() || saved.nlink !== 1 || saved.mode & 0o077) {
    throw new Error('The ticket database has to be a private file you own, without links.')
  }

  // Each writer reads only after taking its turn. Never hold the lock while a tracker answers.
  return function change<T>(write: (sql: SQLTagStore) => T): T {
    using db = new DatabaseSync(file, { timeout: 5000 })
    db.exec('BEGIN IMMEDIATE')
    db.exec(schema)
    const sql = db.createTagStore()
    // SQLite leaves user_version to the application. Count both tables so a lost row
    // cannot make an existing ticket look new, even if the bug itself is missing.
    const count = () => sql.get`SELECT (SELECT count(*) FROM bug) + (SELECT count(*) FROM ticket) AS rows`!.rows
    const before = count()
    if (before !== sql.get`PRAGMA user_version`!.user_version) {
      throw new Error('The ticket database in ~/.vostride/tickets is incomplete. Restore it before sending tickets.')
    }
    const result = write(sql)
    const after = count()
    if (after !== before) db.exec(`PRAGMA user_version = ${after}`)
    db.exec('COMMIT')
    return result
  }
}
