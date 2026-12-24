import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CashFlowRow, RunResult } from "../src/engine/types";

const mocks = vi.hoisted(() => ({
  ready: true,
  bootstrap: vi.fn(async () => {}),
  run: vi.fn(),
  cancel: vi.fn(),
  callRpc: vi.fn(),
}));
vi.mock("@engine", () => ({
  engine: {
    isReady: () => mocks.ready,
    bootstrap: mocks.bootstrap,
    run: mocks.run,
    cancel: mocks.cancel,
    callRpc: mocks.callRpc,
  },
}));

import {
  IncomeExpensesInsight,
  IrmaaInsight,
  LifetimeIncomeInsight,
  NetWorthInsight,
  RmdInsight,
  SavingsInsight,
  SurplusGapInsight,
  WithdrawalsGuardrailsInsight,
} from "../src/components/insights";
import { MarketRiskExplorer } from "../src/components/market-risk-explorer";
import { WhatIfExplorer } from "../src/components/what-if-explorer";
import {
  WORKSPACE_VIEWS,
  parseWorkspaceViewFromHash,
  viewForConfigPath,
} from "../src/components/workspace-nav";
import { createWorkerEngine } from "../src/engine/worker-client";
import { FullPlanPage } from "../src/pages/full-plan";
import { createPlanStore } from "../src/state/plan-store";

const sampleRows: CashFlowRow[] = [
  {
    year: 2027,
    primaryAge: 60,
    spouseAge: 58,
    income: 160_000,
    expenses: 90_000,
    taxes: 24_000,
    netWorth: 1_500_000,
    netCashFlow: 46_000,
    totalAssets: 1_700_000,
    totalLiabilities: 200_000,
    withdrawals: 0,
    contributions: 30_000,
    incomeBySource: { salary: 160_000 },
    expensesByCategory: { living: 75_000, healthcare: 15_000 },
    balancesByTreatment: {
      preTax: 900_000,
      roth: 250_000,
      taxable: 350_000,
      taxExempt: 0,
      other: 200_000,
    },
    investmentGrowthByAccount: { "401k": 50_000, brokerage: 20_000 },
    magiNominal: 165_000,
    irmaaMagiLookbackNominal: 160_000,
    irmaaSurcharge: 0,
    rmdTotal: 0,
    inheritedRmdTotal: 0,
    filingStatus: "MFJ",
  },
  {
    year: 2040,
    primaryAge: 73,
    spouseAge: 71,
    income: 85_000,
    expenses: 104_200,
    taxes: 18_000,
    netWorth: 2_300_000,
    netCashFlow: -28_000,
    totalAssets: 2_300_000,
    totalLiabilities: 0,
    withdrawals: 48_000,
    contributions: 0,
    incomeBySource: { social_security: 62_000, pension: 23_000 },
    expensesByCategory: {
      living: 70_000,
      healthcare: 15_000,
      discretionary: 10_000,
      "Medicare base premiums": 5_200,
      "Long-term care": 4_000,
    },
    balancesByTreatment: {
      preTax: 1_100_000,
      roth: 650_000,
      taxable: 550_000,
      taxExempt: 0,
      other: 0,
    },
    investmentGrowthByAccount: { "401k": 60_000, roth: 40_000 },
    magiNominal: 245_000,
    irmaaMagiLookbackNominal: 230_000,
    irmaaSurcharge: 2_400,
    rmdTotal: 47_000,
    inheritedRmdTotal: 5_000,
    rmdByAccount: { "401k": 42_000, inh_ira: 5_000 },
    ltcExpenses: 4_000,
    medicareBaseExpenses: 5_200,
    filingStatus: "MFJ",
  },
];

