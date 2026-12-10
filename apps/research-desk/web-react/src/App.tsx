import { useCallback, useEffect, useRef, useState } from "react";
import { Approvals } from "./components/Approvals";
import { Composer } from "./components/Composer";
import { MessageView } from "./components/MessageView";
import { NotesDrawer } from "./components/NotesDrawer";
import { useDesk } from "./useDesk";

export function App() {
	const { info, messages, busy, loadError, ask, models, chooseModel, approvals, answerApproval } = useDesk();
	const [notesOpen, setNotesOpen] = useState(false);
	const scroller = useRef<HTMLElement>(null);
	const closeNotes = useCallback(() => setNotesOpen(false), []);

	// Follow the conversation as it grows, including while an answer streams.
	useEffect(() => {
		scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
	}, [messages, approvals]);

	return (
		<>
			<header>
				<h1><a href="/" className="home" title="Home">Research Desk</a></h1>
				{info && <span className="muted">v{info.version} · React</span>}
				{models && (
					<select
						className="model"
						title="Model for the next question"
						disabled={busy !== null}
						value={`${models.current.provider}|${models.current.modelId}`}
						onChange={(e) => {
							const [provider, modelId] = e.target.value.split("|");
							void chooseModel({ provider: provider!, modelId: modelId! });
						}}
					>
						{models.options.map((o) => (
							<option key={`${o.provider}|${o.modelId}`} value={`${o.provider}|${o.modelId}`}>
								{o.label} · {o.provider}
							</option>
						))}
					</select>
				)}
				<button className="push" onClick={() => setNotesOpen((o) => !o)}>Notes</button>
			</header>

			<main ref={scroller}>
				<div className="log">
					{loadError && <div className="error">{loadError}</div>}
					{!loadError && messages.length === 0 && (
						<div className="empty">Ask anything. Worthwhile answers are saved as notes.</div>
					)}
					{messages.map((m) => <MessageView key={m.id} message={m} />)}
					<Approvals approvals={approvals} onAnswer={answerApproval} />
				</div>
			</main>

			<Composer disabled={busy !== null || !!loadError} status={busy} onSend={ask} />
			<NotesDrawer open={notesOpen} onClose={closeNotes} />
		</>
	);
}
