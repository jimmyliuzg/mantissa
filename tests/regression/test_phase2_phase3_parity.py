"""Web-CLI numerical parity and minimal-environment wheel smoke tests for Phase 2 & 3."""
from __future__ import annotations

import ast
import importlib.util
import json
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path
from typing import Any, Dict, List

import pytest
from click.testing import CliRunner

from retirement_planner import MonteCarloEngine, RetirementPlanner
from retirement_planner.cli import main
from retirement_planner.holdings import parse_holdings_csv
from retirement_planner.ss_explorer import compare_ss_strategies

_REPO_ROOT = Path(__file__).resolve().parents[2]
_PYODIDE_TS = _REPO_ROOT / "web/src/engine/pyodide.ts"
_WHEEL_PATH = _REPO_ROOT / "web/public/vendor/mantissa-0.2.0-py3-none-any.whl"


def _extract_ts_template(source: str, const_name: str, shared_helpers: str | None = None) -> str:
    marker = f"const {const_name} = `"
    assert marker in source, f"Could not find {marker!r} in pyodide.ts"
    snippet = source.split(marker, 1)[1].split("\n`;", 1)[0]
    if shared_helpers is not None:
        snippet = snippet.replace("${PYTHON_SHARED_HELPERS}", shared_helpers)
    return snippet


def _exec_pyodide_snippet(snippet: str, globals_dict: Dict[str, Any]) -> Any:
    program = ast.parse(snippet)
    last = program.body.pop()
    assert isinstance(last, ast.Expr), "Expected trailing expression returning JSON"
    namespace = dict(globals_dict)
    exec(compile(program, "pyodide-snippet", "exec"), namespace)
    raw = eval(compile(ast.Expression(last.value), "pyodide-result", "eval"), namespace)
    return json.loads(raw)


def _run_pyodide_rpc(method: str, config: Dict[str, Any], params: Dict[str, Any] | None = None) -> Any:
    source = _PYODIDE_TS.read_text(encoding="utf-8")
    rpc_code = _extract_ts_template(source, "rpcCode")
    return _exec_pyodide_snippet(
        rpc_code,
        {
            "MANTISSA_CONFIG_JSON": json.dumps(config),
            "MANTISSA_RPC_METHOD": method,
            "MANTISSA_RPC_PARAMS_JSON": json.dumps(params or {}),
        },
    )


def _parity_explorer_plan() -> Dict[str, Any]:
    return {
        "name": "Phase 2/3 Web-CLI Parity Plan",
        "start_year": 2026,
        "state": "CA",
        "primary": {
            "name": "Alex",
            "birth_date": "1964-01-01",
            "retirement_date": "2029-01-01",
            "longevity_age": 85,
        },
        "spouse": {
            "name": "Taylor",
            "birth_date": "1965-01-01",
            "retirement_date": "2029-01-01",
            "longevity_age": 85,
        },
        "economic": {
            "inflation": 0.025,
            "equity_real_return": 0.06,
            "bond_real_return": 0.025,
        },
        "accounts": [
            {
                "id": "brokerage",
                "name": "Brokerage",
                "type": "brokerage",
                "tax_treatment": "taxable",
                "balance": 350_000,
                "cost_basis": 220_000,
                "equity_pct": 0.70,
            },
            {
                "id": "trad_ira",
                "name": "Traditional IRA",
                "type": "trad_ira",
                "tax_treatment": "pre_tax",
                "balance": 650_000,
                "equity_pct": 0.60,
            },
            {
                "id": "roth_ira",
                "name": "Roth IRA",
                "type": "roth_ira",
                "tax_treatment": "roth",
                "balance": 120_000,
                "roth_contribution_basis": 120_000,
                "roth_first_contribution_year": 2015,
                "equity_pct": 0.90,
            },
            {
                "id": "home",
                "name": "Primary Home",
                "type": "real_estate",
                "balance": 450_000,
                "growth_rate": 0.03,
                "liquid": False,
            },
        ],
        "income_streams": [
            {
                "id": "salary",
                "name": "Salary",
                "owner": "primary",
                "monthly_amount": 11_000,
                "start_date": "2026-01-01",
                "end_date": "2029-01-01",
                "stream_type": "w2",
                "is_w2": True,
            }
        ],
        "expenses": [
            {
                "id": "living",
                "name": "Living",
                "monthly_amount": 6_500,
                "start_date": "2026-01-01",
                "end_date": "2055-12-31",
            }
        ],
        "mortgages": [
            {
                "id": "mtg1",
                "name": "Primary Mortgage",
                "property_id": "home",
                "balance": 180_000,
                "interest_rate": 0.04,
                "monthly_payment": 1_500,
                "start_date": "2020-01-01",
                "end_date": "2040-01-01",
            }
        ],
        "debts": [
            {
                "id": "auto",
                "name": "Auto Loan",
                "debt_type": "auto",
                "balance": 18_000,
                "interest_rate": 0.065,
                "monthly_payment": 450,
                "start_date": "2026-01-01",
            },
            {
                "id": "cc",
                "name": "Credit Card",
                "debt_type": "credit_card",
                "balance": 6_000,
                "interest_rate": 0.189,
                "monthly_payment": 250,
                "start_date": "2026-01-01",
            },
        ],
        "social_security": {
            "primary_benefit_at_67": 2_900,
            "primary_claiming_age": 66.5,
            "spouse_benefit_at_67": 900,
            "spouse_claiming_age": 67,
            "spousal_topup_enabled": True,
            "benefit_reduction_pct": 0.22,
            "benefit_reduction_year": 2033,
        },
        "savings_order": ["brokerage"],
        "surplus_account_id": "brokerage",
    }


