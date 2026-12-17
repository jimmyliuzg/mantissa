import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CashFlowRow, RunResult } from "../src/engine/types";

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

import { CashFlowSankey, buildSankeyModel } from "../src/components/cash-flow-sankey";
import {
  RothConversionExplorer,
  applyRothScheduleToConfig,
  buildRothSchedule,
} from "../src/components/roth-conversion-explorer";
import {
  SocialSecurityExplorer,
  cumulativeRealSS,
  ssBreakEvenAge,
  ssClaimingFactor,
} from "../src/components/ss-claiming-explorer";
import { createPlanStore } from "../src/state/plan-store";

const rows: CashFlowRow[] = [
  {
    year: 2027,
    primaryAge: 50,
    spouseAge: 48,
    income: 180_000,
    expenses: 85_000,
    taxes: 35_000,
    netWorth: 1_500_000,
    netCashFlow: 60_000,
    incomeBySource: { "Salary A": 120_000, "Salary B": 60_000 },
    expensesByCategory: { "Core Living": 65_000, Travel: 20_000 },
    contributionsByTreatment: { preTax: 40_000, roth: 0, taxable: 20_000, taxExempt: 0, other: 0 },
    balancesByTreatment: {
      preTax: 900_000,
      roth: 180_000,
      taxable: 420_000,
      taxExempt: 0,
      other: 0,
    },
    ordinaryIncomeNominal: 180_000,
    magiNominal: 180_000,
    filingStatus: "mfj",
  },
  {
    year: 2037,
    primaryAge: 60,
    spouseAge: 58,
    income: 15_000,
    expenses: 90_000,
    taxes: 8_000,
    netWorth: 2_300_000,
    netCashFlow: -83_000,
    incomeBySource: { Dividends: 15_000 },
    expensesByCategory: { "Core Living": 70_000, Healthcare: 20_000 },
    withdrawalsByTreatment: { preTax: 30_000, roth: 0, taxable: 53_000, taxExempt: 0, other: 0 },
    balancesByTreatment: {
      preTax: 1_200_000,
      roth: 300_000,
      taxable: 800_000,
      taxExempt: 0,
      other: 0,
    },
    ordinaryIncomeNominal: 45_000,
    magiNominal: 45_000,
    filingStatus: "mfj",
  },
  {
    year: 2050,
    primaryAge: 73,
    spouseAge: 71,
    income: 65_000,
    expenses: 95_000,
    taxes: 18_000,
    netWorth: 2_900_000,
    netCashFlow: -48_000,
    incomeBySource: { "Social Security": 65_000 },
    expensesByCategory: { "Core Living": 70_000, Healthcare: 25_000 },
    withdrawalsByTreatment: { preTax: 48_000, roth: 0, taxable: 0, taxExempt: 0, other: 0 },
    balancesByTreatment: {
      preTax: 1_600_000,
      roth: 500_000,
      taxable: 800_000,
      taxExempt: 0,
      other: 0,
    },
    ordinaryIncomeNominal: 105_000,
    magiNominal: 105_000,
    filingStatus: "mfj",
  },
];

const fakeResult: RunResult = {
  kpis: {
    successRate: 0.94,
    medianFinalNetWorth: 2_500_000,
    p10FinalNetWorth: 900_000,
    p90FinalNetWorth: 4_500_000,
    medianLifetimeTaxes: 540_000,
    outOfSavingsRate: 0.04,
    numSimulations: 250,
  },
  outcomes: {
    schema_version: 1,
    planned_spending_met_rate: 0.9,
    adjusted_spending_met_rate: 0.96,
    account_access_met_rate: 1.0,
    legacy_target_met_rate: 0.92,
    terminal_estate_estimate_runs: 250,
    denominators: { spending: 250, account_access: 250, legacy: 250 },
    base_year: 2027,
    monetary_convention: "real",
    legacy_target_base_year: 500_000,
    first_funding_shortfall_year_counts: {},
    first_funding_shortfall_cause_counts: {},
  },
  cashFlow: rows,
  mc: { percentiles: [], method: "gaussian", yearlyPercentiles: [] },
  warnings: [],
  runtimeMs: 25,
  generatedAt: 1_790_000_000_000,
};

