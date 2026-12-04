import assert from "node:assert/strict";
import { test } from "node:test";
import { apply, inject, name, provide } from "../lib/index.js";

/**
 * Regression probe for the "tools survive a plugin reload" contract.
 *
 * dsh-hmr replaces a linked package by disposing the old plugin fiber and
 * re-running `apply()`. Before the fix the cron_* tools were owned by the
 * *agent* fiber only, and their `getService` closure captured the previous
 * plugin generation's `live` pointer. Disposing that generation set
 * `live = null` from the old closure and nothing ever wrote it back, so every
 * tool kept answering `scheduler_unavailable` for the rest of the session
 * even though the scheduler was running.
 *
 * The fix nests the tool lifetime on the plugin fiber and adopts the agents
 * that already exist, so a reload swaps the tools instead of orphaning them.
 */

const EMPTY_CONFIG = { jobs: [], sessionGc: { enabled: false } };

/**
 * A host ctx with real effect/dispose semantics: nested effects are disposed
 * outermost-first, which is the order a plugin fiber unwind uses.
 */
function fakeHostCtx() {
	const listeners = new Map();
	const liveAgents = [];
	const disposers = [];
	let disposed = false;
	const ctx = {
		logger: { info() {}, warn() {}, error() {} },
		agents: { list: () => liveAgents },
		provide() {},
		get() { return undefined; },
		inject() {},
		on(event, handler) {
			listeners.set(event, handler);
			return () => listeners.delete(event);
		},
		effect(fn) {
			const undo = fn();
			const record = () => {
				if (typeof undo === "function") undo();
			};
			disposers.push(record);
			return record;
		},
	};
	return {
		ctx,
		listeners,
		liveAgents,
		/** Unwind this plugin generation the way cordis disposes a fiber. */
		dispose() {
			assert.equal(disposed, false, "a plugin generation is disposed once");
			disposed = true;
			for (const undo of disposers.reverse()) undo();
		},
	};
}
/**
 * A fake agent with a real scoped effect layer: tools registered here stay
 * until the *agent* scope closes, not until the registering plugin unloads.
 */
function fakeAgent() {
	const registered = new Map();
	const disposers = [];
	const toolCtx = {
		effect(fn) {
			const undo = fn();
			const record = () => {
				if (typeof undo === "function") undo();
			};
			disposers.push(record);
			return record;
		},
		tools: {
			register(tool) {
				// dsh refuses a duplicate name inside one tool scope; mirror that so
				// a reload which fails to retract its old tools is caught here.
				assert.equal(registered.has(tool.name), false, `tool "${tool.name}" is already registered in this scope`);
				registered.set(tool.name, tool);
				return () => {
					registered.delete(tool.name);
				};
			},
		},
	};
	return {
		registered,
		session: { header: { origin: "user" } },
		ctx: toolCtx,
		dispose() {
			for (const undo of disposers.reverse()) undo();
		},
	};
}

test("a reload retracts the old tools and rebinds them to the new service", () => {
	const hostA = fakeHostCtx();
	const agent = fakeAgent();
	hostA.liveAgents.push(agent);
	apply(hostA.ctx, EMPTY_CONFIG);

	// First generation mounts and serves the already-existing session.
	const toolA = agent.registered.get("cron_list");
	assert.equal(typeof toolA, "object", "the first plugin generation installs cron_list");

	// dsh-hmr swaps the linked package: the old fiber unwinds, a new one mounts
	// over the same live agent without any agent/created event.
	hostA.dispose();
	const hostB = fakeHostCtx();
	hostB.liveAgents.push(agent);
	assert.doesNotThrow(
		() => apply(hostB.ctx, EMPTY_CONFIG),
		"the reloaded generation must be able to register its tools",
	);

	// The stale definition is gone and the live one belongs to generation B.
	const toolB = agent.registered.get("cron_list");
	assert.equal(typeof toolB, "object", "the reloaded generation installs cron_list");
	assert.notEqual(toolB, toolA, "cron_list must be re-registered, not left orphaned");
	assert.equal(hostB.listeners.get("agent/created") instanceof Function, true, "the new generation still watches for new agents");
});

test("a reloaded generation does not double-serve an agent it already adopted", () => {
	const host = fakeHostCtx();
	const agent = fakeAgent();
	host.liveAgents.push(agent);
	apply(host.ctx, EMPTY_CONFIG);

	// An agent/created event for an adopted session must not stack a second
	// registration set on it: the scope rejects duplicates, so this throws
	// loudly instead of leaking two closures over different services.
	assert.doesNotThrow(() => host.listeners.get("agent/created")({ agent }));
	assert.deepEqual([...agent.registered.keys()].sort(), ["cron_create", "cron_delete", "cron_disable", "cron_enable", "cron_list", "cron_run_now", "cron_runs"]);
});

test("tools are registered exactly once for a session created after mount", () => {
	const host = fakeHostCtx();
	apply(host.ctx, EMPTY_CONFIG);
	const agent = fakeAgent();
	assert.doesNotThrow(() => host.listeners.get("agent/created")({ agent }));
	assert.ok(agent.registered.has("cron_list"));
	assert.ok(agent.registered.has("cron_create"));
});

test("subagent sessions still never receive cron tools", () => {
	const host = fakeHostCtx();
	const sub = fakeAgent();
	sub.session.header.origin = "subagent";
	host.liveAgents.push(sub);
	apply(host.ctx, EMPTY_CONFIG);
	assert.equal(sub.registered.size, 0, "a delegated session must not be served");
});

test("module contract stays intact", () => {
	assert.equal(name, "cron");
	assert.equal(provide, "cron");
	assert.deepEqual(inject, ["storage", "storageDomain", "agents", "agentDefaultModel", "sessions", "tools"]);
});
