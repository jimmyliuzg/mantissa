import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GoalOutcomes, RunOptions, RunResult } from "../src/engine/types";

type RunProgressiveFn = (
  config: unknown,
  opts: RunOptions,
  onDeterministic: (partial: RunResult) => void,
) => Promise<RunResult>;

const { mocks, mockEngine } = vi.hoisted(() => {
  const mocks = {
    ready: true,
    bootstrap: vi.fn<() => Promise<void>>(),
    run: vi.fn<(config: unknown, opts: RunOptions) => Promise<RunResult>>(),
    runProgressive: undefined as RunProgressiveFn | undefined,
    cancel: vi.fn(),
  };
  const mockEngine: {
    isReady: () => boolean;
    bootstrap: () => Promise<void>;
    run: (config: unknown, opts: RunOptions) => Promise<RunResult>;
    runProgressive?: RunProgressiveFn;
    cancel: () => void;
  } = {
    isReady: () => mocks.ready,
    bootstrap: () => mocks.bootstrap(),
    run: (config, opts) => mocks.run(config, opts),
    cancel: () => mocks.cancel(),
  };
  return { mocks, mockEngine };
});

vi.mock("@engine", () => ({ engine: mockEngine }));

import { KpiRow } from "../src/components/kpi-row";
import { MonteCarloFan } from "../src/components/monte-carlo-fan";
import { OutcomeSummary } from "../src/components/outcome-summary";
import { PlanComparison } from "../src/components/plan-comparison";
import { ViewerBody } from "../src/pages/viewer";
import { createPlanStore } from "../src/state/plan-store";

function makePartialResult(overrides: Partial<RunResult> = {}): RunResult {
  return {
    mcPending: true,
    kpis: {
      successRate: 0,
      provisional: false,
      accessAssessed: true,
      medianFinalNetWorth: 0,
      p10FinalNetWorth: 0,
      p90FinalNetWorth: 0,
      medianLifetimeTaxes: 0,
      outOfSavingsRate: 0,
      numSimulations: 0,
    },
    cashFlow: [
      {
        year: 2026,
        primaryAge: 46,
        spouseAge: null,
        income: 120_000,
        expenses: 60_000,
        plannedExpenses: 60_000,
        spendingCut: 0,
        taxes: 18_000,
        netWorth: 300_000,
        netCashFlow: 42_000,
        fundingShortfall: 0,
        fundingShortfallCauses: [],
        adjustedSpendingMet: true,
        plannedSpendingMet: true,
        accountAccessMet: true,
      },
      {
        year: 2035,
        primaryAge: 55,
        spouseAge: null,
        income: 40_000,
        expenses: 65_000,
        plannedExpenses: 65_000,
        spendingCut: 0,
        taxes: 8_000,
        netWorth: 750_000,
        netCashFlow: -33_000,
        fundingShortfall: 0,
        fundingShortfallCauses: [],
        adjustedSpendingMet: true,
        plannedSpendingMet: true,
        accountAccessMet: true,
      },
    ],
    mc: {
      percentiles: [],
      method: "gaussian",
      yearlyPercentiles: [],
    },
    warnings: [
      {
        year: null,
        category: "model",
        message: "Deterministic warning visible immediately",
        severity: "warning",
      },
    ],
    inputReadiness: {
      provisional: false,
      access_assessed: true,
      items: [],
    },
    runtimeMs: 12,
    generatedAt: 1000,
    ...overrides,
  };
}

const fullOutcomes: GoalOutcomes = {
  schema_version: 1,
  planned_spending_met_rate: 0.92,
  adjusted_spending_met_rate: 0.98,
  account_access_met_rate: 0.99,
  legacy_target_met_rate: 0.85,
  terminal_estate_estimate_runs: 1000,
  denominators: { spending: 1000, account_access: 1000, legacy: 1000 },
  base_year: 2026,
  monetary_convention: "real",
  legacy_target_base_year: 250_000,
  first_funding_shortfall_year_counts: {},
  first_funding_shortfall_cause_counts: {},
};

