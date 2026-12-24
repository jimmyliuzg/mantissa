"""Adversarial boundary, parity, and invariant regression probes."""
from __future__ import annotations

import ast
import copy
import json
from pathlib import Path
from typing import Any, Dict

from click.testing import CliRunner

from retirement_planner import (
    MonteCarloEngine,
    RetirementPlanner,
    compute_spending_guardrails,
    debt_payoff_compare,
    parse_holdings_csv,
    sync_holdings_to_config,
)
from retirement_planner.cli import main
from retirement_planner.models import Debt

_REPO_ROOT = Path(__file__).resolve().parents[2]
_PYODIDE_TS = _REPO_ROOT / "web/src/engine/pyodide.ts"


def _run_pyodide_rpc(method: str, config: Dict[str, Any], params: Dict[str, Any] | None = None) -> Any:
    source = _PYODIDE_TS.read_text(encoding="utf-8")
    marker = "const rpcCode = `"
    assert marker in source
    snippet = source.split(marker, 1)[1].split("\n`;", 1)[0]
    program = ast.parse(snippet)
    last = program.body.pop()
    assert isinstance(last, ast.Expr)
    ns: Dict[str, Any] = {
        "MANTISSA_CONFIG_JSON": json.dumps(config),
        "MANTISSA_RPC_METHOD": method,
        "MANTISSA_RPC_PARAMS_JSON": json.dumps(params or {}),
    }
    exec(compile(program, "pyodide-rpc", "exec"), ns)
    raw = eval(compile(ast.Expression(last.value), "pyodide-rpc-res", "eval"), ns)
    return json.loads(raw)


def test_roth_withholding_over_tax_conserves_money():
    cfg = {
        "name": "Roth Conservation",
        "start_year": 2025,
        "monetary_convention": "nominal",
        "state": "TX",
        "filing_status": "SINGLE",
        "primary": {
            "name": "Solo",
            "birth_date": "1960-01-01",
            "retirement_date": "2025-01-01",
            "longevity_age": 70,
        },
        "accounts": [
            {"id": "trad", "name": "Trad", "type": "trad_ira", "tax_treatment": "pre_tax", "owner": "primary", "balance": 200000.0, "growth_rate": 0.0, "asset_class": "cash"},
            {"id": "roth", "name": "Roth", "type": "roth_ira", "tax_treatment": "roth", "owner": "primary", "balance": 0.0, "growth_rate": 0.0, "asset_class": "cash"},
            {"id": "taxable", "name": "Taxable", "type": "brokerage", "tax_treatment": "taxable", "owner": "primary", "balance": 50000.0, "cost_basis": 50000.0, "growth_rate": 0.0, "asset_class": "cash"},
        ],
        "income_streams": [],
        "expenses": [],
        "social_security": {"primary_benefit_at_67": 0.0, "primary_claiming_age": 67},
        "economic": {"inflation": 0.0, "equity_real_return": 0.0, "bond_real_return": 0.0},
        "roth_conversions": [
            {"id": "rc1", "name": "Conv", "source_account": "trad", "target_account": "roth", "start_date": "2025-01-01", "end_date": "2025-12-31", "annual_amount": 50000.0, "withholding_rate": 0.25}
        ],
    }
    r0 = RetirementPlanner.from_dict(cfg).project_cash_flow()[0]
    assert abs((r0["net_worth"] + r0["taxes"]) - 250000.0) < 1e-6
    assert abs(r0["account_balances"]["roth"] - 37500.0) < 1e-6
    assert abs(r0["account_balances"]["trad"] - 150000.0) < 1e-6


