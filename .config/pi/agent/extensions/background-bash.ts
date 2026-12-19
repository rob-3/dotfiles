import { statSync } from "node:fs";
import { resolve } from "node:path";
import { createLocalBashOperations, defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const MAX_OUTPUT_BYTES = 32 * 1024;

/** Keeps only the last max bytes of a stream. */
class Tail {
	private chunks: Buffer[] = [];
	private bytes = 0;
	truncated = false;

	append(chunk: Buffer): void {
		this.chunks.push(chunk);
		this.bytes += chunk.length;
		if (this.bytes <= MAX_OUTPUT_BYTES) return;

		this.truncated = true;
		while (this.bytes > MAX_OUTPUT_BYTES) {
			const first = this.chunks[0]!;
			const excess = this.bytes - MAX_OUTPUT_BYTES;
			if (first.length <= excess) {
				this.chunks.shift();
				this.bytes -= first.length;
			} else {
				this.chunks[0] = first.subarray(excess);
				this.bytes -= excess;
			}
		}
	}

	toString(): string {
		return Buffer.concat(this.chunks).toString("utf8").trimEnd();
	}
}

export default function backgroundBashExtension(pi: ExtensionAPI) {
	const bash = createLocalBashOperations({ shellPath: process.env.PI_BASH_SHELL });
	const tasks = new Map<string, AbortController>();
	let taskCounter = 0;
	let shuttingDown = false;

	pi.registerTool(
		defineTool({
			name: "background-bash",
			label: "Background Bash",
			description:
				"Start a shell command in the background and return immediately. When the command finishes, a follow-up message with its exit status and output is sent to you automatically.",
			promptSnippet:
				"Run a shell command in the background and receive a follow-up message when it completes",
			promptGuidelines: [
				"Use background-bash for long-running shell commands (builds, test suites, servers, watches) that should not block the conversation.",
				"After calling background-bash, continue with other work or end your turn; do not poll for completion because a follow-up message will arrive automatically when the command finishes.",
			],
			parameters: Type.Object({
				command: Type.String({ description: "Shell command to run in the background" }),
				cwd: Type.Optional(
					Type.String({
						description: "Working directory for the command (defaults to the current working directory)",
					}),
				),
			}),

			async execute(_toolCallId, params, signal, _onUpdate, ctx) {
				const command = params.command;
				const cwd = resolve(ctx.cwd, params.cwd ?? ".");
				if (signal?.aborted) {
					return {
						content: [{ type: "text", text: "Cancelled before starting." }],
						details: { taskId: "", command, cwd, status: "cancelled" },
					};
				}
				if (!command.trim()) throw new Error("Command must not be empty.");
				if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
					throw new Error(`Working directory does not exist or is not a directory: ${cwd}`);
				}

				const id = `bg-${++taskCounter}`;
				const controller = new AbortController();
				tasks.set(id, controller);
				const startedAt = Date.now();
				const output = new Tail();

				const finish = (exitCode: number | null, error?: Error) => {
					if (!tasks.delete(id) || shuttingDown) return;

					const durationMs = Date.now() - startedAt;
					const status = error
						? `failed: ${error.message}`
						: exitCode === 0
							? "completed successfully (exit code 0)"
							: `exited with code ${exitCode}`;
					const lines = [
						`Background command ${id} finished: ${status}.`,
						`Command: ${command}`,
						`Directory: ${cwd}`,
						`Duration: ${durationMs}ms`,
					];
					const body = output.toString();
					if (body) {
						const note = output.truncated ? ` (truncated, showing last ${MAX_OUTPUT_BYTES} bytes)` : "";
						lines.push("", `output${note}:`, body);
					} else {
						lines.push("", "(no output)");
					}

					try {
						pi.sendMessage(
							{
								customType: "background-bash",
								content: lines.join("\n"),
								display: true,
								details: {
									taskId: id,
									command,
									cwd,
									exitCode,
									durationMs,
									truncated: output.truncated,
									error: error?.message,
								},
							},
							{ deliverAs: "followUp", triggerTurn: true },
						);
					} catch (sendError) {
						console.error(`background-bash: failed to send completion message for ${id}:`, sendError);
					}
				};

				void bash
					.exec(command, cwd, {
						onData: (chunk) => output.append(chunk),
						signal: controller.signal,
					})
					.then(
						({ exitCode }) => finish(exitCode),
						(error: Error) => finish(null, error),
					);

				return {
					content: [
						{
							type: "text",
							text: `Started background command ${id}.\nCommand: ${command}\nDirectory: ${cwd}\nA follow-up message will be sent automatically when it finishes.`,
						},
					],
					details: { taskId: id, command, cwd, status: "running" },
				};
			},
		}),
	);

	pi.on("session_shutdown", async () => {
		shuttingDown = true;
		for (const controller of tasks.values()) controller.abort();
		tasks.clear();
	});
}
