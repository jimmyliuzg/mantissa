"""Unit tests for M2 Roth explorer, guardrails, market risk, SS explorer, solver API, and zero-PyPI wheel rule."""
from __future__ import annotations

import copy
import subprocess
import sys

import pytest

from retirement_planner.engine import RetirementPlanner
from retirement_planner.guardrails import compute_spending_guardrails
from retirement_planner.market_risk import run_market_risk_stress
from retirement_planner.portfolio import STRESS_SCENARIOS
from retirement_planner.roth_explorer import optimize_roth_conversions
from retirement_planner.simulators import MonteCarloEngine
from retirement_planner.solver_api import solve_plan_goal
from retirement_planner.ss_explorer import compare_ss_strategies


def _sample_plan(**overrides):
    cfg = {
        "name": "M2 Test Plan",
        "start_year": 2026,
        "state": "CA",
        "monetary_convention": "real",
        "primary": {
            "name": "Alex",
            "birth_date": "1964-01-01",  # age 62 in 2026
            "retirement_date": "2028-01-01",
            "longevity_age": 88,
        },
        "spouse": {
            "name": "Taylor",
            "birth_date": "1965-01-01",
            "retirement_date": "2028-01-01",
            "longevity_age": 90,
        },
        "economic": {
            "inflation": 0.025,
            "equity_real_return": 0.06,
            "bond_real_return": 0.025,
            "medical_inflation": 0.035,
            "housing_appreciation": 0.035,
        },
        "accounts": [
            {
                "id": "brokerage",
                "name": "Joint Brokerage",
                "type": "brokerage",
                "tax_treatment": "taxable",
                "balance": 600_000,
                "cost_basis": 400_000,
                "equity_pct": 0.70,
            },
            {
                "id": "trad_ira",
                "name": "Traditional IRA",
                "type": "trad_ira",
                "tax_treatment": "pre_tax",
                "balance": 900_000,
                "equity_pct": 0.60,
            },
            {
                "id": "roth_ira",
                "name": "Roth IRA",
                "type": "roth_ira",
                "tax_treatment": "roth",
                "balance": 150_000,
                "roth_contribution_basis": 100_000,
                "roth_first_contribution_year": 2015,
                "equity_pct": 0.90,
            },
        ],
        "income_streams": [
            {
                "id": "salary",
                "name": "Alex Salary",
                "owner": "primary",
                "monthly_amount": 12_000,
                "start_date": "2026-01-01",
                "end_date": "2028-01-01",
                "stream_type": "w2",
                "is_w2": True,
            }
        ],
        "expenses": [
            {
                "id": "living",
                "name": "Living",
                "monthly_amount": 7_500,
                "start_date": "2026-01-01",
                "end_date": "2060-12-31",
            }
        ],
        "social_security": {
            "primary_benefit_at_67": 3_200,
            "primary_claiming_age": 67,
            "spouse_benefit_at_67": 1_200,
            "spouse_claiming_age": 67,
            "cola_rate": 0.025,
        },
        "savings_order": ["brokerage"],
        "surplus_account_id": "brokerage",
    }
    cfg.update(overrides)
    return cfg


def test_roth_optimize_all_objectives_and_tax_sources():
    planner = RetirementPlanner.from_dict(_sample_plan())

    res_brk = optimize_roth_conversions(
        planner, objective="fill_bracket", target_bracket=0.22, start_year=2028, end_year=2035
    )
    assert res_brk["objective"] == "fill_bracket"
    assert res_brk["summary"]["total_converted"] > 0
    assert res_brk["summary"]["active_years"] > 0
    assert len(res_brk["schedule"]) == res_brk["summary"]["active_years"]
    assert len(res_brk["roth_conversions"]) == len(res_brk["schedule"])
    assert len(res_brk["annual_comparison"]) > 0
    for item in res_brk["schedule"]:
        assert item["withholding_rate"] == 0.0
        assert item["estimated_marginal_rate"] <= 0.22 + 1e-6

    res_irmaa = optimize_roth_conversions(
        planner, objective="irmaa_limit", irmaa_tier=99, start_year=2028, end_year=2035
    )
    # Clamped irmaa_tier=99 must not crash or hit Infinity
    assert res_irmaa["summary"]["total_converted"] >= 0
    assert all(item["target_ceiling_nominal"] < 1e9 for item in res_irmaa["schedule"])

    res_pretax = optimize_roth_conversions(
        planner, objective="fill_bracket", target_bracket=0.22, tax_source="pre_tax", start_year=2028, end_year=2032
    )
    assert any(item["withholding_rate"] > 0.0 for item in res_pretax["schedule"])
    assert all(0.0 <= item["withholding_rate"] <= 0.45 for item in res_pretax["schedule"])

    res_est = optimize_roth_conversions(planner, objective="highest_estate", start_year=2028, end_year=2035)
    assert res_est["summary"]["estate_value_after"] >= res_est["summary"]["estate_value_before"] - 1.0

    res_tax = optimize_roth_conversions(planner, objective="lowest_taxes", start_year=2028, end_year=2035)
    before_tot = res_tax["summary"]["lifetime_taxes_before"] + res_tax["summary"]["lifetime_irmaa_before"]
    after_tot = res_tax["summary"]["lifetime_taxes_after"] + res_tax["summary"]["lifetime_irmaa_after"]
    assert after_tot <= before_tot + 1.0


