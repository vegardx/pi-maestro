// The seat's tool surface, and what a posture does to it.
//
// THERE IS NO PLAN TOOL. The document is not written by a tool call any more:
// the exit asks the model for it directly, outside the agent loop, with no
// tools offered at all. So the seat declares exactly what it holds in every
// posture, and these tests stand against the registry's own defect — a tool
// whose availability is decided in one place and remembered in another — by
// asking the SAME question through every door and demanding the same answer.

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	type SeatHost,
	seatToolBlockReason,
	startSeat,
} from "../packages/maestro/src/extension.js";
import {
	MODE_NAMES,
	type ModeName,
	modeCeiling,
} from "../packages/maestro/src/mode.js";
import type { Plan } from "../packages/maestro/src/plan.js";
import { createSeat } from "../packages/maestro/src/seat.js";
import { fakeHost } from "./fake-host.js";

const dirs: string[] = [];
afterEach(() => {
	for (const directory of dirs.splice(0))
		rmSync(directory, { recursive: true, force: true });
});

function temp(name: string): string {
	const path = mkdtempSync(join(tmpdir(), name));
	dirs.push(path);
	return path;
}

function seatOptions() {
	return {
		cwd: temp("maestro-cwd-"),
		agentDir: temp("maestro-agent-"),
		// The store records who wrote a plan and refuses to save without a
		// session to name, so a seat under test is a seat with one.
		sessionId: () => "seat-modes-session",
	};
}

/** Every tool the seat declares, in every posture. */
/** Every tool the seat declares, in declaration order. */
const SEAT_TOOLS = ["bash", "delete", "plan_ship_dialog"] as const;

/**
 * The tools a seat with nothing parked actually OFFERS.
 *
 * `plan_ship_dialog` is declared always and available only while a run of this
 * session is parked at a ship decision, which is what keeps the rule its own
 * description claims in one place instead of two. A seat built without a
 * ship-dialog port never has anything parked, so it never offers it.
 */
const OFFERED_TOOLS = ["bash", "delete"] as const;

/**
 * A host that keeps a live tool set, the way Pi does: `registerTool` has no
 * inverse, so withdrawal has to travel through `setActiveTools`. The seeded
 * names stand in for everything the seat does not own — Pi's own tools and the
 * workflow runtime's.
 */
function host(seed: readonly string[] = ["read", "workflow_run"]) {
	const registered: string[] = [];
	let active = [...seed];
	const commands = new Map<
		string,
		{ handler(args: string, ctx: unknown): Promise<void> }
	>();
	// Pi's loader stubs both action methods to throw until `Runner.bindCore()`
	// runs, after every extension has loaded. The fake keeps that rule.
	let bound = false;
	const notInitialized = () => {
		throw new Error(
			"Extension runtime not initialized. Action methods cannot be called during extension loading.",
		);
	};
	const pi: SeatHost = {
		registerTool: (tool) => registered.push((tool as { name: string }).name),
		registerCommand: (name, spec) =>
			commands.set(
				name,
				spec as { handler(args: string, ctx: unknown): Promise<void> },
			),
		getActiveTools: () => (bound ? [...active] : notInitialized()),
		setActiveTools: (names) => {
			if (!bound) notInitialized();
			active = [...names];
		},
	};
	return {
		pi,
		registered,
		bind: () => {
			bound = true;
		},
		active: () => [...active],
		mode: (args: string) => {
			const command = commands.get("mode");
			if (!command) throw new Error("no /mode registered");
			return command.handler(args, { ui: { notify() {} } });
		},
	};
}

/**
 * ONE HOST, ONE READER. The exit validates the document it obtained and the
 * store refuses to save one this session cannot honour; they are the same
 * refusal, so the seat hands the store the port the exit is also given. This
 * asserts the store's half: what the host has is stored, what it does not is
 * refused by name.
 */
