// Research Desk in the terminal.
//
//   node desk.ts                       chat: type questions at the > prompt
//   node desk.ts "What is a CRDT?"     ask one question and exit
//   node desk.ts --history             print the conversation so far
//   node desk.ts --version             print the version
//   In chat: /model lists models, /model N switches (stored; the broker also falls back on its own).
//
// Kill it mid-answer (Ctrl-C, even kill -9) and start it again: the question is finished from storage.
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { type AskEvent, type AskResult, listNoteFiles, openDesk, type PendingApproval, VERSION } from "./core.ts";

if (process.argv[2] === "--version" || process.argv[2] === "-v") {
	console.log(`Research Desk ${VERSION}`);
	process.exit(0);
}

let desk: Awaited<ReturnType<typeof openDesk>>;
try {
	desk = await openDesk("terminal");
} catch (error) {
	console.error((error as Error).message);
	process.exit(1);
}

const args = process.argv.slice(2);
const oneShot = args.length > 0 && args[0] !== "--history";
let waiting: PendingApproval | undefined; // an approval this terminal is asking you about

function print(event: AskEvent): void {
	if (event.type === "text") process.stdout.write(event.delta);
	else if (event.type === "tool") process.stdout.write(`\n  [tool] ${event.name}\n`);
	else if (event.type === "model") process.stdout.write(`\n  [switched to ${event.model.provider}/${event.model.modelId}: ${event.reason}]\n`);
	else {
		const { file, existing, proposed } = event.approval;
		const lines = (text: string) => text.split("\n").length;
		console.log(`\n\n  The agent wants to overwrite research/${file} (${lines(existing)} lines → ${lines(proposed)} lines).`);
		console.log(proposed.split("\n").map((l) => `  │ ${l}`).join("\n"));
		if (oneShot) {
			console.log("\n  Answer it in chat mode: run node desk.ts. The question waits until then, even across restarts.");
			process.exit(0);
		}
		waiting = event.approval;
		process.stdout.write("  Approve? Type y to overwrite, n to keep the current note: ");
	}
}

/** /model lists the choices; /model N switches to number N. */
async function modelCommand(arg: string): Promise<void> {
	const options = desk.modelOptions;
	if (arg) {
		const choice = options[Number(arg) - 1];
		if (!choice) return void console.log(`  No model ${arg}. Type /model to see the list.`);
		await desk.setModel(choice);
		return void console.log(`  Now using ${choice.label} (${choice.provider}/${choice.modelId}).`);
	}
	options.forEach((o, i) => {
		const mark = o.provider === desk.model.provider && o.modelId === desk.model.modelId ? "●" : " ";
		console.log(`  ${mark} ${i + 1}. ${o.label}  (${o.provider}/${o.modelId})`);
	});
	console.log("  Type /model N to switch.");
}

function report(result: AskResult): boolean {
	process.stdout.write("\n");
	if (result.ok) return true;
	console.error(`\nUnanswered (${result.reason}) using ${desk.model.provider}/${desk.model.modelId}`);
	if (result.detail) console.error(result.detail);
	if (result.reason !== "cancelled") console.error("Try another model: DESK_PROVIDER=openai|google|xai|deepseek|openrouter");
	return false;
}

async function ask(content: string): Promise<boolean> {
	return report(await desk.ask({ content, requestId: randomUUID() }, print));
}

/** The question start-up carried on (a killed run left it unfinished): follow it, approval included; never re-ask it. */
async function follow(recovered: NonNullable<typeof desk.recovered>): Promise<boolean> {
	console.log(`↻ Resuming unfinished question: "${recovered.content}"`);
	desk.attach(print); // nothing to attach to if it has already ended; its result still says how
	return report(await recovered.result);
}

async function printHistory(): Promise<void> {
	for (const item of await desk.history()) {
		if (item.role === "user") console.log(`\n> ${item.text}`);
		else if (item.text) console.log(item.text);
	}
}

if (args[0] === "--history") {
	await printHistory();
	await desk.close();
	process.exit(0);
}

if (oneShot) {
	// One-shot mode: node desk.ts "question". A question a killed run left unfinished goes first.
	if (desk.recovered) await follow(desk.recovered);
	if (!(await ask(args.join(" ")))) process.exitCode = 1;
} else {
	// Chat mode: node desk.ts. Answers run in the background so the next line can answer an approval;
	// other lines wait in a queue and are handled in order once the answer is done.
	console.log(
		`Research Desk v${VERSION} (${desk.model.provider}/${desk.model.modelId}). Type a question; /model, /history, /notes, /exit.`,
	);
	console.log(
		desk.fallback.length ? `Fallback: ${desk.fallback.join(" → ")}` : "Fallback: off (set DESK_FALLBACK to allow switching providers)",
	);
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	const queue: string[] = [];
	let closing = false;
	let running: Promise<void> | undefined;
	let inputOpen = true;
	rl.on("close", () => (inputOpen = false));
	rl.on("SIGINT", () => {
		// Ctrl-C at the prompt quits. Mid-answer it exits at once, leaving the question pending;
		// the next start finishes it from storage.
		if (running) {
			console.log("\n(interrupted; run node desk.ts to resume)");
			process.exit(130);
		}
		rl.close();
	});
	rl.setPrompt("\n> ");

	const start = (work: Promise<boolean>) => {
		running = work
			.then(
				() => {},
				// Closing while an approval waits ends this wait; the question itself stays pending.
				(error) => void (closing || console.error(`\n${(error as Error).message}`)),
			)
			.finally(() => {
				running = undefined;
				waiting = undefined;
				void drain();
			});
	};
	async function drain(): Promise<void> {
		while (!running && queue.length > 0) {
			const line = queue.shift()!;
			if (line === "/exit" || line === "/quit") return void rl.close();
			if (line === "/history") await printHistory();
			else if (line === "/model" || line.startsWith("/model ")) await modelCommand(line.slice(6).trim());
			else if (line === "/notes") {
				const files = listNoteFiles();
				console.log(files.length ? files.map((f) => `  research/${f}`).join("\n") : "  (no notes yet)");
			} else if (line) start(ask(line));
		}
		if (!running && inputOpen) rl.prompt();
	}

	// First, follow a question a killed run left unfinished (it may be waiting for an approval).
	if (desk.recovered) start(follow(desk.recovered));
	else rl.prompt();

	// The async iterator buffers lines typed (or piped) while an answer streams, and ends on Ctrl-D.
	for await (const raw of rl) {
		const line = raw.trim();
		if (waiting) {
			const id = waiting.id;
			if (/^(y|yes)$/i.test(line)) {
				waiting = undefined;
				await desk.decide(id, true);
				console.log("  Approved: writing the note.");
			} else if (/^(n|no)$/i.test(line)) {
				waiting = undefined;
				await desk.decide(id, false);
				console.log("  Kept the current note.");
			} else process.stdout.write("  Type y to overwrite or n to keep the current note: ");
			continue;
		}
		queue.push(line);
		await drain();
	}
	// Input ended (Ctrl-D, end of piped input, or /exit): finish what is running and what is queued,
	// unless it is waiting for an approval, which stays pending for the next start.
	while (running && !waiting) await running;
	if (waiting) console.log("\n(The agent is still waiting for your approval. It will ask again next time you start.)");
	closing = true;
}
await desk.close();
process.exit(process.exitCode ?? 0); // don't wait for an approval that stays pending