def test_roth_optimize_zero_accounts_graceful_fallback():
    cfg = _sample_plan(
        accounts=[
            {"id": "brokerage", "name": "Brokerage", "type": "brokerage", "balance": 500_000}
        ]
    )
    planner = RetirementPlanner.from_dict(cfg)
    res = optimize_roth_conversions(planner)
    assert res["schedule"] == []
    assert res["annual_comparison"] == []
    assert res["summary"]["total_converted"] == 0.0
    assert res["summary"]["estate_value_after"] == res["summary"]["estate_value_before"]
    assert "warning" in res and res["warning"]


def test_roth_optimize_ss_tax_torpedo_and_nominal_convention():
    cfg = _sample_plan(
        monetary_convention="nominal",
        social_security={
            "primary_benefit_at_67": 3_000,
            "primary_claiming_age": 62,
            "spouse_benefit_at_67": 2_000,
            "spouse_claiming_age": 62,
            "cola_rate": 0.025,
        },
    )
    planner = RetirementPlanner.from_dict(cfg)
    res = optimize_roth_conversions(
        planner, objective="fill_bracket", target_bracket=0.12, start_year=2028, end_year=2032
    )
    for item in res["schedule"]:
        assert item["estimated_marginal_rate"] <= 0.12 + 1e-6

    from retirement_planner.roth_explorer import _decompose_ordinary_base

    ss_nom = 24_000.0
    cap_loss = -5_000.0
    true_non_ss = 30_000.0
    # MFS caps capital loss deduction at -$1,500 (not -$3,000)
    ord_mfs = true_non_ss + planner.calculate_ss_taxable(ss_nom, true_non_ss - 1500.0)
    row_mfs = {
        "filing_status": "mfs",
        "ordinary_income_nominal": ord_mfs,
        "capital_gains_nominal": cap_loss,
        "qualified_dividends_nominal": 0.0,
        "income_by_source": {"Social Security": ss_nom},
    }
    decomposed_non_ss, _, _, _ = _decompose_ordinary_base(planner, row_mfs, nominal_factor=1.0)
    assert decomposed_non_ss == pytest.approx(true_non_ss, abs=1.0)


def test_guardrails_standard_and_edge_cases():
    planner = RetirementPlanner.from_dict(_sample_plan())
    g = compute_spending_guardrails(planner)
    assert g["retirement_year"] == 2028
    assert g["initial_retirement_portfolio"] > 0
    assert g["safe_monthly_spending"] > 0
    assert g["lower_guardrail"]["portfolio_threshold"] < g["initial_retirement_portfolio"]
    assert g["upper_guardrail"]["portfolio_threshold"] > g["initial_retirement_portfolio"]
    assert "reduce spending" in g["lower_guardrail"]["rule_text"]
    assert len(g["annual_trajectory"]) > 0

    # Edge case: guaranteed income covers all spending (W_ret <= 0)
    cfg_covered = _sample_plan(
        primary={
            "name": "Alex",
            "birth_date": "1961-01-01",  # age 67 in 2028 -> SS active immediately
            "retirement_date": "2028-01-01",
            "longevity_age": 88,
        },
        expenses=[
            {"id": "low", "name": "Low", "monthly_amount": 1_500, "start_date": "2026-01-01", "end_date": "2060-12-31"}
        ],
    )
    g_cov = compute_spending_guardrails(RetirementPlanner.from_dict(cfg_covered))
    assert g_cov["initial_withdrawal_rate"] == 0.0
    assert g_cov["lower_guardrail"]["portfolio_threshold"] == pytest.approx(
        0.80 * g_cov["initial_retirement_portfolio"], rel=1e-3
    )
    assert g_cov["upper_guardrail"]["portfolio_threshold"] == pytest.approx(
        1.10 * g_cov["initial_retirement_portfolio"], rel=1e-3
    )

    # Edge case: zero portfolio (P_ret <= 0)
    cfg_zero = _sample_plan(
        accounts=[{"id": "cash", "name": "Cash", "type": "checking", "balance": 0.0}],
        income_streams=[],
        savings_order=[],
        surplus_account_id="cash",
    )
    g_zero = compute_spending_guardrails(RetirementPlanner.from_dict(cfg_zero))
    assert g_zero["lower_guardrail"]["portfolio_threshold"] == 0.0
    assert g_zero["upper_guardrail"]["portfolio_threshold"] == 0.0


