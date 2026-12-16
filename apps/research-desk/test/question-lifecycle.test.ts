// A question's life, end to end and offline: cancelling it (live, and across crashes at each step of a cancel), one
// question at a time, and a question that a restart finds waiting. test/phase-control.ts stops the program at a named
// moment instead of hoping a sleep lands there; desk-harness.ts has the rest of the setup.
//
// Cancel is the core's (`desk.cancel()`): no front end of this app offers it yet. So a cancel is made by the real
// core.ts in a child process (core-worker.ts), in the same temporary app as the server, with the same fake network,
// request log and phase control; what it did is checked through the core and through the server (/api/messages).
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { makeApp, runWorker } from "./core-worker.ts";
import { count, type Desk, E2E, makeDesk } from "./desk-harness.ts";

const PHASE = join(dirname(fileURLToPath(import.meta.url)), "phase-control.ts");
const OPENROUTER = { DESK_PROVIDER: "openrouter", DESK_MODEL: "deepseek/deepseek-v4.1-flash" };
const QUESTION = "Explain vector clocks";
const isNote = (text: string) => text.startsWith("(I cancelled my previous question");

async function until(check: () => boolean | Promise<boolean>, what: string, desk: Desk): Promise<void> {
	for (let i = 0; i < 300; i++) {
		if (await check()) return;
		await new Promise((r) => setTimeout(r, 50));
	}
	throw new Error(`timed out waiting for ${what}\n${desk.output().slice(-1500)}`);
}

const post = async (desk: Desk, path: string, body: unknown) => {
	const res = await fetch(`${desk.origin}${path}`, {
		method: "POST",
		headers: { "content-type": "application/json", origin: desk.origin },
		body: JSON.stringify(body),
	});
	// An accepted question answers with a stream that may not end (a stalled provider): report it without waiting.
	if (res.headers.get("content-type")?.includes("event-stream")) {
		await res.body?.cancel();
		return { status: res.status, text: "(an answer stream)" };
	}
	return { status: res.status, text: await res.text() };
};
const notes = async (desk: Desk) => (await desk.transcript()).filter((m) => m.role === "user" && isNote(m.text)).length;
const texts = async (desk: Desk) => (await desk.transcript()).map((m) => m.text);

/** The core in a child process, in this desk's app and environment. Only one of it and the server runs at a time. */
function coreWorker(desk: Desk, mode: string, env: Record<string, string> = {}) {
	const app = join(desk.root, "apps", "research-desk");
	const home = join(desk.root, "home");
	const paths = { app, data: join(app, "data"), lock: join(app, "data", "desk.lock"), home };
	return runWorker({ ...makeApp(), ...paths }, mode, { env: desk.env(env), imports: [PHASE] });
}

type Outcome<T> = { value?: T; error?: string };
type Answer = { ok: boolean; reason?: string; text?: string };
type Report = {
	result: string;
	cancel: Outcome<string>;
	answer: Outcome<Answer>;
	second?: string;
	kept?: Record<string, unknown> | null;
	failed?: string | null;
	texts: string[];
	record: Record<string, unknown> | null;
	openai?: number;
	openrouter?: number;
};

// --- Restart after a cancel, at each step of completing it ---

const MOMENTS = [
	["abort", "after the cancel is recorded, before the abort"],
	["cancel-note", 'after the abort, before the "cancelled" note'],
	["clear-record", "after the note, before the record is cleared"],
] as const;

