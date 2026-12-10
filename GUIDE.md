# Research Desk, explained

*How a small research assistant got built on Pi Durable, what each part does, what broke along the way, and what you can take from it.*

---

## The one-paragraph version

Research Desk is a research assistant you can talk to from a terminal, a plain web page, or a React web page. It answers questions with an AI model, saves worthwhile answers as Markdown notes in `research/`, remembers everything you've asked, and, the part that makes it interesting, **survives being killed mid-sentence**. Pull the plug while it's answering, start it again, and it finishes the answer it was writing, without saving a note twice or asking the model the same question twice. All of that comes from **Pi Durable**, an experimental library from the team behind the Pi coding agent. Our own code is small: about 600 lines for the backend and terminal (`core.ts`, `desk.ts`, `server.ts`), plus the web pages.

---

## The big picture: a restaurant

The easiest way to keep the architecture straight is a restaurant.

| Restaurant | Research Desk | File |
|---|---|---|
| **Customers** | The front ends: the terminal, the HTML page, the React page, and the native desktop app | `desk.ts`, `public/chat.html`, `web-react/`, `native/` |
| **Waiter** | The web server, which carries orders between the dining room and the kitchen | `server.ts` |
| **Kitchen manager** | The core, the only code that talks to the kitchen | `core.ts` |
| **Kitchen + order book** | Pi Durable plus the SQLite database | `@earendil-works/pi-durable`, `data/desk.sqlite` |
| **Chef** | The AI model (DeepSeek through OpenRouter, by default) | reached through `pi-ai` |

```
Browser ──HTTP──▶ server.ts ──function call──▶ core.ts ──▶ Pi Durable ──▶ model
   ▲                  │                          ▲            │
   └─── SSE stream ───┘◀──── onEvent(...) ───────┘◀── watch ──┘    (everything saved to SQLite)
```

Each layer knows only the layer next to it. The React page has never heard of Pi Durable. Pi Durable has never heard of HTTP. **That's the most important design decision in the project**, and it's why we could add a whole React front end later without touching the parts that make the app durable.

---

## What each file does

```
./
├── GUIDE.md                ← you are here
├── research/               ← notes the agent writes (plain Markdown)
└── apps/research-desk/
    ├── core.ts             ← the brain: Pi Durable setup, tools, ask(), the lock
    ├── desk.ts             ← terminal front end
    ├── server.ts           ← web server (plain node:http, no framework)
    ├── public/
    │   ├── home.html       ← home page at /
    │   ├── architecture.html ← how the front ends connect, at /code-architecture
    │   └── chat.html       ← plain HTML chat at /html/
    ├── native/             ← native desktop app (Rust + Rune), a client of server.ts
    ├── web-react/          ← React chat at /react/ (Vite + React 19 + TypeScript)
    │   └── src/
    │       ├── api.ts      ← the contract with the server: routes, stream reading
    │       ├── useDesk.ts  ← all state and logic in one hook
    │       └── components/ ← the pieces of the screen; they only display things
    ├── data/               ← the database (git ignores this)
    ├── CHANGELOG.md
    └── package.json        ← the version number lives here, and nowhere else
```

**`core.ts` is the heart.** It does five things:

1. **Picks the model.** `DESK_PROVIDER` chooses between OpenRouter, DeepSeek, OpenAI, Google and xAI. If the key isn't in your environment, it borrows the key from Pi's own `~/.pi/agent/auth.json`.
2. **Defines three tools** the model can use: `save_note`, `list_notes`, `read_note`.
3. **Opens Pi Durable** over SQLite.
4. **Provides `ask(job, onEvent)`**, the one function every front end calls. It submits the question and reports progress through the `onEvent` callback.
5. **Holds the lock**, so only one process opens the database at a time.

The front ends differ only in what `onEvent` does with each event. The terminal writes text to the screen. The web server turns each event into a line of a server-sent-events stream. That callback is the only thing that differs.

---

## How a question travels (the whole trip)

You type *"What is a Bloom filter?"* into the React page:

