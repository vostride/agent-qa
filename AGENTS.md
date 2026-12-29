# Using vostride

vostride is an open-source software verification layer. It gets an app before and after a change and finds out what the change broke.

This version does the first step: it starts both builds and says whether the new one still starts. It has no server and no page yet.

## Install and test

You need pnpm 12 and Docker, which has to be running. On a Mac that is Docker Desktop 4.103 or newer.

```sh
pnpm install --frozen-lockfile
pnpm test
```

pnpm brings the right Node along. The first time, the tests download a browser and the image `node:24`.

## Check a change

Put both builds into folders, and write a file beside them, such as `check.json`:

```json
{
  "version": 1,
  "before": "old",
  "after": "new",
  "message": "Keep the notes in a file",
  "recipe": {
    "image": "node:24",
    "start": ["node", "server.mjs", "--port", "{port}", "--data", "{data}"],
    "environment": { "SESSION_SECRET": "only for this check" },
    "ready": "Notes are at http://127.0.0.1:{port}"
  }
}
```

Then run this in the folder of vostride:

```sh
pnpm verify ../notes/check.json
```

| Field | What it holds |
|---|---|
| `before`, `after` | The folders of the two builds, relative to this file |
| `message` | The message of the change. It can be empty |
| `image` | A Docker image with Node. vostride pulls it if it isn't there |
| `start` | The command that starts the app, word by word. No shell reads it |
| `environment` | Variables for the app, which gets none from your computer. Use test values, because each run keeps a copy of this file |
| `ready` | What both builds print once they are ready |

In `start`, `environment` and `ready`, `{port}` becomes `8080` and `{data}` becomes `/tmp/data`. Keep the database and any files that need to survive an update together in that folder.

Both builds first start without a data folder. If the old build creates one, vostride stops it, saves that folder and starts both builds again with separate copies of the saved data. A successful update can't hide a broken first install.

Before copying data, vostride sends SIGTERM to the server and gives it ten seconds to finish saving. If the command fails, takes longer or reports a full disk during shutdown, vostride skips the copy and reports why. If a script starts the server, have it return the server's exit code.

A build has one minute to print the `ready` text. Then vostride requests `/` and waits up to 40 seconds for the complete response. A status below 500 counts as a start, unless the app ends right after it.

Each build runs in a container of its own, without internet and without access to your computer. Its folder has to hold everything that it needs, with packages installed for Linux. It can't write into that folder, only into `{data}` and `/tmp`.

## Read the result

Progress goes to stderr. The final report goes to stdout and starts with the verdict. The exit code gives the same result.

| Exit code | Verdict |
|---|---|
| 0 | **Works** or **nothing to check**. This version never says so, because it tries nothing but the start |
| 1 | **Broken**. The old build starts, and the new one failed twice |
| 2 | **Could not check**. The result says what is missing and what you can do. You also get this when both builds start |
| 3 | Nothing began, because the file is wrong or Docker isn't running |

`runs/<number>/` keeps everything until you delete it. Open `run.json` for the result or follow `events.jsonl` while the check runs. The folder also holds your original input in `asked.json`, the two builds in `builds/` and the old build's data in `seed.tar` if it created any. Use only test data in the input and builds.

Ctrl+C ends a run, and so do ten minutes. It then reports what it knows so far. If the process was killed before it could clean up, the next verification removes its abandoned containers.

## What to verify

Identify the build, the action and the expected result. Ask for any missing detail that would change the verdict.

> On the preview build, filter the list to two open issues. Export the list. The CSV should contain exactly those two issues.

## What to report

Say which build you tested, what you did and what you observed. For a failure, include the shortest steps that reproduce it and the evidence. If you couldn't run the check, say what prevented it and what remains unknown.
