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

import { remembersPlan, setRememberPlan } from "../src/lib/drafts";
import {
  MAX_SCENARIOS,
  createInitialWorkspace,
  deleteScenario,
  duplicateScenario,
  loadScenarioWorkspace,
  promoteScenarioToBaseline,
  renameScenario,
  saveScenarioWorkspace,
  syncBaseFactsFromBaseline,
} from "../src/lib/scenarios";
import { ViewerBody } from "../src/pages/viewer";
import { createPlanStore } from "../src/state/plan-store";

const baseConfig = {
  name: "Baseline Household",
  start_year: 2027,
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
      id: "trad_ira",
      name: "Traditional IRA",
      type: "trad_ira",
      tax_treatment: "pre_tax",
      balance: 50_000,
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
  mortgages: [],
};

const mockResult: RunResult = {
  kpis: {
    successRate: 0.91,
    medianFinalNetWorth: 1_850_000,
    p10FinalNetWorth: 620_000,
    p90FinalNetWorth: 3_400_000,
    medianLifetimeTaxes: 410_000,
    outOfSavingsRate: 0.04,
    numSimulations: 1000,
  },
  outcomes: {
    schema_version: 1,
    planned_spending_met_rate: 0.85,
    adjusted_spending_met_rate: 0.93,
    account_access_met_rate: 0.98,
    legacy_target_met_rate: 0.88,
    terminal_estate_estimate_runs: 1000,
    denominators: { spending: 1000, account_access: 1000, legacy: 1000 },
    base_year: 2027,
    monetary_convention: "real",
    legacy_target_base_year: 500_000,
    first_funding_shortfall_year_counts: {},
    first_funding_shortfall_cause_counts: {},
  },
  cashFlow: [
    {
      year: 2027,
      primaryAge: 45,
      spouseAge: null,
      income: 120_000,
      expenses: 60_000,
      taxes: 22_000,
      federalTax: 14_000,
      stateTax: 5_000,
      payrollTax: 3_000,
      irmaaSurcharge: 1_200,
      rmdTotal: 0,
      effectiveEquityPct: 0.8,
      netWorth: 688_000,
      netCashFlow: 38_000,
    },
  ],
  mc: {
    percentiles: [{ percentile: 50, value: 1_850_000 }],
    method: "gaussian",
    yearlyPercentiles: [],
  },
  warnings: [],
  runtimeMs: 25,
  generatedAt: 1_790_000_000_000,
};

let host: HTMLDivElement;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  sessionStorage.clear();
  localStorage.clear();
  vi.clearAllMocks();
  mocks.run.mockResolvedValue(mockResult);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
  };
});

afterEach(() => {
  act(() => render(null, host));
  host.remove();
  vi.unstubAllGlobals();
});

