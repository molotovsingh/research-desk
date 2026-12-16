// Which failures make the broker switch providers, and where it may switch to. Both functions decide
// whether a conversation is sent to another company, so their edge cases are worth pinning down.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type ModelOption, nextFallback, worthSwitching } from "../models.ts";

test("worthSwitching: switch only when the provider can't serve us", () => {
	const cases: [string, unknown, boolean, string][] = [
		["model_error", "You have no credits remaining. Add credits to continue using the API", true, "OpenAI, no credits (real text)"],
		["model_error", '{"error":{"code":402,"message":"Your prepayment credits are depleted."}}', true, "Gemini, 402 (real text)"],
		["model_error", 'xai API error (403): "Your team has either used all available credits or reached its monthly spending limit."', true, "xAI, 403 that says credits (real text)"],
		["model_error", '402: {"message":"Insufficient Balance"}', true, "DeepSeek, 402 (real text)"],
		["model_error", "429 Too Many Requests: rate limit exceeded", true, "rate limit"],
		["model_error", "401 Unauthorized: invalid api key", true, "bad key"],
		["no_model", undefined, true, "model missing"],
		["model_error", "403 Forbidden: request blocked by content policy", false, "403 policy refusal must not be retried elsewhere"],
		["model_error", "403 Forbidden", false, "bare 403 is ambiguous"],
		["model_error", "400 Bad Request: invalid tool schema", false, "bad request would fail everywhere"],
		["model_error", "You exceeded your current quota, please check your plan and billing details.", true, "OpenAI, quota (real wording)"],
		// Refusals and bad requests come first: words like "insufficient", "quota" or "billing" elsewhere in them must
		// not make them look like an empty account.
		["model_error", "400 Bad Request: insufficient context window for this request", false, "a bad request that says 'insufficient'"],
		["model_error", "403 Forbidden: request blocked by content policy (billing account in good standing)", false, "a policy refusal that mentions billing"],
		["model_error", "Request refused for safety reasons: quota of flagged requests exceeded", false, "a safety refusal that mentions quota"],
		// Unclear errors do not switch: sending the conversation to another company needs a clear reason.
		["model_error", "upstream error: insufficient resources", false, "unclear 'insufficient'"],
		["model_error", "Something went wrong", false, "unclear"],
		// A number 400 in a message is not a "400 Bad Request" status.
		["model_error", "402: This request requires more credits, or fewer max_tokens. You requested up to 8192 tokens, but can only afford 400.", true, "credits, with 400 as an amount"],
		["model_error", "429 Too Many Requests: limit of 400 requests per minute reached", true, "rate limit, with 400 as a limit"],
		["model_error", 'openai API error (400): {"error":{"message":"Unsupported parameter"}}', false, "a 400 status in brackets"],
		["model_error", '{"error":{"code":400,"message":"Invalid value for max_tokens"}}', false, "a 400 status as a JSON code"],
		["model_error", "Error 400: invalid tool schema", false, "a 400 status after 'Error'"],
		["model_error", "status_code=400: quota parameter is invalid", false, "a 400 status as status_code, even mentioning quota"],
		["aborted", undefined, false, "you cancelled"],
		["turn_limit", undefined, false, "turn limit"],
	];
	for (const [reason, detail, expected, what] of cases) assert.equal(worthSwitching(reason, detail), expected, what);
});

test("nextFallback: only providers you allowed, in your order, never one already tried", () => {
	const options: ModelOption[] = [
		{ provider: "openrouter", modelId: "deepseek/deepseek-v4.1-flash", label: "DeepSeek" },
		{ provider: "openrouter", modelId: "google/gemini-3.5-flash", label: "Gemini" },
		{ provider: "openai", modelId: "gpt-5.4-mini", label: "GPT-5.4 mini" },
		{ provider: "google", modelId: "gemini-3.5-flash", label: "Gemini" },
	];
	assert.equal(nextFallback(options, [], new Set(["openai"])), undefined, "off when nothing is allowed");
	assert.deepEqual(nextFallback(options, ["google", "openrouter"], new Set(["openai"]))?.provider, "google", "your order, not the catalogue's");
	assert.deepEqual(nextFallback(options, ["openrouter"], new Set(["openai"]))?.modelId, "deepseek/deepseek-v4.1-flash", "a provider's default model");
	assert.equal(nextFallback(options, ["openai", "google"], new Set(["openai", "google"])), undefined, "stops when every allowed provider was tried");
});
