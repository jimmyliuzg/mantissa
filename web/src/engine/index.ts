/**
 * The engine seam. The rest of the app imports `engine` from here and
 * never reaches into a specific implementation. To swap Pyodide for a
 * future server backend, change this file only.
 */

import type { Engine } from "./types";
import { createWorkerEngine } from "./worker-client";

export const engine: Engine = createWorkerEngine(
  () => new Worker(new URL("./worker.ts", import.meta.url)),
);
export type {
  CashFlowRow,
  Engine,
  GoalOutcomes,
  Kpis,
  MacroScenario,
  McMethod,
  McPercentilePoint,
  McResult,
  RunOptions,
  RunResult,
  TaxBucketBalances,
  Warning,
} from "./types";
