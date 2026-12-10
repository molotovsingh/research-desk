import { type FormEvent, type KeyboardEvent, useEffect, useRef, useState } from "react";

type Props = { disabled: boolean; status: string | null; onSend: (text: string) => void };

export function Composer({ disabled, status, onSend }: Props) {
	const [text, setText] = useState("");
	const input = useRef<HTMLTextAreaElement>(null);

	// Grow with the text, up to the CSS max-height.
	useEffect(() => {
		const el = input.current;
		if (!el) return;
		el.style.height = "";
		el.style.height = `${el.scrollHeight}px`;
	}, [text]);

	// Back in the box once an answer finishes.
	useEffect(() => {
		if (!disabled) input.current?.focus();
	}, [disabled]);

	const submit = (e?: FormEvent) => {
		e?.preventDefault();
		const content = text.trim();
		if (!content || disabled) return;
		setText("");
		onSend(content);
	};
	const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
		if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) submit(e);
	};

	return (
		<footer>
			<form onSubmit={submit}>
				<textarea
					ref={input}
					rows={1}
					placeholder="Ask a question…"
					value={text}
					disabled={disabled}
					onChange={(e) => setText(e.target.value)}
					onKeyDown={onKeyDown}
					autoFocus
				/>
				<button disabled={disabled || !text.trim()}>Ask</button>
			</form>
			<div className="hint">{status ?? "Enter to send · Shift+Enter for a new line"}</div>
		</footer>
	);
}