def _phase2_phase3_deep_plan() -> Dict[str, Any]:
    return {
        "name": "Phase 2/3 Deep Modeling Parity",
        "start_year": 2026,
        "state": "CA",
        "primary": {
            "name": "Alex",
            "birth_date": "1960-01-01",  # 66 in 2026
            "retirement_date": "2026-01-01",
            "longevity_age": 80,
        },
        "spouse": {
            "name": "Taylor",
            "birth_date": "1961-01-01",  # 65 in 2026
            "retirement_date": "2026-01-01",
            "longevity_age": 82,
        },
        "economic": {
            "inflation": 0.025,
            "equity_real_return": 0.055,
            "bond_real_return": 0.02,
            "medical_inflation": 0.04,
            "housing_appreciation": 0.03,
        },
        "withdrawal_order_mode": "custom",
        "withdrawal_order": ["roth_ira", "brokerage", "trad_ira"],
        "accounts": [
            {
                "id": "brokerage",
                "name": "Brokerage",
                "type": "brokerage",
                "tax_treatment": "taxable",
                "balance": 300_000,
                "cost_basis": 200_000,
                "equity_pct": 0.70,
                "turnover_pct": 0.10,
            },
            {
                "id": "trad_ira",
                "name": "Traditional IRA",
                "type": "trad_ira",
                "tax_treatment": "pre_tax",
                "balance": 500_000,
                "equity_pct": 0.60,
            },
            {
                "id": "roth_ira",
                "name": "Roth IRA",
                "type": "roth_ira",
                "tax_treatment": "roth",
                "balance": 120_000,
                "roth_contribution_basis": 120_000,
                "roth_first_contribution_year": 2015,
                "equity_pct": 0.85,
            },
            {
                "id": "inh_ira",
                "name": "Inherited IRA",
                "type": "inherited_ira",
                "tax_treatment": "pre_tax",
                "balance": 80_000,
                "inherited_start_year": 2026,
                "equity_pct": 0.50,
            },
            {
                "id": "home",
                "name": "Primary Home",
                "type": "real_estate",
                "balance": 600_000,
                "growth_rate": 0.03,
                "liquid": False,
            },
        ],
        "income_streams": [
            {
                "id": "pension1",
                "name": "Employer Pension",
                "owner": "primary",
                "monthly_amount": 2_000,
                "start_date": "2026-01-01",
                "end_date": "2050-12-31",
                "stream_type": "pension",
                "survivor_benefit_pct": 0.50,
            }
        ],
        "expenses": [
            {
                "id": "living",
                "name": "Living",
                "monthly_amount": 5_500,
                "start_date": "2026-01-01",
                "end_date": "2055-12-31",
            },
            {
                "id": "car",
                "name": "Car Replacement",
                "monthly_amount": 0,
                "one_time_amount": 25_000,
                "start_date": "2026-01-01",
                "end_date": "2040-12-31",
                "repeat_every_years": 5,
            },
        ],
        "debts": [
            {
                "id": "auto",
                "name": "Auto Loan",
                "debt_type": "auto",
                "balance": 16_000,
                "interest_rate": 0.05,
                "monthly_payment": 400,
                "start_date": "2026-01-01",
            }
        ],
        "reverse_mortgages": [
            {
                "id": "hecm1",
                "name": "HECM Line of Credit",
                "property_id": "home",
                "enabled": True,
                "start_year": 2027,
                "ltv_pct": 0.45,
                "interest_rate": 0.065,
                "mip_rate": 0.005,
                "annual_draw": 0.0,
                "use_as_liquidity_backstop": True,
                "credit_line_growth": True,
            }
        ],
        "housing_events": [
            {
                "id": "move_tx",
                "name": "Relocate to TX",
                "event_date": "2029-06-01",
                "new_state": "TX",
            }
        ],
        "social_security": {
            "primary_benefit_at_67": 2_800,
            "primary_claiming_age": 66.5,
            "spouse_benefit_at_67": 700,
            "spouse_claiming_age": 67,
            "spousal_topup_enabled": True,
            "benefit_reduction_pct": 0.22,
            "benefit_reduction_year": 2033,
        },
        "medicare_config": {
            "mode": "estimator",
            "part_b_monthly": 185.0,
            "part_d_monthly": 45.0,
            "medigap_monthly": 200.0,
        },
        "ltc_config": {
            "base_probability": 0.20,
            "min_duration": 1,
            "max_duration": 3,
            "mean_duration": 2.0,
            "annual_cost": 90_000,
            "start_age": 68,
            "end_age": 82,
            "ltc_inflation": 0.04,
            "copay_pct": 1.0,
            "asset_shield": 150_000,
        },
        "ltc_funding_mode": "self_fund",
        "savings_order": ["brokerage"],
        "surplus_account_id": "brokerage",
    }


