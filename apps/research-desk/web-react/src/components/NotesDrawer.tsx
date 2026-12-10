import { useEffect, useState } from "react";
import { getNote, getNotes } from "../api";
import { Markdown } from "./Markdown";

type Props = { open: boolean; onClose: () => void };

export function NotesDrawer({ open, onClose }: Props) {
	const [files, setFiles] = useState<string[]>([]);
	const [note, setNote] = useState<{ file: string; text: string }>();

	// Refresh the list every time the drawer opens: the agent may have saved a note since.
	useEffect(() => {
		if (!open) return;
		setNote(undefined);
		getNotes().then(setFiles).catch(() => setFiles([]));
	}, [open]);

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [onClose]);

	const openNote = async (file: string) => setNote({ file, text: await getNote(file) });

	return (
		<aside className={open ? "open" : ""} aria-hidden={!open}>
			<div className="top">
				{note ? (
					<button className="link" onClick={() => setNote(undefined)}>← Notes</button>
				) : (
					<h2>Notes</h2>
				)}
				<button onClick={onClose}>Close</button>
			</div>
			{note ? (
				<Markdown text={note.text} />
			) : files.length ? (
				<ul className="notes">
					{files.map((file) => (
						<li key={file}>
							<button className="link" onClick={() => openNote(file)}>{file.replace(/\.md$/, "")}</button>
						</li>
					))}
				</ul>
			) : (
				<p className="muted">No notes yet.</p>
			)}
		</aside>
	);
}
