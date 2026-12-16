// Models for Research Desk: which providers have keys, which models you can pick, and the fallback list the
// broker may use when a provider fails (no credits, bad key, rate limit).
//
// Fallback is opt-in. Switching providers sends the conversation to another company, so the broker only
// switches to providers you list in DESK_FALLBACK (comma-separated, in order), e.g. DESK_FALLBACK=openrouter,openai.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { xaiProvider } from "@earendil-works/pi-ai/providers/xai";

export type ModelRef = { provider: string; modelId: string };
export type ModelOption = ModelRef & { label: string };

/**
 * Providers, each with a short list of models to choose from (the first is its default).
 * Full catalogues are huge (OpenRouter lists ~490 models), so the picker offers a few known-good ones.
 */
const PROVIDERS = [
	{ name: "openrouter", make: openrouterProvider, key: "OPENROUTER_API_KEY",
		models: ["deepseek/deepseek-v4.1-flash", "google/gemini-3.5-flash", "openai/gpt-5.4-mini", "anthropic/claude-haiku-5.5", "anthropic/claude-sonnet-5.5"] },
	{ name: "openai", make: openaiProvider, key: "OPENAI_API_KEY", models: ["gpt-5.4-mini", "gpt-6-sol"] },
	{ name: "google", make: googleProvider, key: "GEMINI_API_KEY", models: ["gemini-3.5-flash"] },
	{ name: "xai", make: xaiProvider, key: "XAI_API_KEY", models: ["grok-4.7"] },
	{ name: "deepseek", make: deepseekProvider, key: "DEEPSEEK_API_KEY", models: ["deepseek-flash"] },
] as const;

/** The key comes from the environment, or else from pi's own auth file (~/.pi/agent/auth.json). */
function loadKey(name: string, key: string): boolean {
	if (process.env[key]) return true;
	try {
		const entry = JSON.parse(readFileSync(join(homedir(), ".pi", "agent", "auth.json"), "utf8"))[name];
		if (entry?.type === "api_key" && typeof entry.key === "string") process.env[key] = entry.key;
	} catch {
		// no pi auth file: this provider is simply not available
	}
	return Boolean(process.env[key]);
}

/** Registers every provider that has a key, and lists the models you can choose from, in fallback order. */
export function setUpModels() {
	const models = createModels();
	const options: ModelOption[] = [];
	for (const p of PROVIDERS) {
		if (!loadKey(p.name, p.key)) continue;
		const provider = p.make();
		models.setProvider(provider);
		for (const modelId of p.models) {
			const model = models.getModel(provider.id, modelId);
			if (model) options.push({ provider: provider.id, modelId, label: model.name });
		}
	}
	if (options.length === 0) {
		throw new Error(`No model provider has a key. Set one of ${PROVIDERS.map((p) => p.key).join(", ")}, or add it to ~/.pi/agent/auth.json.`);
	}
	return { models, options, fallback: fallbackList(options) };
}

export const sameModel = (a: ModelRef | undefined, b: ModelRef | undefined) =>
	a !== undefined && b !== undefined && a.provider === b.provider && a.modelId === b.modelId;

/**
 * The model to start with: DESK_PROVIDER / DESK_MODEL when set (an explicit override), else the model the
 * conversation already has (your last choice, stored by Pi Durable), else the first available option.
 */
export function startModel(options: ModelOption[], stored: ModelRef | undefined): ModelRef {
	const envProvider = process.env.DESK_PROVIDER;
	if (envProvider) {
		const match = options.find((o) => o.provider === envProvider && (!process.env.DESK_MODEL || o.modelId === process.env.DESK_MODEL));
		if (match) return match;
		if (process.env.DESK_MODEL && options.some((o) => o.provider === envProvider)) {
			return { provider: envProvider, modelId: process.env.DESK_MODEL }; // a model outside the short list
		}
		throw new Error(`DESK_PROVIDER "${envProvider}" has no key or no such model. Available: ${[...new Set(options.map((o) => o.provider))].join(", ")}`);
	}
	if (stored && options.some((o) => o.provider === stored.provider)) return stored;
	return options[0]!;
}

/** A provider's default model (the first on its short list), also for a provider that has no key now. */
export function defaultModel(provider: string): ModelRef | undefined {
	const p = PROVIDERS.find((p) => p.name === provider);
	return p ? { provider, modelId: p.models[0] } : undefined;
}

/** The providers you allow the broker to switch to (DESK_FALLBACK), in your order, keeping those with a key. */
function fallbackList(options: ModelOption[]): string[] {
	const allowed = (process.env.DESK_FALLBACK ?? "").split(",").map((s) => s.trim()).filter(Boolean);
	return allowed.filter((name, i) => allowed.indexOf(name) === i && options.some((o) => o.provider === name));
}

/**
 * Failures worth switching providers for: the provider can't serve us (credits, key, rate limit, unknown model).
 * Switching sends the conversation to another company, so it needs a clear reason:
 * 1. Refusals and bad requests never switch, whatever else their message mentions: they would fail elsewhere too,
 *    or must not be retried elsewhere. ("400 Bad Request: insufficient context window" is a bad request, not an
 *    empty account.)
 * 2. Then only clear availability failures switch. An unclear error does not; neither does a bare 403 (it can be a
 *    policy denial), unless its message says why.
 * Model errors reach us as text (Pi Durable passes the provider's message on), so these are text checks.
 */
// "400" counts only as a status (at the start, in brackets, after "status", "status_code", "HTTP", "error" or a JSON
// "code"), not as a number in the text ("you can only afford 400 tokens" is a credit failure).
const REFUSED_OR_BAD =
	/(?:^|\(|\b(?:status|status_code|http|error)\b\W{0,3}|"code"\s*:\s*)400\b|bad request|invalid[ _]request|content policy|policy|moderation|safety|refus|blocked|prohibited|not allowed/i;
const UNAVAILABLE =
	/\b(401|402|429)\b|\bcredits?\b|\bbalance\b|quota|billing|spending limit|rate.?limit|insufficient[ _](credits?|balance|funds|quota)|api[ _-]?key|unauthori[sz]ed|model not (found|available)|no such model/i;

export function worthSwitching(reason: string | undefined, detail: unknown): boolean {
	if (reason === "no_model") return true;
	if (reason !== "model_error") return false;
	const text = String(detail ?? "");
	if (REFUSED_OR_BAD.test(text)) return false;
	return UNAVAILABLE.test(text);
}

/** The next provider to try: the first allowed provider not yet tried, with its default model. */
export function nextFallback(options: ModelOption[], allowed: string[], tried: ReadonlySet<string>): ModelOption | undefined {
	const provider = allowed.find((name) => !tried.has(name));
	return provider === undefined ? undefined : options.find((o) => o.provider === provider);
}
