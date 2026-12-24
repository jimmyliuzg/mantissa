import type { MacroScenario, McMethod, RunResult } from "@engine";
import { getPath, setPath } from "./config-edit";
import { remembersPlan } from "./drafts";

export const MAX_SCENARIOS = 5;
const STORAGE_KEY = "mantissa:scenarios:v1";

export interface ScenarioSummaryMetrics {
  adjustedFunded: number | null;
  plannedMet: number | null;
  accessMet: number | null;
  legacyMet: number | null;
  legacyTarget: number;
  medianFinalNetWorth: number;
  p10FinalNetWorth: number;
  p90FinalNetWorth: number;
  medianLifetimeTaxes: number;
  lifetimeIrmaa: number;
  peakRmd: number;
  sims: number;
  seed: number;
  method: McMethod;
  scenario: MacroScenario;
  stochastic: boolean;
  generatedAt: number;
}

export interface SavedScenario {
  id: string;
  name: string;
  notes: string;
  isBaseline: boolean;
  config: unknown;
  updatedAt: number;
  summary?: ScenarioSummaryMetrics;
}

export interface ScenarioWorkspace {
  activeId: string;
  scenarios: SavedScenario[];
}

function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function configFingerprint(config: unknown): string {
  try {
    return JSON.stringify(config);
  } catch {
    return "";
  }
}

export function extractScenarioSummary(
  result: RunResult,
  opts: {
    sims: number;
    seed: number;
    method: McMethod;
    scenario: MacroScenario;
    stochastic: boolean;
  },
): ScenarioSummaryMetrics {
  const lifetimeIrmaa = result.cashFlow.reduce((sum, r) => sum + (r.irmaaSurcharge ?? 0), 0);
  const peakRmd = result.cashFlow.reduce((max, r) => Math.max(max, r.rmdTotal ?? 0), 0);
  return {
    adjustedFunded: result.outcomes?.adjusted_spending_met_rate ?? result.kpis.successRate,
    plannedMet: result.outcomes?.planned_spending_met_rate ?? null,
    accessMet: result.outcomes?.account_access_met_rate ?? null,
    legacyMet:
      result.outcomes && result.outcomes.legacy_target_base_year > 0
        ? result.outcomes.legacy_target_met_rate
        : null,
    legacyTarget: result.outcomes?.legacy_target_base_year ?? 0,
    medianFinalNetWorth: result.kpis.medianFinalNetWorth,
    p10FinalNetWorth: result.kpis.p10FinalNetWorth,
    p90FinalNetWorth: result.kpis.p90FinalNetWorth,
    medianLifetimeTaxes: result.kpis.medianLifetimeTaxes,
    lifetimeIrmaa,
    peakRmd,
    sims: opts.sims,
    seed: opts.seed,
    method: opts.method,
    scenario: opts.scenario,
    stochastic: opts.stochastic,
    generatedAt: result.generatedAt,
  };
}

function makeId(existing: SavedScenario[]): string {
  const used = new Set(existing.map((s) => s.id));
  let n = 1;
  while (used.has(`scenario_${n}`)) n++;
  return `scenario_${n}`;
}

function configPlanName(config: unknown, fallback: string): string {
  const raw = getPath(config, "name");
  return typeof raw === "string" && raw.trim() ? raw.trim() : fallback;
}

export function createInitialWorkspace(initialConfig: unknown): ScenarioWorkspace {
  const base: SavedScenario = {
    id: "scenario_1",
    name: configPlanName(initialConfig, "Baseline plan"),
    notes: "",
    isBaseline: true,
    config: deepClone(initialConfig),
    updatedAt: Date.now(),
  };
  return { activeId: base.id, scenarios: [base] };
}

function normalizeBaselines(scenarios: SavedScenario[]): SavedScenario[] {
  let seenBaseline = false;
  const out = scenarios.map((s) => {
    if (s.isBaseline && !seenBaseline) {
      seenBaseline = true;
      return s;
    }
    return s.isBaseline ? { ...s, isBaseline: false } : s;
  });
  if (!seenBaseline && out[0]) {
    out[0] = { ...out[0], isBaseline: true };
  }
  return out;
}

function readRawWorkspace(): string | null {
  try {
    const sess = sessionStorage.getItem(STORAGE_KEY);
    if (sess) return sess;
  } catch {
    /* sessionStorage unavailable */
  }
  try {
    if (remembersPlan()) return localStorage.getItem(STORAGE_KEY);
  } catch {
    /* localStorage unavailable */
  }
  return null;
}

