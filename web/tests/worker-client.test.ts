import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunResult } from "../src/engine/types";
import { createWorkerEngine } from "../src/engine/worker-client";

interface MockWorker {
  onmessage: ((event: { data: any }) => void) | null;
  onerror: ((event: { message?: string; preventDefault?: () => void }) => void) | null;
  messages: any[];
  terminated: boolean;
  postMessage(message: unknown): void;
  terminate(): void;
  replyLatest(result?: unknown): void;
  replyAt(msgIndex: number, result?: unknown): void;
  emitDeterministic(msgIndex: number, result: RunResult): void;
  fail(message?: string): void;
}

function harness(opts?: { poolSize?: number }) {
  const workers: MockWorker[] = [];
  const engine = createWorkerEngine(() => {
    const worker: MockWorker = {
      onmessage: null,
      onerror: null,
      messages: [],
      terminated: false,
      postMessage(message: unknown) {
        this.messages.push(message);
      },
      terminate() {
        this.terminated = true;
      },
      replyLatest(result?: unknown) {
        const msg = this.messages.at(-1);
        if (!msg) throw new Error("No message to reply to");
        this.onmessage?.({ data: { id: msg.id, result } });
      },
      replyAt(msgIndex: number, result?: unknown) {
        const msg = this.messages[msgIndex];
        if (!msg) throw new Error(`No message at index ${msgIndex}`);
        this.onmessage?.({ data: { id: msg.id, result } });
      },
      emitDeterministic(msgIndex: number, result: RunResult) {
        const msg = this.messages[msgIndex];
        if (!msg) throw new Error(`No message at index ${msgIndex}`);
        this.onmessage?.({ data: { id: msg.id, kind: "deterministic", result } });
      },
      fail(message = "worker crashed") {
        this.onerror?.({ message, preventDefault() {} });
      },
    };
    workers.push(worker);
    return worker;
  }, opts);

  const answer = (result?: unknown) => {
    workers.at(-1)!.replyLatest(result);
  };

  return { engine, workers, answer };
}

