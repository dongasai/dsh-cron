import assert from "node:assert/strict";
import { test } from "node:test";
import { apply, inject, name, provide } from "../lib/index.js";

/** apply() consumes a plain config object; normalization happens inside. */
const EMPTY_CONFIG = { jobs: [] };

/**
 * Regression probe for the dsh 0.2.x `agents` service compatibility break.
 *
 * dsh 0.2.2 removed `ctx.agents.roots()`; only `list()` remains. The old
 * cron tools-lifecycle hook called `roots()` on every `agent/created` and
 * threw `TypeError: ctx.agents.roots is not a function`, which aborted session
 * creation at the gateway. The fix must:
 *   1. never call `roots()` when it is absent,
 *   2. still register cron_* tools on a root agent,
 *   3. skip delegated (subagent) sessions.
 *
 * Against the pre-fix source this probe fails at step 1 with the exact
 * TypeError the gateway reported; against the fixed source it passes.
 */

/** Minimal ctx that behaves like dsh 0.2.x: agents has list(), no roots(). */
function fakeHostCtx({ agents = { list: () => [] } } = {}) {
	const listeners = new Map();
	const effects = [];
	const ctx = {
		logger: { info() {}, warn() {}, error() {} },
		agents,
		provide() {},
		get() { return undefined; },
		// inject callbacks are intentionally not invoked: web/skill registries
		// are out of scope for this probe; only the agent/created hook matters.
		inject() {},
		on(event, handler) {
			listeners.set(event, handler);
			return () => listeners.delete(event);
		},
		effect(fn) {
			effects.push(fn);
			return fn();
		},
	};
	return { ctx, listeners, effects };
}

/** A fake agent whose ctx.effect runs eagerly and records tool registrations. */
function fakeAgent({ origin = "user" } = {}) {
	const registered = [];
	return {
		registered,
		session: { header: { origin } },
		ctx: {
			effect(fn) { return fn(); },
			tools: {
				register(tool) {
					registered.push(tool?.name ?? tool);
					return () => {};
				},
			},
		},
	};
}

test("apply(): agents with only list() (no roots) does not throw on agent/created", () => {
	const { ctx, listeners, effects } = fakeHostCtx();
	// Mount the plugin; effect() runs the body that subscribes to agent/created.
	assert.doesNotThrow(() => apply(ctx, EMPTY_CONFIG));
	assert.equal(effects.length > 0, true);
	assert.equal(typeof listeners.get("agent/created"), "function");

	const root = fakeAgent({ origin: "user" });
	assert.doesNotThrow(() => listeners.get("agent/created")({ agent: root }));
	// Root agent gets the cron_* tool set.
	assert.ok(root.registered.includes("cron_list"));
	assert.ok(root.registered.includes("cron_create"));
});

test("apply(): subagent sessions are skipped even without roots()", () => {
	const { ctx, listeners } = fakeHostCtx();
	apply(ctx, EMPTY_CONFIG);

	const sub = fakeAgent({ origin: "subagent" });
	listeners.get("agent/created")({ agent: sub });
	assert.equal(sub.registered.length, 0, "subagent must not receive cron_* tools");
});

test("apply(): legacy agents.roots() is still honored when present", () => {
	const root = fakeAgent({ origin: "subagent" }); // origin would be skipped
	const { ctx, listeners } = fakeHostCtx({
		agents: { roots: () => [root], list: () => [root] },
	});
	apply(ctx, EMPTY_CONFIG);
	listeners.get("agent/created")({ agent: root });
	// The legacy roots() oracle wins: an agent in roots() is a root even if its
	// session origin looks like a subagent.
	assert.ok(root.registered.includes("cron_list"));
});

test("module contract stays intact", () => {
	assert.equal(name, "cron");
	assert.equal(provide, "cron");
	assert.deepEqual(inject, ["storage", "storageDomain", "agents", "agentDefaultModel", "sessions", "tools"]);
});