describe("5-scenario workspace storage", () => {
  it("caps scenarios at 5, supports promote/rename/delete, and syncs baseline balances", () => {
    let ws = createInitialWorkspace(baseConfig);
    expect(ws.scenarios).toHaveLength(1);
    for (let i = 2; i <= MAX_SCENARIOS; i++) {
      ws = duplicateScenario(ws, "scenario_1", `Scenario ${i}`);
    }
    expect(ws.scenarios).toHaveLength(5);
    expect(() => duplicateScenario(ws, "scenario_1")).toThrow(/up to 5/i);

    ws = renameScenario(ws, "scenario_2", "Early Retire", "Retire 3 yrs early");
    expect(ws.scenarios.find((s) => s.id === "scenario_2")?.notes).toBe("Retire 3 yrs early");

    // Mutate baseline balance and sync into scenario_2
    const updatedBaseline = structuredClone(baseConfig);
    updatedBaseline.accounts[0]!.balance = 999_999;
    ws.scenarios[0]!.config = updatedBaseline;
    ws = syncBaseFactsFromBaseline(ws, "scenario_2");
    const syncedCfg = ws.scenarios.find((s) => s.id === "scenario_2")!.config as typeof baseConfig;
    expect(syncedCfg.accounts[0]!.balance).toBe(999_999);

    ws = promoteScenarioToBaseline(ws, "scenario_2");
    expect(ws.scenarios.find((s) => s.id === "scenario_2")?.isBaseline).toBe(true);
    expect(ws.scenarios.find((s) => s.id === "scenario_1")?.isBaseline).toBe(false);

    ws = deleteScenario(ws, "scenario_1");
    expect(ws.scenarios).toHaveLength(4);
    expect(saveScenarioWorkspace(ws)).toBe(true);

    const reloaded = loadScenarioWorkspace(ws.scenarios.find((s) => s.id === ws.activeId)!.config);
    expect(reloaded.scenarios).toHaveLength(4);
  });

  it("prunes dangling account references when syncing base facts from baseline", () => {
    let ws = createInitialWorkspace(baseConfig);
    ws = duplicateScenario(ws, "scenario_1", "Variant");
    const variantCfg = structuredClone(baseConfig) as Record<string, unknown>;
    variantCfg.accounts = [
      ...baseConfig.accounts,
      {
        id: "extra_roth",
        name: "Extra Roth",
        type: "roth_ira",
        tax_treatment: "tax_free",
        balance: 25_000,
      },
    ];
    variantCfg.savings_order = ["extra_roth", "brokerage"];
    variantCfg.surplus_account_id = "extra_roth";
    variantCfg.roth_conversions = [
      {
        id: "conv_1",
        name: "Convert",
        source_account: "401k",
        target_account: "extra_roth",
        start_date: "2030-01-01",
        end_date: "2030-12-31",
        annual_amount: 20_000,
      },
    ];
    ws.scenarios[1]!.config = variantCfg;

    ws = syncBaseFactsFromBaseline(ws, "scenario_2");
    const synced = ws.scenarios[1]!.config as Record<string, unknown>;
    expect(synced.savings_order).toEqual(["brokerage"]);
    expect(synced.surplus_account_id).toBeUndefined();
    expect(synced.roth_conversions).toEqual([]);
  });

  it("keeps scenario workspace out of localStorage unless remembered, and clears localStorage on opt-out", () => {
    const ws = duplicateScenario(createInitialWorkspace(baseConfig), "scenario_1", "Retire Early");
    expect(remembersPlan()).toBe(false);
    saveScenarioWorkspace(ws);
    expect(sessionStorage.getItem("mantissa:scenarios:v1")).toBeTruthy();
    expect(localStorage.getItem("mantissa:scenarios:v1")).toBeNull();

    setRememberPlan(true, baseConfig, 1000, 42, { scenario: "optimistic" });
    saveScenarioWorkspace(ws);
    expect(localStorage.getItem("mantissa:scenarios:v1")).toBeTruthy();

    setRememberPlan(false, baseConfig, 1000, 42);
    expect(localStorage.getItem("mantissa:scenarios:v1")).toBeNull();
  });

  it("resets to the loaded scenario target after switching scenarios", () => {
    const store = createPlanStore(structuredClone(baseConfig));
    const scen2 = structuredClone(baseConfig);
    scen2.name = "Scenario 2";
    store.loadScenarioConfig(scen2, true);
    store.setConfigField("name", "Scenario 2 Edited");
    expect((store.config.value as typeof baseConfig).name).toBe("Scenario 2 Edited");
    store.reset();
    expect((store.config.value as typeof baseConfig).name).toBe("Scenario 2");
  });
});

