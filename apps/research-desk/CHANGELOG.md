# Changelog

## After 2.1.0: final changes (the repository is frozen; no further development)

- **Lock:** two starts can no longer both own the database (the lock is taken with a hard link and carries a token, so
  nobody removes a newer owner's lock); a second open in the same process is refused; a start that fails half-way
  releases the lock at once and closes the database. When taking over a dead owner's lock, a leftover or unreadable
  takeover guard is refused with a message, never removed automatically. Tests: `test/lock.test.ts`, with `test/core-worker.ts` running the real `core.ts` in
  child processes.
- **Notes:** a note is written whole (a temporary file, then a rename), so a crash mid-save leaves the old note; a note
  that is a symlink or a special file is refused when read and when written, never followed or blocked on; an
  unreadable note is reported as an error, not treated as missing; one reply's saves run one at a time, so a second
  save of the same file asks before overwriting the first. Tests: `test/notes.test.ts`, with `test/fault-notes.ts`
  (a crash in the middle of a note write).
- **Providers:** refusals and bad requests never switch provider, even if they mention billing or quota, and unclear
  errors do not switch; a 400 counts only as a status, not as a number in the text. An interrupted question resumes on
  the model it was using (the fallback step's recorded target, else the provider its record names, else the
  conversation's model); if that provider's key has gone, it ends unanswered (or uses an allowed fallback) and is never
  moved silently; `DESK_PROVIDER`/`DESK_MODEL` are not applied to it, with a printed note. The server logs when a
  resumed question ends unanswered. Tests: new rows in `test/models.test.ts`, and `test/restart-provider.test.ts`.
- **Question lifecycle:** the core holds the question in progress and refuses a second one (before, a second question
  replaced the first's pending record); a question a restart carried on is no longer asked again by the front ends:
  the terminal attaches to it (a waiting approval still reaches its prompt), the server reports it. `pending.json` is
  written whole. `desk.cancel()` records the cancel before it aborts anything, never undoes it, and completes it (abort,
  one "cancelled" note with a fixed id, then the record cleared) also after a crash at any step; start-up marks the
  cancelled run aborted before any work can run. A cancel before the question is submitted, or between a provider
  failure and the fallback, stops it before anything is sent; a cancel after the answer is recorded leaves the answer.
  `cancel()` now resolves with `"cancelled"`, `"answered"` or `"idle"`, and rejects if the cancel could not be
  completed (the next start completes it). A question whose work fails with its record kept stays in progress until a
  restart: new questions are refused with that explanation, `/api/state` gains `failed`, and the HTML and React pages
  show it instead of waiting forever. A question whose record cannot be written is not started.
- **Request ids may not contain `#`** (`/api/ask` answers 400): the desk derives fallback-step and cancel-note ids
  from a question's with it, and a caller's id could otherwise collide with one of them.
- Tests: `test/question-lifecycle.test.ts`, with `test/phase-control.ts` (a preload that kills, pauses or fails the
  program at a named moment, from outside the app) and the terminal driven from a test.

## 2.1.0

- **Native desktop app** in `native/`, built with [Rune](https://github.com/anomalyco/rune) (Rust, GPU-rendered). It is
  one more client of `server.ts`, on the same routes as the web pages: the conversation with Markdown, answers streaming
  as they're written, the tools each answer used, the model picker, and the approval card (Approve / Keep current).
  Network calls run on background threads; it reconnects by itself when the server comes back, and Send waits while an
  answer is running or the server is unreachable.
- Tested: 8 Rust tests (`cargo test`: the event stream, the window's state and screens, headless); and end to end
  against a real `server.ts` whose model was the test suite's fake network: a question typed, streamed and saved; an
  overwrite parked by one window and approved from a fresh window, with the note changed on disk; offline, then
  reconnecting when the server started.
- Home and architecture pages: the desktop app. Paths on the home page are now relative to the repository.

## 2.0.0

- First public release. The connector for a private native client (`/api/pi/…` routes) is removed, leaving three
  front ends: the HTML chat, the React chat and the terminal.
- `GET /api/messages`: the saved transcript as pi-ai messages (user, assistant, tool results), in saved order. The
  tests read it; it replaces the snapshot they used to take from the removed routes.
- Everything else is unchanged from 1.5.1.

## 1.5.1

From an independent quality review (findings F1 and F2):

- **Security fix (F1):** asking a question (`POST /api/ask`) had no origin check, so any web page open in your browser
  could make the agent answer questions: spending API credits, adding to the conversation, creating notes. The server
  now refuses **every** non-GET request that doesn't come from its own pages, with one list of allowed origins. Binding to `127.0.0.1` keeps other devices out, not other websites in your own browser.
  Regression test: a plain-text POST with no `Origin`, or a foreign one, gets 403 and never reaches a model (failed on
  1.5.0 with 200).
- **Fix (F2):** React development mode couldn't switch models or answer approvals: the Vite proxy forwarded the dev
  page's origin (`http://localhost:5173`). The proxy now presents the server's origin, and its target follows
  `DESK_PORT`. Checked in dev mode: asking, the approval card and Approve all work.
- Calling the API directly (`curl`, scripts) now needs `-H "Origin: http://127.0.0.1:4321"` on POST requests.

## 1.5.0

- **Approval before overwriting a note.** When `save_note` would replace an existing note with different text, the call
  is parked (a Pi Durable `beforeTool` hook that sleeps on a signal) until you answer, or a day passes. The parked call
  holds no process and survives restarts. The approval is for the exact change: its key is a hash of the file and the
  full new text, delivered to that one tool task. New notes, and saves that change nothing, don't ask.
- **Where you answer.** Both chats show an "Overwrite research/…?" card with the current and proposed text, and Approve /
  Keep current. The terminal shows the proposed note and asks y/n; quit while it waits and it asks again next time.
  Routes: `GET /api/approvals`, `POST /api/approvals/:id` (own origin only). A client without approval support shows the tool as running;
  answer in a browser chat.
- **Declining** leaves the note untouched and tells the model ("The user declined: research/… was not changed").
- **Fixes found while building it:**
  - Tool-call ids can repeat across turns (some providers reuse `call_0`); the approval used the first call with that
    id, so the card showed an earlier change and the answer went to the wrong key. Now the latest call is used (also in
    the native-client adapter).
  - On a restart, the terminal never re-asked a waiting approval: the live watch reports changes, and a parked call
    doesn't change. `ask()` now also handles the state as it is when it starts watching.
  - The chat kept a stale approval card: an empty list and "redraw now" were both the empty string.
  - Test harness: servers are stopped even when a test fails early, each end-to-end test has a 30 s limit, and a
    cut-off `ask` no longer hides the assertion that actually failed.
- **Tests:** `test/approvals.test.ts`: approve writes exactly the proposed text, decline leaves the note unchanged and
  tells the model, an approval survives `kill -9`, a reused tool-call id, and new notes don't ask. Shown to fail with the
  gate removed (3 of 5) and on the old id lookup. 11 tests, about 3.5 s.

## 1.4.1

After an architecture review (advisor), the broker was tightened and is now tested.

- **Fallback is opt-in.** Switching providers sends the conversation to another company, so the broker only switches to
  providers you list in `DESK_FALLBACK` (in order). Off by default. The server and terminal print the setting at start.
- **Bare 403s no longer switch.** A 403 can be a policy refusal; it only counts when the message mentions credits,
  limits or keys.
- **Fix: a crash during a fallback.** The restart used to undo the switch (a start-up `DESK_PROVIDER` overrode it) and
  went back through the chain, asking a provider that had already failed. Each fallback step now has its own request ID
  and is recorded in `pending.json` first, and an in-progress fallback wins over the start-up choice.
- **Correction to 1.4.0:** the question is never added twice, but an interrupted model request is sent again after a
  restart (Pi Durable's retry), so it can be billed twice. 1.4.0 said "never asked twice", which overstated it.
- **Tests:** `npm test`, offline (about 3.5 s). `test/models.test.ts` covers the switching rules with the real error
  texts; `test/broker.test.ts` runs the real server against fake providers at the network boundary
  (`test/fake-network.ts`): fallback, fallback off, 403 refusal, and `kill -9` during a fallback. The crash test failed
  on the old code (twice, for the two causes above) before passing.

## 1.4.0

- **Model selection.** A model picker in the HTML and React chat headers, and `/model` in the terminal. The list shows only
  providers that have a key (environment or `~/.pi/agent/auth.json`), with a few known-good models each. Your choice is
  stored by Pi Durable, so it survives restarts. `DESK_PROVIDER` / `DESK_MODEL` still override it at start-up.
- **Model broker (fallback).** When a provider can't serve a question (no credits, bad key, rate limit, unknown model),
  the server switches to the next provider and continues the same run with a Pi Durable `continue`, so the question is
  never asked twice. The chats show a "Switched to …" note with the reason. Other failures (refusals, bad requests) don't
  switch, and when every provider fails it stops and reports the last error.
- New `models.ts` (providers, keys, short list, fallback order, when to switch); routes `GET /api/models`,
  `POST /api/model` (own origin only, refused while answering).
- Tested with real errors from four empty accounts: a one-step switch, a four-step chain to the one that works, every
  provider failing, the pickers in both chats, `/model`, and the native-client stream during a switch.

## 1.3.1

- Fix: a cancelled question is no longer answered on the next turn. Pi Durable keeps the cancelled question in the
  transcript (only its cut-off answer is dropped), so the model used to answer it first. Core now adds a note the model
  sees: "I cancelled my previous question … Don't answer it." Tested twice with a different follow-up each time.

## 1.3.0

- Code architecture page at `/code-architecture`: how each front end (HTML, React, terminal, and then a native client) reaches the core,
  each with a short paragraph and a diagram. Linked from the home page.
- Web server: Ctrl-Z no longer pauses it (a paused server keeps the port and the lock while answering nothing). It stays
  running and says to press Ctrl-C. The start-up line says "Ctrl-C to stop".
- Home page: a **Stop server** button. It asks first (and warns if an answer is in progress), then the server closes
  cleanly, like Ctrl-C. `POST /api/shutdown` accepts only this server's own origin, so other websites cannot stop it.

## 1.2.0

- Routes under `/api/pi/` for a private native client: thread list, create, snapshot, send, cancel and an event stream.
  (Removed in 2.0.0.)
- Core: `messages()` (the saved transcript in saved order, from `contributions`), `watchLive()`, and `cancel()`.
- Home page: a card for the native client.

## 1.1.0

- New React front end in `web-react/` (Vite, React 19, TypeScript). The server serves it at `/react/`; the HTML page stays at `/`.
  Real Markdown via react-markdown + GFM (tables, task lists).
- Server: one new route that serves the React build, protected against `../` paths. No other middle-layer change.
- Home page at `/` that guides you to the options: HTML chat, React chat (or how to build it), and the terminal commands
  with copy buttons. Also live status (ready/answering, model, note count) and how to start and stop each front end.
  The HTML chat moved to `/html/`; both chats link back home.
- Fix (all front ends): the last words before a tool call were sometimes missing from the stream. Core now sends what the
  stream missed, taken from the committed message, before announcing the tool.

## 1.0.1

- Version shown in the terminal banner, `node desk.ts --version`, the web page header, and `/api/state`.
- Lock: taken atomically (write a temporary file, then hard-link it into place), so two copies started at the same moment cannot both open the database.
- Web server: a clear message when the port is busy, and the lock is released when that happens.
- Web server: Ctrl-C and SIGTERM always exit, with a 3-second hard deadline and open streams closed.
- Notes: no doubled title when the model starts a note with its own heading.

## 1.0.0

- Research assistant on Pi Durable with SQLite storage, note tools, crash recovery, and exactly-once questions.
- Terminal front end (chat, one-shot, `--history`) and web front end (streaming, notes panel).
