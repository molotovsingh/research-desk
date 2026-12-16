// Research Desk in the browser: a tiny HTTP server over the same durable core.
//
//   node server.ts            then open http://127.0.0.1:4321  (home: pick the HTML or React chat)
//
// Plain node:http, no framework. Answers stream to the page as server-sent events.
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { type Job, listNoteFiles, openDesk, QuestionInProgress, readNoteFile, reservedRequestId, VERSION } from "./core.ts";

const PORT = Number(process.env.DESK_PORT ?? 4321);
const HOST = "127.0.0.1"; // local only: the tools write files and there is no login
// The only pages allowed to change anything. Binding to 127.0.0.1 keeps other devices out, but not other websites
// open in your own browser: they can still send requests here. Browsers always send Origin on a POST, so every
// non-GET request from anywhere else is refused (one rule for every route).
const OWN_ORIGINS: ReadonlySet<string> = new Set([`http://${HOST}:${PORT}`, `http://localhost:${PORT}`]);
const here = dirname(fileURLToPath(import.meta.url));
const pages: Record<string, string> = {
	"/": join(here, "public", "home.html"),
	"/html": join(here, "public", "chat.html"),
	"/html/": join(here, "public", "chat.html"),
	"/code-architecture": join(here, "public", "architecture.html"),
};
const reactDist = join(here, "web-react", "dist"); // the React front end, after `npm run build` in web-react/
const TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".svg": "image/svg+xml",
	".json": "application/json",
	".map": "application/json",
};

/** Serve a file of the React build; anything that is not a file gets its index.html. */
function serveReact(pathname: string, res: ServerResponse): void {
	if (!existsSync(reactDist)) {
		res.writeHead(404, { "content-type": "text/plain" });
		res.end("The React front end is not built yet. Run: cd web-react && npm install && npm run build");
		return;
	}
	// normalize() resolves any ../ before the join, so a request cannot leave the dist folder.
	const file = join(reactDist, normalize(`/${pathname.slice("/react".length)}`));
	const target = existsSync(file) && statSync(file).isFile() ? file : join(reactDist, "index.html");
	res.writeHead(200, { "content-type": TYPES[extname(target)] ?? "application/octet-stream" });
	res.end(readFileSync(target));
}

let desk: Awaited<ReturnType<typeof openDesk>>;
try {
	desk = await openDesk("browser");
} catch (error) {
	console.error((error as Error).message);
	process.exit(1);
}

// One question at a time, held by the core: `busy` is the question being answered, wherever it was asked (also one
// a restart carried on). The page sees it and waits.
const busy = () => desk.inProgress()?.content;

// A question a killed server left unfinished: start-up has carried it on; report how it ends.
if (desk.recovered) {
	console.log(`↻ Resuming unfinished question: "${desk.recovered.content}"`);
	desk.recovered.result
		.then((result) => {
			if (!result.ok) console.error(`↻ The resumed question ended unanswered (${result.reason}${result.detail ? `: ${result.detail}` : ""})`);
		})
		.catch((error) => console.error("resume failed:", error));
}

const json = (res: ServerResponse, status: number, body: unknown) => {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify(body));
};

async function readBody(req: IncomingMessage): Promise<unknown> {
	let raw = "";
	for await (const chunk of req) {
		raw += chunk;
		if (raw.length > 100_000) throw new Error("body too large");
	}
	return JSON.parse(raw || "{}");
}