for (const [point, moment] of MOMENTS) {
	test(`a crash ${moment}: the question is never resumed, the note is written once, also after more restarts`, E2E, async () => {
		const desk = await makeDesk(OPENROUTER, { imports: [PHASE] });
		desk.script({ openrouter: "hang" });
		// The core asks, the provider stalls, the core cancels, and is killed at the named moment.
		const worker = coreWorker(desk, "cancel-crash", { PHASE: `kill:${point}` });
		assert.equal(await worker.exited, null, `the core was killed at "${point}" (an exit code means it was not)`);
		assert.equal(count(desk, "openrouter"), 1);

		for (const start of ["restart", "another restart"]) {
			await desk.start();
			try {
				assert.equal((await desk.state()).busy, null, `${start}: the cancelled question is not resumed`);
				assert.equal(count(desk, "openrouter"), 1, `${start}: nothing more is sent for the cancelled question`);
				assert.equal(await notes(desk), 1, `${start}: exactly one "cancelled" note`);
				assert.equal(desk.record(), undefined, `${start}: the pending record is cleared once the cancel is complete`);
			} finally {
				await desk.crash();
			}
		}

		// The next question comes after the note.
		desk.script({ openrouter: "answer:Next answer." });
		await desk.start();
		try {
			assert.match(await desk.ask("Next question"), /"type":"done"/);
			const all = await texts(desk);
			const at = (find: (t: string) => boolean) => all.findIndex(find);
			const order = [at((t) => t === QUESTION), at(isNote), at((t) => t === "Next question"), at((t) => t === "Next answer.")];
			assert.deepEqual([...order].sort((a, b) => a - b), order, `question, note, next question, answer: ${JSON.stringify(all)}`);
			assert.ok(order.every((i) => i >= 0), `all four are there: ${JSON.stringify(all)}`);
			assert.equal(count(desk, "openrouter"), 2, "the only later request is the next question's");
		} finally {
			await desk.stop();
		}
	});
}

// --- Nothing is accepted before a cancel is complete ---

test("while a cancel is being completed, no other question is accepted and the cancelled one's record is kept", E2E, async () => {
	const desk = await makeDesk(OPENROUTER, { imports: [PHASE] });
	desk.script({ openrouter: "hang" });
	const report = (await coreWorker(desk, "cancel-held", { PHASE: "pause:cancel-note" }).result()) as Report;
	assert.match(String(report.second), /^refused: Still answering/, `a new question is refused while the note is pending: ${report.second}`);
	assert.equal(report.kept?.content, QUESTION, "the cancelled question's record is untouched");
	assert.deepEqual(report.cancel, { value: "cancelled" });
	assert.equal(report.texts.filter(isNote).length, 1);
	assert.equal(report.record, null);
});

test("while a restart completes a cancel, the server takes no request at all until the note is written", E2E, async () => {
	const desk = await makeDesk(OPENROUTER, { imports: [PHASE] });
	desk.script({ openrouter: "hang" });
	assert.equal(await coreWorker(desk, "cancel-crash", { PHASE: "kill:abort" }).exited, null, "the core was killed before the abort");

	const started = desk.start({ PHASE: "pause:cancel-note" });
	started.catch(() => {});
	await until(() => desk.phase.reached(), "the restart to be about to write the note", desk);
	const refused = await fetch(`${desk.origin}/api/state`).then(
		() => false,
		() => true,
	);
	assert.ok(refused, "no request is taken while the note is pending");
	desk.phase.release();
	await started;
	try {
		assert.equal(await notes(desk), 1);
		assert.equal(desk.record(), undefined);
		assert.equal(count(desk, "openrouter"), 1);
	} finally {
		await desk.stop();
	}
});

test("a cancel whose completion fails is not reported as done, and nothing else is accepted until a restart completes it", E2E, async () => {
	const desk = await makeDesk(OPENROUTER, { imports: [PHASE] });
	desk.script({ openrouter: "hang" });
	// Writing the note fails (as a refused or failed write would).
	const report = (await coreWorker(desk, "cancel-failed", { PHASE: "fail:cancel-note" }).result()) as Report;
	assert.ok(report.cancel.error !== undefined, `a cancel that could not be completed does not say it was: ${JSON.stringify(report.cancel)}`);
	assert.match(String(report.second), /^refused: .*restart/i, `no other question is accepted meanwhile, and it says why: ${report.second}`);
	assert.match(String(report.failed), /restart/i, "the core reports the question as needing a restart");
	assert.equal(report.record?.content, QUESTION, "the cancelled question's record is kept");
	assert.equal(report.record?.cancelRequested, true, "with its cancel, for the next start to complete");

	await desk.start();
	try {
		assert.equal(await notes(desk), 1, "the restart completed the cancel");
		assert.equal(desk.record(), undefined);
		assert.equal(count(desk, "openrouter"), 1, "and sent nothing more for it");
		desk.script({ openrouter: "answer:Next answer." });
		assert.match(await desk.ask("Next question"), /"type":"done"/);
	} finally {
		await desk.stop();
	}
});

