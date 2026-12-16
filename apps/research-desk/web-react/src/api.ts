// The contract with server.ts. These types mirror core.ts; the server is the only thing
// this front end knows about. Pi Durable is invisible from here.

export type State = { version: string; model: string; busy: string | null; failed?: string | null };
export type HistoryItem = { role: "user" | "assistant"; text: string; tools: string[] };
export type Model = { provider: string; modelId: string; label?: string };
export type AskEvent =
	| { type: "text"; delta: string }
	| { type: "tool"; name: string }
	| { type: "model"; model: Model; reason: string } // the broker switched provider
	| { type: "done" }
	| { type: "error"; reason: string; detail?: string };

async function getJson<T>(path: string): Promise<T> {
	const res = await fetch(path);
	if (!res.ok) throw new Error(`${path}: ${res.status}`);
	return res.json() as Promise<T>;
}

export const getState = () => getJson<State>("/api/state");
export const getHistory = () => getJson<HistoryItem[]>("/api/history");
export const getNotes = () => getJson<string[]>("/api/notes");
/** A note overwrite waiting for your answer (the agent's call is parked until then, even across restarts). */
export type Approval = { id: string; file: string; title: string; proposed: string; existing: string };
export const getApprovals = () => getJson<Approval[]>("/api/approvals");

export async function decide(id: string, allow: boolean): Promise<void> {
	const res = await fetch(`/api/approvals/${encodeURIComponent(id)}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ allow }),
	});
	if (!res.ok) throw new Error(((await res.json()) as { error?: string }).error ?? res.statusText);
}

export const getModels = () => getJson<{ current: Model; options: Model[] }>("/api/models");

/** Choose the model for the next question. The server stores it, so it survives restarts. */
export async function setModel(model: Model): Promise<Model> {
	const res = await fetch("/api/model", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ provider: model.provider, modelId: model.modelId }),
	});
	const body = (await res.json()) as { current?: Model; error?: string };
	if (!res.ok || !body.current) throw new Error(body.error ?? res.statusText);
	return body.current;
}

export async function getNote(file: string): Promise<string> {
	const res = await fetch(`/api/notes/${encodeURIComponent(file)}`);
	if (!res.ok) throw new Error(`No note named ${file}`);
	return res.text();
}

/**
 * Ask a question and receive the answer as it streams. The server replies with server-sent
 * events: one `data: {json}` line per event, separated by blank lines. The requestId makes the
 * question exactly-once, so a retry never asks the model twice.
 */
export async function ask(content: string, onEvent: (event: AskEvent) => void): Promise<void> {
	const res = await fetch("/api/ask", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ content, requestId: crypto.randomUUID() }),
	});
	if (!res.ok || !res.body) {
		const body = (await res.json().catch(() => ({}))) as { error?: string };
		throw new Error(body.error ?? res.statusText);
	}
	const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
	let buffer = "";
	for (;;) {
		const { value, done } = await reader.read();
		if (done) return;
		buffer += value;
		let cut: number;
		while ((cut = buffer.indexOf("\n\n")) >= 0) {
			const line = buffer.slice(0, cut);
			buffer = buffer.slice(cut + 2);
			if (line.startsWith("data: ")) onEvent(JSON.parse(line.slice(6)) as AskEvent);
		}
	}
}
