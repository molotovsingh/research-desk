import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "./api";

export type Message = {
	id: string;
	role: "user" | "assistant";
	text: string;
	tools: string[];
	notes?: string[]; // broker switches, shown above the answer
	error?: string;
	streaming?: boolean;
};

const toMessages = (items: api.HistoryItem[]): Message[] =>
	items.map((item, i) => ({ id: `h${i}`, ...item }));

/** Everything the page needs: model info, the conversation, and ask(). Components only render. */
export function useDesk() {
	const [info, setInfo] = useState<{ version: string; model: string }>();
	const [messages, setMessages] = useState<Message[]>([]);
	const [busy, setBusy] = useState<string | null>(null); // a status line while working, else null
	const [loadError, setLoadError] = useState<string>();
	const [models, setModels] = useState<{ current: api.Model; options: api.Model[] }>();
	const [approvals, setApprovals] = useState<api.Approval[]>([]);

	// Approvals are checked on a timer, not only from the answer stream, so they also show after a restart.
	const refreshApprovals = useCallback(async () => {
		const pending = await api.getApprovals().catch(() => [] as api.Approval[]);
		setApprovals((now) => (now.map((a) => a.id).join() === pending.map((a) => a.id).join() ? now : pending));
	}, []);
	useEffect(() => {
		void refreshApprovals();
		const timer = setInterval(refreshApprovals, 1500);
		return () => clearInterval(timer);
	}, [refreshApprovals]);
	const answerApproval = useCallback(async (id: string, allow: boolean) => {
		try {
			await api.decide(id, allow);
		} catch (error) {
			alert((error as Error).message);
		}
		await refreshApprovals();
	}, [refreshApprovals]);
	const loadModels = useCallback(async () => setModels(await api.getModels()), []);
	const chooseModel = useCallback(async (model: api.Model) => {
		try {
			await api.setModel(model);
		} catch (error) {
			alert((error as Error).message);
		}
		await loadModels(); // show what the server actually uses
	}, [loadModels]);
	const started = useRef(false);

	const reload = useCallback(async () => setMessages(toMessages(await api.getHistory())), []);

	// On load: model info and history. If the server is finishing a question a crash
	// interrupted, wait for it, then reload.
	useEffect(() => {
		if (started.current) return; // React's development mode runs effects twice
		started.current = true;
		(async () => {
			try {
				const state = await api.getState();
				setInfo({ version: state.version, model: state.model });
				await Promise.all([reload(), loadModels()]);
				if (state.busy) {
					setBusy(state.failed ?? `Finishing an interrupted question: “${state.busy}”`);
					let now = state;
					while (now.busy && !now.failed) {
						await new Promise((r) => setTimeout(r, 1500));
						now = await api.getState();
					}
					if (now.failed) return setBusy(now.failed); // it could not be finished: a restart carries it on
					await reload();
					setBusy(null);
				}
			} catch (error) {
				setLoadError(`Can't reach the Research Desk server. Is node server.ts running? (${(error as Error).message})`);
			}
		})();
	}, [reload, loadModels]);

	const ask = useCallback(async (content: string) => {
		const id = crypto.randomUUID();
		setMessages((m) => [
			...m,
			{ id: `${id}-q`, role: "user", text: content, tools: [] },
			{ id, role: "assistant", text: "", tools: [], streaming: true },
		]);
		// Update only the answer being streamed.
		const patch = (change: (m: Message) => Partial<Message>) =>
			setMessages((all) => all.map((m) => (m.id === id ? { ...m, ...change(m) } : m)));

		setBusy("Thinking…");
		try {
			await api.ask(content, (event) => {
				if (event.type === "text") patch((m) => ({ text: m.text + event.delta }));
				if (event.type === "tool") {
					// Text before a tool call is its own paragraph.
					patch((m) => ({ tools: [...m.tools, event.name], text: m.text && !m.text.endsWith("\n") ? `${m.text}\n\n` : m.text }));
				}
				if (event.type === "error") throw new Error(`${event.reason}${event.detail ? `\n${event.detail}` : ""}`);
				if (event.type === "model") {
					const note = `Switched to ${event.model.label ?? event.model.modelId} · ${event.model.provider}. ${event.reason}`;
					patch((m) => ({ notes: [...(m.notes ?? []), note] }));
					setModels((s) => (s ? { ...s, current: event.model } : s));
				}
			});
		} catch (error) {
			patch(() => ({ error: (error as Error).message }));
		} finally {
			patch(() => ({ streaming: false }));
			setBusy(null);
		}
	}, []);

	return { info, messages, busy, loadError, ask, models, chooseModel, approvals, answerApproval };
}