function makeFullResult(overrides: Partial<RunResult> = {}): RunResult {
  return {
    ...makePartialResult(),
    mcPending: undefined,
    outcomes: fullOutcomes,
    kpis: {
      successRate: 0.94,
      provisional: false,
      accessAssessed: true,
      spendingCutFrequency: 0.08,
      medianYearsWithSpendingCuts: 1,
      maximumSpendingCutFraction: 0.05,
      accessFailureRate: 0.01,
      portfolioDepletionRate: 0.02,
      medianFinalNetWorth: 1_250_000,
      p10FinalNetWorth: 420_000,
      p90FinalNetWorth: 2_800_000,
      medianLifetimeTaxes: 310_000,
      outOfSavingsRate: 0.03,
      numSimulations: 1000,
    },
    mc: {
      percentiles: [
        { percentile: 10, value: 420_000 },
        { percentile: 25, value: 780_000 },
        { percentile: 50, value: 1_250_000 },
        { percentile: 75, value: 1_900_000 },
        { percentile: 90, value: 2_800_000 },
      ],
      method: "gaussian",
      yearlyPercentiles: [
        { age: 46, p10: 250_000, p25: 280_000, p50: 300_000, p75: 320_000, p90: 350_000 },
        { age: 55, p10: 420_000, p25: 600_000, p50: 750_000, p75: 950_000, p90: 1_200_000 },
      ],
    },
    runtimeMs: 120,
    generatedAt: 2000,
    ...overrides,
  };
}

const baseConfig = {
  name: "Progressive Test Plan",
  primary: {
    name: "Alex",
    birth_date: "1980-01-01",
    retirement_date: "2035-01-01",
    longevity_age: 95,
  },
  spouse: null,
  economic: {},
  legacy_goal: 250_000,
  accounts: [
    {
      id: "brokerage",
      name: "Brokerage",
      type: "brokerage",
      tax_treatment: "taxable",
      balance: 300_000,
    },
  ],
  income_streams: [],
  expenses: [],
};

let host: HTMLDivElement;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  sessionStorage.clear();
  localStorage.clear();
  vi.clearAllMocks();
  mocks.ready = true;
  mocks.bootstrap.mockImplementation(async () => {
    mocks.ready = true;
  });
  mocks.run.mockResolvedValue(makeFullResult());
  mockEngine.runProgressive = undefined;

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

