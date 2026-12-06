// Drives the real optimizer worker (src/engine/optimizer.worker.ts) through
// createOptimizerClient using @vitest/web-worker, which runs the worker
// in-thread while preserving postMessage semantics. Covers the message
// protocol: progress ordering, restart-on-budget, pause semantics (terminal
// snapshot with bestLayouts), and error posting.
//
// One client is shared by the whole suite, mirroring production (App creates a
// single persistent worker; init() starts a fresh session). It is also a shim
// constraint: only the first Worker created by @vitest/web-worker shares the
// test's module graph, and later ones cannot load the WASM engine under Node.
import "@vitest/web-worker";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createOptimizerClient, type OptimizerClient } from "../src/engine/optimizer";
import type { OptimizerProgress } from "../src/engine/optimizerSession";
import { clusterLayout, dotLayout, initEngineFromDisk, synergyLayout } from "./helpers";

interface Harness {
  progresses: OptimizerProgress[];
  errors: string[];
  /** Resolves with the first progress where done: true. */
  terminal: Promise<OptimizerProgress>;
  /** Resolves with the first posted error message. */
  firstError: Promise<string>;
  /** Resolves the next time any progress arrives. */
  nextProgress(): Promise<OptimizerProgress>;
  /** Resolves the next time an error arrives. Register before sending. */
  nextError(): Promise<string>;
}

let client: OptimizerClient;
let currentSink: { onProgress(p: OptimizerProgress): void; onError(m: string): void };

// Fresh capture buffers for one test; the underlying client/worker persists.
function createHarness(): Harness {
  const progresses: OptimizerProgress[] = [];
  const errors: string[] = [];
  let resolveTerminal!: (p: OptimizerProgress) => void;
  let resolveError!: (m: string) => void;
  const waiters: ((p: OptimizerProgress) => void)[] = [];
  const errorWaiters: ((m: string) => void)[] = [];
  const terminal = new Promise<OptimizerProgress>(r => (resolveTerminal = r));
  const firstError = new Promise<string>(r => (resolveError = r));

  currentSink = {
    onProgress(progress) {
      progresses.push(progress);
      for (const w of waiters.splice(0)) w(progress);
      if (progress.done) resolveTerminal(progress);
    },
    onError(message) {
      errors.push(message);
      for (const w of errorWaiters.splice(0)) w(message);
      resolveError(message);
    },
  };
  return {
    progresses,
    errors,
    terminal,
    firstError,
    nextProgress: () => new Promise<OptimizerProgress>(r => waiters.push(r)),
    nextError: () => new Promise<string>(r => errorWaiters.push(r)),
  };
}

beforeAll(async () => {
  await initEngineFromDisk();
  client = createOptimizerClient(
    p => currentSink.onProgress(p),
    m => currentSink.onError(m),
  );
});

afterAll(() => {
  client.dispose();
});

