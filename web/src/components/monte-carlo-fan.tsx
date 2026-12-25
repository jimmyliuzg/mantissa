import type { CashFlowRow, McPercentilePoint, McResult } from "@engine";
import { useState } from "preact/hooks";
import { nearestIndex, useElementWidth, xTickIndices } from "../lib/chart-utils";
import { fmtMoney } from "../lib/format";
import { MILESTONE_VISUALS, type MilestoneKind, type PlanMilestone } from "../lib/milestones";
import { ChartTooltip } from "./chart-tooltip";

interface MonteCarloFanProps {
  percentiles: McResult["percentiles"];
  cashFlow: CashFlowRow[];
  medianFinal: number;
  yearlyPercentiles?: McPercentilePoint[];
  retirementYear?: number;
  legacyGoal?: number;
  baselinePercentiles?: McPercentilePoint[];
  mcPending?: boolean;
  events?: PlanMilestone[];
}

const H = 286;
const M = { top: 36, right: 16, bottom: 28, left: 60 };

/**
 * Fan chart: p10/p25/p50/p75/p90 net-worth bands across the horizon
 * plus deterministic net worth, retirement marker, legacy target line,
 * and optional baseline median overlay.
 */
export function MonteCarloFan({
  percentiles,
  cashFlow,
  medianFinal,
  yearlyPercentiles = [],
  retirementYear,
  legacyGoal,
  baselinePercentiles = [],
  mcPending = false,
  events = [],
}: MonteCarloFanProps) {
  const [wrapRef, width] = useElementWidth<HTMLDivElement>(880);
  const [cursor, setCursor] = useState<number | null>(null);

  if (cashFlow.length === 0) return <p class="muted">no rows</p>;

  const activePercentiles = mcPending ? [] : yearlyPercentiles;
  const allValues = [
    ...cashFlow.map((r) => r.netWorth),
    ...activePercentiles.flatMap((p) => [p.p10, p.p25, p.p50, p.p75, p.p90]),
    ...baselinePercentiles.map((p) => p.p50),
    ...(legacyGoal && legacyGoal > 0 ? [legacyGoal] : []),
  ];
  const minY = Math.min(...allValues, 0);
  const maxY = Math.max(...allValues, 1);
  const pad = (maxY - minY) * 0.06;
  const lo = minY - pad * 0.4;
  const hi = maxY + pad;

  const innerW = width - M.left - M.right;
  const innerH = H - M.top - M.bottom;

  const groupW = innerW / cashFlow.length;
  const xAt = (i: number) => M.left + (i + 0.5) * groupW;
  const yAt = (v: number) => M.top + innerH - ((v - lo) / (hi - lo)) * innerH;

  const lineFrom = (points: McPercentilePoint[], key: keyof McPercentilePoint) => {
    const first = points[0];
    if (!first) return "";
    let d = `M ${xAt(0)} ${yAt(first[key] as number)}`;
    const limit = Math.min(points.length, cashFlow.length);
    for (let i = 1; i < limit; i++) {
      const point = points[i];
      if (point) d += ` L ${xAt(i)} ${yAt(point[key] as number)}`;
    }
    return d;
  };

  const band = (upper: keyof McPercentilePoint, lower: keyof McPercentilePoint) => {
    const first = yearlyPercentiles[0];
    if (!first) return "";
    const limit = Math.min(yearlyPercentiles.length, cashFlow.length);
    let d = `M ${xAt(0)} ${yAt(first[upper] as number)}`;
    for (let i = 1; i < limit; i++) {
      const point = yearlyPercentiles[i];
      if (point) d += ` L ${xAt(i)} ${yAt(point[upper] as number)}`;
    }
    for (let i = limit - 1; i >= 0; i--) {
      const point = yearlyPercentiles[i];
      if (point) d += ` L ${xAt(i)} ${yAt(point[lower] as number)}`;
    }
    return `${d} Z`;
  };

  const firstRow = cashFlow[0];
  let nwPath = firstRow ? `M ${xAt(0)} ${yAt(firstRow.netWorth)}` : "";
  for (let i = 1; i < cashFlow.length; i++) {
    const row = cashFlow[i];
    if (row) nwPath += ` L ${xAt(i)} ${yAt(row.netWorth)}`;
  }

  const retirementIndex =
    retirementYear !== undefined ? cashFlow.findIndex((r) => r.year === retirementYear) : -1;

  // Map life events to cashFlow indices, grouped by year with gentle vertical stagger to avoid icon overlap.
  const yearToIndex = new Map<number, number>();
  cashFlow.forEach((row, i) => yearToIndex.set(row.year, i));

  const eventsByIndex = new Map<number, PlanMilestone[]>();
  for (const ev of events) {
    const idxMatch = yearToIndex.get(ev.year);
    if (idxMatch === undefined) continue;
    const list = eventsByIndex.get(idxMatch);
    if (list) list.push(ev);
    else eventsByIndex.set(idxMatch, [ev]);
  }

  const eventMarkers: Array<{
    index: number;
    x: number;
    cy: number;
    primary: PlanMilestone;
    all: PlanMilestone[];
  }> = [];
  let prevX = -999;
  let prevLane = 0;
  for (const [index, list] of [...eventsByIndex.entries()].sort((a, b) => a[0] - b[0])) {
    const sorted = [...list].sort((a, b) => b.priority - a.priority);
    const primary = sorted[0];
    if (!primary) continue;
    const x = xAt(index);
    const tooClose = x - prevX < 22;
    const lane = tooClose ? (prevLane === 0 ? 1 : 0) : 0;
    const cy = lane === 0 ? 13 : 25;
    eventMarkers.push({ index, x, cy, primary, all: sorted });
    prevX = x;
    prevLane = lane;
  }

  const presentEventKinds: MilestoneKind[] = [];
  for (const m of eventMarkers) {
    for (const ev of m.all) {
      if (!presentEventKinds.includes(ev.kind)) presentEventKinds.push(ev.kind);
    }
  }

  const yTicks = [lo, lo + (hi - lo) / 2, hi];
  const xTicks = xTickIndices(cashFlow.length, innerW);

  const idx = cursor;
  const cur = idx !== null ? cashFlow[idx] : undefined;
  const curPct = idx !== null ? activePercentiles[idx] : undefined;
  const curBase = idx !== null ? baselinePercentiles[idx] : undefined;
  const curEvents = idx !== null ? (eventsByIndex.get(idx) ?? []) : [];

  function onPointerMove(e: PointerEvent) {
    const rect = (e.currentTarget as SVGElement).getBoundingClientRect();
    setCursor(nearestIndex(e.clientX - rect.left - M.left, innerW, cashFlow.length));
  }

  function onKeyDown(e: KeyboardEvent) {
    const last = cashFlow.length - 1;
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      setCursor((c) => Math.max(0, (c ?? Math.floor(last / 2)) - 1));
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      setCursor((c) => Math.min(last, (c ?? Math.floor(last / 2)) + 1));
    } else if (e.key === "Home") {
      e.preventDefault();
      setCursor(0);
    } else if (e.key === "End") {
      e.preventDefault();
      setCursor(last);
    } else if (e.key === "Escape") {
      setCursor(null);
    }
  }

  return (
    <div class="chart-wrap" ref={wrapRef}>
      <svg
        width={width}
        height={H}
        viewBox={`0 0 ${width} ${H}`}
        role="img"
        aria-label={`Monte Carlo net-worth percentiles, ${cashFlow.length} years. Focus and use left arrow and right arrow keys to inspect individual years.`}
        class="chart"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: Interactive keyboard cursor lets keyboard users inspect individual years.
        tabIndex={0}
        onPointerMove={onPointerMove}
        onPointerLeave={() => setCursor(null)}
        onKeyDown={onKeyDown}
        onBlur={() => setCursor(null)}
      >
        <g class="grid">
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
        </g>

        {retirementIndex >= 0 && eventMarkers.length === 0 && (
          <g>
            <line
              x1={xAt(retirementIndex)}
              x2={xAt(retirementIndex)}
              y1={M.top}
              y2={H - M.bottom}
              stroke="currentColor"
              stroke-dasharray="4 4"
              opacity="0.45"
            />
            <text
              x={xAt(retirementIndex)}
              y={M.top - 5}
              text-anchor="middle"
              font-size="10"
              fill="currentColor"
            >
              Retirement
            </text>
          </g>
        )}

        {/* Timeline life-event pins (retirement, home change, job change, Medicare, SS, RMDs) */}
        {eventMarkers.length > 0 && (
          <g class="chart-events">
            {eventMarkers.map((marker) => {
              const vis = MILESTONE_VISUALS[marker.primary.kind];
              const isSelected = idx === marker.index;
              const titleText = `${marker.primary.year}: ${marker.all.map((e) => e.label).join(" · ")}`;
              return (
                <g
                  key={marker.index}
                  class={`chart-event-pin ${isSelected ? "chart-event-pin--active" : ""}`}
                  style={{ cursor: "pointer" }}
                  onPointerEnter={() => setCursor(marker.index)}
                  onPointerDown={() => setCursor(marker.index)}
                >
                  <title>{titleText}</title>
                  <line
                    x1={marker.x}
                    x2={marker.x}
                    y1={marker.cy + 9}
                    y2={H - M.bottom}
                    stroke={vis.color}
                    stroke-dasharray={marker.primary.kind === "retire" ? "4 3" : "2 3"}
                    stroke-opacity={
                      isSelected ? 0.85 : marker.primary.kind === "retire" ? 0.5 : 0.28
                    }
                    stroke-width={isSelected ? 1.5 : 1}
                  />
                  <circle
                    cx={marker.x}
                    cy={marker.cy}
                    r={9}
                    fill="var(--bg-elev)"
                    stroke={vis.color}
                    stroke-width={isSelected ? 2 : 1.4}
                  />
                  <g
                    transform={`translate(${marker.x - 6}, ${marker.cy - 6}) scale(0.75)`}
                    stroke={vis.color}
                    fill="none"
                    stroke-width="1.8"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  >
                    <path d={vis.iconPath} />
                  </g>
                  {marker.all.length > 1 && (
                    <circle
                      cx={marker.x + 7}
                      cy={marker.cy - 6}
                      r={3}
                      fill={vis.color}
                      stroke="var(--bg-elev)"
                      stroke-width="1"
                    />
                  )}
                </g>
              );
            })}
          </g>
        )}

        {legacyGoal !== undefined && legacyGoal > 0 && (
          <g>
            <line
              x1={M.left}
              x2={width - M.right}
              y1={yAt(legacyGoal)}
              y2={yAt(legacyGoal)}
              stroke="var(--good)"
              stroke-dasharray="3 3"
              opacity="0.7"
            />
            <text
              x={width - M.right - 4}
              y={yAt(legacyGoal) - 4}
              text-anchor="end"
              font-size="10"
              fill="var(--good)"
            >
              Legacy target ({fmtMoney(legacyGoal)})
            </text>
          </g>
        )}

        {!mcPending && activePercentiles.length > 0 && (
          <>
            <path d={band("p90", "p10")} class="series series--fan-outer" />
            <path d={band("p75", "p25")} class="series series--fan-inner" />
            <path d={lineFrom(activePercentiles, "p50")} class="series series--fan-median" />
          </>
        )}

        {baselinePercentiles.length > 0 && (
          <path d={lineFrom(baselinePercentiles, "p50")} class="series series--baseline-median" />
        )}

        <path d={nwPath} class="series series--networth" fill="none" />

        {/* Fallback: no yearly data — single final-year p10/p90 line. */}
        {!mcPending && activePercentiles.length === 0 && (
          <>
            <line
              x1={xAt(cashFlow.length - 1)}
              x2={xAt(cashFlow.length - 1)}
              y1={yAt(percentiles[0]?.value ?? 0)}
              y2={yAt(percentiles[4]?.value ?? 0)}
              class="series series--fan-edge"
            />
            <circle
              cx={xAt(cashFlow.length - 1)}
              cy={yAt(medianFinal)}
              r="3"
              class="series series--fan-median"
            />
          </>
        )}

        {/* Cursor: guide + dots on median and deterministic line */}
        {cur && idx !== null && (
          <g>
            <line x1={xAt(idx)} x2={xAt(idx)} y1={M.top} y2={H - M.bottom} class="chart-guide" />
            <circle cx={xAt(idx)} cy={yAt(cur.netWorth)} r="3" fill="var(--series-networth)" />
            {curPct && (
              <circle cx={xAt(idx)} cy={yAt(curPct.p50)} r="3" fill="var(--series-fan-median)" />
            )}
          </g>
        )}

        <g class="axis axis--y">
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
        </g>
        <g class="axis axis--x">
          {xTicks.map((i) => {
            const row = cashFlow[i];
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
        </g>
      </svg>

      {presentEventKinds.length > 0 && (
        <div class="chart-event-legend" aria-label="Timeline event icons">
          {presentEventKinds.map((kind) => {
            const vis = MILESTONE_VISUALS[kind];
            return (
              <span key={kind} class="chart-event-legend__item">
                <span
                  class="chart-event-legend__badge"
                  style={{ borderColor: vis.color, color: vis.color }}
                  aria-hidden="true"
                >
                  <svg
                    viewBox="0 0 16 16"
                    width="11"
                    height="11"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.8"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    aria-hidden="true"
                  >
                    <path d={vis.iconPath} />
                  </svg>
                </span>
                {vis.shortLabel}
              </span>
            );
          })}
        </div>
      )}

      {mcPending && <p class="muted small">Computing Monte Carlo range…</p>}

      {cur && idx !== null && (
        <ChartTooltip
          x={xAt(idx)}
          chartWidth={width}
          title={`${cur.year} · age ${cur.primaryAge}`}
          rows={[
            ...curEvents.map((ev) => ({
              label: MILESTONE_VISUALS[ev.kind].shortLabel,
              value: ev.detail ? `${ev.label} (${ev.detail})` : ev.label,
              color: MILESTONE_VISUALS[ev.kind].color,
            })),
            ...(curPct
              ? [
                  { label: "P90 net worth", value: fmtMoney(curPct.p90) },
                  { label: "P75 net worth", value: fmtMoney(curPct.p75) },
                  {
                    label: "Median (P50)",
                    value: fmtMoney(curPct.p50),
                    color: "var(--series-fan-median)",
                  },
                  { label: "P25 net worth", value: fmtMoney(curPct.p25) },
                  { label: "P10 net worth", value: fmtMoney(curPct.p10) },
                ]
              : []),
            ...(curBase
              ? [
                  {
                    label: "Baseline median",
                    value: fmtMoney(curBase.p50),
                    color: "var(--warn-line)",
                  },
                ]
              : []),
            {
              label: "Deterministic",
              value: fmtMoney(cur.netWorth),
              color: "var(--series-networth)",
            },
          ]}
        />
      )}
    </div>
  );
}
