import type { CashFlowRow } from "@engine";
import { useMemo, useState } from "preact/hooks";
import { useElementWidth } from "../lib/chart-utils";
import { fmtMoney, fmtPct } from "../lib/format";

export interface SankeyItem {
  id: string;
  label: string;
  value: number;
  color: string;
}

export interface SankeyModel {
  sources: SankeyItem[];
  uses: SankeyItem[];
  totalFlow: number;
}

const SOURCE_PALETTE = ["var(--series-income)", "#2f6fb3", "#4c9c8c", "#5c78c4", "#3b8ea5"];

const EXPENSE_PALETTE = ["var(--series-expenses)", "#b88a28", "#966b1d", "#c4933f", "#876424"];

export function buildSankeyModel(row: CashFlowRow): SankeyModel {
  const sources: SankeyItem[] = [];
  const uses: SankeyItem[] = [];

  // 1. Income sources
  const incomeEntries = Object.entries(row.incomeBySource ?? {}).filter(([, v]) => v > 1);
  if (incomeEntries.length > 0) {
    incomeEntries
      .sort((a, b) => b[1] - a[1])
      .forEach(([label, value], i) => {
        sources.push({
          id: `inc-${label}`,
          label,
          value,
          color: SOURCE_PALETTE[i % SOURCE_PALETTE.length] ?? "var(--series-income)",
        });
      });
  } else if (row.income > 1) {
    sources.push({
      id: "inc-total",
      label: "Income",
      value: row.income,
      color: "var(--series-income)",
    });
  }

  // 2. Withdrawals (split by tax treatment when available)
  const wbt = row.withdrawalsByTreatment;
  if (wbt) {
    const bucketDefs: Array<[keyof typeof wbt, string, string]> = [
      ["taxable", "Taxable withdrawals", "var(--acct-taxable)"],
      ["preTax", "Pre-tax withdrawals", "var(--acct-pre-tax)"],
      ["roth", "Roth withdrawals", "var(--acct-roth)"],
      ["taxExempt", "HSA / Exempt withdrawals", "var(--acct-exempt)"],
      ["other", "Other withdrawals", "var(--acct-other)"],
    ];
    for (const [key, label, color] of bucketDefs) {
      if (wbt[key] > 1) {
        sources.push({ id: `wd-${key}`, label, value: wbt[key], color });
      }
    }
  } else if (row.withdrawals && row.withdrawals > 1) {
    sources.push({
      id: "wd-total",
      label: "Portfolio withdrawals",
      value: row.withdrawals,
      color: "var(--acct-taxable)",
    });
  }

  // 3. Funding shortfall (if any)
  if (row.fundingShortfall && row.fundingShortfall > 1) {
    sources.push({
      id: "shortfall",
      label: "Unmet funding gap",
      value: row.fundingShortfall,
      color: "var(--bad)",
    });
  }

  // 4. Expense categories
  const expenseEntries = Object.entries(row.expensesByCategory ?? {}).filter(([, v]) => v > 1);
  if (expenseEntries.length > 0) {
    expenseEntries
      .sort((a, b) => b[1] - a[1])
      .forEach(([label, value], i) => {
        uses.push({
          id: `exp-${label}`,
          label,
          value,
          color: EXPENSE_PALETTE[i % EXPENSE_PALETTE.length] ?? "var(--series-expenses)",
        });
      });
  } else if (row.expenses > 1) {
    uses.push({
      id: "exp-total",
      label: "Spending",
      value: row.expenses,
      color: "var(--series-expenses)",
    });
  }

  // 5. Taxes
  if (row.taxes > 1) {
    uses.push({
      id: "taxes",
      label: "Taxes",
      value: row.taxes,
      color: "var(--series-taxes)",
    });
  }

  // 6. Contributions / Savings
  const cbt = row.contributionsByTreatment;
  let totalContributed = 0;
  if (cbt) {
    const contribDefs: Array<[keyof typeof cbt, string, string]> = [
      ["preTax", "Pre-tax savings", "var(--acct-pre-tax)"],
      ["roth", "Roth savings", "var(--acct-roth)"],
      ["taxable", "Taxable savings", "var(--acct-taxable)"],
      ["taxExempt", "HSA / Exempt savings", "var(--acct-exempt)"],
      ["other", "Other savings", "var(--acct-other)"],
    ];
    for (const [key, label, color] of contribDefs) {
      if (cbt[key] > 1) {
        uses.push({ id: `sav-${key}`, label, value: cbt[key], color });
        totalContributed += cbt[key];
      }
    }
  } else if (row.contributions && row.contributions > 1) {
    uses.push({
      id: "sav-total",
      label: "Account contributions",
      value: row.contributions,
      color: "var(--good)",
    });
    totalContributed = row.contributions;
  }

  // Reconcile any residual surplus or cash-flow balance cleanly
  const sumSources = sources.reduce((s, x) => s + x.value, 0);
  const sumUses = uses.reduce((s, x) => s + x.value, 0);
  if (sumSources - sumUses > 50 && totalContributed < sumSources - sumUses + totalContributed) {
    uses.push({
      id: "surplus-cash",
      label: "Surplus cash retained",
      value: sumSources - sumUses,
      color: "var(--good)",
    });
  } else if (sumUses - sumSources > 50) {
    sources.push({
      id: "cash-draw",
      label: "Portfolio / cash draw",
      value: sumUses - sumSources,
      color: "var(--acct-taxable)",
    });
  }

  const totalFlow = Math.max(
    sources.reduce((s, x) => s + x.value, 0),
    uses.reduce((s, x) => s + x.value, 0),
    1,
  );
  return { sources, uses, totalFlow };
}

