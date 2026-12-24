import type { MarketRiskResult, MarketRiskScenarioId, McMethod } from "@engine";
import { useMemo, useState } from "preact/hooks";
import { EngineRpcUnavailableError, hasRpcSupport, runMarketRisk } from "../engine/explorer-client";
import { nearestIndex, useElementWidth, xTickIndices } from "../lib/chart-utils";
import { getPath } from "../lib/config-edit";
import { fmtMoney, fmtPct } from "../lib/format";
import { items } from "../lib/guided-editor";
import type { PlanStore } from "../state/plan-store";
import { ChartTooltip } from "./chart-tooltip";

const STRESS_PRESETS: Array<{ id: MarketRiskScenarioId; label: string; desc: string }> = [
  {
    id: "early_retirement_crash",
    label: "Early Retirement Crash",
    desc: "Severe sequence-of-returns shock in year 1–3 of retirement.",
  },
  {
    id: "dot_com_bear",
    label: "Dot-Com Bear (2000–02)",
    desc: "Three consecutive negative equity years followed by slow recovery.",
  },
  {
    id: "global_financial_crisis",
    label: "Global Financial Crisis (2007–09)",
    desc: "Sharp -37% equity drawdown with Treasury flight-to-safety.",
  },
  {
    id: "high_inflation",
    label: "High Inflation Stagflation (1973–82)",
    desc: "Sustained high inflation eroding bond & real equity returns.",
  },
  {
    id: "lost_decade",
    label: "Lost Decade (2000–10)",
    desc: "Extended flat/choppy equity returns over 10 years.",
  },
  {
    id: "custom",
    label: "Custom Downturn",
    desc: "Define your own market crash depth, duration, and recovery.",
  },
];

export interface MarketRiskCache {
  scenarioId: MarketRiskScenarioId;
  startYear: number;
  excludeAccounts: string[];
  mcSims: number;
  result: MarketRiskResult | null;
}

const H = 250;
const M = { top: 20, right: 16, bottom: 28, left: 64 };