test("a cancel whose record could not be written is recorded when it is tried again, before anything is aborted", E2E, async () => {
	const desk = await makeDesk(OPENROUTER, { imports: [PHASE] });
	desk.script({ openrouter: "hang" });
	// The first write of the cancel's record fails; the core is killed when anything is next aborted.
	const worker = coreWorker(desk, "cancel-retry", { PENDING_FAIL: '"cancelRequested":true', PHASE: "kill:abort" });
	assert.equal(await worker.exited, null, "the core was killed at the retried cancel's abort");
	const { first, record } = JSON.parse(readFileSync(join(desk.phase.dir, "first-cancel.json"), "utf8")) as {
		first: Outcome<string>;
		record: Record<string, unknown> | null;
	};
	assert.ok(first.error !== undefined, `the first cancel says it could not be recorded: ${JSON.stringify(first)}`);
	assert.equal(record?.cancelRequested, undefined, "nothing was recorded by it");

	await desk.start();
	try {
		assert.equal((await desk.state()).busy, null, "the cancelled question is not resumed");
		assert.equal(count(desk, "openrouter"), 1, "nothing more is sent for it");
		assert.equal(await notes(desk), 1, "the restart completed the cancel");
		assert.equal(desk.record(), undefined);
	} finally {
		await desk.stop();
	}
});

test("a question whose work fails is kept for the next start: nothing else is accepted, and the pages are told a restart carries it on", E2E, async () => {
	const desk = await makeDesk(OPENROUTER, { imports: [PHASE] });
	desk.script({ openrouter: "answer:The answer." });
	await desk.start({ PHASE: "fail:answered" }); // the wait for the settled question fails (as a failed storage call would)
	try {
		assert.match(await desk.ask(QUESTION), /"type":"error"/, "the asker is told it failed");
		const next = await post(desk, "/api/ask", { content: "Next question", requestId: "next-1" });
		assert.equal(next.status, 409, `no other question is accepted meanwhile: ${next.text}`);
		assert.match(next.text, /restart/i, "and the refusal says a restart will carry it on");
		const state = (await (await fetch(`${desk.origin}/api/state`)).json()) as { busy: string | null; failed?: string | null };
		assert.equal(state.busy, QUESTION);
		assert.match(state.failed ?? "", /restart/i, "the pages are told it needs a restart, not that it is still answering");
		assert.equal(desk.record()?.content, QUESTION, "its record is kept");
	} finally {
		await desk.stop();
	}
	await desk.start();
	try {
		await desk.waitIdle();
		const all = await texts(desk);
		assert.deepEqual(all.filter((t) => t === QUESTION || t === "The answer."), [QUESTION, "The answer."], JSON.stringify(all));
		assert.equal(count(desk, "openrouter"), 1, "the restart found the recorded answer instead of asking again");
	} finally {
		await desk.stop();
	}
});

test("a question whose record cannot be written is not started, and leaves nothing that blocks the next one", E2E, async () => {
	const desk = await makeDesk(OPENROUTER, { imports: [PHASE] });
	desk.script({ openrouter: "answer:The answer." });
	await desk.start({ PENDING_FAIL: QUESTION }); // the first write of this question's record fails
	try {
		const first = await post(desk, "/api/ask", { content: QUESTION, requestId: "first-1" });
		assert.equal(count(desk, "openrouter"), 0, "a question that could not be recorded is not sent");
		assert.equal(desk.record(), undefined);
		assert.equal((await desk.state()).busy, null, `nothing is left in progress (first reply: ${first.text})`);
		assert.match(await desk.ask("Second question"), /"type":"done"/, "the next question is accepted");
	} finally {
		await desk.stop();
	}
});

test("a request id containing # is refused: the desk derives its own ids (fallback steps, the cancel note) with it", E2E, async () => {
	const desk = await makeDesk(OPENROUTER);
	desk.script({ openrouter: "answer:Should not be asked." });
	await desk.start();
	try {
		const reply = await post(desk, "/api/ask", { content: "A question", requestId: "q#cancelled" });
		assert.equal(reply.status, 400, reply.text);
		assert.equal(count(desk, "openrouter"), 0);
	} finally {
		await desk.stop();
	}
});

// --- Cancelling live, at the awkward moments ---

