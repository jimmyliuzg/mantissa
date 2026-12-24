import { type CashFlowRow, type McMethod, type RunResult, engine } from "@engine";
import { useMemo, useState } from "preact/hooks";
import { getPath, setPath } from "../lib/config-edit";
import { fmtMoney, fmtPct } from "../lib/format";
import { items } from "../lib/guided-editor";
import type { PlanStore } from "../state/plan-store";

export type RothStrategy = "fill_12" | "fill_22" | "fill_24" | "cap_irmaa" | "fixed";

export interface PlannedConversionYear {
  year: number;
  age: number;
  filingStatus: string;
  projectedOrdinary: number;
  targetCeiling: number;
  conversionAmount: number;
}

// 2025 federal taxable-income bracket tops + standard deduction (nominal base).
const STD_DEDUCTION_2025 = { mfj: 30_000, single: 15_000 };
const BRACKET_TOP_2025 = {
  fill_12: { mfj: 96_950, single: 48_475 },
  fill_22: { mfj: 206_700, single: 103_350 },
  fill_24: { mfj: 394_600, single: 197_300 },
} as const;
const IRMAA_TIER1_2025 = { mfj: 212_000, single: 106_000 };

export function buildRothSchedule(params: {
  rows: CashFlowRow[];
  strategy: RothStrategy;
  startYear: number;
  endYear: number;
  fixedAmount: number;
  maxAnnualCap: number;
  inflationRate: number;
}): PlannedConversionYear[] {
  const { rows, strategy, startYear, endYear, fixedAmount, maxAnnualCap, inflationRate } = params;
  const plan: PlannedConversionYear[] = [];
  let remainingPreTax =
    rows.find((r) => r.year >= startYear)?.balancesByTreatment?.preTax ?? Number.POSITIVE_INFINITY;

  for (const row of rows) {
    if (row.year < startYear || row.year > endYear) continue;
    const isMfj = (row.filingStatus ?? (row.spouseAge !== null ? "mfj" : "single"))
      .toLowerCase()
      .startsWith("m");
    const statusKey = isMfj ? "mfj" : "single";
    const scale = (1 + Math.max(0, inflationRate)) ** Math.max(0, row.year - 2025);
    const ordinary = Math.max(0, row.ordinaryIncomeNominal ?? row.income);

    let targetCeiling = 0;
    let amount = 0;

    if (strategy === "fixed") {
      amount = Math.max(0, fixedAmount);
      targetCeiling = ordinary + amount;
    } else if (strategy === "cap_irmaa") {
      // Leave a $1,000 safety buffer under IRMAA Tier 1 MAGI cliff
      targetCeiling = Math.max(0, IRMAA_TIER1_2025[statusKey] * scale - 1_000);
      const magi = Math.max(ordinary, row.magiNominal ?? ordinary);
      amount = Math.max(0, targetCeiling - magi);
    } else {
      targetCeiling =
        (STD_DEDUCTION_2025[statusKey] + BRACKET_TOP_2025[strategy][statusKey]) * scale;
      amount = Math.max(0, targetCeiling - ordinary);
    }

    if (maxAnnualCap > 0) amount = Math.min(amount, maxAnnualCap);
    if (Number.isFinite(remainingPreTax)) {
      amount = Math.min(amount, Math.max(0, remainingPreTax));
      remainingPreTax = Math.max(0, remainingPreTax - amount);
    }
    amount = Math.round(amount / 100) * 100;

    plan.push({
      year: row.year,
      age: row.primaryAge,
      filingStatus: statusKey.toUpperCase(),
      projectedOrdinary: ordinary,
      targetCeiling,
      conversionAmount: amount,
    });
  }
  return plan;
}

export function applyRothScheduleToConfig(
  baseConfig: unknown,
  schedule: PlannedConversionYear[],
  sourceAccountId: string,
  targetAccountId: string,
  strategyLabel: string,
): unknown {
  const cloned = JSON.parse(JSON.stringify(baseConfig));
  const conversions = schedule
    .filter((item) => item.conversionAmount > 0)
    .map((item) => ({
      id: `roth_exp_${item.year}`,
      name: `${strategyLabel} (${item.year})`,
      source_account: sourceAccountId,
      target_account: targetAccountId,
      start_date: `${item.year}-01-01`,
      end_date: `${item.year}-12-31`,
      annual_amount: item.conversionAmount,
    }));
  return setPath(cloned, "roth_conversions", conversions);
}

