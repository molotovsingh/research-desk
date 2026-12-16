// The model broker, end to end and offline (see desk-harness.ts for the setup).
import assert from "node:assert/strict";
import { test } from "node:test";
import { count, E2E, makeDesk } from "./desk-harness.ts";

test("fallback switches to an allowed provider and the question appears once", E2E, async () => {
	const desk = await makeDesk({ DESK_FALLBACK: "openrouter" });
	desk.script({ openai: "credits", openrouter: "answer:Fallback answer" });
	await desk.start();
	try {
		const body = await desk.ask("What is a write-ahead log?");
		assert.match(body, /"type":"model".*"provider":"openrouter"/, "the client is told about the switch");
		assert.match(body, /Fallback answer/);
		assert.deepEqual((await desk.transcript()).map((m) => m.role), ["user", "assistant"]);
		assert.equal((await desk.state()).model, "openrouter/deepseek/deepseek-v4.1-flash", "the switch sticks");
	} finally {
		await desk.stop();
	}
});

test("fallback is off unless you allow it: no other provider is contacted", E2E, async () => {
	const desk = await makeDesk({}); // no DESK_FALLBACK
	desk.script({ openai: "credits", openrouter: "answer:should never be asked" });
	await desk.start();
	try {
		const body = await desk.ask("What is a write-ahead log?");
		assert.match(body, /"type":"error"/);
		assert.equal(count(desk, "openrouter"), 0, "the conversation was not sent to another provider");
	} finally {
		await desk.stop();
	}
});

test("a 403 policy refusal is not retried with another provider", E2E, async () => {
	const desk = await makeDesk({ DESK_FALLBACK: "openrouter" });
	desk.script({ openai: "policy", openrouter: "answer:should never be asked" });
	await desk.start();
	try {
		await desk.ask("Something the provider refuses");
		assert.equal(count(desk, "openrouter"), 0);
	} finally {
		await desk.stop();
	}
});

test("a crash during a fallback resumes the same fallback instead of starting the chain again", E2E, async () => {
	const desk = await makeDesk({ DESK_FALLBACK: "openai,openrouter" });
	desk.script({ openai: "credits", openrouter: "hang" });
	await desk.start();
	void desk.ask("What is a write-ahead log?").catch(() => {}); // the connection dies with the server
	for (let i = 0; i < 100 && count(desk, "openrouter") === 0; i++) await new Promise((r) => setTimeout(r, 100));
	assert.equal(count(desk, "openrouter"), 1, "the fallback request started");
	await desk.crash(); // kill -9 in the middle of the fallback answer

	desk.script({ openai: "credits", openrouter: "answer:Recovered answer" });
	await desk.start();
	try {
		await desk.waitIdle();
		const transcript = await desk.transcript();
		const why = JSON.stringify({ requests: desk.requests(), transcript, server: desk.output().slice(-1500) }, null, 1);
		assert.deepEqual(transcript.filter((m) => m.role === "user").map((m) => m.text), ["What is a write-ahead log?"], "the question appears once");
		assert.match(transcript.at(-1)?.text ?? "", /Recovered answer/, why);
		assert.equal(count(desk, "openai"), 1, "the provider that already failed was not asked again");
		// What we do not promise: the interrupted model request is sent again after the restart.
		assert.equal(count(desk, "openrouter"), 2);
	} finally {
		await desk.stop();
	}
});

test("only the app's own pages can ask questions: other websites are refused before any model is called", E2E, async () => {
	const desk = await makeDesk({ DESK_PROVIDER: "openrouter", DESK_MODEL: "deepseek/deepseek-v4.1-flash" });
	desk.script({ openrouter: "answer:should never be asked" });
	await desk.start();
	try {
		// What a malicious page can send without a preflight: a plain-text body, with its own Origin (or none).
		for (const origin of [undefined, "https://evil.example"]) {
			const res = await fetch(`${desk.origin}/api/ask`, {
				method: "POST",
				headers: { "content-type": "text/plain", ...(origin ? { origin } : {}) },
				body: JSON.stringify({ content: "Spend my credits", requestId: `csrf-${origin}` }),
			});
			assert.equal(res.status, 403, `Origin ${origin ?? "(none)"} is refused`);
		}
		assert.equal(count(desk, "openrouter"), 0, "no model was called");
		assert.deepEqual(await desk.transcript(), [], "nothing was added to the conversation");
	} finally {
		await desk.stop();
	}
});