test("a cancel that arrives before the question is submitted: it is never sent, answered or continued", E2E, async () => {
	const desk = await makeDesk(OPENROUTER, { imports: [PHASE] });
	desk.script({ openrouter: "answer:This answer should not exist." });
	const report = (await coreWorker(desk, "cancel-paused", { PHASE: "pause:watch" }).result()) as Report;
	assert.ok(!report.texts.includes("This answer should not exist."), `the cancelled question was not answered: ${JSON.stringify(report.texts)}`);
	assert.equal(report.openrouter, 0, "nothing was sent to the provider");
	assert.deepEqual(report.cancel, { value: "cancelled" }, "the cancel says what happened");
	assert.equal(report.answer.value?.reason, "cancelled");
	assert.ok(!report.texts.includes(QUESTION), "a question never submitted is not in the conversation");
	assert.equal(report.texts.filter(isNote).length, 0, "so no note is needed either");
	assert.equal(report.record, null);
});

test("a cancel between a provider failure and the fallback: the fallback provider is never asked", E2E, async () => {
	const desk = await makeDesk({ DESK_FALLBACK: "openrouter" }, { imports: [PHASE] });
	desk.script({ openai: "credits", openrouter: "answer:Fallback answer." });
	const report = (await coreWorker(desk, "cancel-paused", { PHASE: "pause:switch:openrouter" }).result()) as Report;
	assert.equal(report.openrouter, 0, "the cancelled question was not continued on the fallback provider");
	assert.equal(report.openai, 1);
	assert.ok(!report.texts.includes("Fallback answer."));
	assert.deepEqual(report.cancel, { value: "cancelled" }, "the cancel says what happened");
	assert.equal(report.answer.value?.reason, "cancelled");
	assert.equal(report.texts.filter(isNote).length, 1, "the question is in the conversation, so it gets exactly one note");
	assert.equal(report.record, null);
});

test("a cancel after the answer is recorded is a no-op that says so: the answer stands, no note", E2E, async () => {
	const desk = await makeDesk(OPENROUTER, { imports: [PHASE] });
	desk.script({ openrouter: "answer:The answer." });
	const report = (await coreWorker(desk, "cancel-paused", { PHASE: "pause:answered" }).result()) as Report;
	assert.deepEqual(report.cancel, { value: "answered" }, "the cancel says it came too late");
	assert.equal(report.answer.value?.ok, true);
	assert.ok(report.texts.includes("The answer."));
	assert.equal(report.texts.filter(isNote).length, 0);
	assert.equal(report.record, null);
});

test("a cancel racing an answer that is finishing: whichever is recorded first wins, and every outcome is consistent", E2E, async (t) => {
	const desk = await makeDesk(OPENROUTER);
	desk.script({ openrouter: "late:40:Quick answer." }); // the answer arrives 40 ms after the request
	// The core sends each cancel at a different delay after asking, so that some land before the answer is recorded and
	// some after. (The narrow moment after the answer is recorded but before the question has ended is held open by
	// the test above instead.)
	const { rounds } = (await coreWorker(desk, "cancel-race").result()) as unknown as {
		rounds: { content: string; cancel: Outcome<string>; answer: Outcome<Answer>; texts: string[]; record: unknown }[];
	};
	const seen: string[] = [];
	for (const [i, round] of rounds.entries()) {
		const all = round.texts;
		const asked = all.indexOf(round.content);
		const answered = asked >= 0 && all[asked + 1] === "Quick answer.";
		const noted = all.filter((text) => isNote(text) && text.includes(`"${round.content}"`)).length;
		const result = round.cancel.value;
		seen.push(String(result ?? round.cancel.error));
		const story = `round ${i + 1}: cancel ${JSON.stringify(round.cancel)}, answer ${JSON.stringify(round.answer)}, transcript ${JSON.stringify(all.slice(-4))}`;
		if (result === "cancelled") {
			assert.ok(!answered, `a cancel that won leaves no answer; ${story}`);
			assert.equal(noted, asked >= 0 ? 1 : 0, `one note if the question got into the conversation; ${story}`);
			assert.equal(round.answer.value?.reason, "cancelled", story);
		} else {
			assert.ok(result === "answered" || result === "idle", `a cancel that lost says so; ${story}`);
			assert.ok(answered, `the answer stands; ${story}`);
			assert.equal(noted, 0, `no note for an answered question; ${story}`);
			assert.equal(round.answer.value?.ok, true, story);
		}
		assert.equal(round.record, null, story);
	}
	t.diagnostic(`outcomes: ${seen.join(", ")}`);
	assert.ok(seen.some((r) => r !== "idle"), "at least one cancel found the question running (the race was exercised)");
});

