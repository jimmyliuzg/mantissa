import type { MacroScenario, RunResult } from "@engine";
import { fmtMoney, fmtPct } from "../lib/format";
import type { ScenarioSummaryMetrics } from "../lib/scenarios";
import { successTone } from "../lib/success";
import type { EngineState } from "../state/plan-store";

interface LiveKpiStripProps {
  result: RunResult | null;
  state: EngineState;
  isCurrent: boolean;
  macroScenario?: MacroScenario;
  baselineSummary?: ScenarioSummaryMetrics;
  activeIsBaseline: boolean;
  onJumpOverview: () => void;
  onJumpCashFlow?: () => void;
  onJumpTaxes?: () => void;
  onJumpScenarios: () => void;
}

export function LiveKpiStrip({
  result,
  state,
  isCurrent,
  baselineSummary,
  activeIsBaseline,
  onJumpOverview,
  onJumpCashFlow,
  onJumpTaxes,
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
          ? "Cash flow live · MC running…"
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
    <section
      class={`live-kpi-strip ${busy ? "live-kpi-strip--busy" : ""}`}
      aria-label="Live plan metrics"
      aria-live="polite"
    >
      {busy && (
        <div class="live-kpi-strip__progress" aria-hidden="true">
          <span />
        </div>
      )}
      <div class="live-kpi-strip__items">
        <button
          type="button"
          class="live-kpi-pill"
          data-tone={!result || mcPending ? "neutral" : successTone(adjusted ?? 0)}
          onClick={onJumpOverview}
          title="Adjusted budget funded across Monte Carlo simulations — open Overview"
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
          title="Planned spending met without cuts — open Overview"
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
            onClick={onJumpCashFlow ?? onJumpOverview}
            title="Runs with zero early-retirement account-access gaps — open Cash Flow & Liquidity Bridge"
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
              : "Median final net worth — open Overview"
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
          onClick={onJumpTaxes ?? onJumpOverview}
          title={
            mcPending
              ? "Deterministic cumulative taxes (Monte Carlo median calculating)"
              : "Median lifetime taxes — open Taxes & Ledger"
          }
        >
          <span class="live-kpi-pill__label">{mcPending ? "Taxes (det.)" : "Lifetime taxes"}</span>
          <strong class="live-kpi-pill__value">
            {lifetimeTaxes === undefined ? "…" : fmtMoney(lifetimeTaxes)}
          </strong>
        </button>
      </div>

      <div class="live-kpi-strip__meta">
        <span class="live-status-dot" data-tone={statusTone}>
          {statusText}
        </span>
        <button type="button" class="btn btn--sm btn--ghost" onClick={onJumpScenarios}>
          Compare
        </button>
      </div>
    </section>
  );
}
