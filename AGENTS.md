# Using vostride

vostride is an open-source software verification layer. It gets an app before and after a change and finds out what the change broke.

The developer command starts both builds and replays the cases you give it. It makes no model calls. A passing case tells you about that case. The overall verdict stays **could not check** until the search for other promises and the independent final review are available.

## Install and test

You need pnpm 12 and Docker, which has to be running. On a Mac that is Docker Desktop 4.103 or newer. On Linux you also need GNU `tar` on your `PATH`.

```sh
pnpm install --frozen-lockfile
pnpm test
```

pnpm brings the right Node along. The first time, the tests download a browser and the image `node:24`.

## Check a change

Put both builds into folders and write `check.json` beside them. This example assumes three saved notes, a button called Count and a status on the page.

```json
{
  "version": 1,
  "before": "old",
  "after": "new",
  "message": "Keep the notes in a file",
  "request": "Count shows how many notes are saved.",
  "recipe": {
    "image": "node:24",
    "start": ["node", "server.mjs", "--port", "{port}", "--data", "{data}"],
    "environment": { "SESSION_SECRET": "only for this check" },
    "ready": "Notes are at http://127.0.0.1:{port}"
  },
  "cases": [{
    "expectation": {
      "version": 1,
      "id": "count",
      "says": "Count shows how many notes are saved.",
      "sources": [{ "from": "request", "words": "Count shows how many notes are saved." }]
    },
    "recording": {
      "version": 1,
      "expectation": "count",
      "ifBroken": "Count shows the wrong number of notes",
      "steps": [
        { "as": "visitor", "do": "open", "path": "/" },
        { "as": "visitor", "do": "click", "role": "button", "name": "Count", "deciding": true }
      ],
      "readings": { "total": { "as": "visitor", "role": "status" } },
      "checks": [{ "id": "shown", "reading": "total", "equals": "3 notes" }]
    }
  }]
}
```

Run the command from the folder of vostride.

```sh
pnpm verify ../notes/check.json
```

| Field | What it holds |
|---|---|
| `before`, `after` | The folders of the two builds, relative to this file |
| `message` | The message of the change. It can be empty |
| `request` | The original request, if you have it |
| `cases` | Optional cases to replay. Leave them out to check startup alone on a new change |
| `accessibility` | New accessibility violations are a `warning` by default. Set this to `error` to count them as broken |
| `recipe.image` | A Docker image with Node. vostride pulls it if it isn't there |
| `recipe.start` | The command that starts the app, word by word. No shell reads it |
| `recipe.environment` | Variables for the app, which gets none from your computer. Use test values, because each run keeps a copy of this file |
| `recipe.ready` | What both builds print once they are ready |
| `recipe.people` | Optional sign-in paths, such as `{ "sam": "/test/sign-in/sam" }`. Use `visitor` without a sign-in |
| `recipe.startData` | Names and values already in the starting data, such as `{ "First note": "42" }` |

In `start`, `environment` and `ready`, `{port}` becomes `8080` and `{data}` becomes `/tmp/data`. Keep the database and any files that need to survive an update together in that folder.

Both builds first start without a data folder. If the old build creates one, vostride stops it, saves that folder and starts both builds again with separate copies of the saved data. A successful update can't hide a broken first install.

Before copying data, vostride sends SIGTERM to the server and gives it ten seconds to finish saving. If the command fails, takes longer or reports a full disk during shutdown, vostride skips the copy and reports why. If a script starts the server, have it return the server's exit code.

A build has one minute to print the `ready` text. Then vostride requests `/` and waits up to 40 seconds for the complete response. A status below 500 counts as a start, unless the app ends right after it.

Each build runs in a container of its own, without internet and without access to your computer. Its folder has to hold everything that it needs, with packages installed for Linux. It can't write into that folder, only into `{data}` and `/tmp`.

## Write a case

Give each expectation and each check its own ID. Quote a complete sentence from the request or message in `sources`. To quote the original README, use `{ "from": "before", "file": "README.md", "line": 4, "through": 4, "words": "Count shows how many notes are saved." }`. The line numbers start at one. vostride checks the quote against the saved source.

The recording names the expectation. Write the steps in order, then name what to read and check. `equals` compares the whole value, `says` looks for literal text and `gone: true` needs a verified surrounding heading or record. Write numbers and booleans as strings and use `kind` to specify their type. The [input definitions](packages/protocol/src/cases.ts) list the actions, page, API and file readings, and ways to select a control.

Each attempt gets fresh data. To use a starting value, add `"values": { "note": { "startData": "First note" } }` to the recording. Then `/notes/{note}` opens `/notes/42` with the example above.

Mark the action that should make the check pass with `deciding: true`. Here, vostride tries the passing case again without pressing Count to see whether the check can catch the difference. A failing case runs again on both builds.

## Check a fix

Set `earlier` to the previous run folder relative to the input file, keep the original `before`, put the fixed build in `after` and describe the fix in `message`. Leave out `request` to keep the original. Saved cases run before any new ones in `cases`. To accept a particular result, give `decisions` an entry with its exact, unique earlier bug `title` and your `words` explaining the decision.

## Read the result

Progress goes to stderr. The final report goes to stdout and starts with the verdict. The exit code gives the same result.

| Exit code | Verdict |
|---|---|
| 0 | **Works** or **nothing to check**. Reserved for a complete verification |
| 1 | **Broken**. A confirmed failure or a new accessibility error |
| 2 | **Could not check**. The report lists what remains open, even if every supplied case passed |
| 3 | Nothing began, because the file is wrong or Docker isn't running |

`runs/<number>/` keeps everything until you delete it. Open `run.json` for the result or follow `events.jsonl` while the check runs. The folder also holds your original input in `asked.json`, snapshots in `builds/`, pictures and downloads in `files/<attempt>/` and the old build's data in `seed.tar` if it created any. Use only test data in the input and builds.

Ctrl+C ends a run, and so do ten minutes. It then reports what it knows so far. If the process was killed before it could clean up, the next verification removes its abandoned containers.

## What to verify

Identify the build, the action and the expected result. Ask for any missing detail that would change the verdict.

> On the preview build, filter the list to two open issues. Export the list. The CSV should contain exactly those two issues.

## What to report

Say which build you tested, what you did and what you observed. For a failure, include the shortest steps that reproduce it and the evidence. If you couldn't run the check, say what prevented it and what remains unknown.
