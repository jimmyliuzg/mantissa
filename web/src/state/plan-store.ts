import {
  type MacroScenario,
  type McMethod,
  type RunOptions,
  type RunResult,
  engine,
} from "@engine";
import { type Signal, signal } from "@preact/signals";
import { getPath, setPath } from "../lib/config-edit";
import { saveDraft } from "../lib/drafts";

export type EngineState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "running"; partial?: RunResult; partialConfig?: unknown }
  | { kind: "ready"; result: RunResult; runId: number; runtimeMs: number }
  | { kind: "error"; message: string };

export interface PlanStore {
  config: Signal<unknown>;
  sims: Signal<number>;
  method: Signal<McMethod>;
  scenario: Signal<MacroScenario>;
  stochastic: Signal<boolean>;
  readonly seed: number;
  state: Signal<EngineState>;
  isCurrent: Signal<boolean>;
  canUndo: Signal<boolean>;
  draftSaved: Signal<boolean>;
  setConfigField(path: string, value: unknown): void;
  removeConfigField(path: string): void;
  replaceConfig(config: unknown): void;
  loadScenarioConfig(config: unknown, resetHistory?: boolean): void;
  loadCachedResult(result: RunResult): void;
  setSims(n: number): void;
  setMethod(m: McMethod): void;
  setScenario(s: MacroScenario): void;
  setStochastic(v: boolean): void;
  setSeed(n: number): void;
  bootstrap(): Promise<void>;
  rerun(): Promise<void>;
  cancel(): void;
  undo(): void;
  reset(): void;
}