const flushMacrotasks = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("worker engine boundary", () => {
  it("boots once, exchanges prepare/chunk/aggregate messages for 500 sims, and correlates results", async () => {
    const { engine, workers } = harness({ poolSize: 1 });
    const boot = engine.bootstrap();
    const same = engine.bootstrap();
    expect(workers).toHaveLength(1);
    expect(workers[0]!.messages).toHaveLength(1);
    expect(workers[0]!.messages[0]).toMatchObject({ kind: "bootstrap" });
    workers[0]!.replyLatest();
    await Promise.all([boot, same]);
    expect(engine.isReady()).toBe(true);

    const run = engine.run(
      { name: "Fictional" },
      { simulations: 500, method: "gaussian", seed: 999 },
    );
    expect(workers[0]!.messages.at(-1)).toMatchObject({
      kind: "prepare",
      config: { name: "Fictional" },
      options: { simulations: 500, method: "gaussian", seed: 999 },
    });

    const shocks = Array.from({ length: 500 }, (_, i) => [[i]]);
    const deathAges = Array.from({ length: 500 }, (_, i) => 85 + (i % 10));
    workers[0]!.replyLatest({
      numSimulations: 500,
      method: "gaussian",
      effectiveSeed: 999,
      shocks,
      deathAges,
      historicalStartIndices: null,
      cashFlow: [],
    });

    // poolSize=1, 500 sims -> 5 sequential chunks of 100 sims each
    for (let c = 0; c < 5; c++) {
      const msg = workers[0]!.messages.at(-1);
      expect(msg).toMatchObject({
        kind: "chunk",
        chunkSpec: {
          count: 100,
          method: "gaussian",
        },
      });
      expect(msg.chunkSpec.shocksChunk).toEqual(shocks.slice(c * 100, (c + 1) * 100));
      expect(msg.chunkSpec.deathAges).toEqual(deathAges.slice(c * 100, (c + 1) * 100));
      workers[0]!.replyLatest(Array.from({ length: 100 }, (_, j) => ({ simIndex: c * 100 + j })));
    }

    const aggMsg = workers[0]!.messages.at(-1);
    expect(aggMsg).toMatchObject({
      kind: "aggregate",
      config: { name: "Fictional" },
      aggSpec: {
        effectiveSeed: 999,
        numSimulations: 500,
      },
    });
    expect(aggMsg.aggSpec.results).toHaveLength(500);
    expect(aggMsg.aggSpec.results[0]).toEqual({ simIndex: 0 });
    expect(aggMsg.aggSpec.results[499]).toEqual({ simIndex: 499 });

    workers[0]!.replyLatest({ generatedAt: 1 });
    expect(await run).toEqual({ generatedAt: 1 });
  });

  it("uses cooperative between-chunk cancellation post-bootstrap and allows immediate rerun on warm worker", async () => {
    const { engine, workers } = harness({ poolSize: 1 });
    const boot = engine.bootstrap();
    workers[0]!.replyLatest();
    await boot;

    const run1 = engine.run({ name: "Run1" }, { simulations: 500, method: "gaussian", seed: 42 });
    const rejection = expect(run1).rejects.toThrow("Calculation stopped. Run again to continue.");

    // Reply to prepare so chunk 0 is in-flight and chunks 1..4 are queued.
    workers[0]!.replyLatest({ numSimulations: 500, method: "gaussian", effectiveSeed: 42 });
    expect(workers[0]!.messages.at(-1)).toMatchObject({ kind: "chunk" });
    const chunk0MsgIndex = workers[0]!.messages.length - 1;

    engine.cancel?.();
    await rejection;

    expect(workers[0]!.terminated).toBe(false);
    expect(engine.isReady()).toBe(true);

    // Queue an immediate follow-up run before the stale in-flight chunk finishes.
    const run2 = engine.run({ name: "Run2" }, { simulations: 10, method: "gaussian", seed: 7 });

    // Stale chunk 0 finishes: its result is discarded, queued chunks from run1 were cleared,
    // and run2's prepare is immediately dispatched on the warm worker without re-bootstrapping.
    workers[0]!.replyAt(chunk0MsgIndex, [{ stale: true }]);
    expect(workers).toHaveLength(1);
    expect(workers[0]!.messages.at(-1)).toMatchObject({
      kind: "prepare",
      config: { name: "Run2" },
      options: { simulations: 10, method: "gaussian", seed: 7 },
    });

    workers[0]!.replyLatest({ numSimulations: 10, method: "gaussian", effectiveSeed: 7 });
    expect(workers[0]!.messages.at(-1)).toMatchObject({
      kind: "chunk",
      chunkSpec: { count: 10 },
    });
    workers[0]!.replyLatest([{ ok: true }]);
    expect(workers[0]!.messages.at(-1)).toMatchObject({ kind: "aggregate" });
    workers[0]!.replyLatest({ generatedAt: 2 });

    expect(await run2).toEqual({ generatedAt: 2 });
    expect(workers[0]!.messages.filter((m) => m.kind === "bootstrap")).toHaveLength(1);
  });

  it("can immediately retry a cancelled cold start without losing its new bootstrap", async () => {
    const { engine, workers, answer } = harness({ poolSize: 1 });
    const old = engine.bootstrap();
    const rejection = expect(old).rejects.toThrow("stopped");
    engine.cancel?.();
    expect(workers[0]!.terminated).toBe(true);
    expect(engine.isReady()).toBe(false);
    const retry = engine.bootstrap();
    await rejection;
    const same = engine.bootstrap();
    expect(workers[1]!.messages).toHaveLength(1);
    answer();
    await Promise.all([retry, same]);
    expect(engine.isReady()).toBe(true);
  });

  it("surfaces worker failures and retries bootstrap", async () => {
    const { engine, workers, answer } = harness({ poolSize: 1 });
    const boot = engine.bootstrap();
    const failure = expect(boot).rejects.toThrow("unavailable");
    workers[0]!.fail("unavailable");
    await failure;
    const retry = engine.bootstrap();
    answer();
    await retry;
    expect(engine.isReady()).toBe(true);
  });

  it("sizes pool via hardwareConcurrency (capped at 4), warms lazily, steals queued chunks, and degrades on warmup failure", async () => {
    vi.stubGlobal("navigator", { hardwareConcurrency: 8 });
    const { engine, workers } = harness();

    const boot = engine.bootstrap();
    expect(workers).toHaveLength(1);
    workers[0]!.replyLatest();
    await boot;
    expect(engine.isReady()).toBe(true);

    // Start a 200-sim run before background workers finish warming.
    const run = engine.run(
      { name: "PoolTest" },
      { simulations: 200, method: "gaussian", seed: 11 },
    );
    expect(workers[0]!.messages.at(-1)).toMatchObject({ kind: "prepare" });
    workers[0]!.replyLatest({ numSimulations: 200, method: "gaussian", effectiveSeed: 11 });

    // Worker 0 starts chunk 0 (count 50 with readyCount=1 -> ceil(200/4)=50), chunks 1..3 wait in queue.
    expect(workers[0]!.messages.at(-1)).toMatchObject({ kind: "chunk", chunkSpec: { count: 50 } });

    // Trigger setTimeout(..., 0) staggered warmup for workers[1..3].
    await flushMacrotasks();
    expect(workers).toHaveLength(4);
    for (let i = 1; i < 4; i++) {
      expect(workers[i]!.messages).toEqual([expect.objectContaining({ kind: "bootstrap" })]);
    }

    // Workers 1 and 2 finish warming and immediately steal queued chunks 1 and 2.
    workers[1]!.replyLatest();
    workers[2]!.replyLatest();
    expect(workers[1]!.messages.at(-1)).toMatchObject({ kind: "chunk", chunkSpec: { count: 50 } });
    expect(workers[2]!.messages.at(-1)).toMatchObject({ kind: "chunk", chunkSpec: { count: 50 } });

    // Worker 3 fails during background warmup without disrupting ready state or the active job.
    workers[3]!.fail("warmup error");
    expect(engine.isReady()).toBe(true);

    // Complete chunks across workers 0, 1, 2 (chunk 3 stolen by first available worker).
    workers[1]!.replyLatest([{ c: 1 }]);
    expect(workers[1]!.messages.at(-1)).toMatchObject({ kind: "chunk", chunkSpec: { count: 50 } });
    workers[0]!.replyLatest([{ c: 0 }]);
    workers[2]!.replyLatest([{ c: 2 }]);
    workers[1]!.replyLatest([{ c: 3 }]);

    // Aggregate is dispatched to an idle healthy worker.
    const aggWorker = workers.find((w) => w.messages.at(-1)?.kind === "aggregate")!;
    expect(aggWorker).toBeDefined();
    expect(aggWorker.messages.at(-1).aggSpec.results).toEqual([
      { c: 0 },
      { c: 1 },
      { c: 2 },
      { c: 3 },
    ]);
    aggWorker.replyLatest({ generatedAt: 99 });
    expect(await run).toEqual({ generatedAt: 99 });

    // Also verify hardwareConcurrency = 0 falls back to poolSize = 2.
    vi.stubGlobal("navigator", { hardwareConcurrency: 0 });
    const fallback = harness();
    const boot2 = fallback.engine.bootstrap();
    fallback.workers[0]!.replyLatest();
    await boot2;
    await flushMacrotasks();
    expect(fallback.workers).toHaveLength(2);
  });

  it("runProgressive emits deterministic payload before chunks finish and ignores late deterministic after cancel", async () => {
    const { engine, workers } = harness({ poolSize: 1 });
    const boot = engine.bootstrap();
    workers[0]!.replyLatest();
    await boot;

    const partials: RunResult[] = [];
    const partialPayload = { mcPending: true, cashFlow: [{ year: 2027 }] } as unknown as RunResult;

    const progRun = engine.runProgressive!(
      { name: "Prog" },
      { simulations: 10, method: "gaussian", seed: 5 },
      (p) => partials.push(p),
    );
    const prepareIdx = workers[0]!.messages.length - 1;
    expect(workers[0]!.messages[prepareIdx]).toMatchObject({ kind: "prepare", progressive: true });

    workers[0]!.emitDeterministic(prepareIdx, partialPayload);
    expect(partials).toEqual([partialPayload]);

    workers[0]!.replyAt(prepareIdx, { numSimulations: 10, method: "gaussian", effectiveSeed: 5 });
    workers[0]!.replyLatest([{ row: 1 }]);
    workers[0]!.replyLatest({ generatedAt: 55 });
    expect(await progRun).toEqual({ generatedAt: 55 });

    // Cancelled progressive run ignores any late deterministic message.
    const stalePartials: RunResult[] = [];
    const cancelledRun = engine.runProgressive!(
      { name: "CancelledProg" },
      { simulations: 10, method: "gaussian", seed: 6 },
      (p) => stalePartials.push(p),
    );
    const staleIdx = workers[0]!.messages.length - 1;
    const rejectCheck = expect(cancelledRun).rejects.toThrow(
      "Calculation stopped. Run again to continue.",
    );
    engine.cancel?.();
    await rejectCheck;
    workers[0]!.emitDeterministic(staleIdx, partialPayload);
    expect(stalePartials).toEqual([]);
  });

  it("handles simulations < poolSize and concurrent jobs sharing the pool queue", async () => {
    const { engine, workers } = harness({ poolSize: 4 });
    const boot = engine.bootstrap();
    workers[0]!.replyLatest();
    await boot;
    await flushMacrotasks();
    for (let i = 1; i < 4; i++) workers[i]!.replyLatest();

    // simulations: 2 with poolSize: 4 -> single 2-sim chunk
    const smallRun = engine.run({ name: "Small" }, { simulations: 2, method: "gaussian", seed: 1 });
    expect(workers[0]!.messages.at(-1)).toMatchObject({ kind: "prepare" });
    workers[0]!.replyLatest({ numSimulations: 2, method: "gaussian", effectiveSeed: 1 });
    const smallChunks = workers.filter((w) => w.messages.at(-1)?.kind === "chunk");
    expect(smallChunks).toHaveLength(1);
    expect(smallChunks[0]!.messages.at(-1).chunkSpec.count).toBe(2);
    smallChunks[0]!.replyLatest([{ s: 0 }, { s: 1 }]);
    const smallAgg = workers.find((w) => w.messages.at(-1)?.kind === "aggregate")!;
    smallAgg.replyLatest({ generatedAt: 10 });
    expect(await smallRun).toEqual({ generatedAt: 10 });

    // Concurrent jobs sharing the pool queue
    const jobA = engine.run({ name: "A" }, { simulations: 20, method: "gaussian", seed: 2 });
    const jobB = engine.run({ name: "B" }, { simulations: 20, method: "gaussian", seed: 3 });

    const prepareWorkers = workers.filter(
      (w) =>
        w.messages.at(-1)?.kind === "prepare" && ["A", "B"].includes(w.messages.at(-1).config.name),
    );
    expect(prepareWorkers).toHaveLength(2);
    for (const pw of prepareWorkers) {
      const name = pw.messages.at(-1).config.name;
      pw.replyLatest({
        numSimulations: 20,
        method: "gaussian",
        effectiveSeed: name === "A" ? 2 : 3,
      });
    }

    // Complete chunks for A and B across whichever workers received them.
    const chunkWorkers = workers.filter((w) => w.messages.at(-1)?.kind === "chunk");
    expect(chunkWorkers.length).toBeGreaterThanOrEqual(2);
    for (const cw of chunkWorkers) {
      const name = cw.messages.at(-1).config.name;
      cw.replyLatest([{ job: name }]);
    }

    // Reply to aggregate messages as they are dispatched.
    for (const w of workers) {
      const last = w.messages.at(-1);
      if (last?.kind === "aggregate") {
        const name = last.config.name;
        w.replyLatest({ generatedAt: name === "A" ? 100 : 200 });
      }
    }

    expect(await Promise.all([jobA, jobB])).toEqual([{ generatedAt: 100 }, { generatedAt: 200 }]);
  });

  it("re-queues worker.onerror mid-task onto healthy workers or rejects cleanly if all workers fail", async () => {
    // Case A: 2-worker pool, worker 0 crashes mid-chunk -> re-queued onto healthy worker 1.
    const poolA = harness({ poolSize: 2 });
    const bootA = poolA.engine.bootstrap();
    poolA.workers[0]!.replyLatest();
    await bootA;
    await flushMacrotasks();
    poolA.workers[1]!.replyLatest();

    const runA = poolA.engine.run(
      { name: "Recover" },
      { simulations: 10, method: "gaussian", seed: 9 },
    );
    expect(poolA.workers[0]!.messages.at(-1)).toMatchObject({ kind: "prepare" });
    poolA.workers[0]!.replyLatest({ numSimulations: 10, method: "gaussian", effectiveSeed: 9 });
    expect(poolA.workers[0]!.messages.at(-1)).toMatchObject({ kind: "chunk" });

    // Crash worker 0 while chunk is in-flight.
    poolA.workers[0]!.fail("OOM in worker 0");
    expect(poolA.workers[0]!.terminated).toBe(true);
    expect(poolA.engine.isReady()).toBe(true);

    // Chunk is immediately re-queued onto healthy worker 1.
    expect(poolA.workers[1]!.messages.at(-1)).toMatchObject({
      kind: "chunk",
      config: { name: "Recover" },
    });
    poolA.workers[1]!.replyLatest([{ ok: true }]);
    expect(poolA.workers[1]!.messages.at(-1)).toMatchObject({ kind: "aggregate" });
    poolA.workers[1]!.replyLatest({ generatedAt: 777 });
    expect(await runA).toEqual({ generatedAt: 777 });

    // Case B: all workers fail during concurrent Promise.all -> rejects cleanly and allows recovery.
    const poolB = harness({ poolSize: 2 });
    const bootB = poolB.engine.bootstrap();
    poolB.workers[0]!.replyLatest();
    await bootB;
    await flushMacrotasks();
    poolB.workers[1]!.replyLatest();

    const p1 = poolB.engine.run({ name: "J1" }, { simulations: 10, method: "gaussian", seed: 1 });
    const p2 = poolB.engine.run({ name: "J2" }, { simulations: 10, method: "gaussian", seed: 2 });
    const allReject = expect(Promise.all([p1, p2])).rejects.toThrow("fatal worker 1");

    poolB.workers[0]!.fail("fatal worker 0");
    poolB.workers[1]!.fail("fatal worker 1");
    await allReject;

    expect(poolB.engine.isReady()).toBe(false);
    const recover = poolB.engine.bootstrap();
    poolB.workers.at(-1)!.replyLatest();
    await recover;
    expect(poolB.engine.isReady()).toBe(true);
  });
});
