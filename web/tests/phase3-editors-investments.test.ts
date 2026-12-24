import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DebtPayoffResult, HoldingsAnalyzeResult, RunResult } from "../src/engine/types";

const mocks = vi.hoisted(() => ({
  ready: true,
  bootstrap: vi.fn(async () => {}),
  run: vi.fn(),
  cancel: vi.fn(),
  callRpc: vi.fn(),
  allowCallRpc: true,
}));

vi.mock("@engine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/engine/index")>();
  return {
    ...actual,
    engine: {
      isReady: () => mocks.ready,
      bootstrap: mocks.bootstrap,
      run: mocks.run,
      cancel: mocks.cancel,
      callRpc: (...args: unknown[]) => mocks.callRpc(...args),
    },
    hasRpcSupport: () => mocks.allowCallRpc,
    compareDebtPayoff: async (config: unknown, params: unknown) => {
      if (!mocks.allowCallRpc) {
        throw new actual.EngineRpcUnavailableError("debt_payoff_compare");
      }
      return mocks.callRpc("debt_payoff_compare", config, params) as Promise<DebtPayoffResult>;
    },
    analyzeHoldings: async (config: unknown, params: unknown) => {
      if (!mocks.allowCallRpc) {
        throw new actual.EngineRpcUnavailableError("analyze_holdings");
      }
      return mocks.callRpc("analyze_holdings", config, params) as Promise<HoldingsAnalyzeResult>;
    },
  };
});

import { DebtPayoffExplorer } from "../src/components/debt-payoff-explorer";
import {
  ESTATE_CHECKLIST_ITEMS,
  PlanEstateEditor,
} from "../src/components/editors/estate-checklist";
import { InvestmentsFuture } from "../src/components/investments/investments-future";
import { InvestmentsToday } from "../src/components/investments/investments-today";
import { PlanEstateEditor as ReexportedEstateEditor } from "../src/components/plan-editors";
import {
  PlanAccountsEditor,
  PlanExpensesEditor,
  PlanHousingEditor,
  PlanIncomeEditor,
  PlanMoneyFlowsEditor,
} from "../src/components/plan-editors";
import { validateConfig } from "../src/lib/config-validation";
import { accountTax, removeAccount } from "../src/lib/guided-editor";
import { parseHoldingsCsv, syncHoldingsToPlanConfig } from "../src/lib/holdings-csv";
import { summarizePlan } from "../src/lib/plan-review";
import {
  createInitialWorkspace,
  duplicateScenario,
  syncBaseFactsFromBaseline,
} from "../src/lib/scenarios";
import { createPlanStore } from "../src/state/plan-store";

const baseConfig = {
  name: "Phase 3 Test Plan",
  start_year: 2027,
  primary: {
    name: "Alex",
    birth_date: "1980-01-01",
    retirement_date: "2045-01-01",
    longevity_age: 92,
    coverage_type: "auto",
  },
  spouse: {
    name: "Sam",
    birth_date: "1982-01-01",
    retirement_date: "2047-01-01",
    longevity_age: 94,
    coverage_type: "auto",
  },
  state: "CA",
  economic: { inflation: 0.025, equity_real_return: 0.06, bond_real_return: 0.025 },
  accounts: [
    {
      id: "brokerage",
      name: "Brokerage",
      type: "brokerage",
      tax_treatment: "taxable",
      asset_class: "equity",
      balance: 200_000,
      cost_basis: 140_000,
      equity_pct: 1.0,
    },
    {
      id: "401k",
      name: "401(k)",
      type: "401k",
      tax_treatment: "pre_tax",
      balance: 400_000,
      asset_class: "bond",
    },
    {
      id: "roth",
      name: "Roth IRA",
      type: "roth_ira",
      tax_treatment: "roth",
      balance: 100_000,
    },
    {
      id: "home",
      name: "Primary Home",
      type: "real_estate",
      tax_treatment: "taxable",
      balance: 600_000,
      liquid: false,
    },
  ],
  income_streams: [
    {
      id: "salary",
      name: "Salary",
      owner: "primary",
      monthly_amount: 10_000,
      start_date: "2027-01-01",
      end_date: "2045-01-01",
      is_w2: true,
    },
  ],
  expenses: [
    {
      id: "living",
      name: "Living",
      monthly_amount: 5_000,
      start_date: "2027-01-01",
      end_date: "2076-12-31",
      category: "general",
      is_must_spend: true,
    },
  ],
  mortgages: [],
  debts: [
    {
      id: "auto_loan",
      name: "Auto Loan",
      debt_type: "auto",
      balance: 20_000,
      interest_rate: 0.065,
      monthly_payment: 450,
      start_date: "2027-01-01",
    },
    {
      id: "student_loan",
      name: "Student Loan",
      debt_type: "student",
      balance: 12_000,
      interest_rate: 0.045,
      monthly_payment: 250,
      start_date: "2027-01-01",
    },
  ],
  housing_events: [
    {
      id: "move_fl",
      name: "Retire to Florida",
      event_date: "2045-06-01",
      property_id: "home",
      sale_price: 700_000,
      purchase_price: 500_000,
      down_payment: 500_000,
      funding_account: "brokerage",
      goes_to_account: "brokerage",
    },
  ],
};

