/**
 * Browser-half regression tests.
 *
 * `lib/client.js` is a self-registering ModuleLoader entry, so this suite loads
 * it the way the shell does — a `window` carrying `__ModuleLoader__` — and then
 * drives the one seam a run row needs: the injected `openSession`.
 *
 * That seam must reopen a finished run whose plain Session dropped out of the
 * client list when the host disposed the run's Agent (lib/agent-task.js keeps
 * the run Session plain so the harness serves it on the ordinary address), and
 * it must still answer false — the row then falls back to the run-detail page —
 * when the id stays unknown.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/** Module scope only ever calls `react.createElement`. */
const reactStub = { createElement: (type, props, ...children) => ({ type, props, children }) };
const reactDomStub = { createPortal: (node) => node };
/** Primitives members are referenced while rendering, never while loading. */
const primitivesStub = new Proxy({}, { get: () => () => null });

/** Load `lib/client.js` through its ModuleLoader entry and return its exports. */
function loadClientModule(primitives = primitivesStub) {
	const source = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
	let entry;
	const windowStub = {
		__ModuleLoader__: {
			load(value) {
				entry = value;
			},
		},
		addEventListener() {},
		removeEventListener() {},
		dispatchEvent() {},
	};
	const requireStub = (id) => {
		if (id === "react") return reactStub;
		if (id === "react-dom") return reactDomStub;
		if (id === "@deepseek-ai/dsh-client-ui-primitives") return primitives;
		throw new Error(`unexpected module request: ${id}`);
	};
	new Function("window", source)(windowStub);
	assert.notEqual(entry, undefined, "the bundle must register itself on window.__ModuleLoader__");
	return entry.factory(requireStub);
}

/** Apply the plugin to a context stub and return the sidebar injection's openSession. */
function injectedOpenSession(sessions) {
	const registered = [];
	const ctx = {
		effect(fn) {
			fn();
		},
		locale: { register() {} },
		slots: {
			inject(_name, factory) {
				factory();
			},
			register(registration) {
				registered.push(registration);
			},
		},
		workspaces: {},
		sessions,
	};
	loadClientModule().apply(ctx);
	const main = registered.find((registration) => registration.name === "main" && registration.key === "dsh-cron");
	assert.notEqual(main, undefined, "the panel must register on main as dsh-cron");
	return main.inject().openSession;
}

