// Notes on disk (core.ts): a note is never half-written, nothing outside the notes folder is read or changed through
// a symlink, special files are refused without hanging, and one reply's saves cannot silently replace each other.
// End to end through the real server, offline (desk-harness.ts), each in a temporary copy of the app.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, readdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { type Desk, E2E, makeDesk } from "./desk-harness.ts";

const FAULT = fileURLToPath(new URL("./fault-notes.ts", import.meta.url));
const MODEL = { DESK_PROVIDER: "openrouter", DESK_MODEL: "deepseek/deepseek-v4.1-flash" };
const OLD = "# CRDTs\n\nThe old note.\n";
const NEW_BODY = "The new note, which must never be seen half-written. ".repeat(40);
const save = (title: string, body: string) => `tool:save_note:${JSON.stringify({ title, body })}`;
/** A request that must be answered within 5 s: a desk blocked on a special file never answers. */
async function timed(url: string, init: RequestInit = {}): Promise<Response> {
	try {
		return await fetch(url, { ...init, signal: AbortSignal.timeout(5_000) });
	} catch (error) {
		throw new Error(`${url}: no answer within 5 s (the desk is blocked): ${(error as Error).name}`);
	}
}

async function until<T>(check: () => Promise<T | undefined> | T | undefined, what: string, desk: Desk, ms = 15_000): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const value = await check();
		if (value !== undefined) return value;
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n${desk.output().slice(-1500)}`);
		await new Promise((r) => setTimeout(r, 100));
	}
}
const pendingApproval = async (desk: Desk) => {
	const list = await desk.approvals().catch(() => []);
	return list.length > 0 ? list : undefined;
};

test("a crash in the middle of saving a note leaves the old note intact; the save completes after the restart", E2E, async () => {
	const desk = await makeDesk({ ...MODEL, NOTE_FAULT: "crash-mid-write", NOTE_FAULT_MARK: NEW_BODY.slice(0, 40) }, { imports: [FAULT] });
	desk.script({ openrouter: [save("CRDTs", NEW_BODY), "answer:Done."] });
	desk.writeNote("crdts.md", OLD);
	await desk.start();
	try {
		desk.ask("Update my CRDT note");
		const [pending] = await until(() => pendingApproval(desk), "the approval", desk);
		await desk.decide(pending!.id, true).catch(() => undefined); // the server is killed while writing
		await until(() => (desk.exited() ? true : undefined), "the injected crash", desk);
		assert.equal(desk.readNote("crdts.md"), OLD, "between the crash and the restart, the note is the old one, whole");

		await desk.start({ NOTE_FAULT: "" }); // no more faults: the interrupted save is carried on
		await until(() => (desk.readNote("crdts.md").includes(NEW_BODY.trim()) ? true : undefined), "the save to complete", desk);
		await desk.waitIdle();
		assert.equal(desk.readNote("crdts.md"), `# CRDTs\n\n${NEW_BODY.trim()}\n`);
		assert.deepEqual(readdirSync(join(desk.root, "research")).filter((f) => f.startsWith(".")), [], "the crash's hidden leftover was removed at the restart");
	} finally {
		await desk.stop();
	}
});

test("a note that is a symlink to a file outside the notes folder is neither read nor overwritten", E2E, async () => {
	const desk = await makeDesk(MODEL);
	const outside = join(desk.root, "outside.txt");
	writeFileSync(outside, "OUTSIDE SECRET\n");
	symlinkSync(outside, join(desk.root, "research", "evil.md"));
	desk.script({ openrouter: [`tool:read_note:${JSON.stringify({ file: "evil.md" })}`, save("evil", "Overwritten."), "answer:Done."] });
	await desk.start();
	try {
		const direct = await timed(`${desk.origin}/api/notes/evil.md`);
		assert.equal(direct.status, 404, "the notes API does not read through the symlink");
		assert.ok(!(await (await timed(`${desk.origin}/api/notes`)).json() as string[]).includes("evil.md"), "nor lists it");

		const answer = desk.ask("Read evil.md, then save it");
		// Today the save would ask to overwrite (it read the outside file as the old note): approve, to show the harm.
		for (let i = 0; i < 60 && !desk.exited(); i++) {
			const list = await desk.approvals().catch(() => []);
			if (list.length) await desk.decide(list[0]!.id, true);
			if ((await desk.state()).busy === null) break;
			await new Promise((r) => setTimeout(r, 200));
		}
		await answer;
		assert.equal(readFileSync(outside, "utf8"), "OUTSIDE SECRET\n", "the outside file is unchanged");
		assert.ok(lstatSync(join(desk.root, "research", "evil.md")).isSymbolicLink(), "the symlink itself was left alone");
		assert.equal(readlinkSync(join(desk.root, "research", "evil.md")), outside);
		const said = JSON.stringify(await desk.transcript());
		assert.ok(!said.includes("OUTSIDE SECRET"), "the model was never shown the outside file");
		const results = (await desk.transcript()).filter((m) => m.role === "toolResult").map((m) => m.text);
		assert.ok(results.some((t) => /not a regular note file/.test(t)), `the model was told the save was refused: ${JSON.stringify(results)}`);
	} finally {
		await desk.stop();
	}
});