def test_inherited_ira_age_35_needed_zero_depletes_without_double_rmd():
    cfg = {
        "name": "Inherited IRA Young",
        "start_year": 2025,
        "monetary_convention": "nominal",
        "state": "TX",
        "filing_status": "SINGLE",
        "primary": {
            "name": "Heir",
            "birth_date": "1990-01-01",  # age 35 in 2025
            "retirement_date": "2055-01-01",
            "longevity_age": 60,
        },
        "accounts": [
            {"id": "inh_trad", "name": "Inherited IRA", "type": "inherited_ira", "tax_treatment": "pre_tax", "owner": "primary", "balance": 110000.0, "growth_rate": 0.0, "asset_class": "cash", "inherited_start_year": 2025},
            {"id": "inh_roth", "name": "Inherited Roth", "type": "inherited_roth_ira", "tax_treatment": "roth", "owner": "primary", "balance": 110000.0, "growth_rate": 0.0, "asset_class": "cash", "inherited_start_year": 2025},
            {"id": "trad_own", "name": "Own IRA", "type": "trad_ira", "tax_treatment": "pre_tax", "owner": "primary", "balance": 50000.0, "growth_rate": 0.0, "asset_class": "cash"},
            {"id": "brok", "name": "Brokerage", "type": "brokerage", "tax_treatment": "taxable", "owner": "primary", "balance": 0.0, "growth_rate": 0.0, "asset_class": "cash"},
        ],
        "income_streams": [
            {"id": "w2", "name": "Job", "owner": "primary", "monthly_amount": 15000.0, "start_date": "2025-01-01", "end_date": "2055-01-01", "is_w2": True, "stream_type": "w2"}
        ],
        "expenses": [
            {"id": "exp", "name": "Exp", "monthly_amount": 2000.0, "start_date": "2025-01-01", "end_date": "2055-01-01"}
        ],
        "social_security": {"primary_benefit_at_67": 0.0, "primary_claiming_age": 67},
        "economic": {"inflation": 0.0, "equity_real_return": 0.0, "bond_real_return": 0.0},
    }
    rows = RetirementPlanner.from_dict(cfg).project_cash_flow()
    assert rows[0]["inherited_rmd_total"] == 20000.0
    assert rows[0]["rmd_by_account"].get("trad_own", 0.0) == 0.0
    yr_2035 = next(r for r in rows if r["year"] == 2035)
    assert yr_2035["account_balances"]["inh_trad"] == 0.0
    assert yr_2035["account_balances"]["inh_roth"] == 0.0

    # Also confirm no double-RMD when owner is >= 73
    cfg_old = copy.deepcopy(cfg)
    cfg_old["primary"]["birth_date"] = "1950-01-01"
    cfg_old["primary"]["longevity_age"] = 90
    r0_old = RetirementPlanner.from_dict(cfg_old).project_cash_flow()[0]
    assert abs(r0_old["rmd_by_account"]["inh_trad"] - 10000.0) < 1e-6


def test_guardrails_edge_cases_w_ret_zero_and_p_ret_zero():
    cfg = {
        "name": "Guardrails Edge",
        "start_year": 2025,
        "monetary_convention": "nominal",
        "state": "TX",
        "filing_status": "SINGLE",
        "primary": {"name": "Ret", "birth_date": "1958-01-01", "retirement_date": "2020-01-01", "longevity_age": 90},
        "accounts": [
            {"id": "brok", "name": "Brok", "type": "brokerage", "tax_treatment": "taxable", "owner": "primary", "balance": 1000000.0, "cost_basis": 1000000.0, "equity_pct": 0.6}
        ],
        "income_streams": [
            {"id": "pens", "name": "Pension", "owner": "primary", "monthly_amount": 10000.0, "start_date": "2025-01-01", "end_date": "2060-01-01", "is_w2": False, "stream_type": "pension"}
        ],
        "expenses": [
            {"id": "e", "name": "Living", "monthly_amount": 4000.0, "start_date": "2025-01-01", "end_date": "2060-01-01"}
        ],
        "social_security": {"primary_benefit_at_67": 0.0, "primary_claiming_age": 67},
    }
    g = compute_spending_guardrails(RetirementPlanner.from_dict(cfg))
    assert g["initial_withdrawal_rate"] == 0.0
    assert g["lower_guardrail"]["portfolio_threshold"] == 800000.0
    assert g["upper_guardrail"]["portfolio_threshold"] == 1100000.0

    cfg_zero = copy.deepcopy(cfg)
    cfg_zero["accounts"][0]["balance"] = 0.0
    cfg_zero["accounts"][0]["cost_basis"] = 0.0
    g0 = compute_spending_guardrails(RetirementPlanner.from_dict(cfg_zero))
    assert g0["initial_retirement_portfolio"] == 0.0
    assert g0["initial_withdrawal_rate"] == 0.0