const sampleResult: RunResult = {
  kpis: {
    successRate: 0.94,
    medianFinalNetWorth: 2_600_000,
    p10FinalNetWorth: 1_100_000,
    p90FinalNetWorth: 4_900_000,
    medianLifetimeTaxes: 420_000,
    outOfSavingsRate: 0.02,
    numSimulations: 100,
  },
  outcomes: {
    schema_version: 1,
    planned_spending_met_rate: 0.91,
    adjusted_spending_met_rate: 0.95,
    account_access_met_rate: 1.0,
    legacy_target_met_rate: 0.88,
    terminal_estate_estimate_runs: 100,
    denominators: { spending: 100, account_access: 100, legacy: 100 },
    base_year: 2027,
    monetary_convention: "real",
    legacy_target_base_year: 500_000,
    first_funding_shortfall_year_counts: {},
    first_funding_shortfall_cause_counts: {},
  },
  cashFlow: sampleRows,
  mc: {
    percentiles: [
      { percentile: 10, value: 1_100_000 },
      { percentile: 50, value: 2_600_000 },
      { percentile: 90, value: 4_900_000 },
    ],
    method: "gaussian",
    yearlyPercentiles: [
      { age: 60, p10: 1_300_000, p25: 1_400_000, p50: 1_500_000, p75: 1_600_000, p90: 1_700_000 },
      { age: 73, p10: 1_600_000, p25: 1_900_000, p50: 2_300_000, p75: 2_700_000, p90: 3_100_000 },
    ],
  },
  warnings: [],
  runtimeMs: 12,
  generatedAt: 1_790_000_000_000,
};

const baseConfig = {
  name: "Phase 2 Test Plan",
  start_year: 2027,
  primary: {
    name: "P",
    birth_date: "1967-01-01",
    retirement_date: "2032-01-01",
    longevity_age: 92,
  },
  spouse: { name: "S", birth_date: "1969-01-01", retirement_date: "2032-01-01", longevity_age: 94 },
  accounts: [
    { id: "401k", name: "401k", type: "401k", tax_treatment: "pre_tax", balance: 900_000 },
    { id: "roth", name: "Roth", type: "roth_ira", tax_treatment: "roth", balance: 250_000 },
    {
      id: "brokerage",
      name: "Brokerage",
      type: "brokerage",
      tax_treatment: "taxable",
      balance: 350_000,
    },
  ],
  income_streams: [
    {
      id: "sal",
      name: "Salary",
      owner: "primary",
      monthly_amount: 12_000,
      start_date: "2027-01-01",
      end_date: "2032-01-01",
    },
  ],
  expenses: [
    {
      id: "living",
      name: "Living",
      monthly_amount: 6_500,
      start_date: "2027-01-01",
      end_date: "2061-12-31",
    },
  ],
  mortgages: [
    { id: "m1", name: "Home loan", balance: 200_000, interest_rate: 0.04, monthly_payment: 1_400 },
  ],
  debts: [],
  input_metadata: { estate_checklist: { will: true, beneficiaries: true } },
};

let host: HTMLDivElement;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  vi.clearAllMocks();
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

