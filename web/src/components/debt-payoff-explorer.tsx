import {
  type DebtPayoffResult,
  type DebtPayoffStrategySummary,
  EngineRpcUnavailableError,
  compareDebtPayoff,
  hasRpcSupport,
} from "@engine";
import { useCallback, useEffect, useState } from "preact/hooks";
import { getPath, setPath } from "../lib/config-edit";
import { fmtMoney } from "../lib/format";
import { items } from "../lib/guided-editor";
import type { PlanStore } from "../state/plan-store";

function StrategyRow({
  label,
  summary,
}: {
  label: string;
  summary: DebtPayoffStrategySummary;
}) {
  return (
    <tr>
      <th>{label}</th>
      <td class="num-col mono">{summary.months_to_payoff} mo</td>
      <td class="num-col mono">
        {summary.paid_off && summary.payoff_year != null ? summary.payoff_year : "Unpaid @ 600 mo"}
      </td>
      <td class="num-col mono">{fmtMoney(summary.total_interest)}</td>
      <td class="num-col mono">{fmtMoney(summary.total_paid)}</td>
      <td class="num-col mono">{fmtMoney(summary.interest_saved_vs_current)}</td>
      <td class="num-col mono">{summary.months_saved_vs_current} mo</td>
    </tr>
  );
}

