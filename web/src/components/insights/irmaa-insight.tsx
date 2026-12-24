import type { CashFlowRow } from "@engine";
import { useMemo, useState } from "preact/hooks";
import { nearestIndex, useElementWidth, xTickIndices } from "../../lib/chart-utils";
import { fmtMoney } from "../../lib/format";
import { ChartTooltip } from "../chart-tooltip";

interface IrmaaInsightProps {
  rows: CashFlowRow[];
  units: string;
}

const H = 240;
const M = { top: 20, right: 16, bottom: 28, left: 64 };

export function IrmaaInsight({ rows, units }: IrmaaInsightProps) {
  const [wrapRef, width] = useElementWidth<HTMLDivElement>(880);
  const [cursor, setCursor] = useState<number | null>(null);

  const medicareRows = useMemo(
    () =>
      rows.filter(
        (r) =>
          r.primaryAge >= 63 ||
          (r.spouseAge !== null && r.spouseAge >= 63) ||
          (r.irmaaSurcharge ?? 0) > 0,
      ),
    [rows],
  );

  const activeRows = medicareRows.length > 0 ? medicareRows : rows;

  const summary = useMemo(() => {
    const lifetimeSurcharge = rows.reduce((s, r) => s + (r.irmaaSurcharge ?? 0), 0);
    const surchargeYears = rows.filter((r) => (r.irmaaSurcharge ?? 0) > 0).length;
    const peakSurcharge = rows.reduce(
      (best, r) => ((r.irmaaSurcharge ?? 0) > (best?.irmaaSurcharge ?? 0) ? r : best),
      rows[0],
    );
    const peakMagi = rows.reduce(
      (best, r) =>
        (r.irmaaMagiLookbackNominal ?? r.magiNominal ?? 0) >
        (best?.irmaaMagiLookbackNominal ?? best?.magiNominal ?? 0)
          ? r
          : best,
      rows[0],
    );
    return { lifetimeSurcharge, surchargeYears, peakSurcharge, peakMagi };
  }, [rows]);

  if (activeRows.length === 0) return <p class="muted">No annual projection rows available.</p>;

  const innerW = width - M.left - M.right;
  const innerH = H - M.top - M.bottom;
  const groupW = innerW / activeRows.length;
  const barW = Math.max(2, Math.min(groupW * 0.55, 18));
  const xAt = (i: number) => M.left + (i + 0.5) * groupW;

  const maxMagi =
    Math.max(...activeRows.map((r) => r.irmaaMagiLookbackNominal ?? r.magiNominal ?? 0), 1) * 1.1;
  const yMagi = (v: number) => M.top + innerH - (v / maxMagi) * innerH;
  const yTicks = [0, maxMagi / 2, maxMagi];
  const xTicks = xTickIndices(activeRows.length, innerW);
  const cur = cursor !== null ? activeRows[cursor] : undefined;

  const magiPath = activeRows
    .map((r, i) => {
      const magi = r.irmaaMagiLookbackNominal ?? r.magiNominal ?? 0;
      return `${i === 0 ? "M" : "L"} ${xAt(i)} ${yMagi(magi)}`;
    })
    .join(" ");

  function onPointerMove(e: PointerEvent) {
    const rect = (e.currentTarget as SVGElement).getBoundingClientRect();
    setCursor(nearestIndex(e.clientX - rect.left - M.left, innerW, activeRows.length));
  }

  function onKeyDown(e: KeyboardEvent) {
    const last = activeRows.length - 1;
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
    <section class="panel" aria-label="Medicare IRMAA surcharge analysis">
      <h2>Medicare IRMAA surcharges</h2>
      <p class="muted small">
        Engine-computed 2-year lookback MAGI (nominal) and resulting Medicare Part B + Part D IRMAA
        surcharges ({units}). Brackets are evaluated directly by the Python tax-law engine.
      </p>

      <div class="insight-kpi-grid">
        <div class="insight-kpi-card">
          <span class="small muted">Lifetime IRMAA surcharges</span>
          <strong>{fmtMoney(summary.lifetimeSurcharge)}</strong>
        </div>
        <div class="insight-kpi-card">
          <span class="small muted">Years above Tier 1</span>
          <strong>{summary.surchargeYears}</strong>
        </div>
        <div class="insight-kpi-card">
          <span class="small muted">Peak annual surcharge</span>
          <strong>
            {summary.peakSurcharge && (summary.peakSurcharge.irmaaSurcharge ?? 0) > 0
              ? `${fmtMoney(summary.peakSurcharge.irmaaSurcharge ?? 0)} (${summary.peakSurcharge.year})`
              : "$0"}
          </strong>
        </div>
        <div class="insight-kpi-card">
          <span class="small muted">Peak lookback MAGI</span>
          <strong>
            {summary.peakMagi
              ? fmtMoney(
                  summary.peakMagi.irmaaMagiLookbackNominal ?? summary.peakMagi.magiNominal ?? 0,
                )
              : "$0"}
          </strong>
        </div>
      </div>

      <div class="chart-legend">
        <span class="legend-item">
          <span class="legend-swatch legend-swatch--line" style={{ background: "var(--accent)" }} />
          2-year lookback MAGI (nominal)
        </span>
        <span class="legend-item">
          <span class="legend-swatch" style={{ background: "var(--series-taxes)" }} />
          IRMAA surcharge triggered
        </span>
      </div>

      <div class="chart-wrap" ref={wrapRef}>
        <svg
          width={width}
          height={H}
          viewBox={`0 0 ${width} ${H}`}
          role="img"
          aria-label="Medicare IRMAA lookback MAGI and surcharges"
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
              y1={yMagi(v)}
              y2={yMagi(v)}
              stroke="currentColor"
              stroke-opacity="0.1"
            />
          ))}
          {activeRows.map((r, i) => {
            const surcharge = r.irmaaSurcharge ?? 0;
            if (surcharge <= 0) return null;
            const magi = r.irmaaMagiLookbackNominal ?? r.magiNominal ?? 0;
            return (
              <rect
                key={r.year}
                x={xAt(i) - barW / 2}
                y={yMagi(magi)}
                width={barW}
                height={Math.max(4, yMagi(0) - yMagi(magi))}
                fill="var(--series-taxes)"
                fill-opacity="0.3"
              />
            );
          })}
          <path d={magiPath} fill="none" stroke="var(--accent)" stroke-width="2" />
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
              y={yMagi(v) + 3}
              text-anchor="end"
              font-size="10"
              fill="currentColor"
            >
              {fmtMoney(v)}
            </text>
          ))}
          {xTicks.map((i) => {
            const r = activeRows[i];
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
            title={`${cur.year} · age ${cur.primaryAge}${cur.filingStatus ? ` (${cur.filingStatus.toUpperCase()})` : ""}`}
            rows={[
              {
                label: "2-yr lookback MAGI (nom.)",
                value: fmtMoney(cur.irmaaMagiLookbackNominal ?? cur.magiNominal ?? 0),
                color: "var(--accent)",
              },
              {
                label: "IRMAA surcharge",
                value: fmtMoney(cur.irmaaSurcharge ?? 0),
                color: "var(--series-taxes)",
              },
            ]}
          />
        )}
      </div>

      <div class="table-wrap" style={{ marginTop: "12px" }}>
        <table class="review-data-table">
          <thead>
            <tr>
              <th>Year</th>
              <th>Age</th>
              <th>Filing</th>
              <th class="num-col">Lookback MAGI (nom.)</th>
              <th class="num-col">Current MAGI (nom.)</th>
              <th class="num-col">IRMAA surcharge</th>
            </tr>
          </thead>
          <tbody>
            {activeRows
              .filter((r) => (r.irmaaSurcharge ?? 0) > 0 || r.primaryAge >= 65)
              .slice(0, 25)
              .map((r) => (
                <tr key={r.year}>
                  <th>{r.year}</th>
                  <td>
                    {r.spouseAge !== null ? `${r.primaryAge} / ${r.spouseAge}` : r.primaryAge}
                  </td>
                  <td>{r.filingStatus ? r.filingStatus.toUpperCase() : "—"}</td>
                  <td class="num-col">
                    {fmtMoney(r.irmaaMagiLookbackNominal ?? r.magiNominal ?? 0)}
                  </td>
                  <td class="num-col">{fmtMoney(r.magiNominal ?? 0)}</td>
                  <td class="num-col">{fmtMoney(r.irmaaSurcharge ?? 0)}</td>
                </tr>
              ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
