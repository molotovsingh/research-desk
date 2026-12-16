// Approval before overwriting a note, end to end and offline (see desk-harness.ts for the setup).
// The fake model calls save_note for a note that already exists, then answers once the tool has a result.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Desk, E2E, makeDesk } from "./desk-harness.ts";

const OLD = "# CRDTs\n\nThe old note.\n";
const SAVE = `tool:save_note:${JSON.stringify({ title: "CRDTs", body: "The new note." })}`;
const NEW = "# CRDTs\n\nThe new note.\n";

async function deskWithModel(): Promise<Desk> {
	const desk = await makeDesk({ DESK_PROVIDER: "openrouter", DESK_MODEL: "deepseek/deepseek-v4.1-flash" });
	desk.script({ openrouter: [SAVE, "answer:Done."] });
	return desk;
}

async function waitForApproval(desk: Desk) {
	for (let i = 0; i < 100; i++) {
		const pending = await desk.approvals().catch(() => []);
		if (pending.length > 0) return pending;
		await new Promise((r) => setTimeout(r, 100));
	}
	throw new Error(`no approval appeared\n${desk.output().slice(-1500)}`);
}

test("overwriting a note waits for approval; approving writes exactly the proposed text", E2E, async () => {
	const desk = await deskWithModel();
	desk.writeNote("crdts.md", OLD);
	await desk.start();
	try {
		const answer = desk.ask("Update my CRDT note");
		const [pending, ...more] = await waitForApproval(desk);
		assert.equal(more.length, 0);
		assert.equal(pending!.file, "crdts.md");
		assert.equal(pending!.existing, OLD);
		assert.equal(pending!.proposed, NEW, "you see exactly what would be written");
		assert.equal(desk.readNote("crdts.md"), OLD, "nothing is written while it waits");

		const foreign = await fetch(`${desk.origin}/api/approvals/${pending!.id}`, { method: "POST", body: '{"allow":true}' });
		assert.equal(foreign.status, 403, "only the app's own pages can answer");

		assert.equal((await desk.decide(pending!.id, true)).status, 200);
		assert.match(await answer, /Done\./);
		assert.equal(desk.readNote("crdts.md"), NEW);
		assert.deepEqual(await desk.approvals(), []);
	} finally {
		await desk.stop();
	}
});

test("declining leaves the note unchanged, and the model is told", E2E, async () => {
	const desk = await deskWithModel();
	desk.writeNote("crdts.md", OLD);
	await desk.start();
	try {
		const answer = desk.ask("Update my CRDT note");
		const [pending] = await waitForApproval(desk);
		await desk.decide(pending!.id, false);
		assert.match(await answer, /Done\./);
		assert.equal(desk.readNote("crdts.md"), OLD);
		const toolResult = (await desk.transcript()).find((m) => m.role === "toolResult");
		assert.match(toolResult?.text ?? "", /declined/, "the model learns the note was not changed");
	} finally {
		await desk.stop();
	}
});

test("a pending approval survives a crash and can still be answered", E2E, async () => {
	const desk = await deskWithModel();
	desk.writeNote("crdts.md", OLD);
	await desk.start();
	void desk.ask("Update my CRDT note").catch(() => {}); // the connection dies with the server
	await waitForApproval(desk);
	await desk.crash(); // kill -9 while the call is parked

	await desk.start();
	try {
		const [pending] = await waitForApproval(desk);
		assert.equal(pending!.proposed, NEW);
		assert.equal(desk.readNote("crdts.md"), OLD);
		await desk.decide(pending!.id, true);
		await desk.waitIdle();
		assert.equal(desk.readNote("crdts.md"), NEW);
	} finally {
		await desk.stop();
	}
});

test("a tool-call id reused in a later turn still shows and answers the current change", E2E, async () => {
	// Some providers reuse ids like "call_0" across turns; the fake gives every save_note the same id.
	const desk = await deskWithModel();
	const THIRD = `tool:save_note:${JSON.stringify({ title: "CRDTs", body: "A third version." })}`;
	desk.script({ openrouter: [SAVE, "answer:Done.", THIRD, "answer:Left as it was."] });
	desk.writeNote("crdts.md", OLD);
	await desk.start();
	try {
		const first = desk.ask("Update my CRDT note");
		await desk.decide((await waitForApproval(desk))[0]!.id, true);
		await first;
		const second = desk.ask("Change it again");
		const [pending] = await waitForApproval(desk);
		assert.equal(pending!.proposed, "# CRDTs\n\nA third version.\n", "the card shows this turn's change, not the earlier call's");
		assert.equal((await desk.decide(pending!.id, false)).status, 200);
		assert.match(await second, /Left as it was\./, "declining wakes the call that is actually waiting");
		assert.equal(desk.readNote("crdts.md"), NEW);
	} finally {
		await desk.stop();
	}
});

test("a new note is saved without asking", E2E, async () => {
	const desk = await deskWithModel(); // no crdts.md yet
	await desk.start();
	try {
		assert.match(await desk.ask("Save a CRDT note"), /Done\./);
		assert.equal(desk.readNote("crdts.md"), NEW);
	} finally {
		await desk.stop();
	}
});
