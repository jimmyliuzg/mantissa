import { type McMethod, type RunResult, type SolveGoalLever, engine } from "@engine";
import { useState } from "preact/hooks";
import { EngineRpcUnavailableError, hasRpcSupport, solveGoal } from "../engine/explorer-client";
import { getPath, setPath } from "../lib/config-edit";
import { fmtMoney, fmtPct } from "../lib/format";
import type { PlanStore } from "../state/plan-store";

type SweepDimension = "retirement_shift" | "spending_scale" | "stress_level" | "equity_return";

interface SweepRow {
  label: string;
  isBaseline: boolean;
  config: unknown;
  result: RunResult;
}

interface SolverOutcome {
  headline: string;
  detail: string;
  candidateConfig: unknown;
  result?: RunResult | null;
}

interface QuickShockResult {
  label: string;
  candidateConfig: unknown;
  result: RunResult;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function shiftDateYear(raw: unknown, deltaYears: number): string | undefined {
  if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return undefined;
  const year = Number(raw.slice(0, 4)) + deltaYears;
  return `${Math.max(1900, year)}${raw.slice(4)}`;
}

export function buildVariantConfig(
  baseConfig: unknown,
  dimension: SweepDimension,
  param: number,
  macroScenario: "optimistic" | "mean" | "pessimistic" = "mean",
): unknown {
  let next = clone(baseConfig);
  if (dimension === "retirement_shift") {
    const oldRetire = getPath(next, "primary.retirement_date");
    const newRetire = shiftDateYear(oldRetire, param);
    if (newRetire) {
      next = setPath(next, "primary.retirement_date", newRetire);
      // Keep primary W-2 streams aligned if their end_date matched the old retirement date.
      const streams = getPath(next, "income_streams");
      if (Array.isArray(streams)) {
        next = setPath(
          next,
          "income_streams",
          streams.map((s) => {
            if (
              s &&
              typeof s === "object" &&
              (s as Record<string, unknown>).owner !== "spouse" &&
              (s as Record<string, unknown>).end_date === oldRetire
            ) {
              return { ...(s as Record<string, unknown>), end_date: newRetire };
            }
            return s;
          }),
        );
      }
    }
  } else if (dimension === "spending_scale") {
    const expenses = getPath(next, "expenses");
    if (Array.isArray(expenses)) {
      next = setPath(
        next,
        "expenses",
        expenses.map((e) => {
          if (!e || typeof e !== "object") return e;
          const item = e as Record<string, unknown>;
          return {
            ...item,
            ...(typeof item.monthly_amount === "number"
              ? { monthly_amount: Number((item.monthly_amount * param).toFixed(2)) }
              : {}),
            ...(typeof item.one_time_amount === "number"
              ? { one_time_amount: Number((item.one_time_amount * param).toFixed(2)) }
              : {}),
          };
        }),
      );
    }
  } else if (dimension === "stress_level") {
    next = setPath(next, "stress_level", param);
  } else if (dimension === "equity_return") {
    const ratePath =
      macroScenario === "optimistic"
        ? "economic.equity_real_return_optimistic"
        : macroScenario === "pessimistic"
          ? "economic.equity_real_return_pessimistic"
          : "economic.equity_real_return";
    const defaultReturn =
      macroScenario === "optimistic" ? 0.08 : macroScenario === "pessimistic" ? 0.04 : 0.06;
    const baseReturn = Number(getPath(next, ratePath) ?? defaultReturn);
    next = setPath(next, ratePath, Number((baseReturn + param).toFixed(4)));
  }
  return next;
}

const SWEEP_SPECS: Record<
  SweepDimension,
  { title: string; points: Array<{ param: number; label: string; isBaseline?: boolean }> }
> = {
  retirement_shift: {
    title: "Primary retirement age shift",
    points: [
      { param: -4, label: "4 yrs earlier" },
      { param: -2, label: "2 yrs earlier" },
      { param: 0, label: "Current plan", isBaseline: true },
      { param: 2, label: "2 yrs later" },
      { param: 4, label: "4 yrs later" },
    ],
  },
  spending_scale: {
    title: "Total spending scale",
    points: [
      { param: 0.8, label: "80% (−20%)" },
      { param: 0.9, label: "90% (−10%)" },
      { param: 1.0, label: "100% (Current)", isBaseline: true },
      { param: 1.1, label: "110% (+10%)" },
      { param: 1.2, label: "120% (+20%)" },
    ],
  },
  stress_level: {
    title: "Discretionary spending stress pullback",
    points: [
      { param: 0, label: "0% stress", isBaseline: true },
      { param: 0.25, label: "25% stress" },
      { param: 0.5, label: "50% stress" },
      { param: 0.75, label: "75% stress" },
      { param: 1.0, label: "100% stress" },
    ],
  },
  equity_return: {
    title: "Equity real return shift",
    points: [
      { param: -0.02, label: "−2.0% real" },
      { param: -0.01, label: "−1.0% real" },
      { param: 0, label: "Current plan", isBaseline: true },
      { param: 0.01, label: "+1.0% real" },
      { param: 0.02, label: "+2.0% real" },
    ],
  },
};

function mergeConfigPatch(baseConfig: unknown, patch: Record<string, unknown>): unknown {
  const cloned = clone(baseConfig) as Record<string, unknown>;
  for (const [k, v] of Object.entries(patch)) {
    cloned[k] = v;
  }
  return cloned;
}

export interface WhatIfCache {
  dimension: SweepDimension;
  sweepSims: number;
  sweepRows: SweepRow[];
  solverGoal: SolveGoalLever;
  targetRate: number;
  solverOutcome: SolverOutcome | null;
}

export function WhatIfExplorer({
  store,
  method,
  seed,
  cache,
  onSaveAsScenario,
  canSaveScenario = false,
}: {
  store: PlanStore;
  method: McMethod;
  seed: number;
  cache?: { current: WhatIfCache | null };
  onSaveAsScenario?: (config: unknown, suggestedName: string) => void;
  canSaveScenario?: boolean;
}) {
  const [dimension, setDimension] = useState<SweepDimension>(
    cache?.current?.dimension ?? "retirement_shift",
  );
  const [sweepSims, setSweepSims] = useState(cache?.current?.sweepSims ?? 250);
  const [runningSweep, setRunningSweep] = useState(false);
  const [sweepRows, setSweepRows] = useState<SweepRow[]>(cache?.current?.sweepRows ?? []);
  const [sweepError, setSweepError] = useState("");

  const [runningShock, setRunningShock] = useState(false);
  const [quickShock, setQuickShock] = useState<QuickShockResult | null>(null);
  const [shockError, setShockError] = useState("");

  const [solverGoal, setSolverGoal] = useState<SolveGoalLever>(
    cache?.current?.solverGoal ?? "spending",
  );
  const [targetRate, setTargetRate] = useState(cache?.current?.targetRate ?? 90);
  const [runningSolver, setRunningSolver] = useState(false);
  const [solverOutcome, setSolverOutcome] = useState<SolverOutcome | null>(
    cache?.current?.solverOutcome ?? null,
  );
  const [solverError, setSolverError] = useState("");

  function syncCache(next: Partial<WhatIfCache>) {
    if (!cache) return;
    cache.current = {
      dimension,
      sweepSims,
      sweepRows,
      solverGoal,
      targetRate,
      solverOutcome,
      ...next,
    };
  }

  async function runQuickShock(
    kind: "longer_life" | "plus_return" | "minus_return" | "surprise_expense" | "plus_savings",
  ) {
    setRunningShock(true);
    setShockError("");
    setQuickShock(null);
    try {
      if (!engine.isReady()) await engine.bootstrap();
      const baseConfig = store.config.value;
      const activeScenario = store.scenario?.value ?? "mean";
      const activeStochastic = Boolean(store.stochastic?.value);
      let candidate = clone(baseConfig) as Record<string, unknown>;
      let label = "";

      if (kind === "longer_life") {
        const curAge = Number(getPath(candidate, "primary.longevity_age") ?? 92);
        candidate = setPath(
          candidate,
          "primary.longevity_age",
          Math.min(105, curAge + 5),
        ) as Record<string, unknown>;
        if (getPath(candidate, "spouse")) {
          const spAge = Number(getPath(candidate, "spouse.longevity_age") ?? 92);
          candidate = setPath(
            candidate,
            "spouse.longevity_age",
            Math.min(105, spAge + 5),
          ) as Record<string, unknown>;
        }
        label = "Live 5 yrs longer";
      } else if (kind === "plus_return") {
        candidate = buildVariantConfig(candidate, "equity_return", 0.01, activeScenario) as Record<
          string,
          unknown
        >;
        label = "+1.0% equity return";
      } else if (kind === "minus_return") {
        candidate = buildVariantConfig(candidate, "equity_return", -0.01, activeScenario) as Record<
          string,
          unknown
        >;
        label = "−1.0% equity return";
      } else if (kind === "surprise_expense") {
        const startYear = Number(getPath(candidate, "start_year") ?? new Date().getFullYear());
        const existing = Array.isArray(candidate.expenses) ? candidate.expenses : [];
        candidate = setPath(candidate, "expenses", [
          ...existing,
          {
            id: `shock_50k_${Date.now()}`,
            name: "Surprise $50k expense",
            monthly_amount: 0,
            one_time_amount: 50_000,
            start_date: `${startYear + 1}-01-01`,
            end_date: `${startYear + 1}-12-31`,
            is_discretionary: false,
          },
        ]) as Record<string, unknown>;
        label = "$50k surprise expense";
      } else {
        const existing = Array.isArray(candidate.accounts) ? candidate.accounts : [];
        if (existing.length > 0) {
          candidate = setPath(
            candidate,
            "accounts",
            existing.map((a, idx) => {
              if (idx !== 0 || !a || typeof a !== "object") return a;
              const rec = a as Record<string, unknown>;
              return {
                ...rec,
                annual_contribution: Number(rec.annual_contribution ?? 0) + 5_000,
              };
            }),
          ) as Record<string, unknown>;
        }
        label = "+$5k/yr savings boost";
      }

      const res = await engine.run(candidate, {
        simulations: sweepSims,
        method,
        seed,
        ...(activeScenario !== "mean" ? { scenario: activeScenario } : {}),
        ...(activeStochastic ? { stochastic: true } : {}),
      });
      setQuickShock({ label, candidateConfig: candidate, result: res });
    } catch (e) {
      setShockError(e instanceof Error ? e.message : String(e));
    } finally {
      setRunningShock(false);
    }
  }

  async function runSweep() {
    setRunningSweep(true);
    setSweepError("");
    setSweepRows([]);
    try {
      if (!engine.isReady()) await engine.bootstrap();
      const baseConfig = store.config.value;
      const spec = SWEEP_SPECS[dimension];
      const activeScenario = store.scenario?.value ?? "mean";
      const activeStochastic = Boolean(store.stochastic?.value);
      const opts = {
        simulations: sweepSims,
        method,
        seed,
        ...(activeScenario !== "mean" ? { scenario: activeScenario } : {}),
        ...(activeStochastic ? { stochastic: true } : {}),
      };
      const tasks = spec.points.map((pt) => ({
        pt,
        variant: buildVariantConfig(baseConfig, dimension, pt.param, activeScenario),
      }));
      const slots: Array<SweepRow | undefined> = new Array(tasks.length);
      let aborted = false;
      try {
        const rows = await Promise.all(
          tasks.map(async ({ pt, variant }, index) => {
            const res = await engine.run(variant, opts);
            const row: SweepRow = {
              label: pt.label,
              isBaseline: Boolean(pt.isBaseline),
              config: variant,
              result: res,
            };
            if (!aborted) {
              slots[index] = row;
              setSweepRows(slots.filter((r): r is SweepRow => r !== undefined));
            }
            return row;
          }),
        );
        setSweepRows(rows);
        syncCache({ sweepRows: rows });
      } catch (err) {
        aborted = true;
        setSweepRows([]);
        syncCache({ sweepRows: [] });
        throw err;
      }
    } catch (e) {
      setSweepError(e instanceof Error ? e.message : String(e));
    } finally {
      setRunningSweep(false);
    }
  }

  async function runGoalSolver() {
    setRunningSolver(true);
    setSolverError("");
    setSolverOutcome(null);
    try {
      const baseConfig = store.config.value;
      const target = Math.max(0.5, Math.min(1, targetRate / 100));

      if (hasRpcSupport()) {
        try {
          const rpcRes = await solveGoal(baseConfig, {
            lever: solverGoal,
            target_success: target,
            simulations: sweepSims,
            method,
            seed,
          });
          const candidateConfig = mergeConfigPatch(baseConfig, rpcRes.candidate_config_patch ?? {});
          const medianNw = Number(
            rpcRes.candidate_summary?.median_final_nw ??
              rpcRes.candidate_summary?.medianFinalNetWorth ??
              0,
          );
          const out: SolverOutcome = {
            headline: rpcRes.message,
            detail: `Baseline ${fmtPct(rpcRes.baseline_success_rate)} → Solved ${fmtPct(rpcRes.actual_success_rate)} (${rpcRes.iterations} iterations${medianNw > 0 ? `, median final NW ${fmtMoney(medianNw)}` : ""}).`,
            candidateConfig,
            result: null,
          };
          if (!rpcRes.converged && rpcRes.lever === "savings") {
            setSolverError(rpcRes.message);
          } else {
            setSolverOutcome(out);
            syncCache({ solverOutcome: out });
          }
          return;
        } catch (err) {
          if (!(err instanceof EngineRpcUnavailableError)) throw err;
        }
      }

      if (solverGoal === "savings") {
        setSolverError("Savings rate solver requires the full Python engine worker.");
        return;
      }

      if (!engine.isReady()) await engine.bootstrap();
      const activeScenario = store.scenario?.value ?? "mean";
      const activeStochastic = Boolean(store.stochastic?.value);
      const evaluate = async (cfg: unknown) => {
        const res = await engine.run(cfg, {
          simulations: sweepSims,
          method,
          seed,
          ...(activeScenario !== "mean" ? { scenario: activeScenario } : {}),
          ...(activeStochastic ? { stochastic: true } : {}),
        });
        const rate = res.outcomes?.adjusted_spending_met_rate ?? res.kpis.successRate;
        return { res, rate };
      };

      if (solverGoal === "spending") {
        let lo = 0.5;
        let hi = 2.0;
        let bestCfg = baseConfig;
        let bestRes: RunResult | null = null;
        let bestScale = 1.0;

        for (let iter = 0; iter < 6; iter++) {
          const mid = Number(((lo + hi) / 2).toFixed(3));
          const cfg = buildVariantConfig(baseConfig, "spending_scale", mid);
          const { res, rate } = await evaluate(cfg);
          if (rate >= target) {
            bestCfg = cfg;
            bestRes = res;
            bestScale = mid;
            lo = mid;
          } else {
            hi = mid;
          }
        }
        if (!bestRes) {
          const cfg = buildVariantConfig(baseConfig, "spending_scale", 0.5);
          const { res } = await evaluate(cfg);
          const out = {
            headline: `Even at 50% of current spending, adjusted funding is ${fmtPct(res.outcomes?.adjusted_spending_met_rate ?? res.kpis.successRate)}`,
            detail: `Target was ${fmtPct(target)} across ${sweepSims} ${method} runs (seed ${seed}).`,
            candidateConfig: cfg,
            result: res,
          };
          setSolverOutcome(out);
          syncCache({ solverOutcome: out });
        } else {
          const out = {
            headline: `Up to ${Math.round(bestScale * 100)}% of current spending meets ${fmtPct(target)} adjusted funding`,
            detail: `Achieved ${fmtPct(bestRes.outcomes?.adjusted_spending_met_rate ?? bestRes.kpis.successRate)} funded · Median final net worth ${fmtMoney(bestRes.kpis.medianFinalNetWorth)} (${sweepSims} ${method} runs, seed ${seed}).`,
            candidateConfig: bestCfg,
            result: bestRes,
          };
          setSolverOutcome(out);
          syncCache({ solverOutcome: out });
        }
      } else {
        let lo = -10;
        let hi = 10;
        let bestShift: number | null = null;
        let bestCfg: unknown = baseConfig;
        let bestRes: RunResult | null = null;

        while (lo <= hi) {
          const mid = Math.floor((lo + hi) / 2);
          const cfg = buildVariantConfig(baseConfig, "retirement_shift", mid);
          const { res, rate } = await evaluate(cfg);
          if (rate >= target) {
            bestShift = mid;
            bestCfg = cfg;
            bestRes = res;
            hi = mid - 1;
          } else {
            lo = mid + 1;
          }
        }
        if (bestShift === null || !bestRes) {
          setSolverError(
            `No retirement date within ±10 years reached ${fmtPct(target)} adjusted budget funding.`,
          );
        } else {
          const newDate = String(getPath(bestCfg, "primary.retirement_date") ?? "");
          const shiftText =
            bestShift === 0
              ? "your current retirement date"
              : bestShift < 0
                ? `${Math.abs(bestShift)} year(s) earlier (${newDate.slice(0, 4)})`
                : `${bestShift} year(s) later (${newDate.slice(0, 4)})`;
          const out = {
            headline: `Earliest qualifying retirement: ${shiftText}`,
            detail: `Achieved ${fmtPct(bestRes.outcomes?.adjusted_spending_met_rate ?? bestRes.kpis.successRate)} adjusted budget funded · Median final net worth ${fmtMoney(bestRes.kpis.medianFinalNetWorth)}.`,
            candidateConfig: bestCfg,
            result: bestRes,
          };
          setSolverOutcome(out);
          syncCache({ solverOutcome: out });
        }
      }
    } catch (e) {
      setSolverError(e instanceof Error ? e.message : String(e));
    } finally {
      setRunningSolver(false);
    }
  }

  return (
    <>
      <section class="panel" aria-label="Quick shock presets">
        <h2>Instant 1-click plan shocks</h2>
        <p class="muted small">
          Test common longevity, return, surprise-expense, or savings shifts in a single click.
        </p>
        <div class="plan-toolbar__group">
          <button
            type="button"
            class="btn btn--sm"
            disabled={runningShock || runningSweep || runningSolver}
            onClick={() => void runQuickShock("longer_life")}
          >
            Live 5 yrs longer
          </button>
          <button
            type="button"
            class="btn btn--sm"
            disabled={runningShock || runningSweep || runningSolver}
            onClick={() => void runQuickShock("plus_return")}
          >
            +1% equity return
          </button>
          <button
            type="button"
            class="btn btn--sm"
            disabled={runningShock || runningSweep || runningSolver}
            onClick={() => void runQuickShock("minus_return")}
          >
            −1% equity return
          </button>
          <button
            type="button"
            class="btn btn--sm"
            disabled={runningShock || runningSweep || runningSolver}
            onClick={() => void runQuickShock("surprise_expense")}
          >
            $50k surprise expense
          </button>
          <button
            type="button"
            class="btn btn--sm"
            disabled={runningShock || runningSweep || runningSolver}
            onClick={() => void runQuickShock("plus_savings")}
          >
            +$5k/yr savings
          </button>
        </div>
        {shockError && (
          <p class="error small" role="alert">
            {shockError}
          </p>
        )}
        {quickShock && (
          <div class="solver-result" style={{ marginTop: "10px" }}>
            <strong>{quickShock.label}</strong>
            <p class="small" style={{ margin: "4px 0 8px" }}>
              Adjusted funded:{" "}
              {fmtPct(
                quickShock.result.outcomes?.adjusted_spending_met_rate ??
                  quickShock.result.kpis.successRate,
              )}{" "}
              · Median final NW: {fmtMoney(quickShock.result.kpis.medianFinalNetWorth)}
            </p>
            <div class="plan-toolbar__group">
              <button
                type="button"
                class="btn btn--sm btn--primary"
                onClick={() => store.replaceConfig(quickShock.candidateConfig)}
              >
                Apply shock to plan
              </button>
              {onSaveAsScenario && (
                <button
                  type="button"
                  class="btn btn--sm btn--ghost"
                  disabled={!canSaveScenario}
                  onClick={() => onSaveAsScenario(quickShock.candidateConfig, quickShock.label)}
                >
                  Save as scenario
                </button>
              )}
            </div>
          </div>
        )}
      </section>

      <section class="panel" aria-label="Sensitivity sweep">
        <h2>Sensitivity sweep</h2>
        <p class="muted small">
          Vary one lever across 5 points using the same {method} model and replay seed ({seed}) so
          changes are directly comparable.
        </p>
        <div class="whatif-controls">
          <label>
            Parameter to vary
            <select
              value={dimension}
              onChange={(e) => {
                const next = e.currentTarget.value as SweepDimension;
                setDimension(next);
                syncCache({ dimension: next });
              }}
            >
              <option value="retirement_shift">Primary retirement timing (±4 yrs)</option>
              <option value="spending_scale">Annual spending (80% – 120%)</option>
              <option value="stress_level">Discretionary stress pullback (0% – 100%)</option>
              <option value="equity_return">Equity real return (±2%)</option>
            </select>
          </label>
          <label>
            Simulations per point
            <select
              value={String(sweepSims)}
              onChange={(e) => setSweepSims(Number(e.currentTarget.value))}
            >
              <option value="100">100 · quickest</option>
              <option value="250">250 · balanced</option>
              <option value="500">500 · detailed</option>
            </select>
          </label>
          <button
            type="button"
            class="btn btn--primary"
            disabled={runningSweep || runningSolver}
            onClick={() => void runSweep()}
          >
            {runningSweep ? "Running sweep…" : "Run 5-point sweep"}
          </button>
        </div>

        {sweepError && (
          <p class="error small" role="alert">
            {sweepError}
          </p>
        )}

        {sweepRows.length > 0 && (
          <div class="table-wrap">
            <table class="review-data-table">
              <thead>
                <tr>
                  <th>{SWEEP_SPECS[dimension].title}</th>
                  <th class="num-col">Planned met</th>
                  <th class="num-col">Adjusted funded</th>
                  <th class="num-col">Access met</th>
                  <th class="num-col">Median final NW</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {sweepRows.map((row) => (
                  <tr key={row.label}>
                    <th>
                      {row.label} {row.isBaseline && <span class="pill">Current</span>}
                    </th>
                    <td class="num-col">
                      {row.result.outcomes
                        ? fmtPct(row.result.outcomes.planned_spending_met_rate)
                        : fmtPct(row.result.kpis.successRate)}
                    </td>
                    <td class="num-col">
                      {row.result.outcomes
                        ? fmtPct(row.result.outcomes.adjusted_spending_met_rate)
                        : "—"}
                    </td>
                    <td class="num-col">
                      {row.result.outcomes?.account_access_met_rate == null
                        ? "Unassessed"
                        : fmtPct(row.result.outcomes.account_access_met_rate)}
                    </td>
                    <td class="num-col">{fmtMoney(row.result.kpis.medianFinalNetWorth)}</td>
                    <td>
                      {!row.isBaseline && (
                        <div class="plan-toolbar__group">
                          <button
                            type="button"
                            class="btn btn--sm"
                            onClick={() => store.replaceConfig(row.config)}
                          >
                            Apply to plan
                          </button>
                          {onSaveAsScenario && (
                            <button
                              type="button"
                              class="btn btn--sm btn--ghost"
                              disabled={!canSaveScenario}
                              title={
                                canSaveScenario
                                  ? "Save this variation as a separate scenario for side-by-side comparison"
                                  : "Maximum scenarios reached — delete one in Scenario Manager first"
                              }
                              onClick={() =>
                                onSaveAsScenario(
                                  row.config,
                                  `${SWEEP_SPECS[dimension].title}: ${row.label}`,
                                )
                              }
                            >
                              Save as scenario
                            </button>
                          )}
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section class="panel" aria-label="Goal solver">
        <h2>Goal solver</h2>
        <p class="muted small">
          Search for the highest sustainable spending scale, earliest qualifying primary retirement
          year, or required pre-retirement savings rate that meets a target funding rate.
        </p>
        <div class="whatif-controls">
          <label>
            Solve for
            <select
              value={solverGoal}
              onChange={(e) => setSolverGoal(e.currentTarget.value as SolveGoalLever)}
            >
              <option value="spending">Maximum sustainable spending scale</option>
              <option value="retirement">Earliest primary retirement year</option>
              <option value="savings">Required pre-retirement savings rate</option>
            </select>
          </label>
          <label>
            Target adjusted funding (%)
            <input
              type="number"
              min={50}
              max={100}
              step={5}
              value={targetRate}
              onChange={(e) => setTargetRate(Number(e.currentTarget.value))}
            />
          </label>
          <button
            type="button"
            class="btn btn--primary"
            disabled={runningSolver || runningSweep}
            onClick={() => void runGoalSolver()}
          >
            {runningSolver ? "Solving…" : "Solve goal"}
          </button>
        </div>

        {solverError && (
          <p class="error small" role="alert">
            {solverError}
          </p>
        )}

        {solverOutcome && (
          <div class="solver-result">
            <strong>{solverOutcome.headline}</strong>
            <p class="small" style={{ margin: "4px 0 8px" }}>
              {solverOutcome.detail}
            </p>
            <div class="plan-toolbar__group">
              <button
                type="button"
                class="btn btn--sm btn--primary"
                onClick={() => store.replaceConfig(solverOutcome.candidateConfig)}
              >
                Apply solved plan
              </button>
              {onSaveAsScenario && (
                <button
                  type="button"
                  class="btn btn--sm"
                  disabled={!canSaveScenario}
                  title={
                    canSaveScenario
                      ? "Save solved plan as a separate scenario"
                      : "Maximum scenarios reached"
                  }
                  onClick={() =>
                    onSaveAsScenario(
                      solverOutcome.candidateConfig,
                      `Solved (${solverGoal}, ${targetRate}%)`,
                    )
                  }
                >
                  Save as scenario
                </button>
              )}
            </div>
          </div>
        )}
      </section>
    </>
  );
}
