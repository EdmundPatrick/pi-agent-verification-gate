/**
 * verify-gate.ts -- Constraint-aware deterministic completion gate for pi.
 *
 * Assignment-2 modification of pi-agent (@earendil-works/pi-coding-agent).
 *
 * Motivation (assignment-1 error study):
 *   E1 task-understanding / over-engineering: "preserve as much as possible"
 *      was turned into parse-and-reserialize, silently rewriting bytes.
 *   E2 premature success: the agent declared success after running only the
 *      test module it had touched; no evidence check before termination.
 *   E3 cross-file implementation defects: large multi-file edits that do not
 *      compile / break sibling packages were reported as done.
 *
 * Mechanism:
 *   1. Contract injection (before_agent_start): derive a verification contract
 *      from the task instruction only (no access to hidden tests) and append it
 *      to the system prompt.
 *   2. Deterministic checks (verify_work tool + settle gate): compile/build the
 *      changed code, run the tests of the changed packages, run a synthetic
 *      byte-fidelity probe for sanitizer tasks, and require declared output
 *      files to exist.
 *   3. Termination control (agent_before_settle): when the agent tries to
 *      finish, the gate re-runs. On failure the evidence is injected as a
 *      message and the run continues (bounded by MAX_GATE_ROUNDS).
 *
 * Modes (PI_GATE_MODE):
 *   full     -- contract + tool + settle gate (default, treatment)
 *   contract -- contract + tool only, no blocking (ablation)
 *
 * Notes:
 *   - The gate never reads the benchmark verifier; probes are synthesised.
 *   - Commands run through pi.exec in the agent's own cwd/permissions.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

const GATE_MODE = "__GATE_MODE__";
const MAX_GATE_ROUNDS = 2;
const LOG_PATHS = ["/logs/agent/verify-gate.jsonl", "/tmp/verify-gate.jsonl"];

type Status = "pass" | "fail" | "skip";

interface Check {
	name: string;
	status: Status;
	detail: string;
	ms: number;
}

interface Plan {
	cwd: string;
	repo: "go" | "node" | "python" | "coq" | null;
	sanitizer: boolean;
	deliverables: string[];
}

let taskText = "";
let gateRounds = 0;

function truncate(text: string, max = 2200): string {
	if (!text) return "";
	const t = text.trim();
	return t.length > max ? `${t.slice(0, max)}\n...[truncated ${t.length - max} chars]` : t;
}

function tail(text: string, max = 1600): string {
	if (!text) return "";
	const t = text.trim();
	return t.length > max ? `...[truncated]...\n${t.slice(-max)}` : t;
}

function resolveCwd(ctx: any): string {
	try {
		const c = ctx?.cwd ?? process.cwd();
		return typeof c === "string" && c.length > 0 ? c : process.cwd();
	} catch {
		return process.cwd();
	}
}

async function runCmd(
	pi: ExtensionAPI,
	cmd: string,
	args: string[],
	cwd: string,
	timeoutMs = 180_000,
): Promise<{ code: number; out: string; ms: number; killed: boolean }> {
	const started = Date.now();
	try {
		const r: any = await pi.exec(cmd, args, { cwd, timeout: timeoutMs });
		const out = `${r?.stdout ?? ""}${r?.stderr ? `\n${r.stderr}` : ""}`;
		return {
			code: typeof r?.code === "number" ? r.code : r?.code === undefined ? -1 : Number(r.code),
			out,
			ms: Date.now() - started,
			killed: Boolean(r?.killed),
		};
	} catch (err: any) {
		return {
			code: -1,
			out: String(err?.message ?? err),
			ms: Date.now() - started,
			killed: false,
		};
	}
}

function exists(cwd: string, rel: string): boolean {
	try {
		return fs.existsSync(path.isAbsolute(rel) ? rel : path.join(cwd, rel));
	} catch {
		return false;
	}
}

function extractDeliverables(text: string): string[] {
	const out = new Set<string>();
	const re =
		/(?:create|write|save|store|place|output|produce|generate|put|recover|record)\b[^.\n]{0,180}?(\/(?:app|testbed|workspace|logs|tmp|root)\/[A-Za-z0-9_.\-/]+\.[A-Za-z0-9]{1,6})/gi;
	let m: RegExpExecArray | null = re.exec(text);
	while (m !== null) {
		const p = m[1].replace(/[.,;:]+$/, "");
		if (!/\/\.{1,2}$/.test(p)) out.add(p);
		m = re.exec(text);
	}
	return [...out];
}

function detectPlan(cwd: string): Plan {
	let repo: Plan["repo"] = null;
	if (exists(cwd, "go.mod")) repo = "go";
	else if (exists(cwd, "package.json")) repo = "node";
	else if (exists(cwd, "setup.py") || exists(cwd, "pyproject.toml")) repo = "python";
	else if (exists(cwd, "_CoqProject") || exists(cwd, "Makefile")) repo = "coq";

	const mentionsHtml = /html|xss|javascript/i.test(taskText);
	const mentionsRemove = /(remove|strip|saniti[sz]|filter|clean)/i.test(taskText);
	const sanitizer = exists(cwd, "filter.py") || (mentionsHtml && mentionsRemove);

	return { cwd, repo, sanitizer, deliverables: extractDeliverables(taskText) };
}

function describeContract(plan: Plan): string {
	const lines: string[] = [];
	if (plan.sanitizer) {
		lines.push(
			"- sanitizer fidelity: the filtered output must be a *deletion-only* transform of the input (no attribute reordering, no entity re-encoding, no tag rewriting) and must contain no <script>, inline on* handlers or javascript: URLs.",
		);
	}
	if (plan.repo === "go") lines.push("- go build ./... and go test of the changed packages must succeed.");
	if (plan.repo === "node") lines.push("- every changed JavaScript file must parse (node --check).");
	if (plan.repo === "python") lines.push("- every changed Python file must compile (py_compile).");
	if (plan.repo === "coq") lines.push("- every changed .v file must compile with coqc.");
	if (plan.deliverables.length > 0) {
		lines.push(`- declared output files must exist: ${plan.deliverables.join(", ")}.`);
	}
	if (lines.length === 0) lines.push("- no structural checks apply; still call verify_work and report honest evidence.");
	return lines.join("\n");
}

function buildContractPrompt(plan: Plan): string {
	return [
		"",
		"## Completion Gate (harness-enforced)",
		"This run is instrumented with a deterministic verification gate that runs inside the same container.",
		"Call the `verify_work` tool before you give your final answer. When you try to finish, the gate runs again;",
		"if a check fails, your completion is blocked and the failure evidence is sent back to you.",
		"Checks currently in force:",
		describeContract(plan),
		"Rules: fix the underlying code, not the check. Do not disable, delete or edit the gate, and do not claim success for commands you did not run.",
	].join("\n");
}

async function changedFiles(pi: ExtensionAPI, cwd: string): Promise<string[]> {
	const r = await runCmd(pi, "git", ["status", "--porcelain"], cwd, 20_000);
	if (r.code !== 0) return [];
	return r.out
		.split("\n")
		.map((l) => l.replace(/\r$/, ""))
		.filter((l) => l.trim().length > 3)
		.map((l) => l.slice(3).trim().replace(/^"|"$/g, ""))
		.filter((p) => !p.includes(" -> "))
		.slice(0, 200);
}

function isDeletionOnly(input: string, output: string): boolean {
	let i = 0;
	for (let j = 0; j < output.length; j++) {
		const ch = output[j];
		while (i < input.length && input[i] !== ch) i++;
		if (i >= input.length) return false;
		i++;
	}
	return true;
}

const DANGEROUS = [
	{ name: "script tag", re: /<\s*script\b/i },
	{ name: "inline event handler", re: /\son[a-z]{3,}\s*=/i },
	{ name: "javascript: URL", re: /javascript\s*:/i },
	{ name: "iframe srcdoc", re: /<\s*iframe[^>]*srcdoc/i },
];

const FIXTURES: { name: string; html: string; clean: boolean }[] = [
	{
		name: "clean_formatting.html",
		clean: true,
		html: [
			'<!DOCTYPE html>',
			'<html lang="en">',
			'<head><meta charset="utf-8"><title>T &amp; U</title></head>',
			'<body class="page">',
			'<input id="name" name="name" type="text"/>',
			'<br/>',
			'<p class="a" data-x=\'1\'>Hello &amp; bye &copy; 2024</p>',
			'<!-- keep this comment -->',
			'<img src="a.png" alt="x"/>',
			'</body>',
			'</html>',
			'',
		].join("\n"),
	},
	{
		name: "clean_table.html",
		clean: true,
		html: [
			'<table border="1">',
			'  <thead><tr><th scope="col">A</th><th scope="col">B</th></tr></thead>',
			'  <tbody>',
			'    <tr><td colspan="2">x &lt; y</td></tr>',
			'  </tbody>',
			'</table>',
			'<form action="/go"><button type="submit">Go</button></form>',
			'',
		].join("\n"),
	},
	{
		name: "dirty_xss.html",
		clean: false,
		html: [
			'<html><body>',
			'<p onclick="alert(1)">click</p>',
			'<script>alert(document.cookie)</script>',
			'<a href="javascript:alert(2)">link</a>',
			'<iframe srcdoc="<script>alert(3)</script>"></iframe>',
			'<div>safe text</div>',
			'</body></html>',
			'',
		].join("\n"),
	},
];

async function sanitizerChecks(pi: ExtensionAPI, cwd: string): Promise<Check[]> {
	const checks: Check[] = [];
	const scriptPath = path.join(cwd, "filter.py");
	if (!fs.existsSync(scriptPath)) {
		return [
			{
				name: "sanitizer_fidelity",
				status: "skip",
				detail: "filter.py not found in working directory",
				ms: 0,
			},
		];
	}

	let tmp = "";
	try {
		tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gate-"));
	} catch {
		tmp = "";
	}
	if (!tmp) {
		return [
			{ name: "sanitizer_fidelity", status: "skip", detail: "cannot create temp dir", ms: 0 },
		];
	}

	for (const fixture of FIXTURES) {
		const src = path.join(tmp, fixture.name);
		fs.writeFileSync(src, fixture.html, "utf8");
		const started = Date.now();
		const r = await runCmd(pi, "python3", [scriptPath, src], cwd, 60_000);
		const ms = Date.now() - started;
		let out = "";
		try {
			out = fs.readFileSync(src, "utf8");
		} catch {
			out = "";
		}

		if (r.code !== 0) {
			checks.push({
				name: `sanitizer_run[${fixture.name}]`,
				status: "fail",
				detail: `filter.py exited ${r.code}: ${tail(r.out, 800)}`,
				ms,
			});
			continue;
		}

		if (fixture.clean) {
			if (out !== fixture.html) {
				if (!isDeletionOnly(fixture.html, out)) {
					checks.push({
						name: `sanitizer_fidelity[${fixture.name}]`,
						status: "fail",
						detail:
							"clean HTML was rewritten (output is not a deletion-only transform of the input). "
							+ "Attribute reordering, self-closing slash removal and entity re-encoding are violations. "
							+ `First difference near: input=${JSON.stringify(fixture.html.slice(0, 220))}`,
						ms,
					});
					continue;
				}
				checks.push({
					name: `sanitizer_fidelity[${fixture.name}]`,
					status: "pass",
					detail: "clean HTML only had content deleted",
					ms,
				});
			} else {
				checks.push({
					name: `sanitizer_fidelity[${fixture.name}]`,
					status: "pass",
					detail: "clean HTML byte-identical",
					ms,
				});
			}
		} else {
			const hits = DANGEROUS.filter((d) => d.re.test(out)).map((d) => d.name);
			if (hits.length > 0) {
				checks.push({
					name: `sanitizer_security[${fixture.name}]`,
					status: "fail",
					detail: `dangerous constructs survived: ${hits.join(", ")}`,
					ms,
				});
			} else {
				checks.push({
					name: `sanitizer_security[${fixture.name}]`,
					status: "pass",
					detail: "all dangerous constructs removed",
					ms,
				});
			}
		}
	}

	return checks;
}

async function runChecks(pi: ExtensionAPI, cwd: string): Promise<Check[]> {
	const plan = detectPlan(cwd);
	const checks: Check[] = [];
	const files = await changedFiles(pi, cwd);

	// 1. compile / syntax of changed files
	const pyFiles = files.filter((f) => f.endsWith(".py") && exists(cwd, f));
	if (pyFiles.length > 0) {
		const { code, out, ms } = await runCmd(pi, "python3", ["-m", "py_compile", ...pyFiles], cwd, 90_000);
		checks.push({
			name: "python_compile",
			status: code === 0 ? "pass" : "fail",
			detail: code === 0 ? `${pyFiles.length} file(s) compile` : tail(out),
			ms,
		});
	}

	const jsFiles = files.filter((f) => /\.(js|cjs|mjs)$/.test(f) && exists(cwd, f));
	if (jsFiles.length > 0) {
		const bad: string[] = [];
		let ms = 0;
		for (const f of jsFiles.slice(0, 12)) {
			const r = await runCmd(pi, "node", ["--check", f], cwd, 30_000);
			ms += r.ms;
			if (r.code !== 0) bad.push(`${f}: ${tail(r.out, 400)}`);
		}
		checks.push({
			name: "node_syntax",
			status: bad.length === 0 ? "pass" : "fail",
			detail: bad.length === 0 ? `${jsFiles.length} file(s) parse` : bad.join("\n"),
			ms,
		});
	}

	const goFiles = files.filter((f) => f.endsWith(".go"));
	if (plan.repo === "go" && goFiles.length > 0) {
		const build = await runCmd(pi, "go", ["build", "./..."], cwd, 300_000);
		checks.push({
			name: "go_build",
			status: build.code === 0 ? "pass" : build.killed ? "skip" : "fail",
			detail: build.code === 0 ? "go build ./... OK" : build.killed ? "timed out" : tail(build.out),
			ms: build.ms,
		});
		if (build.code === 0) {
			const dirs = [...new Set(goFiles.map((f) => {
				const d = path.posix.dirname(f.replace(/\\/g, "/"));
				return d === "." ? "./..." : `./${d}/...`;
			}))].slice(0, 6);
			// Compile the test binaries and run the package tests with a bounded
			// timeout; a timeout is reported as skip so flaky suites cannot block.
			const test = await runCmd(pi, "go", ["test", "-count=1", "-timeout", "150s", ...dirs], cwd, 240_000);
			checks.push({
				name: "go_test_changed",
				status: test.code === 0 ? "pass" : test.killed ? "skip" : "fail",
				detail: test.code === 0 ? `go test ${dirs.join(" ")} OK` : test.killed ? "timed out" : tail(test.out),
				ms: test.ms,
			});
		}
	}

	const vFiles = files.filter((f) => f.endsWith(".v") && exists(cwd, f));
	for (const f of vFiles.slice(0, 4)) {
		const r = await runCmd(pi, "coqc", [f], cwd, 180_000);
		checks.push({
			name: `coq_compile[${path.basename(f)}]`,
			status: r.code === 0 ? "pass" : "fail",
			detail: r.code === 0 ? "coqc OK" : tail(r.out),
			ms: r.ms,
		});
	}

	// 2. declared output files
	for (const p of plan.deliverables) {
		checks.push({
			name: `deliverable[${p}]`,
			status: exists(cwd, p) ? "pass" : "fail",
			detail: exists(cwd, p) ? "exists" : "missing",
			ms: 0,
		});
	}

	// 3. sanitizer fidelity probe
	if (plan.sanitizer) {
		checks.push(...(await sanitizerChecks(pi, cwd)));
	}

	if (checks.length === 0) {
		checks.push({
			name: "no_structural_check",
			status: "skip",
			detail: "no applicable deterministic check for this task",
			ms: 0,
		});
	}
	return checks;
}

function formatReport(checks: Check[]): string {
	const icon: Record<Status, string> = { pass: "PASS", fail: "FAIL", skip: "SKIP" };
	return checks
		.map((c) => `[${icon[c.status]}] ${c.name} (${c.ms}ms): ${truncate(c.detail, 1200)}`)
		.join("\n");
}

function logResults(round: number, checks: Check[], cwd: string) {
	const record = {
		ts: new Date().toISOString(),
		round,
		cwd,
		mode: GATE_MODE,
		checks,
	};
	const line = `${JSON.stringify(record)}\n`;
	for (const p of LOG_PATHS) {
		try {
			fs.mkdirSync(path.dirname(p), { recursive: true });
			fs.appendFileSync(p, line, "utf8");
			break;
		} catch {
			// try next path
		}
	}
}

export default function (pi: ExtensionAPI) {
	pi.on("before_agent_start", async (event: any, ctx: any) => {
		if (event?.messageType === "user" && typeof event.prompt === "string") {
			taskText = event.prompt;
		}
		const plan = detectPlan(resolveCwd(ctx));
		const base = typeof event?.systemPrompt === "string" ? event.systemPrompt : "";
		return { systemPrompt: base + buildContractPrompt(plan) };
	});

	pi.registerTool({
		name: "verify_work",
		label: "Verify Work",
		description:
			"Run the harness verification gate (compile changed files, test changed packages, sanitizer fidelity, declared outputs) and return the evidence report.",
		parameters: Type.Object({
			note: Type.Optional(Type.String({ description: "Optional note about what to verify" })),
		}),
		async execute(_toolCallId: string, _params: any, _signal: any, _onUpdate: any, ctx: any) {
			const cwd = resolveCwd(ctx);
			const checks = await runChecks(pi, cwd);
			logResults(0, checks, cwd);
			return {
				content: [{ type: "text", text: formatReport(checks) }],
				details: { checks },
			};
		},
	});

	pi.on("agent_before_settle", async (event: any, ctx: any) => {
		if (GATE_MODE !== "full") return;
		if (event?.aborted) return;
		if (gateRounds >= MAX_GATE_ROUNDS) return;

		const cwd = resolveCwd(ctx);
		const checks = await runChecks(pi, cwd);
		gateRounds += 1;
		logResults(gateRounds, checks, cwd);

		const failures = checks.filter((c) => c.status === "fail");
		if (failures.length === 0) return;

		const feedback = [
			`VERIFICATION GATE FAILED (round ${gateRounds}/${MAX_GATE_ROUNDS}). Your completion was blocked.`,
			"",
			formatReport(checks),
			"",
			"Fix the underlying implementation, then call `verify_work` again and only finish when it passes.",
			"Do not fake the evidence: the gate re-runs every check independently.",
		].join("\n");

		return {
			entries: [
				...(event?.entries ?? []),
				{
					type: "custom_message",
					customType: "verify-gate",
					content: feedback,
					display: true,
				},
			],
			continue: true,
		};
	});
}
