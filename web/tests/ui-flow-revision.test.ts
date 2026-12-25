import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunResult } from "../src/engine/types";

const mocks = vi.hoisted(() => ({
  ready: true,
  bootstrap: vi.fn(async () => {}),
  run: vi.fn(),
  cancel: vi.fn(),
}));
vi.mock("@engine", () => ({
  engine: {
    isReady: () => mocks.ready,
    bootstrap: mocks.bootstrap,
    run: mocks.run,
    cancel: mocks.cancel,
  },
}));

import { ConfirmButton } from "../src/components/confirm-button";
import { MonteCarloFan } from "../src/components/monte-carlo-fan";
import { PlanVerdict } from "../src/components/plan-verdict";
import { hashForWorkspaceView, parseWorkspaceViewFromHash } from "../src/components/workspace-nav";
import { setRememberPlan } from "../src/lib/drafts";
import {
  computeLifePhases,
  extractChartTimelineEvents,
  extractPlanMilestones,
  groupMilestonesByYear,
} from "../src/lib/milestones";
import { createInitialWorkspace, createScenarioFromConfig } from "../src/lib/scenarios";
import { ViewerBody, loadInitial } from "../src/pages/viewer";

const config = {
  name: "Revision Test Household",
  start_year: 2027,
  state: "NY",
  primary: {
    name: "Alex",
    birth_date: "1982-01-01",
    retirement_date: "2047-01-01",
    longevity_age: 92,
    coverage_type: "auto",
  },
  spouse: null,
  economic: { inflation: 0.025, equity_real_return: 0.06, bond_real_return: 0.025 },
  accounts: [
    {
      id: "brokerage",
      name: "Brokerage",
      type: "brokerage",
      tax_treatment: "taxable",
      balance: 200_000,
    },
    {
      id: "401k",
      name: "401(k)",
      type: "401k",
      tax_treatment: "pre_tax",
      balance: 400_000,
    },
    {
      id: "roth",
      name: "Roth IRA",
      type: "roth_ira",
      tax_treatment: "roth",
      balance: 100_000,
    },
  ],
  income_streams: [
    {
      id: "salary",
      name: "Salary",
      owner: "primary",
      monthly_amount: 10_000,
      start_date: "2027-01-01",
      end_date: "2047-01-01",
      is_w2: true,
    },
  ],
  expenses: [
    {
      id: "living",
      name: "Living",
      monthly_amount: 5_000,
      start_date: "2027-01-01",
      end_date: "2074-12-31",
      is_must_spend: true,
    },
  ],
  social_security: {
    primary_benefit_at_67: 3_200,
    primary_claiming_age: 67,
  },
  mortgages: [],
};

const mockResult: RunResult = {
  kpis: {
    successRate: 0.91,
    medianFinalNetWorth: 1_900_000,
    p10FinalNetWorth: 650_000,
    p90FinalNetWorth: 3_500_000,
    medianLifetimeTaxes: 420_000,
    outOfSavingsRate: 0.03,
    numSimulations: 1000,
  },
  outcomes: {
    schema_version: 1,
    planned_spending_met_rate: 0.88,
    adjusted_spending_met_rate: 0.94,
    account_access_met_rate: 1.0,
    legacy_target_met_rate: 0.9,
    terminal_estate_estimate_runs: 1000,
    denominators: { spending: 1000, account_access: 1000, legacy: 1000 },
    base_year: 2027,
    monetary_convention: "real",
    legacy_target_base_year: 500_000,
    first_funding_shortfall_year_counts: { "2054": 12 },
    first_funding_shortfall_cause_counts: { liquid_capital: 12 },
  },
  cashFlow: [
    {
      year: 2027,
      primaryAge: 45,
      spouseAge: null,
      income: 120_000,
      expenses: 60_000,
      taxes: 24_000,
      netWorth: 736_000,
      netCashFlow: 36_000,
    },
  ],
  mc: {
    percentiles: [{ percentile: 50, value: 1_900_000 }],
    method: "gaussian",
    yearlyPercentiles: [
      { age: 45, p10: 680_000, p25: 710_000, p50: 736_000, p75: 760_000, p90: 790_000 },
    ],
  },
  warnings: [],
  inputReadiness: {
    provisional: true,
    access_assessed: true,
    items: [
      { path: "accounts[0].cost_basis", status: "missing", detail: "Missing brokerage basis" },
    ],
  },
  runtimeMs: 20,
  generatedAt: 1_790_000_000_000,
};

