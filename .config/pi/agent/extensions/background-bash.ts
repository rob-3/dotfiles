/**
 * Background Bash Extension
 *
 * Adds a `background-bash` tool that starts a shell command and returns
 * immediately. When the command finishes, a follow-up message is sent to the
 * agent containing the exit status, duration, and captured stdout/stderr.
 *
 * Usage:
 *   Copy to <agent-dir>/extensions/background-bash.ts (or load with `pi -e`).
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const MAX_OUTPUT_BYTES = 32 * 1024;
const KILL_GRACE_MS = 2000;

/** Keeps only the most recent maxBytes of a stream. */
class BoundedOutput {
	private chunks: Buffer[] = [];
	private size = 0;
	private truncated = false;

	constructor(private readonly maxBytes: number) {}

	append(chunk: Buffer): void {
		if (this.size + chunk.length <= this.maxBytes) {
			this.chunks.push(chunk);
			this.size += chunk.length;
			return;
		}

		this.truncated = true;
		this.chunks.push(chunk);
		this.size += chunk.length;

		while (this.size > this.maxBytes && this.chunks.length > 0) {
			const first = this.chunks[0]!;
			const excess = this.size - this.maxBytes;
			if (first.length <= excess) {
				this.chunks.shift();
				this.size -= first.length;
			} else {
				this.chunks[0] = first.subarray(excess);
				this.size -= excess;
			}
		}
	}

	toString(): string {
		return Buffer.concat(this.chunks).toString("utf8");
	}

	get wasTruncated(): boolean {
		return this.truncated;
	}
}

interface BackgroundTask {
	id: string;
	command: string;
	cwd: string;
	startedAt: number;
	child: ChildProcess;
	stdout: BoundedOutput;
	stderr: BoundedOutput;
}

function formatDuration(ms: number): string {
	if (ms < 1000) return `${ms}ms`;
	const seconds = ms / 1000;
	if (seconds < 60) return `${seconds.toFixed(1)}s`;
	const minutes = Math.floor(seconds / 60);
	const remaining = Math.round(seconds % 60);
	return `${minutes}m ${remaining}s`;
}

function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
	if (child.pid === undefined) {
		try {
			child.kill(signal);
		} catch {
			// Already gone.
		}
		return;
	}

	if (process.platform === "win32") {
		try {
			child.kill(signal);
		} catch {
			// Already gone.
		}
		return;
	}

	try {
		// The child is spawned detached, so it leads its own process group.
		process.kill(-child.pid, signal);
	} catch {
		try {
			child.kill(signal);
		} catch {
			// Already gone.
		}
	}
}

function findBash(): string {
	if (process.env.PI_BASH_SHELL) return process.env.PI_BASH_SHELL;

	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (!dir) continue;
		const candidate = join(dir, "bash");
		if (existsSync(candidate)) return candidate;
	}

	for (const candidate of ["/bin/bash", "/usr/bin/bash", "/bin/sh"]) {
		if (existsSync(candidate)) return candidate;
	}

	return process.env.SHELL || "/bin/sh";
}

function getShell(): { executable: string; args: (command: string) => string[] } {
	if (process.platform === "win32") {
		const executable = process.env.ComSpec || "cmd.exe";
		return { executable, args: (command) => ["/d", "/s", "/c", command] };
	}
	return { executable: findBash(), args: (command) => ["-c", command] };
}

export default function backgroundBashExtension(pi: ExtensionAPI) {
	const tasks = new Map<string, BackgroundTask>();
	let taskCounter = 0;
	let shuttingDown = false;

	const backgroundBashTool = defineTool({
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
			const cwd = resolve(ctx.cwd, params.cwd ?? ".");
			if (signal?.aborted) {
				return {
					content: [{ type: "text", text: "Cancelled before starting." }],
					details: { taskId: "", command: params.command, cwd, status: "cancelled" },
				};
			}

			const command = params.command;
			if (!command.trim()) {
				throw new Error("Command must not be empty.");
			}

			try {
				if (!statSync(cwd).isDirectory()) {
					throw new Error(`Working directory is not a directory: ${cwd}`);
				}
			} catch (error) {
				if (error instanceof Error && error.message.startsWith("Working directory is not a directory:")) {
					throw error;
				}
				throw new Error(`Working directory does not exist: ${cwd}`);
			}

			const id = `bg-${++taskCounter}`;
			const shell = getShell();
			const child = spawn(shell.executable, shell.args(command), {
				cwd,
				env: process.env,
				stdio: ["ignore", "pipe", "pipe"],
				detached: process.platform !== "win32",
			});

			const task: BackgroundTask = {
				id,
				command,
				cwd,
				startedAt: Date.now(),
				child,
				stdout: new BoundedOutput(MAX_OUTPUT_BYTES),
				stderr: new BoundedOutput(MAX_OUTPUT_BYTES),
			};
			tasks.set(id, task);

			child.stdout?.on("data", (chunk: Buffer) => task.stdout.append(chunk));
			child.stderr?.on("data", (chunk: Buffer) => task.stderr.append(chunk));

			let settled = false;
			const finish = (error?: Error, exitCode: number | null = null, exitSignal: NodeJS.Signals | null = null) => {
				if (settled) return;
				settled = true;
				tasks.delete(id);

				if (shuttingDown) return;

				const durationMs = Date.now() - task.startedAt;
				const stdout = task.stdout.toString();
				const stderr = task.stderr.toString();

				let status: string;
				if (error) {
					status = `failed to start: ${error.message}`;
				} else if (exitSignal) {
					status = `killed by signal ${exitSignal}`;
				} else if (exitCode === 0) {
					status = "completed successfully (exit code 0)";
				} else {
					status = `exited with code ${exitCode}`;
				}

				const lines = [
					`Background command ${id} finished: ${status}.`,
					`Command: ${command}`,
					`Directory: ${cwd}`,
					`Duration: ${formatDuration(durationMs)}`,
				];

				const stdoutBody = stdout.trimEnd();
				const stderrBody = stderr.trimEnd();

				if (stdoutBody) {
					const note = task.stdout.wasTruncated ? ` (truncated, showing last ${MAX_OUTPUT_BYTES} bytes)` : "";
					lines.push("", `stdout${note}:`, stdoutBody);
				}
				if (stderrBody) {
					const note = task.stderr.wasTruncated ? ` (truncated, showing last ${MAX_OUTPUT_BYTES} bytes)` : "";
					lines.push("", `stderr${note}:`, stderrBody);
				}
				if (!stdoutBody && !stderrBody) {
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
								signal: exitSignal,
								durationMs,
								stdoutTruncated: task.stdout.wasTruncated,
								stderrTruncated: task.stderr.wasTruncated,
								error: error?.message,
							},
						},
						{ deliverAs: "followUp", triggerTurn: true },
					);
				} catch (sendError) {
					// The session may have been torn down or replaced while the command ran.
					console.error(`background-bash: failed to send completion message for ${id}:`, sendError);
				}
			};

			child.on("error", (error) => finish(error));
			child.on("close", (code, exitSignal) => finish(undefined, code, exitSignal));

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
	});

	pi.registerTool(backgroundBashTool);

	pi.on("session_shutdown", async () => {
		shuttingDown = true;
		for (const task of tasks.values()) {
			killProcessTree(task.child, "SIGTERM");
			const timer = setTimeout(() => {
				killProcessTree(task.child, "SIGKILL");
			}, KILL_GRACE_MS);
			timer.unref();
		}
		tasks.clear();
	});
}
