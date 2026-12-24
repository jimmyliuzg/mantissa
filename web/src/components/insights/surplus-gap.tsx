import type { CashFlowRow } from "@engine";
import { useMemo, useState } from "preact/hooks";
import { nearestIndex, useElementWidth, xTickIndices } from "../../lib/chart-utils";
import { fmtMoney } from "../../lib/format";
import { ChartTooltip } from "../chart-tooltip";

interface SurplusGapInsightProps {
  rows: CashFlowRow[];
  retirementYear?: number;
  units: string;
}

const H = 260;
const M = { top: 20, right: 16, bottom: 28, left: 60 };

export function SurplusGapInsight({ rows, retirementYear, units }: SurplusGapInsightProps) {
  const [wrapRef, width] = useElementWidth<HTMLDivElement>(880);
  const [cursor, setCursor] = useState<number | null>(null);

  const series = useMemo(
    () =>
      rows.map((r) => {
        const contrib = Math.max(0, r.contributions ?? 0);
        const surplus = Math.max(0, r.netCashFlow);
        const savedSurplus = contrib + surplus;
        const fundedGap = Math.max(0, r.withdrawals ?? 0);
        const unmetShortfall = Math.max(0, r.fundingShortfall ?? 0);
        return {
          year: r.year,
          primaryAge: r.primaryAge,
          savedSurplus,
          contrib,
          surplus,
          fundedGap,
          unmetShortfall,
          causes: r.fundingShortfallCauses ?? [],
        };
      }),
    [rows],
  );

  const totals = useMemo(
    () =>
      series.reduce(
        (acc, r) => ({
          savedSurplus: acc.savedSurplus + r.savedSurplus,
          fundedGap: acc.fundedGap + r.fundedGap,
          unmetShortfall: acc.unmetShortfall + r.unmetShortfall,
          gapYears: acc.gapYears + (r.unmetShortfall > 0 ? 1 : 0),
        }),
        { savedSurplus: 0, fundedGap: 0, unmetShortfall: 0, gapYears: 0 },
      ),
    [series],
  );

  if (series.length === 0) return <p class="muted">No annual projection rows available.</p>;

  const innerW = width - M.left - M.right;
  const innerH = H - M.top - M.bottom;
  const groupW = innerW / series.length;
  const barW = Math.max(2, Math.min(groupW * 0.6, 18));
  const xAt = (i: number) => M.left + (i + 0.5) * groupW;

  const posMax = Math.max(...series.map((r) => r.savedSurplus), 1) * 1.1;
  const negMax = Math.max(...series.map((r) => r.fundedGap + r.unmetShortfall), 1) * 1.1;
  const span = Math.max(1, posMax + negMax);
  const yAt = (v: number) => M.top + ((posMax - v) / span) * innerH;
  const zeroY = yAt(0);
  const yTicks = [-negMax, 0, posMax];
  const xTicks = xTickIndices(series.length, innerW);
  const retIdx = retirementYear ? series.findIndex((r) => r.year >= retirementYear) : -1;
  const cur = cursor !== null ? series[cursor] : undefined;
  const shortfallRows = series.filter((r) => r.unmetShortfall > 0);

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
    <section class="panel" aria-label="Surplus and funding gap analysis">
      <h2>Surplus vs. funded gap</h2>
      <p class="muted small">
        Annual saved surplus (contributions + cash surplus above zero) versus portfolio drawdowns
        and unmet shortfalls below zero ({units}).
      </p>

      <div class="insight-kpi-grid">
        <div class="insight-kpi-card">
          <span class="small muted">Lifetime saved surplus</span>
          <strong>{fmtMoney(totals.savedSurplus)}</strong>
        </div>
        <div class="insight-kpi-card">
          <span class="small muted">Portfolio drawdowns</span>
          <strong>{fmtMoney(totals.fundedGap)}</strong>
        </div>
        <div class="insight-kpi-card">
          <span class="small muted">Unmet funding shortfall</span>
          <strong class={totals.unmetShortfall > 0 ? "text-bad" : ""}>
            {fmtMoney(totals.unmetShortfall)}
          </strong>
        </div>
        <div class="insight-kpi-card">
          <span class="small muted">Years with shortfall</span>
          <strong>{totals.gapYears}</strong>
        </div>
      </div>

      <div class="chart-legend">
        <span class="legend-item">
          <span class="legend-swatch" style={{ background: "var(--good)" }} />
          Saved surplus (contributions + surplus)
        </span>
        <span class="legend-item">
          <span class="legend-swatch" style={{ background: "var(--series-expenses)" }} />
          Funded gap (portfolio withdrawals)
        </span>
        <span class="legend-item">
          <span class="legend-swatch" style={{ background: "var(--bad)" }} />
          Unmet shortfall
        </span>
      </div>

      <div class="chart-wrap" ref={wrapRef}>
        <svg
          width={width}
          height={H}
          viewBox={`0 0 ${width} ${H}`}
          role="img"
          aria-label="Annual saved surplus and funded gap chart"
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
            const posTop = yAt(r.savedSurplus);
            const gapBot = yAt(-r.fundedGap);
            const shortBot = yAt(-(r.fundedGap + r.unmetShortfall));
            return (
              <g key={r.year}>
                {r.savedSurplus > 0 && (
                  <rect
                    x={xAt(i) - barW / 2}
                    y={posTop}
                    width={barW}
                    height={Math.max(0, zeroY - posTop)}
                    fill="var(--good)"
                    fill-opacity="0.82"
                  />
                )}
                {r.fundedGap > 0 && (
                  <rect
                    x={xAt(i) - barW / 2}
                    y={zeroY}
                    width={barW}
                    height={Math.max(0, gapBot - zeroY)}
                    fill="var(--series-expenses)"
                    fill-opacity="0.82"
                  />
                )}
                {r.unmetShortfall > 0 && (
                  <rect
                    x={xAt(i) - barW / 2}
                    y={gapBot}
                    width={barW}
                    height={Math.max(0, shortBot - gapBot)}
                    fill="var(--bad)"
                    fill-opacity="0.9"
                  />
                )}
              </g>
            );
          })}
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
            const r = series[i];
            if (!r) return null;
            return (
              <text
                key={i}
                x={xAt(i)}
                y={H - 8}
                text-anchor="middle"
                font-size="10"
                fill="currentColor"
              >
                {r.year}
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
                label: "Saved surplus",
                value: fmtMoney(cur.savedSurplus),
                color: "var(--good)",
              },
              {
                label: "Funded gap (withdrawals)",
                value: fmtMoney(cur.fundedGap),
                color: "var(--series-expenses)",
              },
              {
                label: "Unmet shortfall",
                value: fmtMoney(cur.unmetShortfall),
                color: "var(--bad)",
              },
            ]}
          />
        )}
      </div>

      {shortfallRows.length > 0 && (
        <div class="table-wrap" style={{ marginTop: "12px" }}>
          <table class="review-data-table">
            <caption>Years with unmet funding shortfall</caption>
            <thead>
              <tr>
                <th>Year</th>
                <th>Age</th>
                <th class="num-col">Shortfall</th>
                <th>Cause(s)</th>
              </tr>
            </thead>
            <tbody>
              {shortfallRows.slice(0, 15).map((r) => (
                <tr key={r.year}>
                  <th>{r.year}</th>
                  <td>{r.primaryAge}</td>
                  <td class="num-col">{fmtMoney(r.unmetShortfall)}</td>
                  <td>{r.causes.join(", ") || "Portfolio depletion / access lock"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