export function loadScenarioWorkspace(initialConfig: unknown, isolated = false): ScenarioWorkspace {
  // Shared links (?s= or ?d=) stay isolated so viewing a shared URL never overwrites saved plans.
  if (isolated) return createInitialWorkspace(initialConfig);

  try {
    const raw = readRawWorkspace();
    if (!raw) return createInitialWorkspace(initialConfig);
    const parsed = JSON.parse(raw) as Partial<ScenarioWorkspace>;
    if (!Array.isArray(parsed.scenarios) || parsed.scenarios.length === 0) {
      return createInitialWorkspace(initialConfig);
    }
    const valid = normalizeBaselines(
      parsed.scenarios
        .filter((s): s is SavedScenario => Boolean(s && typeof s.id === "string" && s.config))
        .slice(0, MAX_SCENARIOS),
    );
    if (valid.length === 0) return createInitialWorkspace(initialConfig);

    const activeId = valid.some((s) => s.id === parsed.activeId)
      ? String(parsed.activeId)
      : (valid[0]?.id ?? "scenario_1");

    const serializedInit = configFingerprint(initialConfig);
    // Prefer activeId first when multiple scenarios share identical configs.
    const activeEntry = valid.find((s) => s.id === activeId);
    if (activeEntry && configFingerprint(activeEntry.config) === serializedInit) {
      return { activeId, scenarios: valid };
    }
    const matching = valid.find((s) => configFingerprint(s.config) === serializedInit);
    if (matching) {
      return { activeId: matching.id, scenarios: valid };
    }

    // Newly imported/wizard plan: update active slot while preserving other saved slots.
    const updated = valid.map((s) =>
      s.id === activeId
        ? {
            ...s,
            name: configPlanName(initialConfig, s.name),
            config: deepClone(initialConfig),
            summary: undefined,
            updatedAt: Date.now(),
          }
        : s,
    );
    return { activeId, scenarios: updated };
  } catch {
    return createInitialWorkspace(initialConfig);
  }
}

export function saveScenarioWorkspace(workspace: ScenarioWorkspace): boolean {
  const trimmed: ScenarioWorkspace = {
    activeId: workspace.activeId,
    scenarios: normalizeBaselines(workspace.scenarios.slice(0, MAX_SCENARIOS)),
  };
  const serialized = JSON.stringify(trimmed);
  let ok = false;
  try {
    sessionStorage.setItem(STORAGE_KEY, serialized);
    ok = true;
  } catch {
    /* sessionStorage unavailable */
  }
  try {
    if (remembersPlan()) {
      localStorage.setItem(STORAGE_KEY, serialized);
      ok = true;
    } else {
      localStorage.removeItem(STORAGE_KEY);
    }
  } catch {
    /* localStorage unavailable */
  }
  return ok;
}

export function clearScenarioWorkspace(): void {
  try {
    sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    /* Storage unavailable. */
  }
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* Storage unavailable. */
  }
}

export function duplicateScenario(
  workspace: ScenarioWorkspace,
  sourceId: string,
  customName?: string,
): ScenarioWorkspace {
  if (workspace.scenarios.length >= MAX_SCENARIOS) {
    throw new Error(`You can save up to ${MAX_SCENARIOS} scenarios for comparison.`);
  }
  const source = workspace.scenarios.find((s) => s.id === sourceId) ?? workspace.scenarios[0];
  if (!source) return workspace;

  const id = makeId(workspace.scenarios);
  const name = (customName?.trim() || `${source.name} (Copy)`).slice(0, 80);
  const nextConfig = setPath(deepClone(source.config), "name", name);
  const created: SavedScenario = {
    id,
    name,
    notes: source.notes,
    isBaseline: false,
    config: nextConfig,
    updatedAt: Date.now(),
    summary: source.summary ? { ...source.summary } : undefined,
  };
  return {
    activeId: created.id,
    scenarios: [...workspace.scenarios, created],
  };
}

export function createScenarioFromConfig(
  workspace: ScenarioWorkspace,
  config: unknown,
  customName: string,
  notes = "",
): ScenarioWorkspace {
  if (workspace.scenarios.length >= MAX_SCENARIOS) {
    throw new Error(`You can save up to ${MAX_SCENARIOS} scenarios for comparison.`);
  }
  const id = makeId(workspace.scenarios);
  const name = (
    customName.trim() || configPlanName(config, `Scenario ${workspace.scenarios.length + 1}`)
  ).slice(0, 80);
  const nextConfig = setPath(deepClone(config), "name", name);
  const created: SavedScenario = {
    id,
    name,
    notes,
    isBaseline: false,
    config: nextConfig,
    updatedAt: Date.now(),
  };
  return {
    activeId: created.id,
    scenarios: [...workspace.scenarios, created],
  };
}

