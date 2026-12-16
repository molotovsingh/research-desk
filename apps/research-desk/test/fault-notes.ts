// Test-only preload for the server under test (makeDesk(..., { imports })). Inactive unless NOTE_FAULT is set, so it
// does nothing when the test runner loads this file by itself.
//   NOTE_FAULT=crash-mid-write, NOTE_FAULT_MARK=<text>: the first write of a file under research/ whose content contains
//   <text> writes only its first half, then the process is killed (kill -9): a crash in the middle of saving a note.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

if (process.env.NOTE_FAULT === "crash-mid-write") {
	const mark = process.env.NOTE_FAULT_MARK ?? "";
	const realWrite = fs.writeFileSync;
	fs.writeFileSync = function (this: unknown, path: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, ...rest: unknown[]) {
		const text = typeof data === "string" ? data : Buffer.from(data as Uint8Array).toString("utf8");
		if (typeof path === "string" && path.includes("/research/") && mark && text.includes(mark)) {
			realWrite.call(this, path, text.slice(0, Math.floor(text.length / 2)));
			process.kill(process.pid, "SIGKILL");
		}
		return realWrite.call(this, path, data, ...(rest as []));
	} as typeof fs.writeFileSync;
	syncBuiltinESMExports();
}
