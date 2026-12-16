// Research Desk core: the Pi Durable harness, the tools, and one durable `ask()`.
// Both front ends use it: desk.ts (terminal) and server.ts (browser).
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import {
	AgentDoc,
	AssistantEntry,
	createRegistry,
	defineExtension,
	defineSignal,
	defineTool,
	Harness,
	hook,
	LiveDoc,
	type LiveState,
	section,
	ToolTask,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { bool, obj, str } from "@earendil-works/pi-schema";
import { defaultModel, type ModelOption, type ModelRef, nextFallback, sameModel, setUpModels, startModel, worthSwitching } from "./models.ts";

const context = BACKGROUND_CONTEXT;
const here = dirname(fileURLToPath(import.meta.url));
/** The app version, from package.json: the one place to change it. */
export const VERSION: string = JSON.parse(readFileSync(join(here, "package.json"), "utf8")).version;
const dataDir = join(here, "data");
export const notesDir = join(here, "..", "..", "research"); // the repo-level research folder
export const pendingFile = join(dataDir, "pending.json");
const lockFile = join(dataDir, "desk.lock");

// --- Notes and tools ---------------------------------------------------------------------

const slug = (title: string) =>
	title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "note";

// Notes are plain files in the notes folder, and only regular files there count: a symlink (which could lead outside
// the folder) or a special file such as a FIFO (which could block a read forever) is refused, on read and on write.

export function listNoteFiles(): string[] {
	return readdirSync(notesDir, { withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(".md")) // isFile() is false for a symlink
		.map((entry) => entry.name)
		.sort();
}

/**
 * Read a note by file name; basename() keeps it inside the notes folder. Undefined if it is missing, or is not a
 * regular file: opened without following a symlink and without waiting on a FIFO, then checked on the opened file.
 * Any other failure (no permission, an I/O error) is thrown, never taken for "missing": otherwise the approval gate
 * would treat an unreadable note as new and let a save replace it without asking.
 */
export function readNoteFile(file: string): string | undefined {
	const path = join(notesDir, basename(file));
	if (!path.endsWith(".md")) return undefined;
	let fd: number;
	try {
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return undefined; // missing
		if (code === "ELOOP" || code === "EMLINK") return undefined; // a symlink: refused (the writer refuses it too)
		throw error;
	}
	try {
		return fstatSync(fd).isFile() ? readFileSync(fd, "utf8") : undefined;
	} finally {
		closeSync(fd);
	}
}

/**
 * Write a note whole or not at all: into a private temporary file in the notes folder, then renamed into place, so a
 * crash never leaves a half-written note (at worst a hidden leftover, removed at the next start). Refuses to replace
 * anything that is not a regular file; rename never follows a symlink.
 */
function writeNoteFile(file: string, content: string): void {
	const path = join(notesDir, basename(file));
	try {
		if (!lstatSync(path).isFile()) throw new Error(`research/${basename(file)} is not a regular note file; it was not changed.`);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const temp = join(notesDir, `.${basename(file)}.${process.pid}.${randomUUID()}.tmp`);
	try {
		writeFileSync(temp, content, { flag: "wx" });
		renameSync(temp, path);
	} catch (error) {
		rmSync(temp, { force: true });
		throw error;
	}
}

/** Hidden leftovers of writes cut off by a crash. Only the lock's owner calls this, so none is in use. */
function removeNoteLeftovers(): void {
	for (const name of readdirSync(notesDir)) {
		if (/^\..+\.md\.\d+\.[0-9a-f-]{36}\.tmp$/.test(name)) rmSync(join(notesDir, name), { force: true });
	}
}

const saveNote = defineTool({
	name: "save_note",
	description: "Save a Markdown research note to the research folder. Overwrites a note with the same title.",
	parameters: obj({ title: str(), body: str() }),
	// Writing the same file twice gives the same result, so a crash mid-call can safely rerun it.
	replay: "safe",
	// One save at a time within a reply: two saves to the same file must not both pass the "is it new?" check before
	// either writes (Pi Durable runs a reply's tool calls in parallel by default).
	executionMode: "sequential",
	execute: async ({ title, body }) => {
		const file = noteFile(title);
		writeNoteFile(file, noteContent(title, body));
		return { output: [{ type: "text", text: `Saved research/${file}` }] };
	},
});

/** The file save_note writes for a title. */
export const noteFile = (title: string) => `${slug(title)}.md`;

/** The exact text save_note writes: a title heading unless the model already started the body with one. */
export function noteContent(title: string, body: string): string {
	const text = body.trim();
	return text.startsWith("# ") ? `${text}\n` : `# ${title}\n\n${text}\n`;
}

const listNotes = defineTool({
	name: "list_notes",
	description: "List the notes already saved in the research folder.",
	parameters: obj({}),
	replay: "safe",
	execute: async () => {
		const files = listNoteFiles();
		return { output: [{ type: "text", text: files.length ? files.join("\n") : "(no notes yet)" }] };
	},
});

const readNote = defineTool({
	name: "read_note",
	description: "Read one saved note by its file name, e.g. crdts.md.",
	parameters: obj({ file: str() }),
	replay: "safe",
	execute: async ({ file }) => {
		const text = readNoteFile(file);
		if (text === undefined) throw new Error(`No note named ${file}`);
		return { output: [{ type: "text", text }] };
	},
});

// --- Approval before overwriting a note ------------------------------------------------------

/** Your answer to "overwrite this note?", delivered to the waiting tool call with harness.signal(). */
const Approval = defineSignal({ name: "desk.approval", version: 1, schema: obj({ allow: bool() }) });
const APPROVAL_DAYS = 1;

/**
 * The approval is for this exact change: the file and the full text that would replace it. Signals go to one
 * tool task, so with the task it identifies conversation, call and content; changed content needs a new answer.
 */
export const approvalKey = (file: string, content: string) =>
	`overwrite-${createHash("sha256").update(`${file}\0${content}`).digest("hex").slice(0, 32)}`;

/** What a pending approval would change, worked out from the call's arguments. */
function proposedChange(args: unknown) {
	const { title, body } = (args ?? {}) as { title?: unknown; body?: unknown };
	if (typeof title !== "string" || typeof body !== "string") return undefined;
	const file = noteFile(title);
	return { file, title, proposed: noteContent(title, body), existing: readNoteFile(file) };
}

/**
 * Parks save_note before it runs when it would replace a note with different text, until you answer or a day
 * passes. The parked call holds no process and survives restarts; every wake runs this again from the top.
 */
const approvalGate = hook(ToolTask, {
	beforeTool: async (call, api, context) => {
		if (call.name !== "save_note") return undefined;
		const change = proposedChange(call.arguments);
		if (!change || change.existing === undefined || change.existing === change.proposed) return undefined; // new note, or no change
		const key = approvalKey(change.file, change.proposed);
		const answer = await api.readSignal(Approval, key, context);
		const until = await api.memo(`desk.approval.until.${key}`, api.now() + APPROVAL_DAYS * 86_400_000, context);
		if (answer === undefined) return { sleep: { signals: [Approval.key(key)], until } };
		if (answer.kind === "expired") return { block: `No answer within ${APPROVAL_DAYS} day: research/${change.file} was not changed.` };
		return answer.value.allow ? undefined : { block: `The user declined: research/${change.file} was not changed.` };
	},
});

const ResearchDesk = defineExtension({
	name: "research-desk",
	tools: [saveNote, listNotes, readNote],
	hooks: [approvalGate],
	sections: [
		section(
			"preamble",
			() =>
				"You are a concise research assistant. Answer clearly. When an answer is worth keeping, " +
				"save it with save_note (a short title, a well-structured Markdown body). Check list_notes " +
				"before duplicating a topic.",
			{ tag: false },
		),
	],
});

// --- Single owner ------------------------------------------------------------------------

// Pi Durable allows one process to own a storage at a time. The lock file stops the terminal app and the web server
// (or two copies of either) from opening the same database together, and stops one process opening it twice.
//
// The lock is written under a private name and hard-linked into place: link() fails if the lock exists, so two
// starters cannot both win, and a lock that exists is always complete. A lock whose process has died is taken over
// under an exclusive guard (desk.lock.takeover), and removed only if it is still exactly the lock that was found dead,
// so a starter that read an old lock can never remove a newer owner's. Each lock carries a random token: only its
// owner releases it.
const guardFile = `${lockFile}.takeover`;
const TAKEOVER_WAIT_MS = 2_000;
let lockToken: string | undefined;
let exitHookInstalled = false;
const now = () => performance.now(); // a clock that is not moved by setting the time

type Holder = { pid: number; owner: string; token?: string };
const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** The raw contents and holder of a lock or guard file, undefined if it is missing. Throws if unrecognisable. */
function readHolder(path: string): { raw: string; holder: Holder } | undefined {
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	try {
		const holder = JSON.parse(raw) as Holder;
		if (Number.isInteger(holder.pid) && holder.pid > 0) return { raw, holder };
	} catch {
		// falls through: not a lock this code wrote
	}
	throw new Error(`${path} is not a recognisable Research Desk lock. If no Research Desk is running, remove it and start again.`);
}

function takeLock(owner: string): string {
	const token = randomUUID();
	const mine = `${lockFile}.${process.pid}.${token}`;
	writeFileSync(mine, JSON.stringify({ pid: process.pid, owner, token }));
	try {
		const deadline = now() + TAKEOVER_WAIT_MS;
		for (;;) {
			// One deadline for the whole attempt, checked on every pass (also when a lock comes and goes).
			if (now() >= deadline) throw new Error("Research Desk is being opened by another process. Try again.");
			try {
				linkSync(mine, lockFile);
				return token;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
			const found = readHolder(lockFile);
			if (!found) continue; // released meanwhile: link again
			const { holder } = found;
			// Our own id: if this process holds the lock, it is a second open here; if not, the lock was left by an earlier
			// process that had the same id (ids are reused), so it is dead.
			if (holder.pid === process.pid && lockToken !== undefined) throw new Error("Research Desk is already open in this process.");
			if (holder.pid !== process.pid && isAlive(holder.pid)) throw new Error(`Research Desk is already open in the ${holder.owner} (pid ${holder.pid}). Close it first.`);
			takeOverDead(found.raw, deadline, token);
		}
	} finally {
		rmSync(mine, { force: true });
	}
}

/** Remove a dead owner's lock, if it is still exactly that lock, while holding the takeover guard. */
function takeOverDead(deadRaw: string, deadline: number, token: string): void {
	const mine = `${guardFile}.${process.pid}.${token}`;
	writeFileSync(mine, JSON.stringify({ pid: process.pid, owner: "takeover", token }));
	try {
		for (;;) {
			if (now() >= deadline) throw new Error("Research Desk is being opened by another process. Try again.");
			try {
				linkSync(mine, guardFile);
				break;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
			const guard = readHolder(guardFile);
			if (!guard) continue; // released meanwhile
			if (isAlive(guard.holder.pid)) {
				sleepSync(25); // another starter is taking over now: let the caller look at the lock again
				return;
			}
			// Its owner has gone. A takeover that finished removes its guard before its process ends, so a guard still
			// there, unchanged, was left by a crash: never removed automatically.
			if (readHolder(guardFile)?.raw === guard.raw) {
				throw new Error(`${guardFile} was left by a start that crashed while taking over the lock. If no Research Desk is running, remove it and start again.`);
			}
		}
	} finally {
		rmSync(mine, { force: true });
	}
	try {
		if (readHolder(lockFile)?.raw === deadRaw) rmSync(lockFile, { force: true });
	} finally {
		rmSync(guardFile, { force: true }); // our own guard
	}
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0); // signal 0 only checks that the process exists
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM"; // exists, but belongs to someone else
	}
}

/** Remove the lock taken with `token` (by default the one this process holds), only if the file is still that lock. */
function releaseLock(token = lockToken): void {
	if (!token) return;
	try {
		if (readHolder(lockFile)?.holder.token === token) rmSync(lockFile, { force: true });
	} catch {
		// unrecognisable: not ours to remove
	}
	if (lockToken === token) lockToken = undefined;
}

// --- The desk ----------------------------------------------------------------------------

/**
 * One question. `step` and `tried` record the broker's fallbacks so far; they are saved in pending.json
 * before each switch, so a restart resumes the same fallback instead of starting the chain again.
 */
export type Job = { content: string; requestId: string; step?: number; tried?: string[]; target?: ModelRef };
export type AskEvent =
	| { type: "text"; delta: string }
	| { type: "tool"; name: string }
	| { type: "model"; model: ModelOption | ModelRef; reason: string } // the broker switched provider
	| { type: "approval"; approval: PendingApproval }; // a note overwrite waits for your answer

/** A save_note waiting for "overwrite this note?". `id` names the waiting tool task. */
export type PendingApproval = { id: string; file: string; title: string; proposed: string; existing: string };
export type AskResult = { ok: true; text: string } | { ok: false; reason: string; detail?: string };
export type HistoryItem = { role: "user" | "assistant"; text: string; tools: string[] };

export const textOf = (message: AssistantMessage | undefined) =>
	message?.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("") ?? "";

export async function openDesk(owner: "terminal" | "browser") {
	mkdirSync(dataDir, { recursive: true });
	mkdirSync(notesDir, { recursive: true });
	const token = takeLock(owner);
	lockToken = token;
	if (!exitHookInstalled) {
		exitHookInstalled = true;
		process.once("exit", () => releaseLock());
	}
	try {
		return await openLocked(token);
	} catch (error) {
		// Opening failed half-way: give the lock back now, not only when the process exits.
		releaseLock(token);
		throw error;
	}
}

async function openLocked(token: string) {
	removeNoteLeftovers();
	const { models, options, fallback } = setUpModels();
	const registry = createRegistry();
	registry.install(ResearchDesk);

	const storage = await openNodeSqliteStorage(join(dataDir, "desk.sqlite"));
	const harness = await Harness.open(storage, { models, registry }, context);
	let root: Awaited<ReturnType<typeof harness.root>>;
	let current: ModelRef;
	try {
		root = await harness.root(context, { agent: { model: options[0]! } });
		const stored = (await harness.snapshot(AgentDoc, root.id, context))?.model;
		const interrupted = existsSync(pendingFile) ? (JSON.parse(readFileSync(pendingFile, "utf8")) as Job) : undefined;
		if (interrupted) {
			// A question a crash interrupted keeps the model it was using, which resume() below sends its request to:
			// the fallback step's target if the broker had switched, else the conversation's own model. It is never
			// replaced because that provider's key has gone (then it ends unanswered, or moves only to a fallback
			// you allowed), nor by a start-up choice: either would send the conversation to another company.
			// A record from before `target` was recorded names only the provider: its default model is the one the
			// broker chose (also when that provider has no key now: then the question ends unavailable, never on the
			// provider the record had moved away from).
			const reached = interrupted.tried?.at(-1);
			const fallbackTarget = interrupted.step
				? (interrupted.target ?? options.find((o) => o.provider === reached) ?? (reached ? defaultModel(reached) : undefined))
				: undefined;
			current = fallbackTarget ?? stored ?? startModel(options, stored);
			const wanted = process.env.DESK_PROVIDER;
			if (wanted && (wanted !== current.provider || (process.env.DESK_MODEL && process.env.DESK_MODEL !== current.modelId))) {
				console.log(
					`Note: a question was interrupted on ${current.provider}/${current.modelId}; it resumes there (it may still end ` +
						`unanswered, or move to a fallback you allowed). DESK_PROVIDER/DESK_MODEL are not applied for this run: ` +
						`choose a model in the app once it has finished, or restart.`,
				);
			}
		} else {
			// Start with DESK_PROVIDER/DESK_MODEL if set, else the model chosen last time (stored per conversation).
			current = startModel(options, stored);
		}
		if (!sameModel(stored, current)) await root.configure({ model: current }, context);
	} catch (error) {
		await harness.close(context).catch(() => {}); // the caller releases the lock
		throw error;
	}
	const describe = (ref: ModelRef): ModelOption =>
		options.find((o) => sameModel(o, ref)) ?? { ...ref, label: ref.modelId };

	/** Switch model for the next request. Pi Durable stores it, so it survives restarts. */
	async function setModel(ref: ModelRef): Promise<ModelOption> {
		const option = options.find((o) => sameModel(o, ref));
		if (!option) throw new Error(`Unknown model ${ref.provider}/${ref.modelId}`);
		await root.configure({ model: { provider: option.provider, modelId: option.modelId } }, context);
		current = option;
		return option;
	}
	harness.resume(); // finish any work a previous process left behind

	/**
	 * One question, answered durably. The job is written to pending.json before it is submitted, so
	 * if this process dies, the next start resubmits the same requestId and finishes it.
	 */
	async function ask(job: Job, onEvent: (event: AskEvent) => void = () => {}): Promise<AskResult> {
		writeFileSync(pendingFile, JSON.stringify(job));

		// Stream the answer and tool activity from the committed pi.live document.
		let printed = "";
		const shownTools = new Set<string>();
		const announced = new Set<string>(); // approvals already reported
		const live = (await harness.watchDoc(LiveDoc, root.id, context))!;
		const onLive = async (value: LiveState | undefined) => {
			const newTools = (value?.tools ?? []).filter((tool) => !shownTools.has(tool.callId));
			if (newTools.length > 0) {
				// Partials are committed at most every ~100 ms, so the last few words before a tool call
				// may never have streamed. The finished message is committed with the tool calls: send
				// whatever of it the stream missed before announcing the tools.
				const { messages } = await root.context(context);
				const callId = newTools[0]!.callId;
				const caller = messages.findLast(
					(m) => m.role === "assistant" && m.content.some((c) => c.type === "toolCall" && c.id === callId),
				) as AssistantMessage | undefined;
				const full = textOf(caller); // "" if not found: then nothing extra is sent
				if (full.length > printed.length && full.startsWith(printed)) {
					onEvent({ type: "text", delta: full.slice(printed.length) });
				}
				for (const tool of newTools) {
					shownTools.add(tool.callId);
					onEvent({ type: "tool", name: tool.name });
				}
				printed = ""; // the next generation streams a fresh message
			}
			if ((value?.tools ?? []).some((t) => t.status === "sleeping" && !announced.has(t.callId))) {
				for (const approval of await approvals()) {
					if (!announced.has(approval.callId)) onEvent({ type: "approval", approval: approval.pending });
					announced.add(approval.callId);
				}
			}
			const text = textOf(value?.generation?.message as AssistantMessage | undefined);
			if (text.length > printed.length && text.startsWith(printed)) {
				onEvent({ type: "text", delta: text.slice(printed.length) });
				printed = text;
			}
		};
		// The state as it is now, then every change. On a restart the question may already be waiting (for an
		// approval, say), and a state that doesn't change would never be reported by the watch alone.
		await onLive(live.value);
		live.start(async (call) => {
			if (call.kind === "value") await onLive(call.value);
		});

		const submission = await root.submit(
			{ type: "input", content: job.content, requestId: job.requestId },
			context,
		);
		let settled = await submission.wait(context);
		let failure = live.value?.runFailure; // why the run ended without an answer, if it did

		// The broker: when the provider can't serve us (no credits, bad key, rate limit), switch to the next
		// provider you allowed and continue the same run. A `continue` answers the question already in the
		// transcript, so the question is never added twice. Each fallback step has its own request ID and is
		// recorded in pending.json first, so after a restart the same step is found again (an interrupted model
		// request is still sent again; that is Pi Durable's retry, not a second question).
		const tried = new Set(job.tried ?? [current.provider]);
		let step = job.step ?? 0;
		const fallbackStep = async (n: number) => {
			await root.waitForIdle(context); // a continue is refused while the previous run is still winding down
			const request = { type: "continue", requestId: `${job.requestId}#fallback-${n}` } as const;
			return (await root.submit(request, context)).wait(context);
		};
		if (step > 0 && settled.status === "unanswered") {
			settled = await fallbackStep(step); // resuming: the step that was running when the process stopped
			failure = live.value?.runFailure;
		}
		while (settled.status === "unanswered" && worthSwitching(failure?.reason, failure?.detail)) {
			const next = nextFallback(options, fallback, tried);
			if (!next) break;
			tried.add(next.provider);
			step += 1;
			// Recorded before switching, with the exact model, so a restart resumes this step on this model.
			writeFileSync(pendingFile, JSON.stringify({ ...job, step, tried: [...tried], target: { provider: next.provider, modelId: next.modelId } }));
			const why = `${current.provider} failed: ${String(failure?.detail ?? failure?.reason).slice(0, 120)}`;
			await setModel(next);
			onEvent({ type: "model", model: next, reason: why });
			printed = "";
			settled = await fallbackStep(step);
			failure = live.value?.runFailure;
		}
		await live.stop();
		rmSync(pendingFile, { force: true });

		if (settled.status === "done" && (settled.type === "input" || settled.type === "continue")) {
			const entry = await root.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
			const text = textOf(entry?.model?.[0] as AssistantMessage);
			// The last stream window may not have been committed as a partial; send the rest.
			if (text.startsWith(printed) && text.length > printed.length) {
				onEvent({ type: "text", delta: text.slice(printed.length) });
			}
			return { ok: true, text };
		}
		const reason = (settled as { reason?: string }).reason ?? settled.status;
		if (reason === "aborted") await noteCancelled(job.content);
		return { ok: false, reason, detail: failure?.detail ? String(failure.detail).slice(0, 500) : undefined };
	}

	/**
	 * A cancelled question stays in the transcript (its cut-off answer does not), so the next run would see
	 * it unanswered and answer it first. Say plainly that it was cancelled. A write appends without asking
	 * the model anything; its `model` message is what the model will see from now on.
	 */
	async function noteCancelled(question: string): Promise<void> {
		const note = `(I cancelled my previous question, "${question.slice(0, 200)}". Don't answer it.)`;
		const write = await root.submit(
			{ type: "write", entry: { kind: "desk.cancelled", data: { question }, model: [{ role: "user", content: note, timestamp: Date.now() }] } },
			context,
		);
		await write.wait(context);
	}

	/** A question a killed process left unfinished, if any. */
	function pendingJob(): Job | undefined {
		return existsSync(pendingFile) ? JSON.parse(readFileSync(pendingFile, "utf8")) : undefined;
	}

	/** The conversation as the model sees it: questions, answers, and the tools each answer used. */
	async function history(): Promise<HistoryItem[]> {
		const { messages } = await root.context(context);
		const items: HistoryItem[] = [];
		for (const m of messages) {
			if (m.role === "user") {
				const text =
					typeof m.content === "string"
						? m.content
						: m.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("");
				items.push({ role: "user", text, tools: [] });
			} else if (m.role === "assistant") {
				const tools = m.content.flatMap((c) => (c.type === "toolCall" ? [c.name] : []));
				const text = textOf(m);
				// One answer can span several model turns (text, tools, more text); merge them.
				const last = items.at(-1);
				if (last?.role === "assistant") {
					last.text = [last.text, text].filter(Boolean).join("\n\n");
					last.tools.push(...tools);
				} else {
					items.push({ role: "assistant", text, tools });
				}
			}
		}
		return items;
	}

	let closed = false;
	/** Close the desk and release this desk's own lock. Closing twice does nothing the second time. */
	async function close(): Promise<void> {
		if (closed) return;
		closed = true;
		await harness.close(context);
		releaseLock(token);
	}

	// --- Approvals: parked save_note calls waiting for "overwrite this note?" ---

	async function approvals() {
		const live = await harness.snapshot(LiveDoc, root.id, context);
		const parked = (live?.tools ?? []).filter((t) => t.status === "sleeping" && t.name === "save_note" && t.taskId !== undefined);
		if (parked.length === 0) return [];
		const calls = (await messages()).flatMap((m) => (m.role === "assistant" ? m.content : []));
		return parked.flatMap((slot) => {
			// The latest call with this id: some providers reuse ids like "call_0" across turns, and a parked call
			// always belongs to the current turn.
			const call = calls.findLast((c) => c.type === "toolCall" && c.id === slot.callId);
			const change = call?.type === "toolCall" ? proposedChange(call.arguments) : undefined;
			if (!change || change.existing === undefined) return [];
			const pending: PendingApproval = { id: String(slot.taskId), ...change, existing: change.existing };
			return [{ pending, taskId: slot.taskId!, callId: slot.callId }];
		});
	}

	/** Answer a pending approval. The tool call wakes and writes the note, or is blocked. */
	async function decide(id: string, allow: boolean): Promise<string> {
		const match = (await approvals()).find((a) => a.pending.id === id);
		if (!match) throw new Error("No such pending approval (already answered, or it expired)");
		return harness.signal(match.taskId, Approval, approvalKey(match.pending.file, match.pending.proposed), { allow }, context);
	}

	// --- For other front ends and wire formats: raw messages, the live board, and cancel ---

	/**
	 * The saved transcript as pi-ai messages (user, assistant, toolResult), in the order they were saved.
	 * Not `context().messages`: that is the next model request, which moves the system prompt to the front
	 * and fills in placeholder error results for tools still running, so it is not append-only.
	 * System messages are left out; clients don't show them.
	 */
	async function messages(): Promise<Message[]> {
		return (await root.context(context)).contributions.flat().filter((m) => (m.role as string) !== "system");
	}

	/** Calls `listener` with the conversation's live state now and after every change, one call at a time. */
	async function watchLive(listener: (live: LiveState | undefined) => Promise<void> | void) {
		const watch = (await harness.watchDoc(LiveDoc, root.id, context))!;
		await listener(watch.value);
		watch.start(async (call) => {
			if (call.kind === "value") await listener(call.value);
		});
		return { stop: () => watch.stop() };
	}

	/** Stop the running answer, if any. The question settles unanswered with reason "aborted". */
	async function cancel(): Promise<void> {
		await root.abort(context);
	}

	return {
		/** The model the next request uses; the broker may change it. */
		get model(): ModelOption {
			return describe(current);
		},
		modelOptions: options,
		/** Providers the broker may switch to (DESK_FALLBACK), in order; empty means fallback is off. */
		fallback,
		setModel,
		/** save_note calls waiting for "overwrite this note?" */
		approvals: async () => (await approvals()).map((a) => a.pending),
		decide,
		ask,
		pendingJob,
		history,
		close,
		threadId: String(root.id),
		messages,
		watchLive,
		cancel,
	};
}
