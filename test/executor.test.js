import assert from "node:assert/strict";
import { test } from "node:test";
import { joinRunWorkspace, renderCronFraming, renderCronPrompt, runSessionCwd, runSessionMeta, summarize } from "../lib/executor.js";

const job = (name, prompt = "do the thing") => ({ name, task: { prompt } });
const ISO = "2026-08-26T12:07:19.272Z";

test("renderCronFraming: framing only, no job prompt", () => {
	const text = renderCronFraming(job("t1"), ISO);
	assert.match(text, /^\[CRON RUN\]\n/);
	assert.match(text, /job: "t1"\n/);
	assert.match(text, new RegExp(`scheduled_for: ${ISO}`));
	assert.match(text, /unattended scheduled run/);
	assert.doesNotMatch(text, /do the thing/);
});

test("renderCronFraming: breaks {{ pairs in user-input job names", () => {
	const text = renderCronFraming(job("a{{evil}}b"), ISO);
	assert.doesNotMatch(text, /\{\{/);
	assert.match(text, /a\{ \{evil\}\}b/);
});

test("renderCronPrompt: fallback appends the job prompt after a blank line", () => {
	const text = renderCronPrompt(job("t1"), ISO);
	assert.equal(text, `${renderCronFraming(job("t1"), ISO)}\n\ndo the thing`);
});

test("runSessionMeta: the run Session stays plain, so the harness keeps it addressable", () => {
	const meta = runSessionMeta("C:\\jobs\\daily");
	assert.deepEqual(meta, { cwd: "C:\\jobs\\daily" });
	assert.equal(Object.hasOwn(meta, "origin"), false, "an origin tag would make the run unopenable");
	assert.equal(runSessionMeta("").cwd, process.cwd());
});

test("runSessionCwd: resolves exactly the directory runSessionMeta persists", () => {
	assert.equal(runSessionCwd("/data/qbit"), "/data/qbit");
	assert.equal(runSessionMeta("/data/qbit").cwd, runSessionCwd("/data/qbit"));
	assert.equal(runSessionCwd(""), process.cwd());
});

/**
 * The run Session never reached a Workspace: `agents.create` writes the header
 * only, so nothing told the registry about the session and the sidebar listed
 * it under "Ungrouped" while all slack. `joinRunWorkspace` is that missing
 * step — it must resolve the workspace at the run's own cwd and attach.
 */
function fakeHost({ workspaces = [], logger } = {}) {
	const services = { workspaceRegistry: { resolveByPath: async (path) => workspaces.find((w) => w.path === path) } };
	const warnings = [];
	return {
		warnings,
		ctx: {
			logger: logger ?? {
				warn: (line) => {
					warnings.push(line);
				},
			},
			get: (name) => services[name],
		},
	};
}

function fakeWorkspace(path) {
	const attached = [];
	return { path, attached, attachSession: async (id) => void attached.push(id) };
}

test("joinRunWorkspace: attaches the run Session to the Workspace registered at its cwd", async () => {
	const workspace = fakeWorkspace("/data/qbit");
	const { ctx } = fakeHost({ workspaces: [workspace] });
	await joinRunWorkspace(ctx, "/data/qbit", "cron-job-abc");
	assert.deepEqual(workspace.attached, ["cron-job-abc"]);
});

test("joinRunWorkspace: an unregistered directory is not an error", async () => {
	const { ctx, warnings } = fakeHost({ workspaces: [] });
	await joinRunWorkspace(ctx, "/data/unregistered", "cron-job-abc");
	assert.equal(warnings.length, 0, "no Workspace at that path is the ordinary case, not a failure");
});

test("joinRunWorkspace: refused attach is logged, never thrown at the run", async () => {
	const workspace = { path: "/data/qbit", attachSession: async () => Promise.reject(new Error("cwd differs")) };
	const { ctx, warnings } = fakeHost({ workspaces: [workspace] });
	await joinRunWorkspace(ctx, "/data/qbit", "cron-job-abc");
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /did not join the Workspace at \/data\/qbit/);
});

test("joinRunWorkspace: a host without the registry keeps the run working", async () => {
	const ctx = { logger: { warn() {} }, get: () => undefined };
	await joinRunWorkspace(ctx, "/data/qbit", "cron-job-abc");
});

const EVENTS = [
	{ seq: 0, type: "assistant/message", data: { message: { content: [{ type: "text", text: "stale" }] } } },
	{ seq: 1, type: "turn/start", data: {} },
	{ seq: 2, type: "assistant/message", data: { message: { content: [{ type: "text", text: "first" }] } } },
	{ seq: 3, type: "assistant/message", data: { message: { content: [{ type: "text", text: "final" }, { type: "tool_use" }] } } },
	{ seq: 4, type: "turn/end", data: { reason: { kind: "completed" } } },
];

test("summarize: legacy event array — only the owned interval after turn/start counts", () => {
	const out = summarize(EVENTS, 1);
	assert.equal(out.text, "final");
	assert.deepEqual(out.reason, { kind: "completed" });
	assert.equal(summarize(EVENTS, 5).text, "");
});

test("summarize: legacy session object with an events array", () => {
	assert.equal(summarize({ events: EVENTS, seq: 5 }, 1).text, "final");
});

test("summarize: V3 session exposes events via eventAt(seq) only", () => {
	const session = { seq: EVENTS.length, eventAt: (seq) => EVENTS[seq] };
	const out = summarize(session, 1);
	assert.equal(out.text, "final");
	assert.deepEqual(out.reason, { kind: "completed" });
	assert.equal(summarize(session, 4).text, "");
	assert.throws(() => summarize({ seq: 3, eventAt: () => undefined }, 1), /cannot read seq 1/);
});
