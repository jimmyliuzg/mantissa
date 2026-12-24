import { engine } from "@engine";
import type {
  DebtPayoffParams,
  DebtPayoffResult,
  Engine,
  EngineRpcMethod,
  GuardrailsParams,
  GuardrailsResult,
  HoldingsAnalyzeParams,
  HoldingsAnalyzeResult,
  MarketRiskParams,
  MarketRiskResult,
  RothOptimizeParams,
  RothOptimizeResult,
  SolveGoalParams,
  SolveGoalResult,
  SsCompareParams,
  SsCompareResult,
} from "./types";

export class EngineRpcUnavailableError extends Error {
  readonly method: EngineRpcMethod;

  constructor(method: EngineRpcMethod) {
    super(
      `Engine RPC "${method}" is unavailable in this environment (engine.callRpc is not implemented).`,
    );
    this.name = "EngineRpcUnavailableError";
    this.method = method;
  }
}

export function hasRpcSupport(eng: Engine = engine): boolean {
  return typeof eng.callRpc === "function";
}

async function callEngineRpc<T>(
  method: EngineRpcMethod,
  config: unknown,
  params?: unknown,
  eng: Engine = engine,
): Promise<T> {
  if (typeof eng.callRpc !== "function") {
    throw new EngineRpcUnavailableError(method);
  }
  if (!eng.isReady()) {
    await eng.bootstrap();
  }
  return eng.callRpc<T>(method, config, params);
}

export function optimizeRoth(
  config: unknown,
  params: RothOptimizeParams = {},
  eng: Engine = engine,
): Promise<RothOptimizeResult> {
  return callEngineRpc<RothOptimizeResult>("optimize_roth_conversions", config, params, eng);
}

export function computeGuardrails(
  config: unknown,
  params: GuardrailsParams = {},
  eng: Engine = engine,
): Promise<GuardrailsResult> {
  return callEngineRpc<GuardrailsResult>("compute_spending_guardrails", config, params, eng);
}

export function runMarketRisk(
  config: unknown,
  params: MarketRiskParams = {},
  eng: Engine = engine,
): Promise<MarketRiskResult> {
  return callEngineRpc<MarketRiskResult>("run_market_risk_stress", config, params, eng);
}

export function solveGoal(
  config: unknown,
  params: SolveGoalParams,
  eng: Engine = engine,
): Promise<SolveGoalResult> {
  return callEngineRpc<SolveGoalResult>("solve_plan_goal", config, params, eng);
}

export function compareSocialSecurity(
  config: unknown,
  params: SsCompareParams = {},
  eng: Engine = engine,
): Promise<SsCompareResult> {
  return callEngineRpc<SsCompareResult>("compare_ss_strategies", config, params, eng);
}

export function compareDebtPayoff(
  config: unknown,
  params: DebtPayoffParams = {},
  eng: Engine = engine,
): Promise<DebtPayoffResult> {
  return callEngineRpc<DebtPayoffResult>("debt_payoff_compare", config, params, eng);
}

export function analyzeHoldings(
  config: unknown,
  params: HoldingsAnalyzeParams,
  eng: Engine = engine,
): Promise<HoldingsAnalyzeResult> {
  return callEngineRpc<HoldingsAnalyzeResult>("analyze_holdings", config, params, eng);
}