def test_cli_json_and_pyodide_rpc_numerical_parity(tmp_path):
    """CLI JSON commands and Pyodide rpcCode snippets return identical results."""
    config = _parity_explorer_plan()
    plan_path = tmp_path / "plan.json"
    plan_path.write_text(json.dumps(config), encoding="utf-8")

    csv_path = tmp_path / "holdings.csv"
    csv_text = (
        "Account ID,Symbol,Description,Current Value,Expense Ratio,Asset Class\n"
        "brokerage,VTI,Vanguard Total Stock,250000,0.03%,us_equity\n"
        "brokerage,VXUS,Vanguard Total Intl,100000,0.07%,intl_equity\n"
        "trad_ira,BND,Vanguard Total Bond,650000,0.03%,bond\n"
        "roth_ira,VOO,Vanguard S&P 500,120000,0.03%,us_equity\n"
    )
    csv_path.write_text(csv_text, encoding="utf-8")
    runner = CliRunner()

    # 1. roth-explore (fill_bracket & pre_tax withholding)
    cli_roth = runner.invoke(
        main,
        [
            "roth-explore",
            "-c", str(plan_path),
            "--objective", "fill_bracket",
            "--target-bracket", "0.22",
            "--tax-source", "pre_tax",
            "--format", "json",
        ],
    )
    assert cli_roth.exit_code == 0, cli_roth.output
    rpc_roth = _run_pyodide_rpc(
        "optimize_roth_conversions",
        config,
        {"objective": "fill_bracket", "target_bracket": 0.22, "tax_source": "pre_tax"},
    )
    assert json.loads(cli_roth.output) == rpc_roth

    # 2. guardrails
    cli_guard = runner.invoke(
        main,
        ["guardrails", "-c", str(plan_path), "--floor", "0.88", "--ceiling", "1.12", "--format", "json"],
    )
    assert cli_guard.exit_code == 0, cli_guard.output
    rpc_guard = _run_pyodide_rpc(
        "compute_spending_guardrails",
        config,
        {"floor_pct": 0.88, "ceiling_pct": 1.12},
    )
    assert json.loads(cli_guard.output) == rpc_guard

    # 3. market-risk (preset + exclude_accounts + MC simulations)
    cli_mr = runner.invoke(
        main,
        [
            "market-risk",
            "-c", str(plan_path),
            "--scenario", "global_financial_crisis",
            "--exclude-accounts", "roth_ira",
            "--simulations", "10",
            "--seed", "42",
            "--format", "json",
        ],
    )
    assert cli_mr.exit_code == 0, cli_mr.output
    rpc_mr = _run_pyodide_rpc(
        "run_market_risk_stress",
        config,
        {
            "scenario_id": "global_financial_crisis",
            "exclude_accounts": ["roth_ira"],
            "simulations": 10,
            "seed": 42,
        },
    )
    assert json.loads(cli_mr.output) == rpc_mr

    # 4. solve (spending & savings levers)
    for lever in ("spending", "savings"):
        cli_solve = runner.invoke(
            main,
            [
                "solve",
                "-c", str(plan_path),
                "--lever", lever,
                "--target-success", "0.90",
                "--simulations", "20",
                "--method", "gaussian",
                "--seed", "42",
                "--format", "json",
            ],
        )
        assert cli_solve.exit_code == 0, cli_solve.output
        rpc_solve = _run_pyodide_rpc(
            "solve_plan_goal",
            config,
            {
                "lever": lever,
                "target_success": 0.90,
                "simulations": 20,
                "method": "gaussian",
                "seed": 42,
            },
        )
        assert json.loads(cli_solve.output) == rpc_solve

    # 5. debt-payoff
    cli_debt = runner.invoke(
        main,
        [
            "debt-payoff",
            "-c", str(plan_path),
            "--extra-monthly", "300",
            "--include-mortgages",
            "--format", "json",
        ],
    )
    assert cli_debt.exit_code == 0, cli_debt.output
    rpc_debt = _run_pyodide_rpc(
        "debt_payoff_compare",
        config,
        {"extra_monthly": 300.0, "include_mortgages": True, "start_year": config["start_year"]},
    )
    assert json.loads(cli_debt.output) == rpc_debt

    # 6. holdings-analyze
    cli_hold = runner.invoke(
        main,
        [
            "holdings-analyze",
            "-c", str(plan_path),
            "--csv", str(csv_path),
            "--target-equity", "0.60",
            "--format", "json",
        ],
    )
    assert cli_hold.exit_code == 0, cli_hold.output
    parsed_holdings = parse_holdings_csv(csv_text, default_account_id="brokerage")
    rpc_hold = _run_pyodide_rpc(
        "analyze_holdings",
        config,
        {"holdings": parsed_holdings, "target_equity_pct": 0.60},
    )
    assert json.loads(cli_hold.output) == rpc_hold

    # 7. compare_ss_strategies RPC vs Python API
    planner = RetirementPlanner.from_dict(config)
    py_ss = compare_ss_strategies(
        planner,
        eval_sims=10,
        method="gaussian",
        seed=42,
        spousal_topup=True,
        benefit_reduction_pct=0.22,
        benefit_reduction_year=2033,
    )
    rpc_ss = _run_pyodide_rpc(
        "compare_ss_strategies",
        config,
        {
            "eval_sims": 10,
            "method": "gaussian",
            "seed": 42,
            "spousal_topup": True,
            "benefit_reduction_pct": 0.22,
            "benefit_reduction_year": 2033,
        },
    )
    assert py_ss == rpc_ss