1. **The browser** POSTs `{ content, requestId }` to `/api/ask`. The `requestId` is a random ID the browser makes up, like a ticket number.
2. **The server** replies with `text/event-stream` and keeps the connection open, so it can send small messages as things happen.
3. **`core.ts` writes the ticket on the fridge** (`data/pending.json`) *before doing anything else*. If the power cuts out, the next start finds it.
4. **`core.ts` starts watching** Pi Durable's live status board, a document called `pi.live`, then **submits** the question.
5. **Pi Durable saves the question to SQLite**, creates a *task* that calls the model, and records progress at every step.
6. As the model streams its answer, Pi Durable writes the partial text into `pi.live` about every 100 ms. Each change triggers the watch, which sends `onEvent({ type: "text", delta })`, which the server writes to the stream, which React renders. That's the typing effect.
7. If the model calls `save_note`, Pi Durable **records its intent first**, runs the tool as its own task, saves the result, and hands it back to the model.
8. When the answer is done, the server sends `{"type":"done"}`, and core deletes the ticket from the fridge.

### The rule that makes crash recovery work

> **Nothing is shown before it's saved.**

The watch only fires for changes that are already in the database. So every word you saw stream in has already been saved first. When the process dies, what you saw is already on disk, and `harness.resume()` picks up the unfinished task at its last checkpoint.

We tested this for real, more than once: `kill -9` in the middle of an answer, then restart. The answer finished, and a note that was already saved **was not saved again**.

---

## The technologies, and why we chose them

| Technology | What it is | Why we used it |
|---|---|---|
| **Pi Durable** | A framework for agents that survive crashes | The whole point of the project. It handles memory, checkpoints, recovery and exactly-once questions so we don't have to. |
| **pi-ai** | Pi's layer for talking to models | It comes with Pi Durable, and it's why switching providers is a single setting. |
| **SQLite via `node:sqlite`** | A database that's one file on disk | Built into Node, so there's no server and no extra package. Fine for one user. |
| **Plain `node:http`** | Node's built-in web server | About 120 lines and no framework. A framework would be more to learn and wouldn't add much here. |
| **Server-sent events** | A one-way stream from server to browser over ordinary HTTP | Simpler than WebSockets; the browser only needs to *receive* the stream. |
| **React 19 + Vite** | The standard modern web stack | To test that the front end really could be swapped, and to get proper Markdown (tables). |
| **Node 26 running `.ts` directly** | Node now strips TypeScript types itself | No compile step for the backend. You run `node desk.ts` and that's it. |

---

## The bugs we hit, and what each one teaches

This is the best part. Every bug below was real, found by testing rather than guessing.

### 1. Four provider accounts out of five had no credit

**What happened:** the first real test failed with `model_error`. So did the second, third and fourth: the OpenAI, Gemini, xAI and DeepSeek accounts used for testing were all out of credit. Only OpenRouter worked.

**The fix:** make the provider configurable, default to the one that works, and **print the provider's actual error**. `Unanswered (model_error)` became `402: Insufficient Balance…`.

**The lesson:** *an error message that hides the cause costs more time than the bug.* The fix took ten lines. Debugging without it took four rounds.

### 2. The model didn't know it had a database

**What happened:** asked "do you have a database?", the model said no, only the notes folder.

**Why:** the model only knows its instructions, its tools, and the conversation it's shown. The database sits *underneath* it. Your memory works for you without you knowing about neurons.

**The decision:** the operator chose to leave it that way. Good call. Telling the model about its storage adds nothing for a user.

**The lesson:** *the model and the system around it are different things.* Pi Durable makes the system reliable. It doesn't make the model smarter.

### 3. Piped input lost questions, and EOF crashed

**What happened:** in terminal chat, lines typed (or piped in) while an answer was printing just vanished. Pressing Ctrl-D printed an ugly crash.

**Why:** `readline.question()` only listens while you're waiting at the prompt, and it **never resolves** when input closes, so the program exited while the database was still writing.

**The fix:** read with `for await (const line of rl)`, which buffers lines and ends cleanly.

**The lesson:** *test with input the way machines send it (piped, all at once), not only the way humans type.*

### 4. The test script that broke Python

**What happened:** a test script named `tty.py` crashed with a confusing import error.

**Why:** Python's `pty` module imports a module called `tty`, and found *our file* first.

**The lesson:** *never name a script after a standard module* (`tty.py`, `json.py`, `email.py`, `test.py`). It's a classic, and the error message never tells you directly.

### 5. A zombie server held the database hostage

**What happened:** after a Ctrl-C, one server stopped answering but never exited, and still held the lock.

**What we found while chasing it:** three separate weaknesses.