describe("the host answers for the store", () => {
	const pinned = (model: string): Plan => ({
		slug: "arc",
		title: "Arc",
		repos: [{ key: "main", path: "." }],
		deliverables: [
			{
				id: "api",
				title: "The API",
				after: [],
				reads: [],
				tasks: [{ id: "build", title: "Build it" }],
				reviews: [{ lens: "c", model }],
			},
		],
	});

	it("stores what the host has and refuses what it does not", () => {
		// A real repository, because a plan's repository path is checked against
		// the world.
		const cwd = temp("maestro-seat-repo-");
		execFileSync("git", ["init", "--quiet"], { cwd, stdio: "ignore" });
		const seat = createSeat({
			cwd,
			agentDir: temp("maestro-agent-"),
			sessionId: () => "seat-modes-session",
			host: () => fakeHost({ models: ["anthropic/opus-5"] }),
		});
		const plan = {
			...pinned("anthropic/opus-5"),
			repos: [{ key: "main", path: cwd }],
		};

		seat.store.savePlan(plan);
		expect(seat.store.loadPlan("arc")?.deliverables[0]?.reviews).toEqual([
			{ lens: "c", model: "anthropic/opus-5" },
		]);

		expect(() =>
			seat.store.savePlan({
				...pinned("anthropic/opus-9"),
				repos: [{ key: "main", path: cwd }],
			}),
		).toThrowError(/is not a model this host has/);
	});

	// A seat with no host is every seat in a test and every headless check.
	// It refuses a pin rather than storing what nothing verified.
	it("refuses a pinned model when the seat was built without a host", () => {
		const cwd = temp("maestro-seat-repo-");
		execFileSync("git", ["init", "--quiet"], { cwd, stdio: "ignore" });
		const seat = createSeat({ cwd, agentDir: temp("maestro-agent-") });

		expect(() =>
			seat.store.savePlan({
				...pinned("anthropic/opus-5"),
				repos: [{ key: "main", path: cwd }],
			}),
		).toThrowError(/there is no model catalogue here to check it against/);
	});
});

describe("the seat's tools, by mode", () => {
	it("holds the same set in every posture, including ask", () => {
		const seat = createSeat(seatOptions());

		expect(seat.mode().name).toBe("plan");
		for (const name of MODE_NAMES) {
			seat.setMode(name);
			expect([name, seat.tools.grantsFor("maestro")]).toEqual([
				name,
				[...OFFERED_TOOLS],
			]);
		}
	});

	// The ship dialog is the one tool whose availability moves, and what moves it
	// is not the posture: it is whether a run of this session is parked at a ship
	// decision. So it is offered in plan mode too — a run started from ask and then
	// re-planned is still parked — and withdrawn again the moment nothing is.
	it("offers the ship dialog exactly while something is parked", () => {
		let parked = false;
		const seat = createSeat({
			...seatOptions(),
			shipDialog: {
				parked: () => parked,
				open: () => ({ slug: "arc", runId: "wfr-1" }),
			},
		});
		const offered = () =>
			seat.tools.definitionsFor("maestro").map(({ name }) => name);
		expect(offered()).toEqual([...OFFERED_TOOLS]);
		parked = true;
		expect(offered()).toEqual([...SEAT_TOOLS]);
		parked = false;
		expect(offered()).toEqual([...OFFERED_TOOLS]);
	});

	it("says the same thing through every door the registry has", () => {
		const seat = createSeat(seatOptions());
		const doors = () => ({
			grants: [...seat.tools.grantsFor("maestro")],
			declared: [...seat.tools.declaredFor("maestro")],
			definitions: seat.tools.definitionsFor("maestro").map(({ name }) => name),
			names: [...seat.tools.names()],
		});

		// `declared` and `names` are the static half — which postures may ever hold
		// which tool — and `definitions` is the moving half, read through each
		// declaration's own `available`. The ship dialog is the one place the two
		// differ, and it differs on purpose.
		const expected = {
			grants: [...OFFERED_TOOLS],
			declared: [...SEAT_TOOLS],
			definitions: [...OFFERED_TOOLS],
			names: [...SEAT_TOOLS],
		};
		expect(doors()).toEqual(expected);
		seat.setMode("auto");
		expect(doors()).toEqual(expected);
	});

	// The two names this exit removed. Nothing declares them, in any posture,
	// so nothing can hand one to a model that would then wait for it.
	it("declares neither `plan` nor `plan_intent`, in any posture", () => {
		const seat = createSeat(seatOptions());
		for (const name of ["plan", "auto", "hack"] as const) {
			seat.setMode(name);
			for (const gone of ["plan", "plan_intent"]) {
				expect([name, gone, seat.tools.has(gone)]).toEqual([name, gone, false]);
				expect([name, gone, seat.tools.names().includes(gone)]).toEqual([
					name,
					gone,
					false,
				]);
				expect([
					name,
					gone,
					seat.tools.describeFor("maestro").includes(`- ${gone} —`),
				]).toEqual([name, gone, false]);
			}
		}
	});
});