interface PositionedNode extends SankeyItem {
  y: number;
  h: number;
}

function layoutColumn(
  items: SankeyItem[],
  top: number,
  availH: number,
  gap: number,
): PositionedNode[] {
  if (items.length === 0) return [];
  const total = items.reduce((s, x) => s + x.value, 0) || 1;
  const usableH = Math.max(40, availH - gap * Math.max(0, items.length - 1));
  let y = top;
  return items.map((item) => {
    const h = Math.max(8, (item.value / total) * usableH);
    const node = { ...item, y, h };
    y += h + gap;
    return node;
  });
}

export function CashFlowSankey({
  rows,
  retirementYear,
  units,
}: {
  rows: CashFlowRow[];
  retirementYear?: number;
  units: string;
}) {
  const [wrapRef, width] = useElementWidth<HTMLDivElement>(840);
  const defaultIdx = useMemo(() => {
    if (!retirementYear) return 0;
    const found = rows.findIndex((r) => r.year === retirementYear);
    return found >= 0 ? found : 0;
  }, [rows, retirementYear]);

  const [selectedIdx, setSelectedIdx] = useState(defaultIdx);
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  if (rows.length === 0) return <p class="muted small">No cash-flow rows available.</p>;

  const safeIdx = Math.min(Math.max(0, selectedIdx), rows.length - 1);
  const row = rows[safeIdx];
  if (!row) return null;

  const model = buildSankeyModel(row);
  const rmdIdx = rows.findIndex((r) => r.primaryAge >= 73);
  const retireIdx = retirementYear ? rows.findIndex((r) => r.year === retirementYear) : -1;

  const H = Math.max(280, Math.max(model.sources.length, model.uses.length) * 44 + 48);
  const padY = 20;
  const availH = H - padY * 2;
  const nodeW = 14;
  const labelW = Math.min(200, Math.floor(width * 0.25));
  const leftX = labelW;
  const rightX = width - labelW - nodeW;
  const centerX = Math.round((leftX + rightX) / 2);

  const leftNodes = layoutColumn(model.sources, padY, availH, 10);
  const rightNodes = layoutColumn(model.uses, padY, availH, 10);

  const centerH = Math.max(
    leftNodes.reduce((s, n) => s + n.h, 0),
    rightNodes.reduce((s, n) => s + n.h, 0),
    80,
  );
  const centerTop = Math.max(padY, (H - centerH) / 2);

  // Compute ribbon attachment slices along the center pool bar
  const sumLeftH = leftNodes.reduce((s, n) => s + n.h, 0) || 1;
  let leftCursor = centerTop;
  const leftRibbons = leftNodes.map((node) => {
    const sliceH = (node.h / sumLeftH) * centerH;
    const cy0 = leftCursor;
    leftCursor += sliceH;
    const x0 = leftX + nodeW;
    const x1 = centerX;
    const mx = (x0 + x1) / 2;
    const d = `M ${x0} ${node.y} C ${mx} ${node.y}, ${mx} ${cy0}, ${x1} ${cy0} L ${x1} ${cy0 + sliceH} C ${mx} ${cy0 + sliceH}, ${mx} ${node.y + node.h}, ${x0} ${node.y + node.h} Z`;
    return { node, d };
  });

  const sumRightH = rightNodes.reduce((s, n) => s + n.h, 0) || 1;
  let rightCursor = centerTop;
  const rightRibbons = rightNodes.map((node) => {
    const sliceH = (node.h / sumRightH) * centerH;
    const cy0 = rightCursor;
    rightCursor += sliceH;
    const x0 = centerX + nodeW;
    const x1 = rightX;
    const mx = (x0 + x1) / 2;
    const d = `M ${x0} ${cy0} C ${mx} ${cy0}, ${mx} ${node.y}, ${x1} ${node.y} L ${x1} ${node.y + node.h} C ${mx} ${node.y + node.h}, ${mx} ${cy0 + sliceH}, ${x0} ${cy0 + sliceH} Z`;
    return { node, d };
  });

  const hoveredItem =
    [...model.sources, ...model.uses].find((item) => item.id === hoveredId) ?? null;

  return (
    <section class="panel" aria-label="Annual cash-flow Sankey diagram">
      <h2>Annual cash-flow Sankey</h2>
      <p class="muted small">
        Trace where every dollar comes from and goes in a single year ({units}). Scrub the timeline
        or jump to a milestone year.
      </p>

      <div class="sankey-controls">
        <div class="plan-toolbar__group">
          <button
            type="button"
            class="btn btn--sm"
            disabled={safeIdx === 0}
            onClick={() => setSelectedIdx(Math.max(0, safeIdx - 1))}
          >
            ← Prev
          </button>
          <strong class="mono">
            {row.year} · age {row.primaryAge}
            {row.spouseAge !== null ? ` / ${row.spouseAge}` : ""}
          </strong>
          <button
            type="button"
            class="btn btn--sm"
            disabled={safeIdx === rows.length - 1}
            onClick={() => setSelectedIdx(Math.min(rows.length - 1, safeIdx + 1))}
          >
            Next →
          </button>
        </div>

        <div class="plan-toolbar__group">
          <button
            type="button"
            class={`btn btn--sm ${safeIdx === 0 ? "btn--primary" : ""}`}
            onClick={() => setSelectedIdx(0)}
          >
            Start ({rows[0]?.year})
          </button>
          {retireIdx >= 0 && (
            <button
              type="button"
              class={`btn btn--sm ${safeIdx === retireIdx ? "btn--primary" : ""}`}
              onClick={() => setSelectedIdx(retireIdx)}
            >
              Retirement ({retirementYear})
            </button>
          )}
          {rmdIdx >= 0 && (
            <button
              type="button"
              class={`btn btn--sm ${safeIdx === rmdIdx ? "btn--primary" : ""}`}
              onClick={() => setSelectedIdx(rmdIdx)}
            >
              Age 73 RMD ({rows[rmdIdx]?.year})
            </button>
          )}
          <button
            type="button"
            class={`btn btn--sm ${safeIdx === rows.length - 1 ? "btn--primary" : ""}`}
            onClick={() => setSelectedIdx(rows.length - 1)}
          >
            Final ({rows[rows.length - 1]?.year})
          </button>
        </div>
      </div>

      <label class="sankey-slider">
        <span class="small muted">Year: {row.year}</span>
        <input
          type="range"
          min={0}
          max={Math.max(0, rows.length - 1)}
          value={safeIdx}
          aria-label="Select projection year for Sankey diagram"
          onInput={(e) => setSelectedIdx(Number(e.currentTarget.value))}
        />
        <span class="small mono">Total flow: {fmtMoney(model.totalFlow)}</span>
      </label>

      {hoveredItem && (
        <output class="sankey-readout small">
          <strong>{hoveredItem.label}</strong>: {fmtMoney(hoveredItem.value)} (
          {fmtPct(hoveredItem.value / model.totalFlow)} of {row.year} cash flow)
        </output>
      )}

      <div class="chart-wrap" ref={wrapRef}>
        <svg
          width={width}
          height={H}
          viewBox={`0 0 ${width} ${H}`}
          role="img"
          aria-label={`Cash flow Sankey for ${row.year}: total flow ${fmtMoney(model.totalFlow)}.`}
          class="chart sankey-svg"
        >
          {/* Left -> Center ribbons */}
          {leftRibbons.map(({ node, d }) => (
            <path
              key={node.id}
              d={d}
              fill={node.color}
              fill-opacity={hoveredId === null ? 0.32 : hoveredId === node.id ? 0.65 : 0.1}
              onPointerEnter={() => setHoveredId(node.id)}
              onPointerLeave={() => setHoveredId(null)}
            />
          ))}

          {/* Center -> Right ribbons */}
          {rightRibbons.map(({ node, d }) => (
            <path
              key={node.id}
              d={d}
              fill={node.color}
              fill-opacity={hoveredId === null ? 0.32 : hoveredId === node.id ? 0.65 : 0.1}
              onPointerEnter={() => setHoveredId(node.id)}
              onPointerLeave={() => setHoveredId(null)}
            />
          ))}

          {/* Center cash pool bar */}
          <rect
            x={centerX}
            y={centerTop}
            width={nodeW}
            height={centerH}
            rx={3}
            fill="var(--fg-muted)"
            fill-opacity={0.75}
          />
          <text
            x={centerX + nodeW / 2}
            y={Math.max(12, centerTop - 6)}
            text-anchor="middle"
            font-size="11"
            font-weight="600"
            fill="currentColor"
          >
            Cash Pool · {fmtMoney(model.totalFlow)}
          </text>

          {/* Left nodes & labels */}
          {leftNodes.map((node) => (
            <g
              key={node.id}
              onPointerEnter={() => setHoveredId(node.id)}
              onPointerLeave={() => setHoveredId(null)}
            >
              <rect x={leftX} y={node.y} width={nodeW} height={node.h} rx={2} fill={node.color} />
              <text
                x={leftX - 8}
                y={node.y + node.h / 2 - 2}
                text-anchor="end"
                font-size="11"
                font-weight="600"
                fill="var(--fg)"
              >
                {truncate(node.label, 24)}
              </text>
              <text
                x={leftX - 8}
                y={node.y + node.h / 2 + 11}
                text-anchor="end"
                font-size="10"
                fill="var(--fg-muted)"
              >
                {fmtMoney(node.value)} ({fmtPct(node.value / model.totalFlow)})
              </text>
            </g>
          ))}

          {/* Right nodes & labels */}
          {rightNodes.map((node) => (
            <g
              key={node.id}
              onPointerEnter={() => setHoveredId(node.id)}
              onPointerLeave={() => setHoveredId(null)}
            >
              <rect x={rightX} y={node.y} width={nodeW} height={node.h} rx={2} fill={node.color} />
              <text
                x={rightX + nodeW + 8}
                y={node.y + node.h / 2 - 2}
                text-anchor="start"
                font-size="11"
                font-weight="600"
                fill="var(--fg)"
              >
                {truncate(node.label, 24)}
              </text>
              <text
                x={rightX + nodeW + 8}
                y={node.y + node.h / 2 + 11}
                text-anchor="start"
                font-size="10"
                fill="var(--fg-muted)"
              >
                {fmtMoney(node.value)} ({fmtPct(node.value / model.totalFlow)})
              </text>
            </g>
          ))}
        </svg>
      </div>
    </section>
  );
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