describe("Phase 2 Insights, Explorers v2, RPC Bridge & Full Plan", () => {
  it("contains zero hardcoded 2025 tax brackets, deductions, or IRMAA thresholds in roth-conversion-explorer.tsx", () => {
    const src = readFileSync(
      resolve(__dirname, "../src/components/roth-conversion-explorer.tsx"),
      "utf-8",
    );
    expect(src).not.toMatch(/STD_DEDUCTION_2025|BRACKET_TOP_2025|IRMAA_TIER1_2025/);
    expect(src).not.toMatch(/\b212_?000\b|\b106_?000\b|\b206_?700\b|\b96_?950\b/);
  });

  it("isolates callRpc from planStore cancel() and slices ltcEvents across worker chunks", async () => {
    const workers: Array<{
      onmessage: ((e: { data: any }) => void) | null;
      onerror: ((e: any) => void) | null;
      messages: any[];
      postMessage: (m: any) => void;
      terminate: () => void;
    }> = [];

    const wEngine = createWorkerEngine(
      () => {
        const w = {
          onmessage: null as ((e: { data: any }) => void) | null,
          onerror: null as ((e: any) => void) | null,
          messages: [] as any[],
          postMessage(m: any) {
            this.messages.push(m);
            if (m.kind === "bootstrap") {
              setTimeout(() => this.onmessage?.({ data: { id: m.id, result: undefined } }), 0);
            }
          },
          terminate() {},
        };
        workers.push(w);
        return w;
      },
      { poolSize: 2 },
    );

    await wEngine.bootstrap();
    await new Promise((r) => setTimeout(r, 15));

    // Launch a run job + an RPC call simultaneously, then cancel() the run job.
    const runPromise = wEngine.run(baseConfig, { simulations: 100, method: "gaussian", seed: 42 });
    const rpcPromise = wEngine.callRpc!("compute_spending_guardrails", baseConfig, {});

    await new Promise((r) => setTimeout(r, 5));
    wEngine.cancel!();
    await expect(runPromise).rejects.toThrow(/Calculation stopped/);

    // Reply to the RPC message — cancel() must NOT have aborted it!
    const rpcMsg = workers.flatMap((w) => w.messages).find((m) => m.kind === "rpc");
    expect(rpcMsg).toBeDefined();
    const ownerWorker = workers.find((w) => w.messages.includes(rpcMsg))!;
    ownerWorker.onmessage?.({ data: { id: rpcMsg.id, result: { safe_monthly_spending: 7500 } } });
    await expect(rpcPromise).resolves.toEqual({ safe_monthly_spending: 7500 });

    // Free worker 0 from the cancelled prepare so both slots are idle for run2
    const cancelledPrep = workers.flatMap((w) => w.messages).find((m) => m.kind === "prepare");
    if (cancelledPrep) {
      const w0 = workers.find((w) => w.messages.includes(cancelledPrep))!;
      w0.onmessage?.({ data: { id: cancelledPrep.id, result: {} } });
      await new Promise((r) => setTimeout(r, 5));
    }

    // Verify ltcEvents slicing across MC chunks
    const run2 = wEngine.run(baseConfig, { simulations: 150, method: "gaussian", seed: 7 });
    await new Promise((r) => setTimeout(r, 5));
    const prepMsgs = workers.flatMap((w) => w.messages).filter((m) => m.kind === "prepare");
    const prepMsg = prepMsgs.at(-1);
    expect(prepMsg).toBeDefined();
    const prepWorker = workers.find((w) => w.messages.includes(prepMsg))!;
    const ltcEvents = Array.from({ length: 150 }, (_, idx) => [
      { start_age: 82, duration_years: 2, annual_cost: 90_000 + idx, copay_pct: 1 },
    ]);
    prepWorker.onmessage?.({
      data: {
        id: prepMsg.id,
        result: {
          effectiveSeed: 7,
          method: "gaussian",
          scenario: "mean",
          numSimulations: 150,
          stochastic: false,
          returnVolatility: 0.15,
          stressLevel: 0,
          shocks: null,
          historicalStartIndices: null,
          deathAges: null,
          ltcEvents,
          cashFlow: [],
          warnings: [],
          inputReadiness: { provisional: false, access_assessed: true, items: [] },
        },
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    const repliedChunks = new Set<number>();
    for (let round = 0; round < 6; round++) {
      let progressed = false;
      for (const w of workers) {
        for (const m of w.messages) {
          if (m.kind === "chunk" && !repliedChunks.has(m.id)) {
            repliedChunks.add(m.id);
            progressed = true;
            w.onmessage?.({ data: { id: m.id, result: [] } });
          }
        }
      }
      if (!progressed) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    const chunkMsgs = workers.flatMap((w) => w.messages).filter((m) => m.kind === "chunk");
    expect(chunkMsgs.length).toBeGreaterThan(1);
    const totalLtcForwarded = chunkMsgs.reduce(
      (sum, m) => sum + (m.chunkSpec.ltcEventsChunk?.length ?? 0),
      0,
    );
    expect(totalLtcForwarded).toBe(150);
    // Clean up run2 cleanly via cancel
    wEngine.cancel!();
    await expect(run2).rejects.toThrow();
  });

  it("renders all Insights Library panels and Withdrawals & Guardrails RPC + savings solver", async () => {
    const store = createPlanStore(structuredClone(baseConfig));
    const units = "2027 purchasing power";

    act(() =>
      render(h(LifetimeIncomeInsight, { rows: sampleRows, retirementYear: 2032, units }), host),
    );
    expect(host.textContent).toContain("Lifetime income & funding sources");

    act(() =>
      render(
        h(NetWorthInsight, { rows: sampleRows, config: baseConfig, retirementYear: 2032, units }),
        host,
      ),
    );
    expect(host.textContent).toContain("Net worth & balance sheet");

    act(() =>
      render(h(IncomeExpensesInsight, { rows: sampleRows, retirementYear: 2032, units }), host),
    );
    expect(host.textContent).toContain("Income & spending breakdown");
    // Healthcare/LTC totals 15k (2027) + 15k + 5.2k + 4k (2040) = $39.2k (no medicare/LTC double-count)
    expect(host.textContent).toContain("$39.2k");
    expect(host.textContent).not.toContain("$48.4k");

    act(() => render(h(SavingsInsight, { rows: sampleRows, retirementYear: 2032, units }), host));
    expect(host.textContent).toContain("Savings & portfolio dynamics");
    const growthTab = [...host.querySelectorAll('[role="tab"]')].find((b) =>
      b.textContent?.includes("Contributions vs Growth"),
    ) as HTMLButtonElement;
    act(() => growthTab.click());
    expect(host.textContent).toContain("Investment growth");

    act(() =>
      render(h(SurplusGapInsight, { rows: sampleRows, retirementYear: 2032, units }), host),
    );
    expect(host.textContent).toContain("Surplus vs. funded gap");

    act(() => render(h(IrmaaInsight, { rows: sampleRows, units }), host));
    expect(host.textContent).toContain("Medicare IRMAA surcharges");
    expect(host.textContent).toContain("$2.4k");

    act(() => render(h(RmdInsight, { rows: sampleRows, config: baseConfig, units }), host));
    expect(host.textContent).toContain("Required Minimum Distributions");
    expect(host.textContent).toContain("2040 (age 73)");
    // rmdTotal=47k already includes inheritedRmdTotal=5k; ensure zero double-count to $52k
    expect(host.textContent).toContain("$47.0k");
    expect(host.textContent).not.toContain("$52.0k");

    mocks.callRpc.mockResolvedValueOnce({
      retirement_year: 2032,
      initial_retirement_portfolio: 1_800_000,
      planned_monthly_spending: 6_500,
      safe_monthly_spending: 7_100,
      initial_withdrawal_rate: 0.04,
      average_withdrawal_rate: 0.038,
      out_of_savings_year: null,
      guardrail_floor_pct: 0.9,
      guardrail_ceiling_pct: 1.1,
      lower_guardrail: {
        portfolio_threshold: 1_440_000,
        monthly_spending: 5_850,
        rule_text: "If savings drop to $1,440,000, reduce spending to $5,850/mo",
      },
      upper_guardrail: {
        portfolio_threshold: 1_980_000,
        monthly_spending: 7_150,
        rule_text: "If savings rise to $1,980,000, increase spending to $7,150/mo",
      },
      annual_trajectory: [
        {
          year: 2032,
          primary_age: 65,
          portfolio: 1_800_000,
          withdrawals: 72_000,
          withdrawal_rate: 0.04,
          planned_spending: 78_000,
          lower_trigger_portfolio: 1_440_000,
          upper_trigger_portfolio: 1_980_000,
        },
      ],
    });

    act(() => {
      render(
        h(WithdrawalsGuardrailsInsight, {
          rows: sampleRows,
          config: baseConfig,
          store,
          method: "gaussian",
          seed: 42,
          units,
        }),
        host,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(host.textContent).toContain("$7.1k/mo");
    expect(host.textContent).toContain("If savings drop to $1,440,000");

    mocks.callRpc.mockResolvedValueOnce({
      lever: "savings",
      lever_value: 0.12,
      target_success_rate: 0.9,
      actual_success_rate: 0.91,
      converged: true,
      iterations: 6,
      message: "Increase pre-retirement savings by 12.0%",
      candidate_config_patch: {},
      baseline_success_rate: 0.8,
      candidate_summary: {},
    });
    const solveSavingsBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Solve required savings rate"),
    )!;
    await act(async () => {
      solveSavingsBtn.click();
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(host.textContent).toContain("Increase pre-retirement savings by 12.0%");
  });

  it("runs MarketRiskExplorer and WhatIfExplorer v2 savings solver via RPC", async () => {
    const store = createPlanStore(structuredClone(baseConfig));
    mocks.callRpc.mockResolvedValueOnce({
      scenario_id: "early_retirement_crash",
      start_year: 2032,
      exclude_accounts: [],
      trajectory: [
        {
          year: 2032,
          primary_age: 65,
          baseline_nw: 1_800_000,
          stressed_nw: 1_250_000,
          baseline_income: 70_000,
          stressed_income: 70_000,
          baseline_spending: 78_000,
          stressed_spending: 78_000,
          shortfall: 0,
        },
      ],
      summary: {
        final_nw_delta: -550_000,
        min_nw_delta: -600_000,
        first_shortfall_year: null,
        worst_year_drawdown_pct: 0.31,
        recovered_year: 2039,
      },
    });

    act(() => render(h(MarketRiskExplorer, { store, method: "gaussian", seed: 42 }), host));
    const stressBtn = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "Run stress test",
    )!;
    await act(async () => {
      stressBtn.click();
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(mocks.callRpc).toHaveBeenCalledWith(
      "run_market_risk_stress",
      expect.any(Object),
      expect.objectContaining({ scenario_id: "early_retirement_crash" }),
    );
    expect(host.textContent).toContain("-$550.0k");

    act(() => render(h(WhatIfExplorer, { store, method: "gaussian", seed: 42 }), host));
    expect(host.textContent).toContain("Live 5 yrs longer");
    const selectSolver = host.querySelector('select option[value="savings"]');
    expect(selectSolver).not.toBeNull();
  });

  it("maps Phase 2/3 workspace routes and renders printable FullPlanPage", () => {
    expect(WORKSPACE_VIEWS).toContain("plan-estate");
    expect(WORKSPACE_VIEWS).toContain("investments-today");
    expect(WORKSPACE_VIEWS).toContain("insight-guardrails");
    expect(WORKSPACE_VIEWS).toContain("explorer-market-risk");
    expect(WORKSPACE_VIEWS).toContain("explorer-debt-payoff");
    expect(parseWorkspaceViewFromHash("#/review/insight-irmaa")).toBe("insight-irmaa");
    expect(viewForConfigPath("debts[0].balance")).toBe("plan-housing");
    expect(viewForConfigPath("ltc_config.annual_cost")).toBe("plan-expenses");
    expect(viewForConfigPath("withdrawal_order_mode")).toBe("plan-moneyflows");
    expect(viewForConfigPath("input_metadata.estate_checklist.will")).toBe("plan-estate");

    act(() =>
      render(h(FullPlanPage, { initialConfig: baseConfig, initialResult: sampleResult }), host),
    );
    expect(host.textContent).toContain("Phase 2 Test Plan — Full Retirement Plan Report");
    expect(host.textContent).toContain("← Back to Workspace");
    expect(host.textContent).toContain("☑ Last Will & Testament");
    expect(host.textContent).toContain("☑ Beneficiary Designations Audit");
    expect(host.textContent).toContain("Cumulative RMDs: $47.0k");
    expect(host.textContent).not.toContain("$52.0k");
    expect(host.textContent).toContain("Executive Summary");
  });
});