test("two questions at once, straight on the core: the second is refused and the first's pending record survives", async () => {
	const worker = runWorker(makeApp(), "two-asks", { network: { openrouter: "hang" } });
	const { result, record } = (await worker.result()) as { result: string; record: { content: string; requestId: string } };
	assert.match(result, /^refused/, "the second question is refused while the first runs");
	assert.equal(record.content, "First question", "the first question's record is not replaced");
	assert.equal(record.requestId, "first-1");
	assert.match(String((await worker.result()).reserved), /^refused: .*#/, "the core itself refuses a request id containing #");
});

test("a restart with an approval waiting: the web side reports the question as running, and the terminal shows the approval and can answer it", E2E, async () => {
	const OLD = "# CRDTs\n\nThe old note.\n";
	const NEW = "# CRDTs\n\nThe new note.\n";
	const desk = await makeDesk(OPENROUTER);
	desk.script({ openrouter: [`tool:save_note:${JSON.stringify({ title: "CRDTs", body: "The new note." })}`, "answer:Done."] });
	desk.writeNote("crdts.md", OLD);
	await desk.start();
	void desk.ask("Update my CRDT note").catch(() => {});
	await until(async () => (await desk.approvals()).length > 0, "the approval", desk);
	await desk.crash();

	await desk.start();
	try {
		await until(async () => (await desk.approvals()).length > 0, "the approval after the restart", desk);
		assert.equal((await desk.state()).busy, "Update my CRDT note", "the web side reports the question as running");
	} finally {
		await desk.stop();
	}

	// Straight on the core: a front end that attaches after the approval was announced is still shown it.
	const app = join(desk.root, "apps", "research-desk");
	const late = runWorker({ ...makeApp(), app, data: join(app, "data"), lock: join(app, "data", "desk.lock"), home: join(desk.root, "home") }, "attach-late", {
		network: { openrouter: "hang" },
	});
	const report = await late.result();
	assert.equal(report.result, "shown", `a late front end is shown the waiting approval: ${JSON.stringify(report)}`);
	await late.exited;

	const terminal = desk.terminal();
	await terminal.waitFor(/wants to overwrite research\/crdts\.md/, "the approval");
	await terminal.waitFor(/Approve\? Type y/, "the approval prompt");
	terminal.type("y");
	await terminal.waitFor(/Approved: writing the note/, "the approval being taken");
	await terminal.waitFor(/Done\./, "the rest of the answer");
	terminal.end();
	assert.equal(await terminal.exited, 0, terminal.output().slice(-1500));
	assert.equal(desk.readNote("crdts.md"), NEW);
});

test("a crash in the middle of writing the pending record leaves the previous record readable", E2E, async () => {
	const desk = await makeDesk({ DESK_FALLBACK: "openrouter" }, { imports: [PHASE] });
	desk.script({ openai: "credits", openrouter: "hang" });
	await desk.start({ PENDING_TEAR: '"step":1' }); // the record of the fallback step is cut off half-way
	void desk.ask(QUESTION).catch(() => {});
	await until(() => desk.exited(), "the crash in the middle of the write", desk);
	let before: Record<string, unknown> | undefined;
	assert.doesNotThrow(() => (before = desk.record()), "the record on disk is still whole");
	assert.equal(before?.content, QUESTION);
	assert.equal(before?.step, undefined, "it is the record from before the fallback step");

	await desk.start();
	try {
		const record = desk.record()!;
		assert.equal(record.content, QUESTION);
		assert.equal(record.requestId, before!.requestId);
		assert.equal((await desk.state()).busy, QUESTION, "the question carries on");
		await until(() => count(desk, "openrouter") === 1, "the fallback step to run again", desk);
	} finally {
		await desk.stop();
	}
});

test("a pending record in the old format (no cancel fields) is read as not cancelled: the question is answered", E2E, async () => {
	const desk = await makeDesk(OPENROUTER);
	desk.script({ openrouter: "answer:An old answer." });
	const data = join(desk.root, "apps", "research-desk", "data");
	mkdirSync(data, { recursive: true });
	writeFileSync(join(data, "pending.json"), JSON.stringify({ content: "An old question", requestId: "legacy-1" }));
	await desk.start();
	try {
		await desk.waitIdle();
		const all = await texts(desk);
		assert.deepEqual(all.slice(-2), ["An old question", "An old answer."]);
		assert.equal(await notes(desk), 0);
	} finally {
		await desk.stop();
	}
});
