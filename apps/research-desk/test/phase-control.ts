// Test-only preload for the program under test (makeDesk(..., { imports }) or the terminal): it stops the program at a
// named moment of a question's life, so a test can crash it exactly there (kill -9) or hold it there while the test
// acts (sends a cancel, say), instead of hoping that a sleep lands in the right place. Nothing here is in the app.
// Inactive unless PHASE or PENDING_TEAR is set, so it does nothing when the test runner loads this file by itself.
//
//   PHASE=<action>:<point>  action `kill`: kill -9 at that moment. Action `pause`: create PHASE_DIR/reached, then hold
//                           (without blocking the process) until PHASE_DIR/release exists. Action `fail`: the call
//                           at that moment throws (as a refused or failed storage call would). Only the first time.
//   PENDING_TEAR=<text>     the first write of data/pending.json (or its temporary file) whose content contains <text>
//                           writes only its first half, then the process is killed: a crash in the middle of the write.
//   PENDING_FAIL=<text>     the first such write throws instead (a full disk, say) and writes nothing.
//
// Points, each seen from outside the app (its calls into Pi Durable, or the file system):
//   watch           the app starts watching the conversation's live state (it does this before submitting a question)
//   switch:<name>   the model is about to be switched to provider <name> (the broker's fallback step)
//   answered        a question (input or continue) has just settled with an answer, before the app hears of it
//   abort           a conversation abort or a task abort is about to start
//   cancel-note     the "cancelled" note is about to be written
//   clear-record    data/pending.json is about to be removed (kill only: removal is synchronous)
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { Harness } from "@earendil-works/pi-durable";

const [action, ...rest] = (process.env.PHASE ?? "").split(":");
const point = rest.join(":");
const dir = process.env.PHASE_DIR ?? "";
let used = false;

function killNow(): never {
	process.kill(process.pid, "SIGKILL");
	for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000); // nothing more runs meanwhile
}

async function at(name: string): Promise<void> {
	if (used || !action || name !== point) return;
	used = true;
	if (action === "kill") killNow();
	if (action === "fail") throw new Error(`phase-control: injected failure at ${name}`);
	fs.writeFileSync(join(dir, "reached"), name);
	while (!fs.existsSync(join(dir, "release"))) await new Promise((r) => setTimeout(r, 10));
}

const isRecord = (path: unknown) => String(path).includes("/data/pending.json");

if (action) {
	type Any = (...args: any[]) => any;
	const wrap = (obj: Record<string, unknown>, name: string, around: (real: Any, args: any[]) => unknown) => {
		const real = (obj[name] as Any).bind(obj);
		obj[name] = (...args: any[]) => around(real, args);
	};
	const open = Harness.open.bind(Harness);
	(Harness as { open: Any }).open = async (...args: any[]) => {
		const harness = await open(...(args as Parameters<typeof open>));
		const h = harness as unknown as Record<string, unknown>;
		wrap(h, "abortTask", async (real, args) => (await at("abort"), real(...args)));
		wrap(h, "watchDoc", async (real, args) => (await at("watch"), real(...args)));
		wrap(h, "root", async (real, args) => {
			const conversation = (await real(...args)) as Record<string, unknown>;
			wrap(conversation, "abort", async (real, args) => (await at("abort"), real(...args)));
			wrap(conversation, "configure", async (real, args) => {
				const provider = (args[0] as { model?: { provider?: string } })?.model?.provider;
				if (provider) await at(`switch:${provider}`);
				return real(...args);
			});
			wrap(conversation, "submit", async (real, args) => {
				const draft = args[0] as { type: string; entry?: { kind?: string } };
				if (draft.type === "write" && draft.entry?.kind === "desk.cancelled") await at("cancel-note");
				const submission = (await real(...args)) as Record<string, unknown>;
				if (draft.type === "input" || draft.type === "continue") {
					wrap(submission, "wait", async (real, args) => {
						const settled = (await real(...args)) as { status: string };
						if (settled.status === "done") await at("answered");
						return settled;
					});
				}
				return submission;
			});
			return conversation;
		});
		return harness;
	};
	for (const name of ["rmSync", "unlinkSync"] as const) {
		const real = fs[name] as Any;
		(fs as unknown as Record<string, Any>)[name] = function (this: unknown, path: unknown, ...rest: unknown[]) {
			if (action === "kill" && point === "clear-record" && !used && String(path).endsWith("/data/pending.json")) {
				used = true;
				killNow();
			}
			return real.call(this, path, ...rest);
		};
	}
	syncBuiltinESMExports();
}

const tear = process.env.PENDING_TEAR;
const fail = process.env.PENDING_FAIL;
if (tear || fail) {
	const realWrite = fs.writeFileSync;
	let failed = false;
	fs.writeFileSync = function (this: unknown, path: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, ...rest: unknown[]) {
		const text = typeof data === "string" ? data : Buffer.from(data as Uint8Array).toString("utf8");
		if (tear && isRecord(path) && text.includes(tear)) {
			realWrite.call(this, path, text.slice(0, Math.floor(text.length / 2)));
			killNow();
		}
		if (fail && !failed && isRecord(path) && text.includes(fail)) {
			failed = true;
			throw Object.assign(new Error("ENOSPC: no space left on device (injected)"), { code: "ENOSPC" });
		}
		return realWrite.call(this, path, data, ...(rest as []));
	} as typeof fs.writeFileSync;
	syncBuiltinESMExports();
}
