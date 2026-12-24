import type { RunResult } from "@engine";
import { useState } from "preact/hooks";
import { fmtMoney, fmtPct } from "../lib/format";
import { successTone } from "../lib/success";

const CAUSE_PHRASES: Record<string, string> = {
  account_access: "early-retirement account access restrictions",
  unassessed_access: "unassessed account access",
  liquid_capital: "spendable portfolio depletion",
  housing_purchase: "housing purchase funding",
  funding_gap: "combined funding gaps",
};

interface PlanVerdictProps {
  result: RunResult;
  mcPending?: boolean;
  units: string;
  onRefine: (path: string) => void;
}

function humanPath(path: string) {
  return path
    .replace(/accounts\[(\d+)\]/g, (_, index: string) => `Account ${Number(index) + 1}`)
    .replace(/[._]/g, " ")
    .replace(/\b\w/g, (character) => character.toUpperCase());
}

/**
 * Concise plain-English plan health verdict plus an elevated next-steps banner
 * when the active plan still has provisional or missing inputs (e.g. from the Wizard).
 */
export function PlanVerdict({ result, mcPending = false, units, onRefine }: PlanVerdictProps) {
  const [dismissedReadiness, setDismissedReadiness] = useState(false);

  const outcomes = result.outcomes;
  const adjusted = outcomes?.adjusted_spending_met_rate ?? result.kpis.successRate;
  const planned = outcomes?.planned_spending_met_rate ?? null;
  const access = outcomes?.account_access_met_rate ?? null;
  const tone = mcPending ? "info" : successTone(adjusted);

  const gapYears = outcomes ? Object.keys(outcomes.first_funding_shortfall_year_counts).sort() : [];
  const topCauseEntry = outcomes
    ? Object.entries(outcomes.first_funding_shortfall_cause_counts).sort((a, b) => b[1] - a[1])[0]
    : undefined;

  let headline = "";
  let detail = "";

  if (mcPending) {
    const detFinal = result.cashFlow.at(-1)?.netWorth;
    headline = "Deterministic cash flow is ready — Monte Carlo probabilities are updating…";
    detail =
      detFinal !== undefined
        ? `Projected deterministic final net worth is ${fmtMoney(detFinal)} (${units}).`
        : "Waiting for market simulation ranges.";
  } else {
    const statusLabel =
      tone === "good"
        ? "On track"
        : tone === "warn"
          ? "Borderline — worth stress-testing"
          : "At risk of funding shortfall";
    headline = `${statusLabel}: ${fmtPct(adjusted)} of simulations fund the adjusted budget.`;

    const parts: string[] = [];
    if (planned !== null) {
      parts.push(`Planned spending met without cuts in ${fmtPct(planned)} of runs.`);
    }
    if (gapYears.length > 0) {
      const causeText = topCauseEntry
        ? ` (most often ${CAUSE_PHRASES[topCauseEntry[0]] ?? topCauseEntry[0]})`
        : "";
      parts.push(`Earliest shortfall appears in ${gapYears[0]}${causeText}.`);
    } else if (outcomes) {
      parts.push("No funding shortfalls occurred across simulated runs.");
    }
    if (access === null && outcomes) {
      parts.push("Early-retirement account access is unassessed until accounts are broken down.");
    } else if (access !== null && access < 0.99) {
      parts.push(`Account access clear in ${fmtPct(access)} of runs.`);
    }
    parts.push(`Median final net worth: ${fmtMoney(result.kpis.medianFinalNetWorth)} (${units}).`);
    detail = parts.join(" ");
  }

  const actionableItems = (result.inputReadiness?.items ?? []).filter(
    (item) => item.status !== "provided",
  );
  const showProvisionalBanner =
    Boolean(result.inputReadiness?.provisional) &&
    actionableItems.length > 0 &&
    !dismissedReadiness;

  return (
    <>
      <section class="plan-verdict" data-tone={tone} aria-label="Plan health summary">
        <div class="plan-verdict__body">
          <strong class="plan-verdict__headline">{headline}</strong>
          <p class="plan-verdict__detail muted small">{detail}</p>
        </div>
      </section>

      {showProvisionalBanner && (
        <section class="readiness-callout" aria-label="Finish setting up your plan">
          <div class="readiness-callout__head">
            <div>
              <strong>Finish refining this estimate</strong>
              <p class="muted small">
                {actionableItems.length} estimated or missing input
                {actionableItems.length === 1 ? "" : "s"} can improve accuracy before making
                decisions.
              </p>
            </div>
            <button
              type="button"
              class="btn btn--sm btn--ghost"
              aria-label="Dismiss setup suggestions"
              onClick={() => setDismissedReadiness(true)}
            >
              Dismiss
            </button>
          </div>
          <div class="readiness-callout__chips">
            {actionableItems.slice(0, 4).map((item) => (
              <button
                key={item.path}
                type="button"
                class="btn btn--sm"
                title={item.detail}
                onClick={() => onRefine(item.path)}
              >
                Refine {humanPath(item.path)} →
              </button>
            ))}
          </div>
        </section>
      )}
    </>
  );
}