test("a special file (a FIFO) named like a note is refused at once, without hanging the desk", E2E, async () => {
	const desk = await makeDesk(MODEL);
	execFileSync("mkfifo", [join(desk.root, "research", "pipe.md")]);
	desk.script({ openrouter: [save("pipe", "Into the pipe."), "answer:Done."] });
	await desk.start();
	try {
		assert.equal((await timed(`${desk.origin}/api/notes/pipe.md`)).status, 404, "reading it is refused, not blocked");
		assert.ok(!(await (await timed(`${desk.origin}/api/notes`)).json() as string[]).includes("pipe.md"), "it is not listed");
		let deadline: NodeJS.Timeout | undefined;
		const answer = await Promise.race([
			desk.ask("Save a note called pipe"),
			new Promise<string>((_, no) => (deadline = setTimeout(() => no(new Error("the save hung")), 10_000))),
		]).finally(() => clearTimeout(deadline));
		assert.match(answer, /Done\./);
		assert.ok(lstatSync(join(desk.root, "research", "pipe.md")).isFIFO(), "the FIFO is left as it was");
		const results = (await desk.transcript()).filter((m) => m.role === "toolResult").map((m) => m.text);
		assert.ok(results.some((t) => /not a regular note file/.test(t)), `the model was told the save was refused: ${JSON.stringify(results)}`);
	} finally {
		await desk.stop();
	}
});

test("one reply saving two different notes with the same file name: the first is saved, the second asks first", E2E, async () => {
	const desk = await makeDesk(MODEL);
	const both = JSON.stringify([["save_note", { title: "Same", body: "First text." }], ["save_note", { title: "Same", body: "Second text." }]]);
	desk.script({ openrouter: [`tools:${both}`, "answer:Done."] });
	await desk.start();
	try {
		const answer = desk.ask("Save two notes");
		// Either an approval appears (the second save waits), or the reply finishes without one (the defect).
		const outcome = await until(async () => {
			if (await pendingApproval(desk)) return "approval";
			const s = await desk.state().catch(() => undefined);
			return s?.busy === null && !desk.pending() ? "finished" : undefined;
		}, "the two saves", desk);
		assert.equal(outcome, "approval", `the second save must not silently replace the first (note now: ${JSON.stringify(readFileSync(join(desk.root, "research", "same.md"), "utf8"))})`);
		const [pending, ...more] = (await desk.approvals());
		assert.equal(more.length, 0);
		assert.equal(pending!.existing, "# Same\n\nFirst text.\n", "the first save was written");
		assert.equal(pending!.proposed, "# Same\n\nSecond text.\n");
		await desk.decide(pending!.id, false);
		assert.match(await answer, /Done\./);
		assert.equal(desk.readNote("same.md"), "# Same\n\nFirst text.\n");
		const results = (await desk.transcript()).filter((m) => m.role === "toolResult").map((m) => m.text);
		assert.equal(results.length, 2, JSON.stringify(results));
		assert.match(results[0]!, /^Saved research\/same\.md/, "the first save reported success");
		assert.match(results[1]!, /declined/, "the second was declined, and the model was told");
	} finally {
		await desk.stop();
	}
});

test("a note this program cannot read is not treated as missing: saving over it is refused and its bytes are kept", E2E, async () => {
	const desk = await makeDesk(MODEL);
	const locked = join(desk.root, "research", "locked.md");
	writeFileSync(locked, "# Locked\n\nPrivate text.\n");
	chmodSync(locked, 0o000); // a regular file this (non-root) process cannot read; the folder stays writable
	desk.script({ openrouter: [save("Locked", "Replacement."), "answer:Done."] });
	await desk.start();
	try {
		const answer = desk.ask("Save a note called Locked");
		const outcome = await until(async () => {
			if (await pendingApproval(desk)) return "approval";
			const s = await desk.state().catch(() => undefined);
			return s?.busy === null && !desk.pending() ? "finished" : undefined;
		}, "the save", desk);
		await answer.catch(() => undefined);
		chmodSync(locked, 0o600);
		assert.equal(readFileSync(locked, "utf8"), "# Locked\n\nPrivate text.\n", `the unreadable note was not replaced (outcome: ${outcome})`);
		const results = (await desk.transcript()).filter((m) => m.role === "toolResult").map((m) => m.text);
		assert.ok(results.length > 0 && !results.some((t) => /^Saved research\//.test(t)), `the save did not report success: ${JSON.stringify(results)}`);
	} finally {
		chmodSync(locked, 0o600);
		await desk.stop();
	}
});
