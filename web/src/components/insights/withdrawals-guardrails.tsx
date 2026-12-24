import type { CashFlowRow, GuardrailsResult, McMethod, SolveGoalResult } from "@engine";
import { useEffect, useMemo, useState } from "preact/hooks";
import {
  EngineRpcUnavailableError,
  computeGuardrails,
  hasRpcSupport,
  solveGoal,
} from "../../engine/explorer-client";
import { nearestIndex, useElementWidth, xTickIndices } from "../../lib/chart-utils";
import { fmtMoney, fmtPct } from "../../lib/format";
import type { PlanStore } from "../../state/plan-store";
import { ChartTooltip } from "../chart-tooltip";

interface WithdrawalsGuardrailsInsightProps {
  rows: CashFlowRow[];
  config: unknown;
  store: PlanStore;
  method: McMethod;
  seed: number;
  units: string;
}

const H = 240;
const M = { top: 20, right: 52, bottom: 28, left: 60 };

function mergePatch(base: unknown, patch: Record<string, unknown>): unknown {
  const cloned = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
  for (const [k, v] of Object.entries(patch)) {
    cloned[k] = v;
  }
  return cloned;
}

export function WithdrawalsGuardrailsInsight({
  rows,
  config,
  store,
  method,
  seed,
  units,
}: WithdrawalsGuardrailsInsightProps) {
  const [wrapRef, width] = useElementWidth<HTMLDivElement>(880);
  const [cursor, setCursor] = useState<number | null>(null);
  const [guardrails, setGuardrails] = useState<GuardrailsResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [rpcError, setRpcError] = useState("");
  const [targetSuccess, setTargetSuccess] = useState(90);
  const [solvingSavings, setSolvingSavings] = useState(false);
  const [savingsSolve, setSavingsSolve] = useState<SolveGoalResult | null>(null);
  const [solveError, setSolveError] = useState("");

  useEffect(() => {
    let cancelled = false;
    if (!hasRpcSupport()) {
      setGuardrails(null);
      return;
    }
    setLoading(true);
    setRpcError("");
    computeGuardrails(config)
      .then((res) => {
        if (!cancelled) setGuardrails(res);
      })
      .catch((err) => {
        if (cancelled) return;
        if (err instanceof EngineRpcUnavailableError) {
          setGuardrails(null);
        } else {
          setRpcError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [config]);

  const fallbackPoints = useMemo(
    () =>
      rows.map((r) => {
        const wd = Math.max(0, r.withdrawals ?? 0);
        const port = Math.max(0, r.totalAssets ?? r.netWorth);
        const wr = port > 0 ? wd / port : 0;
        return {
          year: r.year,
          primary_age: r.primaryAge,
          portfolio: port,
          withdrawals: wd,
          withdrawal_rate: wr,
        };
      }),
    [rows],
  );

  const trajectory = useMemo(
    () =>
      guardrails && guardrails.annual_trajectory.length > 0
        ? guardrails.annual_trajectory
        : fallbackPoints,
    [guardrails, fallbackPoints],
  );

  async function runSavingsSolver() {
    setSolvingSavings(true);
    setSolveError("");
    setSavingsSolve(null);
    try {
      const res = await solveGoal(config, {
        lever: "savings",
        target_success: Math.max(0.5, Math.min(0.99, targetSuccess / 100)),
        simulations: 200,
        method,
        seed,
      });
      setSavingsSolve(res);
    } catch (err) {
      setSolveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSolvingSavings(false);
    }
  }

  if (trajectory.length === 0) return <p class="muted">No annual projection rows available.</p>;

  const innerW = width - M.left - M.right;
  const innerH = H - M.top - M.bottom;
  const groupW = innerW / trajectory.length;
  const barW = Math.max(2, Math.min(groupW * 0.55, 18));
  const xAt = (i: number) => M.left + (i + 0.5) * groupW;

  const maxWd = Math.max(...trajectory.map((t) => t.withdrawals), 1) * 1.1;
  const maxWr = Math.max(...trajectory.map((t) => t.withdrawal_rate), 0.06) * 1.15;
  const yWd = (v: number) => M.top + innerH - (v / maxWd) * innerH;
  const yWr = (v: number) => M.top + innerH - (v / maxWr) * innerH;
  const wrPath = trajectory
    .map((t, i) => `${i === 0 ? "M" : "L"} ${xAt(i)} ${yWr(t.withdrawal_rate)}`)
    .join(" ");
  const xTicks = xTickIndices(trajectory.length, innerW);
  const cur = cursor !== null ? trajectory[cursor] : undefined;

  const outOfSavingsRow = guardrails?.out_of_savings_year
    ? rows.find((r) => r.year === guardrails.out_of_savings_year)
    : undefined;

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

  return (
    <section class="panel" aria-label="Withdrawals and spending guardrails">
      <h2>Withdrawals &amp; spending guardrails</h2>
      <p class="muted small">
        Guyton–Klinger capital-preservation guardrails, safe monthly spending target, and portfolio
        withdrawal rate ({units}).
      </p>

      {loading && <p class="small muted">Computing engine guardrails…</p>}
      {rpcError && (
        <p class="error small" role="alert">
          {rpcError}
        </p>
      )}

      {guardrails && (
        <>
          <div class="insight-kpi-grid">
            <div class="insight-kpi-card">
              <span class="small muted">Safe monthly spending target</span>
              <strong>{fmtMoney(guardrails.safe_monthly_spending)}/mo</strong>
            </div>
            <div class="insight-kpi-card">
              <span class="small muted">Planned monthly spending</span>
              <strong>{fmtMoney(guardrails.planned_monthly_spending)}/mo</strong>
            </div>
            <div class="insight-kpi-card">
              <span class="small muted">Initial / Avg withdrawal rate</span>
              <strong>
                {fmtPct(guardrails.initial_withdrawal_rate)} /{" "}
                {fmtPct(guardrails.average_withdrawal_rate)}
              </strong>
            </div>
            <div class="insight-kpi-card">
              <span class="small muted">Out-of-savings projection</span>
              <strong>
                {guardrails.out_of_savings_year
                  ? `${guardrails.out_of_savings_year}${outOfSavingsRow ? ` (age ${outOfSavingsRow.primaryAge})` : ""}`
                  : "Never depleted"}
              </strong>
            </div>
          </div>

          <div class="guardrail-cards-grid">
            <div class="guardrail-card guardrail-card--lower">
              <span class="pill">
                Lower guardrail ({fmtPct(guardrails.guardrail_floor_pct)} spend)
              </span>
              <p class="small" style={{ margin: "6px 0 0" }}>
                <strong>{guardrails.lower_guardrail.rule_text}</strong>
              </p>
            </div>
            <div class="guardrail-card guardrail-card--upper">
              <span class="pill">
                Upper guardrail ({fmtPct(guardrails.guardrail_ceiling_pct)} spend)
              </span>
              <p class="small" style={{ margin: "6px 0 0" }}>
                <strong>{guardrails.upper_guardrail.rule_text}</strong>
              </p>
            </div>
          </div>
        </>
      )}

      <div class="chart-legend" style={{ marginTop: "12px" }}>
        <span class="legend-item">
          <span class="legend-swatch" style={{ background: "var(--series-expenses)" }} />
          Annual withdrawals ($)
        </span>
        <span class="legend-item">
          <span class="legend-swatch legend-swatch--line" style={{ background: "var(--accent)" }} />
          Withdrawal rate (% of portfolio)
        </span>
      </div>

      <div class="chart-wrap" ref={wrapRef}>
        <svg
          width={width}
          height={H}
          viewBox={`0 0 ${width} ${H}`}
          role="img"
          aria-label="Annual withdrawals and withdrawal rate trajectory"
          class="chart"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: Interactive keyboard cursor lets keyboard users inspect individual years.
          tabIndex={0}
          onPointerMove={onPointerMove}
          onPointerLeave={() => setCursor(null)}
          onKeyDown={onKeyDown}
          onBlur={() => setCursor(null)}
        >
          {[0, maxWd / 2, maxWd].map((v) => (
            <line
              key={v}
              x1={M.left}
              x2={width - M.right}
              y1={yWd(v)}
              y2={yWd(v)}
              stroke="currentColor"
              stroke-opacity="0.1"
            />
          ))}
          {trajectory.map((t, i) => (
            <rect
              key={t.year}
              x={xAt(i) - barW / 2}
              y={yWd(t.withdrawals)}
              width={barW}
              height={Math.max(0, yWd(0) - yWd(t.withdrawals))}
              fill="var(--series-expenses)"
              fill-opacity="0.55"
            />
          ))}
          <path d={wrPath} fill="none" stroke="var(--accent)" stroke-width="2" />
          {cur && cursor !== null && (
            <line
              x1={xAt(cursor)}
              x2={xAt(cursor)}
              y1={M.top}
              y2={H - M.bottom}
              class="chart-guide"
            />
          )}
          {[0, maxWd / 2, maxWd].map((v) => (
            <text
              key={v}
              x={M.left - 6}
              y={yWd(v) + 3}
              text-anchor="end"
              font-size="10"
              fill="currentColor"
            >
              {fmtMoney(v)}
            </text>
          ))}
          {[0, maxWr / 2, maxWr].map((v) => (
            <text
              key={v}
              x={width - M.right + 6}
              y={yWr(v) + 3}
              text-anchor="start"
              font-size="10"
              fill="var(--accent)"
            >
              {fmtPct(v)}
            </text>
          ))}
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
                label: "Withdrawals",
                value: fmtMoney(cur.withdrawals),
                color: "var(--series-expenses)",
              },
              {
                label: "Withdrawal rate",
                value: fmtPct(cur.withdrawal_rate),
                color: "var(--accent)",
              },
              { label: "Portfolio", value: fmtMoney(cur.portfolio) },
            ]}
          />
        )}
      </div>

      <div class="solver-result" style={{ marginTop: "14px" }}>
        <h3>What you need (Savings rate solver)</h3>
        <p class="muted small">
          Solve for the additional pre-retirement savings rate needed to hit a target Monte Carlo
          funded rate.
        </p>
        <div class="whatif-controls">
          <label>
            Target success (%)
            <input
              type="number"
              min={50}
              max={99}
              step={5}
              value={targetSuccess}
              onChange={(e) => setTargetSuccess(Number(e.currentTarget.value))}
            />
          </label>
          <button
            type="button"
            class="btn btn--primary"
            disabled={solvingSavings || !hasRpcSupport()}
            onClick={() => void runSavingsSolver()}
          >
            {solvingSavings ? "Solving savings rate…" : "Solve required savings rate"}
          </button>
        </div>
        {solveError && (
          <p class="error small" role="alert">
            {solveError}
          </p>
        )}
        {savingsSolve && (
          <div style={{ marginTop: "8px" }}>
            <strong>{savingsSolve.message}</strong>
            <p class="small muted" style={{ margin: "4px 0 8px" }}>
              Baseline: {fmtPct(savingsSolve.baseline_success_rate)} → Solved:{" "}
              {fmtPct(savingsSolve.actual_success_rate)} (extra pre-retirement savings rate{" "}
              {fmtPct(savingsSolve.lever_value)}).
            </p>
            {savingsSolve.converged &&
              Object.keys(savingsSolve.candidate_config_patch ?? {}).length > 0 && (
                <button
                  type="button"
                  class="btn btn--sm btn--primary"
                  onClick={() =>
                    store.replaceConfig(mergePatch(config, savingsSolve.candidate_config_patch))
                  }
                >
                  Apply solved savings plan
                </button>
              )}
          </div>
        )}
      </div>
    </section>
  );
}