def test_hecm_sale_payoff_preserves_brokerage_basis_and_non_recourse_cap():
    """BUG REPRO: HECM property sale payoff must respect non-recourse net equity and cost basis invariants."""
    base = {
        "name": "HECM Non-Recourse",
        "start_year": 2025,
        "monetary_convention": "nominal",
        "state": "TX",
        "filing_status": "SINGLE",
        "primary": {"name": "Sam", "birth_date": "1955-01-01", "retirement_date": "2020-01-01", "longevity_age": 80},
        "accounts": [
            {"id": "home", "name": "Home", "type": "real_estate", "tax_treatment": "taxable", "owner": "primary", "balance": 500000.0, "cost_basis": 300000.0, "growth_rate": 0.0, "liquid": False},
            {"id": "brok", "name": "Brokerage", "type": "brokerage", "tax_treatment": "taxable", "owner": "primary", "balance": 0.0, "cost_basis": 0.0, "growth_rate": 0.0, "asset_class": "cash"},
        ],
        "income_streams": [
            {"id": "pens", "name": "Pension", "owner": "primary", "monthly_amount": 3000.0, "start_date": "2025-01-01", "end_date": "2040-01-01", "is_w2": False, "stream_type": "pension"}
        ],
        "expenses": [
            {"id": "e25", "name": "One-time 2025", "monthly_amount": 0.0, "is_one_time": True, "one_time_amount": 600000.0, "one_time_date": "2025-06-01", "start_date": "2025-01-01", "end_date": "2025-12-31"},
            {"id": "e", "name": "Living", "monthly_amount": 3000.0, "start_date": "2026-01-01", "end_date": "2040-01-01"},
        ],
        "social_security": {"primary_benefit_at_67": 0.0, "primary_claiming_age": 67},
        "economic": {"inflation": 0.0, "equity_real_return": 0.0, "bond_real_return": 0.0},
        "housing_events": [
            {
                "id": "sell_home",
                "name": "Sell Home",
                "event_date": "2026-06-01",
                "property_id": "home",
                "sale_price": 500000.0,
                "selling_costs": 0.0,
                "goes_to_account": "brok",
                "exclusion_eligible": True,
            }
        ],
        "reverse_mortgages": [
            {
                "id": "hecm1",
                "name": "HECM",
                "property_id": "home",
                "enabled": True,
                "start_year": 2025,
                "initial_principal_limit": 650000.0,
                "interest_rate": 0.0,
                "mip_rate": 0.0,
                "annual_draw": 0.0,
                "use_as_liquidity_backstop": True,
                "credit_line_growth": False,
            }
        ],
    }

    # Case 1: HECM loan (~$566k) exceeds $500k home sale; brokerage starts at $0/$0 basis.
    # After non-recourse payoff, brokerage ends at $0, so brokerage cost_basis MUST NOT exceed $0.
    yr_2026 = next(r for r in RetirementPlanner.from_dict(base).project_cash_flow() if r["year"] == 2026)
    brok_bal = yr_2026["account_balances"]["brok"]
    brok_basis = yr_2026["taxable_basis_nominal"].get("brok", 0.0)
    assert brok_bal >= -1e-6, f"Brokerage went negative under HECM non-recourse sale: {brok_bal}"
    assert brok_basis <= brok_bal + 1e-6, (
        f"Brokerage cost_basis ({brok_basis}) exceeds brokerage balance ({brok_bal}) after HECM payoff"
    )

    # Case 2: $200k regular mortgage + ~$366k HECM on a $500k home sale.
    # First mortgage consumes $200k, leaving $300k net proceeds; HECM non-recourse payoff must cap at $300k
    # rather than draining brokerage negative to -$66,191.50.
    with_mort = copy.deepcopy(base)
    with_mort["mortgages"] = [
        {"id": "m1", "name": "First Mortgage", "property_id": "home", "balance": 200000.0, "interest_rate": 0.0, "monthly_payment": 0.0, "start_date": "2020-01-01", "end_date": "2040-01-01"}
    ]
    with_mort["expenses"][0]["one_time_amount"] = 400000.0
    yr_2026_m = next(r for r in RetirementPlanner.from_dict(with_mort).project_cash_flow() if r["year"] == 2026)
    assert yr_2026_m["account_balances"]["brok"] >= -1e-6, (
        f"HECM payoff ignored prior mortgage and drove brokerage negative: {yr_2026_m['account_balances']['brok']}"
    )


def test_cli_vs_pyodide_debt_payoff_parity_when_start_year_differs_from_today(tmp_path):
    """BUG REPRO: CLI debt-payoff uses planner.start_year while Pyodide RPC defaults to date.today().year."""
    sample_cfg = json.loads((_REPO_ROOT / "web/public/samples/early-retirement-bridge.json").read_text())
    sample_cfg["debts"] = [
        {
            "id": "car",
            "name": "Car Loan",
            "debt_type": "auto",
            "balance": 12000.0,
            "interest_rate": 0.06,
            "monthly_payment": 400.0,
            "start_date": "2027-01-01",
        }
    ]
    cfg_path = tmp_path / "plan.json"
    cfg_path.write_text(json.dumps(sample_cfg), encoding="utf-8")

    cli_out = CliRunner().invoke(main, ["debt-payoff", "-c", str(cfg_path), "--extra-monthly", "250", "--format", "json"])
    assert cli_out.exit_code == 0, cli_out.output
    cli_res = json.loads(cli_out.output)

    # Exact payload sent by web/src/components/debt-payoff-explorer.tsx
    pyodide_res = _run_pyodide_rpc(
        "debt_payoff_compare",
        sample_cfg,
        {"extra_monthly": 250, "include_mortgages": False, "debt_ids": ["car"]},
    )
    assert pyodide_res == cli_res, (
        f"Web Pyodide RPC debt_payoff_compare ({pyodide_res['strategies']['avalanche']['payoff_year']}) "
        f"diverges from CLI debt-payoff ({cli_res['strategies']['avalanche']['payoff_year']}) "
        f"when plan start_year ({sample_cfg['start_year']}) != date.today().year"
    )


