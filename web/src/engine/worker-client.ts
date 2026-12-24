import type { McAggregateSpec, McChunkSpec, McPrepareResult } from "./pyodide";
import type { Engine, EngineRpcMethod, RunOptions, RunResult } from "./types";

type WorkerLike = Pick<Worker, "postMessage" | "terminate" | "onmessage" | "onerror">;

export interface WorkerEngineOptions {
  poolSize?: number;
}

type SlotStatus = "uninitialized" | "booting" | "idle" | "busy" | "failed";

interface InFlightRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  onDeterministic?: (partial: RunResult) => void;
}

interface ActiveJob {
  id: number;
  jobGeneration: number;
  config: unknown;
  options: RunOptions;
  progressive: boolean;
  onDeterministic?: (partial: RunResult) => void;
  startedAt: number;
  settled: boolean;
  resolve: (result: RunResult) => void;
  reject: (error: Error) => void;
}

interface QueuedTask {
  kind: "prepare" | "chunk" | "aggregate";
  job: ActiveJob;
  retries: number;
  payload: Record<string, unknown>;
  onDeterministic?: (partial: RunResult) => void;
  onSuccess: (result: unknown) => void;
}

interface RpcTask {
  kind: "rpc";
  method: EngineRpcMethod;
  config: unknown;
  params: unknown;
  retries: number;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
}

interface WorkerSlot {
  index: number;
  worker: WorkerLike | null;
  status: SlotStatus;
  activeTask: QueuedTask | RpcTask | null;
  inFlight: Map<number, InFlightRequest>;
}

const CANCEL_MESSAGE = "Calculation stopped. Run again to continue.";
const MAX_TASK_RETRIES = 2;