describe("Pi's live tool set", () => {
	it("registers the seat's tools once and moves none of them on /mode", async () => {
		const h = host();
		const entry = startSeat(h.pi, seatOptions());
		entry.seat();

		// Loading registers and touches nothing else: the live set is Pi's until
		// the runtime is bound, and reading it before then throws.
		expect(h.registered).toEqual([...OFFERED_TOOLS]);
		h.bind();
		expect(h.active()).toEqual(["read", "workflow_run"]);
		entry.runtimeBound();
		expect(h.active()).toEqual(["read", "workflow_run", ...OFFERED_TOOLS]);

		for (const mode of ["auto", "plan", "hack", "plan"] as const) {
			await h.mode(mode);
			expect([mode, h.registered]).toEqual([mode, [...OFFERED_TOOLS]]);
			expect([mode, h.active()]).toEqual([
				mode,
				["read", "workflow_run", ...OFFERED_TOOLS],
			]);
		}
	});

	it("never hands Pi a `plan` or `plan_intent` tool", async () => {
		const h = host();
		const entry = startSeat(h.pi, seatOptions());
		entry.seat();
		h.bind();
		entry.runtimeBound();
		for (const mode of ["auto", "plan", "hack"] as const) {
			await h.mode(mode);
			expect(h.registered).not.toContain("plan");
			expect(h.registered).not.toContain("plan_intent");
			expect(h.active()).not.toContain("plan");
			expect(h.active()).not.toContain("plan_intent");
		}
	});

	it("leaves every tool it does not declare alone, workflow tools included", async () => {
		const h = host(["read", "workflow_run", "workflow_validate", "plan_b"]);
		const entry = startSeat(h.pi, seatOptions());
		entry.seat();
		h.bind();
		entry.runtimeBound();

		const foreign = () =>
			h.active().filter((name) => !SEAT_TOOLS.includes(name as "bash"));
		for (const mode of ["auto", "plan", "hack", "plan"] as const) {
			await h.mode(mode);
			expect(foreign()).toEqual([
				"read",
				"workflow_run",
				"workflow_validate",
				"plan_b",
			]);
		}
		// The seat still declares none of them, and still moves none of them:
		// withdrawal is not how a run is refused.
		expect(entry.seat().tools.declaredFor("maestro")).not.toContain(
			"workflow_run",
		);
	});

	it("refuses no workflow tool by name, in any posture", () => {
		// THIS SEAT USED TO REFUSE `workflow_run` AND `workflow_propose` TO THE
		// MODEL IN PLAN MODE, with a fixed sentence, and the rule was right: plan
		// mode is a conversation and a run is the seat acting. The enforcement was
		// in the wrong place. A tool allowlist here had to be kept in step with
		// whatever tools the runtimes happened to register, and it said nothing
		// about the LAUNCHES those tools make — so the same reading it prevented
		// through `workflow_run` was still reachable through anything else that
		// delegates. `modeCeiling` says it once, in pi-subagent's vocabulary, and
		// travels with every delegated launch in the process.
		for (const mode of MODE_NAMES)
			for (const name of [
				"workflow_run",
				"workflow_propose",
				"workflow_list",
				"workflow_validate",
				"workflow_inspect",
				"workflow_wait",
				"workflow_logs",
				"workflow_runs",
				"workflow_status",
				"workflow_decide",
				"subagent",
			])
				expect([mode, name, seatToolBlockReason(mode, name)]).toEqual([
					mode,
					name,
					undefined,
				]);
	});

	it("bounds a delegation by the posture, in pi-subagent's vocabulary", () => {
		// The mapping, and the fact that no mode NAME appears in it: `plan`,
		// `auto` and `hack` are this repository's words about itself.
		expect(modeCeiling("plan")).toEqual({ workspaceModes: ["read-only"] });
		expect(modeCeiling("auto")).toEqual({
			workspaceModes: ["read-only", "worktree"],
		});
		// Hack is the posture whose whole meaning is that the restrictions are
		// off, so it does not keep one here either.
		expect(modeCeiling("hack")).toBeUndefined();
		for (const mode of MODE_NAMES) {
			const ceiling = modeCeiling(mode);
			expect([mode, JSON.stringify(ceiling ?? null)]).toEqual([
				mode,
				JSON.stringify(ceiling ?? null),
			]);
			for (const name of MODE_NAMES)
				expect(JSON.stringify(ceiling ?? null)).not.toContain(name);
		}
	});

	it("keeps plan mode read-only at the tool call", () => {
		for (const name of ["write", "edit", "delete"]) {
			expect(seatToolBlockReason("plan", name)).toContain("read-only");
			expect(seatToolBlockReason("auto", name)).toBeUndefined();
		}
	});

	it("survives a host that binds the live tool set only after loading", async () => {
		// The real failure: Pi threw "Extension runtime not initialized" out of
		// the seat's first sync, and the whole extension failed to load.
		const h = host();
		const entry = startSeat(h.pi, seatOptions());
		expect(() => entry.seat()).not.toThrow();
		expect(h.registered).toEqual([...OFFERED_TOOLS]);
		await h.mode("auto");
		h.bind();
		entry.runtimeBound();
		expect(h.active()).toEqual(["read", "workflow_run", ...OFFERED_TOOLS]);
	});

	it("still hands a host without a live tool set what it can hold", async () => {
		const registered: string[] = [];
		const commands = new Map<
			string,
			{ handler(args: string, ctx: unknown): Promise<void> }
		>();
		const pi: SeatHost = {
			registerTool: (tool) => registered.push((tool as { name: string }).name),
			registerCommand: (name, spec) =>
				commands.set(
					name,
					spec as { handler(args: string, ctx: unknown): Promise<void> },
				),
		};
		const entry = startSeat(pi, seatOptions());
		entry.seat();
		expect(registered).toEqual([...OFFERED_TOOLS]);
		await commands.get("mode")?.handler("auto", { ui: { notify() {} } });
		expect(registered).toEqual([...OFFERED_TOOLS]);
	});
});