const mockRunResult: RunResult = {
  kpis: {
    successRate: 0.9,
    medianFinalNetWorth: 2_100_000,
    p10FinalNetWorth: 800_000,
    p90FinalNetWorth: 4_100_000,
    medianLifetimeTaxes: 350_000,
    outOfSavingsRate: 0.05,
    numSimulations: 250,
  },
  outcomes: {
    schema_version: 1,
    planned_spending_met_rate: 0.88,
    adjusted_spending_met_rate: 0.92,
    account_access_met_rate: 1.0,
    legacy_target_met_rate: 0.85,
    terminal_estate_estimate_runs: 250,
    denominators: { spending: 250, account_access: 250, legacy: 250 },
    base_year: 2027,
    monetary_convention: "real",
    legacy_target_base_year: 250_000,
    first_funding_shortfall_year_counts: {},
    first_funding_shortfall_cause_counts: {},
  },
  cashFlow: [
    {
      year: 2027,
      primaryAge: 47,
      spouseAge: 45,
      income: 120_000,
      expenses: 60_000,
      taxes: 20_000,
      netWorth: 1_268_000,
      netCashFlow: 40_000,
      effectiveEquityPct: 0.7,
    },
    {
      year: 2075,
      primaryAge: 95,
      spouseAge: 93,
      income: 45_000,
      expenses: 60_000,
      taxes: 5_000,
      netWorth: 2_100_000,
      netCashFlow: -20_000,
      estateTax: 0,
      netWorthAfterEstate: 2_100_000,
    },
  ],
  mc: {
    percentiles: [{ percentile: 50, value: 2_100_000 }],
    method: "gaussian",
    yearlyPercentiles: [],
  },
  warnings: [],
  runtimeMs: 18,
  generatedAt: 1_790_000_000_000,
};

let host: HTMLDivElement;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  sessionStorage.clear();
  localStorage.clear();
  vi.clearAllMocks();
  mocks.allowCallRpc = true;
  mocks.run.mockResolvedValue(mockRunResult);
});

afterEach(() => {
  act(() => render(null, host));
  host.remove();
});

