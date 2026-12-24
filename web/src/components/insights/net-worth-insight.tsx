import type { CashFlowRow } from "@engine";
import { useMemo, useState } from "preact/hooks";
import { nearestIndex, useElementWidth, xTickIndices } from "../../lib/chart-utils";
import { fmtMoney, fmtPct } from "../../lib/format";
import { items } from "../../lib/guided-editor";
import { ChartTooltip } from "../chart-tooltip";

interface NetWorthInsightProps {
  rows: CashFlowRow[];
  config: unknown;
  retirementYear?: number;
  units: string;
}

const H = 260;
const M = { top: 20, right: 16, bottom: 28, left: 64 };

export function NetWorthInsight({ rows, config, retirementYear, units }: NetWorthInsightProps) {
  const [wrapRef, width] = useElementWidth<HTMLDivElement>(880);
  const [cursor, setCursor] = useState<number | null>(null);

  const accounts = useMemo(() => items(config, "accounts"), [config]);
  const mortgages = useMemo(() => items(config, "mortgages"), [config]);
  const debts = useMemo(() => items(config, "debts"), [config]);

  const currentSnapshot = useMemo(() => {
    let liquid = 0;
    let retirement = 0;
    let realEstateAndOther = 0;
    for (const acc of accounts) {
      const bal = Number(acc.balance ?? 0);
      const t = String(acc.type ?? "").toLowerCase();
      const tx = String(acc.tax_treatment ?? "").toLowerCase();
      if (["real_estate", "vehicle", "business"].includes(t)) {
        realEstateAndOther += bal;
      } else if (
        ["pre_tax", "roth", "tax_exempt"].includes(tx) ||
        [
          "401k",
          "trad_401k",
          "trad_ira",
          "roth_ira",
          "roth_401k",
          "403b",
          "457b",
          "roth_403b",
          "roth_457b",
          "inherited_ira",
          "inherited_roth_ira",
          "hsa",
          "529",
        ].includes(t)
      ) {
        retirement += bal;
      } else {
        liquid += bal;
      }
    }
    const mortgageDebt = mortgages.reduce((s, m) => s + Number(m.balance ?? 0), 0);
    const consumerDebt = debts.reduce((s, d) => s + Number(d.balance ?? 0), 0);
    const totalDebt = mortgageDebt + consumerDebt;
    const totalAssets = liquid + retirement + realEstateAndOther;
    return {
      liquid,
      retirement,
      realEstateAndOther,
      totalDebt,
      netWorth: totalAssets - totalDebt,
    };
  }, [accounts, mortgages, debts]);

  const milestones = useMemo(() => {
    const first = rows[0];
    const ret = retirementYear ? (rows.find((r) => r.year >= retirementYear) ?? first) : first;
    const last = rows.at(-1);
    return [
      { label: "Start", row: first },
      { label: "Retirement", row: ret },
      { label: "Longevity", row: last },
    ].filter((m): m is { label: string; row: CashFlowRow } => Boolean(m.row));
  }, [rows, retirementYear]);

  if (rows.length === 0) return <p class="muted">No annual projection rows available.</p>;

  const innerW = width - M.left - M.right;
  const innerH = H - M.top - M.bottom;
  const groupW = innerW / rows.length;
  const barW = Math.max(2, Math.min(groupW * 0.55, 18));
  const xAt = (i: number) => M.left + (i + 0.5) * groupW;

  const assetsSeries = rows.map((r) => r.totalAssets ?? Math.max(0, r.netWorth));
  const liabSeries = rows.map((r) => r.totalLiabilities ?? 0);
  const maxVal = Math.max(...assetsSeries, ...rows.map((r) => r.netWorth), 1) * 1.1;
  const minVal = Math.min(0, ...liabSeries.map((v) => -v), ...rows.map((r) => r.netWorth));
  const span = Math.max(1, maxVal - minVal);
  const yAt = (v: number) => M.top + ((maxVal - v) / span) * innerH;
  const zeroY = yAt(0);
  const yTicks = [minVal, 0, maxVal];
  const xTicks = xTickIndices(rows.length, innerW);

  const nwPath = rows
    .map((r, i) => `${i === 0 ? "M" : "L"} ${xAt(i)} ${yAt(r.netWorth)}`)
    .join(" ");
  const cur = cursor !== null ? rows[cursor] : undefined;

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
    <section class="panel" aria-label="Net worth balance sheet">
      <h2>Net worth &amp; balance sheet</h2>
      <p class="muted small">
        Current balance sheet snapshot and projected assets, liabilities, and tax-bucket mix (
        {units}).
      </p>

      <div class="insight-kpi-grid">
        <div class="insight-kpi-card">
          <span class="small muted">Liquid savings</span>
          <strong>{fmtMoney(currentSnapshot.liquid)}</strong>
        </div>
        <div class="insight-kpi-card">
          <span class="small muted">Retirement accounts</span>
          <strong>{fmtMoney(currentSnapshot.retirement)}</strong>
        </div>
        <div class="insight-kpi-card">
          <span class="small muted">Real estate &amp; other</span>
          <strong>{fmtMoney(currentSnapshot.realEstateAndOther)}</strong>
        </div>
        <div class="insight-kpi-card">
          <span class="small muted">Total debt</span>
          <strong>{fmtMoney(currentSnapshot.totalDebt)}</strong>
        </div>
        <div class="insight-kpi-card">
          <span class="small muted">Opening net worth</span>
          <strong>{fmtMoney(currentSnapshot.netWorth)}</strong>
        </div>
      </div>

      <div class="chart-legend">
        <span class="legend-item">
          <span class="legend-swatch" style={{ background: "var(--series-income)" }} />
          Total assets
        </span>
        <span class="legend-item">
          <span class="legend-swatch" style={{ background: "var(--series-taxes)" }} />
          Total debt &amp; liabilities
        </span>
        <span class="legend-item">
          <span
            class="legend-swatch legend-swatch--line"
            style={{ background: "var(--series-networth)" }}
          />
          Net worth
        </span>
      </div>

      <div class="chart-wrap" ref={wrapRef}>
        <svg
          width={width}
          height={H}
          viewBox={`0 0 ${width} ${H}`}
          role="img"
          aria-label={`Projected net worth over ${rows.length} years.`}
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
              stroke-opacity={v === 0 ? "0.25" : "0.1"}
            />
          ))}
          {rows.map((r, i) => {
            const assets = assetsSeries[i] ?? 0;
            const liab = liabSeries[i] ?? 0;
            return (
              <g key={r.year}>
                <rect
                  x={xAt(i) - barW / 2}
                  y={yAt(assets)}
                  width={barW}
                  height={Math.max(0, zeroY - yAt(assets))}
                  fill="var(--series-income)"
                  fill-opacity="0.35"
                />
                {liab > 0 && (
                  <rect
                    x={xAt(i) - barW / 2}
                    y={zeroY}
                    width={barW}
                    height={Math.max(0, yAt(-liab) - zeroY)}
                    fill="var(--series-taxes)"
                    fill-opacity="0.55"
                  />
                )}
              </g>
            );
          })}
          <path d={nwPath} fill="none" stroke="var(--series-networth)" stroke-width="2" />
          {cur && cursor !== null && (
            <line
              x1={xAt(cursor)}
              x2={xAt(cursor)}
              y1={M.top}
              y2={H - M.bottom}
              class="chart-guide"
            />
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
        {cur && cursor !== null && (
          <ChartTooltip
            x={xAt(cursor)}
            chartWidth={width}
            title={`${cur.year} · age ${cur.primaryAge}`}
            rows={[
              {
                label: "Total assets",
                value: fmtMoney(cur.totalAssets ?? Math.max(0, cur.netWorth)),
                color: "var(--series-income)",
              },
              {
                label: "Total liabilities",
                value: fmtMoney(cur.totalLiabilities ?? 0),
                color: "var(--series-taxes)",
              },
              {
                label: "Net worth",
                value: fmtMoney(cur.netWorth),
                color: "var(--series-networth)",
              },
              ...(cur.netWorthAfterEstate != null
                ? [{ label: "After estate tax", value: fmtMoney(cur.netWorthAfterEstate) }]
                : []),
            ]}
          />
        )}
      </div>

      {milestones.length > 0 && (
        <div class="table-wrap" style={{ marginTop: "14px" }}>
          <table class="review-data-table">
            <caption>Tax-bucket allocation at key milestones</caption>
            <thead>
              <tr>
                <th>Milestone</th>
                <th class="num-col">Year / Age</th>
                <th class="num-col">Pre-tax</th>
                <th class="num-col">Roth</th>
                <th class="num-col">Taxable</th>
                <th class="num-col">Tax-exempt / Other</th>
                <th class="num-col">Net worth</th>
              </tr>
            </thead>
            <tbody>
              {milestones.map(({ label, row }) => {
                const b = row.balancesByTreatment ?? {
                  preTax: 0,
                  roth: 0,
                  taxable: 0,
                  taxExempt: 0,
                  other: 0,
                };
                const total = Math.max(1, b.preTax + b.roth + b.taxable + b.taxExempt + b.other);
                return (
                  <tr key={label}>
                    <th>{label}</th>
                    <td class="num-col">
                      {row.year} (age {row.primaryAge})
                    </td>
                    <td class="num-col">
                      {fmtMoney(b.preTax)}{" "}
                      <span class="muted small">({fmtPct(b.preTax / total)})</span>
                    </td>
                    <td class="num-col">
                      {fmtMoney(b.roth)} <span class="muted small">({fmtPct(b.roth / total)})</span>
                    </td>
                    <td class="num-col">
                      {fmtMoney(b.taxable)}{" "}
                      <span class="muted small">({fmtPct(b.taxable / total)})</span>
                    </td>
                    <td class="num-col">{fmtMoney(b.taxExempt + b.other)}</td>
                    <td class="num-col">{fmtMoney(row.netWorth)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
