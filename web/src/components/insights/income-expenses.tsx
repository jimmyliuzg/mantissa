import type { CashFlowRow } from "@engine";
import { useMemo, useState } from "preact/hooks";
import { nearestIndex, useElementWidth, xTickIndices } from "../../lib/chart-utils";
import { fmtMoney } from "../../lib/format";
import { ChartTooltip } from "../chart-tooltip";

interface IncomeExpensesInsightProps {
  rows: CashFlowRow[];
  retirementYear?: number;
  units: string;
}

interface OutflowRow {
  year: number;
  primaryAge: number;
  mustSpend: number;
  likeToSpend: number;
  healthcareLtc: number;
  debtService: number;
  taxes: number;
  totalIncome: number;
}

const H = 260;
const M = { top: 20, right: 16, bottom: 28, left: 60 };

function classifyExpenses(row: CashFlowRow): OutflowRow {
  const cats = row.expensesByCategory ?? {};
  const entries = Object.entries(cats);
  let mustSpend = 0;
  let likeToSpend = 0;
  let healthcareLtc = 0;
  let debtService = 0;

  if (entries.length === 0) {
    healthcareLtc = Math.max(0, (row.ltcExpenses ?? 0) + (row.medicareBaseExpenses ?? 0));
    mustSpend = Math.max(0, row.expenses - healthcareLtc);
  } else {
    for (const [key, rawVal] of entries) {
      const val = Math.max(0, Number(rawVal ?? 0));
      const k = key.toLowerCase();
      if (
        k.includes("long-term care") ||
        k.includes("long term care") ||
        k.includes("health") ||
        k.includes("medical") ||
        k.includes("ltc") ||
        k.includes("medicare")
      ) {
        healthcareLtc += val;
      } else if (k.includes("debt") || k.includes("mortgage") || k.includes("loan")) {
        debtService += val;
      } else if (
        k.includes("discretionary") ||
        k.includes("travel") ||
        k.includes("leisure") ||
        k.includes("like")
      ) {
        likeToSpend += val;
      } else {
        mustSpend += val;
      }
    }
    const categorizedSum = mustSpend + likeToSpend + healthcareLtc + debtService;
    if (row.expenses > categorizedSum + 1) {
      mustSpend += row.expenses - categorizedSum;
    }
  }

  return {
    year: row.year,
    primaryAge: row.primaryAge,
    mustSpend,
    likeToSpend,
    healthcareLtc,
    debtService,
    taxes: Math.max(0, row.taxes),
    totalIncome: Math.max(0, row.income + (row.withdrawals ?? 0)),
  };
}