describe("Phase 3 lib helpers (guided-editor, config-validation, scenarios, plan-review)", () => {
  it("maps Phase 3 account types and cleans withdrawal_order on removeAccount", () => {
    expect(accountTax("403b")).toBe("pre_tax");
    expect(accountTax("457b")).toBe("pre_tax");
    expect(accountTax("inherited_ira")).toBe("pre_tax");
    expect(accountTax("roth_403b")).toBe("roth");
    expect(accountTax("roth_457b")).toBe("roth");
    expect(accountTax("inherited_roth_ira")).toBe("roth");
    expect(accountTax("business")).toBe("taxable");

    const cfg = structuredClone(baseConfig) as Record<string, unknown>;
    cfg.withdrawal_order_mode = "custom";
    cfg.withdrawal_order = ["brokerage", "roth", "401k"];
    const next = removeAccount(cfg, "roth") as Record<string, unknown>;
    expect(next.withdrawal_order).toEqual(["brokerage", "401k"]);
  });

  it("validates Phase 3 debts, reverse_mortgages, and withdrawal_order_mode", () => {
    expect(() =>
      validateConfig({
        ...baseConfig,
        withdrawal_order_mode: "custom",
        withdrawal_order: ["brokerage", "401k"],
        ltc_funding_mode: "home_equity",
        reverse_mortgages: [{ id: "hecm_1", ltv_pct: 0.5, interest_rate: 0.065, mip_rate: 0.005 }],
      }),
    ).not.toThrow();

    expect(() =>
      validateConfig({
        ...baseConfig,
        debts: [
          { id: "d1", balance: 1000 },
          { id: "d1", balance: 2000 },
        ],
      }),
    ).toThrow(/duplicates/);

    expect(() =>
      validateConfig({
        ...baseConfig,
        withdrawal_order_mode: "invalid_mode",
      }),
    ).toThrow(/withdrawal_order_mode/);
  });

  it("syncs debts, reverse_mortgages, and withdrawal_order in syncBaseFactsFromBaseline", () => {
    let ws = createInitialWorkspace(baseConfig);
    ws = duplicateScenario(ws, "scenario_1", "Alt");
    const alt = ws.scenarios[1]!.config as Record<string, unknown>;
    alt.withdrawal_order = ["deleted_acct", "brokerage"];
    alt.debts = [{ id: "old_debt", balance: 5000 }];

    const baseCfg = ws.scenarios[0]!.config as Record<string, unknown>;
    baseCfg.reverse_mortgages = [{ id: "hecm_1", property_id: "home", ltv_pct: 0.5 }];

    ws = syncBaseFactsFromBaseline(ws, "scenario_2");
    const synced = ws.scenarios[1]!.config as Record<string, unknown>;
    expect(synced.withdrawal_order).toEqual(["brokerage"]);
    expect((synced.debts as Array<{ id: string }>).map((d) => d.id)).toEqual([
      "auto_loan",
      "student_loan",
    ]);
    expect((synced.reverse_mortgages as Array<{ id: string }>).map((r) => r.id)).toEqual([
      "hecm_1",
    ]);
  });

  it("recognizes Phase 3 root keys in KNOWN_TOP_LEVEL and includes debts in totalDebt", () => {
    const summary = summarizePlan({
      ...baseConfig,
      withdrawal_order_mode: "custom",
      withdrawal_order: ["brokerage"],
      reverse_mortgages: [{ id: "hecm_1" }],
      ltc_config: { annual_cost: 100_000 },
      ltc_funding_mode: "self_fund",
      medicare_config: { mode: "estimator" },
    });
    expect(summary.unknownEntries).toEqual([]);
    expect(summary.totalDebt).toBe(32_000);
  });
});