describe("optimizer worker protocol", () => {
  it("runs to a natural terminal: monotone scores, done last, bestLayouts attached", async () => {
    const h = createHarness();
    client.init(synergyLayout, 42, 50_000);
    client.run(5_000, 0);

    const terminal = await h.terminal;

    expect(h.errors).toEqual([]);
    // The terminal message is the last one and the only done: true.
    expect(h.progresses.at(-1)).toBe(terminal);
    expect(h.progresses.filter(p => p.done)).toEqual([terminal]);
    // Best-so-far score never decreases across posts.
    for (let i = 1; i < h.progresses.length; i++) {
      expect(h.progresses[i].score).toBeGreaterThanOrEqual(h.progresses[i - 1].score);
    }
    // Natural stop on this layout is provable optimality at score 2.
    expect(terminal.provablyOptimal).toBe(true);
    expect(terminal.score).toBe(2);
    // Only the terminal message carries the tied-best layouts.
    expect(terminal.bestLayouts).toBeDefined();
    expect(terminal.bestLayouts!.length).toBe(terminal.bestLayoutCount);
    for (const p of h.progresses.slice(0, -1)) {
      expect(p.bestLayouts).toBeUndefined();
    }
  });

  it("restarts on budget exhaustion, forcing done: false until a real stop", async () => {
    const h = createHarness();
    // 6 free-floating items on 6x6 whose upper bound is unreachable, so the run
    // never certifies, with far too many distinct layouts to stall within a few
    // tiny budgets.
    const spread = clusterLayout(
      6,
      6,
      Array.from({ length: 6 }, (_, i): [number, number] => [i, 0]),
    );
    client.init(spread, 7, 200);
    client.run(200, 0);

    // A full budget consumed without stalling must surface as done: false
    // (the worker restarts the run instead of stopping).
    const restarted = await h.nextProgress();
    expect(restarted.done).toBe(false);
    expect(restarted.itersDone).toBe(200);

    client.pause();
    const terminal = await h.terminal;
    expect(terminal.done).toBe(true);
    expect(terminal.bestLayouts).toBeDefined();
    expect(h.errors).toEqual([]);
  });

  it("certifies a board whose best possible score is zero instead of running the cap", async () => {
    const h = createHarness();
    const dots = dotLayout(
      6,
      6,
      Array.from({ length: 4 }, (_, i): [number, number] => [i, 0]),
    );
    // A huge budget: without certification this would run to the 60s wall-clock
    // cap before reporting anything terminal.
    client.init(dots, 2, 100_000_000);
    client.run(5_000, 0);

    const terminal = await h.terminal;
    expect(terminal.provablyOptimal).toBe(true);
    expect(terminal.upperBound).toBe(0);
    expect(terminal.score).toBe(0);
    expect(h.errors).toEqual([]);
  });

  it("pause mid-run yields a terminal snapshot with bestLayouts", async () => {
    const h = createHarness();
    client.init(synergyLayout, 1, 1_000_000);
    // Small chunks with a nonzero delay so the pause message can interleave.
    client.run(50, 1);

    await h.nextProgress();
    client.pause();

    const terminal = await h.terminal;
    expect(terminal.done).toBe(true);
    expect(terminal.bestLayouts).toBeDefined();
    expect(h.progresses.filter(p => p.done)).toEqual([terminal]);
    expect(h.errors).toEqual([]);
  });

  it("pause lands mid-run with a zero chunk delay", async () => {
    const h = createHarness();
    // Never certifies and won't stall quickly, so only the pause can end it.
    const spread = clusterLayout(
      6,
      6,
      Array.from({ length: 6 }, (_, i): [number, number] => [i, 0]),
    );
    client.init(spread, 3, 1_000_000);
    // Zero delay takes the clamp-free yield path; the pause message must
    // still interleave between chunks.
    client.run(50, 0);

    await h.nextProgress();
    client.pause();

    const terminal = await h.terminal;
    expect(terminal.done).toBe(true);
    expect(terminal.bestLayouts).toBeDefined();
    expect(h.progresses.filter(p => p.done)).toEqual([terminal]);
    expect(h.errors).toEqual([]);
  });

  it("posts an error for an invalid init layout and stays alive for a valid one", async () => {
    const h = createHarness();
    // Establish a healthy session first: a failed init must free it cleanly,
    // not leave a dangling wasm handle that poisons every later message.
    client.init(synergyLayout, 5, 1_000);
    client.init(
      { ...synergyLayout, placements: [{ id: "x1", type: "ghost", x: 0, y: 0, rot: 0 }] },
      0,
      1_000,
    );
    const message = await h.firstError;
    expect(message).toMatch(/optimizer worker failed/);
    expect(message).toMatch(/ghost/);

    // The worker survives the failed init: a valid session still runs.
    client.init(synergyLayout, 42, 50_000);
    client.run(5_000, 0);
    const terminal = await h.terminal;
    expect(terminal.score).toBe(2);
    expect(h.errors).toHaveLength(1);
  });

  it("a second run supersedes the first: only one terminal message", async () => {
    const h = createHarness();
    // This layout never certifies and won't stall in a few chunks, so both
    // loops are still live when the pause lands -- unlike synergyLayout, which
    // each run would finish outright.
    const spread = clusterLayout(
      6,
      6,
      Array.from({ length: 6 }, (_, i): [number, number] => [i, 0]),
    );
    client.init(spread, 11, 1_000_000);
    // Optimize / Cancel / Optimize in quick succession. The second loop must
    // retire the first rather than step the same session alongside it, or both
    // post a terminal snapshot for one user-visible run.
    client.run(50, 1);
    client.run(50, 1);
    client.pause();

    await h.terminal;
    // Give any superseded loop that is still alive a chance to post.
    await new Promise(resolve => setTimeout(resolve, 150));

    expect(h.progresses.filter(p => p.done)).toHaveLength(1);
    expect(h.errors).toEqual([]);
  });

  it("posts an error for run and reseat when no session exists", async () => {
    const h = createHarness();
    // A failed init detaches the old session and leaves none behind.
    client.init(
      { ...synergyLayout, placements: [{ id: "x1", type: "ghost", x: 0, y: 0, rot: 0 }] },
      0,
      1_000,
    );
    expect(await h.firstError).toMatch(/ghost/);

    // Without an error here the hook keeps optimizing=true and the button
    // sticks on "Cancel" with nothing running behind it.
    const runError = h.nextError();
    client.run(5_000, 0);
    expect(await runError).toMatch(/no session.*run|run.*no session/);

    const reseatError = h.nextError();
    client.reseat(synergyLayout);
    expect(await reseatError).toMatch(/no session.*reseat|reseat.*no session/);

    // Still recoverable: a valid init brings the worker back.
    client.init(synergyLayout, 42, 50_000);
    client.run(5_000, 0);
    expect((await h.terminal).score).toBe(2);
    expect(h.errors).toHaveLength(3);
  });

  it("reseat mid-session is accepted and the next run still terminates", async () => {
    const h = createHarness();
    client.init(synergyLayout, 9, 50_000);
    // Same ids, shifted positions: the reseat contract.
    client.reseat({
      ...synergyLayout,
      placements: [
        { id: "p0", type: "a", x: 1, y: 0, rot: 0 },
        { id: "p1", type: "b", x: 3, y: 0, rot: 0 },
      ],
    });
    client.run(5_000, 0);
    const terminal = await h.terminal;
    expect(terminal.score).toBe(2);
    expect(h.errors).toEqual([]);
  });
});
