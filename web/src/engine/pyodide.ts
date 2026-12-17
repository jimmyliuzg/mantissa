/**
 * Pyodide implementation of the engine seam.
 *
 * Boot sequence (one-time, on first call to `bootstrap()`):
 *   1. Load Pyodide from CDN (or self-hosted under /vendor/pyodide/).
 *   2. Load numpy from Pyodide's package index.
 *   3. Install click + tabulate via micropip.
 *   4. Install the mantissa wheel from `MANTISSA_WHEEL_URL` (default:
 *      `<base>/vendor/mantissa-<version>-py3-none-any.whl`).
 *
 * Per-run path:
 *   1. Serialize config to JSON, write to Pyodide's /tmp.
 *   2. Call RetirementPlanner.from_config + MonteCarloEngine.run.
 *   3. Return a normalized RunResult.
 *
 * Privacy: no network calls beyond the initial Pyodide + wheel load.
 * No data ever leaves the browser. Run results live only in JS memory.
 */

import type { Engine, Kpis, McResult, RunOptions, RunResult, Warning } from "./types";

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
    toPy(obj: unknown): unknown;
    pyimport(name: string): { install: (target: string) => Promise<void> };
    FS: { writeFile(p: string, data: Uint8Array): void };
    loadPackage(names: string[]): Promise<void>;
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
    if (!scope.importScripts) throw new Error("Python worker could not load its runtime");
    scope.importScripts(`${PYODIDE_CDN}pyodide.js`);
    return;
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

      // numpy ships with Pyodide; the rest comes from micropip.
      await runtime.loadPackage(["numpy", "micropip"]);
      const micropip = runtime.pyimport("micropip");
      for (const pkg of ["click", "tabulate"]) {
        await micropip.install(pkg);
      }

      // Mantissa wheel is served as a static asset alongside the app.
      await micropip.install(wheelUrl());

      // Smoke test — surface import errors early with a useful message.
      await runtime.runPythonAsync(
        "import retirement_planner; from retirement_planner import RetirementPlanner, MonteCarloEngine",
      );
      pyodide = runtime;
    })().catch((error: unknown) => {
      bootstrapPromise = null;
      throw error;
    });
    return bootstrapPromise;
  },

  async run(config: unknown, opts: RunOptions): Promise<RunResult> {
    if (!pyodide) throw new Error("engine not bootstrapped; call bootstrap() first");
    const t0 = performance.now();

    pyodide.globals.set("MANTISSA_CONFIG", pyodide.toPy(config));
    pyodide.globals.set("MANTISSA_SIMS", opts.simulations);
    pyodide.globals.set("MANTISSA_METHOD", opts.method);
    pyodide.globals.set("MANTISSA_SEED", opts.seed);

    const code = `
import json, tempfile, os
from retirement_planner import RetirementPlanner, MonteCarloEngine

cfg = MANTISSA_CONFIG.to_py() if hasattr(MANTISSA_CONFIG, "to_py") else dict(MANTISSA_CONFIG)
fd, path = tempfile.mkstemp(suffix=".json"); os.close(fd)
with open(path, "w") as f:
    json.dump(cfg, f, default=str)

try:
    planner = RetirementPlanner.from_config(path)
finally:
    os.unlink(path)
project = planner.project_cash_flow()
mc = MonteCarloEngine(planner).run(
    num_simulations=int(MANTISSA_SIMS),
    method=str(MANTISSA_METHOD),
    seed=int(MANTISSA_SEED),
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
    const parsed = JSON.parse(json) as Omit<RunResult, "runtimeMs" | "generatedAt"> & {
      kpis: Kpis;
      mc: McResult;
      warnings: Warning[];
    };

    return {
      ...parsed,
      runtimeMs: Math.round(performance.now() - t0),
      generatedAt: Date.now(),
    };
  },
};