async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
	const url = new URL(req.url ?? "/", `http://${HOST}`);
	if (req.method !== "GET" && !OWN_ORIGINS.has(req.headers.origin ?? "")) {
		return json(res, 403, { error: "Origin must match the server origin" });
	}

	if (req.method === "GET" && (url.pathname === "/react" || url.pathname.startsWith("/react/"))) {
		return serveReact(url.pathname, res);
	}
	// Pages are read per request, so edits show on reload.
	if (req.method === "GET" && Object.hasOwn(pages, url.pathname)) {
		res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
		res.end(readFileSync(pages[url.pathname]!));
		return;
	}
	if (req.method === "GET" && url.pathname === "/api/approvals") {
		return json(res, 200, await desk.approvals());
	}
	if (req.method === "POST" && url.pathname.startsWith("/api/approvals/")) {
		const body = (await readBody(req)) as { allow?: unknown };
		if (typeof body.allow !== "boolean") return json(res, 400, { error: "allow must be true or false" });
		try {
			const result = await desk.decide(decodeURIComponent(url.pathname.slice("/api/approvals/".length)), body.allow);
			return json(res, 200, { result });
		} catch (error) {
			return json(res, 404, { error: (error as Error).message });
		}
	}
	if (req.method === "GET" && url.pathname === "/api/models") {
		return json(res, 200, { current: desk.model, options: desk.modelOptions, fallback: desk.fallback });
	}
	if (req.method === "POST" && url.pathname === "/api/model") {
		if (busy()) return json(res, 409, { error: "Wait for the answer to finish before switching models" });
		const body = (await readBody(req)) as { provider?: unknown; modelId?: unknown };
		if (typeof body.provider !== "string" || typeof body.modelId !== "string") {
			return json(res, 400, { error: "provider and modelId are required" });
		}
		try {
			return json(res, 200, { current: await desk.setModel({ provider: body.provider, modelId: body.modelId }) });
		} catch (error) {
			return json(res, 400, { error: (error as Error).message });
		}
	}
	if (req.method === "POST" && url.pathname === "/api/shutdown") {
		json(res, 200, { ok: true, interrupted: busy() ?? null });
		setTimeout(shutdown, 100); // let the reply reach the page first
		return;
	}
	if (req.method === "GET" && url.pathname === "/api/state") {
		return json(res, 200, {
			version: VERSION,
			model: `${desk.model.provider}/${desk.model.modelId}`,
			busy: busy() ?? null,
			failed: desk.inProgress()?.failed ?? null, // the question could not be finished: a restart carries it on
		});
	}
	if (req.method === "GET" && url.pathname === "/api/history") {
		return json(res, 200, await desk.history());
	}
	if (req.method === "GET" && url.pathname === "/api/messages") {
		// The saved transcript as pi-ai messages (user, assistant, toolResult), in saved order.
		return json(res, 200, await desk.messages());
	}
	if (req.method === "GET" && url.pathname === "/api/notes") {
		return json(res, 200, listNoteFiles());
	}
	if (req.method === "GET" && url.pathname.startsWith("/api/notes/")) {
		const text = readNoteFile(decodeURIComponent(url.pathname.slice("/api/notes/".length)));
		if (text === undefined) return json(res, 404, { error: "no such note" });
		res.writeHead(200, { "content-type": "text/markdown; charset=utf-8" });
		res.end(text);
		return;
	}
	if (req.method === "POST" && url.pathname === "/api/ask") {
		const body = (await readBody(req)) as Partial<Job>;
		const content = typeof body.content === "string" ? body.content.trim() : "";
		const requestId = typeof body.requestId === "string" ? body.requestId : "";
		if (!content || !requestId) return json(res, 400, { error: "content and requestId are required" });
		if (reservedRequestId(requestId)) return json(res, 400, { error: 'requestId may not contain "#"' });
		const running = desk.inProgress();
		if (running) return json(res, 409, { error: running.refusal });

		// Server-sent events: one `data:` line of JSON per event.
		res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
		const send = (event: object) => res.write(`data: ${JSON.stringify(event)}\n\n`);
		// If the tab closes, the answer still finishes and lands in history; we just stop sending.
		const result = await desk
			.ask({ content, requestId }, (event) => {
				if (!res.destroyed) send(event);
			})
			// Refused (another question started in between, which the check above makes unlikely), or not started (its
			// record could not be written): say so on the stream.
			.catch((error) => ({ ok: false as const, reason: error instanceof QuestionInProgress ? "busy" : "error", detail: (error as Error).message }));
		if (!res.destroyed) {
			send(result.ok ? { type: "done" } : { type: "error", reason: result.reason, detail: result.detail });
			res.end();
		}
		return;
	}
	json(res, 404, { error: "not found" });
}

const server = createServer((req, res) => {
	handle(req, res).catch((error) => {
		console.error(error);
		if (!res.headersSent) json(res, 500, { error: String((error as Error).message ?? error) });
		else res.end();
	});
});

server.on("error", (error: NodeJS.ErrnoException) => {
	console.error(
		error.code === "EADDRINUSE"
			? `Port ${PORT} is already in use. Stop the other server, or set DESK_PORT to another port.`
			: `Server error: ${error.message}`,
	);
	desk.close().finally(() => process.exit(1)); // releases the lock
});

server.listen(PORT, HOST, () => {
	console.log(`Research Desk v${VERSION} → http://${HOST}:${PORT}  (${desk.model.provider}/${desk.model.modelId})  Ctrl-C to stop`);
	console.log(desk.fallback.length ? `Fallback: ${desk.fallback.join(" → ")}` : "Fallback: off (set DESK_FALLBACK to allow switching providers)");
});

// Ctrl-C (or a kill): close cleanly. An interrupted answer stays pending and finishes on the next start.
let closing = false;
function shutdown(): void {
	if (closing) return;
	closing = true;
	console.log("\nClosing…");
	server.close();
	server.closeAllConnections(); // don't wait for open streams or keep-alive sockets
	setTimeout(() => process.exit(0), 3000); // a hard deadline if closing hangs (deliberately not unref'd)
	desk.close().finally(() => process.exit(0));
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
// Ctrl-Z would only pause the process: it would keep the port and the database lock while answering
// nothing. Stay running and say how to stop instead.
process.on("SIGTSTP", () => console.log("\nCtrl-Z only pauses the server. Press Ctrl-C to stop it."));
