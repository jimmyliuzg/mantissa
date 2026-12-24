import type { CashFlowRow } from "@engine";
import { useMemo, useState } from "preact/hooks";
import { nearestIndex, useElementWidth, xTickIndices } from "../../lib/chart-utils";
import { fmtMoney } from "../../lib/format";
import { ChartTooltip } from "../chart-tooltip";
import { PortfolioChart } from "../portfolio-chart";

interface SavingsInsightProps {
  rows: CashFlowRow[];
  retirementYear?: number;
  units: string;
}

type SavingsTab = "balances" | "growth" | "drawdowns";

const H = 250;
const M = { top: 20, right: 16, bottom: 28, left: 60 };

export function SavingsInsight({ rows, retirementYear, units }: SavingsInsightProps) {
  const [tab, setTab] = useState<SavingsTab>("balances");
  const [wrapRef, width] = useElementWidth<HTMLDivElement>(880);
  const [cursor, setCursor] = useState<number | null>(null);

  const metrics = useMemo(() => {
    return rows.map((r) => {
      const growth = Object.values(r.investmentGrowthByAccount ?? {}).reduce(
        (s, v) => s + Number(v || 0),
        0,
      );
      const contrib = Math.max(0, r.contributions ?? 0);
      const wd = Math.max(0, r.withdrawals ?? 0);
      const rothConv = Math.max(0, r.rothConversionsExecuted ?? 0);
      const rmds = Math.max(0, r.rmdTotal ?? 0);
      return {
        year: r.year,
        primaryAge: r.primaryAge,
        growth,
        contrib,
        wd,
        rothConv,
        rmds,
        accessible: r.accessibleSpendingBalance ?? 0,
        restricted: r.restrictedSpendingBalance ?? 0,
      };
    });
  }, [rows]);

  const totals = useMemo(
    () =>
      metrics.reduce(
        (acc, m) => ({
          contrib: acc.contrib + m.contrib,
          growth: acc.growth + m.growth,
          wd: acc.wd + m.wd,
          rothConv: acc.rothConv + m.rothConv,
        }),
        { contrib: 0, growth: 0, wd: 0, rothConv: 0 },
      ),
    [metrics],
  );

  if (rows.length === 0) return <p class="muted">No annual projection rows available.</p>;

  const innerW = width - M.left - M.right;
  const innerH = H - M.top - M.bottom;
  const groupW = innerW / metrics.length;
  const barW = Math.max(2, Math.min(groupW * 0.6, 18));
  const xAt = (i: number) => M.left + (i + 0.5) * groupW;
  const xTicks = xTickIndices(metrics.length, innerW);
  const cur = cursor !== null ? metrics[cursor] : undefined;

  const maxGrowth = Math.max(...metrics.map((m) => Math.max(m.contrib, m.growth, 0)), 1) * 1.1;
  const minGrowth = Math.min(0, ...metrics.map((m) => m.growth));
  const growthSpan = Math.max(1, maxGrowth - minGrowth);
  const yGrowth = (v: number) => M.top + ((maxGrowth - v) / growthSpan) * innerH;

  const maxDraw = Math.max(...metrics.map((m) => Math.max(m.wd, m.rothConv, m.rmds)), 1) * 1.1;
  const yDraw = (v: number) => M.top + innerH - (v / maxDraw) * innerH;

  function onPointerMove(e: PointerEvent) {
    const rect = (e.currentTarget as SVGElement).getBoundingClientRect();
    setCursor(nearestIndex(e.clientX - rect.left - M.left, innerW, metrics.length));
  }

  function onKeyDown(e: KeyboardEvent) {
    const last = metrics.length - 1;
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
    <section class="panel" aria-label="Savings and portfolio flows">
      <div class="section-header-row">
        <div>
          <h2>Savings &amp; portfolio dynamics</h2>
          <p class="muted small">
            Inspect balances by tax treatment, contributions vs. investment growth, and annual
            drawdowns / conversions ({units}).
          </p>
        </div>
        <div class="segmented" role="tablist" aria-label="Savings insight tabs">
          {(
            [
              ["balances", "Balances & Liquidity"],
              ["growth", "Contributions vs Growth"],
              ["drawdowns", "Drawdowns & Transfers"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              class={`segmented__btn ${tab === id ? "segmented__btn--active" : ""}`}
              onClick={() => {
                setTab(id);
                setCursor(null);
              }}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div class="insight-kpi-grid">
        <div class="insight-kpi-card">
          <span class="small muted">Cumulative contributions</span>
          <strong>{fmtMoney(totals.contrib)}</strong>
        </div>
        <div class="insight-kpi-card">
          <span class="small muted">Investment growth</span>
          <strong>{fmtMoney(totals.growth)}</strong>
        </div>
        <div class="insight-kpi-card">
          <span class="small muted">Total withdrawals</span>
          <strong>{fmtMoney(totals.wd)}</strong>
        </div>
        <div class="insight-kpi-card">
          <span class="small muted">Roth conversions</span>
          <strong>{fmtMoney(totals.rothConv)}</strong>
        </div>
      </div>

      {tab === "balances" && <PortfolioChart rows={rows} retirementYear={retirementYear} />}

      {tab === "growth" && (
        <>
          <div class="chart-legend">
            <span class="legend-item">
              <span class="legend-swatch" style={{ background: "var(--series-income)" }} />
              Contributions
            </span>
            <span class="legend-item">
              <span
                class="legend-swatch legend-swatch--line"
                style={{ background: "var(--good)" }}
              />
              Investment growth
            </span>
          </div>
          <div class="chart-wrap" ref={wrapRef}>
            <svg
              width={width}
              height={H}
              viewBox={`0 0 ${width} ${H}`}
              role="img"
              aria-label="Annual contributions vs investment growth"
              class="chart"
              // biome-ignore lint/a11y/noNoninteractiveTabindex: Interactive keyboard cursor lets keyboard users inspect individual years.
              tabIndex={0}
              onPointerMove={onPointerMove}
              onPointerLeave={() => setCursor(null)}
              onKeyDown={onKeyDown}
              onBlur={() => setCursor(null)}
            >
              {[minGrowth, 0, maxGrowth].map((v) => (
                <line
                  key={v}
                  x1={M.left}
                  x2={width - M.right}
                  y1={yGrowth(v)}
                  y2={yGrowth(v)}
                  stroke="currentColor"
                  stroke-opacity={v === 0 ? "0.25" : "0.1"}
                />
              ))}
              {metrics.map((m, i) => (
                <rect
                  key={m.year}
                  x={xAt(i) - barW / 2}
                  y={yGrowth(m.contrib)}
                  width={barW}
                  height={Math.max(0, yGrowth(0) - yGrowth(m.contrib))}
                  fill="var(--series-income)"
                  fill-opacity="0.7"
                />
              ))}
              <path
                d={metrics
                  .map((m, i) => `${i === 0 ? "M" : "L"} ${xAt(i)} ${yGrowth(m.growth)}`)
                  .join(" ")}
                fill="none"
                stroke="var(--good)"
                stroke-width="2"
              />
              {cur && cursor !== null && (
                <line
                  x1={xAt(cursor)}
                  x2={xAt(cursor)}
                  y1={M.top}
                  y2={H - M.bottom}
                  class="chart-guide"
                />
              )}
              {[minGrowth, 0, maxGrowth].map((v) => (
                <text
                  key={v}
                  x={M.left - 6}
                  y={yGrowth(v) + 3}
                  text-anchor="end"
                  font-size="10"
                  fill="currentColor"
                >
                  {fmtMoney(v)}
                </text>
              ))}
              {xTicks.map((i) => {
                const m = metrics[i];
                if (!m) return null;
                return (
                  <text
                    key={i}
                    x={xAt(i)}
                    y={H - 8}
                    text-anchor="middle"
                    font-size="10"
                    fill="currentColor"
                  >
                    {m.year}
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
                    label: "Contributions",
                    value: fmtMoney(cur.contrib),
                    color: "var(--series-income)",
                  },
                  { label: "Investment growth", value: fmtMoney(cur.growth), color: "var(--good)" },
                ]}
              />
            )}
          </div>
        </>
      )}

      {tab === "drawdowns" && (
        <>
          <div class="chart-legend">
            <span class="legend-item">
              <span class="legend-swatch" style={{ background: "var(--series-expenses)" }} />
              Total withdrawals
            </span>
            <span class="legend-item">
              <span class="legend-swatch" style={{ background: "var(--warn-line)" }} />
              RMDs
            </span>
            <span class="legend-item">
              <span
                class="legend-swatch legend-swatch--line"
                style={{ background: "var(--acct-roth)" }}
              />
              Roth conversions
            </span>
          </div>
          <div class="chart-wrap" ref={wrapRef}>
            <svg
              width={width}
              height={H}
              viewBox={`0 0 ${width} ${H}`}
              role="img"
              aria-label="Annual drawdowns, RMDs, and Roth conversions"
              class="chart"
              // biome-ignore lint/a11y/noNoninteractiveTabindex: Interactive keyboard cursor lets keyboard users inspect individual years.
              tabIndex={0}
              onPointerMove={onPointerMove}
              onPointerLeave={() => setCursor(null)}
              onKeyDown={onKeyDown}
              onBlur={() => setCursor(null)}
            >
              {[0, maxDraw / 2, maxDraw].map((v) => (
                <line
                  key={v}
                  x1={M.left}
                  x2={width - M.right}
                  y1={yDraw(v)}
                  y2={yDraw(v)}
                  stroke="currentColor"
                  stroke-opacity="0.1"
                />
              ))}
              {metrics.map((m, i) => (
                <g key={m.year}>
                  <rect
                    x={xAt(i) - barW / 2}
                    y={yDraw(m.wd)}
                    width={barW}
                    height={Math.max(0, yDraw(0) - yDraw(m.wd))}
                    fill="var(--series-expenses)"
                    fill-opacity="0.65"
                  />
                  {m.rmds > 0 && (
                    <rect
                      x={xAt(i) - barW / 2}
                      y={yDraw(m.rmds)}
                      width={barW}
                      height={Math.max(0, yDraw(0) - yDraw(m.rmds))}
                      fill="var(--warn-line)"
                      fill-opacity="0.85"
                    />
                  )}
                </g>
              ))}
              <path
                d={metrics
                  .map((m, i) => `${i === 0 ? "M" : "L"} ${xAt(i)} ${yDraw(m.rothConv)}`)
                  .join(" ")}
                fill="none"
                stroke="var(--acct-roth)"
                stroke-width="2"
              />
              {cur && cursor !== null && (
                <line
                  x1={xAt(cursor)}
                  x2={xAt(cursor)}
                  y1={M.top}
                  y2={H - M.bottom}
                  class="chart-guide"
                />
              )}
              {[0, maxDraw / 2, maxDraw].map((v) => (
                <text
                  key={v}
                  x={M.left - 6}
                  y={yDraw(v) + 3}
                  text-anchor="end"
                  font-size="10"
                  fill="currentColor"
                >
                  {fmtMoney(v)}
                </text>
              ))}
              {xTicks.map((i) => {
                const m = metrics[i];
                if (!m) return null;
                return (
                  <text
                    key={i}
                    x={xAt(i)}
                    y={H - 8}
                    text-anchor="middle"
                    font-size="10"
                    fill="currentColor"
                  >
                    {m.year}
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
                    label: "Total withdrawals",
                    value: fmtMoney(cur.wd),
                    color: "var(--series-expenses)",
                  },
                  { label: "RMDs", value: fmtMoney(cur.rmds), color: "var(--warn-line)" },
                  {
                    label: "Roth conversions",
                    value: fmtMoney(cur.rothConv),
                    color: "var(--acct-roth)",
                  },
                ]}
              />
            )}
          </div>
        </>
      )}
    </section>
  );
}
