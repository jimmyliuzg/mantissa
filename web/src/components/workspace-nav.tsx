import { useState } from "preact/hooks";

export type WorkspaceView =
  | "overview"
  | "plan-summary"
  | "plan-accounts"
  | "plan-income"
  | "plan-expenses"
  | "plan-housing"
  | "plan-moneyflows"
  | "plan-assumptions"
  | "cashflow"
  | "ledger"
  | "scenarios"
  | "explorers"
  | "whatif";

export const WORKSPACE_VIEWS: readonly WorkspaceView[] = [
  "overview",
  "scenarios",
  "plan-summary",
  "plan-accounts",
  "plan-income",
  "plan-expenses",
  "plan-housing",
  "plan-moneyflows",
  "plan-assumptions",
  "cashflow",
  "ledger",
  "explorers",
  "whatif",
];

const VIEW_SET = new Set<string>(WORKSPACE_VIEWS);

export function parseWorkspaceViewFromHash(hash: string): WorkspaceView {
  const withoutQuery = hash.split("?")[0] ?? "";
  const match = withoutQuery.match(/^#\/?review\/([a-z0-9-]+)$/i);
  if (match?.[1] && VIEW_SET.has(match[1])) {
    return match[1] as WorkspaceView;
  }
  return "overview";
}

export function hashForWorkspaceView(view: WorkspaceView): string {
  return view === "overview" ? "#/review" : `#/review/${view}`;
}

export interface NavCounts {
  accounts: number;
  income: number;
  expenses: number;
  housingAndDebts: number;
  conversionsAndRollovers: number;
  scenarios: number;
}

interface WorkspaceNavProps {
  activeView: WorkspaceView;
  onSelect: (view: WorkspaceView) => void;
  counts: NavCounts;
  collapsed: boolean;
  onToggleCollapse: () => void;
  onCloseMobile?: () => void;
}

export function isPlanEditorView(view: WorkspaceView): boolean {
  return view.startsWith("plan-");
}

/** Map a config path (from Input Readiness) to its owning My Plan workspace view. */
export function viewForConfigPath(path: string): WorkspaceView {
  const clean = path.replace(/\[\d+\]/g, "");
  if (
    clean.startsWith("accounts") ||
    clean.startsWith("savings_order") ||
    clean === "surplus_account_id" ||
    clean === "input_metadata.account_breakdown"
  ) {
    return "plan-accounts";
  }
  if (clean.startsWith("income_streams") || clean.startsWith("windfalls")) {
    return "plan-income";
  }
  if (clean.startsWith("expenses") || clean.startsWith("age_events")) {
    return "plan-expenses";
  }
  if (clean.startsWith("mortgages") || clean.startsWith("housing_events")) {
    return "plan-housing";
  }
  if (
    clean.startsWith("roth_conversions") ||
    clean.startsWith("rollover_events") ||
    clean.startsWith("withdrawal_") ||
    clean.startsWith("guardrail_")
  ) {
    return "plan-moneyflows";
  }
  if (
    clean.startsWith("economic") ||
    clean.startsWith("glidepath") ||
    clean.startsWith("policy") ||
    clean.startsWith("contribution_policy")
  ) {
    return "plan-assumptions";
  }
  return "plan-summary";
}

const VIEW_ICONS: Record<WorkspaceView, string> = {
  overview: "M3 12h4l3-7 4 14 3-7h4",
  scenarios: "M4 6h7v12H4zM13 6h7v12h-7z",
  "plan-summary": "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm-7 8a7 7 0 0 1 14 0",
  "plan-accounts": "M3 7h18v11H3zM3 11h18M7 15h4",
  "plan-income": "M12 19V5m0 0-5 5m5-5 5 5",
  "plan-expenses": "M12 5v14m0 0-5-5m5 5 5-5",
  "plan-housing": "M3 10.5 12 4l9 6.5V20H3zM9 20v-6h6v6",
  "plan-moneyflows": "M4 8h13m0 0-3-3m3 3-3 3M20 16H7m0 0 3-3m-3 3 3 3",
  "plan-assumptions": "M4 17l5-5 4 3 7-8M4 20h16",
  cashflow: "M4 18V9m5 9V5m5 13v-6m5 6V7",
  ledger: "M4 5h16v14H4zM4 10h16M10 10v9",
  explorers: "M12 3v18M5 8h14M5 16h14",
  whatif: "M4 7h10m4 0h2M4 12h4m4 0h8M4 17h12m4 0h0M14 5v4M8 10v4M16 15v4",
};

function NavIcon({ view }: { view: WorkspaceView }) {
  return (
    <svg
      class="ws-nav__icon"
      viewBox="0 0 24 24"
      width="15"
      height="15"
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d={VIEW_ICONS[view]} />
    </svg>
  );
}

export function WorkspaceNav({
  activeView,
  onSelect,
  counts,
  collapsed,
  onToggleCollapse,
  onCloseMobile,
}: WorkspaceNavProps) {
  const [planOpen, setPlanOpen] = useState(true);

  const navBtn = (view: WorkspaceView, label: string, badge?: number | string) => (
    <button
      key={view}
      type="button"
      class={`ws-nav__item ${activeView === view ? "ws-nav__item--active" : ""}`}
      aria-current={activeView === view ? "page" : undefined}
      aria-label={collapsed ? label : undefined}
      title={collapsed ? (badge !== undefined ? `${label} (${badge})` : label) : undefined}
      onClick={() => onSelect(view)}
    >
      <span class="ws-nav__item-main">
        <NavIcon view={view} />
        {!collapsed && <span class="ws-nav__label">{label}</span>}
      </span>
      {!collapsed && badge !== undefined && <span class="ws-nav__badge">{badge}</span>}
    </button>
  );

  return (
    <aside
      class={`ws-sidebar ${collapsed ? "ws-sidebar--collapsed" : ""}`}
      aria-label="Workspace navigation"
    >
      <div class="ws-sidebar__header">
        {!collapsed && <span class="ws-sidebar__title">Workspace</span>}
        <button
          type="button"
          class="btn btn--sm btn--ghost ws-sidebar__toggle"
          aria-expanded={!collapsed}
          aria-label={collapsed ? "Expand sidebar navigation" : "Collapse sidebar navigation"}
          title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          onClick={onToggleCollapse}
        >
          {collapsed ? "»" : "«"}
        </button>
        {onCloseMobile && (
          <button
            type="button"
            class="btn btn--sm btn--ghost ws-sidebar__close"
            aria-label="Close navigation menu"
            onClick={onCloseMobile}
          >
            × Close
          </button>
        )}
      </div>

      <nav class={`ws-nav ${collapsed ? "ws-nav--rail" : ""}`}>
        <div class="ws-nav__group">
          {navBtn("overview", "Overview")}
          {navBtn("scenarios", "Scenario Manager", `${counts.scenarios}/5`)}
        </div>

        <div class="ws-nav__group">
          {!collapsed && (
            <button
              type="button"
              class="ws-nav__group-title"
              aria-expanded={planOpen}
              onClick={() => setPlanOpen((o) => !o)}
            >
              <span>My Plan</span>
              <span aria-hidden="true">{planOpen ? "▾" : "▸"}</span>
            </button>
          )}
          {(collapsed || planOpen) && (
            <div class="ws-nav__sublist">
              {navBtn("plan-summary", "Summary & Household")}
              {navBtn("plan-accounts", "Accounts & Savings", counts.accounts)}
              {navBtn("plan-income", "Income & Windfalls", counts.income)}
              {navBtn("plan-expenses", "Spending & Age Steps", counts.expenses)}
              {navBtn("plan-housing", "Housing & Debts", counts.housingAndDebts)}
              {navBtn("plan-moneyflows", "Withdrawals & Roth", counts.conversionsAndRollovers)}
              {navBtn("plan-assumptions", "Assumptions & Glidepath")}
            </div>
          )}
        </div>

        <div class="ws-nav__group">
          {!collapsed && <div class="ws-nav__group-label">Analysis</div>}
          {navBtn("cashflow", "Cash Flow & Sankey")}
          {navBtn("ledger", "Taxes & Ledger")}
        </div>

        <div class="ws-nav__group">
          {!collapsed && <div class="ws-nav__group-label">Explorers</div>}
          {navBtn("explorers", "Roth & Social Security")}
          {navBtn("whatif", "What-If & Solver")}
        </div>
      </nav>
    </aside>
  );
}
