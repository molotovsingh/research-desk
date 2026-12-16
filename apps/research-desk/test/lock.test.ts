// The single-owner lock on the desk's database (core.ts). Pi Durable allows one process to own a store; the lock must
// keep it so even when starters race, when a dead owner's lock is taken over, inside one process, and when opening
// fails half-way. Each test runs the real openDesk in child processes, in a temporary copy of the app.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { exists, makeApp, runWorker, touch, waitFor } from "./core-worker.ts";

const DEAD_PID = 2_147_000_000; // above any process id the system hands out
const deadLock = (lock: string) => writeFileSync(lock, JSON.stringify({ pid: DEAD_PID, owner: "terminal" }));
const SLOW = { timeout: 90_000 };

test("two starts that both read a dead owner's lock: one opens the desk, the other is refused, never both", SLOW, async () => {
	const t = makeApp();
	mkdirSync(t.data);
	deadLock(t.lock);
	const a = runWorker(t, "hold", { barrier: true });
	const b = runWorker(t, "hold", { barrier: true });
	// Both have read the dead owner's lock before either acts on it.
	await waitFor(() => exists(join(t.signals, `read-${a.pid}`)) && exists(join(t.signals, `read-${b.pid}`)), "both starters to read the lock");
	touch(join(t.signals, `go-${a.pid}`));
	const first = await a.result();
	touch(join(t.signals, `go-${b.pid}`)); // B acts on what it read earlier, after A has taken over
	const second = await b.result();
	touch(join(t.signals, "release"));
	await Promise.all([a.exited, b.exited]);
	assert.equal(first.result, "won", JSON.stringify(first));
	assert.equal(second.result, "refused", `the second starter must not remove the new owner's lock: ${JSON.stringify(second)}`);
});

test("many starts at once on a dead owner's lock: exactly one owner, every round", SLOW, async () => {
	for (let round = 0; round < 5; round++) {
		const t = makeApp();
		mkdirSync(t.data);
		deadLock(t.lock);
		const workers = Array.from({ length: 6 }, () => runWorker(t, "hold"));
		const results = await Promise.all(workers.map((w) => w.result()));
		touch(join(t.signals, "release")); // the winner held the desk until every starter had tried
		await Promise.all(workers.map((w) => w.exited));
		const kinds = results.map((r) => r.result).sort();
		assert.deepEqual(kinds, ["refused", "refused", "refused", "refused", "refused", "won"], `round ${round}: ${JSON.stringify(results)}`);
	}
});

test("one process cannot open the same desk twice, one after the other or at the same time", SLOW, async () => {
	const t = makeApp();
	const sequential = await runWorker(t, "double").result();
	assert.equal(sequential.result, "second refused", JSON.stringify(sequential));
	const together = await runWorker(makeApp(), "together").result();
	assert.equal(together.result, "opened,refused", JSON.stringify(together));
});

test("an open that fails half-way leaves no lock behind, even while the process keeps running", SLOW, async () => {
	const t = makeApp();
	const failed = await runWorker(t, "failopen", { key: false }).result(); // no provider key: opening fails
	assert.equal(failed.result, "failed", JSON.stringify(failed));
	assert.match(failed.message!, /No model provider has a key/);
	assert.equal(failed.lockLeft, false, "the lock was released when opening failed");
});

test("fail-safe: a guard left by a crashed takeover, or an unreadable lock, is refused with a message and never removed", SLOW, async () => {
	const crashed = makeApp();
	mkdirSync(crashed.data);
	deadLock(crashed.lock);
	const guard = `${crashed.lock}.takeover`;
	writeFileSync(guard, JSON.stringify({ pid: DEAD_PID, owner: "takeover" }));
	const left = await runWorker(crashed, "hold").result();
	assert.equal(left.result, "error", JSON.stringify(left));
	assert.match(left.message!, /desk\.lock\.takeover was left by a start that crashed/);
	assert.ok(exists(guard) && exists(crashed.lock), "neither file was removed");

	const garbled = makeApp();
	mkdirSync(garbled.data);
	writeFileSync(garbled.lock, "not a lock");
	const unreadable = await runWorker(garbled, "hold").result();
	assert.equal(unreadable.result, "error", JSON.stringify(unreadable));
	assert.match(unreadable.message!, /not a recognisable Research Desk lock/);
	assert.ok(exists(garbled.lock), "the unreadable lock was not removed");
});

test("a dead owner's lock in the old format (no token), or one whose process id this process now has, is taken over", SLOW, async () => {
	const t = makeApp();
	mkdirSync(t.data);
	deadLock(t.lock); // the format written before this change
	const old = runWorker(t, "hold");
	assert.equal((await old.result()).result, "won");
	touch(join(t.signals, "release"));
	await old.exited;
	assert.equal(exists(t.lock), false, "released on close");

	const reused = makeApp();
	mkdirSync(reused.data);
	const own = await runWorker(reused, "ownpid").result();
	assert.equal(own.result, "won", `a lock carrying this process's id, held by no open desk here, is stale: ${JSON.stringify(own)}`);
});

test("an open that fails after the database is open closes it and releases the lock; a retry in the same process works", SLOW, async () => {
	const t = makeApp();
	const late = await runWorker(t, "latefail").result();
	assert.equal(late.result, "failed", JSON.stringify(late));
	assert.equal(late.dbOpen, false, `the database file is no longer open in the process: ${JSON.stringify(late)}`);
	assert.equal(late.lockLeft, false, "the lock was released");
	assert.equal(late.retry, "opened", "the same process can open the desk again");
	assert.equal(late.lockAfterClose, false, "closing (twice) released the lock once, cleanly");
});

test("the barrier itself: a starter held longer than the lock's 2 s limit still takes over normally", SLOW, async () => {
	const t = makeApp();
	mkdirSync(t.data);
	deadLock(t.lock);
	const a = runWorker(t, "hold", { barrier: true });
	await waitFor(() => exists(join(t.signals, `read-${a.pid}`)), "the starter to read the lock");
	await new Promise((r) => setTimeout(r, 3_000)); // longer than the lock's own limit
	touch(join(t.signals, `go-${a.pid}`));
	const held = await a.result();
	touch(join(t.signals, "release"));
	await a.exited;
	assert.equal(held.result, "won", JSON.stringify(held));
});

test("a lock that keeps appearing and vanishing: the attempt gives up within its limit instead of spinning", SLOW, async () => {
	const t = makeApp();
	const started = performance.now();
	const churned = await runWorker(t, "hold", { churn: true }).result();
	assert.equal(churned.result, "error", JSON.stringify(churned));
	assert.match(churned.message!, /being opened by another process/);
	assert.ok(performance.now() - started < 15_000, "gave up promptly");
});
