// Shared setup for end-to-end tests: the real server.ts in a temporary copy of the app, its own temporary
// database and notes folder, an empty HOME (so no real keys), fake keys, and fake providers at the network
// boundary (fake-network.ts).
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const appSource = process.env.APP_SRC ?? join(here, ".."); // APP_SRC lets you run these tests against another version
const nodeModules = join(here, "..", "node_modules");
const roots: string[] = [];
const servers = new Set<ChildProcess>();
// Also after a failed test: stop every server still running (an open child would keep the runner alive), then
// delete the temporary folders.
after(() => {
	for (const child of servers) if (child.exitCode === null) child.kill("SIGKILL");
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** Options for end-to-end tests: a failure is reported within 30 s instead of hanging the run. */
export const E2E = { timeout: 30_000 };

export type Desk = {
	origin: string;
	root: string; // the temporary folder: research/ (the notes), apps/research-desk/, home/
	exited: () => boolean; // the server process has ended (for example, a crash the test caused)
	script: (modes: Record<string, string | string[]>) => void; // a list: one mode per request, the last repeats
	requests: () => { provider: string }[];
	start: (override?: Record<string, string>) => Promise<void>; // override: environment changes for this start only
	crash: () => Promise<void>; // kill -9; resolves once the process has really ended
	stop: () => Promise<void>;
	ask: (content: string) => Promise<string>; // the raw SSE body of /api/ask
	state: () => Promise<{ busy: string | null; model: string }>;
	transcript: () => Promise<{ role: string; text: string }[]>;
	pending: () => boolean;
	output: () => string;
	writeNote: (file: string, content: string) => void;
	readNote: (file: string) => string;
	approvals: () => Promise<{ id: string; file: string; proposed: string; existing: string }[]>;
	decide: (id: string, allow: boolean) => Promise<Response>;
	waitIdle: () => Promise<void>;
	env: (override?: Record<string, string>) => Record<string, string>; // what this desk's processes run with
	record: () => Record<string, unknown> | undefined; // data/pending.json, parsed; undefined when there is none
	phase: { dir: string; reached: () => boolean; release: () => void }; // for test/phase-control.ts (PHASE=...)
	terminal: (args?: string[], override?: Record<string, string>) => Terminal; // desk.ts, with piped input
};

/** The terminal app (desk.ts) run by a test: lines typed through a pipe, everything it prints collected. */
export type Terminal = {
	type: (line: string) => void;
	end: () => void; // end of input (Ctrl-D)
	waitFor: (pattern: RegExp, what?: string) => Promise<void>;
	output: () => string;
	exited: Promise<number | null>;
};

async function freePort(): Promise<number> {
	return new Promise((resolve) => {
		const s = createServer().listen(0, "127.0.0.1", () => {
			const { port } = s.address() as { port: number };
			s.close(() => resolve(port));
		});
	});
}

/** `imports`: extra modules loaded into the server before it starts (test-only preloads, such as fault injection). */
export async function makeDesk(env: Record<string, string>, { imports = [] as string[] } = {}): Promise<Desk> {
	const root = mkdtempSync(join(tmpdir(), "desk-test-"));
	roots.push(root);
	const app = join(root, "apps", "research-desk");
	mkdirSync(app, { recursive: true });
	mkdirSync(join(root, "research"));
	mkdirSync(join(root, "home")); // empty HOME: no ~/.pi/agent/auth.json, so only the fake keys exist
	for (const f of ["core.ts", "models.ts", "server.ts", "desk.ts", "package.json", "public"]) {
		cpSync(join(appSource, f), join(app, f), { recursive: true });
	}
	symlinkSync(nodeModules, join(app, "node_modules"));
	const scriptFile = join(root, "script.json");
	const logFile = join(root, "requests.log");
	writeFileSync(logFile, "");
	const phaseDir = join(root, "phase");
	mkdirSync(phaseDir);
	const port = await freePort();
	const origin = `http://127.0.0.1:${port}`;
	let child: ChildProcess | undefined;
	let output = "";
	const environment = (override: Record<string, string>) => ({
		PATH: process.env.PATH!,
		HOME: join(root, "home"),
		DESK_PORT: String(port),
		FAKE_SCRIPT: scriptFile,
		FAKE_LOG: logFile,
		PHASE_DIR: phaseDir,
		OPENAI_API_KEY: "fake-openai-key",
		OPENROUTER_API_KEY: "fake-openrouter-key",
		DESK_PROVIDER: "openai",
		DESK_MODEL: "gpt-5.4-mini",
		...env,
		...override,
	});
	const preloads = () => [join(here, "fake-network.ts"), ...imports].flatMap((p) => ["--import", p]);

	const desk: Desk = {
		origin,
		root,
		exited: () => !child || child.exitCode !== null || child.signalCode !== null,
		script: (modes) => writeFileSync(scriptFile, JSON.stringify(modes)),
		requests: () => readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)),
		async start(override = {}) {
			const from = output.length; // readiness must come from this process, not an earlier one
			child = spawn(process.execPath, [...preloads(), "server.ts"], {
				cwd: app,
				stdio: ["ignore", "pipe", "pipe"],
				env: environment(override),
			});
			servers.add(child);
			child.stdout!.on("data", (d) => (output += d));
			child.stderr!.on("data", (d) => (output += d));
			for (let i = 0; i < 100; i++) {
				if (output.slice(from).includes("Ctrl-C to stop")) return;
				if (child.exitCode !== null) throw new Error(`server exited: ${output}`);
				await new Promise((r) => setTimeout(r, 100));
			}
			throw new Error(`server did not start: ${output}`);
		},
		async crash() {
			if (!child || child.exitCode !== null || child.signalCode !== null) return;
			const gone = new Promise((r) => child!.once("exit", r));
			child.kill("SIGKILL");
			await gone;
		},
		async stop() {
			if (!child || child.exitCode !== null || child.signalCode !== null) return; // already ended (also when killed)
			const done = new Promise((r) => child!.once("exit", r));
			child.kill("SIGINT");
			// A server stuck in a blocking call cannot run its Ctrl-C handler: force it after 5 s.
			const force = setTimeout(() => child?.kill("SIGKILL"), 5_000);
			await done;
			clearTimeout(force);
		},
		ask(content) {
			const answer = fetch(`${origin}/api/ask`, {
				method: "POST",
				headers: { "content-type": "application/json", origin }, // as the app's own page sends it
				body: JSON.stringify({ content, requestId: `q-${randomUUID()}` }),
			}).then((res) => res.text());
			// A test that fails early stops the server under a waiting ask; without this, that cut-off would be
			// reported instead of the assertion that actually failed.
			answer.catch(() => {});
			return answer;
		},
		state: async () => (await fetch(`${origin}/api/state`)).json(),
		async transcript() {
			const messages = (await (await fetch(`${origin}/api/messages`)).json()) as { role: string; content: unknown }[];
			return messages.map((m) => ({
				role: m.role,
				text: typeof m.content === "string" ? m.content : (m.content as { type: string; text?: string }[]).map((c) => c.text ?? "").join(""),
			}));
		},
		pending: () => existsSync(join(app, "data", "pending.json")),
		output: () => output,
		writeNote: (file, content) => writeFileSync(join(root, "research", file), content),
		readNote: (file) => readFileSync(join(root, "research", file), "utf8"),
		approvals: async () => (await fetch(`${origin}/api/approvals`)).json(),
		decide: (id, allow) =>
			fetch(`${origin}/api/approvals/${encodeURIComponent(id)}`, {
				method: "POST",
				headers: { "content-type": "application/json", origin },
				body: JSON.stringify({ allow }),
			}),
		async waitIdle() {
			for (let i = 0; i < 150; i++) {
				const s = await desk.state().catch(() => undefined);
				if (s && s.busy === null && !desk.pending()) return;
				await new Promise((r) => setTimeout(r, 200));
			}
			throw new Error("the desk never became idle");
		},
		env: (override = {}) => environment(override),
		record() {
			const file = join(app, "data", "pending.json");
			return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
		},
		phase: {
			dir: phaseDir,
			reached: () => existsSync(join(phaseDir, "reached")),
			release: () => writeFileSync(join(phaseDir, "release"), ""),
		},
		terminal(args = [], override = {}) {
			const term = spawn(process.execPath, [...preloads(), "desk.ts", ...args], {
				cwd: app,
				stdio: ["pipe", "pipe", "pipe"],
				env: environment(override),
			});
			servers.add(term);
			let printed = "";
			term.stdout!.on("data", (d) => (printed += d));
			term.stderr!.on("data", (d) => (printed += d));
			const exited = new Promise<number | null>((resolve) => term.once("close", (code) => resolve(code)));
			return {
				type: (line) => void term.stdin!.write(`${line}\n`),
				end: () => void term.stdin!.end(),
				async waitFor(pattern, what = String(pattern)) {
					for (let i = 0; i < 200; i++) {
						if (pattern.test(printed)) return;
						if (term.exitCode !== null) break;
						await new Promise((r) => setTimeout(r, 100));
					}
					if (pattern.test(printed)) return;
					throw new Error(`the terminal never showed ${what}:\n${printed.slice(-2000)}`);
				},
				output: () => printed,
				exited,
			};
		},
	};
	return desk;
}

export const count = (desk: Desk, provider: string) => desk.requests().filter((r) => r.provider === provider).length;

