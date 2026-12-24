import type { CashFlowRow } from "@engine";
import { useMemo, useState } from "preact/hooks";
import { nearestIndex, useElementWidth, xTickIndices } from "../../lib/chart-utils";
import { fmtMoney } from "../../lib/format";
import { ChartTooltip } from "../chart-tooltip";

interface LifetimeIncomeInsightProps {
  rows: CashFlowRow[];
  retirementYear?: number;
  units: string;
}

interface IncomeBucketRow {
  year: number;
  primaryAge: number;
  work: number;
  pensions: number;
  socialSecurity: number;
  rmds: number;
  withdrawals: number;
  totalNeed: number;
}

const H = 260;
const M = { top: 20, right: 16, bottom: 28, left: 60 };

function classifyIncome(row: CashFlowRow): IncomeBucketRow {
  const src = row.incomeBySource ?? {};
  let work = 0;
  let pensions = 0;
  let socialSecurity = 0;

  const entries = Object.entries(src);
  if (entries.length === 0) {
    work = Math.max(0, row.income);
  } else {
    for (const [key, rawVal] of entries) {
      const val = Math.max(0, Number(rawVal ?? 0));
      const k = key.toLowerCase();
      if (k.includes("social") || k === "ss" || k.startsWith("ss_")) {
        socialSecurity += val;
      } else if (k.includes("pension") || k.includes("annuity")) {
        pensions += val;
      } else {
        work += val;
      }
    }
  }

  const rmds = Math.max(0, row.rmdTotal ?? 0);
  const totalWithdrawals = Math.max(0, row.withdrawals ?? 0);
  const netWithdrawals = Math.max(0, totalWithdrawals - rmds);
  const totalNeed = Math.max(0, row.expenses + row.taxes);

  return {
    year: row.year,
    primaryAge: row.primaryAge,
    work,
    pensions,
    socialSecurity,
    rmds,
    withdrawals: netWithdrawals,
    totalNeed,
  };
}