test("cron client: the global panel calls every hook before its early returns", () => {
	const source = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
	const panel = source.slice(source.indexOf("function CronPanel("));
	const firstReturn = panel.indexOf('if (snapshot?.error !== undefined)');
	assert.notEqual(firstReturn, -1, "the token snapshot must short-circuit the panel");
	const lateHooks = [...panel.matchAll(/react\.use[A-Z]\w*\(/g)]
		.map((match) => match.index)
		.filter((index) => index > firstReturn);
	assert.deepEqual(lateHooks, [], "hooks after the early return make React drop the slot entry on a token/network snapshot");
});

test("cron client: an open the client already lists never refreshes the host list", async () => {
	const calls = [];
	const openSession = injectedOpenSession({
		open(id) {
			calls.push(`open:${id}`);
		},
		async refresh() {
			calls.push("refresh");
		},
	});
	assert.equal(await openSession("cron-opc-intel-daily-1"), true);
	assert.deepEqual(calls, ["open:cron-opc-intel-daily-1"]);
});

test("cron client: a settled run reopens after exactly one list refresh", async () => {
	const calls = [];
	let attempts = 0;
	const openSession = injectedOpenSession({
		open(id) {
			attempts += 1;
			calls.push(`open:${id}`);
			if (attempts === 1) throw new Error(`sessions.select: unknown session ${id}`);
		},
		async refresh() {
			calls.push("refresh");
		},
	});
	assert.equal(await openSession("cron-opc-intel-daily-1"), true);
	assert.deepEqual(calls, ["open:cron-opc-intel-daily-1", "refresh", "open:cron-opc-intel-daily-1"]);
});

test("cron client: an id that stays unknown reports false for the detail-page fallback", async () => {
	const calls = [];
	const warnings = [];
	const openSession = injectedOpenSession({
		open(id) {
			calls.push(`open:${id}`);
			throw new Error(`sessions.select: unknown session ${id}`);
		},
		async refresh() {
			calls.push("refresh");
		},
	});
	const originalWarn = console.warn;
	console.warn = (...args) => {
		warnings.push(args);
	};
	try {
		assert.equal(await openSession("cron-pruned-run-9"), false);
	} finally {
		console.warn = originalWarn;
	}
	assert.deepEqual(calls, ["open:cron-pruned-run-9", "refresh", "open:cron-pruned-run-9"]);
	assert.equal(warnings.length, 1, "one warning per failed open");
});

test("cron client: an unreachable host list still reports false", async () => {
	const openSession = injectedOpenSession({
		open(id) {
			throw new Error(`sessions.select: unknown session ${id}`);
		},
		async refresh() {
			throw new Error("gateway/unavailable");
		},
	});
	const originalWarn = console.warn;
	console.warn = () => {};
	try {
		assert.equal(await openSession("cron-x"), false);
	} finally {
		console.warn = originalWarn;
	}
});

/** The icons the section renders, with the size suffix dsh <= 0.1.5 exported them under. */
const ICONS = {
	PlusOutline: "16",
	TrashOutline: "16",
	EllipsisOutline: "16",
	EditOutline: "16",
	PauseOutline: "16",
	PlayOutline: "16",
	SearchOutline: "16",
	CloseOutline: "16",
	PersonalizationOutline: "16",
	StopFill: "16",
	TriangleRightFill: "14",
};

/** A primitives stub exporting only `exported` icon names; records every Icon* lookup. */
function iconPrimitives(exported) {
	const lookups = [];
	const target = {};
	for (const name of exported) target[name] = () => null;
	const primitives = new Proxy(target, {
		get(object, key) {
			if (typeof key === "string" && key.startsWith("Icon")) {
				lookups.push(key);
				return object[key];
			}
			return () => null;
		},
	});
	return { primitives, lookups };
}

test("cron client: icons render through the resolver, never a bare primitives member (#5)", () => {
	const source = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
	assert.doesNotMatch(source, /primitives\.Icon/);
});

test("cron client: dsh 0.1.7 Regular icon names are preferred and legacy names never consulted (#5)", () => {
	const { primitives, lookups } = iconPrimitives(Object.keys(ICONS).map((stem) => `Icon${stem}Regular`));
	loadClientModule(primitives);
	for (const stem of Object.keys(ICONS)) {
		assert.ok(lookups.includes(`Icon${stem}Regular`), stem);
		assert.ok(!lookups.includes(`Icon${stem}${ICONS[stem]}`), stem);
	}
});

test("cron client: dsh 0.1.5 legacy icon names are the fallback, and loading survives neither (#5)", () => {
	const legacy = iconPrimitives(Object.entries(ICONS).map(([stem, size]) => `Icon${stem}${size}`));
	loadClientModule(legacy.primitives);
	for (const [stem, size] of Object.entries(ICONS)) assert.ok(legacy.lookups.includes(`Icon${stem}${size}`), stem);
	assert.doesNotThrow(() => loadClientModule(iconPrimitives([]).primitives));
});

test("cron client: the main-panel run button is a visible row action, not a menu item", () => {
	const source = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
	// The panel row renders a run button directly in its action cell.
	assert.match(source, /className: [^,\n]*"dshCron_runBtn"/, "the row must carry its own run button");
	assert.match(source, /"\.dshCron_runBtn\{[^}]*min-width:88px/, "the run button must be a real target size, not an icon");
	// Its click must not also toggle the row: the row is now a click-to-expand
	// surface, so a propagating click would expand and fire at once.
	assert.match(source, /e\.stopPropagation\(\); if \(canRun\) act\(RUN_NOW_PATH/, "the run button must stop the row's expand click");
});

test("cron client: a job row is a click-to-expand surface with its config detail", () => {
	const source = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
	assert.match(source, /className: "dshCron_jobMain", role: "button"/, "the row body must be the click target");
	assert.match(source, /onClick: \(\) => onToggle\(job\.name\)/, "clicking the row expands it");
	assert.match(source, /h\(JobDetail, \{ job, t \}\)/, "the expanded block must render the job config");
	// The detail reads the task off the view, so it works for config and plugin
	// jobs too — not just manual ones with a spec row.
	assert.match(source, /const task = job\.task \?\? \{\};/, "JobDetail must read task from the job view");
	assert.ok(!/JobDetail[^;]*specs\(/.test(source), "JobDetail must not depend on the manual-spec map");
});

test("web overlay trusts dsh's own login: no password dialog, no Bearer header", () => {
	const source = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
	assert.doesNotMatch(source, /type: "password"/, "the panel must not prompt for a second credential");
	assert.doesNotMatch(source, /authorization:\s*`/i, "cron requests must not carry a plugin-owned token");
	assert.doesNotMatch(source, /panel\.token\./, "the token-required card is gone");
});
