/**
 * Engine seam — the contract every UI component talks to.
 *
 * The Pyodide implementation lives in `pyodide.ts`. A future server-based
 * implementation can drop in as `api.ts` without touching the UI.
 *
 * Keep this file small. Anything you want to add here is probably better
 * in a UI-side adapter so the engine stays generic.
 */

export type McMethod = "gaussian" | "historical";
export type MacroScenario = "optimistic" | "mean" | "pessimistic";

export interface RunOptions {
  /** Number of MC simulations. UI should cap at 5000 in v1. */
  simulations: number;
  /** Return generation method. */
  method: McMethod;
  /** RNG seed. Use a stable seed for share-link reproducibility. */
  seed: number;
  /** Macro economic preset (default: "mean"). */
  scenario?: MacroScenario;
  /** Whether to sample stochastic mortality lifetimes (default: false). */
  stochastic?: boolean;
}

export interface Kpis {
  successRate: number;
  provisional?: boolean;
  accessAssessed?: boolean;
  spendingCutFrequency?: number;
  medianYearsWithSpendingCuts?: number;
  maximumSpendingCutFraction?: number;
  accessFailureRate?: number;
  portfolioDepletionRate?: number;
  medianFinalNetWorth: number;
  p10FinalNetWorth: number;
  p90FinalNetWorth: number;
  medianLifetimeTaxes: number;
  outOfSavingsRate: number;
  numSimulations: number;
}

export interface TaxBucketBalances {
  preTax: number;
  roth: number;
  taxable: number;
  taxExempt: number;
  other: number;
}

export interface CashFlowRow {
  year: number;
  primaryAge: number;
  spouseAge: number | null;
  income: number;
  expenses: number;
  taxes: number;
  netWorth: number;
  netCashFlow: number;
  accessibleSpendingBalance?: number | null;
  restrictedSpendingBalance?: number | null;
  accessShortfall?: number | null;
  plannedExpenses?: number;
  spendingCut?: number;
  investmentIncome?: number;
  fundingShortfall?: number;
  fundingShortfallCauses?: string[];
  adjustedSpendingMet?: boolean;
  plannedSpendingMet?: boolean;
  accountAccessMet?: boolean | null;
  balancesByTreatment?: TaxBucketBalances;
  withdrawalsByTreatment?: TaxBucketBalances;
  contributionsByTreatment?: TaxBucketBalances;
  totalAssets?: number;
  totalLiabilities?: number;
  withdrawals?: number;
  contributions?: number;
  incomeBySource?: Record<string, number>;
  expensesByCategory?: Record<string, number>;
  magiNominal?: number;
  ordinaryIncomeNominal?: number;
  qualifiedDividendsNominal?: number;
  capitalGainsNominal?: number;
  acaSubsidy?: number;
  filingStatus?: string;
  estateTax?: number;
  netWorthAfterEstate?: number | null;
  federalTax?: number;
  federalOrdinaryTax?: number;
  federalLtcgTax?: number;
  amtTax?: number;
  niitTax?: number;
  stateTax?: number;
  payrollTax?: number;
  effectiveTaxRate?: number;
  marginalFederalRate?: number;
  rmdTotal?: number;
  rmdByAccount?: Record<string, number>;
  rothConversionsExecuted?: number;
  rothConversionsByAccount?: Record<string, number>;
  irmaaSurcharge?: number;
  irmaaMagiLookbackNominal?: number;
  effectiveEquityPct?: number;
  investmentGrowthByAccount?: Record<string, number>;
  accountBalances?: Record<string, number>;
}

export interface McPercentilePoint {
  /** Primary's age in the projection, the natural x-axis. */
  age: number;
  p10: number;
  p25: number;
  p50: number;
  p75: number;
  p90: number;
}

export interface McResult {
  /** Final-year percentiles (what the KPI row shows). */
  percentiles: { percentile: number; value: number }[];
  method: McMethod;
  /**
   * Per-age net-worth percentiles across all runs. Drives the
   * fan-band chart. Keyed by primary_age. Empty if the engine
   * didn't return any.
   */
  yearlyPercentiles: McPercentilePoint[];
}

export interface Warning {
  year: number | null;
  category: string;
  message: string;
  severity: "info" | "warning" | "error";
}

export interface GoalOutcomes {
  schema_version: 1;
  planned_spending_met_rate: number;
  adjusted_spending_met_rate: number;
  account_access_met_rate: number | null;
  legacy_target_met_rate: number;
  terminal_estate_estimate_runs: number;
  denominators: { spending: number; account_access: number; legacy: number };
  base_year: number;
  monetary_convention: "real" | "nominal";
  legacy_target_base_year: number;
  first_funding_shortfall_year_counts: Record<string, number>;
  first_funding_shortfall_cause_counts: Record<string, number>;
}

export interface RunMetadata {
  schema_version: 1;
  model_version: string;
  effective_seed: number;
  method: string;
  scenario: string;
  simulations: number;
  mortality_mode: string;
  config_fingerprint?: string;
  fingerprint_kind?: string;
  rules_provenance?: {
    catalog_version?: string;
    packs?: Record<string, unknown>;
    effective_years?: Record<
      string,
      {
        tax?: { status?: string; base_year?: number; source_status?: string };
        contributions?: {
          status?: string;
          fields?: Record<string, { status?: string; base_year?: number }>;
        };
        fallback_inflation?: number;
      }
    >;
  };
}

export interface RunResult {
  runMetadata?: RunMetadata;
  kpis: Kpis;
  outcomes?: GoalOutcomes;
  cashFlow: CashFlowRow[];
  mc: McResult;
  warnings: Warning[];
  inputReadiness?: {
    provisional: boolean;
    access_assessed: boolean;
    items: Array<{ path: string; status: "provided" | "estimated" | "missing"; detail: string }>;
  };
  /** True when deterministic results are ready while Monte Carlo is still running. */
  mcPending?: boolean;
  /** Wall-clock runtime in milliseconds, for the UI run-status panel. */
  runtimeMs: number;
  /** When the run completed (epoch ms). */
  generatedAt: number;
}

export interface Engine {
  /**
   * True if the engine is loaded and ready to run. False until the first
   * `bootstrap()` call has resolved.
   */
  isReady(): boolean;
  /** Stop in-flight work by releasing its worker. A later bootstrap reloads it. */
  cancel?(): void;
  /**
   * Load the engine and any required native deps. Idempotent.
   * Subsequent calls return immediately.
   */
  bootstrap(): Promise<void>;
  /**
   * Run a deterministic + Monte Carlo projection of the given config.
   * Throws on invalid config or engine error.
   */
  run(config: unknown, opts: RunOptions): Promise<RunResult>;
  /**
   * Run deterministic cash flow first, emit partial results via `onDeterministic`,
   * then complete Monte Carlo on the same planner instance.
   */
  runProgressive?(
    config: unknown,
    opts: RunOptions,
    onDeterministic: (partial: RunResult) => void,
  ): Promise<RunResult>;
}