describe("Phase 3 Plan Editors & Estate 7-Item Checklist", () => {
  it("supports custom withdrawal order reordering and exclusion/exemption toggles", async () => {
    const store = createPlanStore(structuredClone(baseConfig));
    await act(async () =>
      render(h(PlanMoneyFlowsEditor, { store, onOpenExplorers: () => {} }), host),
    );

    const modeSelect = host.querySelector("#config-withdrawal_order_mode") as HTMLSelectElement;
    expect(modeSelect).not.toBeNull();
    await act(async () => {
      modeSelect.value = "custom";
      modeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });

    const cfgAfterMode = store.config.value as Record<string, unknown>;
    expect(cfgAfterMode.withdrawal_order_mode).toBe("custom");
    expect(cfgAfterMode.withdrawal_order).toEqual(["brokerage", "401k", "roth"]);

    const moveUpRoth = host.querySelector(
      'button[aria-label="Move Roth IRA up"]',
    ) as HTMLButtonElement;
    expect(moveUpRoth).not.toBeNull();
    await act(async () => moveUpRoth.click());
    expect((store.config.value as Record<string, unknown>).withdrawal_order).toEqual([
      "brokerage",
      "roth",
      "401k",
    ]);

    const exclCheckbox = host.querySelector(
      "#config-accounts-1-exclude_from_withdrawals",
    ) as HTMLInputElement;
    await act(async () => {
      exclCheckbox.checked = true;
      exclCheckbox.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect((store.config.value as typeof baseConfig).accounts[1]!).toMatchObject({
      exclude_from_withdrawals: true,
    });
  });

  it("edits pension stream_type + survivor_benefit_pct, periodic expenses, Medicare/LTC, and Debts/HECM", async () => {
    const store = createPlanStore(structuredClone(baseConfig));

    // Income stream_type -> pension shows survivor_benefit_pct
    await act(async () => render(h(PlanIncomeEditor, { store }), host));
    const typeSelect = host.querySelector(
      "#config-income_streams-0-stream_type",
    ) as HTMLSelectElement;
    await act(async () => {
      typeSelect.value = "pension";
      typeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const stream = (store.config.value as Record<string, unknown>).income_streams as Array<
      Record<string, unknown>
    >;
    expect(stream[0]!.stream_type).toBe("pension");
    expect(stream[0]!.is_w2).toBe(false);
    expect(host.querySelector("#config-income_streams-0-survivor_benefit_pct")).not.toBeNull();

    // Expenses: Detailed Budgeter, periodic expense, Medicare & LTC
    await act(async () => render(h(PlanExpensesEditor, { store }), host));
    const detailedBtn = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "Detailed Budgeter",
    )!;
    await act(async () => detailedBtn.click());
    expect(host.textContent).toContain("Budget Category");

    const addPeriodicBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("+ Add periodic expense"),
    )!;
    await act(async () => addPeriodicBtn.click());
    const expenses = (store.config.value as Record<string, unknown>).expenses as Array<
      Record<string, unknown>
    >;
    expect(expenses.some((e) => Number(e.repeat_every_years) >= 1)).toBe(true);

    const medicareSelect = host.querySelector("#config-medicare_config-mode") as HTMLSelectElement;
    await act(async () => {
      medicareSelect.value = "estimator";
      medicareSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect((store.config.value as Record<string, unknown>).medicare_config).toMatchObject({
      mode: "estimator",
    });

    const enableLtcBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Enable Long-Term Care modeling"),
    )!;
    await act(async () => enableLtcBtn.click());
    expect((store.config.value as Record<string, unknown>).ltc_config).toBeDefined();

    // Housing: preserves Phase 1 labels + edits relocation state, debts, and HECM
    await act(async () => render(h(PlanHousingEditor, { store }), host));
    expect(host.textContent).toContain("Housing events (Buy / Sell / Downsize)");
    expect(host.textContent).toContain("+ Add housing event");

    const newStateSelect = host.querySelector(
      "#config-housing_events-0-new_state",
    ) as HTMLSelectElement;
    await act(async () => {
      newStateSelect.value = "FL";
      newStateSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(
      (
        (store.config.value as Record<string, unknown>).housing_events as Array<
          Record<string, unknown>
        >
      )[0]!.new_state,
    ).toBe("FL");

    const addHecmBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("+ Add HECM"),
    )!;
    await act(async () => addHecmBtn.click());
    expect(
      (store.config.value as Record<string, unknown>).reverse_mortgages as Array<unknown>,
    ).toHaveLength(1);

    // Accounts: supports Phase 3 account types like inherited_ira
    await act(async () => render(h(PlanAccountsEditor, { store }), host));
    expect(host.textContent).toContain("Accounts & Assets");
  });

  it("persists the 7-item Estate Document Checklist in input_metadata.estate_checklist without localStorage", async () => {
    expect(ReexportedEstateEditor).toBe(PlanEstateEditor);
    const store = createPlanStore(structuredClone(baseConfig));
    await act(async () => render(h(PlanEstateEditor, { store, result: mockRunResult }), host));

    expect(ESTATE_CHECKLIST_ITEMS).toHaveLength(7);
    expect(host.textContent).toContain("0 / 7 completed");

    const checkboxes = [...host.querySelectorAll('input[type="checkbox"]')];
    expect(checkboxes).toHaveLength(7);
    await act(async () => {
      (checkboxes[0] as HTMLInputElement).checked = true;
      checkboxes[0]!.dispatchEvent(new Event("change", { bubbles: true }));
    });

    expect(host.textContent).toContain("1 / 7 completed");
    const meta = (store.config.value as Record<string, unknown>).input_metadata as Record<
      string,
      unknown
    >;
    expect(meta.estate_checklist).toEqual({ will: true });
    expect(localStorage.length).toBe(0);
  });
});

describe("Debt Payoff Explorer & Investments Today / Future", () => {
  it("calls debt_payoff_compare RPC and renders comparison table & chart", async () => {
    mocks.callRpc.mockResolvedValue({
      strategies: {
        current: {
          months_to_payoff: 54,
          payoff_year: 2031,
          paid_off: true,
          total_interest: 4200,
          total_paid: 36200,
          interest_saved_vs_current: 0,
          months_saved_vs_current: 0,
          per_debt_payoff: [],
        },
        avalanche: {
          months_to_payoff: 36,
          payoff_year: 2030,
          paid_off: true,
          total_interest: 2900,
          total_paid: 34900,
          interest_saved_vs_current: 1300,
          months_saved_vs_current: 18,
          per_debt_payoff: [],
        },
        snowball: {
          months_to_payoff: 37,
          payoff_year: 2030,
          paid_off: true,
          total_interest: 3050,
          total_paid: 35050,
          interest_saved_vs_current: 1150,
          months_saved_vs_current: 17,
          per_debt_payoff: [],
        },
      },
      annual_balances: [
        { year: 2027, current: 32000, avalanche: 32000, snowball: 32000 },
        { year: 2029, current: 16000, avalanche: 8000, snowball: 9000 },
        { year: 2031, current: 0, avalanche: 0, snowball: 0 },
      ],
      warnings: [],
    } satisfies DebtPayoffResult);

    const store = createPlanStore(structuredClone(baseConfig));
    await act(async () => render(h(DebtPayoffExplorer, { store }), host));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(mocks.callRpc).toHaveBeenCalledWith(
      "debt_payoff_compare",
      expect.any(Object),
      expect.objectContaining({ extra_monthly: 250 }),
    );
    expect(host.textContent).toContain("Avalanche (Highest APR first)");
    expect(host.textContent).toContain("$1.3k");
    expect(host.querySelector('svg[aria-label="Debt payoff trajectories"]')).not.toBeNull();
  });

  it("parses CSV holdings locally and syncs balances, equity_pct, asset_class, and cost_basis to My Plan", async () => {
    const csv = [
      "Symbol,Description,Quantity,Last Price,Current Value,Cost Basis Total,Expense Ratio",
      'VTI,Vanguard Total Stock ETF,100,$250.00,"$25,000.00","$18,000.00",0.03%',
      'BND,Vanguard Total Bond ETF,100,$75.00,"$7,500.00","$7,000.00",0.03%',
      'Total,,,"$32,500.00","$25,000.00",',
    ].join("\n");

    const parsed = parseHoldingsCsv(csv, "brokerage");
    expect(parsed.holdings).toHaveLength(2);
    expect(parsed.holdings[0]!.asset_class).toBe("us_equity");
    expect(parsed.holdings[1]!.asset_class).toBe("bond");
    expect(parsed.holdings[0]!.market_value).toBe(25_000);
    expect(parsed.holdings[0]!.expense_ratio).toBeCloseTo(0.0003, 6);

    // Sync-back invariant: clears asset_class on brokerage so engine honors synced equity_pct,
    // and updates cost_basis only when ALL holdings in taxable account provide cost_basis.
    const syncedAllBasis = syncHoldingsToPlanConfig(baseConfig, parsed.holdings);
    const brokerage1 = (syncedAllBasis.config as { accounts: Array<Record<string, unknown>> })
      .accounts[0]!;
    expect(brokerage1.balance).toBe(32_500);
    expect(brokerage1.equity_pct).toBeCloseTo(25_000 / 32_500, 4);
    expect(brokerage1).not.toHaveProperty("asset_class");
    expect(brokerage1.cost_basis).toBe(25_000);
    expect(brokerage1.expense_ratio).toBeCloseTo(0.0003, 6);

    // Missing cost_basis on one holding preserves existing account cost_basis (140,000)
    const missingBasisHoldings = [
      parsed.holdings[0]!,
      { ...parsed.holdings[1]!, cost_basis: undefined },
    ];
    const syncedPartialBasis = syncHoldingsToPlanConfig(baseConfig, missingBasisHoldings);
    const brokerage2 = (syncedPartialBasis.config as { accounts: Array<Record<string, unknown>> })
      .accounts[0]!;
    expect(brokerage2.cost_basis).toBe(140_000);

    // Interactive UI workflow: paste CSV, analyze via RPC, click Sync to My Plan
    mocks.callRpc.mockResolvedValue({
      total_value: 32_500,
      asset_mix: {
        us_equity: { dollars: 25_000, pct: 25_000 / 32_500 },
        bond: { dollars: 7_500, pct: 7_500 / 32_500 },
      },
      effective_equity_pct: 25_000 / 32_500,
      target_equity_pct: 0.7,
      drift_pct: 25_000 / 32_500 - 0.7,
      concentration: {
        top_holdings: [{ ticker: "VTI", market_value: 25_000, weight_pct: 25_000 / 32_500 }],
        max_single_weight_pct: 25_000 / 32_500,
        concentrated_tickers: [{ ticker: "VTI", weight_pct: 25_000 / 32_500, severity: "high" }],
      },
      tax_diversification: { taxable: { dollars: 32_500, pct: 1 } },
      fee_drag: {
        weighted_expense_ratio: 0.0003,
        annual_fee_dollars: 9.75,
        projected_10yr_fee_drag: 130,
      },
      asset_location_recommendations: [
        {
          account_id: "401k",
          account_name: "401(k)",
          tax_treatment: "pre_tax",
          current_asset_class: "bond",
          recommended_allocations: { us_bonds: 7500 },
          rationale: "Hold ordinary-income bonds in tax-deferred space.",
        },
      ],
    } satisfies HoldingsAnalyzeResult);

    const store = createPlanStore(structuredClone(baseConfig));
    await act(async () => render(h(InvestmentsToday, { store, result: mockRunResult }), host));

    const textarea = host.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => {
      textarea.value = csv;
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const parseBtn = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "Parse CSV",
    )!;
    await act(async () => parseBtn.click());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(mocks.callRpc).toHaveBeenCalledWith(
      "analyze_holdings",
      expect.any(Object),
      expect.objectContaining({ holdings: expect.any(Array) }),
    );
    expect(host.textContent).toContain("Concentration Risk Alerts");
    expect(host.textContent).toContain("Asset Location Recommendations");

    const syncBtn = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "Sync to My Plan",
    )!;
    await act(async () => syncBtn.click());
    const updatedBrokerage = (store.config.value as typeof baseConfig).accounts[0]!;
    expect(updatedBrokerage.balance).toBe(32_500);
    expect(updatedBrokerage.equity_pct).toBeCloseTo(25_000 / 32_500, 4);
    expect(updatedBrokerage.asset_class).toBeUndefined();
  });

  it("applies glidepath presets and runs Monte Carlo comparison in InvestmentsFuture", async () => {
    const store = createPlanStore(structuredClone(baseConfig));
    await act(async () =>
      render(h(InvestmentsFuture, { store, method: "gaussian", seed: 42 }), host),
    );

    const bondTentBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Bond Tent"),
    )!;
    await act(async () => bondTentBtn.click());

    const applyBtn = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "Apply to plan",
    )!;
    await act(async () => applyBtn.click());
    expect((store.config.value as Record<string, unknown>).glidepath).toMatchObject({
      tent_equity_pct: 0.3,
    });

    const compareBtn = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "Compare vs current",
    )!;
    await act(async () => compareBtn.click());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(mocks.run).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain("Monte Carlo Comparison");
  });
});
