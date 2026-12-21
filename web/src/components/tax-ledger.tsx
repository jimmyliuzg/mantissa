import type { CashFlowRow } from "@engine";
import { useMemo, useState } from "preact/hooks";
import { nearestIndex, useElementWidth, xTickIndices } from "../lib/chart-utils";
import { fmtMoney, fmtPct } from "../lib/format";
import { ChartTooltip } from "./chart-tooltip";

interface TaxLedgerProps {
  rows: CashFlowRow[];
  retirementYear?: number;
  units: string;
}

const H = 210;
const M = { top: 18, right: 16, bottom: 28, left: 60 };

export function TaxLedger({ rows, retirementYear, units }: TaxLedgerProps) {
  const [wrapRef, width] = useElementWidth<HTMLDivElement>(880);
  const [cursor, setCursor] = useState<number | null>(null);
  const [phaseFilter, setPhaseFilter] = useState<"all" | "working" | "retired" | "gaps">("all");
  const [query, setQuery] = useState("");

  const filtered = useMemo(() => {
    const q = query.trim();
    return rows.filter((row) => {
      if (phaseFilter === "working" && retirementYear && row.year >= retirementYear) return false;
      if (phaseFilter === "retired" && retirementYear && row.year < retirementYear) return false;
      if (phaseFilter === "gaps" && !(row.fundingShortfall && row.fundingShortfall > 0))
        return false;
      if (q && !String(row.year).includes(q) && !String(row.primaryAge).includes(q)) return false;
      return true;
    });
  }, [rows, phaseFilter, query, retirementYear]);

  if (rows.length === 0) return <p class="muted">No annual rows available.</p>;

  const innerW = width - M.left - M.right;
  const innerH = H - M.top - M.bottom;
  const groupW = innerW / rows.length;
  const barW = Math.max(2, Math.min(groupW * 0.6, 18));
  const xAt = (i: number) => M.left + (i + 0.5) * groupW;
  const maxTax = Math.max(...rows.map((r) => r.taxes), 1) * 1.1;
  const yAt = (v: number) => M.top + innerH - (v / maxTax) * innerH;
  const yTicks = [0, maxTax / 2, maxTax];
  const xTicks = xTickIndices(rows.length, innerW);

  const idx = cursor;
  const cur = idx !== null ? rows[idx] : undefined;

  const firstRow = rows[0];
  if (!firstRow) return <p class="muted">No annual rows available.</p>;

  const totalTaxes = rows.reduce((sum, r) => sum + r.taxes, 0);
  const totalFed = rows.reduce((sum, r) => sum + (r.federalTax ?? 0), 0);
  const totalState = rows.reduce((sum, r) => sum + (r.stateTax ?? 0), 0);
  const totalPayroll = rows.reduce((sum, r) => sum + (r.payrollTax ?? 0), 0);
  const totalIrmaa = rows.reduce((sum, r) => sum + (r.irmaaSurcharge ?? 0), 0);
  const totalRmd = rows.reduce((sum, r) => sum + (r.rmdTotal ?? 0), 0);
  const hasBreakdown = rows.some((r) => r.federalTax !== undefined);
  const totalGrossInflows = rows.reduce(
    (sum, r) =>
      sum +
      Math.max(0, r.income) +
      Math.max(0, r.withdrawals ?? 0) +
      Math.max(0, r.rothConversionsExecuted ?? 0),
    0,
  );
  const annualRates = rows
    .map((r) => r.effectiveTaxRate)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0);
  const avgEffectiveRate =
    annualRates.length > 0
      ? annualRates.reduce((sum, v) => sum + v, 0) / annualRates.length
      : totalGrossInflows > 0
        ? totalTaxes / totalGrossInflows
        : null;
  const peakTaxRow = rows.reduce((best, r) => (r.taxes > best.taxes ? r : best), firstRow);

  function onPointerMove(e: PointerEvent) {
    const rect = (e.currentTarget as SVGElement).getBoundingClientRect();
    setCursor(nearestIndex(e.clientX - rect.left - M.left, innerW, rows.length));
  }

  function onKeyDown(e: KeyboardEvent) {
    const last = rows.length - 1;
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
    <>
      <section class="panel">
        <h2>Annual taxes</h2>
        <p class="muted small">
          Deterministic tax trajectory in {units} (Live KPI strip shows Monte Carlo median).
          Deterministic cumulative taxes: {fmtMoney(totalTaxes)} · Peak tax year: {peakTaxRow.year}{" "}
          ({fmtMoney(peakTaxRow.taxes)}) · Mean annual effective tax rate:{" "}
          {avgEffectiveRate !== null ? fmtPct(avgEffectiveRate) : "—"}.
        </p>
        {hasBreakdown && (
          <div class="tax-telemetry-strip">
            <span class="pill">Federal: {fmtMoney(totalFed)}</span>
            <span class="pill">State: {fmtMoney(totalState)}</span>
            <span class="pill">Payroll: {fmtMoney(totalPayroll)}</span>
            {totalIrmaa > 0 && <span class="pill">Lifetime IRMAA: {fmtMoney(totalIrmaa)}</span>}
            {totalRmd > 0 && <span class="pill">Cumulative RMDs: {fmtMoney(totalRmd)}</span>}
          </div>
        )}
        <div class="chart-wrap" ref={wrapRef}>
          <svg
            width={width}
            height={H}
            viewBox={`0 0 ${width} ${H}`}
            role="img"
            aria-label={`Annual taxes over ${rows.length} years.`}
            class="chart"
            // biome-ignore lint/a11y/noNoninteractiveTabindex: Interactive keyboard cursor lets keyboard users inspect individual years.
            tabIndex={0}
            onPointerMove={onPointerMove}
            onPointerLeave={() => setCursor(null)}
            onKeyDown={onKeyDown}
            onBlur={() => setCursor(null)}
          >
            {yTicks.map((v) => (
              <line
                key={v}
                x1={M.left}
                x2={width - M.right}
                y1={yAt(v)}
                y2={yAt(v)}
                stroke="currentColor"
                stroke-opacity="0.1"
              />
            ))}
            {rows.map((row, i) => (
              <rect
                key={row.year}
                x={xAt(i) - barW / 2}
                y={yAt(row.taxes)}
                width={barW}
                height={Math.max(0, yAt(0) - yAt(row.taxes))}
                class="series series--taxes-bar"
              />
            ))}
            {cur && idx !== null && (
              <line x1={xAt(idx)} x2={xAt(idx)} y1={M.top} y2={H - M.bottom} class="chart-guide" />
            )}
            {yTicks.map((v) => (
              <text
                key={v}
                x={M.left - 6}
                y={yAt(v) + 3}
                text-anchor="end"
                font-size="10"
                fill="currentColor"
              >
                {fmtMoney(v)}
              </text>
            ))}
            {xTicks.map((i) => {
              const row = rows[i];
              if (!row) return null;
              return (
                <text
                  key={i}
                  x={xAt(i)}
                  y={H - 8}
                  text-anchor="middle"
                  font-size="10"
                  fill="currentColor"
                >
                  {row.year}
                </text>
              );
            })}
          </svg>
          {cur && idx !== null && (
            <ChartTooltip
              x={xAt(idx)}
              chartWidth={width}
              title={`${cur.year} · age ${cur.primaryAge}${cur.filingStatus ? ` (${cur.filingStatus.toUpperCase()})` : ""}`}
              rows={[
                { label: "Total taxes", value: fmtMoney(cur.taxes), color: "var(--series-taxes)" },
                ...(cur.federalTax !== undefined
                  ? [{ label: "Federal", value: fmtMoney(cur.federalTax) }]
                  : []),
                ...(cur.stateTax !== undefined && cur.stateTax > 0
                  ? [{ label: "State", value: fmtMoney(cur.stateTax) }]
                  : []),
                ...(cur.payrollTax !== undefined && cur.payrollTax > 0
                  ? [{ label: "Payroll (FICA)", value: fmtMoney(cur.payrollTax) }]
                  : []),
                ...(cur.marginalFederalRate !== undefined && cur.marginalFederalRate > 0
                  ? [{ label: "Marginal fed rate", value: fmtPct(cur.marginalFederalRate) }]
                  : []),
                ...(cur.irmaaSurcharge !== undefined && cur.irmaaSurcharge > 0
                  ? [{ label: "IRMAA surcharge", value: fmtMoney(cur.irmaaSurcharge) }]
                  : []),
                ...(cur.rmdTotal !== undefined && cur.rmdTotal > 0
                  ? [{ label: "RMD withdrawn", value: fmtMoney(cur.rmdTotal) }]
                  : []),
                ...(cur.magiNominal !== undefined
                  ? [{ label: "MAGI (nominal)", value: fmtMoney(cur.magiNominal) }]
                  : []),
                ...(cur.ordinaryIncomeNominal !== undefined
                  ? [
                      {
                        label: "Ordinary income (nominal)",
                        value: fmtMoney(cur.ordinaryIncomeNominal),
                      },
                    ]
                  : []),
                ...(cur.capitalGainsNominal !== undefined && cur.capitalGainsNominal > 0
                  ? [
                      {
                        label: "Capital gains (nominal)",
                        value: fmtMoney(cur.capitalGainsNominal),
                      },
                    ]
                  : []),
                ...(cur.acaSubsidy !== undefined && cur.acaSubsidy > 0
                  ? [
                      {
                        label: "ACA subsidy",
                        value: fmtMoney(cur.acaSubsidy),
                        color: "var(--good)",
                      },
                    ]
                  : []),
              ]}
            />
          )}
        </div>
      </section>

      <section class="panel">
        <h2>Year-by-year ledger</h2>
        <div class="ledger-controls">
          <div class="plan-toolbar__group">
            {(
              [
                ["all", `All (${rows.length})`],
                ...(retirementYear
                  ? ([
                      ["working", "Pre-retirement"],
                      ["retired", "Retirement"],
                    ] as const)
                  : []),
                ["gaps", "Funding gaps"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                class={`btn btn--sm ${phaseFilter === key ? "btn--primary" : ""}`}
                aria-pressed={phaseFilter === key}
                onClick={() => setPhaseFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>
          <label class="small muted">
            Filter year or age:{" "}
            <input
              type="search"
              placeholder="e.g. 2045 or 65"
              value={query}
              onInput={(e) => setQuery(e.currentTarget.value)}
            />
          </label>
        </div>

        <div class="table-wrap">
          <table class="review-data-table">
            <thead>
              <tr>
                <th>Year</th>
                <th>Age</th>
                <th>Filing</th>
                <th class="num-col">Income</th>
                <th class="num-col">Spending</th>
                <th class="num-col">Taxes</th>
                {hasBreakdown && <th class="num-col">Fed / State / FICA</th>}
                {hasBreakdown && <th class="num-col">RMD / IRMAA</th>}
                <th class="num-col">Withdrawals</th>
                <th class="num-col">Net flow</th>
                <th class="num-col">Net worth</th>
              </tr>
            </thead>
            <tbody>
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={hasBreakdown ? 11 : 9} class="muted">
                    No matching years.
                  </td>
                </tr>
              ) : (
                filtered.map((row) => (
                  <tr key={row.year}>
                    <th>{row.year}</th>
                    <td>
                      {row.spouseAge !== null
                        ? `${row.primaryAge} / ${row.spouseAge}`
                        : row.primaryAge}
                    </td>
                    <td>{row.filingStatus ? row.filingStatus.toUpperCase() : "—"}</td>
                    <td class="num-col">{fmtMoney(row.income)}</td>
                    <td class="num-col">{fmtMoney(row.expenses)}</td>
                    <td class="num-col">{fmtMoney(row.taxes)}</td>
                    {hasBreakdown && (
                      <td class="num-col small">
                        {fmtMoney(row.federalTax ?? 0)} / {fmtMoney(row.stateTax ?? 0)} /{" "}
                        {fmtMoney(row.payrollTax ?? 0)}
                      </td>
                    )}
                    {hasBreakdown && (
                      <td class="num-col small">
                        {row.rmdTotal ? fmtMoney(row.rmdTotal) : "—"} /{" "}
                        {row.irmaaSurcharge ? fmtMoney(row.irmaaSurcharge) : "—"}
                      </td>
                    )}
                    <td class="num-col">
                      {row.withdrawals !== undefined ? fmtMoney(row.withdrawals) : "—"}
                    </td>
                    <td class="num-col">{fmtMoney(row.netCashFlow)}</td>
                    <td class="num-col">{fmtMoney(row.netWorth)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}
