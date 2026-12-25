/**
 * The engine seam. The rest of the app imports `engine` from here and
 * never reaches into a specific implementation. To swap Pyodide for a
 * future server backend, change this file only.
 */

import type { Engine } from "./types";
import { createWorkerEngine } from "./worker-client";

export const engine: Engine = createWorkerEngine(
  () => new Worker(new URL("./worker.ts", import.meta.url), { type: "module" }),
);
export {
  EngineRpcUnavailableError,
  analyzeHoldings,
  compareDebtPayoff,
  compareSocialSecurity,
  computeGuardrails,
  hasRpcSupport,
  optimizeRoth,
  runMarketRisk,
  solveGoal,
} from "./explorer-client";
export type {
  CashFlowRow,
  DebtPayoffAnnualBalance,
  DebtPayoffParams,
  DebtPayoffPerDebt,
  DebtPayoffResult,
  DebtPayoffStrategySummary,
  Engine,
  EngineRpcMethod,
  GoalOutcomes,
  GuardrailRule,
  GuardrailsParams,
  GuardrailsResult,
  GuardrailTrajectoryPoint,
  HoldingRecord,
  HoldingsAnalyzeParams,
  HoldingsAnalyzeResult,
  HoldingsAssetLocationRecommendation,
  HoldingsMixSlice,
  Kpis,
  LtcEventDraw,
  MacroScenario,
  MarketRiskCustomDownturn,
  MarketRiskParams,
  MarketRiskResult,
  MarketRiskScenarioId,
  MarketRiskSummary,
  MarketRiskTrajectoryPoint,
  McMethod,
  McPercentilePoint,
  McResult,
  RothOptimizeAnnualComparison,
  RothOptimizeObjective,
  RothOptimizeParams,
  RothOptimizeResult,
  RothOptimizeScheduleItem,
  RothOptimizeSummary,
  RothTaxSource,
  RunOptions,
  RunResult,
  SolveGoalLever,
  SolveGoalParams,
  SolveGoalResult,
  SsCompareParams,
  SsCompareResult,
  SsCompareStrategyInput,
  SsCumulativeTimelinePoint,
  SsMonthlyTimelinePoint,
  SsStrategyComparison,
  TaxBucketBalances,
  Warning,
} from "./types";
