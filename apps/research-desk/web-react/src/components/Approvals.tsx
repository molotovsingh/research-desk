import type { Approval } from "../api";

type Props = { approvals: Approval[]; onAnswer: (id: string, allow: boolean) => void };

/** "Overwrite this note?" cards. The agent's save_note waits until you answer, even across restarts. */
export function Approvals({ approvals, onAnswer }: Props) {
	return approvals.map((a) => (
		<div className="approval" key={a.id}>
			<strong>Overwrite research/{a.file}?</strong> The agent wants to replace this note.
			<details>
				<summary>Current</summary>
				<pre>{a.existing}</pre>
			</details>
			<details open>
				<summary>Proposed</summary>
				<pre>{a.proposed}</pre>
			</details>
			<div className="actions">
				<button className="yes" onClick={() => onAnswer(a.id, true)}>Approve</button>
				<button onClick={() => onAnswer(a.id, false)}>Keep current</button>
			</div>
		</div>
	));
}
