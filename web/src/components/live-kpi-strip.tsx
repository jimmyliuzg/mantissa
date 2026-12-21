import type { MacroScenario, RunResult } from "@engine";
import { fmtMoney, fmtPct } from "../lib/format";
import type { ScenarioSummaryMetrics } from "../lib/scenarios";
import { successTone } from "../lib/success";
import type { EngineState } from "../state/plan-store";

interface LiveKpiStripProps {
  result: RunResult | null;
  state: EngineState;
  isCurrent: boolean;
  macroScenario: MacroScenario;
  baselineSummary?: ScenarioSummaryMetrics;
  activeIsBaseline: boolean;
  canUndo?: boolean;
  onUndo?: () => void;
  onJumpOverview: () => void;
  onJumpScenarios: () => void;
}

const MACRO_BADGE: Record<MacroScenario, string> = {
  optimistic: "Optimistic",
  mean: "Average",
  pessimistic: "Pessimistic",
};

export function LiveKpiStrip({
  result,
  state,
  isCurrent,
  macroScenario,
  baselineSummary,
  activeIsBaseline,
  canUndo = false,
  onUndo,
  onJumpOverview,
  onJumpScenarios,
}: LiveKpiStripProps) {
  const mcPending = Boolean(result?.mcPending);
  const busy = state.kind === "loading" || state.kind === "running";

  // Deterministic fallbacks give immediate visual feedback while Monte Carlo finishes.
  const detFinalNw = result?.cashFlow.at(-1)?.netWorth;
  const detTotalTaxes = result?.cashFlow.reduce((sum, r) => sum + r.taxes, 0);

  const adjusted = result?.outcomes?.adjusted_spending_met_rate ?? result?.kpis.successRate ?? null;
  const planned = result?.outcomes?.planned_spending_met_rate ?? null;
  const access = result?.outcomes?.account_access_met_rate ?? null;
  const finalNw =
    result && !mcPending ? result.kpis.medianFinalNetWorth : (detFinalNw ?? undefined);
  const lifetimeTaxes =
    result && !mcPending ? result.kpis.medianLifetimeTaxes : (detTotalTaxes ?? undefined);

  const statusText =
    state.kind === "error"
      ? "Error"
      : state.kind === "loading"
        ? "Loading engine…"
        : mcPending
          ? "Deterministic live · MC running…"
          : busy
            ? "Recalculating…"
            : isCurrent
              ? "Live"
              : "Updating…";

  const statusTone =
    state.kind === "error" ? "bad" : busy || !isCurrent ? "warn" : ("good" as const);

  const deltaAdjusted =
    !activeIsBaseline &&
    isCurrent &&
    baselineSummary &&
    baselineSummary.adjustedFunded !== null &&
    adjusted !== null &&
    !mcPending
      ? adjusted - baselineSummary.adjustedFunded
      : null;

  const deltaNw =
    !activeIsBaseline && isCurrent && baselineSummary && finalNw !== undefined && !mcPending
      ? finalNw - baselineSummary.medianFinalNetWorth
      : null;

  return (
    <section class="live-kpi-strip" aria-label="Live plan metrics" aria-live="polite">
      <div class="live-kpi-strip__items">
        <button
          type="button"
          class="live-kpi-pill"
          data-tone={!result || mcPending ? "neutral" : successTone(adjusted ?? 0)}
          onClick={onJumpOverview}
          title="Adjusted budget funded across Monte Carlo simulations"
        >
          <span class="live-kpi-pill__label">Adjusted funded</span>
          <strong class="live-kpi-pill__value">
            {!result || mcPending ? "…" : fmtPct(adjusted ?? 0)}
          </strong>
          {deltaAdjusted !== null && Math.abs(deltaAdjusted) >= 0.0005 && (
            <span class="live-kpi-pill__delta" data-sign={deltaAdjusted > 0 ? "pos" : "neg"}>
              {deltaAdjusted > 0 ? "+" : ""}
              {(deltaAdjusted * 100).toFixed(1)}pp
            </span>
          )}
        </button>

        <button
          type="button"
          class="live-kpi-pill"
          data-tone={!result || mcPending || planned === null ? "neutral" : successTone(planned)}
          onClick={onJumpOverview}
          title="Planned spending met without cuts"
        >
          <span class="live-kpi-pill__label">Planned met</span>
          <strong class="live-kpi-pill__value">
            {!result || mcPending ? "…" : planned === null ? "—" : fmtPct(planned)}
          </strong>
        </button>

        {(access !== null || (mcPending && Boolean(result?.outcomes))) && (
          <button
            type="button"
            class="live-kpi-pill"
            data-tone={mcPending || access === null ? "neutral" : successTone(access)}
            onClick={onJumpOverview}
            title="Runs with zero early-retirement account-access gaps"
          >
            <span class="live-kpi-pill__label">Account access</span>
            <strong class="live-kpi-pill__value">
              {mcPending || access === null ? "…" : fmtPct(access)}
            </strong>
          </button>
        )}

        <button
          type="button"
          class="live-kpi-pill"
          data-tone="neutral"
          onClick={onJumpOverview}
          title={
            mcPending
              ? "Deterministic final net worth (Monte Carlo median calculating)"
              : "Median final net worth"
          }
        >
          <span class="live-kpi-pill__label">
            {mcPending ? "Final NW (det.)" : "Median final NW"}
          </span>
          <strong class="live-kpi-pill__value">
            {finalNw === undefined ? "…" : fmtMoney(finalNw)}
          </strong>
          {deltaNw !== null && Math.abs(deltaNw) >= 500 && (
            <span class="live-kpi-pill__delta" data-sign={deltaNw > 0 ? "pos" : "neg"}>
              {deltaNw > 0 ? "+" : ""}
              {fmtMoney(deltaNw)}
            </span>
          )}
        </button>

        <button
          type="button"
          class="live-kpi-pill"
          data-tone="neutral"
          onClick={onJumpOverview}
          title={
            mcPending
              ? "Deterministic cumulative taxes (Monte Carlo median calculating)"
              : "Median lifetime taxes"
          }
        >
          <span class="live-kpi-pill__label">{mcPending ? "Taxes (det.)" : "Lifetime taxes"}</span>
          <strong class="live-kpi-pill__value">
            {lifetimeTaxes === undefined ? "…" : fmtMoney(lifetimeTaxes)}
          </strong>
        </button>
      </div>

      <div class="live-kpi-strip__meta">
        {macroScenario !== "mean" && (
          <span class="pill pill--accent">{MACRO_BADGE[macroScenario]}</span>
        )}
        <span class="live-status-dot" data-tone={statusTone}>
          {statusText}
        </span>
        {canUndo && onUndo && (
          <button
            type="button"
            class="btn btn--sm btn--ghost"
            onClick={onUndo}
            title="Undo most recent edit"
          >
            ↩ Undo
          </button>
        )}
        <button type="button" class="btn btn--sm btn--ghost" onClick={onJumpScenarios}>
          Compare
        </button>
      </div>
    </section>
  );
}