def test_sharded_ltc_mc_parity_and_none_preservation():
    sample_cfg = json.loads((_REPO_ROOT / "web/public/samples/early-retirement-bridge.json").read_text())
    sample_cfg["ltc_config"] = {
        "base_probability": 0.12,
        "annual_cost": 85000.0,
        "mean_duration": 3.0,
        "min_duration": 1,
        "max_duration": 5,
        "start_age": 65,
        "end_age": 90,
        "ltc_inflation": 0.04,
        "copay_pct": 1.0,
        "asset_shield": 100000.0,
    }
    mc = MonteCarloEngine(RetirementPlanner.from_dict(sample_cfg))
    unsharded = mc.run(num_simulations=30, method="gaussian", seed=77, stochastic=True)
    prep = mc.prepare_run(num_simulations=30, method="gaussian", seed=77, stochastic=True)
    assert prep["ltc_events"] is not None
    chunks = []
    offset = 0
    for sz in (5, 11, 14):
        chunks.extend(
            mc.run_chunk(
                sz,
                scenario=prep["scenario"],
                return_volatility=prep["return_volatility"],
                method=prep["method"],
                stress_level=prep["stress_level"],
                stochastic=prep["stochastic"],
                shocks_chunk=prep["shocks"][offset:offset + sz],
                death_ages=prep["death_ages"][offset:offset + sz],
                ltc_events=prep["ltc_events"][offset:offset + sz],
            )
        )
        offset += sz
    sharded = mc.aggregate_results(
        chunks,
        effective_seed=prep["effective_seed"],
        method=prep["method"],
        scenario=prep["scenario"],
        num_simulations=prep["num_simulations"],
        stochastic=prep["stochastic"],
        return_volatility=prep["return_volatility"],
        stress_level=prep["stress_level"],
        historical_start_indices=prep["historical_start_indices"],
    )
    assert sharded["success_rate"] == unsharded["success_rate"]
    assert sharded["median_final_nw"] == unsharded["median_final_nw"]


def test_holdings_csv_sync_preserves_basis_and_clears_asset_class():
    csv_text = """Account Name,Symbol,Description,Current Value,Cost Basis Total,Expense Ratio
Brokerage,VTI,Vanguard Total Stock,"$30,000.00","$20,000.00",0.03%
Brokerage,SPAXX**,Money Market,"$10,000.00",N/A,0.42%
,Total,,,"$40,000.00",,
"""
    holdings = parse_holdings_csv(csv_text, default_account_id="brokerage")
    assert len(holdings) == 2
    cfg = {
        "accounts": [
            {
                "id": "brokerage",
                "name": "Brokerage",
                "type": "brokerage",
                "tax_treatment": "taxable",
                "balance": 1000.0,
                "cost_basis": 99999.0,
                "asset_class": "equity",
                "equity_pct": 1.0,
            }
        ]
    }
    synced = sync_holdings_to_config(cfg, holdings)
    acct = synced["accounts"][0]
    assert acct["balance"] == 40000.0
    assert acct["equity_pct"] == 0.75
    assert "asset_class" not in acct or acct["asset_class"] is None
    assert acct["cost_basis"] == 99999.0


def test_debt_payoff_negative_amortization_and_extra_monthly():
    d_neg = Debt(id="cc", name="CC", debt_type="credit_card", balance=10000.0, interest_rate=0.24, monthly_payment=150.0)
    res_0 = debt_payoff_compare([d_neg], extra_monthly=0.0, start_year=2025)
    assert res_0["strategies"]["current"]["paid_off"] is False
    assert res_0["strategies"]["current"]["payoff_year"] is None
    assert any("negatively amortizing" in w for w in res_0["warnings"])
    res_200 = debt_payoff_compare([d_neg], extra_monthly=200.0, start_year=2025)
    assert res_200["strategies"]["avalanche"]["paid_off"] is True