describe("plan-store progressive execution", () => {
  it("transitions to running with partial and partialConfig on onDeterministic, then ready on completion", async () => {
    let emitDet!: (partial: RunResult) => void;
    let resolveMc!: (result: RunResult) => void;
    mockEngine.runProgressive = vi.fn((_cfg, _opts, onDeterministic) => {
      emitDet = onDeterministic;
      return new Promise<RunResult>((resolve) => {
        resolveMc = resolve;
      });
    });

    const input = { ...baseConfig, name: "Edited Plan" };
    const store = createPlanStore(input, 500, 77);
    const pendingRun = store.rerun();

    await vi.waitFor(() => expect(mockEngine.runProgressive).toHaveBeenCalledTimes(1));
    expect(store.state.value).toEqual({ kind: "running" });

    const partial = makePartialResult();
    emitDet(partial);
    expect(store.state.value).toEqual({
      kind: "running",
      partial,
      partialConfig: input,
    });
    expect(store.isCurrent.value).toBe(false);

    const full = makeFullResult();
    resolveMc(full);
    await pendingRun;

    expect(store.state.value).toMatchObject({
      kind: "ready",
      result: full,
    });
    expect(store.isCurrent.value).toBe(true);
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("ignores stale onDeterministic after cancel() and after a newer rerun() supersedes generation", async () => {
    const callbacks: Array<(partial: RunResult) => void> = [];
    const resolvers: Array<(result: RunResult) => void> = [];

    mockEngine.runProgressive = vi.fn((_cfg, _opts, onDeterministic) => {
      callbacks.push(onDeterministic);
      return new Promise<RunResult>((resolve) => {
        resolvers.push(resolve);
      });
    });

    const store = createPlanStore({ ...baseConfig, name: "Initial" }, 500, 42);
    const firstRun = store.rerun();
    await vi.waitFor(() => expect(callbacks).toHaveLength(1));

    // Cancel clears active state and bumps generation; late onDeterministic from cancelled run must be ignored.
    store.cancel();
    expect(store.state.value).toEqual({ kind: "idle" });
    callbacks[0]!(makePartialResult({ runtimeMs: 999 }));
    expect(store.state.value).toEqual({ kind: "idle" });
    resolvers[0]!(makeFullResult());
    await firstRun;
    expect(store.state.value).toEqual({ kind: "idle" });

    // Start a run, then supersede it via a newer rerun() while the first is in flight.
    const secondRun = store.rerun();
    await vi.waitFor(() => expect(callbacks).toHaveLength(2));
    store.setConfigField("name", "Superseding Plan");
    const thirdRun = store.rerun();

    // Even before the second run resolves, target !== requested so its late onDeterministic is stale.
    callbacks[1]!(makePartialResult({ runtimeMs: 111 }));
    expect(store.state.value).toEqual({ kind: "running" });

    // Also verify cancel() + immediate rerun() rejects stale callback from the cancelled generation.
    store.cancel();
    store.setConfigField("name", "Fresh Generation");
    const fourthRun = store.rerun();
    await vi.waitFor(() => expect(callbacks).toHaveLength(3));

    callbacks[1]!(makePartialResult({ runtimeMs: 222 }));
    expect(store.state.value).toEqual({ kind: "running" });

    const freshPartial = makePartialResult({ runtimeMs: 333 });
    callbacks[2]!(freshPartial);
    expect(store.state.value).toEqual({
      kind: "running",
      partial: freshPartial,
      partialConfig: expect.objectContaining({ name: "Fresh Generation" }),
    });

    const freshFull = makeFullResult();
    resolvers[1]!(makeFullResult({ runtimeMs: 555 }));
    resolvers[2]!(freshFull);
    await Promise.all([secondRun, thirdRun, fourthRun]);

    expect(store.state.value).toMatchObject({ kind: "ready", result: freshFull });
  });

  it("falls back to 2-arg engine.run(input, opts) when engine.runProgressive is undefined", async () => {
    mockEngine.runProgressive = undefined;
    const full = makeFullResult();
    mocks.run.mockResolvedValueOnce(full);

    const store = createPlanStore(baseConfig, 1000, 123, "historical");
    await store.rerun();

    expect(mocks.run).toHaveBeenCalledTimes(1);
    expect(mocks.run).toHaveBeenCalledWith(baseConfig, {
      simulations: 1000,
      method: "historical",
      seed: 123,
    });
    expect(mocks.run.mock.calls[0]).toHaveLength(2);
    expect(store.state.value).toMatchObject({ kind: "ready", result: full });
  });
});

describe("mcPending UI components", () => {
  it("KpiRow renders Calculating… placeholders without flashing $0 or 0.0% while mcPending is true", () => {
    const partial = makePartialResult({
      outcomes: {
        ...fullOutcomes,
        planned_spending_met_rate: 0,
        adjusted_spending_met_rate: 0,
        account_access_met_rate: 0,
        legacy_target_met_rate: 0,
      },
      kpis: {
        ...makePartialResult().kpis,
        spendingCutFrequency: 0,
        medianYearsWithSpendingCuts: 0,
        maximumSpendingCutFraction: 0,
        accessFailureRate: 0,
        portfolioDepletionRate: 0,
      },
    });

    act(() => {
      render(h(KpiRow, { kpis: partial.kpis, outcomes: partial.outcomes, mcPending: true }), host);
    });

    const text = host.textContent ?? "";
    expect(text).toContain("Calculating…");
    expect(text).not.toContain("$0");
    expect(text).not.toContain("0.0%");
    const values = [...host.querySelectorAll(".kpi-value")].map((el) => el.textContent);
    expect(values.every((v) => v === "Calculating…")).toBe(true);
  });

  it("MonteCarloFan draws deterministic netWorth, markers, and notice without a $0 p10-p90 bar while mcPending is true", () => {
    const partial = makePartialResult();
    act(() => {
      render(
        h(MonteCarloFan, {
          percentiles: partial.mc.percentiles,
          cashFlow: partial.cashFlow,
          medianFinal: partial.kpis.medianFinalNetWorth,
          yearlyPercentiles: partial.mc.yearlyPercentiles,
          retirementYear: 2035,
          legacyGoal: 250_000,
          mcPending: true,
        }),
        host,
      );
    });

    expect(host.textContent).toContain("Computing Monte Carlo range…");
    expect(host.textContent).toContain("Retirement");
    expect(host.textContent).toContain("Legacy target ($250.0k)");
    expect(host.querySelector(".series--networth")).not.toBeNull();
    expect(host.querySelector(".series--fan-outer")).toBeNull();
    expect(host.querySelector(".series--fan-inner")).toBeNull();
    expect(host.querySelector(".series--fan-edge")).toBeNull();
    expect(host.querySelector("circle.series--fan-median")).toBeNull();
  });

  it("OutcomeSummary renders pending notice instead of missing-outcomes 0.0% fallback while mcPending is true", () => {
    const partial = makePartialResult();
    act(() => {
      render(h(OutcomeSummary, { result: partial, mcPending: true }), host);
    });

    expect(host.textContent).toContain(
      "Calculating Monte Carlo spending, access, and legacy outcomes…",
    );
    expect(host.textContent).not.toContain("combined success of 0.0%");
    expect(host.textContent).not.toContain("0.0%");
  });

  it("PlanComparison shows Calculating… and — instead of bogus deltas while mcPending is true", () => {
    const baseline = makeFullResult();
    act(() => {
      render(
        h(PlanComparison, {
          result: baseline,
          name: "Baseline",
          current: true,
          sims: 1000,
          seed: 42,
        }),
        host,
      );
    });
    act(() => {
      (host.querySelector("button") as HTMLButtonElement).click();
    });

    const partial = makePartialResult();
    act(() => {
      render(
        h(PlanComparison, {
          result: partial,
          name: "Edited",
          current: false,
          sims: 1000,
          seed: 42,
          mcPending: true,
        }),
        host,
      );
    });

    const text = host.textContent ?? "";
    expect(text).toContain("Calculating…");
    expect(text).not.toContain("-$1.25M");
    expect(text).not.toContain("-92.0 percentage points");
    const saveBtn = host.querySelector("button") as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);
    const cells = [...host.querySelectorAll("tbody tr")].map((row) =>
      [...row.querySelectorAll("td")].map((td) => td.textContent),
    );
    expect(cells.length).toBeGreaterThan(0);
    for (const [, currentCell, changeCell] of cells) {
      expect(currentCell).toBe("Calculating…");
      expect(changeCell).toBe("—");
    }
  });

  it("Viewer renders deterministic charts immediately during mcPending, syncs resultConfig to partialConfig, and enables exports when MC finishes", async () => {
    let emitDet!: (partial: RunResult) => void;
    let resolveMc!: (result: RunResult) => void;
    mockEngine.runProgressive = vi.fn((_cfg, _opts, onDeterministic) => {
      emitDet = onDeterministic;
      return new Promise<RunResult>((resolve) => {
        resolveMc = resolve;
      });
    });

    const initialConfig = { ...baseConfig, legacy_goal: 250_000 };
    await act(async () => {
      render(
        h(ViewerBody, {
          initial: {
            kind: "config",
            config: initialConfig,
            sims: 1000,
            seed: 42,
          },
        }),
        host,
      );
    });

    await vi.waitFor(() => expect(mockEngine.runProgressive).toHaveBeenCalledTimes(1));

    // Edit legacy_goal while first run hasn't emitted yet — no, let's test partialConfig matching
    // by emitting partial for the mounted run, and also checking legacy_goal + status + exports.
    const partial = makePartialResult();
    await act(async () => {
      emitDet(partial);
    });

    const textDuringMc = host.textContent ?? "";
    expect(textDuringMc).toContain(
      "Deterministic cash flow is ready — Monte Carlo probabilities are updating…",
    );
    expect(textDuringMc).toContain("Cash flow live · MC running…");
    expect(textDuringMc).toContain("Deterministic warning visible immediately");
    expect(textDuringMc).toContain("Computing Monte Carlo range…");
    expect(textDuringMc).toContain(
      "Calculating Monte Carlo spending, access, and legacy outcomes…",
    );
    expect(textDuringMc).toContain("Legacy target ($250.0k)");
    expect(textDuringMc).not.toContain("combined success of 0.0%");
    expect(host.querySelector(".series--fan-outer")).toBeNull();
    expect(host.querySelector(".series--fan-edge")).toBeNull();

    const csvButton = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "Download cash-flow (.csv)",
    ) as HTMLButtonElement;
    expect(csvButton.disabled).toBe(true);

    // Finish MC run
    const full = makeFullResult();
    await act(async () => {
      resolveMc(full);
    });

    const textAfterMc = host.textContent ?? "";
    expect(textAfterMc).not.toContain("Monte Carlo probabilities are updating");
    expect(textAfterMc).not.toContain("Computing Monte Carlo range…");
    expect(textAfterMc).toContain("$1.25M");
    expect(textAfterMc).toContain("92.0%");
    expect(host.querySelector(".series--fan-outer")).not.toBeNull();
    expect(csvButton.disabled).toBe(false);
  });

  it("Viewer updates resultConfig from partialConfig when an edit triggers a progressive rerun", async () => {
    const firstResult = makeFullResult();
    let emitSecondDet!: (partial: RunResult) => void;
    let resolveSecondMc!: (result: RunResult) => void;

    mockEngine.runProgressive = vi
      .fn()
      .mockResolvedValueOnce(firstResult)
      .mockImplementationOnce((_cfg, _opts, onDeterministic) => {
        emitSecondDet = onDeterministic;
        return new Promise<RunResult>((resolve) => {
          resolveSecondMc = resolve;
        });
      });

    await act(async () => {
      render(
        h(ViewerBody, {
          initial: {
            kind: "config",
            config: structuredClone(baseConfig),
            sims: 1000,
            seed: 42,
          },
        }),
        host,
      );
    });

    await vi.waitFor(() => expect(mockEngine.runProgressive).toHaveBeenCalledTimes(1));
    expect(host.textContent).toContain("Legacy target ($250.0k)");

    // Update legacy_goal via My Plan > Summary & Household, then return to Overview
    await act(async () => {
      const summaryBtn = [...host.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("Summary & Household"),
      );
      summaryBtn?.click();
    });
    await act(async () => {
      const legacyInput = host.querySelector<HTMLInputElement>("#config-legacy_goal");
      if (!legacyInput) throw new Error("Missing #config-legacy_goal input");
      legacyInput.value = "900000";
      legacyInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      const overviewBtn = [...host.querySelectorAll("button")].find(
        (b) => b.textContent?.trim() === "Overview",
      );
      overviewBtn?.click();
    });

    await act(async () => {
      await new Promise((r) => setTimeout(r, 700));
    });

    await vi.waitFor(() => expect(mockEngine.runProgressive).toHaveBeenCalledTimes(2));

    // Before partial emits, previous ready result + config ($250.0k) remain shown.
    expect(host.textContent).toContain("Legacy target ($250.0k)");

    // When partial emits for the edited config, resultConfig must match partialConfig ($900.0k).
    await act(async () => {
      emitSecondDet(makePartialResult());
    });
    expect(host.textContent).toContain("Legacy target ($900.0k)");
    expect(host.textContent).toContain("Computing Monte Carlo range…");

    await act(async () => {
      resolveSecondMc(makeFullResult());
    });
    expect(host.textContent).toContain("Legacy target ($900.0k)");
  });
});
