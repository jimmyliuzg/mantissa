import {
  type CashFlowRow,
  type McMethod,
  type RothOptimizeObjective,
  type RothOptimizeResult,
  type RothTaxSource,
  type RunResult,
  engine,
} from "@engine";
import { useMemo, useState } from "preact/hooks";
import { EngineRpcUnavailableError, hasRpcSupport, optimizeRoth } from "../engine/explorer-client";
import { setPath } from "../lib/config-edit";
import { fmtMoney, fmtPct } from "../lib/format";
import { items } from "../lib/guided-editor";
import type { PlanStore } from "../state/plan-store";

export interface PlannedConversionYear {
  year: number;
  age: number;
  filingStatus: string;
  projectedOrdinary: number;
  targetCeiling: number;
  conversionAmount: number;
  withholdingRate?: number;
  estimatedMarginalRate?: number;
}

export function applyRothScheduleToConfig(
  baseConfig: unknown,
  schedule: PlannedConversionYear[],
  sourceAccountId: string,
  targetAccountId: string,
  strategyLabel: string,
  rawConfigConversions?: Array<Record<string, unknown>>,
): unknown {
  const cloned = JSON.parse(JSON.stringify(baseConfig)) as unknown;
  if (rawConfigConversions && rawConfigConversions.length > 0) {
    return setPath(cloned, "roth_conversions", rawConfigConversions);
  }
  const conversions = schedule
    .filter((item) => item.conversionAmount > 0)
    .map((item, idx) => ({
      id: `roth_explorer_${item.year}_${idx + 1}`,
      name: `${strategyLabel} (${item.year})`,
      source_account: sourceAccountId,
      target_account: targetAccountId,
      start_date: `${item.year}-01-01`,
      end_date: `${item.year}-12-31`,
      annual_amount: item.conversionAmount,
      ...(item.withholdingRate && item.withholdingRate > 0
        ? { withholding_rate: item.withholdingRate }
        : {}),
    }));
  return setPath(cloned, "roth_conversions", conversions);
}

const OBJECTIVE_LABELS: Record<RothOptimizeObjective, string> = {
  highest_estate: "Maximize after-estate net worth",
  lowest_taxes: "Minimize lifetime taxes + IRMAA",
  fill_bracket: "Fill target federal tax bracket",
  irmaa_limit: "Stay under Medicare IRMAA tier",
};

const BRACKET_OPTIONS = [
  { value: 0.1, label: "10% bracket" },
  { value: 0.12, label: "12% bracket" },
  { value: 0.22, label: "22% bracket" },
  { value: 0.24, label: "24% bracket" },
  { value: 0.32, label: "32% bracket" },
  { value: 0.35, label: "35% bracket" },
];

type ComparisonMetric = "rmd" | "tax_rate" | "irmaa" | "balances" | "net_worth";

export interface RothExplorerCache {
  objective: RothOptimizeObjective;
  targetBracket: number;
  irmaaTier: number;
  taxSource: RothTaxSource;
  startYear: number;
  endYear: number;
  maxAnnualCap: number;
  evalSims: number;
  rpcResult: RothOptimizeResult | null;
  mcComparison: {
    noConv: RunResult;
    withConv: RunResult;
    candidateConfig: unknown;
  } | null;
}

