// Loaded with `node --import` into the server under test. It replaces the model providers at their real
// boundary, the network: requests to OpenAI and OpenRouter are answered from a script file, every request is
// logged, and any other outside address is refused, so a test can never reach a real provider.
//
//   FAKE_SCRIPT  JSON file: { "openai": mode, "openrouter": mode }, read at each request. A list of modes is
//                used in order, one per request to that provider (the last one repeats).
//   FAKE_LOG     file that gets one JSON line per provider request
// Modes: "credits" (402), "policy" (403 refusal), "answer:<text>" (a streamed answer), "hang" (starts, never ends),
//        "late:<ms>:<text>" (starts at once, the answer arrives <ms> later),
//        "tool:<name>:<json arguments>" (the model calls a tool),
//        "tools:<json [[name, arguments], ...]>" (several tool calls in one reply, each with its own call id).
import { appendFileSync, readFileSync } from "node:fs";

const realFetch = globalThis.fetch;
const HOSTS: Record<string, string> = { "api.openai.com": "openai", "openrouter.ai": "openrouter" };

const json = (status: number, body: unknown) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function sse(chunks: string[], end: boolean, delayMs = 0): Response {
	const encoder = new TextEncoder();
	const stream = new ReadableStream({
		async start(controller) {
			const [first, ...rest] = chunks;
			if (first !== undefined) controller.enqueue(encoder.encode(`data: ${first}\n\n`));
			if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
			for (const chunk of rest) controller.enqueue(encoder.encode(`data: ${chunk}\n\n`));
			if (end) {
				controller.enqueue(encoder.encode("data: [DONE]\n\n"));
				controller.close();
			}
			// otherwise the stream stays open forever, like a provider that stalls mid-answer
		},
	});
	return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

// OpenAI-compatible chat completion chunks (OpenRouter's DeepSeek models use this API).
const chunk = (delta: Record<string, unknown>, finish: string | null, usage?: unknown) =>
	JSON.stringify({ id: "fake", object: "chat.completion.chunk", created: 0, model: "fake", choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) });

function toolCall(name: string, args: string): Response {
	const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
	const call = { index: 0, id: `call_${name}`, type: "function", function: { name, arguments: args } };
	return sse([chunk({ role: "assistant", tool_calls: [call] }, null), chunk({}, "tool_calls", usage)], true);
}

function toolCalls(calls: [string, unknown][]): Response {
	const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
	const list = calls.map(([name, args], index) => ({ index, id: `call_${name}_${index}`, type: "function", function: { name, arguments: JSON.stringify(args) } }));
	return sse([chunk({ role: "assistant", tool_calls: list }, null), chunk({}, "tool_calls", usage)], true);
}

function answer(text: string, delayMs = 0): Response {
	const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
	if (delayMs > 0) {
		return sse([chunk({ role: "assistant", content: "" }, null), chunk({ content: text }, null), chunk({}, "stop", usage)], true, delayMs);
	}
	return sse([chunk({ role: "assistant", content: text }, null), chunk({}, "stop", usage)], true);
}

globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
	const url = new URL(input instanceof Request ? input.url : String(input));
	if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return realFetch(input, init);
	const provider = HOSTS[url.hostname];
	if (!provider) throw new Error(`fake-network: blocked request to ${url.hostname}`);

	const earlier = readFileSync(process.env.FAKE_LOG!, "utf8").split("\n").filter((l) => l.includes(`"${provider}"`)).length;
	appendFileSync(process.env.FAKE_LOG!, `${JSON.stringify({ provider, path: url.pathname })}\n`);
	const scripted: string | string[] = JSON.parse(readFileSync(process.env.FAKE_SCRIPT!, "utf8"))[provider] ?? "credits";
	const mode = Array.isArray(scripted) ? scripted[Math.min(earlier, scripted.length - 1)]! : scripted;
	if (mode === "credits") return json(402, { error: { message: "Insufficient credits: add credits to continue", code: 402 } });
	if (mode === "policy") return json(403, { error: { message: "Request blocked by content policy", code: 403 } });
	if (mode === "hang") return sse([chunk({ role: "assistant", content: "Partial" }, null)], false);
	if (mode.startsWith("answer:")) return answer(mode.slice("answer:".length));
	if (mode.startsWith("late:")) {
		const [, ms, ...text] = mode.split(":");
		return answer(text.join(":"), Number(ms));
	}
	if (mode.startsWith("tools:")) return toolCalls(JSON.parse(mode.slice("tools:".length)));
	if (mode.startsWith("tool:")) {
		const [, name, ...args] = mode.split(":");
		return toolCall(name!, args.join(":"));
	}
	throw new Error(`fake-network: unknown mode ${mode}`);
};