def test_pyodide_run_deterministic_and_sharded_ltc_parity_with_native():
    """Pyodide code, deterministicCode, and sharded prepare/chunk/aggregate match native engine."""
    config = _phase2_phase3_deep_plan()
    source = _PYODIDE_TS.read_text(encoding="utf-8")
    shared = _extract_ts_template(source, "PYTHON_SHARED_HELPERS")
    code = _extract_ts_template(source, "code")
    det_code = _extract_ts_template(source, "deterministicCode")
    prep_det_code = _extract_ts_template(source, "prepareDeterministicCode", shared)
    prep_code = _extract_ts_template(source, "prepareCode", shared)
    chunk_code = _extract_ts_template(source, "chunkCode", shared)
    agg_code = _extract_ts_template(source, "aggregateCode", shared)

    num_sims = 12
    seed = 42
    method = "gaussian"
    scenario = "mean"
    stochastic = True
    config_json = json.dumps(config)

    planner = RetirementPlanner.from_json(config_json)
    native_project = planner.project_cash_flow(scenario_name=scenario)
    native_mc = MonteCarloEngine(planner).run(
        num_simulations=num_sims,
        scenario=scenario,
        method=method,
        seed=seed,
        stress_level=planner.stress_level,
        stochastic=stochastic,
    )

    common_globals = {
        "MANTISSA_CONFIG_JSON": config_json,
        "MANTISSA_SIMS": num_sims,
        "MANTISSA_METHOD": method,
        "MANTISSA_SEED": seed,
        "MANTISSA_SCENARIO": scenario,
        "MANTISSA_STOCHASTIC": stochastic,
    }

    # 1. Single-shot Pyodide `code`
    single_res = _exec_pyodide_snippet(code, common_globals)
    assert single_res["runMetadata"] == native_mc["run_metadata"]
    assert single_res["outcomes"] == native_mc["outcomes"]
    assert single_res["kpis"]["successRate"] == native_mc["success_rate"]
    assert single_res["kpis"]["medianFinalNetWorth"] == native_mc["median_final_nw"]

    # Verify Phase 2/3 cashFlow telemetry matches native deterministic projection
    assert len(single_res["cashFlow"]) == len(native_project)
    for web_row, nat_row in zip(single_res["cashFlow"], native_project):
        assert web_row["year"] == nat_row["year"]
        assert web_row["activeState"] == (nat_row.get("active_state") or "")
        assert web_row["ltcExpenses"] == pytest.approx(float(nat_row.get("ltc_expenses", 0.0) or 0.0))
        assert web_row["medicareBaseExpenses"] == pytest.approx(
            float(nat_row.get("medicare_base_expenses", 0.0) or 0.0)
        )
        assert web_row["inheritedRmdTotal"] == pytest.approx(
            float(nat_row.get("inherited_rmd_total", 0.0) or 0.0)
        )
        for k, v in (nat_row.get("debt_balances_nominal") or {}).items():
            if float(v or 0.0) != 0.0:
                assert web_row["debtBalancesNominal"][k] == pytest.approx(float(v))
        for k, v in (nat_row.get("hecm_loan_balances_nominal") or {}).items():
            if float(v or 0.0) != 0.0:
                assert web_row["hecmLoanBalancesNominal"][k] == pytest.approx(float(v))

    # 2. Progressive `deterministicCode` and pool `prepareDeterministicCode` match `code`
    det_res = _exec_pyodide_snippet(det_code, common_globals)
    prep_det_res = _exec_pyodide_snippet(prep_det_code, common_globals)
    assert det_res["cashFlow"] == single_res["cashFlow"]
    assert prep_det_res["cashFlow"] == single_res["cashFlow"]

    # 3. Sharded `prepareCode` -> `chunkCode` (with ltcEvents sharding!) -> `aggregateCode`
    prep = _exec_pyodide_snippet(prep_code, common_globals)
    assert prep["ltcEvents"] is not None
    assert len(prep["ltcEvents"]) == num_sims
    assert any(len(ev) > 0 for ev in prep["ltcEvents"])
    assert prep["cashFlow"] == single_res["cashFlow"]

    slices = [(0, 5), (5, num_sims)]
    all_chunk_results: List[Any] = []
    for start, end in slices:
        chunk_spec = {
            "count": end - start,
            "scenario": prep["scenario"],
            "returnVolatility": prep["returnVolatility"],
            "method": prep["method"],
            "stressLevel": prep["stressLevel"],
            "stochastic": prep["stochastic"],
            "shocksChunk": prep["shocks"][start:end] if prep["shocks"] is not None else None,
            "historicalStartIndices": (
                prep["historicalStartIndices"][start:end]
                if prep["historicalStartIndices"] is not None
                else None
            ),
            "deathAges": prep["deathAges"][start:end] if prep["deathAges"] is not None else None,
            "ltcEventsChunk": prep["ltcEvents"][start:end] if prep["ltcEvents"] is not None else None,
        }
        chunk_rows = _exec_pyodide_snippet(
            chunk_code,
            {
                "MANTISSA_CONFIG_JSON": config_json,
                "MANTISSA_CHUNK_JSON": json.dumps(chunk_spec),
            },
        )
        all_chunk_results.extend(chunk_rows)

    agg_spec = {
        "results": all_chunk_results,
        "effectiveSeed": prep["effectiveSeed"],
        "method": prep["method"],
        "scenario": prep["scenario"],
        "numSimulations": prep["numSimulations"],
        "stochastic": prep["stochastic"],
        "returnVolatility": prep["returnVolatility"],
        "stressLevel": prep["stressLevel"],
        "historicalStartIndices": prep["historicalStartIndices"],
        "cashFlow": prep["cashFlow"],
        "inputReadiness": prep["inputReadiness"],
        "plannerWarnings": prep["plannerWarnings"],
        "projectWarnings": prep["projectWarnings"],
        "warnings": prep["warnings"],
    }
    sharded_res = _exec_pyodide_snippet(
        agg_code,
        {
            "MANTISSA_CONFIG_JSON": config_json,
            "MANTISSA_AGGREGATE_JSON": json.dumps(agg_spec),
        },
    )
    assert sharded_res["runMetadata"] == single_res["runMetadata"]
    assert sharded_res["outcomes"] == single_res["outcomes"]
    assert sharded_res["kpis"] == single_res["kpis"]
    assert sharded_res["mc"] == single_res["mc"]
    assert sharded_res["cashFlow"] == single_res["cashFlow"]