def test_market_risk_scenarios_custom_and_exclusions():
    planner = RetirementPlanner.from_dict(_sample_plan())
    for sid in STRESS_SCENARIOS:
        res = run_market_risk_stress(planner, scenario_id=sid, start_year=2028)
        assert res["scenario_id"] == sid
        assert len(res["trajectory"]) > 0
        assert res["summary"]["final_nw_delta"] <= 0.0 or sid == "lost_decade"

    res_custom = run_market_risk_stress(
        planner,
        scenario_id="custom",
        custom_downturn={"drop_pct": 0.40, "duration_years": 2, "recovery_years": 2, "bond_return": 0.02},
        start_year=2028,
        exclude_accounts=["roth_ira"],
        simulations=20,
        seed=42,
    )
    assert res_custom["exclude_accounts"] == ["roth_ira"]
    assert res_custom["summary"]["worst_year_drawdown_pct"] > 0.0
    assert res_custom["summary"]["baseline_success_rate"] is not None
    assert res_custom["summary"]["stressed_success_rate"] is not None


def test_ss_explorer_fractional_topup_and_cut():
    planner = RetirementPlanner.from_dict(_sample_plan())
    res = compare_ss_strategies(
        planner,
        strategies=[
            {"id": "early", "label": "Early 62.5", "primary_age": 62.5, "spouse_age": 62.5},
            {"id": "fra", "label": "FRA 67", "primary_age": 67.0, "spouse_age": 67.0},
            {"id": "delay", "label": "Delay 70", "primary_age": 70.0, "spouse_age": 70.0},
        ],
        eval_sims=10,
        seed=42,
        spousal_topup=True,
        benefit_reduction_pct=0.22,
        benefit_reduction_year=2033,
    )
    assert len(res["strategies"]) == 3
    early, fra, delay = res["strategies"]
    assert delay["primary_monthly"] > fra["primary_monthly"] > early["primary_monthly"]
    assert fra["spousal_topup_monthly"] == pytest.approx(400.0)  # 0.5*3200 - 1200 = 400
    assert any(pt["benefit_cut_applied"] for pt in fra["monthly_timeline"] if pt["year"] >= 2033)
    assert delay["success_rate"] is not None


def test_solver_api_all_levers_reproduce_patched_config():
    base_cfg = _sample_plan(
        expenses=[
            {
                "id": "living",
                "name": "Living",
                "monthly_amount": 11_000,
                "start_date": "2026-01-01",
                "end_date": "2060-12-31",
            }
        ],
        accounts=[
            {"id": "brokerage", "name": "Brokerage", "type": "brokerage", "balance": 200_000, "cost_basis": 150_000},
            {"id": "trad_ira", "name": "Trad IRA", "type": "trad_ira", "balance": 450_000},
        ],
    )
    planner = RetirementPlanner.from_dict(base_cfg)

    for lever in ("spending", "retirement", "savings"):
        res = solve_plan_goal(planner, lever=lever, target_success=0.80, simulations=40, seed=42)
        assert res["lever"] == lever
        if res["candidate_config_patch"]:
            patched = copy.deepcopy(base_cfg)
            patched.update(res["candidate_config_patch"])
            re_planner = RetirementPlanner.from_dict(patched)
            re_mc = MonteCarloEngine(re_planner).run(num_simulations=40, method="gaussian", seed=42)
            assert re_mc["success_rate"] == pytest.approx(res["actual_success_rate"], abs=1e-6)

    # Already retired savings solver returns converged=False cleanly
    retired_cfg = _sample_plan(
        primary={
            "name": "Alex",
            "birth_date": "1958-01-01",
            "retirement_date": "2024-01-01",
            "longevity_age": 88,
        }
    )
    res_ret = solve_plan_goal(RetirementPlanner.from_dict(retired_cfg), lever="savings", simulations=20)
    assert res_ret["converged"] is False
    assert "retired" in res_ret["message"].lower()


def test_zero_pypi_wheel_imports_clean_in_m2_modules():
    code = """
import sys
for mod in ("click", "tabulate", "matplotlib", "reportlab"):
    sys.modules[mod] = None
import retirement_planner
import retirement_planner.roth_explorer
import retirement_planner.guardrails
import retirement_planner.market_risk
import retirement_planner.ss_explorer
import retirement_planner.solver_api
import retirement_planner.debt_payoff
import retirement_planner.holdings
"""
    proc = subprocess.run(
        [sys.executable, "-c", code],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