export function createWorkerEngine(
  makeWorker: () => WorkerLike,
  opts?: WorkerEngineOptions,
): Engine {
  const detectedCores =
    typeof navigator !== "undefined" && typeof navigator.hardwareConcurrency === "number"
      ? navigator.hardwareConcurrency
      : 0;
  const poolSize = Math.max(
    1,
    Math.floor(opts?.poolSize ?? Math.min(4, Math.max(1, detectedCores || 2))),
  );

  const slots: WorkerSlot[] = Array.from({ length: poolSize }, (_, index) => ({
    index,
    worker: null,
    status: "uninitialized",
    activeTask: null,
    inFlight: new Map(),
  }));

  let ready = false;
  let bootstrapPromise: Promise<void> | null = null;
  let nextId = 0;
  let nextJobId = 0;
  let bootGeneration = 0;
  let runGeneration = 0;

  const activeJobs = new Set<ActiveJob>();
  const taskQueue: QueuedTask[] = [];
  const rpcQueue: RpcTask[] = [];

  function hasUsableWorker(): boolean {
    return slots.some((s) => s.status === "idle" || s.status === "busy" || s.status === "booting");
  }

  function clearJobTasks(jobId: number): void {
    for (let i = taskQueue.length - 1; i >= 0; i--) {
      if (taskQueue[i]?.job.id === jobId) {
        taskQueue.splice(i, 1);
      }
    }
  }

  function failJob(job: ActiveJob, error: Error): void {
    if (job.settled) return;
    job.settled = true;
    activeJobs.delete(job);
    clearJobTasks(job.id);
    job.reject(error);
  }

  function resetAllToCold(message: string): void {
    bootGeneration++;
    runGeneration++;
    ready = false;
    bootstrapPromise = null;
    taskQueue.length = 0;

    const pendingRpcs = rpcQueue.splice(0, rpcQueue.length);

    for (const slot of slots) {
      const w = slot.worker;
      slot.worker = null;
      slot.status = "uninitialized";
      slot.activeTask = null;
      const entries = Array.from(slot.inFlight.values());
      slot.inFlight.clear();
      w?.terminate();
      for (const entry of entries) {
        entry.reject(new Error(message));
      }
    }

    for (const rpc of pendingRpcs) {
      rpc.reject(new Error(message));
    }

    for (const job of Array.from(activeJobs)) {
      if (!job.settled) {
        job.settled = true;
        job.reject(new Error(message));
      }
    }
    activeJobs.clear();
  }

  function handleSlotFailure(slot: WorkerSlot, message: string): void {
    const failedWorker = slot.worker;
    const failedTask = slot.activeTask;
    slot.worker = null;
    slot.activeTask = null;

    if (slot.status === "booting" && !ready && slot.index === 0) {
      // Cold bootstrap on Worker 0 failed: reset pool and reject bootstrap.
      const entries = Array.from(slot.inFlight.values());
      slot.inFlight.clear();
      slot.status = "uninitialized";
      failedWorker?.terminate();
      bootGeneration++;
      runGeneration++;
      ready = false;
      bootstrapPromise = null;
      for (const entry of entries) {
        entry.reject(new Error(message));
      }
      return;
    }

    // Background boot or active pool failure on this slot.
    const bootEntries = slot.status === "booting" ? Array.from(slot.inFlight.values()) : [];
    slot.inFlight.clear();
    slot.status = "failed";
    failedWorker?.terminate();
    for (const entry of bootEntries) {
      entry.reject(new Error(message));
    }

    if (!hasUsableWorker()) {
      // Every worker in the pool has failed: reset ready so bootstrap() can recover.
      resetAllToCold(message);
      return;
    }

    if (failedTask) {
      if (failedTask.kind === "rpc") {
        if (failedTask.retries < MAX_TASK_RETRIES) {
          rpcQueue.unshift({
            ...failedTask,
            retries: failedTask.retries + 1,
          });
        } else {
          failedTask.reject(new Error(message));
        }
      } else if (!failedTask.job.settled && failedTask.job.jobGeneration === runGeneration) {
        if (failedTask.retries < MAX_TASK_RETRIES) {
          taskQueue.unshift({
            ...failedTask,
            retries: failedTask.retries + 1,
          });
        } else {
          failJob(failedTask.job, new Error(message));
        }
      }
    }

    drainQueue();
  }

  function attachWorker(slot: WorkerSlot): WorkerLike {
    const worker = makeWorker();
    slot.worker = worker;
    worker.onmessage = ({ data }) => {
      if (slot.worker !== worker) return;
      const entry = slot.inFlight.get(data.id);
      if (!entry) return;
      if (data.kind === "deterministic") {
        entry.onDeterministic?.(data.result as RunResult);
        return;
      }
      slot.inFlight.delete(data.id);
      if (data.error) entry.reject(new Error(data.error));
      else entry.resolve(data.result);
    };
    worker.onerror = (event) => {
      if (slot.worker !== worker) return;
      event.preventDefault?.();
      handleSlotFailure(slot, event.message || "Calculation worker failed. Retry to reload it.");
    };
    return worker;
  }

  function bootSlot(slot: WorkerSlot, startedBootGen: number): Promise<void> {
    if (slot.status === "idle" || slot.status === "busy") {
      return Promise.resolve();
    }
    slot.status = "booting";
    let worker: WorkerLike;
    try {
      worker = attachWorker(slot);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      handleSlotFailure(slot, msg);
      return Promise.reject(error instanceof Error ? error : new Error(msg));
    }

    const id = ++nextId;
    return new Promise<void>((resolve, reject) => {
      slot.inFlight.set(id, {
        resolve: () => {
          if (startedBootGen !== bootGeneration || slot.worker !== worker) {
            resolve();
            return;
          }
          slot.status = "idle";
          resolve();
          drainQueue();
        },
        reject: (err) => {
          reject(err);
        },
      });
      try {
        worker.postMessage({ id, kind: "bootstrap" });
      } catch (error) {
        slot.inFlight.delete(id);
        const msg = error instanceof Error ? error.message : String(error);
        handleSlotFailure(slot, msg);
        reject(error instanceof Error ? error : new Error(msg));
      }
    });
  }

  function scheduleWarmup(startedBootGen: number): void {
    for (const slot of slots.slice(1)) {
      setTimeout(() => {
        if (startedBootGen !== bootGeneration || !ready) return;
        if (slot.status !== "uninitialized") return;
        bootSlot(slot, startedBootGen).catch(() => {
          // Graceful degradation: failed background worker leaves slot marked "failed"
          // without failing bootstrap() or disrupting healthy workers.
        });
      }, 0);
    }
  }

  function dispatchToSlot(slot: WorkerSlot, task: QueuedTask | RpcTask): void {
    const currentWorker = slot.worker;
    if (!currentWorker) return;
    slot.status = "busy";
    slot.activeTask = task;
    const id = ++nextId;

    if (task.kind === "rpc") {
      slot.inFlight.set(id, {
        resolve: (value) => {
          if (slot.worker === currentWorker && slot.activeTask === task) {
            slot.activeTask = null;
            slot.status = "idle";
          }
          task.resolve(value);
          drainQueue();
        },
        reject: (error) => {
          if (slot.worker === currentWorker && slot.activeTask === task) {
            slot.activeTask = null;
            slot.status = "idle";
          }
          task.reject(error);
          drainQueue();
        },
      });

      try {
        currentWorker.postMessage({
          id,
          kind: "rpc",
          method: task.method,
          config: task.config,
          params: task.params,
        });
      } catch (error) {
        slot.inFlight.delete(id);
        const msg = error instanceof Error ? error.message : String(error);
        handleSlotFailure(slot, msg);
      }
      return;
    }

    slot.inFlight.set(id, {
      onDeterministic: (partial) => {
        if (!task.job.settled && task.job.jobGeneration === runGeneration) {
          task.onDeterministic?.(partial);
        }
      },
      resolve: (value) => {
        if (slot.worker === currentWorker && slot.activeTask === task) {
          slot.activeTask = null;
          slot.status = "idle";
        }
        if (!task.job.settled && task.job.jobGeneration === runGeneration) {
          task.onSuccess(value);
        }
        drainQueue();
      },
      reject: (error) => {
        if (slot.worker === currentWorker && slot.activeTask === task) {
          slot.activeTask = null;
          slot.status = "idle";
        }
        if (!task.job.settled && task.job.jobGeneration === runGeneration) {
          failJob(task.job, error);
        }
        drainQueue();
      },
    });

    try {
      currentWorker.postMessage({ id, ...task.payload });
    } catch (error) {
      slot.inFlight.delete(id);
      const msg = error instanceof Error ? error.message : String(error);
      handleSlotFailure(slot, msg);
    }
  }

  function drainQueue(): void {
    if (!ready) return;
    while (rpcQueue.length > 0 || taskQueue.length > 0) {
      const idleSlot = slots.find((s) => s.status === "idle" && s.worker !== null);
      if (!idleSlot) return;
      if (rpcQueue.length > 0) {
        const rpcTask = rpcQueue.shift();
        if (rpcTask) {
          dispatchToSlot(idleSlot, rpcTask);
          continue;
        }
      }
      const task = taskQueue.shift();
      if (!task) return;
      if (task.job.settled || task.job.jobGeneration !== runGeneration) {
        continue;
      }
      dispatchToSlot(idleSlot, task);
    }
  }

  function startJob(
    config: unknown,
    options: RunOptions,
    progressive: boolean,
    onDeterministic?: (partial: RunResult) => void,
  ): Promise<RunResult> {
    if (!ready) {
      return Promise.reject(new Error("Engine is not ready. Retry to load it."));
    }

    const jobGen = runGeneration;
    return new Promise<RunResult>((resolve, reject) => {
      const job: ActiveJob = {
        id: ++nextJobId,
        jobGeneration: jobGen,
        config,
        options,
        progressive,
        onDeterministic,
        startedAt: Date.now(),
        settled: false,
        resolve,
        reject,
      };
      activeJobs.add(job);

      const enqueueAggregate = (prep: McPrepareResult, results: unknown[]) => {
        if (job.settled || job.jobGeneration !== runGeneration) return;
        const aggSpec: McAggregateSpec = {
          results,
          effectiveSeed: prep.effectiveSeed ?? options.seed,
          method: prep.method ?? options.method,
          scenario: prep.scenario ?? options.scenario ?? "mean",
          numSimulations: prep.numSimulations ?? options.simulations,
          stochastic: prep.stochastic ?? Boolean(options.stochastic),
          returnVolatility: prep.returnVolatility ?? 0.15,
          stressLevel: prep.stressLevel ?? 0,
          historicalStartIndices: prep.historicalStartIndices ?? null,
          cashFlow: prep.cashFlow ?? [],
          inputReadiness: prep.inputReadiness,
          plannerWarnings: prep.plannerWarnings,
          projectWarnings: prep.projectWarnings,
          warnings: prep.warnings,
          startedAt: job.startedAt,
        };
        taskQueue.unshift({
          job,
          kind: "aggregate",
          retries: 0,
          payload: {
            kind: "aggregate",
            config,
            aggSpec,
          },
          onSuccess: (aggResult) => {
            if (job.settled || job.jobGeneration !== runGeneration) return;
            job.settled = true;
            activeJobs.delete(job);
            job.resolve(aggResult as RunResult);
          },
        });
        drainQueue();
      };

      const enqueueChunks = (prep: McPrepareResult) => {
        if (job.settled || job.jobGeneration !== runGeneration) return;
        const totalSims = prep?.numSimulations ?? options.simulations;
        const readyCount = Math.max(
          1,
          slots.filter((s) => s.status === "idle" || s.status === "busy").length,
        );
        const chunkSize = Math.max(25, Math.min(100, Math.ceil(totalSims / (readyCount * 4))));

        const slices: Array<{ start: number; end: number }> = [];
        for (let start = 0; start < totalSims; start += chunkSize) {
          slices.push({ start, end: Math.min(totalSims, start + chunkSize) });
        }

        if (slices.length === 0) {
          enqueueAggregate(prep, []);
          return;
        }

        const chunkResults: unknown[][] = new Array(slices.length);
        let completedChunks = 0;

        for (const [c, slice] of slices.entries()) {
          const { start, end } = slice;
          const count = end - start;
          const chunkSpec: McChunkSpec = {
            count,
            scenario: prep?.scenario ?? options.scenario ?? "mean",
            returnVolatility: prep?.returnVolatility ?? 0.15,
            method: prep?.method ?? options.method,
            stressLevel: prep?.stressLevel ?? 0,
            stochastic: prep?.stochastic ?? Boolean(options.stochastic),
            shocksChunk: prep?.shocks ? prep.shocks.slice(start, end) : null,
            historicalStartIndices: prep?.historicalStartIndices
              ? prep.historicalStartIndices.slice(start, end)
              : null,
            deathAges: prep?.deathAges ? prep.deathAges.slice(start, end) : null,
            ltcEventsChunk: prep?.ltcEvents ? prep.ltcEvents.slice(start, end) : null,
          };

          taskQueue.push({
            job,
            kind: "chunk",
            retries: 0,
            payload: {
              kind: "chunk",
              config,
              chunkSpec,
            },
            onSuccess: (rawRows) => {
              if (job.settled || job.jobGeneration !== runGeneration) return;
              chunkResults[c] = Array.isArray(rawRows) ? rawRows : [];
              completedChunks++;
              if (completedChunks === slices.length) {
                const ordered: unknown[] = [];
                for (let i = 0; i < slices.length; i++) {
                  const rows = chunkResults[i];
                  if (rows) ordered.push(...rows);
                }
                enqueueAggregate(prep, ordered);
              }
            },
          });
        }
        drainQueue();
      };

      taskQueue.push({
        job,
        kind: "prepare",
        retries: 0,
        payload: progressive
          ? { kind: "prepare", config, options, progressive: true }
          : { kind: "prepare", config, options },
        onDeterministic: job.onDeterministic,
        onSuccess: (prepRaw) => {
          enqueueChunks((prepRaw ?? {}) as McPrepareResult);
        },
      });
      drainQueue();
    });
  }

  return {
    isReady: () => ready,

    bootstrap() {
      if (ready) return Promise.resolve();
      if (!bootstrapPromise) {
        const primarySlot = slots[0];
        if (!primarySlot) {
          return Promise.reject(new Error("No worker slots configured."));
        }
        const startedBootGen = bootGeneration;
        bootstrapPromise = bootSlot(primarySlot, startedBootGen)
          .then(() => {
            if (startedBootGen !== bootGeneration) return;
            ready = true;
            scheduleWarmup(startedBootGen);
          })
          .catch((error) => {
            if (startedBootGen === bootGeneration) {
              bootstrapPromise = null;
            }
            throw error;
          });
      }
      return bootstrapPromise;
    },

    run(config, options) {
      return startJob(config, options, false);
    },

    runProgressive(config, options, onDeterministic) {
      return startJob(config, options, true, onDeterministic);
    },

    callRpc<T = unknown>(
      method: EngineRpcMethod,
      config: unknown,
      params: unknown = {},
    ): Promise<T> {
      if (!ready) {
        return Promise.reject(new Error("Engine is not ready. Retry to load it."));
      }
      return new Promise<T>((resolve, reject) => {
        rpcQueue.push({
          kind: "rpc",
          method,
          config,
          params,
          retries: 0,
          resolve: (val) => resolve(val as T),
          reject,
        });
        drainQueue();
      });
    },

    cancel() {
      if (!ready) {
        // Cold bootstrap (or idle) cancellation: terminate booting workers and reset.
        resetAllToCold(CANCEL_MESSAGE);
        return;
      }

      // Cooperative between-chunk cancellation: keep warm workers alive & ready.
      runGeneration++;
      taskQueue.length = 0;
      for (const job of Array.from(activeJobs)) {
        if (!job.settled) {
          job.settled = true;
          job.reject(new Error(CANCEL_MESSAGE));
        }
      }
      activeJobs.clear();
    },
  };
}
