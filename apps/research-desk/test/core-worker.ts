// Test support: the real core.ts (openDesk) in child processes, in a temporary copy of the app with an empty HOME and a
// fake key, so lock and start-up behaviour can be tested across processes. An optional preload pauses a child right
// after it has read the lock file, so two starters can be made to see the same dead owner's lock (the decisive
// interleaving) instead of hoping for it. Nothing here is test-only code in the app itself.
import { type ChildProcess, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const appSource = process.env.APP_SRC ?? join(here, "..");
const nodeModules = join(here, "..", "node_modules");
const roots: string[] = [];
const children = new Set<ChildProcess>();
after(() => {
	for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

export type TempApp = { root: string; app: string; data: string; lock: string; signals: string; home: string };

// The child: open the desk in a given way and report as JSON lines. It never asks a question, so no provider is
// contacted. It gives up after a minute, so it cannot outlive a failed test for long.
const WORKER = `
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [coreUrl, mode, signals, lockPath] = process.argv.slice(2);
setTimeout(() => process.exit(3), 60_000).unref();
const say = (o) => console.log(JSON.stringify(o));
const until = async (check) => { while (!check()) await new Promise((r) => setTimeout(r, 20)); };
const kind = (e) => (/already open/i.test(e.message) ? "refused" : "error");
const { openDesk } = await import(coreUrl);
if (mode === "hold") {
	let desk;
	try { desk = await openDesk("terminal"); say({ result: "won" }); }
	catch (e) { say({ result: kind(e), message: e.message }); }
	writeFileSync(join(signals, "tried-" + process.pid), "");
	if (desk) { await until(() => existsSync(join(signals, "release"))); await desk.close(); }
} else if (mode === "double") {
	const first = await openDesk("terminal");
	try { const second = await openDesk("browser"); say({ result: "second opened" }); await second.close(); }
	catch (e) { say({ result: "second " + kind(e), message: e.message }); }
	await first.close();
} else if (mode === "together") {
	const both = await Promise.allSettled([openDesk("terminal"), openDesk("browser")]);
	say({ result: both.map((r) => (r.status === "fulfilled" ? "opened" : kind(r.reason))).sort().join(",") });
	for (const r of both) if (r.status === "fulfilled") await r.value.close();
} else if (mode === "ownpid") {
	// A lock left by an earlier process that had this same id (ids are reused), then an ordinary open.
	writeFileSync(lockPath, JSON.stringify({ pid: process.pid, owner: "terminal" }));
	try { const desk = await openDesk("terminal"); say({ result: "won" }); await desk.close(); }
	catch (e) { say({ result: kind(e), message: e.message }); }
} else if (mode === "latefail") {
	// Opening fails after the database is open (an unreadable pending.json), in a process that keeps running.
	const { mkdirSync } = await import("node:fs");
	const { execFileSync } = await import("node:child_process");
	const data = join(lockPath, "..");
	mkdirSync(data, { recursive: true });
	writeFileSync(join(data, "pending.json"), "{ not json");
	let message;
	try { await openDesk("terminal"); } catch (e) { message = e.message; }
	// Seen from outside the code: is the database file still open in this process?
	const open = execFileSync("lsof", ["-Fn", "-p", String(process.pid)], { encoding: "utf8" });
	const dbOpen = open.split("\\n").some((l) => l.startsWith("n") && l.includes("desk.sqlite"));
	const lockLeft = existsSync(lockPath);
	(await import("node:fs")).rmSync(join(data, "pending.json"));
	let retry;
	try { const desk = await openDesk("terminal"); retry = "opened"; await desk.close(); await desk.close(); }
	catch (e) { retry = kind(e) + ": " + e.message; }
	say({ result: message ? "failed" : "opened", message, dbOpen, lockLeft, retry, lockAfterClose: existsSync(lockPath) });
} else if (mode === "failopen") {
	try { await openDesk("terminal"); say({ result: "opened" }); }
	catch (e) { say({ result: "failed", message: e.message, lockLeft: existsSync(lockPath) }); }
}
process.exit(0);
`;

// The preload: after a child's first read of the lock file, record that it has read it, and wait until the test lets
// it go. Synchronous, because the lock code is synchronous. The paused time does not count on the child's clock
// (performance.now), so the lock's own 2 s limit is not used up while the test holds it. If the test never lets it go,
// the child fails loudly instead of carrying on.
const BARRIER = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const dir = process.env.LOCK_BARRIER;
const realRead = fs.readFileSync;
const realNow = performance.now.bind(performance);
let pausedFor = 0;
performance.now = () => realNow() - pausedFor;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
let paused = false;
fs.readFileSync = function (path, ...rest) {
	const result = realRead.call(this, path, ...rest);
	if (dir && !paused && String(path).endsWith("/data/desk.lock")) {
		paused = true;
		fs.writeFileSync(dir + "/read-" + process.pid, "");
		const start = realNow();
		while (!fs.existsSync(dir + "/go-" + process.pid)) {
			if (realNow() - start > 60_000) { console.error("barrier: never released"); process.exit(4); }
			sleep(10);
		}
		pausedFor += realNow() - start;
	}
	return result;
};
syncBuiltinESMExports();
`;

// Another preload: the lock keeps "appearing and vanishing" (every link finds it, every read finds it gone), the churn
// a bounded attempt must give up on.
const CHURN = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const realLink = fs.linkSync, realRead = fs.readFileSync;
const isLock = (p) => String(p).endsWith("/data/desk.lock");
fs.linkSync = function (from, to) {
	if (isLock(to)) throw Object.assign(new Error("EEXIST: injected"), { code: "EEXIST" });
	return realLink.call(this, from, to);
};
fs.readFileSync = function (path, ...rest) {
	if (isLock(path)) throw Object.assign(new Error("ENOENT: injected"), { code: "ENOENT" });
	return realRead.call(this, path, ...rest);
};
syncBuiltinESMExports();
`;

export function makeApp(): TempApp {
	const root = mkdtempSync(join(tmpdir(), "desk-core-"));
	roots.push(root);
	const app = join(root, "apps", "research-desk");
	mkdirSync(app, { recursive: true });
	mkdirSync(join(root, "research"));
	const home = join(root, "home"); // empty: no ~/.pi/agent/auth.json, so only the fake key exists
	mkdirSync(home);
	const signals = join(root, "signals");
	mkdirSync(signals);
	for (const f of ["core.ts", "models.ts", "package.json"]) cpSync(join(appSource, f), join(app, f));
	symlinkSync(nodeModules, join(app, "node_modules"));
	writeFileSync(join(root, "worker.mjs"), WORKER);
	writeFileSync(join(root, "barrier.mjs"), BARRIER);
	writeFileSync(join(root, "churn.mjs"), CHURN);
	const data = join(app, "data");
	return { root, app, data, lock: join(data, "desk.lock"), signals, home };
}

export type Worker = { pid: number; result: () => Promise<{ result: string; message?: string; lockLeft?: boolean }>; exited: Promise<number | null> };

/** One child running worker.mjs in `mode`. `barrier` pauses it after its first read of the lock file. */
export function runWorker(t: TempApp, mode: string, { barrier = false, key = true, churn = false } = {}): Worker {
	const child = spawn(
		process.execPath,
		[...(barrier ? ["--import", pathToFileURL(join(t.root, "barrier.mjs")).href] : []),
			...(churn ? ["--import", pathToFileURL(join(t.root, "churn.mjs")).href] : []), join(t.root, "worker.mjs"),
			pathToFileURL(join(t.app, "core.ts")).href, mode, t.signals, t.lock],
		{
			env: { PATH: process.env.PATH!, HOME: t.home, ...(key ? { OPENROUTER_API_KEY: "fake-openrouter-key" } : {}), ...(barrier ? { LOCK_BARRIER: t.signals } : {}) },
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	children.add(child);
	let out = "";
	let err = "";
	child.stdout!.on("data", (d) => (out += d));
	child.stderr!.on("data", (d) => (err += d));
	const exited = new Promise<number | null>((resolve) => child.once("close", (code) => resolve(code)));
	const result = async () => {
		for (let i = 0; i < 1500; i++) {
			const line = out.split("\n").find((l) => l.startsWith("{"));
			if (line) return JSON.parse(line);
			if (child.exitCode !== null) break;
			await new Promise((r) => setTimeout(r, 20));
		}
		throw new Error(`worker gave no result (exit ${child.exitCode}):\n${out}\n${err}`);
	};
	return { pid: child.pid!, result, exited };
}

export async function waitFor(check: () => boolean, what: string, ms = 30_000): Promise<void> {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 20));
	}
}

export const touch = (path: string) => writeFileSync(path, "");
export const exists = existsSync;