export function DebtPayoffExplorer({
  store,
  onSaveAsScenario,
  canSaveScenario = false,
}: {
  store: PlanStore;
  onSaveAsScenario?: (config: unknown, suggestedName: string) => void;
  canSaveScenario?: boolean;
}) {
  const config = store.config.value;
  const debts = items(config, "debts");
  const mortgages = items(config, "mortgages");
  const [selectedIds, setSelectedIds] = useState<string[]>(() =>
    debts.map((d) => String(d.id ?? "")).filter(Boolean),
  );
  const [includeMortgages, setIncludeMortgages] = useState(false);
  const [extraMonthly, setExtraMonthly] = useState(250);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<DebtPayoffResult | null>(null);

  const debtIdsKey = debts.map((d) => String(d.id ?? "")).join(",");
  useEffect(() => {
    const valid = new Set(debtIdsKey.split(",").filter(Boolean));
    setSelectedIds((prev) => {
      const kept = prev.filter((id) => valid.has(id));
      if (kept.length > 0 || valid.size === 0) return kept;
      return [...valid];
    });
  }, [debtIdsKey]);

  const hasAnyLoan = selectedIds.length > 0 || (includeMortgages && mortgages.length > 0);

  const runComparison = useCallback(async () => {
    if (!hasAnyLoan) {
      setResult(null);
      return;
    }
    setLoading(true);
    setError("");
    try {
      const res = await compareDebtPayoff(config, {
        extra_monthly: Math.max(0, extraMonthly),
        include_mortgages: includeMortgages,
        debt_ids: selectedIds,
      });
      setResult(res);
    } catch (caught) {
      if (caught instanceof EngineRpcUnavailableError) {
        setError("Debt payoff comparison requires the Python engine RPC worker.");
      } else {
        setError(caught instanceof Error ? caught.message : String(caught));
      }
    } finally {
      setLoading(false);
    }
  }, [config, extraMonthly, hasAnyLoan, includeMortgages, selectedIds]);

  useEffect(() => {
    if (hasRpcSupport() && hasAnyLoan) {
      void runComparison();
    }
  }, [hasAnyLoan, runComparison]);

  const balances = result?.annual_balances ?? [];
  const maxBalance = Math.max(1, ...balances.flatMap((b) => [b.current, b.avalanche, b.snowball]));

  const polylineFor = (key: "current" | "avalanche" | "snowball") =>
    balances
      .map((pt, idx) => {
        const x = 44 + (idx / Math.max(1, balances.length - 1)) * 540;
        const y = 140 - (pt[key] / maxBalance) * 120;
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");

  return (
    <div class="plan-page">
      <section class="panel">
        <div class="section-header-row">
          <div>
            <h2>Debt Payoff Explorer (Avalanche vs. Snowball)</h2>
            <p class="muted small">
              Compare how extra monthly payments reduce lifetime interest and accelerate debt
              freedom using highest-APR Avalanche vs. lowest-balance Snowball.
            </p>
          </div>
          <div class="plan-toolbar__group">
            <button
              type="button"
              class="btn btn--primary btn--sm"
              disabled={loading || !hasAnyLoan}
              onClick={() => void runComparison()}
            >
              {loading ? "Comparing…" : "Compare payoff strategies"}
            </button>
            {onSaveAsScenario && canSaveScenario && extraMonthly > 0 && (
              <button
                type="button"
                class="btn btn--sm"
                onClick={() => {
                  const nextDebts = debts.map((d, idx) => {
                    if (idx !== 0) return d;
                    return {
                      ...d,
                      monthly_payment: Number(d.monthly_payment ?? 0) + Math.max(0, extraMonthly),
                    };
                  });
                  const nextCfg = setPath(config, "debts", nextDebts);
                  onSaveAsScenario(nextCfg, `Accelerated Debt (+${fmtMoney(extraMonthly)}/mo)`);
                }}
              >
                Save as scenario
              </button>
            )}
          </div>
        </div>

        <div class="whatif-controls">
          <label>
            Extra monthly payment ($)
            <input
              type="number"
              min={0}
              step={50}
              value={extraMonthly}
              onInput={(e) => setExtraMonthly(Math.max(0, Number(e.currentTarget.value) || 0))}
            />
          </label>
          <label style={{ flexDirection: "row", alignItems: "center", gap: "8px" }}>
            <input
              type="checkbox"
              checked={includeMortgages}
              onChange={(e) => setIncludeMortgages(e.currentTarget.checked)}
            />
            <span>Include mortgages ({mortgages.length})</span>
          </label>
        </div>

        {debts.length === 0 && mortgages.length === 0 ? (
          <p class="muted small">
            No debts or mortgages configured. Add loans under My Plan → Housing &amp; Debts to
            compare payoff strategies.
          </p>
        ) : (
          debts.length > 0 && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: "10px", marginTop: "8px" }}>
              {debts.map((d) => {
                const id = String(d.id ?? "");
                const checked = selectedIds.includes(id);
                return (
                  <label
                    key={id}
                    class="pill"
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "6px",
                      cursor: "pointer",
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) => {
                        const on = e.currentTarget.checked;
                        setSelectedIds((prev) =>
                          on ? [...new Set([...prev, id])] : prev.filter((x) => x !== id),
                        );
                      }}
                    />
                    <span>
                      {String(d.name ?? id)} ({fmtMoney(Number(d.balance ?? 0))} @{" "}
                      {(Number(d.interest_rate ?? 0) * 100).toFixed(2)}%)
                    </span>
                  </label>
                );
              })}
            </div>
          )
        )}

        {error && (
          <p class="error small" role="alert" style={{ marginTop: "10px" }}>
            {error}
          </p>
        )}
      </section>

      {result && (
        <>
          {result.warnings.length > 0 && (
            <section class="panel">
              {result.warnings.map((w, idx) => (
                <output key={`${idx}-${w}`} class="error small" style={{ display: "block" }}>
                  {w}
                </output>
              ))}
            </section>
          )}

          <section class="panel">
            <h2>Strategy Comparison</h2>
            <div class="table-wrap">
              <table class="review-data-table">
                <thead>
                  <tr>
                    <th>Strategy</th>
                    <th class="num-col">Months</th>
                    <th class="num-col">Payoff Year</th>
                    <th class="num-col">Total Interest</th>
                    <th class="num-col">Total Paid</th>
                    <th class="num-col">Interest Saved</th>
                    <th class="num-col">Time Saved</th>
                  </tr>
                </thead>
                <tbody>
                  <StrategyRow label="Current payments" summary={result.strategies.current} />
                  <StrategyRow
                    label="Avalanche (Highest APR first)"
                    summary={result.strategies.avalanche}
                  />
                  <StrategyRow
                    label="Snowball (Lowest balance first)"
                    summary={result.strategies.snowball}
                  />
                </tbody>
              </table>
            </div>
          </section>

          {balances.length > 1 && (
            <section class="panel">
              <h2>Remaining Debt Balance Trajectory</h2>
              <div class="chart-legend">
                <span class="legend-item">
                  <span
                    class="legend-swatch legend-swatch--line"
                    style={{ background: "var(--fg-muted)" }}
                  />
                  Current
                </span>
                <span class="legend-item">
                  <span
                    class="legend-swatch legend-swatch--line"
                    style={{ background: "var(--accent)" }}
                  />
                  Avalanche
                </span>
                <span class="legend-item">
                  <span
                    class="legend-swatch legend-swatch--line"
                    style={{ background: "var(--good)" }}
                  />
                  Snowball
                </span>
              </div>
              <svg
                viewBox="0 0 600 165"
                class="chart"
                role="img"
                aria-label="Debt payoff trajectories"
              >
                {[0, 0.5, 1].map((frac) => {
                  const y = 140 - frac * 120;
                  return (
                    <g key={frac}>
                      <line
                        x1={44}
                        x2={584}
                        y1={y}
                        y2={y}
                        stroke="currentColor"
                        stroke-opacity="0.12"
                      />
                      <text x={38} y={y + 3} text-anchor="end" font-size="10" fill="currentColor">
                        {fmtMoney(maxBalance * frac)}
                      </text>
                    </g>
                  );
                })}
                <polyline
                  fill="none"
                  stroke="var(--fg-muted)"
                  stroke-width="2"
                  stroke-dasharray="4 3"
                  points={polylineFor("current")}
                />
                <polyline
                  fill="none"
                  stroke="var(--accent)"
                  stroke-width="2.5"
                  points={polylineFor("avalanche")}
                />
                <polyline
                  fill="none"
                  stroke="var(--good)"
                  stroke-width="2.5"
                  points={polylineFor("snowball")}
                />
                <text x={44} y={156} font-size="10" fill="currentColor">
                  {balances[0]?.year}
                </text>
                <text x={584} y={156} text-anchor="end" font-size="10" fill="currentColor">
                  {balances.at(-1)?.year}
                </text>
              </svg>
            </section>
          )}
        </>
      )}
    </div>
  );
}

export { getPath };
