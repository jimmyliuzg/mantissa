/**
 * Pyodide implementation of the engine seam.
 *
 * Boot sequence (one-time, on first call to `bootstrap()`):
 *   1. Load Pyodide from CDN (or self-hosted under /vendor/pyodide/).
 *   2. Load numpy from Pyodide's package index and fetch the mantissa wheel in parallel.
 *   3. Unpack the mantissa wheel directly via `runtime.unpackArchive(..., "wheel")` (zero PyPI).
 *   4. Smoke-test `retirement_planner` imports.
 *
 * Per-run path:
 *   1. Pass JSON string directly via `MANTISSA_CONFIG_JSON` (no temp file).
 *   2. Call RetirementPlanner.from_json + project_cash_flow + MonteCarloEngine.run.
 *   3. Return a normalized RunResult (or stream deterministic cashFlow first via runProgressive).
 *
 * Privacy: no network calls beyond the initial Pyodide + wheel load.
 * No data ever leaves the browser. Run results live only in JS memory.
 */

import type {
  Engine,
  EngineRpcMethod,
  Kpis,
  LtcEventDraw,
  McResult,
  RunOptions,
  RunResult,
  Warning,
} from "./types";

const PYODIDE_VERSION = "0.27.7";
const PYODIDE_CDN = `https://cdn.jsdelivr.net/pyodide/v${PYODIDE_VERSION}/full/`;

declare global {
  interface Window {
    loadPyodide?: (opts: { indexURL: string }) => Promise<PyodideLike>;
  }
  // Avoid pulling in @types/pyodide (not installed). We only touch a few
  // surface methods, so a structural type is enough.
  // eslint-disable-next-line @typescript-eslint/no-empty-interface
  interface PyodideLike {
    globals: { set(k: string, v: unknown): void };
    runPythonAsync(code: string): Promise<unknown>;
    loadPackage(names: string[]): Promise<void>;
    unpackArchive(buffer: ArrayBuffer | Uint8Array, format: string): Promise<void>;
  }
}

let bootstrapPromise: Promise<void> | null = null;
let pyodide: PyodideLike | null = null;

async function loadPyodideScript(): Promise<void> {
  const scope = globalThis as typeof globalThis & {
    loadPyodide?: Window["loadPyodide"];
    importScripts?: (...urls: string[]) => void;
  };
  if (scope.loadPyodide) return;
  if (typeof document === "undefined") {
    if (scope.importScripts) {
      try {
        scope.importScripts(`${PYODIDE_CDN}pyodide.js`);
        if (scope.loadPyodide) return;
      } catch {
        // Module workers disallow importScripts(); fall through to ESM pyodide.mjs.
      }
    }
    const mod = (await import(/* @vite-ignore */ `${PYODIDE_CDN}pyodide.mjs`)) as {
      loadPyodide?: Window["loadPyodide"];
    };
    if (typeof mod.loadPyodide === "function") {
      scope.loadPyodide = mod.loadPyodide;
      return;
    }
    throw new Error("Python worker could not load its runtime");
  }
  await new Promise<void>((resolve, reject) => {
    const s = document.createElement("script");
    s.src = `${PYODIDE_CDN}pyodide.js`;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error("failed to load Pyodide script"));
    document.head.appendChild(s);
  });
}

declare const __MANTISSA_VERSION__: string | undefined;

