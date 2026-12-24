import { useState } from "preact/hooks";

export type WorkspaceView =
  | "overview"
  | "plan-summary"
  | "plan-accounts"
  | "plan-income"
  | "plan-expenses"
  | "plan-housing"
  | "plan-moneyflows"
  | "plan-estate"
  | "plan-assumptions"
  | "investments-today"
  | "investments-future"
  | "insight-lifetime-income"
  | "insight-net-worth"
  | "cashflow"
  | "insight-income-expenses"
  | "insight-savings"
  | "insight-surplus-gap"
  | "insight-irmaa"
  | "insight-rmds"
  | "insight-guardrails"
  | "ledger"
  | "scenarios"
  | "explorers"
  | "explorer-market-risk"
  | "explorer-debt-payoff"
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
  "plan-estate",
  "plan-assumptions",
  "investments-today",
  "investments-future",
  "insight-lifetime-income",
  "insight-net-worth",
  "cashflow",
  "insight-income-expenses",
  "insight-savings",
  "insight-surplus-gap",
  "insight-irmaa",
  "insight-rmds",
  "insight-guardrails",
  "ledger",
  "explorers",
  "explorer-market-risk",
  "explorer-debt-payoff",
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
  if (
    clean.startsWith("expenses") ||
    clean.startsWith("age_events") ||
    clean.startsWith("ltc_config") ||
    clean === "ltc_funding_mode" ||
    clean === "ltc_insurance_annual_premium" ||
    clean.startsWith("medicare_config")
  ) {
    return "plan-expenses";
  }
  if (
    clean.startsWith("mortgages") ||
    clean.startsWith("housing_events") ||
    clean.startsWith("debts") ||
    clean.startsWith("reverse_mortgages")
  ) {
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
    clean === "legacy_goal" ||
    clean === "survivor_expense_ratio" ||
    clean.startsWith("input_metadata.estate_checklist")
  ) {
    return "plan-estate";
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
  "plan-estate": "M9 12l2 2 4-4M5 4h14v16H5z",
  "plan-assumptions": "M4 17l5-5 4 3 7-8M4 20h16",
  "investments-today": "M12 3a9 9 0 1 0 9 9h-9z",
  "investments-future": "M3 17l6-6 4 4 8-8",
  "insight-lifetime-income": "M4 18V8m5 10V5m5 13v-7m5 7V9",
  "insight-net-worth": "M3 17l5-5 4 2 8-8",
  cashflow: "M4 18V9m5 9V5m5 13v-6m5 6V7",
  "insight-income-expenses": "M4 12h16M7 7v10m5-13v13m5-8v8",
  "insight-savings": "M5 18h14M6 14l4-4 4 3 4-6",
  "insight-surplus-gap": "M4 12h16M7 8v4m5 0v5m5-9v4",
  "insight-irmaa": "M4 6h16M4 12h10M4 18h16",
  "insight-rmds": "M12 4v16m-5-5 5 5 5-5",
  "insight-guardrails": "M4 7h16M4 17h16M6 12h12",
  ledger: "M4 5h16v14H4zM4 10h16M10 10v9",
  explorers: "M12 3v18M5 8h14M5 16h14",
  "explorer-market-risk": "M3 6l5 6 4-3 4 7 5-4",
  "explorer-debt-payoff": "M4 7h16v10H4zM8 12h8",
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
  const [insightsOpen, setInsightsOpen] = useState(true);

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
          <a
            href="#/full-plan"
            class="ws-nav__item"
            title={collapsed ? "View Full Plan" : undefined}
          >
            <span class="ws-nav__item-main">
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
                <path d="M6 4h9l5 5v11H6zM15 4v5h5M9 13h6M9 17h6" />
              </svg>
              {!collapsed && <span class="ws-nav__label">View Full Plan</span>}
            </span>
          </a>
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
              {navBtn("plan-expenses", "Spending & Healthcare", counts.expenses)}
              {navBtn("plan-housing", "Housing & Debts", counts.housingAndDebts)}
              {navBtn("plan-moneyflows", "Withdrawals & Roth", counts.conversionsAndRollovers)}
              {navBtn("plan-estate", "Estate & Legacy")}
              {navBtn("plan-assumptions", "Assumptions & Glidepath")}
            </div>
          )}
        </div>

        <div class="ws-nav__group">
          {!collapsed && <div class="ws-nav__group-label">Investments</div>}
          {navBtn("investments-today", "Investments: Today")}
          {navBtn("investments-future", "Investments: Future")}
        </div>

        <div class="ws-nav__group">
          {!collapsed && (
            <button
              type="button"
              class="ws-nav__group-title"
              aria-expanded={insightsOpen}
              onClick={() => setInsightsOpen((o) => !o)}
            >
              <span>Insights Library</span>
              <span aria-hidden="true">{insightsOpen ? "▾" : "▸"}</span>
            </button>
          )}
          {(collapsed || insightsOpen) && (
            <div class="ws-nav__sublist">
              {navBtn("insight-lifetime-income", "Lifetime Income")}
              {navBtn("insight-net-worth", "Net Worth")}
              {navBtn("cashflow", "Cash Flow & Sankey")}
              {navBtn("insight-income-expenses", "Income & Expenses")}
              {navBtn("insight-savings", "Savings & Balances")}
              {navBtn("insight-surplus-gap", "Surplus & Gaps")}
              {navBtn("insight-irmaa", "Medicare IRMAA")}
              {navBtn("insight-rmds", "RMDs")}
              {navBtn("insight-guardrails", "Withdrawals & Guardrails")}
              {navBtn("ledger", "Taxes & Ledger")}
            </div>
          )}
        </div>

        <div class="ws-nav__group">
          {!collapsed && <div class="ws-nav__group-label">Explorers</div>}
          {navBtn("explorers", "Roth & Social Security")}
          {navBtn("explorer-market-risk", "Market Risk")}
          {navBtn("explorer-debt-payoff", "Debt Payoff")}
          {navBtn("whatif", "What-If & Solver")}
        </div>
      </nav>
    </aside>
  );
}