def _ensure_wheel(tmp_path: Path) -> Path:
    """Return the vendored wheel if already built, otherwise build one into tmp_path."""
    if _WHEEL_PATH.exists():
        return _WHEEL_PATH
    dist_dir = tmp_path / "dist"
    dist_dir.mkdir(parents=True, exist_ok=True)
    if importlib.util.find_spec("pip") is not None:
        cmd = [
            sys.executable,
            "-m",
            "pip",
            "wheel",
            "--no-deps",
            "-w",
            str(dist_dir),
            str(_REPO_ROOT),
        ]
    elif shutil.which("uv") is not None:
        cmd = ["uv", "build", "--wheel", "--out-dir", str(dist_dir), str(_REPO_ROOT)]
    else:
        pytest.skip(f"No prebuilt wheel at {_WHEEL_PATH} and neither pip nor uv is available")
    subprocess.run(cmd, check=True, capture_output=True, text=True)
    wheels = sorted(dist_dir.glob("mantissa-*.whl"))
    assert wheels, f"Wheel build produced no mantissa-*.whl in {dist_dir}"
    return wheels[-1]


def test_built_wheel_imports_and_runs_without_cli_or_optional_deps(tmp_path):
    """Smoke-test the unpacked wheel with click, tabulate, matplotlib, and reportlab blocked."""
    wheel_path = _ensure_wheel(tmp_path)
    wheel_dir = tmp_path / "unpacked_wheel"
    with zipfile.ZipFile(wheel_path, "r") as zf:
        zf.extractall(wheel_dir)

    config = _parity_explorer_plan()
    script = f"""
import json
import sys
from pathlib import Path

wheel_dir = {str(wheel_dir)!r}
repo_src = {str(_REPO_ROOT / "src")!r}
sys.path = [wheel_dir] + [p for p in sys.path if repo_src not in p and p != ""]

for blocked in ("click", "tabulate", "matplotlib", "reportlab"):
    sys.modules[blocked] = None

import retirement_planner
assert Path(retirement_planner.__file__).resolve().is_relative_to(Path(wheel_dir).resolve()), retirement_planner.__file__

from retirement_planner import RetirementPlanner, MonteCarloEngine
from retirement_planner.roth_explorer import optimize_roth_conversions
from retirement_planner.guardrails import compute_spending_guardrails
from retirement_planner.market_risk import run_market_risk_stress
from retirement_planner.ss_explorer import compare_ss_strategies
from retirement_planner.solver_api import solve_plan_goal
from retirement_planner.debt_payoff import debt_payoff_compare
from retirement_planner.holdings import parse_holdings_csv, analyze_holdings

cfg = json.loads({json.dumps(config)!r})
planner = RetirementPlanner.from_dict(cfg)
rows = planner.project_cash_flow()
assert len(rows) > 0

mc = MonteCarloEngine(planner).run(num_simulations=4, seed=42)
assert "outcomes" in mc

roth = optimize_roth_conversions(planner, objective="fill_bracket", target_bracket=0.22)
assert "schedule" in roth

guard = compute_spending_guardrails(planner)
assert "safe_monthly_spending" in guard

mr = run_market_risk_stress(planner, scenario_id="early_retirement_crash")
assert "summary" in mr

ss = compare_ss_strategies(planner, eval_sims=4, seed=42)
assert len(ss["strategies"]) >= 3

sol = solve_plan_goal(planner, lever="spending", target_success=0.85, simulations=6, seed=42)
assert sol["lever"] == "spending"

dp = debt_payoff_compare(debts=list(planner.scenario.debts), start_year=planner.start_year)
assert "strategies" in dp

parsed = parse_holdings_csv("Symbol,Current Value,Expense Ratio,Asset Class\\nVTI,100000,0.03%,us_equity\\n")
ha = analyze_holdings(parsed, list(planner.scenario.accounts), target_equity_pct=0.60)
assert ha["total_value"] == 100000.0
print("WHEEL_SMOKE_OK")
"""
    proc = subprocess.run(
        [sys.executable, "-c", script],
        cwd=str(tmp_path),
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
    assert "WHEEL_SMOKE_OK" in proc.stdout