export function renameScenario(
  workspace: ScenarioWorkspace,
  id: string,
  name: string,
  notes?: string,
): ScenarioWorkspace {
  const trimmed = name.trim().slice(0, 80);
  if (!trimmed) return workspace;
  return {
    ...workspace,
    scenarios: workspace.scenarios.map((s) =>
      s.id === id
        ? {
            ...s,
            name: trimmed,
            notes: notes !== undefined ? notes : s.notes,
            config: setPath(deepClone(s.config), "name", trimmed),
            updatedAt: Date.now(),
          }
        : s,
    ),
  };
}

export function deleteScenario(workspace: ScenarioWorkspace, id: string): ScenarioWorkspace {
  if (workspace.scenarios.length <= 1) {
    throw new Error("Keep at least one scenario in the workspace.");
  }
  const remaining = normalizeBaselines(workspace.scenarios.filter((s) => s.id !== id));
  if (remaining.length === 0) return workspace;
  const activeId =
    workspace.activeId === id ? (remaining[0]?.id ?? workspace.activeId) : workspace.activeId;
  return { activeId, scenarios: remaining };
}

export function promoteScenarioToBaseline(
  workspace: ScenarioWorkspace,
  id: string,
): ScenarioWorkspace {
  if (!workspace.scenarios.some((s) => s.id === id)) return workspace;
  return {
    ...workspace,
    scenarios: workspace.scenarios.map((s) => ({
      ...s,
      isBaseline: s.id === id,
    })),
  };
}

export function updateScenarioConfig(
  workspace: ScenarioWorkspace,
  id: string,
  config: unknown,
  summary?: ScenarioSummaryMetrics,
): ScenarioWorkspace {
  const nextFp = configFingerprint(config);
  return {
    ...workspace,
    scenarios: workspace.scenarios.map((s) => {
      if (s.id !== id) return s;
      const changed = configFingerprint(s.config) !== nextFp;
      return {
        ...s,
        name: configPlanName(config, s.name),
        config: deepClone(config),
        updatedAt: Date.now(),
        // Clear stale summary whenever config changes and no fresh summary is provided.
        summary: summary !== undefined ? summary : changed ? undefined : s.summary,
      };
    }),
  };
}

export function updateScenarioSummary(
  workspace: ScenarioWorkspace,
  id: string,
  summary: ScenarioSummaryMetrics,
): ScenarioWorkspace {
  return {
    ...workspace,
    scenarios: workspace.scenarios.map((s) => (s.id === id ? { ...s, summary } : s)),
  };
}

/**
 * Sync opening accounts (balances/types) and mortgages from the baseline scenario into a target
 * alternative scenario while preserving valid account ID references so Python validation passes.
 */