- **The shutdown deadline could fail.** The "force exit after 3 seconds" timer was `unref()`'d, so it couldn't guarantee anything. Now it isn't, and open connections are closed explicitly.
- **A busy port crashed the server** with a raw stack trace. Now it says "Port 4321 is already in use" and releases the lock.
- **The lock had a race.** Two servers starting at the same moment could both see "no lock" and both open the database.

**The lesson:** *one strange symptom is often several bugs in a trench coat.* Fix all of them, not just the one you saw.

### 6. The lock race, fixed twice

This one deserves its own section, because the first fix was wrong in an instructive way.

**Attempt 1:** create the lock file with the `"wx"` flag (create only if it doesn't exist). That's atomic, so surely only one process wins? **The test said no.** On the first try, both servers got past the lock; the second only failed later, because the port was already taken.

**Why:** `"wx"` creates the file *and then* writes into it. For a moment the file exists but is **empty**. The second process read the empty file, decided it was a stale lock from a crashed process, deleted it, and took over.

**Attempt 2:** write the lock under a private name first, then **hard-link** it into place. `link()` fails if the target exists, *and* the linked file is always complete. Then we closed one more gap: an unreadable lock now means "someone just removed it, so retry", never "delete it".

**Result:** five race runs, and each time exactly one server started.

**The lesson:** *"atomic" has to cover the whole operation, not just one step.* And *a fix you haven't reproduced and retested is a guess.* We only knew attempt 1 was wrong because we ran the race again.

### 7. The missing last words

**What happened:** while streaming, a sentence ended "…so I'll create". After a reload, the saved answer read "…so I'll create **it.**"

**Why:** Pi Durable saves partial text about every 100 ms. When the model switched to a tool, the final few words fell between two saves, and `core.ts` started counting from zero for the next message, so those words were never sent.

**The fix:** when a tool starts, look up the **finished, saved message** for that exact tool call (matched by its ID) and send whatever the stream missed. Matching by ID matters: matching "the last assistant message" would have re-sent the *previous* answer when a tool call had no text.

**The lesson:** *streaming is an approximation; the saved record is the truth.* Whenever the two can differ, reconcile against the saved record. Also: this bug lived in `core.ts`, so it affected all three front ends, and one fix in the shared layer fixed all three.

---

### 8. The history that moved under our feet

**What happened:** while adding a second wire format for a native desktop client (an adapter since removed from this public version), the first test streamed the question **twice**, lost the system prompt, and marked a tool that worked as **failed**.

**Why:** we used `context().messages`, which is *the next request to the model*, not a log. It moves the system prompt to the front, and while a tool is still running, it fills in a temporary error result for it. Our "send everything after position N" logic assumed the list only ever grew at the end. It didn't.

**The fix:** use `context().contributions`, the messages of each saved entry *in the order they were saved*, with no placeholders. Plus a safety net: if the history ever changes rather than grows (after compaction, say), send the client a fresh snapshot instead of guessing.

**How we knew it was fixed:** we replayed the recorded event stream through a copy of the client's own state logic and checked that it ended up with *exactly* the server's saved messages. `core.ts` still offers this saved, append-only transcript as `messages()`, served at `GET /api/messages`.

**The lesson:** *know whether a list is a log or a view.* A log only grows; a view can be rearranged. Treat a view like a log and you get duplicates and ghosts.

---

## The approval gate: waiting without holding on

The agent now asks before it replaces a note. What makes this interesting is *how* it waits.

A normal program waits by keeping a function running ("await the user's click"). If the process dies, the wait dies with
it. Pi Durable waits differently: the `save_note` call is **parked**. A `beforeTool` hook returns "sleep until this
signal arrives, or until tomorrow", Pi Durable writes that down, and the call holds **no process at all**. Kill the
server, restart it next week, and the question is still there. When you click Approve, the server sends a **signal** to
that one waiting task, and Pi Durable wakes it and runs the hook again from the top.

It's like leaving a note on someone's desk instead of standing next to them until they look up.

Three design choices worth remembering:

- **Approve the exact change, not the file.** The signal's key is a hash of the file name *and* the full new text. If the
  model proposed something different, an old "yes" can't be reused for it.
- **Ask the store, don't trust the stream.** The pages find pending approvals by asking the server every 1.5 s, not only
  from the live answer stream. That's what lets the card reappear after a restart or a page reload.
- **Deny is information.** A declined save becomes an error result the model reads ("the user declined…"), so it can
  answer sensibly instead of pretending it saved.

### More bugs, more lessons

- **IDs that aren't unique.** The fake model gave every tool call the same id, and so do some real providers
  (`call_0`). The approval looked up "the first call with this id" and found an *old* one: the card showed the wrong
  text, and the answer went to the wrong key. *Lesson: when ids can repeat, the latest one is usually the one you
  mean, and the test fake caught this only because it was lazy in a realistic way.*
- **A watch only reports changes.** After a restart, the terminal never re-asked a waiting approval: nothing was
  *changing*, so the watch never fired. *Lesson: when you subscribe to updates, handle the current state first, then
  the changes.* (The native-client adapter already did this; the terminal path didn't.)
- **Two meanings, one value.** The page used `""` to mean "redraw now", but an empty list of approvals is also `""`, so
  a finished approval card never disappeared. *Lesson: a "special" value must not be one real data can produce. Use
  `null`.*
- **Prove a test can fail.** The approval tests passed on the first run, which proves little. Running them against a copy
  with the gate removed made 3 of 5 fail, as they should. *Lesson: a test that has never failed may be testing nothing.*

---

## Adding another front end

Every front end reaches `core.ts` and nothing else, so adding one never touches the durable parts. Besides `ask()`,
`core.ts` offers `messages()` (the saved transcript, append-only), `watchLive()` (the live status board, current state
first, then every change) and `cancel()`. With those, an adapter for another client's wire format is a thin
translation layer. Messages need no translation when the client also speaks pi-ai messages; only the events do.

The native desktop app (`native/`) shows the other route: no adapter at all. It is written against the server's own
routes, the same ones the web pages use, so the server didn't change for it.

---

## Pitfalls to remember

- **Replay safety is a promise you make.** A tool marked `replay: "safe"` may run *again* after a crash. That's fine for `save_note` (overwriting a file twice gives the same file). It's dangerous for anything that sends an email or charges a card. Those need their own protection against running twice.
- **One owner per database.** Pi Durable expects one process to own the storage. That's why only one front end can be open, and why the lock exists. Scaling up means designing around this, not ignoring it.
- **Pi Durable is experimental.** The API can change between releases, so `package.json` pins `~1.8.0`. Read the changelog before upgrading.
- **Local only is not enough on its own.** The server listens on `127.0.0.1`, so other devices can't reach it. But a
  web page open in *your* browser can still send it requests, and until 1.5.1 any page could make it answer questions
  (spending credits, writing notes). The quality review caught this. Now every request that changes something must
  come from the server's own pages (the `Origin` header), checked in one place for all routes. *Lesson: "only on my
  machine" includes every website your browser visits; protect by default, not route by route.*
- **Test servers can collide with yours.** During development, test in a throwaway copy on another port (4399, say) with its own database, so a real conversation stays clean.

---

## How good engineers worked on this

A few habits that show up again and again in this project:

- **Read the docs before writing code.** Before touching Pi Durable, we read its README and checked its type definitions. That caught two mistakes (`tools` is an array, `context()` returns an object) before they cost anything.
- **Verify, don't assume.** Every feature was tested with a real model, a real browser, and real `kill -9` crashes. Several "it works" moments turned out to be wrong when tested: a busy check that came too late, a `$!` that pointed at the wrong process.
- **Look before you touch.** When a stray server appeared, we checked its folder, its parent process and its start time before deciding whether to kill it. It turned out to be the operator's, so we left it and tested elsewhere.
- **Keep one source of truth.** The version lives only in `package.json`. The route contract lives in `api.ts`. The Pi Durable logic lives only in `core.ts`. When something changes, it changes in one place.
- **Small, honest changes.** Each version, with what changed and how it was tested, is in `apps/research-desk/CHANGELOG.md`.

---

## Where this could go next

- **Scheduled research:** "update this note every morning", using *durable sleep*, so it survives your laptop sleeping.
- **A Telegram bot:** Research Desk on your phone, with nothing exposed to the internet.
- **A web coding agent:** the same architecture with `CodingTools` (`read`, `write`, `edit`, `bash`) instead of note tools: Pi, rebuilt for the browser.

Scheduled research, like the approval gate, is where Pi Durable stops being "a chat that survives crashes" and becomes something new: an agent that can wait for days, for people, timers or webhooks, without holding a process.

---

*Built in December 2026. Version history: `apps/research-desk/CHANGELOG.md`.*