const PRE_TAX_TYPES = new Set(["401k", "trad_401k", "trad_ira", "traditional_ira", "403b", "457b"]);
const ROTH_TYPES = new Set(["roth_ira", "roth_401k", "roth_403b", "roth_457b"]);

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
    (a) => a.tax_treatment === "pre_tax" || PRE_TAX_TYPES.has(String(a.type)),
  );
  const rothAccounts = accounts.filter(
    (a) => a.tax_treatment === "roth" || ROTH_TYPES.has(String(a.type)),
  );

  const firstYear = rows[0]?.year ?? new Date().getFullYear();
  const rmdStartYear =
    rows.find((r) => r.primaryAge >= 73)?.year ?? rows.at(-1)?.year ?? firstYear + 15;
  const defaultStart = rows.find((r) => r.rmdTotal === 0 || r.primaryAge < 73)?.year ?? firstYear;
  const defaultEnd = Math.max(defaultStart, Math.min(rmdStartYear - 1, firstYear + 15));

  const [objective, setObjective] = useState<RothOptimizeObjective>(
    cache?.current?.objective ?? "fill_bracket",
  );
  const [targetBracket, setTargetBracket] = useState(cache?.current?.targetBracket ?? 0.22);
  const [irmaaTier, setIrmaaTier] = useState(cache?.current?.irmaaTier ?? 1);
  const [taxSource, setTaxSource] = useState<RothTaxSource>(cache?.current?.taxSource ?? "taxable");
  const [startYear, setStartYear] = useState(cache?.current?.startYear ?? defaultStart);
  const [endYear, setEndYear] = useState(cache?.current?.endYear ?? defaultEnd);
  const [maxAnnualCap, setMaxAnnualCap] = useState(cache?.current?.maxAnnualCap ?? 0);
  const [sourceId, setSourceId] = useState(() => String(preTaxAccounts[0]?.id ?? ""));
  const [targetId, setTargetId] = useState(() => String(rothAccounts[0]?.id ?? ""));
  const [evalSims, setEvalSims] = useState(cache?.current?.evalSims ?? 250);

  const [optimizing, setOptimizing] = useState(false);
  const [runningMc, setRunningMc] = useState(false);
  const [error, setError] = useState("");
  const [rpcResult, setRpcResult] = useState<RothOptimizeResult | null>(
    cache?.current?.rpcResult ?? null,
  );
  const [mcComparison, setMcComparison] = useState<{
    noConv: RunResult;
    withConv: RunResult;
    candidateConfig: unknown;
  } | null>(cache?.current?.mcComparison ?? null);
  const [chartMetric, setChartMetric] = useState<ComparisonMetric>("balances");

  const effectiveSource = sourceId || String(preTaxAccounts[0]?.id ?? "");
  const effectiveTarget = targetId || String(rothAccounts[0]?.id ?? "");

  const schedule: PlannedConversionYear[] = useMemo(() => {
    if (!rpcResult) return [];
    return rpcResult.schedule.map((item) => ({
      year: item.year,
      age: item.age,
      filingStatus: item.filing_status,
      projectedOrdinary: item.projected_ordinary_nominal,
      targetCeiling: item.target_ceiling_nominal,
      conversionAmount: item.conversion_amount,
      withholdingRate: item.withholding_rate,
      estimatedMarginalRate: item.estimated_marginal_rate,
    }));
  }, [rpcResult]);

  const candidateConfig = useMemo(() => {
    if (!rpcResult) return null;
    return applyRothScheduleToConfig(
      config,
      schedule,
      effectiveSource,
      effectiveTarget,
      OBJECTIVE_LABELS[objective],
      rpcResult.roth_conversions,
    );
  }, [config, rpcResult, schedule, effectiveSource, effectiveTarget, objective]);

  function syncCache(next: Partial<RothExplorerCache>) {
    if (!cache) return;
    cache.current = {
      objective,
      targetBracket,
      irmaaTier,
      taxSource,
      startYear,
      endYear,
      maxAnnualCap,
      evalSims,
      rpcResult,
      mcComparison,
      ...next,
    };
  }

  async function runOptimization() {
    setOptimizing(true);
    setError("");
    setMcComparison(null);
    try {
      const res = await optimizeRoth(config, {
        objective,
        target_bracket: targetBracket,
        irmaa_tier: irmaaTier,
        tax_source: taxSource,
        start_year: startYear,
        end_year: endYear,
        max_annual_amount: maxAnnualCap,
        source_account: effectiveSource || null,
        target_account: effectiveTarget || null,
      });
      setRpcResult(res);
      syncCache({ rpcResult: res, mcComparison: null });
    } catch (e) {
      if (e instanceof EngineRpcUnavailableError) {
        setError("Roth optimization requires the full Python engine worker.");
      } else {
        setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setOptimizing(false);
    }
  }

  async function runMcVerification() {
    if (!candidateConfig) return;
    setRunningMc(true);
    setError("");
    setMcComparison(null);
    try {
      if (!engine.isReady()) await engine.bootstrap();
      const noConvConfig = setPath(JSON.parse(JSON.stringify(config)), "roth_conversions", []);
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
        engine.run(candidateConfig, opts),
      ]);
      const next = { noConv, withConv, candidateConfig };
      setMcComparison(next);
      syncCache({ mcComparison: next });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRunningMc(false);
    }
  }

  const canEvaluate = preTaxAccounts.length > 0 && rothAccounts.length > 0;

  return (
    <section class="panel" aria-label="Roth conversion explorer">
      <h2>Roth conversion optimizer</h2>
      <p class="muted small">
        Powered directly by the Python tax-law engine (exact federal brackets, Social Security
        taxation, state tax, and IRMAA cliffs — zero duplicated thresholds).
      </p>

      {!canEvaluate ? (
        <output class="coverage-notice">
          Add at least one pre-tax account (e.g. 401(k) / Traditional IRA) and one Roth account to
          model conversions.
        </output>
      ) : (
        <>
          <div class="whatif-controls">
            <label>
              Optimization objective
              <select
                value={objective}
                onChange={(e) => setObjective(e.currentTarget.value as RothOptimizeObjective)}
              >
                {Object.entries(OBJECTIVE_LABELS).map(([k, label]) => (
                  <option key={k} value={k}>
                    {label}
                  </option>
                ))}
              </select>
            </label>

            {objective === "fill_bracket" && (
              <label>
                Target federal bracket
                <select
                  value={String(targetBracket)}
                  onChange={(e) => setTargetBracket(Number(e.currentTarget.value))}
                >
                  {BRACKET_OPTIONS.map((b) => (
                    <option key={b.value} value={String(b.value)}>
                      {b.label}
                    </option>
                  ))}
                </select>
              </label>
            )}

            {objective === "irmaa_limit" && (
              <label>
                IRMAA tier ceiling
                <select
                  value={String(irmaaTier)}
                  onChange={(e) => setIrmaaTier(Number(e.currentTarget.value))}
                >
                  <option value="1">Tier 1 (stay surcharge-free)</option>
                  <option value="2">Tier 2</option>
                  <option value="3">Tier 3</option>
                  <option value="4">Tier 4</option>
                  <option value="5">Tier 5</option>
                </select>
              </label>
            )}

            <label>
              Tax payment source
              <select
                value={taxSource}
                onChange={(e) => setTaxSource(e.currentTarget.value as RothTaxSource)}
              >
                <option value="taxable">Pay tax from taxable / cash</option>
                <option value="pre_tax">Withhold tax from conversion</option>
              </select>
            </label>

            <label>
              Source account
              <select value={effectiveSource} onChange={(e) => setSourceId(e.currentTarget.value)}>
                {preTaxAccounts.map((a) => (
                  <option key={String(a.id)} value={String(a.id)}>
                    {String(a.name ?? a.id)}
                  </option>
                ))}
              </select>
            </label>

            <label>
              Target Roth account
              <select value={effectiveTarget} onChange={(e) => setTargetId(e.currentTarget.value)}>
                {rothAccounts.map((a) => (
                  <option key={String(a.id)} value={String(a.id)}>
                    {String(a.name ?? a.id)}
                  </option>
                ))}
              </select>
            </label>

            <label>
              Start year
              <input
                type="number"
                value={startYear}
                onChange={(e) => setStartYear(Number(e.currentTarget.value))}
              />
            </label>

            <label>
              End year
              <input
                type="number"
                value={endYear}
                onChange={(e) => setEndYear(Number(e.currentTarget.value))}
              />
            </label>

            <label>
              Annual cap ($0 = uncapped)
              <input
                type="number"
                min={0}
                step={5000}
                value={maxAnnualCap}
                onChange={(e) => setMaxAnnualCap(Math.max(0, Number(e.currentTarget.value)))}
              />
            </label>

            <button
              type="button"
              class="btn btn--primary"
              disabled={!canEvaluate || optimizing || !current || !hasRpcSupport()}
              onClick={() => void runOptimization()}
            >
              {optimizing ? "Optimizing ladder…" : "Optimize Roth conversions"}
            </button>
          </div>

          {!hasRpcSupport() && (
            <p class="small muted">
              Engine RPC is unavailable in this mock/offline context; live optimization runs in the
              Pyodide web worker.
            </p>
          )}

          {error && (
            <p class="error small" role="alert">
              {error}
            </p>
          )}

          {rpcResult && (
            <>
              {rpcResult.warning && (
                <output class="coverage-notice" style={{ marginBottom: "10px" }}>
                  {rpcResult.warning}
                </output>
              )}

              <div class="insight-kpi-grid" style={{ marginTop: "10px" }}>
                <div class="insight-kpi-card">
                  <span class="small muted">Total converted</span>
                  <strong>{fmtMoney(rpcResult.summary.total_converted)}</strong>
                  <span class="small muted">{rpcResult.summary.active_years} active years</span>
                </div>
                <div class="insight-kpi-card">
                  <span class="small muted">Lifetime taxes (before → after)</span>
                  <strong>
                    {fmtMoney(rpcResult.summary.lifetime_taxes_before)} →{" "}
                    {fmtMoney(rpcResult.summary.lifetime_taxes_after)}
                  </strong>
                  <span class="small muted">
                    Δ{" "}
                    {fmtMoney(
                      rpcResult.summary.lifetime_taxes_after -
                        rpcResult.summary.lifetime_taxes_before,
                    )}
                  </span>
                </div>
                <div class="insight-kpi-card">
                  <span class="small muted">Peak RMD (before → after)</span>
                  <strong>
                    {fmtMoney(rpcResult.summary.peak_rmd_before)} →{" "}
                    {fmtMoney(rpcResult.summary.peak_rmd_after)}
                  </strong>
                </div>
                <div class="insight-kpi-card">
                  <span class="small muted">Estate value (before → after)</span>
                  <strong>
                    {fmtMoney(rpcResult.summary.estate_value_before)} →{" "}
                    {fmtMoney(rpcResult.summary.estate_value_after)}
                  </strong>
                  <span class="small muted">
                    Δ{" "}
                    {fmtMoney(
                      rpcResult.summary.estate_value_after - rpcResult.summary.estate_value_before,
                    )}
                  </span>
                </div>
              </div>

              {rpcResult.annual_comparison.length > 0 && (
                <div style={{ marginTop: "12px" }}>
                  <div class="section-header-row">
                    <h3>Before vs. after projection</h3>
                    <div class="segmented" role="tablist" aria-label="Roth comparison chart">
                      {(
                        [
                          ["balances", "Pre-Tax vs Roth"],
                          ["rmd", "RMDs"],
                          ["tax_rate", "Effective Tax Rate"],
                          ["irmaa", "IRMAA"],
                          ["net_worth", "Net Worth"],
                        ] as const
                      ).map(([k, label]) => (
                        <button
                          key={k}
                          type="button"
                          role="tab"
                          aria-selected={chartMetric === k}
                          class={`segmented__btn ${chartMetric === k ? "segmented__btn--active" : ""}`}
                          onClick={() => setChartMetric(k)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <RothComparisonSvg rows={rpcResult.annual_comparison} metric={chartMetric} />
                </div>
              )}

              {schedule.length > 0 && (
                <details style={{ marginTop: "10px" }}>
                  <summary>
                    Proposed conversion schedule ({schedule.length} year
                    {schedule.length === 1 ? "" : "s"})
                  </summary>
                  <div class="table-wrap" style={{ marginTop: "8px" }}>
                    <table class="review-data-table">
                      <thead>
                        <tr>
                          <th>Year</th>
                          <th>Age</th>
                          <th>Filing</th>
                          <th class="num-col">Base ordinary (nom.)</th>
                          <th class="num-col">Ceiling (nom.)</th>
                          <th class="num-col">Conversion</th>
                          <th class="num-col">Marginal rate</th>
                        </tr>
                      </thead>
                      <tbody>
                        {schedule.map((row) => (
                          <tr key={row.year}>
                            <th>{row.year}</th>
                            <td>{row.age}</td>
                            <td>{row.filingStatus}</td>
                            <td class="num-col">{fmtMoney(row.projectedOrdinary)}</td>
                            <td class="num-col">{fmtMoney(row.targetCeiling)}</td>
                            <td class="num-col">{fmtMoney(row.conversionAmount)}</td>
                            <td class="num-col">
                              {row.estimatedMarginalRate !== undefined
                                ? fmtPct(row.estimatedMarginalRate)
                                : "—"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </details>
              )}

              <div class="plan-toolbar__group" style={{ marginTop: "12px" }}>
                {candidateConfig !== null && (
                  <>
                    <button
                      type="button"
                      class="btn btn--sm btn--primary"
                      onClick={() => store.replaceConfig(candidateConfig)}
                    >
                      Apply Roth schedule to plan
                    </button>
                    {onSaveAsScenario && (
                      <button
                        type="button"
                        class="btn btn--sm btn--ghost"
                        disabled={!canSaveScenario}
                        onClick={() =>
                          onSaveAsScenario(candidateConfig, `Roth: ${OBJECTIVE_LABELS[objective]}`)
                        }
                      >
                        Save as scenario
                      </button>
                    )}
                    <label class="small muted">
                      MC sims
                      <select
                        value={String(evalSims)}
                        onChange={(e) => setEvalSims(Number(e.currentTarget.value))}
                      >
                        <option value="100">100</option>
                        <option value="250">250</option>
                        <option value="500">500</option>
                      </select>
                    </label>
                    <button
                      type="button"
                      class="btn btn--sm"
                      disabled={runningMc}
                      onClick={() => void runMcVerification()}
                    >
                      {runningMc ? "Evaluating MC…" : "Verify with Monte Carlo"}
                    </button>
                  </>
                )}
              </div>

              {mcComparison && (
                <div class="table-wrap" style={{ marginTop: "12px" }}>
                  <table class="review-data-table">
                    <thead>
                      <tr>
                        <th>Metric</th>
                        <th class="num-col">No conversions</th>
                        <th class="num-col">Proposed ladder</th>
                        <th class="num-col">Delta</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr>
                        <th>Adjusted budget funded</th>
                        <td class="num-col">
                          {fmtPct(
                            mcComparison.noConv.outcomes?.adjusted_spending_met_rate ??
                              mcComparison.noConv.kpis.successRate,
                          )}
                        </td>
                        <td class="num-col">
                          {fmtPct(
                            mcComparison.withConv.outcomes?.adjusted_spending_met_rate ??
                              mcComparison.withConv.kpis.successRate,
                          )}
                        </td>
                        <td class="num-col">
                          {(
                            ((mcComparison.withConv.outcomes?.adjusted_spending_met_rate ??
                              mcComparison.withConv.kpis.successRate) -
                              (mcComparison.noConv.outcomes?.adjusted_spending_met_rate ??
                                mcComparison.noConv.kpis.successRate)) *
                            100
                          ).toFixed(1)}
                          pp
                        </td>
                      </tr>
                      <tr>
                        <th>Median lifetime taxes</th>
                        <td class="num-col">
                          {fmtMoney(mcComparison.noConv.kpis.medianLifetimeTaxes)}
                        </td>
                        <td class="num-col">
                          {fmtMoney(mcComparison.withConv.kpis.medianLifetimeTaxes)}
                        </td>
                        <td class="num-col">
                          {fmtMoney(
                            mcComparison.withConv.kpis.medianLifetimeTaxes -
                              mcComparison.noConv.kpis.medianLifetimeTaxes,
                          )}
                        </td>
                      </tr>
                      <tr>
                        <th>Median final net worth</th>
                        <td class="num-col">
                          {fmtMoney(mcComparison.noConv.kpis.medianFinalNetWorth)}
                        </td>
                        <td class="num-col">
                          {fmtMoney(mcComparison.withConv.kpis.medianFinalNetWorth)}
                        </td>
                        <td class="num-col">
                          {fmtMoney(
                            mcComparison.withConv.kpis.medianFinalNetWorth -
                              mcComparison.noConv.kpis.medianFinalNetWorth,
                          )}
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}

function RothComparisonSvg({
  rows,
  metric,
}: {
  rows: RothOptimizeResult["annual_comparison"];
  metric: ComparisonMetric;
}) {
  const w = 720;
  const h = 190;
  const m = { top: 14, right: 16, bottom: 24, left: 60 };
  const innerW = w - m.left - m.right;
  const innerH = h - m.top - m.bottom;

  const points = rows.map((r) => {
    if (metric === "rmd") return { year: r.year, before: r.rmd_before, after: r.rmd_after };
    if (metric === "tax_rate") {
      return {
        year: r.year,
        before: r.effective_tax_rate_before,
        after: r.effective_tax_rate_after,
      };
    }
    if (metric === "irmaa") return { year: r.year, before: r.irmaa_before, after: r.irmaa_after };
    if (metric === "net_worth") {
      return { year: r.year, before: r.net_worth_before, after: r.net_worth_after };
    }
    return {
      year: r.year,
      before: r.pre_tax_balance_after,
      after: r.roth_balance_after,
    };
  });

  const maxV = Math.max(...points.map((p) => Math.max(p.before, p.after)), 0.01) * 1.1;
  const minV = Math.min(0, ...points.map((p) => Math.min(p.before, p.after)));
  const span = Math.max(1e-6, maxV - minV);
  const xAt = (i: number) =>
    m.left + (points.length <= 1 ? innerW / 2 : (i / (points.length - 1)) * innerW);
  const yAt = (v: number) => m.top + ((maxV - v) / span) * innerH;

  const beforePath = points
    .map((p, i) => `${i === 0 ? "M" : "L"} ${xAt(i)} ${yAt(p.before)}`)
    .join(" ");
  const afterPath = points
    .map((p, i) => `${i === 0 ? "M" : "L"} ${xAt(i)} ${yAt(p.after)}`)
    .join(" ");

  const labelBefore = metric === "balances" ? "Pre-tax (after)" : "Baseline (no conversion)";
  const labelAfter = metric === "balances" ? "Roth (after)" : "Optimized ladder";

  return (
    <div>
      <div class="chart-legend">
        <span class="legend-item">
          <span
            class="legend-swatch legend-swatch--dashed"
            style={{ borderColor: "var(--neutral)" }}
          />
          {labelBefore}
        </span>
        <span class="legend-item">
          <span class="legend-swatch legend-swatch--line" style={{ background: "var(--good)" }} />
          {labelAfter}
        </span>
      </div>
      <div class="chart-wrap">
        <svg
          viewBox={`0 0 ${w} ${h}`}
          class="chart"
          role="img"
          aria-label={`Roth comparison chart (${metric})`}
        >
          {[minV, (minV + maxV) / 2, maxV].map((v) => (
            <g key={v}>
              <line
                x1={m.left}
                x2={w - m.right}
                y1={yAt(v)}
                y2={yAt(v)}
                stroke="currentColor"
                stroke-opacity="0.1"
              />
              <text
                x={m.left - 6}
                y={yAt(v) + 3}
                text-anchor="end"
                font-size="10"
                fill="currentColor"
              >
                {metric === "tax_rate" ? fmtPct(v) : fmtMoney(v)}
              </text>
            </g>
          ))}
          <path
            d={beforePath}
            fill="none"
            stroke="var(--neutral)"
            stroke-width="2"
            stroke-dasharray="4 3"
          />
          <path d={afterPath} fill="none" stroke="var(--good)" stroke-width="2.2" />
          {[0, Math.floor((points.length - 1) / 2), points.length - 1]
            .filter((idx, pos, arr) => idx >= 0 && arr.indexOf(idx) === pos)
            .map((idx) => (
              <text
                key={idx}
                x={xAt(idx)}
                y={h - 6}
                text-anchor="middle"
                font-size="10"
                fill="currentColor"
              >
                {points[idx]?.year}
              </text>
            ))}
        </svg>
      </div>
    </div>
  );
}
