import type { CashFlowRow } from "@engine";
import { useMemo, useState } from "preact/hooks";
import { nearestIndex, useElementWidth, xTickIndices } from "../../lib/chart-utils";
import { fmtMoney } from "../../lib/format";
import { items } from "../../lib/guided-editor";
import { ChartTooltip } from "../chart-tooltip";

interface RmdInsightProps {
  rows: CashFlowRow[];
  config: unknown;
  units: string;
}

const H = 240;
const M = { top: 20, right: 16, bottom: 28, left: 60 };

export function RmdInsight({ rows, config, units }: RmdInsightProps) {
  const [wrapRef, width] = useElementWidth<HTMLDivElement>(880);
  const [cursor, setCursor] = useState<number | null>(null);

  const accounts = useMemo(() => items(config, "accounts"), [config]);
  const rmdAccounts = useMemo(
    () =>
      accounts.filter((a) => {
        const t = String(a.type ?? "").toLowerCase();
        const tx = String(a.tax_treatment ?? "").toLowerCase();
        return (
          tx === "pre_tax" ||
          t === "inherited_ira" ||
          t === "inherited_roth_ira" ||
          ["401k", "trad_401k", "trad_ira", "traditional_ira", "403b", "457b"].includes(t)
        );
      }),
    [accounts],
  );

  const firstRmdRow = useMemo(
    () => rows.find((r) => (r.rmdTotal ?? 0) > 0 || (r.inheritedRmdTotal ?? 0) > 0),
    [rows],
  );

  const totals = useMemo(() => {
    const lifetimeTotalRmd = rows.reduce(
      (s, r) => s + Math.max(r.rmdTotal ?? 0, r.inheritedRmdTotal ?? 0),
      0,
    );
    const lifetimeInheritedRmd = rows.reduce((s, r) => s + (r.inheritedRmdTotal ?? 0), 0);
    const lifetimeOwnerRmd = Math.max(0, lifetimeTotalRmd - lifetimeInheritedRmd);
    const peakRmd = rows.reduce(
      (m, r) => Math.max(m, Math.max(r.rmdTotal ?? 0, r.inheritedRmdTotal ?? 0)),
      0,
    );
    return { lifetimeTotalRmd, lifetimeOwnerRmd, lifetimeInheritedRmd, peakRmd };
  }, [rows]);

  const activeRows = useMemo(() => {
    const rmdRows = rows.filter(
      (r) => (r.rmdTotal ?? 0) > 0 || (r.inheritedRmdTotal ?? 0) > 0 || r.primaryAge >= 70,
    );
    return rmdRows.length > 0 ? rmdRows : rows;
  }, [rows]);

  if (activeRows.length === 0) return <p class="muted">No annual projection rows available.</p>;

  const innerW = width - M.left - M.right;
  const innerH = H - M.top - M.bottom;
  const groupW = innerW / activeRows.length;
  const barW = Math.max(2, Math.min(groupW * 0.6, 18));
  const xAt = (i: number) => M.left + (i + 0.5) * groupW;

  const maxVal =
    Math.max(...activeRows.map((r) => Math.max(r.rmdTotal ?? 0, r.inheritedRmdTotal ?? 0)), 1) *
    1.1;
  const yAt = (v: number) => M.top + innerH - (v / maxVal) * innerH;
  const yTicks = [0, maxVal / 2, maxVal];
  const xTicks = xTickIndices(activeRows.length, innerW);
  const cur = cursor !== null ? activeRows[cursor] : undefined;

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
    <section class="panel" aria-label="Required Minimum Distributions analysis">
      <h2>Required Minimum Distributions (RMDs)</h2>
      <p class="muted small">
        IRS-mandated RMDs for pre-tax accounts and SECURE Act 10-year inherited-IRA distributions (
        {units}).
      </p>

      <div class="insight-kpi-grid">
        <div class="insight-kpi-card">
          <span class="small muted">First RMD year / age</span>
          <strong>
            {firstRmdRow ? `${firstRmdRow.year} (age ${firstRmdRow.primaryAge})` : "None triggered"}
          </strong>
        </div>
        <div class="insight-kpi-card">
          <span class="small muted">Cumulative RMDs (Total)</span>
          <strong>{fmtMoney(totals.lifetimeTotalRmd)}</strong>
        </div>
        <div class="insight-kpi-card">
          <span class="small muted">Inherited 10-yr distributions</span>
          <strong>{fmtMoney(totals.lifetimeInheritedRmd)}</strong>
        </div>
        <div class="insight-kpi-card">
          <span class="small muted">Peak annual RMD</span>
          <strong>{fmtMoney(totals.peakRmd)}</strong>
        </div>
      </div>

      <div class="chart-legend">
        <span class="legend-item">
          <span class="legend-swatch" style={{ background: "var(--warn-line)" }} />
          Owner RMD
        </span>
        <span class="legend-item">
          <span class="legend-swatch" style={{ background: "var(--acct-exempt)" }} />
          Inherited 10-yr distribution
        </span>
      </div>

      <div class="chart-wrap" ref={wrapRef}>
        <svg
          width={width}
          height={H}
          viewBox={`0 0 ${width} ${H}`}
          role="img"
          aria-label="Annual RMD trajectory"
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
          {activeRows.map((r, i) => {
            const totalRmd = Math.max(r.rmdTotal ?? 0, r.inheritedRmdTotal ?? 0);
            const inhRmd = r.inheritedRmdTotal ?? 0;
            const ownerRmd = Math.max(0, totalRmd - inhRmd);
            const yOwner = yAt(ownerRmd);
            const yInh = yAt(ownerRmd + inhRmd);
            return (
              <g key={r.year}>
                {ownerRmd > 0 && (
                  <rect
                    x={xAt(i) - barW / 2}
                    y={yOwner}
                    width={barW}
                    height={Math.max(0, yAt(0) - yOwner)}
                    fill="var(--warn-line)"
                    fill-opacity="0.88"
                  />
                )}
                {inhRmd > 0 && (
                  <rect
                    x={xAt(i) - barW / 2}
                    y={yInh}
                    width={barW}
                    height={Math.max(0, yOwner - yInh)}
                    fill="var(--acct-exempt)"
                    fill-opacity="0.88"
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
            title={`${cur.year} · age ${cur.primaryAge}`}
            rows={[
              {
                label: "Owner RMD",
                value: fmtMoney(Math.max(0, (cur.rmdTotal ?? 0) - (cur.inheritedRmdTotal ?? 0))),
                color: "var(--warn-line)",
              },
              ...(cur.inheritedRmdTotal && cur.inheritedRmdTotal > 0
                ? [
                    {
                      label: "Inherited 10-yr RMD",
                      value: fmtMoney(cur.inheritedRmdTotal),
                      color: "var(--acct-exempt)",
                    },
                  ]
                : []),
              ...Object.entries(cur.rmdByAccount ?? {}).map(([aid, amt]) => ({
                label: `Account: ${aid}`,
                value: fmtMoney(amt),
              })),
            ]}
          />
        )}
      </div>

      {rmdAccounts.length > 0 && (
        <div class="table-wrap" style={{ marginTop: "12px" }}>
          <table class="review-data-table">
            <caption>RMD-eligible &amp; inherited accounts</caption>
            <thead>
              <tr>
                <th>Account</th>
                <th>Type</th>
                <th>Owner</th>
                <th class="num-col">Opening balance</th>
                <th class="num-col">Cumulative RMDs</th>
              </tr>
            </thead>
            <tbody>
              {rmdAccounts.map((acc) => {
                const aid = String(acc.id ?? "");
                const cum = rows.reduce((s, r) => s + (r.rmdByAccount?.[aid] ?? 0), 0);
                return (
                  <tr key={aid || String(acc.name)}>
                    <th>{String(acc.name ?? aid)}</th>
                    <td>{String(acc.type ?? "pre_tax")}</td>
                    <td>{String(acc.owner ?? "primary")}</td>
                    <td class="num-col">{fmtMoney(Number(acc.balance ?? 0))}</td>
                    <td class="num-col">{fmtMoney(cum)}</td>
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
