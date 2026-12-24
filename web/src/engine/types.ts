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
  debtBalancesNominal?: Record<string, number>;
  hecmLoanBalancesNominal?: Record<string, number>;
  activeState?: string;
  ltcExpenses?: number;
  medicareBaseExpenses?: number;
  inheritedRmdTotal?: number;
}

export interface LtcEventDraw {
  start_age: number;
  duration_years: number;
  annual_cost: number;
  copay_pct: number;
}

export type EngineRpcMethod =
  | "optimize_roth_conversions"
  | "compute_spending_guardrails"
  | "run_market_risk_stress"
  | "solve_plan_goal"
  | "compare_ss_strategies"
  | "debt_payoff_compare"
  | "analyze_holdings";

export type RothOptimizeObjective =
  | "highest_estate"
  | "lowest_taxes"
  | "fill_bracket"
  | "irmaa_limit";

export type RothTaxSource = "taxable" | "pre_tax";

export interface RothOptimizeParams {
  objective?: RothOptimizeObjective;
  target_bracket?: number;
  irmaa_tier?: number;
  irmaa_buffer?: number;
  tax_source?: RothTaxSource;
  start_year?: number | null;
  end_year?: number | null;
  max_annual_amount?: number;
  source_account?: string | null;
  target_account?: string | null;
}

export interface RothOptimizeScheduleItem {
  year: number;
  age: number;
  filing_status: string;
  projected_ordinary_nominal: number;
  target_ceiling_nominal: number;
  conversion_amount: number;
  withholding_rate: number;
  estimated_marginal_rate: number;
}

export interface RothOptimizeAnnualComparison {
  year: number;
  primary_age: number;
  rmd_before: number;
  rmd_after: number;
  effective_tax_rate_before: number;
  effective_tax_rate_after: number;
  irmaa_before: number;
  irmaa_after: number;
  pre_tax_balance_before: number;
  pre_tax_balance_after: number;
  roth_balance_before: number;
  roth_balance_after: number;
  net_worth_before: number;
  net_worth_after: number;
}

export interface RothOptimizeSummary {
  total_converted: number;
  active_years: number;
  lifetime_taxes_before: number;
  lifetime_taxes_after: number;
  lifetime_irmaa_before: number;
  lifetime_irmaa_after: number;
  peak_rmd_before: number;
  peak_rmd_after: number;
  estate_value_before: number;
  estate_value_after: number;
}

export interface RothOptimizeResult {
  objective: string;
  tax_source: string;
  source_account: string | null;
  target_account: string | null;
  start_year: number | null;
  end_year: number | null;
  schedule: RothOptimizeScheduleItem[];
  roth_conversions: Array<Record<string, unknown>>;
  annual_comparison: RothOptimizeAnnualComparison[];
  summary: RothOptimizeSummary;
  warning?: string;
}

export interface GuardrailsParams {
  floor_pct?: number | null;
  ceiling_pct?: number | null;
  target_success?: number;
}

export interface GuardrailRule {
  portfolio_threshold: number;
  monthly_spending: number;
  rule_text: string;
}

export interface GuardrailTrajectoryPoint {
  year: number;
  primary_age: number;
  portfolio: number;
  withdrawals: number;
  withdrawal_rate: number;
  planned_spending: number;
  lower_trigger_portfolio: number;
  upper_trigger_portfolio: number;
}

export interface GuardrailsResult {
  retirement_year: number | null;
  initial_retirement_portfolio: number;
  planned_monthly_spending: number;
  safe_monthly_spending: number;
  initial_withdrawal_rate: number;
  average_withdrawal_rate: number;
  out_of_savings_year: number | null;
  guardrail_floor_pct: number;
  guardrail_ceiling_pct: number;
  lower_guardrail: GuardrailRule;
  upper_guardrail: GuardrailRule;
  annual_trajectory: GuardrailTrajectoryPoint[];
}

export type MarketRiskScenarioId =
  | "dot_com_bear"
  | "global_financial_crisis"
  | "high_inflation"
  | "early_retirement_crash"
  | "lost_decade"
  | "custom";

export interface MarketRiskCustomDownturn {
  drop_pct: number;
  duration_years: number;
  recovery_years: number;
  bond_return?: number;
  inflation_rate?: number;
}

export interface MarketRiskParams {
  scenario_id?: MarketRiskScenarioId;
  custom_downturn?: MarketRiskCustomDownturn | null;
  start_year?: number | null;
  exclude_accounts?: string[] | null;
  simulations?: number;
  seed?: number;
  method?: McMethod;
}

export interface MarketRiskTrajectoryPoint {
  year: number;
  primary_age: number;
  baseline_nw: number;
  stressed_nw: number;
  baseline_income: number;
  stressed_income: number;
  baseline_spending: number;
  stressed_spending: number;
  shortfall: number;
}

export interface MarketRiskSummary {
  final_nw_delta: number;
  min_nw_delta: number;
  first_shortfall_year: number | null;
  worst_year_drawdown_pct: number;
  recovered_year: number | null;
  baseline_final_nw?: number;
  stressed_final_nw?: number;
  baseline_success_rate?: number | null;
  stressed_success_rate?: number | null;
}