function wheelUrl(): string {
  // Vite injects import.meta.env.BASE_URL and __MANTISSA_VERSION__ from
  // src/retirement_planner/__init__.py so the wheel filename stays in sync.
  const baseRaw = (import.meta as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? "/";
  const base = baseRaw.replace(/\/$/, "");
  const version = typeof __MANTISSA_VERSION__ === "string" ? __MANTISSA_VERSION__ : "0.2.0";
  return `${base}/vendor/mantissa-${version}-py3-none-any.whl`;
}

type ParsedRunPayload = Omit<RunResult, "runtimeMs" | "generatedAt"> & {
  kpis: Kpis;
  mc: McResult;
  warnings: Warning[];
};

export const pyodideEngine: Engine = {
  isReady: () => pyodide !== null,

  async bootstrap() {
    if (pyodide) return;
    if (bootstrapPromise) return bootstrapPromise;
    bootstrapPromise = (async () => {
      await loadPyodideScript();
      const load = (globalThis as typeof globalThis & { loadPyodide?: Window["loadPyodide"] })
        .loadPyodide;
      if (!load) throw new Error("Python runtime did not load");
      const runtime = await load({ indexURL: PYODIDE_CDN });

      // Load numpy from Pyodide's package index and fetch the local wheel in parallel (zero PyPI).
      const [, wheelBuffer] = await Promise.all([
        runtime.loadPackage(["numpy"]),
        fetch(wheelUrl()).then((res) => {
          if (!res.ok) throw new Error(`Failed to fetch mantissa wheel (${res.status})`);
          return res.arrayBuffer();
        }),
      ]);

      await runtime.unpackArchive(wheelBuffer, "wheel");

      // Smoke test — surface import errors early with a useful message.
      await runtime.runPythonAsync(
        "import retirement_planner; from retirement_planner import RetirementPlanner, MonteCarloEngine",
      );
      pyodide = runtime;
    })().catch((error: unknown) => {
      bootstrapPromise = null;
      pyodide = null;
      throw error;
    });
    return bootstrapPromise;
  },

  async run(config: unknown, opts: RunOptions): Promise<RunResult> {
    if (!pyodide) throw new Error("engine not bootstrapped; call bootstrap() first");
    const t0 = performance.now();

    pyodide.globals.set("MANTISSA_CONFIG_JSON", JSON.stringify(config));
    pyodide.globals.set("MANTISSA_SIMS", opts.simulations);
    pyodide.globals.set("MANTISSA_METHOD", opts.method);
    pyodide.globals.set("MANTISSA_SEED", opts.seed);
    pyodide.globals.set("MANTISSA_SCENARIO", opts.scenario ?? "mean");
    pyodide.globals.set("MANTISSA_STOCHASTIC", Boolean(opts.stochastic));

    const code = `
import json
from retirement_planner import RetirementPlanner, MonteCarloEngine

if "MANTISSA_CONFIG_JSON" in globals():
    planner = RetirementPlanner.from_json(MANTISSA_CONFIG_JSON)
else:
    cfg = MANTISSA_CONFIG.to_py() if hasattr(MANTISSA_CONFIG, "to_py") else dict(MANTISSA_CONFIG)
    planner = RetirementPlanner.from_dict(cfg)
_scenario_name = str(MANTISSA_SCENARIO) if "MANTISSA_SCENARIO" in globals() else "mean"
_stochastic = bool(MANTISSA_STOCHASTIC) if "MANTISSA_STOCHASTIC" in globals() else False
project = planner.project_cash_flow(scenario_name=_scenario_name)
mc = MonteCarloEngine(planner).run(
    num_simulations=int(MANTISSA_SIMS),
    scenario=_scenario_name,
    method=str(MANTISSA_METHOD),
    seed=int(MANTISSA_SEED),
    stress_level=planner.stress_level,
    stochastic=_stochastic,
)

def _norm_pctile(mc, p):
    return {"percentile": p, "value": mc.get(f"p{p}_final_nw", 0.0)}

_acct_tax = {a.id: getattr(a, "tax_treatment", "other") for a in planner.scenario.accounts}

def _bucket_balances(balances):
    buckets = {"preTax": 0.0, "roth": 0.0, "taxable": 0.0, "taxExempt": 0.0, "other": 0.0}
    if not isinstance(balances, dict):
        return buckets
    for aid, val in balances.items():
        t = str(_acct_tax.get(aid, "other")).lower()
        amt = float(val or 0.0)
        if t in ("pre_tax", "pre-tax", "deferred"):
            buckets["preTax"] += amt
        elif t in ("roth", "tax_free", "tax-free"):
            buckets["roth"] += amt
        elif t in ("taxable",):
            buckets["taxable"] += amt
        elif t in ("tax_exempt", "tax-exempt", "exempt"):
            buckets["taxExempt"] += amt
        else:
            buckets["other"] += amt
    return buckets

def _sum_or_float(value):
    if isinstance(value, dict):
        return float(sum(float(v or 0.0) for v in value.values()))
    return float(value or 0.0)

def _num_dict(value):
    if not isinstance(value, dict):
        return {}
    return {str(k): float(v or 0.0) for k, v in value.items() if float(v or 0.0) != 0.0}

result = {
    "runMetadata": mc.get("run_metadata"),
    "outcomes": mc["outcomes"],
    "kpis": {
        "successRate": mc.get("success_rate", 0.0),
        "provisional": planner.input_readiness["provisional"],
        "accessAssessed": mc["outcomes"]["denominators"]["account_access"] > 0,
        "spendingCutFrequency": mc["spending_cut_frequency"],
        "medianYearsWithSpendingCuts": mc["median_years_with_spending_cuts"],
        "maximumSpendingCutFraction": mc["maximum_spending_cut_fraction"],
        **({"accessFailureRate": mc["access_failure_rate"],
            "portfolioDepletionRate": mc["portfolio_depletion_rate"]}
           if "access_failure_rate" in mc and planner.input_readiness["access_assessed"] and mc.get("withdrawal_access_policy") != "unrestricted" else {}),
        "medianFinalNetWorth": mc.get("median_final_nw", 0.0),
        "p10FinalNetWorth": mc.get("p10_final_nw", 0.0),
        "p90FinalNetWorth": mc.get("p90_final_nw", 0.0),
        "medianLifetimeTaxes": mc.get("median_taxes", 0.0),
        "outOfSavingsRate": mc.get("out_of_savings_rate", 0.0),
        "numSimulations": mc.get("num_simulations", 0),
    },
    "cashFlow": [
        {
            "year": r.get("year"),
            "primaryAge": r.get("primary_age"),
            "spouseAge": r.get("spouse_age"),
            "income": r.get("income", 0.0),
            "expenses": r.get("expenses", 0.0),
            "plannedExpenses": r.get("planned_expenses", 0.0),
            "spendingCut": r.get("spending_cut", 0.0),
            "investmentIncome": r.get("investment_income", 0.0),
            "fundingShortfall": r["funding_shortfall"],
            "fundingShortfallCauses": r["funding_shortfall_causes"],
            "adjustedSpendingMet": r["adjusted_spending_met"],
            "plannedSpendingMet": r["planned_spending_met"],
            "accountAccessMet": r["account_access_met"],
            "taxes": r.get("taxes", 0.0),
            "netWorth": r.get("net_worth", 0.0),
            "netCashFlow": r.get("net_cash_flow", 0.0),
            "accessibleSpendingBalance": r.get("accessible_spending_balance", 0.0),
            "restrictedSpendingBalance": r.get("restricted_spending_balance"),
            "accessShortfall": r.get("access_shortfall", 0.0),
            "balancesByTreatment": _bucket_balances(r.get("account_balances")),
            "withdrawalsByTreatment": _bucket_balances(r.get("withdrawals_by_account")),
            "contributionsByTreatment": _bucket_balances(r.get("contributions")),
            "totalAssets": float(r.get("total_assets", 0.0) or 0.0),
            "totalLiabilities": float(r.get("total_liabilities", 0.0) or 0.0),
            "withdrawals": _sum_or_float(r.get("withdrawals")),
            "contributions": _sum_or_float(r.get("contributions")),
            "incomeBySource": _num_dict(r.get("income_by_source")),
            "expensesByCategory": _num_dict(r.get("expenses_by_category")),
            "magiNominal": float(r.get("magi_nominal", 0.0) or 0.0),
            "ordinaryIncomeNominal": float(r.get("ordinary_income_nominal", 0.0) or 0.0),
            "qualifiedDividendsNominal": float(r.get("qualified_dividends_nominal", 0.0) or 0.0),
            "capitalGainsNominal": float(r.get("capital_gains_nominal", 0.0) or 0.0),
            "acaSubsidy": float(r.get("aca_subsidy", 0.0) or 0.0),
            "filingStatus": str(r.get("filing_status", "")),
            "estateTax": float(r.get("estate_tax", 0.0) or 0.0),
            "netWorthAfterEstate": r.get("net_worth_after_estate"),
            "federalTax": float(r.get("federal_tax", 0.0) or 0.0),
            "federalOrdinaryTax": float(r.get("federal_ordinary_tax", 0.0) or 0.0),
            "federalLtcgTax": float(r.get("federal_ltcg_tax", 0.0) or 0.0),
            "amtTax": float(r.get("amt_tax", 0.0) or 0.0),
            "niitTax": float(r.get("niit_tax", 0.0) or 0.0),
            "stateTax": float(r.get("state_tax", 0.0) or 0.0),
            "payrollTax": float(r.get("payroll_tax", 0.0) or 0.0),
            "effectiveTaxRate": float(r.get("effective_tax_rate", 0.0) or 0.0),
            "marginalFederalRate": float(r.get("marginal_federal_rate", 0.0) or 0.0),
            "rmdTotal": float(r.get("rmd_total", 0.0) or 0.0),
            "rmdByAccount": _num_dict(r.get("rmd_by_account")),
            "rothConversionsExecuted": float(r.get("roth_conversions_executed", 0.0) or 0.0),
            "rothConversionsByAccount": _num_dict(r.get("roth_conversions_by_account")),
            "irmaaSurcharge": float(r.get("irmaa_surcharge", 0.0) or 0.0),
            "irmaaMagiLookbackNominal": float(r.get("irmaa_magi_lookback_nominal", 0.0) or 0.0),
            "effectiveEquityPct": float(r.get("effective_equity_pct", 1.0) if r.get("effective_equity_pct") is not None else 1.0),
            "investmentGrowthByAccount": _num_dict(r.get("investment_growth_by_account")),
            "accountBalances": _num_dict(r.get("account_balances")),
            "debtBalancesNominal": _num_dict(r.get("debt_balances_nominal")),
            "hecmLoanBalancesNominal": _num_dict(r.get("hecm_loan_balances_nominal")),
            "activeState": str(r.get("active_state") or ""),
            "ltcExpenses": float(r.get("ltc_expenses", 0.0) or 0.0),
            "medicareBaseExpenses": float(r.get("medicare_base_expenses", 0.0) or 0.0),
            "inheritedRmdTotal": float(r.get("inherited_rmd_total", 0.0) or 0.0),
        }
        for r in project
    ],
    "mc": {
        "percentiles": [_norm_pctile(mc, p) for p in (10, 25, 50, 75, 90)],
        "method": mc.get("method", "gaussian"),
        # Per-age net-worth percentiles across all runs. The engine
        # returns a dict keyed by primary_age with p10/p25/p50/p75/p90
        # values; we re-shape to a sorted array for the fan chart.
        "yearlyPercentiles": [
            {"age": int(age), "p10": pct["p10"], "p25": pct["p25"],
             "p50": pct["p50"], "p75": pct["p75"], "p90": pct["p90"]}
            for age, pct in sorted(
                (mc.get("yearly_percentiles") or {}).items(),
                key=lambda kv: int(kv[0])
            )
        ],
    },
    "inputReadiness": planner.input_readiness,
    "warnings": [
        {"year": None, "category": "model", "message": message, "severity": "warning"}
        for message in dict.fromkeys(planner.model_warnings + mc.get("model_warnings", []) + [message for row in project for message in row.get("model_warnings", [])])
    ],
}
json.dumps(result)
`;
    const json = (await pyodide.runPythonAsync(code)) as string;
    const parsed = JSON.parse(json) as ParsedRunPayload;

    return {
      ...parsed,
      runtimeMs: Math.round(performance.now() - t0),
      generatedAt: Date.now(),
    };
  },

  async runProgressive(
    config: unknown,
    opts: RunOptions,
    onDeterministic: (partial: RunResult) => void,
  ): Promise<RunResult> {
    if (!pyodide) throw new Error("engine not bootstrapped; call bootstrap() first");
    const t0 = performance.now();

    pyodide.globals.set("MANTISSA_CONFIG_JSON", JSON.stringify(config));
    pyodide.globals.set("MANTISSA_SIMS", opts.simulations);
    pyodide.globals.set("MANTISSA_METHOD", opts.method);
    pyodide.globals.set("MANTISSA_SEED", opts.seed);
    pyodide.globals.set("MANTISSA_SCENARIO", opts.scenario ?? "mean");
    pyodide.globals.set("MANTISSA_STOCHASTIC", Boolean(opts.stochastic));

    const deterministicCode = `
import json
from retirement_planner import RetirementPlanner, MonteCarloEngine

_prog_scenario = str(MANTISSA_SCENARIO) if "MANTISSA_SCENARIO" in globals() else "mean"
_prog_stochastic = bool(MANTISSA_STOCHASTIC) if "MANTISSA_STOCHASTIC" in globals() else False
_progressive_planner = RetirementPlanner.from_json(MANTISSA_CONFIG_JSON)
_progressive_project = _progressive_planner.project_cash_flow(scenario_name=_prog_scenario)

_prog_acct_tax = {a.id: getattr(a, "tax_treatment", "other") for a in _progressive_planner.scenario.accounts}

def _prog_bucket_balances(balances):
    buckets = {"preTax": 0.0, "roth": 0.0, "taxable": 0.0, "taxExempt": 0.0, "other": 0.0}
    if not isinstance(balances, dict):
        return buckets
    for aid, val in balances.items():
        t = str(_prog_acct_tax.get(aid, "other")).lower()
        amt = float(val or 0.0)
        if t in ("pre_tax", "pre-tax", "deferred"):
            buckets["preTax"] += amt
        elif t in ("roth", "tax_free", "tax-free"):
            buckets["roth"] += amt
        elif t in ("taxable",):
            buckets["taxable"] += amt
        elif t in ("tax_exempt", "tax-exempt", "exempt"):
            buckets["taxExempt"] += amt
        else:
            buckets["other"] += amt
    return buckets

def _prog_sum_or_float(value):
    if isinstance(value, dict):
        return float(sum(float(v or 0.0) for v in value.values()))
    return float(value or 0.0)

def _prog_num_dict(value):
    if not isinstance(value, dict):
        return {}
    return {str(k): float(v or 0.0) for k, v in value.items() if float(v or 0.0) != 0.0}

_progressive_cash_flow = [
    {
        "year": r.get("year"),
        "primaryAge": r.get("primary_age"),
        "spouseAge": r.get("spouse_age"),
        "income": r.get("income", 0.0),
        "expenses": r.get("expenses", 0.0),
        "plannedExpenses": r.get("planned_expenses", 0.0),
        "spendingCut": r.get("spending_cut", 0.0),
        "investmentIncome": r.get("investment_income", 0.0),
        "fundingShortfall": r["funding_shortfall"],
        "fundingShortfallCauses": r["funding_shortfall_causes"],
        "adjustedSpendingMet": r["adjusted_spending_met"],
        "plannedSpendingMet": r["planned_spending_met"],
        "accountAccessMet": r["account_access_met"],
        "taxes": r.get("taxes", 0.0),
        "netWorth": r.get("net_worth", 0.0),
        "netCashFlow": r.get("net_cash_flow", 0.0),
        "accessibleSpendingBalance": r.get("accessible_spending_balance", 0.0),
        "restrictedSpendingBalance": r.get("restricted_spending_balance"),
        "accessShortfall": r.get("access_shortfall", 0.0),
        "balancesByTreatment": _prog_bucket_balances(r.get("account_balances")),
        "withdrawalsByTreatment": _prog_bucket_balances(r.get("withdrawals_by_account")),
        "contributionsByTreatment": _prog_bucket_balances(r.get("contributions")),
        "totalAssets": float(r.get("total_assets", 0.0) or 0.0),
        "totalLiabilities": float(r.get("total_liabilities", 0.0) or 0.0),
        "withdrawals": _prog_sum_or_float(r.get("withdrawals")),
        "contributions": _prog_sum_or_float(r.get("contributions")),
        "incomeBySource": _prog_num_dict(r.get("income_by_source")),
        "expensesByCategory": _prog_num_dict(r.get("expenses_by_category")),
        "magiNominal": float(r.get("magi_nominal", 0.0) or 0.0),
        "ordinaryIncomeNominal": float(r.get("ordinary_income_nominal", 0.0) or 0.0),
        "qualifiedDividendsNominal": float(r.get("qualified_dividends_nominal", 0.0) or 0.0),
        "capitalGainsNominal": float(r.get("capital_gains_nominal", 0.0) or 0.0),
        "acaSubsidy": float(r.get("aca_subsidy", 0.0) or 0.0),
        "filingStatus": str(r.get("filing_status", "")),
        "estateTax": float(r.get("estate_tax", 0.0) or 0.0),
        "netWorthAfterEstate": r.get("net_worth_after_estate"),
        "federalTax": float(r.get("federal_tax", 0.0) or 0.0),
        "federalOrdinaryTax": float(r.get("federal_ordinary_tax", 0.0) or 0.0),
        "federalLtcgTax": float(r.get("federal_ltcg_tax", 0.0) or 0.0),
        "amtTax": float(r.get("amt_tax", 0.0) or 0.0),
        "niitTax": float(r.get("niit_tax", 0.0) or 0.0),
        "stateTax": float(r.get("state_tax", 0.0) or 0.0),
        "payrollTax": float(r.get("payroll_tax", 0.0) or 0.0),
        "effectiveTaxRate": float(r.get("effective_tax_rate", 0.0) or 0.0),
        "marginalFederalRate": float(r.get("marginal_federal_rate", 0.0) or 0.0),
        "rmdTotal": float(r.get("rmd_total", 0.0) or 0.0),
        "rmdByAccount": _prog_num_dict(r.get("rmd_by_account")),
        "rothConversionsExecuted": float(r.get("roth_conversions_executed", 0.0) or 0.0),
        "rothConversionsByAccount": _prog_num_dict(r.get("roth_conversions_by_account")),
        "irmaaSurcharge": float(r.get("irmaa_surcharge", 0.0) or 0.0),
        "irmaaMagiLookbackNominal": float(r.get("irmaa_magi_lookback_nominal", 0.0) or 0.0),
        "effectiveEquityPct": float(r.get("effective_equity_pct", 1.0) if r.get("effective_equity_pct") is not None else 1.0),
        "investmentGrowthByAccount": _prog_num_dict(r.get("investment_growth_by_account")),
        "accountBalances": _prog_num_dict(r.get("account_balances")),
        "debtBalancesNominal": _prog_num_dict(r.get("debt_balances_nominal")),
        "hecmLoanBalancesNominal": _prog_num_dict(r.get("hecm_loan_balances_nominal")),
        "activeState": str(r.get("active_state") or ""),
        "ltcExpenses": float(r.get("ltc_expenses", 0.0) or 0.0),
        "medicareBaseExpenses": float(r.get("medicare_base_expenses", 0.0) or 0.0),
        "inheritedRmdTotal": float(r.get("inherited_rmd_total", 0.0) or 0.0),
    }
    for r in _progressive_project
]

_partial_result = {
    "mcPending": True,
    "kpis": {
        "successRate": 0.0,
        "provisional": _progressive_planner.input_readiness["provisional"],
        "accessAssessed": bool(_progressive_planner.input_readiness["access_assessed"]),
        "medianFinalNetWorth": 0.0,
        "p10FinalNetWorth": 0.0,
        "p90FinalNetWorth": 0.0,
        "medianLifetimeTaxes": 0.0,
        "outOfSavingsRate": 0.0,
        "numSimulations": 0,
    },
    "cashFlow": _progressive_cash_flow,
    "mc": {
        "percentiles": [],
        "method": str(MANTISSA_METHOD),
        "yearlyPercentiles": [],
    },
    "inputReadiness": _progressive_planner.input_readiness,
    "warnings": [
        {"year": None, "category": "model", "message": message, "severity": "warning"}
        for message in dict.fromkeys(_progressive_planner.model_warnings + [message for row in _progressive_project for message in row.get("model_warnings", [])])
    ],
}
json.dumps(_partial_result)
`;

    const partialJson = (await pyodide.runPythonAsync(deterministicCode)) as string;
    const parsedPartial = JSON.parse(partialJson) as ParsedRunPayload;
    onDeterministic({
      ...parsedPartial,
      runtimeMs: Math.round(performance.now() - t0),
      generatedAt: Date.now(),
    });

    const mcContinueCode = `
try:
    _mc = MonteCarloEngine(_progressive_planner).run(
        num_simulations=int(MANTISSA_SIMS),
        scenario=_prog_scenario,
        method=str(MANTISSA_METHOD),
        seed=int(MANTISSA_SEED),
        stress_level=_progressive_planner.stress_level,
        stochastic=_prog_stochastic,
    )

    def _prog_norm_pctile(mc, p):
        return {"percentile": p, "value": mc.get(f"p{p}_final_nw", 0.0)}

    _full_result = {
        "runMetadata": _mc.get("run_metadata"),
        "outcomes": _mc["outcomes"],
        "kpis": {
            "successRate": _mc.get("success_rate", 0.0),
            "provisional": _progressive_planner.input_readiness["provisional"],
            "accessAssessed": _mc["outcomes"]["denominators"]["account_access"] > 0,
            "spendingCutFrequency": _mc["spending_cut_frequency"],
            "medianYearsWithSpendingCuts": _mc["median_years_with_spending_cuts"],
            "maximumSpendingCutFraction": _mc["maximum_spending_cut_fraction"],
            **({"accessFailureRate": _mc["access_failure_rate"],
                "portfolioDepletionRate": _mc["portfolio_depletion_rate"]}
               if "access_failure_rate" in _mc and _progressive_planner.input_readiness["access_assessed"] and _mc.get("withdrawal_access_policy") != "unrestricted" else {}),
            "medianFinalNetWorth": _mc.get("median_final_nw", 0.0),
            "p10FinalNetWorth": _mc.get("p10_final_nw", 0.0),
            "p90FinalNetWorth": _mc.get("p90_final_nw", 0.0),
            "medianLifetimeTaxes": _mc.get("median_taxes", 0.0),
            "outOfSavingsRate": _mc.get("out_of_savings_rate", 0.0),
            "numSimulations": _mc.get("num_simulations", 0),
        },
        "cashFlow": _progressive_cash_flow,
        "mc": {
            "percentiles": [_prog_norm_pctile(_mc, p) for p in (10, 25, 50, 75, 90)],
            "method": _mc.get("method", "gaussian"),
            "yearlyPercentiles": [
                {"age": int(age), "p10": pct["p10"], "p25": pct["p25"],
                 "p50": pct["p50"], "p75": pct["p75"], "p90": pct["p90"]}
                for age, pct in sorted(
                    (_mc.get("yearly_percentiles") or {}).items(),
                    key=lambda kv: int(kv[0])
                )
            ],
        },
        "inputReadiness": _progressive_planner.input_readiness,
        "warnings": [
            {"year": None, "category": "model", "message": message, "severity": "warning"}
            for message in dict.fromkeys(_progressive_planner.model_warnings + _mc.get("model_warnings", []) + [message for row in _progressive_project for message in row.get("model_warnings", [])])
        ],
    }
    _full_json = json.dumps(_full_result)
finally:
    for _k in (
        "_progressive_planner", "_progressive_project", "_progressive_cash_flow",
        "_partial_result", "_mc", "_full_result",
        "_prog_scenario", "_prog_stochastic", "_prog_acct_tax",
    ):
        globals().pop(_k, None)
_full_json
`;

    const fullJson = (await pyodide.runPythonAsync(mcContinueCode)) as string;
    const parsedFull = JSON.parse(fullJson) as ParsedRunPayload;

    return {
      ...parsedFull,
      runtimeMs: Math.round(performance.now() - t0),
      generatedAt: Date.now(),
    };
  },

  async callRpc<T = unknown>(
    method: EngineRpcMethod,
    config: unknown,
    params: unknown = {},
  ): Promise<T> {
    if (!pyodide) throw new Error("engine not bootstrapped; call bootstrap() first");
    pyodide.globals.set("MANTISSA_CONFIG_JSON", JSON.stringify(config));
    pyodide.globals.set("MANTISSA_RPC_METHOD", method);
    pyodide.globals.set("MANTISSA_RPC_PARAMS_JSON", JSON.stringify(params ?? {}));

    const rpcCode = `
import json
from retirement_planner import RetirementPlanner

try:
    _rpc_planner = RetirementPlanner.from_json(MANTISSA_CONFIG_JSON)
    _rpc_method = str(MANTISSA_RPC_METHOD)
    _rpc_params = json.loads(MANTISSA_RPC_PARAMS_JSON) if "MANTISSA_RPC_PARAMS_JSON" in globals() else {}
    if not isinstance(_rpc_params, dict):
        _rpc_params = {}

    if _rpc_method == "optimize_roth_conversions":
        from retirement_planner.roth_explorer import optimize_roth_conversions
        _rpc_res = optimize_roth_conversions(_rpc_planner, **_rpc_params)
    elif _rpc_method == "compute_spending_guardrails":
        from retirement_planner.guardrails import compute_spending_guardrails
        _rpc_res = compute_spending_guardrails(_rpc_planner, **_rpc_params)
    elif _rpc_method == "run_market_risk_stress":
        from retirement_planner.market_risk import run_market_risk_stress
        _rpc_res = run_market_risk_stress(_rpc_planner, **_rpc_params)
    elif _rpc_method == "solve_plan_goal":
        from retirement_planner.solver_api import solve_plan_goal
        _rpc_res = solve_plan_goal(_rpc_planner, **_rpc_params)
    elif _rpc_method == "compare_ss_strategies":
        from retirement_planner.ss_explorer import compare_ss_strategies
        _rpc_res = compare_ss_strategies(_rpc_planner, **_rpc_params)
    elif _rpc_method == "debt_payoff_compare":
        from retirement_planner.debt_payoff import debt_payoff_compare
        _debts = list(getattr(_rpc_planner.scenario, "debts", []) or [])
        _debt_ids = _rpc_params.get("debt_ids")
        if isinstance(_debt_ids, list):
            _allowed = set(str(x) for x in _debt_ids)
            _debts = [d for d in _debts if getattr(d, "id", None) in _allowed]
        _mortgages = list(getattr(_rpc_planner.scenario, "mortgages", []) or [])
        _rpc_res = debt_payoff_compare(
            debts=_debts,
            mortgages=_mortgages,
            extra_monthly=float(_rpc_params.get("extra_monthly", 0.0) or 0.0),
            include_mortgages=bool(_rpc_params.get("include_mortgages", False)),
            start_year=(
                _rpc_params.get("start_year")
                if _rpc_params.get("start_year") is not None
                else _rpc_planner.start_year
            ),
        )
    elif _rpc_method == "analyze_holdings":
        from retirement_planner.holdings import analyze_holdings
        _holdings = _rpc_params.get("holdings") or []
        _target_eq = _rpc_params.get("target_equity_pct")
        _rpc_res = analyze_holdings(
            holdings=_holdings,
            accounts=list(getattr(_rpc_planner.scenario, "accounts", []) or []),
            target_equity_pct=_target_eq,
        )
    else:
        raise ValueError(f"Unknown RPC method: {_rpc_method}")
    _rpc_json = json.dumps(_rpc_res)
finally:
    for _k in (
        "_rpc_planner", "_rpc_method", "_rpc_params", "_rpc_res",
        "_debts", "_debt_ids", "_allowed", "_mortgages", "_holdings", "_target_eq",
    ):
        globals().pop(_k, None)
_rpc_json
`;
    const resultJson = (await pyodide.runPythonAsync(rpcCode)) as string;
    return JSON.parse(resultJson) as T;
  },
};

export interface McPrepareResult {
  effectiveSeed: number;
  method: RunOptions["method"];
  scenario: string;
  numSimulations: number;
  stochastic: boolean;
  returnVolatility: number;
  stressLevel: number;
  shocks: number[][][] | null;
  historicalStartIndices: number[] | null;
  deathAges: number[] | null;
  ltcEvents: LtcEventDraw[][] | null;
  cashFlow: RunResult["cashFlow"];
  warnings: Warning[];
  inputReadiness: RunResult["inputReadiness"];
  plannerWarnings?: string[];
  projectWarnings?: string[];
}

export interface McChunkSpec {
  count: number;
  scenario: string;
  returnVolatility: number;
  method: RunOptions["method"];
  stressLevel: number;
  stochastic: boolean;
  shocksChunk: number[][][] | null;
  historicalStartIndices: number[] | null;
  deathAges: number[] | null;
  ltcEventsChunk: LtcEventDraw[][] | null;
}

export interface McAggregateSpec {
  results: unknown[];
  effectiveSeed: number;
  method: RunOptions["method"];
  scenario: string;
  numSimulations: number;
  stochastic: boolean;
  returnVolatility: number;
  stressLevel: number;
  historicalStartIndices: number[] | null;
  cashFlow: RunResult["cashFlow"];
  inputReadiness: RunResult["inputReadiness"];
  plannerWarnings?: string[];
  projectWarnings?: string[];
  warnings?: Warning[];
  startedAt?: number;
}

const PYTHON_SHARED_HELPERS = `
import json
from retirement_planner import RetirementPlanner, MonteCarloEngine

def _pool_get_planner(config_json):
    if globals().get("_cached_planner_json") != config_json or globals().get("_cached_planner") is None:
        globals()["_cached_planner"] = RetirementPlanner.from_json(config_json)
        globals()["_cached_planner_json"] = config_json
    return globals()["_cached_planner"]

def _pool_bucket_balances(balances, acct_tax):
    buckets = {"preTax": 0.0, "roth": 0.0, "taxable": 0.0, "taxExempt": 0.0, "other": 0.0}
    if not isinstance(balances, dict):
        return buckets
    for aid, val in balances.items():
        t = str(acct_tax.get(aid, "other")).lower()
        amt = float(val or 0.0)
        if t in ("pre_tax", "pre-tax", "deferred"):
            buckets["preTax"] += amt
        elif t in ("roth", "tax_free", "tax-free"):
            buckets["roth"] += amt
        elif t in ("taxable",):
            buckets["taxable"] += amt
        elif t in ("tax_exempt", "tax-exempt", "exempt"):
            buckets["taxExempt"] += amt
        else:
            buckets["other"] += amt
    return buckets

def _pool_sum_or_float(value):
    if isinstance(value, dict):
        return float(sum(float(v or 0.0) for v in value.values()))
    return float(value or 0.0)

def _pool_num_dict(value):
    if not isinstance(value, dict):
        return {}
    return {str(k): float(v or 0.0) for k, v in value.items() if float(v or 0.0) != 0.0}

def _pool_format_cash_flow(planner, project):
    acct_tax = {a.id: getattr(a, "tax_treatment", "other") for a in planner.scenario.accounts}
    return [
        {
            "year": r.get("year"),
            "primaryAge": r.get("primary_age"),
            "spouseAge": r.get("spouse_age"),
            "income": r.get("income", 0.0),
            "expenses": r.get("expenses", 0.0),
            "plannedExpenses": r.get("planned_expenses", 0.0),
            "spendingCut": r.get("spending_cut", 0.0),
            "investmentIncome": r.get("investment_income", 0.0),
            "fundingShortfall": r["funding_shortfall"],
            "fundingShortfallCauses": r["funding_shortfall_causes"],
            "adjustedSpendingMet": r["adjusted_spending_met"],
            "plannedSpendingMet": r["planned_spending_met"],
            "accountAccessMet": r["account_access_met"],
            "taxes": r.get("taxes", 0.0),
            "netWorth": r.get("net_worth", 0.0),
            "netCashFlow": r.get("net_cash_flow", 0.0),
            "accessibleSpendingBalance": r.get("accessible_spending_balance", 0.0),
            "restrictedSpendingBalance": r.get("restricted_spending_balance"),
            "accessShortfall": r.get("access_shortfall", 0.0),
            "balancesByTreatment": _pool_bucket_balances(r.get("account_balances"), acct_tax),
            "withdrawalsByTreatment": _pool_bucket_balances(r.get("withdrawals_by_account"), acct_tax),
            "contributionsByTreatment": _pool_bucket_balances(r.get("contributions"), acct_tax),
            "totalAssets": float(r.get("total_assets", 0.0) or 0.0),
            "totalLiabilities": float(r.get("total_liabilities", 0.0) or 0.0),
            "withdrawals": _pool_sum_or_float(r.get("withdrawals")),
            "contributions": _pool_sum_or_float(r.get("contributions")),
            "incomeBySource": _pool_num_dict(r.get("income_by_source")),
            "expensesByCategory": _pool_num_dict(r.get("expenses_by_category")),
            "magiNominal": float(r.get("magi_nominal", 0.0) or 0.0),
            "ordinaryIncomeNominal": float(r.get("ordinary_income_nominal", 0.0) or 0.0),
            "qualifiedDividendsNominal": float(r.get("qualified_dividends_nominal", 0.0) or 0.0),
            "capitalGainsNominal": float(r.get("capital_gains_nominal", 0.0) or 0.0),
            "acaSubsidy": float(r.get("aca_subsidy", 0.0) or 0.0),
            "filingStatus": str(r.get("filing_status", "")),
            "estateTax": float(r.get("estate_tax", 0.0) or 0.0),
            "netWorthAfterEstate": r.get("net_worth_after_estate"),
            "federalTax": float(r.get("federal_tax", 0.0) or 0.0),
            "federalOrdinaryTax": float(r.get("federal_ordinary_tax", 0.0) or 0.0),
            "federalLtcgTax": float(r.get("federal_ltcg_tax", 0.0) or 0.0),
            "amtTax": float(r.get("amt_tax", 0.0) or 0.0),
            "niitTax": float(r.get("niit_tax", 0.0) or 0.0),
            "stateTax": float(r.get("state_tax", 0.0) or 0.0),
            "payrollTax": float(r.get("payroll_tax", 0.0) or 0.0),
            "effectiveTaxRate": float(r.get("effective_tax_rate", 0.0) or 0.0),
            "marginalFederalRate": float(r.get("marginal_federal_rate", 0.0) or 0.0),
            "rmdTotal": float(r.get("rmd_total", 0.0) or 0.0),
            "rmdByAccount": _pool_num_dict(r.get("rmd_by_account")),
            "rothConversionsExecuted": float(r.get("roth_conversions_executed", 0.0) or 0.0),
            "rothConversionsByAccount": _pool_num_dict(r.get("roth_conversions_by_account")),
            "irmaaSurcharge": float(r.get("irmaa_surcharge", 0.0) or 0.0),
            "irmaaMagiLookbackNominal": float(r.get("irmaa_magi_lookback_nominal", 0.0) or 0.0),
            "effectiveEquityPct": float(r.get("effective_equity_pct", 1.0) if r.get("effective_equity_pct") is not None else 1.0),
            "investmentGrowthByAccount": _pool_num_dict(r.get("investment_growth_by_account")),
            "accountBalances": _pool_num_dict(r.get("account_balances")),
            "debtBalancesNominal": _pool_num_dict(r.get("debt_balances_nominal")),
            "hecmLoanBalancesNominal": _pool_num_dict(r.get("hecm_loan_balances_nominal")),
            "activeState": str(r.get("active_state") or ""),
            "ltcExpenses": float(r.get("ltc_expenses", 0.0) or 0.0),
            "medicareBaseExpenses": float(r.get("medicare_base_expenses", 0.0) or 0.0),
            "inheritedRmdTotal": float(r.get("inherited_rmd_total", 0.0) or 0.0),
        }
        for r in project
    ]
`;

const prepareDeterministicCode = `
${PYTHON_SHARED_HELPERS}
try:
    _prep_scenario = str(MANTISSA_SCENARIO) if "MANTISSA_SCENARIO" in globals() else "mean"
    _planner = _pool_get_planner(MANTISSA_CONFIG_JSON)
    _project = _planner.project_cash_flow(scenario_name=_prep_scenario)
    _prep_cash_flow = _pool_format_cash_flow(_planner, _project)
    _prep_planner_warnings = list(_planner.model_warnings)
    _prep_project_warnings = [message for row in _project for message in row.get("model_warnings", [])]
    _prep_det_warnings = [
        {"year": None, "category": "model", "message": message, "severity": "warning"}
        for message in dict.fromkeys(_prep_planner_warnings + _prep_project_warnings)
    ]
    _prep_config_json = MANTISSA_CONFIG_JSON
    _prep_cached_scenario = _prep_scenario
    _partial = {
        "mcPending": True,
        "kpis": {
            "successRate": 0.0,
            "provisional": _planner.input_readiness["provisional"],
            "accessAssessed": bool(_planner.input_readiness["access_assessed"]),
            "medianFinalNetWorth": 0.0,
            "p10FinalNetWorth": 0.0,
            "p90FinalNetWorth": 0.0,
            "medianLifetimeTaxes": 0.0,
            "outOfSavingsRate": 0.0,
            "numSimulations": 0,
        },
        "cashFlow": _prep_cash_flow,
        "mc": {
            "percentiles": [],
            "method": str(MANTISSA_METHOD),
            "yearlyPercentiles": [],
        },
        "inputReadiness": _planner.input_readiness,
        "warnings": _prep_det_warnings,
    }
    _partial_json = json.dumps(_partial)
except Exception:
    for _k in ("_prep_cash_flow", "_prep_planner_warnings", "_prep_project_warnings", "_prep_det_warnings", "_prep_config_json", "_prep_cached_scenario", "_project", "_partial"):
        globals().pop(_k, None)
    raise
_partial_json
`;

const prepareCode = `
${PYTHON_SHARED_HELPERS}
try:
    _prep_scenario = str(MANTISSA_SCENARIO) if "MANTISSA_SCENARIO" in globals() else "mean"
    _prep_stochastic = bool(MANTISSA_STOCHASTIC) if "MANTISSA_STOCHASTIC" in globals() else False
    _planner = _pool_get_planner(MANTISSA_CONFIG_JSON)
    if (
        globals().get("_prep_config_json") == MANTISSA_CONFIG_JSON
        and globals().get("_prep_cached_scenario") == _prep_scenario
        and "_prep_cash_flow" in globals()
    ):
        _cash_flow = _prep_cash_flow
        _planner_warnings = _prep_planner_warnings
        _project_warnings = _prep_project_warnings
        _det_warnings = _prep_det_warnings
    else:
        _project = _planner.project_cash_flow(scenario_name=_prep_scenario)
        _cash_flow = _pool_format_cash_flow(_planner, _project)
        _planner_warnings = list(_planner.model_warnings)
        _project_warnings = [message for row in _project for message in row.get("model_warnings", [])]
        _det_warnings = [
            {"year": None, "category": "model", "message": message, "severity": "warning"}
            for message in dict.fromkeys(_planner_warnings + _project_warnings)
        ]

    _prepared = MonteCarloEngine(_planner).prepare_run(
        num_simulations=int(MANTISSA_SIMS),
        scenario=_prep_scenario,
        method=str(MANTISSA_METHOD),
        seed=int(MANTISSA_SEED),
        stress_level=_planner.stress_level,
        stochastic=_prep_stochastic,
    )
    _raw_shocks = _prepared.get("shocks")
    if _raw_shocks is None:
        _shocks_json = None
    elif isinstance(_raw_shocks, list):
        _shocks_json = [s.tolist() if hasattr(s, "tolist") else s for s in _raw_shocks]
    else:
        _shocks_json = _raw_shocks.tolist()

    _payload = {
        "effectiveSeed": int(_prepared["effective_seed"]),
        "method": str(_prepared["method"]),
        "scenario": str(_prepared["scenario"]),
        "numSimulations": int(_prepared["num_simulations"]),
        "stochastic": bool(_prepared["stochastic"]),
        "returnVolatility": float(_prepared["return_volatility"]),
        "stressLevel": float(_prepared["stress_level"]),
        "shocks": _shocks_json,
        "historicalStartIndices": _prepared.get("historical_start_indices"),
        "deathAges": _prepared.get("death_ages"),
        "ltcEvents": _prepared.get("ltc_events"),
        "cashFlow": _cash_flow,
        "warnings": _det_warnings,
        "inputReadiness": _planner.input_readiness,
        "plannerWarnings": _planner_warnings,
        "projectWarnings": _project_warnings,
    }
    _prepare_json = json.dumps(_payload)
finally:
    for _k in (
        "_prep_cash_flow", "_prep_planner_warnings", "_prep_project_warnings",
        "_prep_det_warnings", "_prep_config_json", "_prep_cached_scenario",
        "_prep_scenario", "_prep_stochastic", "_project", "_partial",
        "_cash_flow", "_planner_warnings", "_project_warnings", "_det_warnings",
        "_prepared", "_raw_shocks", "_shocks_json", "_payload",
    ):
        globals().pop(_k, None)
_prepare_json
`;

const chunkCode = `
${PYTHON_SHARED_HELPERS}
try:
    _planner = _pool_get_planner(MANTISSA_CONFIG_JSON)
    _spec = json.loads(MANTISSA_CHUNK_JSON)
    _ltc_chunk = _spec.get("ltcEventsChunk")
    _chunk_results = MonteCarloEngine(_planner).run_chunk(
        int(_spec["count"]),
        scenario=str(_spec["scenario"]),
        return_volatility=float(_spec["returnVolatility"]),
        method=str(_spec["method"]),
        stress_level=float(_spec["stressLevel"]),
        stochastic=bool(_spec["stochastic"]),
        shocks_chunk=_spec.get("shocksChunk"),
        historical_start_indices=_spec.get("historicalStartIndices"),
        death_ages=_spec.get("deathAges"),
        **({"ltc_events": _ltc_chunk} if _ltc_chunk is not None else {}),
    )
    _chunk_json = json.dumps(_chunk_results)
finally:
    for _k in ("_spec", "_ltc_chunk", "_chunk_results"):
        globals().pop(_k, None)
_chunk_json
`;

const aggregateCode = `
${PYTHON_SHARED_HELPERS}
try:
    _planner = _pool_get_planner(MANTISSA_CONFIG_JSON)
    _agg = json.loads(MANTISSA_AGGREGATE_JSON)
    _mc = MonteCarloEngine(_planner).aggregate_results(
        _agg["results"],
        effective_seed=int(_agg["effectiveSeed"]),
        method=str(_agg["method"]),
        scenario=str(_agg["scenario"]),
        num_simulations=int(_agg["numSimulations"]),
        stochastic=bool(_agg["stochastic"]),
        return_volatility=float(_agg["returnVolatility"]),
        stress_level=float(_agg["stressLevel"]),
        historical_start_indices=_agg.get("historicalStartIndices"),
    )

    def _agg_norm_pctile(mc_data, p):
        return {"percentile": p, "value": mc_data.get(f"p{p}_final_nw", 0.0)}

    _input_readiness = _agg.get("inputReadiness") or _planner.input_readiness
    _planner_warnings = _agg.get("plannerWarnings")
    if _planner_warnings is None:
        _planner_warnings = _planner.model_warnings
    _project_warnings = _agg.get("projectWarnings")
    if _project_warnings is None:
        _project_warnings = [
            w.get("message", "")
            for w in (_agg.get("warnings") or [])
            if isinstance(w, dict) and w.get("message")
        ]

    _result = {
        "runMetadata": _mc.get("run_metadata"),
        "outcomes": _mc["outcomes"],
        "kpis": {
            "successRate": _mc.get("success_rate", 0.0),
            "provisional": _input_readiness["provisional"],
            "accessAssessed": _mc["outcomes"]["denominators"]["account_access"] > 0,
            "spendingCutFrequency": _mc["spending_cut_frequency"],
            "medianYearsWithSpendingCuts": _mc["median_years_with_spending_cuts"],
            "maximumSpendingCutFraction": _mc["maximum_spending_cut_fraction"],
            **(
                {
                    "accessFailureRate": _mc["access_failure_rate"],
                    "portfolioDepletionRate": _mc["portfolio_depletion_rate"],
                }
                if "access_failure_rate" in _mc
                and _input_readiness["access_assessed"]
                and _mc.get("withdrawal_access_policy") != "unrestricted"
                else {}
            ),
            "medianFinalNetWorth": _mc.get("median_final_nw", 0.0),
            "p10FinalNetWorth": _mc.get("p10_final_nw", 0.0),
            "p90FinalNetWorth": _mc.get("p90_final_nw", 0.0),
            "medianLifetimeTaxes": _mc.get("median_taxes", 0.0),
            "outOfSavingsRate": _mc.get("out_of_savings_rate", 0.0),
            "numSimulations": _mc.get("num_simulations", 0),
        },
        "cashFlow": _agg["cashFlow"],
        "mc": {
            "percentiles": [_agg_norm_pctile(_mc, p) for p in (10, 25, 50, 75, 90)],
            "method": _mc.get("method", "gaussian"),
            "yearlyPercentiles": [
                {
                    "age": int(age),
                    "p10": pct["p10"],
                    "p25": pct["p25"],
                    "p50": pct["p50"],
                    "p75": pct["p75"],
                    "p90": pct["p90"],
                }
                for age, pct in sorted(
                    (_mc.get("yearly_percentiles") or {}).items(),
                    key=lambda kv: int(kv[0]),
                )
            ],
        },
        "inputReadiness": _input_readiness,
        "warnings": [
            {"year": None, "category": "model", "message": message, "severity": "warning"}
            for message in dict.fromkeys(
                list(_planner_warnings) + list(_mc.get("model_warnings", [])) + list(_project_warnings)
            )
        ],
    }
    _agg_json = json.dumps(_result)
finally:
    for _k in ("_agg", "_mc", "_input_readiness", "_planner_warnings", "_project_warnings", "_result"):
        globals().pop(_k, None)
_agg_json
`;

export const pyodidePool = {
  async prepare(
    config: unknown,
    opts: RunOptions,
    progressive = false,
    onDeterministic?: (partial: RunResult) => void,
  ): Promise<McPrepareResult> {
    if (!pyodide) throw new Error("engine not bootstrapped; call bootstrap() first");
    const t0 = performance.now();

    pyodide.globals.set("MANTISSA_CONFIG_JSON", JSON.stringify(config));
    pyodide.globals.set("MANTISSA_SIMS", opts.simulations);
    pyodide.globals.set("MANTISSA_METHOD", opts.method);
    pyodide.globals.set("MANTISSA_SEED", opts.seed);
    pyodide.globals.set("MANTISSA_SCENARIO", opts.scenario ?? "mean");
    pyodide.globals.set("MANTISSA_STOCHASTIC", Boolean(opts.stochastic));

    if (progressive && onDeterministic) {
      const partialJson = (await pyodide.runPythonAsync(prepareDeterministicCode)) as string;
      const parsedPartial = JSON.parse(partialJson) as ParsedRunPayload;
      onDeterministic({
        ...parsedPartial,
        runtimeMs: Math.round(performance.now() - t0),
        generatedAt: Date.now(),
      });
    }

    const prepareJson = (await pyodide.runPythonAsync(prepareCode)) as string;
    return JSON.parse(prepareJson) as McPrepareResult;
  },

  async runChunk(config: unknown, chunkSpec: McChunkSpec): Promise<unknown[]> {
    if (!pyodide) throw new Error("engine not bootstrapped; call bootstrap() first");
    pyodide.globals.set("MANTISSA_CONFIG_JSON", JSON.stringify(config));
    pyodide.globals.set("MANTISSA_CHUNK_JSON", JSON.stringify(chunkSpec));
    const chunkJson = (await pyodide.runPythonAsync(chunkCode)) as string;
    return JSON.parse(chunkJson) as unknown[];
  },

  async aggregate(config: unknown, aggSpec: McAggregateSpec): Promise<RunResult> {
    if (!pyodide) throw new Error("engine not bootstrapped; call bootstrap() first");
    const t0 = performance.now();
    pyodide.globals.set("MANTISSA_CONFIG_JSON", JSON.stringify(config));
    pyodide.globals.set("MANTISSA_AGGREGATE_JSON", JSON.stringify(aggSpec));
    const aggJson = (await pyodide.runPythonAsync(aggregateCode)) as string;
    const parsed = JSON.parse(aggJson) as ParsedRunPayload;
    return {
      ...parsed,
      runtimeMs:
        typeof aggSpec.startedAt === "number"
          ? Math.max(0, Math.round(Date.now() - aggSpec.startedAt))
          : Math.round(performance.now() - t0),
      generatedAt: Date.now(),
    };
  },
};