let host: HTMLDivElement;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  sessionStorage.clear();
  localStorage.clear();
  history.replaceState(null, "", "/#/review");
  vi.clearAllMocks();
  mocks.run.mockResolvedValue(mockResult);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  act(() => render(null, host));
  host.remove();
  vi.unstubAllGlobals();
});

describe("UI & flow revision improvements", () => {
  it("parses and builds workspace sub-route hashes cleanly", () => {
    expect(parseWorkspaceViewFromHash("#/review")).toBe("overview");
    expect(parseWorkspaceViewFromHash("#/review/plan-accounts")).toBe("plan-accounts");
    expect(parseWorkspaceViewFromHash("#/review/ledger?foo=1")).toBe("ledger");
    expect(parseWorkspaceViewFromHash("#/review/unknown-view")).toBe("overview");
    expect(hashForWorkspaceView("overview")).toBe("#/review");
    expect(hashForWorkspaceView("cashflow")).toBe("#/review/cashflow");
  });

  it("marks remembered local plans as reviewed so returning users skip PlanReview", () => {
    expect(setRememberPlan(true, config, 1000, 42)).toBe(true);
    sessionStorage.clear();
    const initial = loadInitial();
    expect(initial.kind).toBe("config");
    expect(initial.reviewed).toBe(true);
  });

  it("creates new scenarios from explorer configs with createScenarioFromConfig", () => {
    const ws = createInitialWorkspace(config);
    const updated = createScenarioFromConfig(ws, config, "Roth: Fill 22%");
    expect(updated.scenarios).toHaveLength(2);
    expect(updated.activeId).toBe("scenario_2");
    expect(updated.scenarios[1]?.name).toBe("Roth: Fill 22%");
  });

  it("requires two-step confirmation in ConfirmButton and allows cancel", () => {
    const onConfirm = vi.fn();
    act(() => render(h(ConfirmButton, { label: "Delete", onConfirm }), host));
    const armBtn = host.querySelector("button")!;
    act(() => armBtn.click());
    expect(onConfirm).not.toHaveBeenCalled();

    const cancelBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "Cancel")!;
    act(() => cancelBtn.click());
    expect(onConfirm).not.toHaveBeenCalled();
    expect(host.querySelector("button")?.textContent).toBe("Delete");

    act(() => host.querySelector("button")!.click());
    const confirmBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Confirm"),
    )!;
    act(() => confirmBtn.click());
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("renders PlanVerdict synthesis and dismissible provisional setup chips", () => {
    const onRefine = vi.fn();
    act(() =>
      render(
        h(PlanVerdict, {
          result: mockResult,
          units: "2027 purchasing power",
          onRefine,
        }),
        host,
      ),
    );
    expect(host.textContent).toContain("On track: 94.0% of simulations fund the adjusted budget.");
    expect(host.textContent).toContain("Planned spending met without cuts in 88.0% of runs.");
    expect(host.textContent).toContain("Earliest shortfall appears in 2054");
    expect(host.textContent).toContain("Finish refining this estimate");

    const refineChip = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Refine Account 1 Cost Basis"),
    )!;
    act(() => refineChip.click());
    expect(onRefine).toHaveBeenCalledWith("accounts[0].cost_basis");

    const dismissBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Dismiss setup suggestions"]',
    )!;
    act(() => dismissBtn.click());
    expect(host.textContent).not.toContain("Finish refining this estimate");
  });

  it("routes LiveKpiStrip pills contextually, keeps icon rail functional when collapsed, and caches scenario switches", async () => {
    await act(async () => {
      render(
        h(ViewerBody, {
          initial: {
            kind: "snapshot",
            config: structuredClone(config),
            sims: 1000,
            seed: 42,
            result: mockResult,
          },
        }),
        host,
      );
    });

    // Clicking Lifetime taxes pill jumps directly to Taxes & Ledger and syncs hash.
    const taxPill = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Lifetime taxes"),
    )!;
    await act(async () => taxPill.click());
    expect(host.textContent).toContain("Year-by-year ledger");
    expect(location.hash).toBe("#/review/ledger");

    // Collapsing sidebar keeps an icon rail with aria-label navigation buttons.
    const collapseBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Collapse sidebar navigation"]',
    )!;
    await act(async () => collapseBtn.click());
    const overviewRailBtn = host.querySelector<HTMLButtonElement>(
      'aside button[aria-label="Overview"]',
    )!;
    expect(overviewRailBtn).toBeTruthy();
    await act(async () => overviewRailBtn.click());
    expect(location.hash).toBe("#/review");

    // Duplicating active scenario reuses cached result immediately without calling engine.run,
    // and switching back to Baseline also restores instantaneously from cache.
    const dupBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("+ Duplicate"),
    )!;
    await act(async () => dupBtn.click());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 350));
    });
    expect(mocks.run).not.toHaveBeenCalled();
    expect(host.textContent).toContain("vs. Revision Test Household");

    const select = host.querySelector<HTMLSelectElement>('select[aria-label="Active scenario"]')!;
    await act(async () => {
      select.value = "scenario_1";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 350));
    });
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("renders State dropdown with tax notice, collapsible account rows, and Social Security + frequency toggle under Income", async () => {
    await act(async () => {
      render(
        h(ViewerBody, {
          initial: {
            kind: "snapshot",
            config: structuredClone(config),
            sims: 1000,
            seed: 42,
            result: mockResult,
            initialView: "plan-summary",
          },
        }),
        host,
      );
    });

    // State is a select with live NY simplified-schedule coverage notice
    const stateSelect = host.querySelector<HTMLSelectElement>("#config-state");
    expect(stateSelect?.tagName).toBe("SELECT");
    expect(host.textContent).toContain("State income tax for NY uses a simplified schedule");

    // Accounts (3 items) render as scannable collapsed rows with Expand all control
    const acctNav = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Accounts & Savings"),
    )!;
    await act(async () => acctNav.click());
    const items = [...host.querySelectorAll<HTMLDetailsElement>("details.editor-item")];
    expect(items).toHaveLength(3);
    expect(items.every((el) => !el.open)).toBe(true);
    const expandAll = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "Expand all",
    )!;
    await act(async () => expandAll.click());
    expect(items.every((el) => el.open)).toBe(true);

    // Income & Windfalls includes frequency toggle (/yr, /mo) and Social Security benefits
    const incomeNav = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Income & Windfalls"),
    )!;
    await act(async () => incomeNav.click());
    expect(host.textContent).toContain("Social Security benefits");
    expect(host.textContent).toContain("Annual amount ($)");
    const moBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "/mo")!;
    await act(async () => moBtn.click());
    expect(host.textContent).toContain("Monthly amount ($)");
  });

  it("merges same-year spouse milestones, filters cash windfalls by default, and renders timeline pins on MonteCarloFan", () => {
    const coupleCfg = {
      ...structuredClone(config),
      spouse: {
        name: "Faith",
        birth_date: "1982-01-01",
        retirement_date: "2047-01-01",
        longevity_age: 92,
      },
      social_security: {
        primary_benefit_at_67: 3200,
        primary_claiming_age: 67,
        spouse_benefit_at_67: 2800,
        spouse_claiming_age: 67,
      },
      housing_events: [{ id: "h1", name: "Buy home", event_date: "2029-06-01", new_state: "WA" }],
      windfalls: [{ id: "w1", name: "Annual tender", date: "2028-01-01", amount: 50_000 }],
    };

    const all = extractPlanMilestones(coupleCfg);
    const life = all.filter((m) => m.tier === "life");
    expect(life.some((m) => m.label === "Alex & Faith retire" && m.year === 2047)).toBe(true);
    expect(life.some((m) => m.label === "Buy home" && m.detail === "Relocate to WA")).toBe(true);
    expect(life.some((m) => m.kind === "windfall")).toBe(false);
    expect(all.some((m) => m.kind === "windfall" && m.tier === "cashflow")).toBe(true);

    const groups = groupMilestonesByYear(coupleCfg, life);
    expect(groups.find((g) => g.year === 2047)?.primaryAge).toBe(65);

    const chartEvents = extractChartTimelineEvents(coupleCfg);
    const rows = [
      { ...mockResult.cashFlow[0]!, year: 2027, primaryAge: 45 },
      { ...mockResult.cashFlow[0]!, year: 2029, primaryAge: 47 },
      { ...mockResult.cashFlow[0]!, year: 2047, primaryAge: 65 },
    ];
    act(() =>
      render(
        h(MonteCarloFan, {
          percentiles: mockResult.mc.percentiles,
          cashFlow: rows,
          medianFinal: 1_900_000,
          retirementYear: 2047,
          events: chartEvents,
        }),
        host,
      ),
    );
    expect(host.querySelectorAll(".chart-event-pin").length).toBeGreaterThanOrEqual(2);
    expect(host.textContent).toContain("Home change");
    expect(host.textContent).toContain("Retirement");
  });

  it("computes proportional life phases and renders the 3-tier Summary & Household layout", async () => {
    const fireCfg = {
      ...structuredClone(config),
      start_year: 2027,
      legacy_goal: 2_000_000,
      primary: {
        name: "Alex",
        birth_date: "1996-01-01",
        retirement_date: "2033-01-01",
        longevity_age: 90,
        coverage_type: "auto",
      },
    };
    const phases = computeLifePhases(fireCfg);
    expect(phases.map((p) => p.id)).toEqual(["working", "bridge", "active", "medicare", "rmd"]);
    expect(phases.reduce((sum, p) => sum + p.years, 0)).toBe(2086 - 2027);

    await act(async () => {
      render(
        h(ViewerBody, {
          initial: {
            kind: "snapshot",
            config: fireCfg,
            sims: 1000,
            seed: 42,
            result: mockResult,
            initialView: "plan-summary",
          },
        }),
        host,
      );
    });

    // Tier 1: Snapshot Hero KPIs + collapsed settings drawer
    expect(host.querySelector(".summary-hero")).toBeTruthy();
    expect(host.textContent).toContain("Starting net worth");
    expect(host.textContent).toContain("Time to retirement");
    expect(host.textContent).toContain("6 yrs");
    expect(host.textContent).toContain("53 yrs");
    expect(host.textContent).toContain("$2.00M");
    const drawers = [...host.querySelectorAll<HTMLDetailsElement>("details.summary-edit-drawer")];
    expect(drawers.length).toBeGreaterThanOrEqual(2);
    expect(drawers.every((d) => !d.open)).toBe(true);
    expect(host.querySelector("#config-name")).toBeTruthy();

    // Tier 2: People-first member card
    expect(host.querySelector(".member-card")).toBeTruthy();
    expect(host.textContent).toContain("Age 31 → Retires at 37 (2033) → Plan to 90");
    expect(host.textContent).toContain("Age 75 (2071)");

    // Tier 3: Proportional Life Phases ribbon + vertical timeline rail
    expect(host.querySelectorAll(".life-phases__seg")).toHaveLength(5);
    expect(host.querySelector(".journey-timeline--rail")).toBeTruthy();
  });
});