describe("the mode-exit seam", () => {
	it("fires on a real change, before the posture moves", async () => {
		const seen: [ModeName, ModeName, ModeName][] = [];
		const h = host();
		const entry = startSeat(h.pi, {
			...seatOptions(),
			beginModeExit: (previous, next) => {
				seen.push([previous, next, entry.currentMode()]);
			},
		});
		entry.seat();

		await h.mode("auto");
		// The third element is the mode observed from inside the hook: the exit
		// gathers what the human knows while the session is still in plan mode.
		expect(seen).toEqual([["plan", "auto", "plan"]]);
		expect(entry.currentMode()).toBe("auto");
	});

	it("stays silent when nothing changes", async () => {
		const seen: string[] = [];
		const h = host();
		const entry = startSeat(h.pi, {
			...seatOptions(),
			beginModeExit: (previous, next) => {
				seen.push(`${previous}->${next}`);
			},
		});
		entry.seat();

		await h.mode("");
		await h.mode("plan");
		await h.mode("sideways");
		expect(seen).toEqual([]);
		expect(entry.currentMode()).toBe("plan");

		await h.mode("auto");
		await h.mode("auto");
		expect(seen).toEqual(["plan->auto"]);
	});

	it("does not change the switch it straddles on a session with no dialogs", async () => {
		const h = host();
		const entry = startSeat(h.pi, seatOptions());
		entry.seat();
		await h.mode("auto");
		expect(entry.currentMode()).toBe("auto");
	});
});

describe("bash dedicated-tool redirects follow live active tools", () => {
	it("allows ls when no ls tool is active and redirects once ls is activated", async () => {
		const h = host(["read", "bash"]);
		const opts = seatOptions();
		const entry = startSeat(h.pi, opts);
		h.bind();
		entry.runtimeBound();
		const bash = entry
			.seat()
			.tools.definitionsFor("maestro")
			.find((tool) => tool.name === "bash");
		expect(bash).toBeDefined();

		const ctx = {
			cwd: opts.cwd,
			isProjectTrusted: () => false,
			sessionManager: {
				getSessionId: () => "seat-modes-session",
				getSessionFile: () => undefined,
			},
			ui: {
				confirm: async () => false,
				notify() {},
			},
		} as unknown as Parameters<NonNullable<typeof bash>["execute"]>[4];

		// `ls` is not in active tools, so it executes without redirecting.
		await expect(
			bash?.execute(
				"bash-ls-1",
				{ command: `ls ${opts.cwd}` },
				undefined,
				undefined,
				ctx,
			),
		).resolves.toBeDefined();

		// `read` is in active tools, so `cat` redirects.
		await expect(
			bash?.execute(
				"bash-cat-1",
				{ command: "cat README.md" },
				undefined,
				undefined,
				ctx,
			),
		).rejects.toThrow(/Use the read tool/);

		// Once `ls` becomes active on the host, `ls` redirects too.
		h.pi.setActiveTools?.([...h.active(), "ls"]);
		await expect(
			bash?.execute(
				"bash-ls-2",
				{ command: `ls ${opts.cwd}` },
				undefined,
				undefined,
				ctx,
			),
		).rejects.toThrow(/Use the ls tool/);
	});
});