export function LifetimeIncomeInsight({ rows, retirementYear, units }: LifetimeIncomeInsightProps) {
  const [wrapRef, width] = useElementWidth<HTMLDivElement>(880);
  const [cursor, setCursor] = useState<number | null>(null);

  const series = useMemo(() => rows.map(classifyIncome), [rows]);

  const totals = useMemo(() => {
    return series.reduce(
      (acc, r) => ({
        work: acc.work + r.work,
        pensions: acc.pensions + r.pensions,
        socialSecurity: acc.socialSecurity + r.socialSecurity,
        rmds: acc.rmds + r.rmds,
        withdrawals: acc.withdrawals + r.withdrawals,
        need: acc.need + r.totalNeed,
      }),
      { work: 0, pensions: 0, socialSecurity: 0, rmds: 0, withdrawals: 0, need: 0 },
    );
  }, [series]);

  if (series.length === 0) return <p class="muted">No annual projection rows available.</p>;

  const innerW = width - M.left - M.right;
  const innerH = H - M.top - M.bottom;
  const groupW = innerW / series.length;
  const barW = Math.max(2, Math.min(groupW * 0.65, 20));
  const xAt = (i: number) => M.left + (i + 0.5) * groupW;

  const maxVal =
    Math.max(
      ...series.map((r) =>
        Math.max(r.work + r.pensions + r.socialSecurity + r.rmds + r.withdrawals, r.totalNeed),
      ),
      1,
    ) * 1.1;
  const yAt = (v: number) => M.top + innerH - (v / maxVal) * innerH;
  const yTicks = [0, maxVal / 2, maxVal];
  const xTicks = xTickIndices(series.length, innerW);

  const needPath = series
    .map((r, i) => `${i === 0 ? "M" : "L"} ${xAt(i)} ${yAt(r.totalNeed)}`)
    .join(" ");

  const retIdx = retirementYear ? series.findIndex((r) => r.year >= retirementYear) : -1;
  const cur = cursor !== null ? series[cursor] : undefined;
  const lifetimeTotal =
    totals.work + totals.pensions + totals.socialSecurity + totals.rmds + totals.withdrawals;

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
    <section class="panel" aria-label="Lifetime income sources">
      <h2>Lifetime income &amp; funding sources</h2>
      <p class="muted small">
        Annual cash inflows by source compared against total spending + tax need ({units}).
      </p>

      <div class="insight-kpi-grid">
        <div class="insight-kpi-card">
          <span class="small muted">Lifetime inflows</span>
          <strong>{fmtMoney(lifetimeTotal)}</strong>
        </div>
        <div class="insight-kpi-card">
          <span class="small muted">Work &amp; other income</span>
          <strong>{fmtMoney(totals.work)}</strong>
        </div>
        <div class="insight-kpi-card">
          <span class="small muted">Social Security</span>
          <strong>{fmtMoney(totals.socialSecurity)}</strong>
        </div>
        <div class="insight-kpi-card">
          <span class="small muted">Pensions &amp; annuities</span>
          <strong>{fmtMoney(totals.pensions)}</strong>
        </div>
        <div class="insight-kpi-card">
          <span class="small muted">RMDs + withdrawals</span>
          <strong>{fmtMoney(totals.rmds + totals.withdrawals)}</strong>
        </div>
      </div>

      <div class="chart-legend">
        <span class="legend-item">
          <span class="legend-swatch" style={{ background: "var(--series-income)" }} />
          Work / Earned
        </span>
        <span class="legend-item">
          <span class="legend-swatch" style={{ background: "var(--acct-exempt)" }} />
          Pensions / Annuities
        </span>
        <span class="legend-item">
          <span class="legend-swatch" style={{ background: "var(--good)" }} />
          Social Security
        </span>
        <span class="legend-item">
          <span class="legend-swatch" style={{ background: "var(--warn-line)" }} />
          RMDs
        </span>
        <span class="legend-item">
          <span class="legend-swatch" style={{ background: "var(--acct-taxable)" }} />
          Portfolio withdrawals
        </span>
        <span class="legend-item">
          <span
            class="legend-swatch legend-swatch--line"
            style={{ background: "var(--series-taxes)" }}
          />
          Spending + taxes
        </span>
      </div>

      <div class="chart-wrap" ref={wrapRef}>
        <svg
          width={width}
          height={H}
          viewBox={`0 0 ${width} ${H}`}
          role="img"
          aria-label={`Lifetime income sources across ${series.length} years.`}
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
              { key: "work", val: r.work, fill: "var(--series-income)" },
              { key: "pensions", val: r.pensions, fill: "var(--acct-exempt)" },
              { key: "ss", val: r.socialSecurity, fill: "var(--good)" },
              { key: "rmds", val: r.rmds, fill: "var(--warn-line)" },
              { key: "wd", val: r.withdrawals, fill: "var(--acct-taxable)" },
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
          <path d={needPath} fill="none" stroke="var(--series-taxes)" stroke-width="2" />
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
              { label: "Work / Earned", value: fmtMoney(cur.work), color: "var(--series-income)" },
              {
                label: "Pensions / Annuities",
                value: fmtMoney(cur.pensions),
                color: "var(--acct-exempt)",
              },
              {
                label: "Social Security",
                value: fmtMoney(cur.socialSecurity),
                color: "var(--good)",
              },
              { label: "RMDs", value: fmtMoney(cur.rmds), color: "var(--warn-line)" },
              {
                label: "Net withdrawals",
                value: fmtMoney(cur.withdrawals),
                color: "var(--acct-taxable)",
              },
              {
                label: "Spending + taxes",
                value: fmtMoney(cur.totalNeed),
                color: "var(--series-taxes)",
              },
            ]}
          />
        )}
      </div>
    </section>
  );
}
