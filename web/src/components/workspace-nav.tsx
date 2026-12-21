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
      onClick={() => onSelect(view)}
    >
      <span class="ws-nav__label">{label}</span>
      {badge !== undefined && <span class="ws-nav__badge">{badge}</span>}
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

      {!collapsed && (
        <nav class="ws-nav">
          <div class="ws-nav__group">{navBtn("overview", "Overview")}</div>

          <div class="ws-nav__group">
            <button
              type="button"
              class="ws-nav__group-title"
              aria-expanded={planOpen}
              onClick={() => setPlanOpen((o) => !o)}
            >
              <span>My Plan</span>
              <span aria-hidden="true">{planOpen ? "▾" : "▸"}</span>
            </button>
            {planOpen && (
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
            <div class="ws-nav__group-label">Analysis</div>
            {navBtn("cashflow", "Cash Flow & Sankey")}
            {navBtn("ledger", "Taxes & Ledger")}
          </div>

          <div class="ws-nav__group">
            <div class="ws-nav__group-label">Explorers</div>
            {navBtn("scenarios", "Scenario Manager", `${counts.scenarios}/5`)}
            {navBtn("explorers", "Roth & Social Security")}
            {navBtn("whatif", "What-If & Solver")}
          </div>
        </nav>
      )}
    </aside>
  );
}
