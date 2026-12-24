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

import { CashFlowSankey, buildSankeyModel } from "../src/components/cash-flow-sankey";
import {
  RothConversionExplorer,
  applyRothScheduleToConfig,
} from "../src/components/roth-conversion-explorer";
import {
  SocialSecurityExplorer,
  cumulativeRealSS,
  ssBreakEvenAge,
  ssClaimingFactor,
} from "../src/components/ss-claiming-explorer";
import { WhatIfExplorer } from "../src/components/what-if-explorer";
import { fmtMoney } from "../src/lib/format";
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

  it("optimizes Roth schedule via Python engine RPC, applies to store, and verifies with MC", async () => {
    const sampleSchedule = [
      {
        year: 2037,
        age: 60,
        filingStatus: "MFJ",
        projectedOrdinary: 55_000,
        targetCeiling: 238_000,
        conversionAmount: 183_000,
      },
    ];
    const updated = applyRothScheduleToConfig(
      baseConfig,
      sampleSchedule,
      "401k_a",
      "roth_a",
      "Fill 22% federal bracket",
    ) as Record<string, any>;
    expect(updated.roth_conversions).toHaveLength(1);
    expect(updated.roth_conversions[0].source_account).toBe("401k_a");

    mocks.callRpc.mockResolvedValueOnce({
      objective: "fill_bracket",
      tax_source: "taxable",
      source_account: "401k_a",
      target_account: "roth_a",
      start_year: 2037,
      end_year: 2037,
      schedule: [
        {
          year: 2037,
          age: 60,
          filing_status: "MFJ",
          projected_ordinary_nominal: 55_000,
          target_ceiling_nominal: 238_000,
          conversion_amount: 183_000,
          withholding_rate: 0,
          estimated_marginal_rate: 0.22,
        },
      ],
      roth_conversions: [
        {
          id: "roth_opt_2037",
          name: "Optimized Roth (2037)",
          source_account: "401k_a",
          target_account: "roth_a",
          start_date: "2037-01-01",
          end_date: "2037-12-31",
          annual_amount: 183_000,
        },
      ],
      annual_comparison: [
        {
          year: 2037,
          primary_age: 60,
          rmd_before: 0,
          rmd_after: 0,
          effective_tax_rate_before: 0.1,
          effective_tax_rate_after: 0.16,
          irmaa_before: 0,
          irmaa_after: 0,
          pre_tax_balance_before: 900_000,
          pre_tax_balance_after: 717_000,
          roth_balance_before: 180_000,
          roth_balance_after: 363_000,
          net_worth_before: 1_080_000,
          net_worth_after: 1_080_000,
        },
      ],
      summary: {
        total_converted: 183_000,
        active_years: 1,
        lifetime_taxes_before: 540_000,
        lifetime_taxes_after: 460_000,
        lifetime_irmaa_before: 12_000,
        lifetime_irmaa_after: 0,
        peak_rmd_before: 85_000,
        peak_rmd_after: 32_000,
        estate_value_before: 2_500_000,
        estate_value_after: 2_780_000,
      },
    });

    const store = createPlanStore(structuredClone(baseConfig), 250, 42, "gaussian");
    act(() =>
      render(h(RothConversionExplorer, { store, rows, method: "gaussian", seed: 42 }), host),
    );

    const optBtn = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "Optimize Roth conversions",
    )!;
    await act(async () => {
      optBtn.click();
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(mocks.callRpc).toHaveBeenCalledWith(
      "optimize_roth_conversions",
      expect.any(Object),
      expect.objectContaining({ objective: "fill_bracket", tax_source: "taxable" }),
    );
    expect(host.textContent).toContain("$183.0k");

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

  function createDeferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function resultWithMetrics(
    medianFinalNetWorth: number,
    medianLifetimeTaxes = 540_000,
  ): RunResult {
    return {
      ...fakeResult,
      kpis: {
        ...fakeResult.kpis,
        medianFinalNetWorth,
        medianLifetimeTaxes,
      },
    };
  }

  it("dispatches What-If 5-point sweep concurrently, preserves row order under out-of-order resolution, and handles rejection", async () => {
    const store = createPlanStore(structuredClone(baseConfig), 250, 42, "gaussian");
    act(() => render(h(WhatIfExplorer, { store, method: "gaussian", seed: 42 }), host));

    const deferreds = Array.from({ length: 5 }, () => createDeferred<RunResult>());
    let callIdx = 0;
    mocks.run.mockImplementation(() => deferreds[callIdx++]!.promise);

    const sweepBtn = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "Run 5-point sweep",
    )!;
    await act(async () => {
      sweepBtn.click();
      await Promise.resolve();
    });

    // All 5 runs must be in-flight concurrently before any resolves.
    expect(mocks.run).toHaveBeenCalledTimes(5);

    // Resolve out of order: 4, 1, 3, 0, 2.
    await act(async () => {
      for (const idx of [4, 1, 3, 0, 2]) {
        deferreds[idx]!.resolve(resultWithMetrics((idx + 1) * 1_000_000));
        await Promise.resolve();
      }
      await new Promise((r) => setTimeout(r, 0));
    });

    const tableRows = [...host.querySelectorAll("tbody tr")];
    expect(tableRows).toHaveLength(5);
    const expectedLabels = [
      "4 yrs earlier",
      "2 yrs earlier",
      "Current plan",
      "2 yrs later",
      "4 yrs later",
    ];
    const expectedNetWorth = [1, 2, 3, 4, 5].map((i) => fmtMoney(i * 1_000_000));
    for (let i = 0; i < 5; i++) {
      expect(tableRows[i]!.textContent).toContain(expectedLabels[i]!);
      expect(tableRows[i]!.textContent).toContain(expectedNetWorth[i]!);
    }

    // Rejection clears partial rows, displays error alert, and re-enables the button.
    const failDeferreds = Array.from({ length: 5 }, () => createDeferred<RunResult>());
    let failIdx = 0;
    mocks.run.mockImplementation(() => failDeferreds[failIdx++]!.promise);
    await act(async () => {
      sweepBtn.click();
      await Promise.resolve();
    });
    await act(async () => {
      failDeferreds[0]!.resolve(resultWithMetrics(1_000_000));
      failDeferreds[2]!.reject(new Error("What-If sweep failed"));
      failDeferreds[1]!.resolve(resultWithMetrics(2_000_000));
      failDeferreds[3]!.resolve(resultWithMetrics(4_000_000));
      failDeferreds[4]!.resolve(resultWithMetrics(5_000_000));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("What-If sweep failed");
    expect(host.querySelectorAll("tbody tr")).toHaveLength(0);
    expect(sweepBtn.disabled).toBe(false);
  });

  it("dispatches Social Security 5-preset couple and 4-preset single matrices concurrently, preserves preset order, and handles rejection", async () => {
    // 5-preset couple matrix
    const coupleStore = createPlanStore(structuredClone(baseConfig), 250, 42, "gaussian");
    act(() =>
      render(h(SocialSecurityExplorer, { store: coupleStore, method: "gaussian", seed: 42 }), host),
    );

    const coupleDeferreds = Array.from({ length: 5 }, () => createDeferred<RunResult>());
    let coupleIdx = 0;
    mocks.run.mockImplementation(() => coupleDeferreds[coupleIdx++]!.promise);

    const coupleBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Compare 5 claiming strategies"),
    )!;
    await act(async () => {
      coupleBtn.click();
      await Promise.resolve();
    });
    expect(mocks.run).toHaveBeenCalledTimes(5);

    await act(async () => {
      for (const idx of [4, 0, 3, 1, 2]) {
        coupleDeferreds[idx]!.resolve(resultWithMetrics((idx + 1) * 1_100_000));
        await Promise.resolve();
      }
      await new Promise((r) => setTimeout(r, 0));
    });

    const tables = [...host.querySelectorAll("table")];
    const strategyRows = [...tables.at(-1)!.querySelectorAll("tbody tr")];
    expect(strategyRows).toHaveLength(5);
    const coupleLabels = [
      "Both early (62 / 62)",
      "Both FRA (67 / 67)",
      "Split: higher delays (70 / 62)",
      "Split: FRA + delay (70 / 67)",
      "Both delay to max (70 / 70)",
    ];
    for (let i = 0; i < 5; i++) {
      expect(strategyRows[i]!.textContent).toContain(coupleLabels[i]!);
      expect(strategyRows[i]!.textContent).toContain(fmtMoney((i + 1) * 1_100_000));
    }

    // Rejection cleans up strategy table and shows error alert
    const failDeferreds = Array.from({ length: 5 }, () => createDeferred<RunResult>());
    let failIdx = 0;
    mocks.run.mockImplementation(() => failDeferreds[failIdx++]!.promise);
    await act(async () => {
      coupleBtn.click();
      await Promise.resolve();
    });
    await act(async () => {
      failDeferreds[1]!.reject(new Error("SS matrix failed"));
      for (const idx of [0, 2, 3, 4]) {
        failDeferreds[idx]!.resolve(resultWithMetrics(1_000_000));
      }
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("SS matrix failed");
    expect(host.querySelectorAll("table")).toHaveLength(1);
    expect(coupleBtn.disabled).toBe(false);

    // 4-preset single matrix
    vi.clearAllMocks();
    const singleConfig = { ...structuredClone(baseConfig), spouse: null };
    const singleStore = createPlanStore(singleConfig, 250, 42, "gaussian");
    act(() =>
      render(h(SocialSecurityExplorer, { store: singleStore, method: "gaussian", seed: 42 }), host),
    );

    const singleDeferreds = Array.from({ length: 4 }, () => createDeferred<RunResult>());
    let singleIdx = 0;
    mocks.run.mockImplementation(() => singleDeferreds[singleIdx++]!.promise);

    const singleBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Compare 4 claiming strategies"),
    )!;
    await act(async () => {
      singleBtn.click();
      await Promise.resolve();
    });
    expect(mocks.run).toHaveBeenCalledTimes(4);

    await act(async () => {
      for (const idx of [3, 1, 2, 0]) {
        singleDeferreds[idx]!.resolve(resultWithMetrics((idx + 1) * 1_000_000));
        await Promise.resolve();
      }
      await new Promise((r) => setTimeout(r, 0));
    });

    const singleTables = [...host.querySelectorAll("table")];
    const singleRows = [...singleTables.at(-1)!.querySelectorAll("tbody tr")];
    expect(singleRows).toHaveLength(4);
    const singleLabels = [
      "Claim early (62)",
      "Claim at Medicare (65)",
      "Full Retirement Age (67)",
      "Maximum delayed (70)",
    ];
    for (let i = 0; i < 4; i++) {
      expect(singleRows[i]!.textContent).toContain(singleLabels[i]!);
      expect(singleRows[i]!.textContent).toContain(fmtMoney((i + 1) * 1_000_000));
    }
  });

  it("dispatches Roth MC verification concurrently, keeps column order when ladder resolves first, and handles rejection", async () => {
    mocks.callRpc.mockResolvedValueOnce({
      objective: "fill_bracket",
      tax_source: "taxable",
      source_account: "401k_a",
      target_account: "roth_a",
      start_year: 2037,
      end_year: 2037,
      schedule: [
        {
          year: 2037,
          age: 60,
          filing_status: "MFJ",
          projected_ordinary_nominal: 55_000,
          target_ceiling_nominal: 238_000,
          conversion_amount: 100_000,
          withholding_rate: 0,
          estimated_marginal_rate: 0.22,
        },
      ],
      roth_conversions: [
        {
          id: "roth_opt_2037",
          name: "Optimized Roth (2037)",
          source_account: "401k_a",
          target_account: "roth_a",
          start_date: "2037-01-01",
          end_date: "2037-12-31",
          annual_amount: 100_000,
        },
      ],
      annual_comparison: [],
      summary: {
        total_converted: 100_000,
        active_years: 1,
        lifetime_taxes_before: 540_000,
        lifetime_taxes_after: 320_000,
        lifetime_irmaa_before: 0,
        lifetime_irmaa_after: 0,
        peak_rmd_before: 80_000,
        peak_rmd_after: 40_000,
        estate_value_before: 2_500_000,
        estate_value_after: 3_300_000,
      },
    });

    const store = createPlanStore(structuredClone(baseConfig), 250, 42, "gaussian");
    act(() =>
      render(h(RothConversionExplorer, { store, rows, method: "gaussian", seed: 42 }), host),
    );

    const optBtn = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "Optimize Roth conversions",
    )!;
    await act(async () => {
      optBtn.click();
      await new Promise((r) => setTimeout(r, 15));
    });

    const deferreds = [createDeferred<RunResult>(), createDeferred<RunResult>()];
    let callIdx = 0;
    mocks.run.mockImplementation(() => deferreds[callIdx++]!.promise);

    const runBtn = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "Verify with Monte Carlo",
    )!;
    await act(async () => {
      runBtn.click();
      await Promise.resolve();
    });
    expect(mocks.run).toHaveBeenCalledTimes(2);

    // Resolve Proposed ladder (index 1) BEFORE No conversions (index 0).
    await act(async () => {
      deferreds[1]!.resolve(resultWithMetrics(3_300_000, 320_000));
      await Promise.resolve();
      deferreds[0]!.resolve(resultWithMetrics(2_500_000, 540_000));
      await new Promise((r) => setTimeout(r, 0));
    });

    const tableRows = [...host.querySelectorAll("tbody tr")];
    const taxRow = tableRows.find((r) => r.textContent?.includes("Median lifetime taxes"))!;
    const taxCells = [...taxRow.querySelectorAll("td")];
    expect(taxCells[0]!.textContent).toBe(fmtMoney(540_000));
    expect(taxCells[1]!.textContent).toBe(fmtMoney(320_000));

    const nwRow = tableRows.find((r) => r.textContent?.includes("Median final net worth"))!;
    const nwCells = [...nwRow.querySelectorAll("td")];
    expect(nwCells[0]!.textContent).toBe(fmtMoney(2_500_000));
    expect(nwCells[1]!.textContent).toBe(fmtMoney(3_300_000));

    // Rejection surfaces error alert and re-enables button
    const failDeferreds = [createDeferred<RunResult>(), createDeferred<RunResult>()];
    let failIdx = 0;
    mocks.run.mockImplementation(() => failDeferreds[failIdx++]!.promise);
    await act(async () => {
      runBtn.click();
      await Promise.resolve();
    });
    await act(async () => {
      failDeferreds[1]!.reject(new Error("Roth comparison failed"));
      failDeferreds[0]!.resolve(resultWithMetrics(2_500_000, 540_000));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Roth comparison failed");
    expect(runBtn.disabled).toBe(false);
  });
});
