// A question interrupted by a crash keeps its provider on restart. If that provider's key has gone, the question ends
// with a clear failure, or moves only to a fallback you allowed; it is never silently sent to another company.
// End to end through the real server, offline (desk-harness.ts).
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type Desk, E2E, makeDesk } from "./desk-harness.ts";

const providersAfter = (desk: Desk, from: number) => desk.requests().slice(from).map((r) => r.provider);

async function until(check: () => boolean, what: string, desk: Desk, ms = 15_000) {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n${desk.output().slice(-1500)}`);
		await new Promise((r) => setTimeout(r, 100));
	}
}

test("a question interrupted on a provider whose key has gone is not moved to another provider", E2E, async () => {
	const desk = await makeDesk({}); // starts on OpenAI (the helper's default), fallback off
	desk.script({ openai: "hang", openrouter: "answer:Moved to another company" });
	await desk.start();
	void desk.ask("What is a vector clock?").catch(() => {});
	await until(() => desk.requests().some((r) => r.provider === "openai"), "the OpenAI request to start", desk);
	await desk.crash();

	const before = desk.requests().length;
	// No explicit model choice, OpenAI's key removed, OpenRouter's still there, no fallback allowed.
	await desk.start({ DESK_PROVIDER: "", DESK_MODEL: "", OPENAI_API_KEY: "" });
	try {
		await desk.waitIdle();
		assert.deepEqual(providersAfter(desk, before), [], "after the restart no request reached any provider");
		assert.match(desk.output(), /resumed question ended unanswered \(no_model/i, "it ended with a clear 'provider unavailable' failure");
		const said = JSON.stringify(await desk.transcript());
		assert.ok(!said.includes("Moved to another company"), "nothing was answered by another provider");
	} finally {
		await desk.stop();
	}
});

test("a question interrupted during an allowed fallback keeps that fallback's provider; its key gone, it is not moved", E2E, async () => {
	const desk = await makeDesk({ DESK_FALLBACK: "openrouter" });
	desk.script({ openai: "credits", openrouter: "hang" }); // OpenAI fails, the allowed fallback (OpenRouter) is asked
	await desk.start();
	void desk.ask("What is a CRDT?").catch(() => {});
	await until(() => desk.requests().some((r) => r.provider === "openrouter"), "the fallback request to start", desk);
	await desk.crash();

	const before = desk.requests().length;
	desk.script({ openai: "answer:Back on OpenAI", openrouter: "hang" });
	await desk.start({ DESK_PROVIDER: "", DESK_MODEL: "", OPENROUTER_API_KEY: "" });
	try {
		await desk.waitIdle();
		assert.deepEqual(providersAfter(desk, before), [], "after the restart no request reached any provider");
		assert.match(desk.output(), /resumed question ended unanswered \(no_model/i, "it ended with a clear 'provider unavailable' failure");
	} finally {
		await desk.stop();
	}
});

test("an explicit DESK_PROVIDER at restart does not move an interrupted question either; it finishes where it began", E2E, async () => {
	// (The fake network can only produce answers in OpenRouter's format, so the question begins and finishes there.)
	const desk = await makeDesk({ DESK_PROVIDER: "openrouter", DESK_MODEL: "deepseek/deepseek-v4.1-flash" });
	desk.script({ openrouter: "hang", openai: "credits" });
	await desk.start();
	void desk.ask("What is a Lamport clock?").catch(() => {});
	await until(() => desk.requests().some((r) => r.provider === "openrouter"), "the OpenRouter request to start", desk);
	await desk.crash();

	const before = desk.requests().length;
	desk.script({ openrouter: "answer:Finished on OpenRouter", openai: "credits" });
	await desk.start({ DESK_PROVIDER: "openai", DESK_MODEL: "gpt-5.4-mini" });
	try {
		await desk.waitIdle();
		assert.deepEqual(providersAfter(desk, before), ["openrouter"], "the interrupted question was finished on its own provider");
		const transcript = await desk.transcript();
		assert.match(transcript.at(-1)?.text ?? "", /Finished on OpenRouter/);
		assert.match(desk.output(), /interrupted on openrouter.*resumes there/i, "the operator is told why the start-up choice waits");
	} finally {
		await desk.stop();
	}
});

test("a pending record from the previous version (no recorded target), cut off before the switch, is not resumed on the wrong provider", E2E, async () => {
	const desk = await makeDesk({});
	desk.script({ openai: "hang", openrouter: "answer:Wrong" });
	await desk.start();
	void desk.ask("What is a write-ahead log?").catch(() => {});
	await until(() => desk.requests().some((r) => r.provider === "openai"), "the OpenAI request to start", desk);
	await desk.crash();
	// As the previous version left it when killed between recording a fallback step and switching the model: the
	// step and the provider it was moving to, no target model, and the conversation still on OpenAI.
	const pendingFile = join(desk.root, "apps", "research-desk", "data", "pending.json");
	const job = JSON.parse(readFileSync(pendingFile, "utf8"));
	writeFileSync(pendingFile, JSON.stringify({ ...job, step: 1, tried: ["openai", "openrouter"] }));

	const before = desk.requests().length;
	desk.script({ openai: "credits", openrouter: "answer:Wrong" });
	await desk.start({ DESK_PROVIDER: "", DESK_MODEL: "", OPENROUTER_API_KEY: "" });
	try {
		await desk.waitIdle();
		assert.deepEqual(providersAfter(desk, before), [], "not sent back to OpenAI, which the record had moved away from");
		assert.match(desk.output(), /resumed question ended unanswered \(no_model/i);
	} finally {
		await desk.stop();
	}
});
