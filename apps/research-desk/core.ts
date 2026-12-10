// Research Desk core: the Pi Durable harness, the tools, and one durable `ask()`.
// Both front ends use it: desk.ts (terminal) and server.ts (browser).
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { type ModelOption, type ModelRef, nextFallback, sameModel, setUpModels, startModel, worthSwitching } from "./models.ts";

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

export function listNoteFiles(): string[] {
	return readdirSync(notesDir).filter((f) => f.endsWith(".md")).sort();
}

/** Read a note by file name; basename() keeps it inside the notes folder. */
export function readNoteFile(file: string): string | undefined {
	const path = join(notesDir, basename(file));
	return path.endsWith(".md") && existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

const saveNote = defineTool({
	name: "save_note",
	description: "Save a Markdown research note to the research folder. Overwrites a note with the same title.",
	parameters: obj({ title: str(), body: str() }),
	// Writing the same file twice gives the same result, so a crash mid-call can safely rerun it.
	replay: "safe",
	execute: async ({ title, body }) => {
		const file = noteFile(title);
		writeFileSync(join(notesDir, file), noteContent(title, body));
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

// Pi Durable allows one process to own a storage at a time. The lock file stops the terminal
// app and the web server from opening the same database together.
function takeLock(owner: string): void {
	// Write the lock under a private name, then hard-link it into place. link() fails if the lock
	// exists, atomically, so two processes starting together cannot both win, and a lock that
	// exists is always complete (never caught half-written).
	const temp = `${lockFile}.${process.pid}`;
	writeFileSync(temp, JSON.stringify({ pid: process.pid, owner }));
	try {
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				linkSync(temp, lockFile);
				return;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
			let held: { pid: number; owner: string } | undefined;
			try {
				held = JSON.parse(readFileSync(lockFile, "utf8"));
			} catch {
				continue; // removed meanwhile by another process: just try linking again
			}
			if (held && isAlive(held.pid) && held.pid !== process.pid) {
				throw new Error(`Research Desk is already open in the ${held.owner} (pid ${held.pid}). Close it first.`);
			}
			rmSync(lockFile, { force: true }); // stale: its process is gone; try once more
		}
		throw new Error("Could not take the Research Desk lock; try again.");
	} finally {
		rmSync(temp, { force: true });
	}
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0); // signal 0 only checks that the process exists
		return true;
	} catch {
		return false;
	}
}

function releaseLock(): void {
	try {
		const held = JSON.parse(readFileSync(lockFile, "utf8")) as { pid: number };
		if (held.pid === process.pid) rmSync(lockFile, { force: true });
	} catch {
		// already gone
	}
}

// --- The desk ----------------------------------------------------------------------------

/**
 * One question. `step` and `tried` record the broker's fallbacks so far; they are saved in pending.json
 * before each switch, so a restart resumes the same fallback instead of starting the chain again.
 */
export type Job = { content: string; requestId: string; step?: number; tried?: string[] };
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
	takeLock(owner);
	process.on("exit", releaseLock);

	const { models, options, fallback } = setUpModels();
	const registry = createRegistry();
	registry.install(ResearchDesk);

	const storage = await openNodeSqliteStorage(join(dataDir, "desk.sqlite"));
	const harness = await Harness.open(storage, { models, registry }, context);
	const root = await harness.root(context, { agent: { model: options[0]! } });
	// Start with DESK_PROVIDER/DESK_MODEL if set, else the model chosen last time (Pi Durable stores it per conversation).
	const stored = (await harness.snapshot(AgentDoc, root.id, context))?.model;
	let current: ModelRef = startModel(options, stored);
	// A fallback that was running when the process stopped wins over the start-up choice: resume() below
	// re-sends its interrupted request, and it must go to the provider the broker had switched to.
	const interrupted = existsSync(pendingFile) ? (JSON.parse(readFileSync(pendingFile, "utf8")) as Job) : undefined;
	const inFlight = interrupted?.step ? options.find((o) => o.provider === interrupted.tried?.at(-1)) : undefined;
	if (inFlight) current = inFlight;
	if (!sameModel(stored, current)) await root.configure({ model: current }, context);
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
			writeFileSync(pendingFile, JSON.stringify({ ...job, step, tried: [...tried] }));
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

	async function close(): Promise<void> {
		await harness.close(context);
		releaseLock();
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
