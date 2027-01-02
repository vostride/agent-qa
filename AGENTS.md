# Using vostride

vostride is an open-source software verification layer. It gets an app before and after a change, uses both builds the way a person would and finds out what the change broke. After a fix it plays the same cases again and looks for what the fix missed.

Claude reads the change, lists what the app promises and tries it on the pages, through the API and in files. vostride plays each case on both builds with fresh data and compares what they show. For a new failure in a case Claude wrote, a second session tries the action independently. Repeated crashes, failures of your own cases and new accessibility errors can count without that second session. A separate reader checks what was tried before a change can earn **works** or **nothing to check**.

## Install and test

You need pnpm 12 and Docker, which has to be running. On a Mac that is Docker Desktop 4.103 or newer. On Linux you also need GNU `tar` on your `PATH`. For verification, sign in to Claude Code 2.1.354 or newer.

```sh
pnpm install --frozen-lockfile
pnpm test
```

pnpm brings the right Node along. The first time, the tests download a browser and the images `node:24`, `node:26` and `node:26-slim`. They don't use your Claude account.

`test.only` and `describe.only` fail the run even outside CI. To run one file, use `pnpm vitest run packages/runner/src/report.test.ts`. Add `-t 'special spaces'` to select tests by name.

## Check a change

Put both builds into folders and write `check.json` beside them.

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
  }
}
```

Run the command from the folder of vostride.

```sh
pnpm verify ../notes/check.json
```

It needs no test cases. What has to hold comes from the request, the message, the README and the pages of the old build. A run takes up to ten minutes.

If a change touches the last free place, something two people edit, a payment or a list that follows a choice, Claude can also try [two people at the same moment](#two-people-at-the-same-moment), [a double click](#a-double-click) and [an answer that comes late](#an-answer-that-comes-late).

| Field | What it holds |
|---|---|
| `before`, `after` | The folders of the two builds, relative to this file |
| `message` | The message of the change. It can be empty |
| `request` | The original request, if you have it |
| `cases` | Optional cases of your own. They run first, and the search for other promises follows |
| `accessibility` | New accessibility violations are a `warning` by default. Set this to `error` to count them as broken |
| `recipe.image` | A Docker image with Node and a user called `node`, such as `node:24`. vostride pulls it if it isn't there |
| `recipe.start` | The command that starts the app, word by word. No shell reads it |
| `recipe.environment` | Variables for the app, which gets none from your computer. Use test values, because each run keeps a copy of this file |
| `recipe.ready` | What both builds print once they are ready |
| `recipe.people` | Optional sign-in paths, such as `{ "sam": "/test/sign-in/sam" }`. Use `visitor` without a sign-in |
| `recipe.startData` | Names and values already in the starting data, such as `{ "First note": "42" }` |

In `start`, `environment` and `ready`, `{port}` becomes `8080` and `{data}` becomes `/var/tmp/data`. Keep the database and any files that need to survive a restart or update together in that folder. Use `/tmp` for scratch files.

Both builds first start without a data folder. If the old build creates one or a service saves files, vostride starts both builds again with separate copies of the old build's data and service files. A successful update can't hide a broken first install.

Before saving data or replacing the app, vostride sends SIGTERM to the server and gives it ten seconds to finish saving, including anything its script still saves afterwards. What keeps running two seconds later, such as supervisord, `node --watch` or an API behind nginx, then gets SIGTERM and ten seconds too. If the command fails, takes longer or reports a full disk during shutdown, vostride stops that attempt and reports why. If a script starts the server, have it return the server's exit code. supervisord and `node --watch` don't pass it on, so with them only a full disk in the log shows that saving failed.

A build has one minute to print the `ready` text. Then vostride requests `/` and waits up to 40 seconds for the complete response. A status below 500 counts as a start, unless the app ends right after it.

Each build runs in a container of its own, without internet and without access to your computer. Its folder has to hold everything that it needs, with packages installed for Linux. It can't write into that folder, only into `{data}` and `/tmp`.

In the container, `/app` holds the files of the build except `.vostride/`, which stays in the saved build. If the image declares a volume below `/app`, such as `/app/public`, that directory must exist in both builds with no symbolic links in its path. Keep volumes out of `/app/.vostride` and `/var/tmp/data`.

## What Claude gets

vostride runs `claude` from your `PATH` with your sign-in, using Opus 5.6 at medium effort. A run takes several sessions, and they count towards the usage of your account.

Claude gets the request, the messages, your decisions, the change and what the app shows, including pictures. The tools vostride provides let Claude read the saved copies of both builds. Use test data and keep secrets out of the builds and the input file. vostride masks some values such as `SESSION_SECRET` in text, but pictures, downloads and the saved input can still contain them.

If Claude can't answer, the report says what remains open. The verdict is **broken** if a failure is already confirmed and **could not check** otherwise.

## Write a case

You can say exactly how something should be tried. This example assumes three saved notes, a button called Count and a status on the page. Add it to `check.json`.

```json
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
```

An ID is used only once in the whole file, and `ifBroken` is the title of the bug however the case fails. Quote a complete sentence from the request or message in `sources`. To quote the original README, use `{ "from": "before", "file": "README.md", "line": 4, "through": 4, "words": "Count shows how many notes are saved." }`. The line numbers start at one. vostride checks the quote against the saved source.

Quote a sentence in your team’s skill the same way, with its path in the original build, such as `.agents/skills/count-notes/SKILL.md`. A case you write can also quote a Markdown, text or reStructuredText document in that folder. Count the header when numbering lines. A skill or README from an installed package cannot supply the promise.

The recording names the expectation. Write the steps in order, then name what to read and check. `equals` compares the whole value, `says` looks for literal text and `gone: true` needs a verified surrounding heading or record. In `equals`, write numbers and booleans as strings and use `kind` to specify their type. The [input definitions](packages/protocol/src/cases.ts) list the actions, page, API and file readings, and ways to select a control.

In the JSON `body` of a `request` step, use the types the API expects. For example, `"body": { "note": 8123456789012345678 }` sends that exact number, even on a repair. Quoting the number sends a string.

To check why a form was refused, read the reply in the same tab. For example, `{ "as": "visitor", "role": "listitem", "all": true }` reads every list item even when the form returns HTTP 409 or 422. Leave out `path`, which opens the address again.

A browser can stop a value before the app sees it, such as a number above the maximum of a field. To check that the app refuses it too, send the fields of the form yourself, for example with `{ "as": "visitor", "do": "request", "method": "POST", "path": "/notes", "form": true, "body": { "copies": "101" }, "result": "sent" }`. Then `{ "as": "visitor", "result": "sent", "field": "body" }` reads the page that comes back, as text.

For a table row, use the exact text of a cell that identifies just that row. For example, add `"in": { "record": "First note" }` to a step or reading. The same cell still works after another value in the row changes. If several rows match, add `"heading"` inside `"in"` to narrow the search or choose a different cell.

Each attempt gets a fresh copy of the starting data. To try a first install, put `"data": "empty"` in the recording. This skips the saved files of both the app and its services. To use a starting value, add `"values": { "note": { "startData": "First note" } }` to the recording. Then `/notes/{note}` opens `/notes/42` with the example above.

Mark the action that should make the check pass with `deciding: true`. Here, vostride tries the passing case again without pressing Count to see whether the check can catch the difference. A failing case runs again on both builds. If the app itself fails in the extra try, for example with HTTP 502, vostride repeats that try on both builds too, and the error counts like any other.

Where nothing may happen, such as no reminder a day too early, leaving a step out shows nothing. Say in `control` what to try in its place, and there the check has to fail. That is somebody who may, `"control": { "as": { "visitor": "olga" } }`, or another step for the first one, such as this one of an [extension](#extensions).

```json
"control": { "number": 1, "step": { "as": "visitor", "do": "jobs remind", "with": { "day": "2027-01-15" } } }
```

If a background request fails, a missing entry can still show that a control differs. Every failed request and script error on the page the control reads must also have occurred in one passing attempt on the same build. With another step or person, the control must still reach the heading, table or record where the check looks.

### Exactly one of two people

Add `or` to apply the same check to a second person's reading. Exactly one must match. Two matches or two misses fail. Use `all: true` for an alert that appears only on one page, so the other page can show an empty list.

Suppose Ida and Per both open a form to borrow the last camera. Set `recipe.people` to their sign-in paths, such as `{ "Ida": "/as?name=ida", "Per": "/as?name=per" }`. Put the sentence below in `request` and add this case to `cases`.

```json
{
  "expectation": {
    "version": 1, "id": "camera",
    "says": "Only one person can borrow the camera and the other sees Already on loan.",
    "sources": [{ "from": "request", "words": "Only one person can borrow the camera and the other sees Already on loan." }]
  },
  "recording": {
    "version": 1, "expectation": "camera", "ifBroken": "The camera loan is wrong",
    "steps": [
      { "as": "Ida", "do": "open", "path": "/" },
      { "as": "Per", "do": "open", "path": "/" },
      { "as": "Ida", "do": "click", "role": "button", "name": "Borrow" },
      { "as": "Per", "do": "click", "role": "button", "name": "Borrow", "deciding": true }
    ],
    "readings": {
      "first": { "as": "Ida", "role": "alert", "all": true },
      "second": { "as": "Per", "role": "alert", "all": true },
      "loans": { "as": "Ida", "path": "/loans", "role": "status" }
    },
    "checks": [
      { "id": "warning", "reading": "first", "or": "second", "says": "Already on loan." },
      { "id": "count", "reading": "loans", "equals": "1" }
    ]
  }
}
```

The clicks run in order. Either person can go first. Read both replies before opening `/loans`, which replaces Ida's page. Without the last click the count is still one, but nobody sees the alert. That shows the check can catch a missing refusal.

### Two people at the same moment

Clicks in a row leave the app time to finish the first one. To check that nobody can slip in between, mark the second step of a pair with `"when": "at the same moment"`. With these steps, Ida and Per borrow the camera at once.

```json
"steps": [
  { "as": "Ida", "do": "open", "path": "/" },
  { "as": "Per", "do": "open", "path": "/", "when": "at the same moment" },
  { "as": "Ida", "do": "click", "role": "button", "name": "Borrow" },
  { "as": "Per", "do": "click", "role": "button", "name": "Borrow", "when": "at the same moment", "deciding": true }
]
```

vostride holds back the last byte of each request until the app has read the rest, then sends both. It plays the case five times with fresh data and alternates whose request goes first. The report says how often a check failed and who went first. Opening both pages together also warms up the app, for example with a second database connection.

Check what holds whoever goes first, such as that exactly one of the two is refused, and not who gets the camera. If the old build also passes or fails depending on who is first, the case stays at **could not check**.

Only two people can act at the same moment, and no step of an extension can be one of the two. Every reading comes after both replies, so a case can't check what the page shows while it waits.

Each step of the pair needs a request of its own. That can be a form, a link, a save with Fetch or XHR, or a `request` step. If one click saves a profile before requesting the camera, vostride retries on fresh data to bring the two loan requests together. Only attempts where they met count.

vostride recognizes the two requests by their address. Parts with a digit may differ, as in `/carts/7/order` and `/carts/8/order`. If an app sends everything to one address, the GraphQL mutation or Next.js server action counts too. When one click saves something first, use `request` steps if the addresses differ in another way, such as `/ida/loans` and `/per/loans`, or if only the content tells its two requests apart.

Use `request` steps if the writes cannot be paired, if one click sends several writes at once, or if a page loads its numbers only after it has opened. An action that sends nothing or uses a live connection leaves the case at **could not check** with the reason.

### A double click

To check that two quick clicks on Pay charge only once, mark the second of two identical clicks with `"when": "at the same moment"` and leave `deciding` off both. This example assumes that a status on `/payments` shows the number of payments.

```json
"steps": [
  { "as": "Ida", "do": "open", "path": "/cart" },
  { "as": "Ida", "do": "click", "role": "button", "name": "Pay" },
  { "as": "Ida", "do": "click", "role": "button", "name": "Pay", "when": "at the same moment" }
],
"readings": { "payments": { "as": "Ida", "path": "/payments", "role": "status" } },
"checks": [{ "id": "paid", "reading": "payments", "equals": "1" }]
```

vostride clicks twice within half a second and lets both requests reach the app together, five times with fresh data. The case passes if the button goes off after the first click or if the server refuses the second request. The report says whether one request or two went out. Without any request that changes data, the result is **could not check**.

If the button asks a question first, give both clicks the same `dialog`. It answers the first question, and a second one is dismissed.

### An answer that comes late

To check that the page keeps the latest selection, mark the second action in the same tab with `"when": "before the answer"`. For example, these steps check a forecast when the reply for Cove arrives last.

```json
"steps": [
  { "as": "visitor", "do": "open", "path": "/" },
  { "as": "visitor", "do": "click", "role": "link", "name": "Cove" },
  { "as": "visitor", "do": "click", "role": "link", "name": "Hill", "when": "before the answer", "deciding": true }
],
"readings": { "town": { "as": "visitor", "role": "status" } },
"checks": [{ "id": "latest", "reading": "town", "equals": "Hill" }]
```

vostride holds the first action's Fetch and XHR replies until the marked actions finish. Mark several steps in a row to type a new name and press Search before the reply. If the page disables, hides or covers the control or option until it answers, vostride tries the blocked input once after delivery. If two controls match, the case stops even when both are disabled. vostride checks the final page even when the app ignores a click or cancels the earlier request. One passing try is enough, also for a fix, because vostride decides the order.

The same case works with plain links or a list filtered locally. A reply over a live connection leaves the case at **could not check**, and so does a first action that only loads pictures or a script. An `open`, `reload` or `back` step needs a fetch or XHR of its own to supply a late reply.

## Extensions

An extension is a TypeScript file that lets a case do something in your app or check a result that isn't visible on a page. For example, copy [webhooks.ts](examples/webhooks.ts) to `.vostride/extensions/webhooks.ts` in your app. Keep it in the build folders. Both builds use the file from before the change, so editing it in the new build can't hide a bug.

If your app reads its webhook address from `WEBHOOK_URL`, put this in the recipe.

```json
"environment": { "WEBHOOK_URL": "http://{webhooks.host}:{webhooks.port}/hook" }
```

The same placeholders work in `start` and `ready`. Each extension runs in a separate container on `node:26-slim`, on the same isolated network as the app. A service named in the recipe must listen on the port it gets in `test_start`. It starts before the app, including the first startup checks. An extension named only in a case or its control starts just for that case.

`test_start` gets a private `folder` for the extension and `app.data` for the app's live files. The app and its extensions can all write to `app.data`. The folder at that path doesn't exist on the first start until someone creates it. Each attempt restores the saved files before `test_start` and gives the handler ten seconds to finish.

For example, save the subscriptions from the old build's first start in `folder`. Keep incoming webhooks in memory so that each attempt starts with an empty list. A restart or update within an attempt replaces only the app, so the service keeps its address, files and webhooks.

Loading an extension and running `test_start` each have ten seconds. A step or reading has 30 seconds, excluding time spent running commands. The 8 MB limit applies separately to each message, the extension's printed output and the app log. If the extension times out or sends too much, vostride stops it and keeps the results of other checks. A reading marks an oversized app log as unavailable.

Suppose publishing an article sends `{"event":"published","article":{"title":"Tides"}}`. After the step that publishes it, use these fields in your recording to check that it arrived exactly once.

```json
"readings": { "sent": { "as": "visitor", "read": "webhooks calls" } },
"checks": [{ "id": "one", "reading": "sent", "equals": [{ "Event": "published", "Title": "Tides" }] }]
```

The first word is the file name without `.ts`. The second names a reading registered with `registerReading`. Both take small letters and digits, with single hyphens between them. A reading can return a value, a list of values or rows. Write numbers and booleans as text in the check and use `""` for `null`. Use `column` to select one or more columns, and expect `null` where a row doesn't have it. Without it, compare whole rows by name or as lists in the order the extension returns the columns. Every duplicate counts.

vostride waits for activity to settle and checks a matching answer again a second later. Without an expected value it waits for a reading to stay the same for a second. Each extension reading includes the last ten lines of the app's log. A service that answers with HTTP 500 has failed. To simulate an outage, answer with 503.

Answer every request, or your app can wait until the run is over. The result is then **could not check** and names the request. An open `GET` only counts once a check fails. If your app sent it at its start, it no longer counts once the app runs, so a worker can wait for its next job.

Call a step registered with `registerStep` the same way, for example `{ "as": "visitor", "do": "clock advance", "with": { "hours": "2" } }`. The values in `with` are literal strings. A step runs once, so wait for its work to finish. The report, journal and model see `[private]` for inputs named `password` or `token`, and so do readings that return them. If a check expects the same text, such as the role `member` beside the password `member`, its reading shows it. Use test data throughout.

If each team needs its own value, register a setting. `vostride.registerSetting('path', 'Where the app sends its notices, such as /hook')` returns the text from `.vostride/settings.json` in the old build.

```json
{ "extensions": { "webhooks": { "path": "/hook" } } }
```

An extension can also be a folder with an `index.ts`, such as `.vostride/extensions/webhooks/index.ts`. It can import modules of Node and other files inside `.vostride/`, but no packages yet and nothing from your app. Only imported files come along, so load a text file with `import letter from './letter.txt' with { type: 'text' }`.

vostride first loads each extension by itself, without your app or a network, and reports a mistake with its file and line. If the recipe names that extension, nothing begins. If only a case uses it, the result for that case is **could not check**. Your app's variables, such as `process.env.DATABASE_URL`, are only there in a handler, for example in `test_start` or `execute`.

The [SDK types](packages/sdk/sdk.d.ts) describe the interface under development. This version supports `test_start`, settings, steps and readings. It reports an error if an extension uses an unsupported part, such as `run_end`. If the service fails during a test, the result is **could not check**.

### Run a job in the app

Copy [jobs.ts](examples/jobs.ts) to `.vostride/extensions/jobs.ts` in the old build. Its step runs `node jobs/remind.mjs --day 2027-01-15` in the build being tested. Its reading opens `shop.db` in the app's data folder. Add these fields to the recording to check the amount owed by Lind.

```json
"steps": [{ "as": "visitor", "do": "jobs remind", "with": { "day": "2027-01-15" }, "deciding": true }],
"readings": { "sent": { "as": "visitor", "read": "jobs reminders", "with": { "customer": "Lind" }, "column": ["Amount"] } },
"checks": [{ "id": "amount", "reading": "sent", "equals": ["17.5"] }]
```

In `execute(input, { app, as })`, use `app.url` for the address and `app.data` for the live files. Open the database anew for each reading and close it promptly. A restart or update replaces the app while the extension keeps running.

`app.exec('node', 'jobs/remind.mjs', '--day', day)` takes separate arguments and returns standard output. Each command has 30 seconds. After a minute the handler can't start another one. A failure throws with the last lines of both outputs. The run saves each step command and its result. `await app.log()` gives all lines from the app and both outputs of step commands since the attempt began, including before a restart.

For a step that uses a person's sign-in, call `await app.as(as)('/orders', { method: 'POST' })`. Each person keeps their own cookies. The reply is a Fetch response, so check its status. Write `"as": "visitor"` for a step that ignores `as`. Wait for every command, log and request you start. If one rejects, the handler fails, even if you forgot to await it or caught the error.

## If your app sends mail

vostride includes a test mailbox. In `recipe.environment`, use the variables your app reads for its SMTP server and its own address in invitation links.

```json
"environment": { "SMTP_HOST": "{mail.host}", "SMTP_PORT": "{mail.port}", "APP_URL": "http://127.0.0.1:{port}" }
```

Each attempt starts with an empty mailbox. Nothing is forwarded. The mailbox accepts any username and password and uses plain SMTP. If your app requires encryption, turn it off for this check, for example with `"SMTP_SECURE": "false"`. A project’s own `.vostride/extensions/mail.ts` takes the place of the built-in mailbox. For mail sent through an HTTP API, use an extension that answers that API.

After the action that sends an invitation, compare the full list of recipients. This catches an extra delivery, even a hidden copy.

```json
"readings": { "invitations": { "as": "visitor", "read": "mail sent" } },
"checks": [{ "id": "only-guest", "reading": "invitations", "equals": [{ "To": "robin@example.org", "Subject": "Welcome" }] }]
```

For `mail mails` and `mail links`, add `"with": { "to": "robin@example.org" }`. The first shows the sender, subject and visible text, omitting attachments. The second lists the links in order and shortens likely tokens to `…`. For one full address use `mail link` with `{ "to": "robin@example.org", "mail": "1", "link": "Accept" }`. For a sign-in code use `mail code` with `{ "to": "robin@example.org", "mail": "1", "beside": "Enter this code" }`. If the mail has no such link or code, the reading is empty and the check fails. Mail numbers start at 1 for the oldest message to that recipient. Use test data, as readings are saved with the run.

## Check a fix

Set `earlier` to the previous run folder relative to the input file, keep the original `before`, put the fixed build in `after` and describe the fix in `message`. Leave out `request` to keep the original. All earlier cases run first, without Claude. Then Claude tries what the earlier run left open and looks for related cases that the fix may have missed.

If a check failed only sometimes, one passing replay leaves it open. Claude then looks for a case that meets the same crash or wrong value in five fresh attempts on the saved failing build and passes on the repair. A second reader checks that it still tests the whole promise. This also applies to a crash that came only without the deciding step, as another person or with another step. A case of your own stays as it is and runs again with every fix. If a case ended in different errors, vostride tries the repair five times.

A build that failed can't prove its own fix, even after another `pnpm install`. If it passes this time, the report says **could not check**, and the failure stays open as one that comes only sometimes. If it came every time, another `image`, `start`, `environment` or `ready` in the recipe can be the fix.

For simultaneous actions, the repair must pass five times. With two people, vostride alternates who goes first. If the check failed only sometimes, the saved failing build must show that failure twice in up to five tries, in the order that exposed it. This also applies to crashes. If the app stopped before that order was known, vostride alternates here too. A different recording for a failure seen only once must still reproduce it five times.

To accept a bug, give `decisions` one entry with the exact `title` from the previous report and your `words` explaining the decision. The entry covers everything that failed under that title. The bug stays accepted on later runs without the entry, even when another case shows it. If you accept a 503, the same case still checks for other errors and wrong values. As long as it comes only sometimes, other cases can meet that 503 too. It counts again once it stops all five attempts. If it stops only some tries of a simultaneous case, the report leaves that case out unless another failure still needs checking. Fewer than five passes cannot prove a fix. If the app itself stops in another case, that needs a decision of its own.

If you rebuild the app for each check, point `before` directly to the saved original. For example, with `"earlier": "../runs/7"`, use `"before": "../runs/7/builds/before"`. If only pnpm's install records changed, vostride uses that copy automatically. For other changes it stops and names a file that differs.

## Read the result

Progress goes to stderr. “Being checked” means a case has failed twice and is waiting for independent confirmation. After “Broken so far”, the run keeps looking for other failures. The final report goes to stdout and starts with the verdict. The exit code gives the same result.

| Exit code | Verdict |
|---|---|
| 0 | **Works** or **nothing to check**. Everything found was tried, and the final review agrees |
| 1 | **Broken**. A confirmed failure or a new accessibility error |
| 2 | **Could not check**. The report lists what remains open and what you can do about it |
| 3 | Nothing began, because the file is wrong, a build can't be read, an extension that the app needs doesn't load, Docker isn't running or the browser is missing |

Bugs come first, each with the promise it breaks and the steps to see it again. If a case ends in different errors, such as a 503 in one attempt and a 502 in another, the report counts each separately. Two new errors count as **broken** even if each came only once, and each needs its own decision. A 503 on the old build doesn't make a new 502 an old bug.

`nobody said` asks whether something odd is meant to be like that, `old bug` was there before the change and `intended` is what you have accepted. These and a `warning` don't change the verdict.

In compared values, the report shows special spaces as Unicode escapes. For example, `"5\u00a0kg"` contains a no-break space and `"5\\u00a0kg"` contains a literal backslash.

For a table, API list or extension reading with missing or extra rows, the report shows the expected and actual counts and lists the rows that differ. It names the extension that saw the result. When nothing arrives, check the app log beside the reading. Each accessibility warning names everyone who saw it on that page. The full readings and each person's scans are in `run.json`.

When one input breaks a promise and another passes, the report names the passing input under **works**. If the only control was an empty reading, the report says that nobody has seen this check fail. To show that a check can catch a mistake, mark a deciding step or give a control of your own.

`runs/<number>/` keeps everything until you delete it. Open `run.json` for the result or follow `events.jsonl` while the check runs. The folder also holds snapshots in `builds/` and pictures and downloads in `files/<attempt>/`. The old build's first start supplies `seed.tar` if it created a data folder and `seeds/<name>.tar` for each service that left files in its private folder.

The last event, `done`, requires `run.json` before you can use the result. If vostride cannot save the result, it prints **Could not check** and exits with 2. Any findings so far are provisional. Follow the advice in the report and run the verification again. Leave this run out of `earlier`.

The report and `run.json` hide password fields, request values with names such as `password` and request bodies that are just a string. The live journal hides typed text before the browser can check the field. If a dialog repeats a private value typed in that tab, the recorded step masks it. A check that reads the dialog itself can still show the value. Use only test data. An app can also show a value on a page, in a response or in a picture.

Keep `asked.json` and `replay.json` private. The first holds your original input. When steps are masked, the second tells a repair which input to use and keeps any missing steps from earlier runs or generated cases.

Ctrl+C ends a run, and so do ten minutes. The report then holds what is known so far. If the process was killed before it could clean up, the next verification removes its abandoned containers.

## What to verify

Identify the build, the action and the expected result. Ask for any missing detail that would change the verdict.

> On the preview build, filter the list to two open issues. Export the list. The CSV should contain exactly those two issues.

## What to report

Say which build you tested, what you did and what you observed. For a failure, include the shortest steps that reproduce it and the evidence. If you couldn't run the check, say what prevented it and what remains unknown.