describe("Phase 1 reactive workspace UI", () => {
  it("shows live KPI strip, switches macro presets & dollar convention, and navigates My Plan editors", async () => {
    await act(async () => {
      render(
        h(ViewerBody, {
          initial: {
            kind: "snapshot",
            config: structuredClone(baseConfig),
            sims: 1000,
            seed: 42,
            result: mockResult,
          },
        }),
        host,
      );
    });

    // Live KPI strip renders headline metrics
    expect(host.textContent).toContain("Adjusted funded");
    expect(host.textContent).toContain("93.0%");
    expect(host.textContent).toContain("$1.85M");

    // Clicking "Optimistic" macro toggle triggers reactive rerun with scenario: "optimistic"
    const optBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "Optimistic");
    expect(optBtn).toBeDefined();
    await act(async () => optBtn!.click());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 400));
    });
    expect(mocks.run).toHaveBeenLastCalledWith(
      expect.any(Object),
      expect.objectContaining({ scenario: "optimistic" }),
    );

    // Clicking "Future $" toggles monetary_convention to nominal
    const futureBtn = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "Future $",
    );
    expect(futureBtn).toBeDefined();
    await act(async () => futureBtn!.click());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 400));
    });
    expect(mocks.run).toHaveBeenLastCalledWith(
      expect.objectContaining({ monetary_convention: "nominal" }),
      expect.any(Object),
    );

    // Navigate to Housing & Debts and add a housing event
    const housingNav = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Housing & Debts"),
    );
    await act(async () => housingNav!.click());
    expect(host.textContent).toContain("Housing events (Buy / Sell / Downsize)");
    const addHousing = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("+ Add housing event"),
    );
    await act(async () => addHousing!.click());
    expect(host.textContent).toContain("Home upgrade / downsize");

    // Navigate to Assumptions & Glidepath and enable glidepath
    const assumptionsNav = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Assumptions & Glidepath"),
    );
    await act(async () => assumptionsNav!.click());
    const enableGp = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Enable glidepath"),
    );
    await act(async () => enableGp!.click());
    expect(host.textContent).toContain("Bond-tent equity");

    // Navigate to Taxes & Ledger and confirm Phase 1 telemetry badges render
    const ledgerNav = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Taxes & Ledger"),
    );
    await act(async () => ledgerNav!.click());
    expect(host.textContent).toContain("Federal: $14.0k");
    expect(host.textContent).toContain("Lifetime IRMAA: $1.2k");
  });

  it("preserves existing saved scenarios when viewing and editing a shared plan", async () => {
    const savedWs = duplicateScenario(
      createInitialWorkspace(baseConfig),
      "scenario_1",
      "My Private Alt",
    );
    saveScenarioWorkspace(savedWs);
    const before = sessionStorage.getItem("mantissa:scenarios:v1");
    expect(before).toContain("My Private Alt");

    const sharedCfg = structuredClone(baseConfig);
    sharedCfg.name = "Shared Friend Plan";
    await act(async () => {
      render(
        h(ViewerBody, {
          initial: {
            kind: "snapshot",
            isShared: true,
            config: sharedCfg,
            sims: 1000,
            seed: 42,
            result: mockResult,
          },
        }),
        host,
      );
    });

    const optBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "Optimistic");
    await act(async () => optBtn!.click());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 350));
    });

    expect(sessionStorage.getItem("mantissa:scenarios:v1")).toBe(before);
  });

  it("adds and removes a spouse cleanly without creating a phantom Social Security benefit", async () => {
    const cfgWithSs = structuredClone(baseConfig) as Record<string, unknown>;
    cfgWithSs.social_security = {
      primary_benefit_at_67: 3_000,
      primary_claiming_age: 67,
    };
    await act(async () => {
      render(
        h(ViewerBody, {
          initial: {
            kind: "snapshot",
            config: cfgWithSs,
            sims: 1000,
            seed: 42,
            result: mockResult,
          },
        }),
        host,
      );
    });

    const summaryNav = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Summary & Household"),
    );
    await act(async () => summaryNav!.click());

    const addSpouseBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("+ Add spouse"),
    );
    expect(addSpouseBtn).toBeDefined();
    await act(async () => addSpouseBtn!.click());

    const savedAfterAdd = JSON.parse(sessionStorage.getItem("mantissa:config") ?? "{}");
    expect(savedAfterAdd.spouse?.name).toBe("Partner");
    expect(savedAfterAdd.social_security?.spouse_benefit_at_67).toBe(0);

    const removeSpouseBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Remove spouse"),
    );
    expect(removeSpouseBtn).toBeDefined();
    await act(async () => removeSpouseBtn!.click());

    // First click arms inline confirmation without immediately mutating the plan.
    expect(JSON.parse(sessionStorage.getItem("mantissa:config") ?? "{}").spouse?.name).toBe(
      "Partner",
    );
    const confirmRemoveBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Confirm remove spouse"),
    );
    expect(confirmRemoveBtn).toBeDefined();
    await act(async () => confirmRemoveBtn!.click());

    const savedAfterRemove = JSON.parse(sessionStorage.getItem("mantissa:config") ?? "{}");
    expect(savedAfterRemove.spouse).toBeNull();
    expect(savedAfterRemove.social_security?.spouse_benefit_at_67).toBe(0);
  });
});
