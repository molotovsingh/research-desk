import type { Message } from "../useDesk";
import { Markdown } from "./Markdown";

export function MessageView({ message }: { message: Message }) {
	if (message.role === "user") return <div className="msg user">{message.text}</div>;
	return (
		<div className={`msg assistant${message.streaming ? " cursor" : ""}`}>
			{message.notes?.map((note, i) => (
				<div className="switched" key={i}>{note}</div>
			))}
			{message.tools.length > 0 && (
				<div className="tools">
					{message.tools.map((tool, i) => (
						<span className="tool" key={i}>{tool.replace(/_/g, " ")}</span>
					))}
				</div>
			)}
			<Markdown text={message.text} />
			{message.error && <div className="error">{message.error}</div>}
		</div>
	);
}
