import type { RunResult } from "@engine";
import { fmtMoney, fmtPct } from "./format";

export function cashFlowCsv(result: RunResult): string {
  const keys = [
    "year",
    "primaryAge",
    "spouseAge",
    "income",
    "plannedExpenses",
    "expenses",
    "spendingCut",
    "taxes",
    "withdrawals",
    "contributions",
    "fundingShortfall",
    "fundingShortfallCauses",
    "netCashFlow",
    "netWorth",
  ] as const;
  const cell = (value: unknown) =>
    `"${String(Array.isArray(value) ? value.join("; ") : (value ?? "")).replace(/"/g, '""')}"`;
  return [
    keys.join(","),
    ...result.cashFlow.map((row) => keys.map((key) => cell(row[key])).join(",")),
  ].join("\r\n");
}

export function markdownReport(name: string, result: RunResult): string {
  const o = result.outcomes;
  const units = o
    ? o.monetary_convention === "real"
      ? `${o.base_year} purchasing power (real dollars)`
      : "Nominal dollars"
    : "Plan monetary convention";
  const lines: string[] = [
    `# ${name} — Mantissa Retirement Report`,
    "",
    `- **Generated:** ${new Date(result.generatedAt).toISOString()}`,
    `- **Simulations:** ${result.kpis.numSimulations.toLocaleString()} (${result.mc.method})`,
    `- **Monetary units:** ${units}`,
  ];
  if (result.runMetadata) {
    lines.push(
      `- **Model version:** ${result.runMetadata.model_version} · **Seed:** ${result.runMetadata.effective_seed}`,
    );
    if (result.runMetadata.config_fingerprint) {
      lines.push(`- **Config fingerprint:** \`${result.runMetadata.config_fingerprint}\``);
    }
  }
  lines.push("", "## Goal Outcomes", "", "| Metric | Result |", "|---|---:|");
  if (o) {
    lines.push(
      `| Planned spending met without cuts | ${fmtPct(o.planned_spending_met_rate)} |`,
      `| Adjusted budget funded | ${fmtPct(o.adjusted_spending_met_rate)} |`,
      `| No account-access gaps | ${o.account_access_met_rate === null ? "Unassessed" : fmtPct(o.account_access_met_rate)} |`,
      `| After-estate legacy target met (${fmtMoney(o.legacy_target_base_year)}) | ${o.legacy_target_base_year > 0 ? fmtPct(o.legacy_target_met_rate) : "No target set"} |`,
    );
  }
  lines.push(
    `| Median final net worth | ${fmtMoney(result.kpis.medianFinalNetWorth)} |`,
    `| P10 final net worth | ${fmtMoney(result.kpis.p10FinalNetWorth)} |`,
    `| P90 final net worth | ${fmtMoney(result.kpis.p90FinalNetWorth)} |`,
    `| Median lifetime taxes | ${fmtMoney(result.kpis.medianLifetimeTaxes)} |`,
    `| Combined success (legacy compatibility) | ${fmtPct(result.kpis.successRate)} |`,
  );

  if (result.warnings.length > 0) {
    lines.push("", "## Model Limitations & Warnings", "");
    for (const warning of result.warnings) {
      lines.push(`- ${warning.message}`);
    }
  }

  lines.push(
    "",
    "## Deterministic Annual Cash Flow",
    "",
    "| Year | Age | Income | Spending | Taxes | Net Cash Flow | Net Worth |",
    "|---:|---:|---:|---:|---:|---:|---:|",
  );
  for (const row of result.cashFlow) {
    const age =
      row.spouseAge !== null ? `${row.primaryAge}/${row.spouseAge}` : String(row.primaryAge);
    lines.push(
      `| ${row.year} | ${age} | ${fmtMoney(row.income)} | ${fmtMoney(row.expenses)} | ${fmtMoney(row.taxes)} | ${fmtMoney(row.netCashFlow)} | ${fmtMoney(row.netWorth)} |`,
    );
  }
  lines.push(
    "",
    "---",
    "_Generated locally by Mantissa. Planning software only — not tax, legal, or investment advice._",
    "",
  );
  return lines.join("\n");
}

export function extendedCashFlowCsv(result: RunResult): string {
  const keys = [
    "year",
    "primaryAge",
    "spouseAge",
    "activeState",
    "income",
    "plannedExpenses",
    "expenses",
    "ltcExpenses",
    "medicareBaseExpenses",
    "spendingCut",
    "taxes",
    "federalTax",
    "stateTax",
    "payrollTax",
    "irmaaSurcharge",
    "rmdTotal",
    "inheritedRmdTotal",
    "rothConversionsExecuted",
    "withdrawals",
    "contributions",
    "fundingShortfall",
    "netCashFlow",
    "netWorth",
  ] as const;
  const cell = (value: unknown) =>
    `"${String(Array.isArray(value) ? value.join("; ") : (value ?? "")).replace(/"/g, '""')}"`;
  return [
    keys.join(","),
    ...result.cashFlow.map((row) => keys.map((key) => cell(row[key])).join(",")),
  ].join("\r\n");
}

export function downloadFile(contents: string, name: string, type: string) {
  const url = URL.createObjectURL(new Blob([contents], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
