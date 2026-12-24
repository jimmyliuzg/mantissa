import type { GoalOutcomes, Kpis } from "@engine";
import { fmtMoney, fmtPct } from "../lib/format";
import { successTone } from "../lib/success";

interface KpiRowProps {
  kpis: Kpis;
  outcomes?: GoalOutcomes;
  mcPending?: boolean;
  compactOverview?: boolean;
}

type KpiItem = {
  label: string;
  value: string;
  tone?: "good" | "warn" | "bad" | "neutral";
};

export function KpiRow({
  kpis,
  outcomes,
  mcPending = false,
  compactOverview = false,
}: KpiRowProps) {
  const pendingValue = "Calculating…";
  const headlineFinancials: KpiItem[] = [
    {
      label: "Median final net worth",
      value: mcPending ? pendingValue : fmtMoney(kpis.medianFinalNetWorth),
    },
    {
      label: "P10 final net worth",
      value: mcPending ? pendingValue : fmtMoney(kpis.p10FinalNetWorth),
      tone: "neutral",
    },
    {
      label: "P90 final net worth",
      value: mcPending ? pendingValue : fmtMoney(kpis.p90FinalNetWorth),
      tone: mcPending ? "neutral" : "good",
    },
    {
      label: "Median lifetime taxes",
      value: mcPending ? pendingValue : fmtMoney(kpis.medianLifetimeTaxes),
    },
  ];

  const detailedMetrics: KpiItem[] = [
    {
      label: kpis.provisional
        ? "Provisional combined success (legacy)"
        : "Combined success (legacy)",
      value: mcPending ? pendingValue : fmtPct(kpis.successRate),
      tone: "neutral",
    },
    {
      label: "Out-of-savings rate (legacy)",
      value: mcPending ? pendingValue : fmtPct(kpis.outOfSavingsRate),
      tone: mcPending ? "neutral" : kpis.outOfSavingsRate > 0.1 ? "bad" : "neutral",
    },
    ...(kpis.accessAssessed === false
      ? [{ label: "Account access", value: "Unassessed", tone: "warn" as const }]
      : []),
    ...(kpis.spendingCutFrequency === undefined
      ? []
      : [
          {
            label: "Runs needing spending cuts",
            value: mcPending ? pendingValue : fmtPct(kpis.spendingCutFrequency),
          },
          {
            label: "Median years with cuts",
            value: mcPending ? pendingValue : String(kpis.medianYearsWithSpendingCuts ?? 0),
          },
          {
            label: "Deepest annual spending cut",
            value: mcPending ? pendingValue : fmtPct(kpis.maximumSpendingCutFraction ?? 0),
          },
        ]),
    ...(kpis.accessFailureRate === undefined
      ? []
      : [
          {
            label: "Account access failure rate",
            value: mcPending ? pendingValue : fmtPct(kpis.accessFailureRate),
            tone: mcPending
              ? ("neutral" as const)
              : kpis.accessFailureRate > 0
                ? ("warn" as const)
                : ("neutral" as const),
          },
        ]),
    ...(kpis.portfolioDepletionRate === undefined
      ? []
      : [
          {
            label: "Portfolio depletion rate",
            value: mcPending ? pendingValue : fmtPct(kpis.portfolioDepletionRate),
            tone: mcPending
              ? ("neutral" as const)
              : kpis.portfolioDepletionRate > 0.1
                ? ("bad" as const)
                : ("neutral" as const),
          },
        ]),
    {
      label: "Simulations",
      value: mcPending ? pendingValue : kpis.numSimulations.toLocaleString(),
      tone: "neutral",
    },
  ];

  const primary: KpiItem[] = outcomes
    ? [
        {
          label: "Planned spending met without cuts",
          value: mcPending ? pendingValue : fmtPct(outcomes.planned_spending_met_rate),
          tone: mcPending ? "neutral" : successTone(outcomes.planned_spending_met_rate),
        },
        {
          label: "Adjusted budget funded",
          value: mcPending ? pendingValue : fmtPct(outcomes.adjusted_spending_met_rate),
          tone: mcPending ? "neutral" : successTone(outcomes.adjusted_spending_met_rate),
        },
        {
          label: "No account-access gaps",
          value: mcPending
            ? pendingValue
            : outcomes.account_access_met_rate === null
              ? "Unassessed"
              : fmtPct(outcomes.account_access_met_rate),
          tone: mcPending
            ? "neutral"
            : outcomes.account_access_met_rate === null
              ? "warn"
              : successTone(outcomes.account_access_met_rate),
        },
        {
          label: "After-estate legacy target met",
          value: mcPending
            ? pendingValue
            : outcomes.legacy_target_base_year > 0
              ? fmtPct(outcomes.legacy_target_met_rate)
              : "No target set",
          tone: mcPending
            ? "neutral"
            : outcomes.legacy_target_base_year > 0
              ? successTone(outcomes.legacy_target_met_rate)
              : "neutral",
        },
      ]
    : [];

  const cards = (rows: KpiItem[], secondary = false) => (
    <ul class={`kpi-row ${secondary ? "kpi-row--secondary" : ""}`}>
      {rows.map((it) => (
        <li key={it.label} class="kpi" data-tone={it.tone ?? "neutral"}>
          <span class="kpi-label">{it.label}</span>
          <span class="kpi-value">{it.value}</span>
        </li>
      ))}
    </ul>
  );

  if (compactOverview && outcomes) {
    const overviewCards: KpiItem[] = [
      {
        label: "P10 final net worth",
        value: mcPending ? pendingValue : fmtMoney(kpis.p10FinalNetWorth),
        tone: "neutral",
      },
      {
        label: "P90 final net worth",
        value: mcPending ? pendingValue : fmtMoney(kpis.p90FinalNetWorth),
        tone: mcPending ? "neutral" : "good",
      },
      {
        label: "After-estate legacy target met",
        value: mcPending
          ? pendingValue
          : outcomes.legacy_target_base_year > 0
            ? fmtPct(outcomes.legacy_target_met_rate)
            : "No target set",
        tone: mcPending
          ? "neutral"
          : outcomes.legacy_target_base_year > 0
            ? successTone(outcomes.legacy_target_met_rate)
            : "neutral",
      },
      kpis.spendingCutFrequency !== undefined
        ? {
            label: "Runs needing spending cuts",
            value: mcPending ? pendingValue : fmtPct(kpis.spendingCutFrequency),
            tone: mcPending ? "neutral" : kpis.spendingCutFrequency > 0.25 ? "warn" : "neutral",
          }
        : {
            label: "Out-of-savings rate (legacy)",
            value: mcPending ? pendingValue : fmtPct(kpis.outOfSavingsRate),
            tone: mcPending ? "neutral" : kpis.outOfSavingsRate > 0.1 ? "bad" : "neutral",
          },
    ];
    return (
      <>
        {cards(overviewCards)}
        <details class="kpi-more">
          <summary>Spending cuts, access details and compatibility metrics</summary>
          {cards(detailedMetrics, true)}
        </details>
      </>
    );
  }

  return (
    <>
      {outcomes && cards(primary)}
      {outcomes ? (
        <>
          {cards(headlineFinancials, true)}
          <details class="kpi-more">
            <summary>Spending cuts, access details and compatibility metrics</summary>
            {cards(detailedMetrics, true)}
          </details>
        </>
      ) : (
        cards([...headlineFinancials, ...detailedMetrics], true)
      )}
    </>
  );
}