export function createPlanStore(
  initial: unknown,
  initialSims = 1000,
  initialSeed = 42,
  initialMethod: McMethod = "gaussian",
  initialScenario: MacroScenario = "mean",
  initialStochastic = false,
): PlanStore {
  const config = signal(initial);
  const sims = signal(initialSims);
  const seedSignal = signal(initialSeed);
  const method = signal<McMethod>(initialMethod);
  const scenario = signal<MacroScenario>(initialScenario);
  const stochastic = signal<boolean>(initialStochastic);
  const state = signal<EngineState>({ kind: "idle" });
  const isCurrent = signal(false);
  const canUndo = signal(false);
  const draftSaved = signal(true);
  const history: unknown[] = [];
  let resetTarget = initial;
  let revision = 0;
  let requested = 0;
  let completed = 0;
  let generation = 0;
  let active: Promise<void> | null = null;

  function save() {
    draftSaved.value = saveDraft(config.value, sims.value, seedSignal.value, {
      method: method.value,
      scenario: scenario.value,
      stochastic: stochastic.value,
    });
  }
  function replaceConfig(next: unknown) {
    if (JSON.stringify(next) === JSON.stringify(config.value)) return;
    history.push(config.value);
    if (history.length > 50) history.shift();
    config.value = next;
    canUndo.value = true;
    revision++;
    isCurrent.value = false;
    save();
  }
  function setConfigField(path: string, value: unknown) {
    let next = setPath(config.value, path, value);
    const estimated = getPath(next, "input_metadata.estimated_fields");
    if (Array.isArray(estimated)) {
      const canonical = path.replace(/\.(\d+)(?=\.|$)/g, "[$1]");
      next = setPath(
        next,
        "input_metadata.estimated_fields",
        estimated.filter((p) => p !== canonical),
      );
    }
    replaceConfig(next);
  }
  function removeConfigField(path: string) {
    // JSON serialization removes undefined optional values from downloads and drafts.
    replaceConfig(JSON.parse(JSON.stringify(setPath(config.value, path, undefined))));
  }
  function loadScenarioConfig(next: unknown, resetHistory = true) {
    if (resetHistory) {
      history.length = 0;
      canUndo.value = false;
      resetTarget = next;
    }
    config.value = next;
    revision++;
    isCurrent.value = false;
    save();
  }
  function loadCachedResult(result: RunResult) {
    generation++;
    completed = requested;
    active = null;
    isCurrent.value = true;
    state.value = {
      kind: "ready",
      result,
      runId: requested,
      runtimeMs: result.runtimeMs,
    };
  }
  function setSims(n: number) {
    if (sims.value === n) return;
    sims.value = n;
    revision++;
    isCurrent.value = false;
    save();
  }
  function setMethod(m: McMethod) {
    if (method.value === m) return;
    method.value = m;
    revision++;
    isCurrent.value = false;
    save();
  }
  function setScenario(s: MacroScenario) {
    if (scenario.value === s) return;
    scenario.value = s;
    revision++;
    isCurrent.value = false;
    save();
  }
  function setStochastic(v: boolean) {
    if (stochastic.value === v) return;
    stochastic.value = v;
    revision++;
    isCurrent.value = false;
    save();
  }
  function setSeed(n: number) {
    if (!Number.isSafeInteger(n) || n < 0 || n > 0xffffffff || seedSignal.value === n) return;
    seedSignal.value = n;
    revision++;
    isCurrent.value = false;
    save();
  }
  function undo() {
    if (!history.length) return;
    config.value = history.pop();
    canUndo.value = history.length > 0;
    revision++;
    isCurrent.value = false;
    save();
  }
  function reset() {
    replaceConfig(resetTarget);
  }
  async function runLoop(myGeneration: number) {
    while (completed < requested && myGeneration === generation) {
      const target = requested;
      const inputRevision = revision;
      const input = config.value;
      const count = sims.value;
      const activeMethod = method.value;
      const activeSeed = seedSignal.value;
      const activeScenario = scenario.value;
      const activeStochastic = stochastic.value;
      const t0 = performance.now();
      try {
        if (!engine.isReady()) {
          state.value = { kind: "loading" };
          await engine.bootstrap();
        }
        if (myGeneration !== generation) return;
        if (target !== requested) {
          completed = target;
          continue;
        }
        state.value = { kind: "running" };
        const opts: RunOptions = {
          simulations: count,
          method: activeMethod,
          seed: activeSeed,
          ...(activeScenario !== "mean" ? { scenario: activeScenario } : {}),
          ...(activeStochastic ? { stochastic: true } : {}),
        };
        const result =
          typeof engine.runProgressive === "function"
            ? await engine.runProgressive(input, opts, (partial) => {
                if (myGeneration === generation && target === requested) {
                  state.value = { kind: "running", partial, partialConfig: input };
                }
              })
            : await engine.run(input, opts);
        if (myGeneration !== generation) return;
        if (target === requested) {
          isCurrent.value = inputRevision === revision;
          state.value = {
            kind: "ready",
            result,
            runId: target,
            runtimeMs: Math.round(performance.now() - t0),
          };
        }
      } catch (error) {
        if (myGeneration !== generation) return;
        if (target === requested) {
          state.value = { kind: "error", message: String(error) };
          isCurrent.value = false;
        }
      }
      completed = target;
    }
  }
  function rerun() {
    requested++;
    if (!active) {
      const myGeneration = generation;
      active = runLoop(myGeneration).finally(() => {
        if (myGeneration === generation) active = null;
      });
    }
    return active;
  }
  function cancel() {
    generation++;
    completed = requested;
    active = null;
    engine.cancel?.();
    isCurrent.value = false;
    state.value = { kind: "idle" };
  }
  return {
    config,
    sims,
    method,
    scenario,
    stochastic,
    get seed() {
      return seedSignal.value;
    },
    state,
    isCurrent,
    canUndo,
    draftSaved,
    replaceConfig,
    loadScenarioConfig,
    loadCachedResult,
    setConfigField,
    removeConfigField,
    setSims,
    setMethod,
    setScenario,
    setStochastic,
    setSeed,
    undo,
    reset,
    cancel,
    rerun,
    bootstrap: rerun,
  };
}