export function IncomeExpensesInsight({ rows, retirementYear, units }: IncomeExpensesInsightProps) {
  const [wrapRef, width] = useElementWidth<HTMLDivElement>(880);
  const [cursor, setCursor] = useState<number | null>(null);

  const series = useMemo(() => rows.map(classifyExpenses), [rows]);

  const totals = useMemo(
    () =>
      series.reduce(
        (acc, r) => ({
          must: acc.must + r.mustSpend,
          like: acc.like + r.likeToSpend,
          health: acc.health + r.healthcareLtc,
          debt: acc.debt + r.debtService,
          taxes: acc.taxes + r.taxes,
        }),
        { must: 0, like: 0, health: 0, debt: 0, taxes: 0 },
      ),
    [series],
  );

  if (series.length === 0) return <p class="muted">No annual projection rows available.</p>;

  const innerW = width - M.left - M.right;
  const innerH = H - M.top - M.bottom;
  const groupW = innerW / series.length;
  const barW = Math.max(2, Math.min(groupW * 0.65, 20));
  const xAt = (i: number) => M.left + (i + 0.5) * groupW;

  const maxVal =
    Math.max(
      ...series.map((r) =>
        Math.max(
          r.mustSpend + r.likeToSpend + r.healthcareLtc + r.debtService + r.taxes,
          r.totalIncome,
        ),
      ),
      1,
    ) * 1.1;
  const yAt = (v: number) => M.top + innerH - (v / maxVal) * innerH;
  const yTicks = [0, maxVal / 2, maxVal];
  const xTicks = xTickIndices(series.length, innerW);

  const incomePath = series
    .map((r, i) => `${i === 0 ? "M" : "L"} ${xAt(i)} ${yAt(r.totalIncome)}`)
    .join(" ");
  const retIdx = retirementYear ? series.findIndex((r) => r.year >= retirementYear) : -1;
  const cur = cursor !== null ? series[cursor] : undefined;

  function onPointerMove(e: PointerEvent) {
    const rect = (e.currentTarget as SVGElement).getBoundingClientRect();
    setCursor(nearestIndex(e.clientX - rect.left - M.left, innerW, series.length));
  }

  function onKeyDown(e: KeyboardEvent) {
    const last = series.length - 1;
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
    <section class="panel" aria-label="Income and expenses breakdown">
      <h2>Income &amp; spending breakdown</h2>
      <p class="muted small">
        Multi-year stacked outflows (Must Spend, Like to Spend, Healthcare/LTC, Debt Service, Taxes)
        versus total cash inflows ({units}).
      </p>

      <div class="insight-kpi-grid">
        <div class="insight-kpi-card">
          <span class="small muted">Must spend (essential)</span>
          <strong>{fmtMoney(totals.must)}</strong>
        </div>
        <div class="insight-kpi-card">
          <span class="small muted">Like to spend (discretionary)</span>
          <strong>{fmtMoney(totals.like)}</strong>
        </div>
        <div class="insight-kpi-card">
          <span class="small muted">Healthcare &amp; LTC</span>
          <strong>{fmtMoney(totals.health)}</strong>
        </div>
        <div class="insight-kpi-card">
          <span class="small muted">Debt service</span>
          <strong>{fmtMoney(totals.debt)}</strong>
        </div>
        <div class="insight-kpi-card">
          <span class="small muted">Lifetime taxes</span>
          <strong>{fmtMoney(totals.taxes)}</strong>
        </div>
      </div>

      <div class="chart-legend">
        <span class="legend-item">
          <span class="legend-swatch" style={{ background: "var(--series-expenses)" }} />
          Must Spend
        </span>
        <span class="legend-item">
          <span class="legend-swatch" style={{ background: "var(--warn-line)" }} />
          Like to Spend
        </span>
        <span class="legend-item">
          <span class="legend-swatch" style={{ background: "var(--acct-exempt)" }} />
          Healthcare / LTC
        </span>
        <span class="legend-item">
          <span class="legend-swatch" style={{ background: "var(--acct-other)" }} />
          Debt Service
        </span>
        <span class="legend-item">
          <span class="legend-swatch" style={{ background: "var(--series-taxes)" }} />
          Taxes
        </span>
        <span class="legend-item">
          <span
            class="legend-swatch legend-swatch--line"
            style={{ background: "var(--series-income)" }}
          />
          Inflows (income + withdrawals)
        </span>
      </div>

      <div class="chart-wrap" ref={wrapRef}>
        <svg
          width={width}
          height={H}
          viewBox={`0 0 ${width} ${H}`}
          role="img"
          aria-label={`Annual spending breakdown across ${series.length} years.`}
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
          {retIdx >= 0 && (
            <line
              x1={xAt(retIdx)}
              x2={xAt(retIdx)}
              y1={M.top}
              y2={H - M.bottom}
              stroke="var(--accent)"
              stroke-dasharray="4 3"
              stroke-opacity="0.65"
            />
          )}
          {series.map((r, i) => {
            const segments = [
              { key: "must", val: r.mustSpend, fill: "var(--series-expenses)" },
              { key: "like", val: r.likeToSpend, fill: "var(--warn-line)" },
              { key: "health", val: r.healthcareLtc, fill: "var(--acct-exempt)" },
              { key: "debt", val: r.debtService, fill: "var(--acct-other)" },
              { key: "tax", val: r.taxes, fill: "var(--series-taxes)" },
            ];
            let running = 0;
            return (
              <g key={r.year}>
                {segments.map((seg) => {
                  if (seg.val <= 0) return null;
                  const yTop = yAt(running + seg.val);
                  const yBot = yAt(running);
                  running += seg.val;
                  return (
                    <rect
                      key={seg.key}
                      x={xAt(i) - barW / 2}
                      y={yTop}
                      width={barW}
                      height={Math.max(0, yBot - yTop)}
                      fill={seg.fill}
                      fill-opacity="0.88"
                    />
                  );
                })}
              </g>
            );
          })}
          <path d={incomePath} fill="none" stroke="var(--series-income)" stroke-width="2" />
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
            const row = series[i];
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
                label: "Must Spend",
                value: fmtMoney(cur.mustSpend),
                color: "var(--series-expenses)",
              },
              {
                label: "Like to Spend",
                value: fmtMoney(cur.likeToSpend),
                color: "var(--warn-line)",
              },
              {
                label: "Healthcare / LTC",
                value: fmtMoney(cur.healthcareLtc),
                color: "var(--acct-exempt)",
              },
              {
                label: "Debt Service",
                value: fmtMoney(cur.debtService),
                color: "var(--acct-other)",
              },
              { label: "Taxes", value: fmtMoney(cur.taxes), color: "var(--series-taxes)" },
              {
                label: "Total inflows",
                value: fmtMoney(cur.totalIncome),
                color: "var(--series-income)",
              },
            ]}
          />
        )}
      </div>
    </section>
  );
}