const STRATEGY_LABELS: Record<RothStrategy, string> = {
  fill_12: "Fill 12% federal bracket",
  fill_22: "Fill 22% federal bracket",
  fill_24: "Fill 24% federal bracket",
  cap_irmaa: "Cap below IRMAA Tier 1 cliff",
  fixed: "Fixed annual conversion",
};

export interface RothExplorerCache {
  strategy: RothStrategy;
  startYear: number;
  endYear: number;
  fixedAmount: number;
  maxAnnualCap: number;
  evalSims: number;
  comparison: {
    noConv: RunResult;
    withConv: RunResult;
    candidateConfig: unknown;
  } | null;
}

export function RothConversionExplorer({
  store,
  rows,
  method,
  seed,
  current = true,
  cache,
  onSaveAsScenario,
  canSaveScenario = false,
}: {
  store: PlanStore;
  rows: CashFlowRow[];
  method: McMethod;
  seed: number;
  current?: boolean;
  cache?: { current: RothExplorerCache | null };
  onSaveAsScenario?: (config: unknown, suggestedName: string) => void;
  canSaveScenario?: boolean;
}) {
  const config = store.config.value;
  const accounts = items(config, "accounts");
  const preTaxAccounts = accounts.filter(
    (a) => a.tax_treatment === "pre_tax" || ["401k", "trad_ira"].includes(String(a.type)),
  );
  const rothAccounts = accounts.filter(
    (a) => a.tax_treatment === "roth" || ["roth_ira", "roth_401k"].includes(String(a.type)),
  );

  const retirementYear = Number(
    String(getPath(config, "primary.retirement_date") ?? "").slice(0, 4),
  );
  const defaultStart =
    rows.find((r) => r.year >= (Number.isFinite(retirementYear) ? retirementYear : 0))?.year ??
    rows[0]?.year ??
    new Date().getFullYear() + 1;
  const rmdRow = rows.find((r) => r.primaryAge >= 73);
  const defaultEnd = Math.max(defaultStart, rmdRow ? rmdRow.year - 1 : defaultStart + 7);

  const [strategy, setStrategy] = useState<RothStrategy>(cache?.current?.strategy ?? "fill_22");
  const [startYear, setStartYear] = useState(cache?.current?.startYear ?? defaultStart);
  const [endYear, setEndYear] = useState(cache?.current?.endYear ?? defaultEnd);
  const [fixedAmount, setFixedAmount] = useState(cache?.current?.fixedAmount ?? 50_000);
  const [maxAnnualCap, setMaxAnnualCap] = useState(cache?.current?.maxAnnualCap ?? 150_000);
  const [sourceId, setSourceId] = useState(String(preTaxAccounts[0]?.id ?? ""));
  const [targetId, setTargetId] = useState(String(rothAccounts[0]?.id ?? ""));
  const [evalSims, setEvalSims] = useState(cache?.current?.evalSims ?? 250);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const [comparison, setComparison] = useState<{
    noConv: RunResult;
    withConv: RunResult;
    candidateConfig: unknown;
  } | null>(cache?.current?.comparison ?? null);

  const inflationRate = Number(getPath(config, "economic.inflation") ?? 0.025);

  const schedule = useMemo(
    () =>
      buildRothSchedule({
        rows,
        strategy,
        startYear,
        endYear,
        fixedAmount,
        maxAnnualCap,
        inflationRate,
      }),
    [rows, strategy, startYear, endYear, fixedAmount, maxAnnualCap, inflationRate],
  );

  const totalConverted = schedule.reduce((sum, item) => sum + item.conversionAmount, 0);
  const activeYears = schedule.filter((item) => item.conversionAmount > 0).length;

  const canEvaluate = preTaxAccounts.length > 0 && rothAccounts.length > 0 && activeYears > 0;

  async function runComparison() {
    if (!canEvaluate) return;
    setRunning(true);
    setError("");
    try {
      if (!engine.isReady()) await engine.bootstrap();
      const effectiveSource = sourceId || String(preTaxAccounts[0]?.id ?? "");
      const effectiveTarget = targetId || String(rothAccounts[0]?.id ?? "");
      const noConvConfig = setPath(JSON.parse(JSON.stringify(config)), "roth_conversions", []);
      const withConvConfig = applyRothScheduleToConfig(
        config,
        schedule,
        effectiveSource,
        effectiveTarget,
        STRATEGY_LABELS[strategy],
      );
      const activeScenario = store.scenario?.value ?? "mean";
      const activeStochastic = Boolean(store.stochastic?.value);
      const opts = {
        simulations: evalSims,
        method,
        seed,
        ...(activeScenario !== "mean" ? { scenario: activeScenario } : {}),
        ...(activeStochastic ? { stochastic: true } : {}),
      };
      const [noConv, withConv] = await Promise.all([
        engine.run(noConvConfig, opts),
        engine.run(withConvConfig, opts),
      ]);
      const nextComp = { noConv, withConv, candidateConfig: withConvConfig };
      setComparison(nextComp);
      if (cache) {
        cache.current = {
          strategy,
          startYear,
          endYear,
          fixedAmount,
          maxAnnualCap,
          evalSims,
          comparison: nextComp,
        };
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(false);
    }
  }

  return (
    <section class="panel" aria-label="Roth conversion explorer">
      <h2>Roth conversion explorer</h2>
      <p class="muted small">
        Size multi-year pre-tax-to-Roth conversions to fill a target federal bracket or stay below
        the Medicare IRMAA Tier 1 cliff, then test lifetime tax and net-worth impact with the full
        engine.
      </p>

      {!current && (
        <output class="coverage-notice">
          Your active plan changed and is recalculating. Wait for the projection to finish before
          evaluating conversions.
        </output>
      )}

      {(preTaxAccounts.length === 0 || rothAccounts.length === 0) && (
        <output class="coverage-notice">
          Add at least one pre-tax account (401(k) or Traditional IRA) and one Roth account in the
          plan editor to test Roth conversions.
        </output>
      )}

      <div class="whatif-controls">
        <label>
          Conversion strategy
          <select
            value={strategy}
            onChange={(e) => setStrategy(e.currentTarget.value as RothStrategy)}
          >
            {Object.entries(STRATEGY_LABELS).map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Start year
          <input
            type="number"
            min={rows[0]?.year ?? 2025}
            max={rows[rows.length - 1]?.year ?? 2100}
            value={startYear}
            onChange={(e) => setStartYear(Number(e.currentTarget.value))}
          />
        </label>
        <label>
          End year
          <input
            type="number"
            min={startYear}
            max={rows[rows.length - 1]?.year ?? 2100}
            value={endYear}
            onChange={(e) => setEndYear(Number(e.currentTarget.value))}
          />
        </label>
        {strategy === "fixed" ? (
          <label>
            Annual conversion ($)
            <input
              type="number"
              min={0}
              step={5000}
              value={fixedAmount}
              onChange={(e) => setFixedAmount(Number(e.currentTarget.value))}
            />
          </label>
        ) : (
          <label>
            Annual cap ($ · 0 = no cap)
            <input
              type="number"
              min={0}
              step={10000}
              value={maxAnnualCap}
              onChange={(e) => setMaxAnnualCap(Number(e.currentTarget.value))}
            />
          </label>
        )}
        {preTaxAccounts.length > 0 && (
          <label>
            Source pre-tax account
            <select value={sourceId} onChange={(e) => setSourceId(e.currentTarget.value)}>
              {preTaxAccounts.map((a) => (
                <option key={String(a.id)} value={String(a.id)}>
                  {String(a.name ?? a.id)}
                </option>
              ))}
            </select>
          </label>
        )}
        {rothAccounts.length > 0 && (
          <label>
            Target Roth account
            <select value={targetId} onChange={(e) => setTargetId(e.currentTarget.value)}>
              {rothAccounts.map((a) => (
                <option key={String(a.id)} value={String(a.id)}>
                  {String(a.name ?? a.id)}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          Simulations
          <select
            value={String(evalSims)}
            onChange={(e) => setEvalSims(Number(e.currentTarget.value))}
          >
            <option value="100">100 · quick</option>
            <option value="250">250 · balanced</option>
            <option value="500">500 · thorough</option>
          </select>
        </label>
        <button
          type="button"
          class="btn btn--primary"
          disabled={!canEvaluate || running || !current}
          onClick={() => void runComparison()}
        >
          {running ? "Evaluating ladder…" : "Compare with no conversions"}
        </button>
      </div>

      <p class="small">
        Proposed schedule: <strong>{fmtMoney(totalConverted)}</strong> converted across{" "}
        <strong>{activeYears}</strong> active year{activeYears === 1 ? "" : "s"} ({startYear}–
        {endYear}).
      </p>

      {error && (
        <p class="error small" role="alert">
          {error}
        </p>
      )}

      {comparison && (
        <div class="solver-result">
          <div class="table-wrap">
            <table class="review-data-table">
              <thead>
                <tr>
                  <th>
                    Outcome ({evalSims} {method} runs · seed {seed})
                  </th>
                  <th class="num-col">No conversions</th>
                  <th class="num-col">Proposed ladder</th>
                  <th class="num-col">Delta</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th>Median lifetime taxes</th>
                  <td class="num-col">{fmtMoney(comparison.noConv.kpis.medianLifetimeTaxes)}</td>
                  <td class="num-col">{fmtMoney(comparison.withConv.kpis.medianLifetimeTaxes)}</td>
                  <td class="num-col">
                    {fmtMoney(
                      comparison.withConv.kpis.medianLifetimeTaxes -
                        comparison.noConv.kpis.medianLifetimeTaxes,
                    )}
                  </td>
                </tr>
                <tr>
                  <th>Median final net worth</th>
                  <td class="num-col">{fmtMoney(comparison.noConv.kpis.medianFinalNetWorth)}</td>
                  <td class="num-col">{fmtMoney(comparison.withConv.kpis.medianFinalNetWorth)}</td>
                  <td class="num-col">
                    {fmtMoney(
                      comparison.withConv.kpis.medianFinalNetWorth -
                        comparison.noConv.kpis.medianFinalNetWorth,
                    )}
                  </td>
                </tr>
                <tr>
                  <th>P10 final net worth</th>
                  <td class="num-col">{fmtMoney(comparison.noConv.kpis.p10FinalNetWorth)}</td>
                  <td class="num-col">{fmtMoney(comparison.withConv.kpis.p10FinalNetWorth)}</td>
                  <td class="num-col">
                    {fmtMoney(
                      comparison.withConv.kpis.p10FinalNetWorth -
                        comparison.noConv.kpis.p10FinalNetWorth,
                    )}
                  </td>
                </tr>
                <tr>
                  <th>Adjusted budget funded</th>
                  <td class="num-col">
                    {fmtPct(
                      comparison.noConv.outcomes?.adjusted_spending_met_rate ??
                        comparison.noConv.kpis.successRate,
                    )}
                  </td>
                  <td class="num-col">
                    {fmtPct(
                      comparison.withConv.outcomes?.adjusted_spending_met_rate ??
                        comparison.withConv.kpis.successRate,
                    )}
                  </td>
                  <td class="num-col">
                    {(
                      ((comparison.withConv.outcomes?.adjusted_spending_met_rate ??
                        comparison.withConv.kpis.successRate) -
                        (comparison.noConv.outcomes?.adjusted_spending_met_rate ??
                          comparison.noConv.kpis.successRate)) *
                      100
                    ).toFixed(1)}{" "}
                    pp
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <div class="plan-toolbar__group" style={{ marginTop: "10px" }}>
            <button
              type="button"
              class="btn btn--sm btn--primary"
              onClick={() => store.replaceConfig(comparison.candidateConfig)}
            >
              Apply Roth schedule to plan
            </button>
            {onSaveAsScenario && (
              <button
                type="button"
                class="btn btn--sm"
                disabled={!canSaveScenario}
                title={
                  canSaveScenario
                    ? "Save this Roth conversion ladder as a new scenario"
                    : "Maximum scenarios reached"
                }
                onClick={() =>
                  onSaveAsScenario(comparison.candidateConfig, `Roth: ${STRATEGY_LABELS[strategy]}`)
                }
              >
                Save as scenario
              </button>
            )}
          </div>
        </div>
      )}

      {schedule.length > 0 && (
        <details style={{ marginTop: "12px" }}>
          <summary>Preview annual conversion schedule ({schedule.length} years)</summary>
          <div class="table-wrap" style={{ marginTop: "8px" }}>
            <table class="review-data-table">
              <thead>
                <tr>
                  <th>Year</th>
                  <th>Age</th>
                  <th>Filing</th>
                  <th class="num-col">Projected ordinary</th>
                  <th class="num-col">Target ceiling</th>
                  <th class="num-col">Suggested conversion</th>
                </tr>
              </thead>
              <tbody>
                {schedule.map((item) => (
                  <tr key={item.year}>
                    <th>{item.year}</th>
                    <td>{item.age}</td>
                    <td>{item.filingStatus}</td>
                    <td class="num-col">{fmtMoney(item.projectedOrdinary)}</td>
                    <td class="num-col">{fmtMoney(item.targetCeiling)}</td>
                    <td class="num-col">{fmtMoney(item.conversionAmount)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </section>
  );
}
