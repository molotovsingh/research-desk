# Research Desk, native desktop app

A desktop window for Research Desk, written in Rust with [Rune](https://github.com/anomalyco/rune), a GPU-rendered UI
framework. It is one more client of `server.ts`: everything durable (the conversation, crash recovery, approvals that
wait across restarts) stays in the server, so this app can be closed and reopened at any time.

![The desktop app with an approval card](docs/approval.png)

## Run

Needs Rust ([rustup](https://rustup.rs)). The first build downloads and compiles Rune and takes a few minutes.

```bash
# in apps/research-desk: the server
node server.ts

# in apps/research-desk/native, in another terminal: the window
cargo run

# a server on another port
DESK_URL=http://127.0.0.1:4322 cargo run
```

## What it does

- Shows the conversation, with Markdown (tables, code, emphasis) and the tools each answer used.
- Streams the answer as it's written (`POST /api/ask`, server-sent events).
- Switches models from the header (`/api/models`, `/api/model`).
- Shows a card when the agent wants to overwrite a note, with the current and proposed text and **Approve** /
  **Keep current**. Cards are fetched every 1.5 s (`/api/approvals`), like the web pages, so a question parked before
  the window opened still appears.
- Says when the server is unreachable and reconnects by itself.

Every request that changes something sends the server's address as `Origin`, as the server's own pages do; the server
refuses those requests from anywhere else.

## Files

| File | What it is |
|---|---|
| `src/api.rs` | The server contract: types, the blocking HTTP calls and the event-stream reader |
| `src/main.rs` | The window: state, background threads (results come back through Rune's `AppHandle::update`), the view, and demo scenes |

## Test

```bash
cargo test
```

Runs offline: the event-stream reader, approval-id encoding, and the window itself, headless (the screens, the
streamed answer, the approval card and its buttons, and Send waiting while busy or offline).

Rune apps can render without a display, which is how the screens were checked:

```bash
cargo run -- --snap out.png --scene approval --settle      # scenes: conversation, streaming, approval
```

The demo scenes use invented content and need no server.
