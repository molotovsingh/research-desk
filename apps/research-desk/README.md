# Research Desk

**Version 2.1.0** (see [CHANGELOG.md](CHANGELOG.md)). The version lives in `package.json`, and the app reads it from there. Check it with `node desk.ts --version`; it also appears in the chat banner and the web page header.

A small command-line research assistant powered by [Pi Durable](https://earendil.com/posts/pi-durable/) (`@earendil-works/pi-durable`).

- **Remembers.** The conversation is stored in `data/desk.sqlite`, so every question builds on earlier ones.
- **Saves notes.** The model writes Markdown notes into `../../research/` (the repo-level research folder) with its `save_note` tool. It can also list and read them back.
- **Survives crashes.** You can kill the process mid-answer (Ctrl-C, even `kill -9`) and start the app again. The same submission is found by its `requestId`, tool results that were already committed are kept, and the interrupted step is retried.

## Run

Requires Node 22.19 or later. Node 26 runs the `.ts` files directly.

**In the browser**

```bash
npm install
node server.ts            # then open http://127.0.0.1:4321
```

The home page at `/` lists the options: the HTML chat (`/html/`), the React chat (`/react/`), and the terminal commands.

You type questions in the box at the bottom, and answers stream in as they're written. **Notes** (top right) lists the saved notes and opens them. The server listens only on `127.0.0.1`, because the tools write files and there's no login, and it refuses any request that changes something unless it comes from its own pages, so other websites open in your browser can't use it. (Scripts calling the API directly must send `Origin: http://127.0.0.1:4321` on POST requests.)

**In the browser, React version**

```bash
npm run build:react       # once, and after changing web-react/
node server.ts            # then open http://127.0.0.1:4321/react/
```

The same app built with React (`web-react/`), against the same API. To develop it with live reload, run `node server.ts` and `npm run dev:react` together, then open http://localhost:5173/react/. Vite forwards `/api` to the server on `DESK_PORT` (default 4321).

**Native desktop app (Rust)**

A window built with [Rune](https://github.com/anomalyco/rune), talking to the same server. Needs Rust (rustup) and, the
first time, a few minutes to build:

```bash
node server.ts            # in one terminal
cd native && cargo run    # in another; DESK_URL=http://127.0.0.1:PORT for another port
```

See [`native/README.md`](native/README.md).

**In the terminal**

```bash
node desk.ts                                   # chat: type at the > prompt
node desk.ts "What is a CRDT? Save a note."   # ask one question and exit
node desk.ts --history                         # show the conversation
```

In chat, `/notes` lists saved notes, `/history` shows the conversation, and `/exit` (or Ctrl-D) quits.
Ctrl-C during an answer exits immediately. The question stays pending and is finished the next time you start the app.

The browser chats and the desktop app all go through the web server, so they can be open together. The terminal app and the web server can't: only one of those two can be open at a time. Pi Durable allows a single process to own the database, and a lock file (`data/desk.lock`) enforces this.

## Files

| File | What it is |
|---|---|
| `core.ts` | Pi Durable harness, tools, model choice, and a durable `ask()`, shared by both front ends |
| `desk.ts` | Terminal front end |
| `server.ts` | Web front end: plain `node:http`, streams answers as server-sent events |
| `models.ts` | Providers with keys, the model short list, the fallback order, and when a failure is worth switching for |
| `public/home.html` | The home page at `/`: options, live status, how to start and stop |
| `public/architecture.html` | The code architecture page at `/code-architecture`: how each front end connects |
| `public/chat.html` | The plain HTML chat at `/html/`: one file, no build step, no dependencies |
| `native/` | The native desktop app (Rust, Rune): `src/api.rs` (the server contract), `src/main.rs` (the window) |
| `web-react/` | The React page: `src/api.ts` (the server contract), `src/useDesk.ts` (state and streaming), `src/components/` (screen pieces) |

## Approvals

When the agent wants to **replace an existing note** with different text, it stops and asks first. The question waits
(for up to a day, and across restarts) until you answer:

- **Browser chats:** an "Overwrite research/…?" card shows the current and proposed text, with **Approve** and **Keep current**.
- **Desktop app:** the same card, with **Approve** and **Keep current**.
- **Terminal:** it shows the proposed note and asks `y`/`n`. Quit while it waits, and it asks again next time you start.

New notes are saved without asking. Declining leaves the note untouched, and the model is told.

## Choose a model

Pick a model from the dropdown in either chat's header, or type `/model` in the terminal (`/model N` switches). The list shows
only providers that have a key, from your environment or `~/.pi/agent/auth.json`. Your choice is stored with the
conversation, so it survives restarts.

| Provider | Key | Models offered |
|---|---|---|
| `openrouter` | `OPENROUTER_API_KEY` | DeepSeek V4.1 Flash, Gemini 3.5 Flash, GPT-5.4 Mini, Claude Haiku 5.5, Claude Sonnet 5.5 |
| `openai` | `OPENAI_API_KEY` | GPT-5.4 mini, GPT-6 Sol |
| `google` | `GEMINI_API_KEY` | Gemini 3.5 Flash |
| `xai` | `XAI_API_KEY` | Grok 4.7 |
| `deepseek` | `DEEPSEEK_API_KEY` | DeepSeek V4.1 Flash |

**Fallback (opt-in):** if a provider can't serve a question (no credits, bad key, rate limit), the server can switch to
another provider and continue the same question. The chat shows a "Switched to …" note. It's **off by default**, because
switching sends your conversation to a different company. Allow it by listing the providers, in order:

```bash
DESK_FALLBACK=openrouter,openai node server.ts
```

Refusals, bare 403s and bad requests never switch. The question is never added to the conversation twice, but if the
server crashes during a fallback, the interrupted model request is sent again when it restarts (Pi Durable's retry), so
a request can be billed twice. `DESK_PROVIDER=openai node server.ts` (with optional `DESK_MODEL`) overrides the stored
choice at start-up, except when a question was interrupted: that question resumes on the model it was using (or the
fallback step it had reached), and the override is not applied for that run. If the interrupted question's provider no
longer has a key, it is not sent anywhere else: it ends unanswered, or moves only to a fallback you allowed.

An error counts as a reason to switch only when it clearly says the provider cannot serve you (no credits, bad key,
rate limit, unknown model). A refusal or a bad request never switches, even if its message also mentions billing or
quota, and an unclear error does not switch either.

## Tests

```bash
npm test
```

Runs offline in a few seconds: the fallback decisions, approvals, and the real `server.ts` against fake providers at the
network boundary (`test/fake-network.ts`), including `kill -9` during a fallback, while an approval waits, and at each
step of completing a cancel (`test/phase-control.ts` stops the program at a named moment instead of relying on timing).
No real provider is contacted and no key is used.

## How the crash recovery works

1. Before submitting, the app writes `{content, requestId}` to `data/pending.json`, always whole (a temporary file,
   then a rename), so a crash in the middle of a write leaves the previous record.
2. Pi Durable commits the input, each model turn, and each tool call to SQLite before acting on it.
3. If the process dies, the next start finds `pending.json` and carries the question on: it calls `harness.resume()`,
   then submits the same `requestId`, which returns the *original* submission instead of creating a new one, and waits
   for it to finish. Opening returns as soon as this has started, not when the question finishes (it may be waiting for
   an approval).
4. The tools are marked `replay: "safe"`, which means rerunning them gives the same result. A tool call that gets cut off can therefore run again; anything else would be reported to the model as interrupted.

**One question at a time, held by the core.** While a question is being answered (also one a restart carried on), the
core refuses another, whichever front end asks; the browser pages and the desktop app see that it is running
(`/api/state`). The terminal attaches to it instead of asking it again, so a restarted terminal still shows a waiting
approval and can answer it. If a question's work fails and its record has to wait for the next start, it stays in
progress: new questions are refused, and `/api/state` says (`failed`) that a restart will carry it on.

**Cancel** (`desk.cancel()` in `core.ts`, for programs built on the core; the web pages, the terminal and the desktop
app do not offer a stop button yet) is recorded in `pending.json` before anything is aborted, and a later write never undoes it. Completing it means: the run is aborted, a "cancelled" note
is added to the conversation once (it has a fixed request id), and only then is the record cleared and another question
accepted. If the process dies part-way, the next start completes the cancel before anything else can run: it marks the
run aborted with `harness.abortTask()`, which starts nothing, before `resume()`. A cancelled question is never sent
again or continued, including on a fallback provider. If its answer was recorded before the cancel took effect, the
answer stands and the cancel says so (it resolves with `"answered"`; `"cancelled"` or `"idle"` otherwise). If a cancel
cannot be completed (its note cannot be written, say), `cancel()` rejects instead of reporting success; it stays recorded, nothing else is accepted, and
the next start completes it. No promise is made about what a model says later.

Request ids are the caller's, except that they may not contain `#`: the desk derives its own ids from a question's
with it (`<id>#fallback-1`, the cancel note's), so a caller's id can never collide with one of them.