const baseConfig = {
  name: "Explorer Test Plan",
  start_year: 2027,
  primary: {
    name: "A",
    birth_date: "1977-01-01",
    retirement_date: "2037-01-01",
    longevity_age: 92,
  },
  spouse: { name: "B", birth_date: "1979-01-01", retirement_date: "2037-01-01", longevity_age: 94 },
  economic: { inflation: 0.025 },
  accounts: [
    { id: "401k_a", name: "401(k)", type: "401k", tax_treatment: "pre_tax", balance: 900_000 },
    { id: "roth_a", name: "Roth IRA", type: "roth_ira", tax_treatment: "roth", balance: 180_000 },
  ],
  social_security: {
    primary_benefit_at_67: 3_200,
    primary_claiming_age: 67,
    spouse_benefit_at_67: 2_400,
    spouse_claiming_age: 67,
  },
};

let host: HTMLDivElement;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  vi.clearAllMocks();
  mocks.run.mockResolvedValue(fakeResult);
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

describe("Cash-Flow Sankey, Roth Explorer, and Social Security Optimizer", () => {
  it("builds balanced Sankey sources and uses and jumps across milestone years", () => {
    const model = buildSankeyModel(rows[1]!);
    expect(model.sources.map((s) => s.label)).toContain("Taxable withdrawals");
    expect(model.sources.map((s) => s.label)).toContain("Pre-tax withdrawals");
    expect(model.uses.map((u) => u.label)).toContain("Taxes");
    expect(model.totalFlow).toBeCloseTo(98_000, -1);

    act(() =>
      render(
        h(CashFlowSankey, { rows, retirementYear: 2037, units: "2027 purchasing power" }),
        host,
      ),
    );
    expect(host.textContent).toContain("2037 · age 60 / 58");
    const rmdBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Age 73 RMD"),
    )!;
    act(() => rmdBtn.click());
    expect(host.textContent).toContain("2050 · age 73 / 71");
  });

  it("computes bracket-filling Roth schedules, compares against no conversions, and applies to store", async () => {
    const schedule = buildRothSchedule({
      rows,
      strategy: "fill_22",
      startYear: 2037,
      endYear: 2037,
      fixedAmount: 0,
      maxAnnualCap: 200_000,
      inflationRate: 0.025,
    });
    expect(schedule).toHaveLength(1);
    expect(schedule[0]!.conversionAmount).toBeGreaterThan(100_000);

    const updated = applyRothScheduleToConfig(
      baseConfig,
      schedule,
      "401k_a",
      "roth_a",
      "Fill 22% federal bracket",
    ) as Record<string, any>;
    expect(updated.roth_conversions).toHaveLength(1);
    expect(updated.roth_conversions[0].source_account).toBe("401k_a");

    const store = createPlanStore(structuredClone(baseConfig), 250, 42, "gaussian");
    act(() =>
      render(h(RothConversionExplorer, { store, rows, method: "gaussian", seed: 42 }), host),
    );

    const runBtn = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "Compare with no conversions",
    )!;
    await act(async () => {
      runBtn.click();
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(mocks.run).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain("Proposed ladder");

    const applyBtn = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "Apply Roth schedule to plan",
    )!;
    act(() => applyBtn.click());
    expect((store.config.value as Record<string, any>).roth_conversions.length).toBeGreaterThan(0);
  });

  it("calculates exact SSA claiming factors, break-even ages, and runs claiming strategy comparison", async () => {
    expect(ssClaimingFactor(62)).toBeCloseTo(0.7, 5);
    expect(ssClaimingFactor(65)).toBeCloseTo(0.86667, 4);
    expect(ssClaimingFactor(67)).toBeCloseTo(1.0, 5);
    expect(ssClaimingFactor(70)).toBeCloseTo(1.24, 5);
    expect(cumulativeRealSS(3000, 70, 92)).toBeGreaterThan(cumulativeRealSS(3000, 62, 92));
    expect(ssBreakEvenAge(62, 70)).toBeCloseTo(80.4, 1);

    const store = createPlanStore(structuredClone(baseConfig), 250, 42, "gaussian");
    act(() => render(h(SocialSecurityExplorer, { store, method: "gaussian", seed: 42 }), host));
    expect(host.textContent).toContain("Age 80.4");

    const compareBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Compare 5 claiming strategies"),
    )!;
    await act(async () => {
      compareBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(mocks.run).toHaveBeenCalledTimes(5);
    expect(host.textContent).toContain("Split: higher delays (70 / 62)");

    const applyBtns = [...host.querySelectorAll("button")].filter(
      (b) => b.textContent === "Apply ages",
    );
    expect(applyBtns.length).toBeGreaterThan(0);
    act(() => applyBtns[0]!.click());
    expect((store.config.value as Record<string, any>).social_security.primary_claiming_age).toBe(
      62,
    );
  });
});
