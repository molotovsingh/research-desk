# Research Desk: a crash-proof research assistant on Pi Durable

> **Status: frozen.** This repository is a finished example and is no longer developed. Its last changes are the
> robustness fixes listed at the top of [the changelog](apps/research-desk/CHANGELOG.md). Issues and pull requests
> are not being worked on.

An experimental example of building an AI agent on [Pi Durable](https://earendil.com/posts/pi-durable/)
(`@earendil-works/pi-durable`, MIT), the durable-agent library from the team behind the Pi coding agent.

Research Desk answers questions with an AI model, saves worthwhile answers as Markdown notes in `research/`, and
remembers the whole conversation. Its point is durability: **kill it mid-answer (even `kill -9`), start it again, and
it finishes the same answer**, without asking the model the same question twice or saving a note twice. It also asks
before overwriting a note, and that question keeps waiting across restarts until someone answers.

Four front ends share one core: a plain HTML chat, a React chat, a native desktop app (Rust, built with
[Rune](https://github.com/anomalyco/rune)) and a terminal chat.

## Quick start

Requires Node 22.19 or later (Node 26 runs the `.ts` files directly) and a key for one model provider
(`OPENROUTER_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `XAI_API_KEY` or `DEEPSEEK_API_KEY`).

```bash
cd apps/research-desk
npm install
OPENROUTER_API_KEY=... node server.ts     # then open http://127.0.0.1:4321
npm test                                  # offline; no provider is contacted, no key used
```

Details, models, the approval gate and how crash recovery works: [`apps/research-desk/README.md`](apps/research-desk/README.md).

## What's here

| Path | What it is |
|---|---|
| `apps/research-desk/` | The app: `core.ts` (the only code that talks to Pi Durable), `server.ts`, `desk.ts`, the web pages, `web-react/`, `native/` and the tests |
| `research/` | Notes the agent writes, plain Markdown (a few examples included) |
| [`GUIDE.md`](GUIDE.md) | A plain-language walk through the architecture, the bugs found along the way and what each one teaches |

## Status

Experimental, for learning and discussion. It listens only on `127.0.0.1` and has no login: do not expose it to a
network. Pi Durable itself is experimental, so `package.json` pins `~1.8.0`.

## Contact and licence

Maintained by the operator (itsamitsingh@gmail.com). MIT licence: see [`LICENSE`](LICENSE).