export function syncBaseFactsFromBaseline(
  workspace: ScenarioWorkspace,
  targetId: string,
): ScenarioWorkspace {
  const baseline = workspace.scenarios.find((s) => s.isBaseline);
  const target = workspace.scenarios.find((s) => s.id === targetId);
  if (!baseline || !target || baseline.id === target.id) return workspace;

  let nextConfig = deepClone(target.config) as Record<string, unknown>;
  const baseAccounts = getPath(baseline.config, "accounts");
  const baseMortgages = getPath(baseline.config, "mortgages");
  const baseDebts = getPath(baseline.config, "debts");
  const baseReverseMortgages = getPath(baseline.config, "reverse_mortgages");
  const baseDate = getPath(baseline.config, "balance_date");

  if (Array.isArray(baseAccounts)) {
    const clonedAccounts = deepClone(baseAccounts) as Array<Record<string, unknown>>;
    nextConfig = setPath(nextConfig, "accounts", clonedAccounts) as Record<string, unknown>;
    const validIds = new Set(clonedAccounts.map((a) => String(a.id)));

    // Reconcile account-referencing fields so no dangling IDs can fail validation.
    if (Array.isArray(nextConfig.savings_order)) {
      nextConfig.savings_order = (nextConfig.savings_order as string[]).filter((id) =>
        validIds.has(id),
      );
    }
    if (Array.isArray(nextConfig.withdrawal_order)) {
      nextConfig.withdrawal_order = (nextConfig.withdrawal_order as string[]).filter((id) =>
        validIds.has(id),
      );
    }
    if (
      typeof nextConfig.surplus_account_id === "string" &&
      !validIds.has(nextConfig.surplus_account_id)
    ) {
      nextConfig.surplus_account_id = undefined;
    }
    if (Array.isArray(nextConfig.roth_conversions)) {
      nextConfig.roth_conversions = (
        nextConfig.roth_conversions as Array<Record<string, unknown>>
      ).filter(
        (rc) =>
          validIds.has(String(rc.source_account ?? "")) &&
          validIds.has(String(rc.target_account ?? "")),
      );
    }
    if (Array.isArray(nextConfig.rollover_events)) {
      nextConfig.rollover_events = (
        nextConfig.rollover_events as Array<Record<string, unknown>>
      ).filter(
        (ro) =>
          validIds.has(String(ro.source_account ?? "")) &&
          validIds.has(String(ro.target_account ?? "")),
      );
    }
    if (Array.isArray(nextConfig.windfalls)) {
      nextConfig.windfalls = (nextConfig.windfalls as Array<Record<string, unknown>>).map((wf) => {
        const copy = { ...wf };
        if (
          typeof copy.goes_to_account === "string" &&
          copy.goes_to_account &&
          !validIds.has(copy.goes_to_account)
        ) {
          copy.goes_to_account = "";
        }
        if (
          typeof copy.source_account === "string" &&
          copy.source_account &&
          !validIds.has(copy.source_account)
        ) {
          copy.source_account = "";
        }
        return copy;
      });
    }
    if (Array.isArray(nextConfig.expenses)) {
      nextConfig.expenses = (nextConfig.expenses as Array<Record<string, unknown>>).map((ex) => {
        if (
          typeof ex.funding_account === "string" &&
          ex.funding_account &&
          !validIds.has(ex.funding_account)
        ) {
          return { ...ex, funding_account: "" };
        }
        return ex;
      });
    }
    if (Array.isArray(nextConfig.housing_events)) {
      const firstLiquidTaxable = clonedAccounts.find(
        (a) =>
          a.liquid !== false &&
          (a.tax_treatment ?? "taxable") === "taxable" &&
          !["real_estate", "vehicle", "hsa", "529"].includes(String(a.type)),
      );
      const fallbackId = String(firstLiquidTaxable?.id ?? "");
      nextConfig.housing_events = (nextConfig.housing_events as Array<Record<string, unknown>>).map(
        (he) => {
          const copy = { ...he };
          if (
            typeof copy.property_id === "string" &&
            copy.property_id &&
            !validIds.has(copy.property_id)
          ) {
            copy.property_id = "";
          }
          if (
            typeof copy.funding_account === "string" &&
            copy.funding_account &&
            !validIds.has(copy.funding_account)
          ) {
            copy.funding_account = fallbackId;
          }
          if (
            typeof copy.goes_to_account === "string" &&
            copy.goes_to_account &&
            !validIds.has(copy.goes_to_account)
          ) {
            copy.goes_to_account = fallbackId;
          }
          return copy;
        },
      );
    }
  }
  if (Array.isArray(baseMortgages)) {
    nextConfig = setPath(nextConfig, "mortgages", deepClone(baseMortgages)) as Record<
      string,
      unknown
    >;
  }
  if (Array.isArray(baseDebts)) {
    nextConfig = setPath(nextConfig, "debts", deepClone(baseDebts)) as Record<string, unknown>;
  }
  if (Array.isArray(baseReverseMortgages)) {
    nextConfig = setPath(
      nextConfig,
      "reverse_mortgages",
      deepClone(baseReverseMortgages),
    ) as Record<string, unknown>;
  }
  if (Array.isArray(baseAccounts) && Array.isArray(nextConfig.reverse_mortgages)) {
    const validIds = new Set(
      (nextConfig.accounts as Array<Record<string, unknown>>).map((a) => String(a.id)),
    );
    nextConfig.reverse_mortgages = (
      nextConfig.reverse_mortgages as Array<Record<string, unknown>>
    ).map((rm) =>
      typeof rm.property_id === "string" && rm.property_id && !validIds.has(rm.property_id)
        ? { ...rm, property_id: "" }
        : rm,
    );
  }
  if (baseDate !== undefined) {
    nextConfig = setPath(nextConfig, "balance_date", baseDate) as Record<string, unknown>;
  }
  return {
    ...workspace,
    scenarios: workspace.scenarios.map((s) =>
      s.id === targetId
        ? { ...s, config: nextConfig, summary: undefined, updatedAt: Date.now() }
        : s,
    ),
  };
}