export function MarketRiskExplorer({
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
  cache?: { current: MarketRiskCache | null };
  onSaveAsScenario?: (config: unknown, suggestedName: string) => void;
  canSaveScenario?: boolean;
}) {
  const config = store.config.value;
  const accounts = useMemo(() => items(config, "accounts"), [config]);
  const planStartYear = Number(getPath(config, "start_year") ?? new Date().getFullYear());
  const retirementYear = Number(
    String(getPath(config, "primary.retirement_date") ?? "").slice(0, 4),
  );
  const defaultStartYear =
    Number.isFinite(retirementYear) && retirementYear >= planStartYear
      ? retirementYear
      : planStartYear;

  const [scenarioId, setScenarioId] = useState<MarketRiskScenarioId>(
    cache?.current?.scenarioId ?? "early_retirement_crash",
  );
  const [startYear, setStartYear] = useState(cache?.current?.startYear ?? defaultStartYear);
  const [excludeAccounts, setExcludeAccounts] = useState<string[]>(
    cache?.current?.excludeAccounts ?? [],
  );
  const [mcSims, setMcSims] = useState(cache?.current?.mcSims ?? 0);
  const [dropPct, setDropPct] = useState(35);
  const [durationYears, setDurationYears] = useState(2);
  const [recoveryYears, setRecoveryYears] = useState(3);
  const [bondReturn, setBondReturn] = useState(3);

  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<MarketRiskResult | null>(cache?.current?.result ?? null);

  const [wrapRef, width] = useElementWidth<HTMLDivElement>(880);
  const [cursor, setCursor] = useState<number | null>(null);

  function toggleAccount(id: string) {
    setExcludeAccounts((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  }

  async function runStressTest() {
    setRunning(true);
    setError("");
    try {
      const res = await runMarketRisk(config, {
        scenario_id: scenarioId,
        start_year: startYear,
        exclude_accounts: excludeAccounts,
        simulations: mcSims,
        seed,
        method,
        ...(scenarioId === "custom"
          ? {
              custom_downturn: {
                drop_pct: dropPct / 100,
                duration_years: durationYears,
                recovery_years: recoveryYears,
                bond_return: bondReturn / 100,
              },
            }
          : {}),
      });
      setResult(res);
      if (cache) {
        cache.current = { scenarioId, startYear, excludeAccounts, mcSims, result: res };
      }
    } catch (e) {
      if (e instanceof EngineRpcUnavailableError) {
        setError("Market risk stress testing requires the Python engine worker.");
      } else {
        setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setRunning(false);
    }
  }

  const trajectory = result?.trajectory ?? [];
  const innerW = width - M.left - M.right;
  const innerH = H - M.top - M.bottom;
  const maxNw =
    trajectory.length > 0
      ? Math.max(...trajectory.map((t) => Math.max(t.baseline_nw, t.stressed_nw)), 1) * 1.1
      : 1;
  const minNw =
    trajectory.length > 0
      ? Math.min(0, ...trajectory.map((t) => Math.min(t.baseline_nw, t.stressed_nw)))
      : 0;
  const span = Math.max(1, maxNw - minNw);
  const xAt = (i: number) =>
    M.left + (trajectory.length <= 1 ? innerW / 2 : (i / (trajectory.length - 1)) * innerW);
  const yAt = (v: number) => M.top + ((maxNw - v) / span) * innerH;
  const xTicks = xTickIndices(trajectory.length, innerW);
  const cur = cursor !== null ? trajectory[cursor] : undefined;

  function onPointerMove(e: PointerEvent) {
    const rect = (e.currentTarget as SVGElement).getBoundingClientRect();
    setCursor(nearestIndex(e.clientX - rect.left - M.left, innerW, trajectory.length));
  }

  function onKeyDown(e: KeyboardEvent) {
    const last = trajectory.length - 1;
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      setCursor((c) => Math.max(0, (c ?? Math.floor(last / 2)) - 1));
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      setCursor((c) => Math.min(last, (c ?? Math.floor(last / 2)) + 1));
    } else if (e.key === "Escape") {
      setCursor(null);
    }
  }

  const presetMeta = STRESS_PRESETS.find((p) => p.id === scenarioId);

  return (
    <section class="panel" aria-label="Market risk stress explorer">
      <h2>Market risk &amp; sequence-of-returns stress test</h2>
      <p class="muted small">
        Shock your plan with historical crashes or custom downturns directly inside the Python
        engine, and isolate protected accounts (like CDs, cash buffers, or annuities).
      </p>

      <div class="whatif-controls">
        <label>
          Stress scenario
          <select
            value={scenarioId}
            onChange={(e) => setScenarioId(e.currentTarget.value as MarketRiskScenarioId)}
          >
            {STRESS_PRESETS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
        </label>

        <label>
          Crash start year
          <input
            type="number"
            min={planStartYear}
            max={planStartYear + 60}
            value={startYear}
            onChange={(e) => setStartYear(Number(e.currentTarget.value))}
          />
        </label>

        <label>
          MC stress check
          <select value={String(mcSims)} onChange={(e) => setMcSims(Number(e.currentTarget.value))}>
            <option value="0">Deterministic only (instant)</option>
            <option value="100">100 MC sims</option>
            <option value="250">250 MC sims</option>
          </select>
        </label>

        <button
          type="button"
          class="btn btn--primary"
          disabled={running || !hasRpcSupport()}
          onClick={() => void runStressTest()}
        >
          {running ? "Simulating stress shock…" : "Run stress test"}
        </button>
      </div>

      {presetMeta && <p class="small muted">{presetMeta.desc}</p>}

      {scenarioId === "custom" && (
        <div class="whatif-controls" style={{ marginTop: "8px" }}>
          <label>
            Total equity drop (%)
            <input
              type="number"
              min={5}
              max={80}
              value={dropPct}
              onChange={(e) => setDropPct(Number(e.currentTarget.value))}
            />
          </label>
          <label>
            Downturn duration (yrs)
            <input
              type="number"
              min={1}
              max={10}
              value={durationYears}
              onChange={(e) => setDurationYears(Number(e.currentTarget.value))}
            />
          </label>
          <label>
            Recovery duration (yrs)
            <input
              type="number"
              min={1}
              max={15}
              value={recoveryYears}
              onChange={(e) => setRecoveryYears(Number(e.currentTarget.value))}
            />
          </label>
          <label>
            Bond return during shock (%)
            <input
              type="number"
              min={-15}
              max={15}
              step={0.5}
              value={bondReturn}
              onChange={(e) => setBondReturn(Number(e.currentTarget.value))}
            />
          </label>
        </div>
      )}

      {accounts.length > 0 && (
        <details style={{ marginTop: "8px" }}>
          <summary class="small">
            Exclude accounts from shock ({excludeAccounts.length} excluded)
          </summary>
          <div class="plan-toolbar__group" style={{ marginTop: "8px" }}>
            {accounts.map((acc) => {
              const aid = String(acc.id ?? "");
              return (
                <label key={aid} class="small" style={{ display: "inline-flex", gap: "6px" }}>
                  <input
                    type="checkbox"
                    checked={excludeAccounts.includes(aid)}
                    onChange={() => toggleAccount(aid)}
                  />
                  {String(acc.name ?? aid)}
                </label>
              );
            })}
          </div>
        </details>
      )}

      {!hasRpcSupport() && (
        <p class="small muted" style={{ marginTop: "8px" }}>
          Market risk stress testing runs inside the Pyodide engine worker.
        </p>
      )}

      {error && (
        <p class="error small" role="alert">
          {error}
        </p>
      )}

      {result && (
        <div style={{ marginTop: "14px" }}>
          <div class="insight-kpi-grid">
            <div class="insight-kpi-card">
              <span class="small muted">Final net worth impact</span>
              <strong>{fmtMoney(result.summary.final_nw_delta)}</strong>
            </div>
            <div class="insight-kpi-card">
              <span class="small muted">Worst net worth gap</span>
              <strong>{fmtMoney(result.summary.min_nw_delta)}</strong>
            </div>
            <div class="insight-kpi-card">
              <span class="small muted">Worst drawdown</span>
              <strong>{fmtPct(result.summary.worst_year_drawdown_pct)}</strong>
            </div>
            <div class="insight-kpi-card">
              <span class="small muted">First shortfall / Recovery</span>
              <strong>
                {result.summary.first_shortfall_year ?? "No shortfall"} /{" "}
                {result.summary.recovered_year ?? "Unrecovered"}
              </strong>
            </div>
            {result.summary.stressed_success_rate != null && (
              <div class="insight-kpi-card">
                <span class="small muted">Stressed MC success</span>
                <strong>{fmtPct(result.summary.stressed_success_rate)}</strong>
              </div>
            )}
          </div>

          {trajectory.length > 0 && (
            <>
              <div class="chart-legend" style={{ marginTop: "10px" }}>
                <span class="legend-item">
                  <span
                    class="legend-swatch legend-swatch--dashed"
                    style={{ borderColor: "var(--neutral)" }}
                  />
                  Baseline net worth
                </span>
                <span class="legend-item">
                  <span
                    class="legend-swatch legend-swatch--line"
                    style={{ background: "var(--series-taxes)" }}
                  />
                  Stressed net worth
                </span>
              </div>

              <div class="chart-wrap" ref={wrapRef}>
                <svg
                  width={width}
                  height={H}
                  viewBox={`0 0 ${width} ${H}`}
                  role="img"
                  aria-label="Baseline vs stressed net worth"
                  class="chart"
                  // biome-ignore lint/a11y/noNoninteractiveTabindex: Interactive keyboard cursor lets keyboard users inspect individual years.
                  tabIndex={0}
                  onPointerMove={onPointerMove}
                  onPointerLeave={() => setCursor(null)}
                  onKeyDown={onKeyDown}
                  onBlur={() => setCursor(null)}
                >
                  {[minNw, (minNw + maxNw) / 2, maxNw].map((v) => (
                    <g key={v}>
                      <line
                        x1={M.left}
                        x2={width - M.right}
                        y1={yAt(v)}
                        y2={yAt(v)}
                        stroke="currentColor"
                        stroke-opacity="0.1"
                      />
                      <text
                        x={M.left - 6}
                        y={yAt(v) + 3}
                        text-anchor="end"
                        font-size="10"
                        fill="currentColor"
                      >
                        {fmtMoney(v)}
                      </text>
                    </g>
                  ))}
                  <path
                    d={trajectory
                      .map((t, i) => `${i === 0 ? "M" : "L"} ${xAt(i)} ${yAt(t.baseline_nw)}`)
                      .join(" ")}
                    fill="none"
                    stroke="var(--neutral)"
                    stroke-width="2"
                    stroke-dasharray="4 3"
                  />
                  <path
                    d={trajectory
                      .map((t, i) => `${i === 0 ? "M" : "L"} ${xAt(i)} ${yAt(t.stressed_nw)}`)
                      .join(" ")}
                    fill="none"
                    stroke="var(--series-taxes)"
                    stroke-width="2.2"
                  />
                  {cur && cursor !== null && (
                    <line
                      x1={xAt(cursor)}
                      x2={xAt(cursor)}
                      y1={M.top}
                      y2={H - M.bottom}
                      class="chart-guide"
                    />
                  )}
                  {xTicks.map((i) => {
                    const t = trajectory[i];
                    if (!t) return null;
                    return (
                      <text
                        key={i}
                        x={xAt(i)}
                        y={H - 8}
                        text-anchor="middle"
                        font-size="10"
                        fill="currentColor"
                      >
                        {t.year}
                      </text>
                    );
                  })}
                </svg>
                {cur && cursor !== null && (
                  <ChartTooltip
                    x={xAt(cursor)}
                    chartWidth={width}
                    title={`${cur.year} · age ${cur.primary_age}`}
                    rows={[
                      {
                        label: "Baseline NW",
                        value: fmtMoney(cur.baseline_nw),
                        color: "var(--neutral)",
                      },
                      {
                        label: "Stressed NW",
                        value: fmtMoney(cur.stressed_nw),
                        color: "var(--series-taxes)",
                      },
                      {
                        label: "Shortfall",
                        value: fmtMoney(cur.shortfall),
                      },
                    ]}
                  />
                )}
              </div>
            </>
          )}

          {onSaveAsScenario && (
            <div class="plan-toolbar__group" style={{ marginTop: "10px" }}>
              <button
                type="button"
                class="btn btn--sm"
                disabled={!canSaveScenario}
                onClick={() =>
                  onSaveAsScenario(
                    config,
                    `Stress snapshot: ${presetMeta?.label ?? result.scenario_id}`,
                  )
                }
              >
                Save baseline copy as scenario
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