export interface MarketRiskResult {
  scenario_id: string;
  scenario_name?: string;
  start_year: number;
  exclude_accounts: string[];
  trajectory: MarketRiskTrajectoryPoint[];
  summary: MarketRiskSummary;
}

export type SolveGoalLever = "spending" | "retirement" | "savings";

export interface SolveGoalParams {
  lever: SolveGoalLever;
  target_success?: number;
  simulations?: number;
  method?: McMethod;
  seed?: number;
}

export interface SolveGoalResult {
  lever: SolveGoalLever;
  lever_value: number;
  target_success_rate: number;
  actual_success_rate: number;
  converged: boolean;
  iterations: number;
  message: string;
  candidate_config_patch: Record<string, unknown>;
  baseline_success_rate: number;
  candidate_summary: Record<string, unknown>;
}

export interface SsCompareStrategyInput {
  id?: string;
  label?: string;
  primary_age: number;
  spouse_age?: number;
}

export interface SsCompareParams {
  strategies?: SsCompareStrategyInput[] | null;
  eval_sims?: number;
  method?: McMethod;
  seed?: number;
  spousal_topup?: boolean | null;
  benefit_reduction_pct?: number | null;
  benefit_reduction_year?: number | null;
}

export interface SsMonthlyTimelinePoint {
  year: number;
  primary_age: number;
  spouse_age?: number | null;
  primary_monthly: number;
  spouse_monthly: number;
  total_monthly: number;
  survivor_step_up?: boolean;
  benefit_cut_applied?: boolean;
}

export interface SsCumulativeTimelinePoint {
  year: number;
  primary_age: number;
  cumulative_total: number;
}

export interface SsStrategyComparison {
  id: string;
  label: string;
  primary_age: number;
  spouse_age?: number | null;
  primary_monthly: number;
  spouse_monthly: number;
  spousal_topup_monthly?: number;
  lifetime_real_total?: number;
  monthly_timeline: SsMonthlyTimelinePoint[];
  cumulative_timeline: SsCumulativeTimelinePoint[];
  success_rate?: number | null;
  adjusted_spending_met_rate?: number | null;
  median_final_nw?: number | null;
  median_taxes?: number | null;
}

export interface SsCompareResult {
  strategies: SsStrategyComparison[];
  break_even_ages?: Record<string, number | null>;
}

export interface DebtPayoffParams {
  extra_monthly?: number;
  include_mortgages?: boolean;
  start_year?: number | null;
  debt_ids?: string[] | null;
}

export interface DebtPayoffPerDebt {
  id: string;
  name: string;
  months: number;
  payoff_year: number | null;
  total_interest: number;
  paid_off: boolean;
}

export interface DebtPayoffStrategySummary {
  months_to_payoff: number;
  payoff_year: number | null;
  paid_off: boolean;
  total_interest: number;
  total_paid: number;
  interest_saved_vs_current: number;
  months_saved_vs_current: number;
  per_debt_payoff: DebtPayoffPerDebt[];
}

export interface DebtPayoffAnnualBalance {
  year: number;
  current: number;
  avalanche: number;
  snowball: number;
}

export interface DebtPayoffResult {
  strategies: {
    current: DebtPayoffStrategySummary;
    avalanche: DebtPayoffStrategySummary;
    snowball: DebtPayoffStrategySummary;
  };
  annual_balances: DebtPayoffAnnualBalance[];
  warnings: string[];
}

export interface HoldingRecord {
  account_id: string;
  ticker: string;
  name?: string;
  asset_class: "us_equity" | "intl_equity" | "bond" | "cash" | "reit" | "other" | string;
  shares?: number;
  price?: number;
  market_value: number;
  cost_basis?: number | null;
  expense_ratio?: number;
}

export interface HoldingsAnalyzeParams {
  holdings: HoldingRecord[];
  target_equity_pct?: number | null;
}

export interface HoldingsMixSlice {
  dollars: number;
  pct: number;
}

export interface HoldingsAssetLocationRecommendation {
  account_id: string;
  account_name: string;
  tax_treatment: string;
  current_asset_class: string;
  recommended_allocations: Record<string, number> | string[];
  rationale: string;
}

export interface HoldingsAnalyzeResult {
  total_value: number;
  asset_mix: Record<string, HoldingsMixSlice>;
  effective_equity_pct: number;
  target_equity_pct: number | null;
  drift_pct: number | null;
  concentration: {
    top_holdings: Array<{
      ticker: string;
      name?: string;
      market_value: number;
      weight_pct: number;
      severity?: string;
    }>;
    max_single_weight_pct: number;
    concentrated_tickers: Array<{
      ticker: string;
      weight_pct: number;
      severity: "warning" | "high" | string;
    }>;
  };
  tax_diversification: Record<string, HoldingsMixSlice>;
  fee_drag: {
    weighted_expense_ratio: number;
    annual_fee_dollars: number;
    projected_10yr_fee_drag: number;
  };
  asset_location_recommendations: HoldingsAssetLocationRecommendation[];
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
  /**
   * Call a Python engine RPC analyzer/explorer function directly on a config.
   * Optional so existing test mocks of `Engine` remain valid.
   */
  callRpc?<T = unknown>(method: EngineRpcMethod, config: unknown, params?: unknown): Promise<T>;
}
