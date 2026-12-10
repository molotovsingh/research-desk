import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

// Real Markdown (tables, task lists, strikethrough via GFM). Links open in a new tab.
// react-markdown renders to React elements and never injects raw HTML, so model output is safe.
export function Markdown({ text }: { text: string }) {
	return (
		<ReactMarkdown
			remarkPlugins={[remarkGfm]}
			components={{ a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noopener" /> }}
		>
			{text}
		</ReactMarkdown>
	);
}
