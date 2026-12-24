"""Regression tests for Phase 2 & Phase 3 engine core and deep modeling features."""
from __future__ import annotations

import json
import subprocess
import sys
from datetime import date
from pathlib import Path

import pytest

from retirement_planner import RetirementPlanner
from retirement_planner.config.validation import validate_config
from retirement_planner.household import estimate_medicare_annual_cost
from retirement_planner.portfolio import STRESS_SCENARIOS
from retirement_planner.simulators import MonteCarloEngine


def _base_plan(**overrides):
    cfg = {
        "name": "Phase 2/3 Engine Regression",
        "start_year": 2026,
        "state": "CA",
        "primary": {
            "name": "Alex",
            "birth_date": "1966-01-01",
            "retirement_date": "2026-01-01",
            "longevity_age": 65,
        },
        "spouse": {
            "name": "Taylor",
            "birth_date": "1966-01-01",
            "retirement_date": "2026-01-01",
            "longevity_age": 65,
        },
        "economic": {
            "inflation": 0.0,
            "equity_real_return": 0.05,
            "bond_real_return": 0.02,
            "medical_inflation": 0.04,
            "housing_appreciation": 0.03,
        },
        "accounts": [
            {
                "id": "brokerage",
                "name": "Brokerage",
                "type": "brokerage",
                "tax_treatment": "taxable",
                "balance": 500_000,
                "cost_basis": 300_000,
                "equity_pct": 0.8,
            },
            {
                "id": "trad_ira",
                "name": "Trad IRA",
                "type": "trad_ira",
                "tax_treatment": "pre_tax",
                "balance": 400_000,
                "equity_pct": 0.6,
            },
            {
                "id": "roth_ira",
                "name": "Roth IRA",
                "type": "roth_ira",
                "tax_treatment": "roth",
                "balance": 100_000,
                "roth_contribution_basis": 100_000,
                "roth_first_contribution_year": 2015,
                "equity_pct": 1.0,
            },
        ],
        "income_streams": [],
        "expenses": [
            {
                "id": "living",
                "name": "Living",
                "monthly_amount": 4_000,
                "start_date": "2026-01-01",
                "end_date": "2040-12-31",
            }
        ],
        "social_security": {
            "primary_benefit_at_67": 3_000,
            "primary_claiming_age": 67,
            "spouse_benefit_at_67": 0,
            "spouse_claiming_age": 67,
            "cola_rate": 0.0,
        },
    }
    cfg.update(overrides)
    return cfg


def test_social_security_fractional_claiming_spousal_topup_and_benefit_cut():
    cfg = _base_plan(
        primary={
            "name": "Alex",
            "birth_date": "1960-01-01",  # 66 in 2026, 67 in 2027, 70 in 2030
            "retirement_date": "2026-01-01",
            "longevity_age": 75,
        },
        spouse={
            "name": "Taylor",
            "birth_date": "1960-01-01",
            "retirement_date": "2026-01-01",
            "longevity_age": 75,
        },
        social_security={
            "primary_benefit_at_67": 3_000,
            "primary_claiming_age": 66.5,  # 6 months early -> 1 - 6*(5/900) = 0.966666...
            "spouse_benefit_at_67": 500,   # < 50% of 3,000 ($1,500) -> $1,000 raw excess
            "spouse_claiming_age": 67,
            "spousal_topup_enabled": True,
            "benefit_reduction_pct": 0.22,
            "benefit_reduction_year": 2033,
            "cola_rate": 0.0,
        },
    )
    planner = RetirementPlanner.from_dict(cfg)
    # Age 66 (2026): primary claims at 66.5 -> 6 months active (0.5 yr) * 3000 * (1 - 6*5/900) * 12
    ss_p_2026 = planner.calculate_social_security(2026, planner.scenario.primary)
    expected_p_2026 = 3_000 * (1.0 - 6 * (5.0 / 900.0)) * 12 * 0.5
    assert ss_p_2026 == pytest.approx(expected_p_2026)

    # Age 67 (2027): spouse claims at 67 -> own 500 + 1000 spousal excess = 1500/mo = 18,000/yr
    ss_s_2027 = planner.calculate_social_security(2027, planner.scenario.spouse)
    assert ss_s_2027 == pytest.approx(18_000.0)

    # Year 2033: 22% trust-fund cut applies to both
    ss_s_2033 = planner.calculate_social_security(2033, planner.scenario.spouse)
    assert ss_s_2033 == pytest.approx(18_000.0 * 0.78)


def test_roth_conversion_withholding_rate_conserves_money_and_warns_under_59_5():
    cfg = _base_plan(
        primary={
            "name": "Alex",
            "birth_date": "1972-01-01",  # age 54 (< 59.5)
            "retirement_date": "2026-01-01",
            "longevity_age": 56,
        },
        spouse=None,
        economic={"inflation": 0.0, "equity_real_return": 0.0, "bond_real_return": 0.0},
        roth_conversions=[
            {
                "id": "rc1",
                "name": "Withheld conv",
                "source_account": "trad_ira",
                "target_account": "roth_ira",
                "start_date": "2026-01-01",
                "end_date": "2026-12-31",
                "annual_amount": 100_000,
                "withholding_rate": 0.25,
            }
        ],
    )
    rows = RetirementPlanner.from_dict(cfg).project_cash_flow()
    y2026 = rows[0]
    # 100k left trad_ira (400k -> 300k); net 75k entered roth_ira (100k -> 175k); 25k withheld toward taxes
    assert y2026["account_balances"]["trad_ira"] == pytest.approx(300_000.0)
    assert y2026["account_balances"]["roth_ira"] == pytest.approx(175_000.0)
    assert any("withholding before age 59.5" in w for w in y2026["model_warnings"])
    # Check conservation: total_assets + cumulative expenses + taxes == initial assets (1,000,000)
    total_assets = sum(y2026["account_balances"].values())
    assert total_assets + y2026["expenses"] + y2026["taxes"] == pytest.approx(1_000_000.0, abs=1.0)


def test_stress_scenarios_return_override_and_exclusions():
    cfg = _base_plan(
        primary={
            "name": "Alex",
            "birth_date": "1960-01-01",
            "retirement_date": "2026-01-01",
            "longevity_age": 70,
        },
        spouse=None,
        accounts=[
            {"id": "eq_a", "name": "Eq A", "type": "brokerage", "balance": 100_000, "cost_basis": 100_000, "asset_class": "equity"},
            {"id": "eq_ex", "name": "Eq Excluded", "type": "roth_ira", "balance": 100_000, "roth_contribution_basis": 100_000, "roth_first_contribution_year": 2015, "asset_class": "equity"},
            {"id": "cash", "name": "Cash", "type": "checking", "balance": 100_000, "growth_rate": 0.0},
        ],
        expenses=[],
        social_security={"primary_benefit_at_67": 0},
    )
    planner = RetirementPlanner.from_dict(cfg)
    gfc = STRESS_SCENARIOS["global_financial_crisis"]
    series = [
        {"equity": eq, "bond": bd, "inflation": inf}
        for eq, bd, inf in zip(gfc.equity_returns, gfc.bond_returns, gfc.inflation_rates)
    ]
    rows = planner.project_cash_flow(
        return_override_series=series,
        stress_start_year=2026,
        stress_exclude_accounts=["eq_ex"],
    )
    # Year 2027 (index 1 of GFC): nominal equity = -0.37, inflation = 0.038 -> real = (0.63/1.038)-1
    y0_eq = (1.0 + gfc.equity_returns[0]) / (1.0 + gfc.inflation_rates[0]) - 1.0
    y1_eq = (1.0 + gfc.equity_returns[1]) / (1.0 + gfc.inflation_rates[1]) - 1.0
    assert rows[0]["account_balances"]["eq_a"] == pytest.approx(100_000 * (1 + y0_eq))
    assert rows[1]["account_balances"]["eq_a"] == pytest.approx(100_000 * (1 + y0_eq) * (1 + y1_eq))
    # Excluded account grows at normal mean 5%
    assert rows[0]["account_balances"]["eq_ex"] == pytest.approx(105_000.0)
    # Cash remains flat at 100k
    assert rows[0]["account_balances"]["cash"] == pytest.approx(100_000.0)


def test_turnover_pct_realizes_capital_gains_and_steps_up_basis():
    cfg = _base_plan(
        spouse=None,
        state="TX",  # 0% state tax and 0% federal LTCG at $20k -> zero withdrawal needed for tax
        expenses=[],
        social_security={"primary_benefit_at_67": 0},
        accounts=[
            {
                "id": "tax_turn",
                "name": "Active Fund",
                "type": "brokerage",
                "balance": 100_000,
                "cost_basis": 60_000,
                "growth_rate": 0.0,
                "turnover_pct": 0.50,
            }
        ],
    )
    rows = RetirementPlanner.from_dict(cfg).project_cash_flow()
    # Unrealized gain = 40,000; 50% turnover = 20,000 realized CG in year 1; basis steps up to 80,000
    assert rows[0]["capital_gains_nominal"] == pytest.approx(20_000.0)
    assert rows[0]["taxable_basis_nominal"]["tax_turn"] == pytest.approx(80_000.0)


def test_pension_survivor_benefit_pct_and_no_fica():
    cfg = _base_plan(
        primary={
            "name": "Alex",
            "birth_date": "1960-01-01",
            "retirement_date": "2026-01-01",
            "longevity_age": 66,  # alive 2026, dead 2027+
        },
        spouse={
            "name": "Taylor",
            "birth_date": "1960-01-01",
            "retirement_date": "2026-01-01",
            "longevity_age": 70,  # survives to 2030
        },
        income_streams=[
            {
                "id": "pension1",
                "name": "State Pension",
                "owner": "primary",
                "monthly_amount": 5_000,  # $60k/yr
                "start_date": "2026-01-01",
                "end_date": "2040-12-31",
                "stream_type": "pension",
                "survivor_benefit_pct": 0.50,
            }
        ],
        expenses=[],
        social_security={"primary_benefit_at_67": 0, "spouse_benefit_at_67": 0},
    )
    rows = RetirementPlanner.from_dict(cfg).project_cash_flow()
    y2026 = next(r for r in rows if r["year"] == 2026)
    y2027 = next(r for r in rows if r["year"] == 2027)
    assert y2026["income"] == pytest.approx(60_000.0)
    assert y2026["payroll_tax"] == pytest.approx(0.0)  # pension never charged FICA
    assert y2027["income"] == pytest.approx(30_000.0)  # 50% survivor continuation


def test_periodic_expense_repeat_every_years():
    cfg = _base_plan(
        spouse=None,
        primary={
            "name": "Alex",
            "birth_date": "1960-01-01",
            "retirement_date": "2026-01-01",
            "longevity_age": 72,
        },
        expenses=[
            {
                "id": "car",
                "name": "New Car",
                "monthly_amount": 0,
                "one_time_amount": 30_000,
                "start_date": "2026-01-01",
                "end_date": "2032-12-31",
                "repeat_every_years": 3,
            }
        ],
        social_security={"primary_benefit_at_67": 0},
    )
    rows = RetirementPlanner.from_dict(cfg).project_cash_flow()
    by_yr = {r["year"]: r["expenses"] for r in rows}
    assert by_yr[2026] == pytest.approx(30_000.0)
    assert by_yr[2027] == pytest.approx(0.0)
    assert by_yr[2028] == pytest.approx(0.0)
    assert by_yr[2029] == pytest.approx(30_000.0)
    assert by_yr[2032] == pytest.approx(30_000.0)


def test_debt_amortization_and_relocation_new_state():
    cfg = _base_plan(
        spouse=None,
        state="CA",
        primary={
            "name": "Alex",
            "birth_date": "1960-01-01",
            "retirement_date": "2026-01-01",
            "longevity_age": 70,
        },
        expenses=[],
        social_security={"primary_benefit_at_67": 0},
        debts=[
            {
                "id": "auto_loan",
                "name": "Auto Loan",
                "debt_type": "auto",
                "balance": 12_000,
                "interest_rate": 0.0,
                "monthly_payment": 500,  # $6,000/yr -> paid off in 2 years
                "start_date": "2026-01-01",
            }
        ],
        housing_events=[
            {
                "id": "move_tx",
                "name": "Move to Texas",
                "event_date": "2027-06-01",
                "new_state": "TX",
            }
        ],
        roth_conversions=[
            {
                "id": "conv",
                "name": "Conv",
                "source_account": "trad_ira",
                "target_account": "roth_ira",
                "start_date": "2026-01-01",
                "end_date": "2028-12-31",
                "annual_amount": 100_000,
            }
        ],
    )
    planner = RetirementPlanner.from_dict(cfg)
    rows = planner.project_cash_flow()
    y2026 = next(r for r in rows if r["year"] == 2026)
    y2027 = next(r for r in rows if r["year"] == 2027)
    y2028 = next(r for r in rows if r["year"] == 2028)

    assert y2026["debt_balances_nominal"]["auto_loan"] == pytest.approx(6_000.0)
    assert y2027["debt_balances_nominal"]["auto_loan"] == pytest.approx(0.0)
    assert y2028["expenses"] == pytest.approx(0.0)

    assert y2026["active_state"] == "CA"
    assert y2026["state_tax"] > 0.0
    assert y2027["active_state"] == "TX"
    assert y2027["state_tax"] == pytest.approx(0.0)
    assert planner.scenario.state == "CA"  # never mutated

    # Verify collect_projections=False matches True
    fast = planner.run_single_simulation(return_volatility=0.0, collect_projections=False)
    proj = planner.run_single_simulation(return_volatility=0.0, collect_projections=True)
    assert fast["final_net_worth"] == pytest.approx(proj["final_net_worth"])
    assert fast["lifetime_taxes"] == pytest.approx(proj["lifetime_taxes"])


def test_reverse_mortgage_hecm_backstop_and_sale_payoff():
    cfg = _base_plan(
        spouse=None,
        primary={
            "name": "Alex",
            "birth_date": "1960-01-01",
            "retirement_date": "2026-01-01",
            "longevity_age": 70,
        },
        economic={"inflation": 0.0, "equity_real_return": 0.0, "bond_real_return": 0.0, "housing_appreciation": 0.0},
        accounts=[
            {"id": "cash", "name": "Cash", "type": "checking", "balance": 10_000, "growth_rate": 0.0},
            {"id": "home", "name": "Home", "type": "real_estate", "balance": 500_000, "growth_rate": 0.0, "liquid": False},
        ],
        expenses=[
            {
                "id": "living",
                "name": "Living",
                "monthly_amount": 5_000,  # $60k/yr
                "start_date": "2026-01-01",
                "end_date": "2030-12-31",
            }
        ],
        social_security={"primary_benefit_at_67": 0},
        reverse_mortgages=[
            {
                "id": "hecm1",
                "name": "HECM",
                "property_id": "home",
                "start_year": 2026,
                "ltv_pct": 0.50,  # $250k initial limit
                "interest_rate": 0.05,
                "mip_rate": 0.005,
                "annual_draw": 0.0,
                "use_as_liquidity_backstop": True,
                "credit_line_growth": True,
            }
        ],
        housing_events=[
            {
                "id": "sell_home",
                "name": "Sell Home",
                "event_date": "2028-06-01",
                "sale_price": 500_000,
                "property_id": "home",
                "goes_to_account": "cash",
            }
        ],
    )
    rows = RetirementPlanner.from_dict(cfg).project_cash_flow()
    y2026 = next(r for r in rows if r["year"] == 2026)
    y2028 = next(r for r in rows if r["year"] == 2028)
    # In 2026, cash covers 10k and HECM backstop covers 50k shortfall -> no depletion shortfall!
    assert y2026["portfolio_depletion_shortfall"] == pytest.approx(0.0)
    assert y2026["hecm_loan_balances_nominal"]["hecm1"] == pytest.approx(50_000.0)
    # In 2028, home sale pays off HECM and closes it
    assert y2028["hecm_loan_balances_nominal"]["hecm1"] == pytest.approx(0.0)


def test_medicare_estimator_and_ltc_deterministic_and_sharded_mc_parity():
    cfg = _base_plan(
        primary={
            "name": "Alex",
            "birth_date": "1956-01-01",  # age 70 in 2026
            "retirement_date": "2020-01-01",
            "longevity_age": 82,
        },
        spouse=None,
        medicare_config={
            "mode": "estimator",
            "part_b_monthly": 185.0,
            "part_d_monthly": 45.0,
            "medigap_monthly": 200.0,
        },
        ltc_config={
            "base_probability": 0.10,
            "min_duration": 1,
            "max_duration": 3,
            "mean_duration": 2.0,
            "annual_cost": 100_000,
            "start_age": 75,
            "end_age": 82,
            "ltc_inflation": 0.05,
            "copay_pct": 1.0,
            "asset_shield": 200_000,
        },
    )
    planner = RetirementPlanner.from_dict(cfg)
    rows = planner.project_cash_flow()
    y2026 = next(r for r in rows if r["year"] == 2026)
    y2031 = next(r for r in rows if r["primary_age"] == 75)
    assert y2026["medicare_base_expenses"] == pytest.approx(
        estimate_medicare_annual_cost(cfg["medicare_config"], 1, 0.04, 0)
    )
    assert y2026["ltc_expenses"] == pytest.approx(0.0)
    assert y2031["ltc_expenses"] > 0.0

    # Sharded MC parity with LTCConfig + JSON worker round-trip
    mc = MonteCarloEngine(planner)
    single = mc.run(num_simulations=16, method="gaussian", seed=42, stochastic=True)
    prep = mc.prepare_run(num_simulations=16, method="gaussian", seed=42, stochastic=True)
    assert prep["ltc_events"] is not None
    # JSON round-trip of ltc_events
    ltc_rt = json.loads(json.dumps(prep["ltc_events"]))
    shocks = prep["shocks"]
    death_ages = prep["death_ages"]
    chunk_a = mc.run_chunk(
        6, method="gaussian", stochastic=True,
        shocks_chunk=shocks[:6], death_ages=death_ages[:6], ltc_events=ltc_rt[:6],
    )
    chunk_b = mc.run_chunk(
        10, method="gaussian", stochastic=True,
        shocks_chunk=shocks[6:], death_ages=death_ages[6:], ltc_events=ltc_rt[6:],
    )
    sharded = mc.aggregate_results(
        chunk_a + chunk_b,
        effective_seed=prep["effective_seed"],
        method="gaussian",
        scenario="mean",
        num_simulations=16,
        stochastic=True,
        return_volatility=0.15,
        stress_level=0.0,
    )
    assert sharded == single


def test_ltc_insurance_premium_and_home_equity_hecm_funding():
    # 1. Insurance funding mode charges premium in pre-onset years
    cfg_ins = _base_plan(
        spouse=None,
        state="TX",
        primary={
            "name": "Alex",
            "birth_date": "1960-01-01",
            "retirement_date": "2026-01-01",
            "longevity_age": 70,
        },
        expenses=[],
        social_security={"primary_benefit_at_67": 0},
        ltc_config={
            "base_probability": 0.02,
            "annual_cost": 100_000,
            "start_age": 75,
            "end_age": 95,
            "copay_pct": 1.0,
        },
        ltc_funding_mode="insurance",
        ltc_insurance_annual_premium=3_500.0,
    )
    rows_ins = RetirementPlanner.from_dict(cfg_ins).project_cash_flow()
    assert rows_ins[0]["ltc_expenses"] == pytest.approx(3_500.0)

    # 2. Home equity LTC funding draws from HECM before liquid portfolio
    cfg_he = _base_plan(
        spouse=None,
        state="TX",
        primary={
            "name": "Alex",
            "birth_date": "1951-01-01",  # age 75 in 2026
            "retirement_date": "2020-01-01",
            "longevity_age": 76,
        },
        economic={"inflation": 0.0, "equity_real_return": 0.0, "bond_real_return": 0.0, "housing_appreciation": 0.0},
        accounts=[
            {"id": "cash", "name": "Cash", "type": "checking", "balance": 100_000, "growth_rate": 0.0},
            {"id": "home", "name": "Home", "type": "real_estate", "balance": 400_000, "growth_rate": 0.0, "liquid": False},
        ],
        expenses=[],
        social_security={"primary_benefit_at_67": 0},
        ltc_config={
            "base_probability": 0.10,
            "annual_cost": 100_000,
            "start_age": 75,
            "end_age": 95,
            "copay_pct": 1.0,
        },
        ltc_funding_mode="home_equity",
        reverse_mortgages=[
            {
                "id": "hecm1",
                "name": "HECM",
                "property_id": "home",
                "start_year": 2026,
                "ltv_pct": 0.50,
                "annual_draw": 5_000.0,
            }
        ],
    )
    rows_he = RetirementPlanner.from_dict(cfg_he).project_cash_flow()
    # Expected LTC = 0.10 * 100k = 10k (paid by HECM) + 5k scheduled draw = 15k HECM balance; cash untouched!
    assert rows_he[0]["ltc_expenses"] == pytest.approx(10_000.0)
    assert rows_he[0]["hecm_loan_balances_nominal"]["hecm1"] == pytest.approx(15_000.0)
    assert rows_he[0]["account_balances"]["cash"] >= 100_000.0


def test_validation_catches_invalid_phase2_phase3_fields():
    bad = _base_plan(
        withdrawal_order_mode="invalid_mode",
        withdrawal_order=["nonexistent"],
        ltc_funding_mode="magic",
        debts=[{"id": "d1", "balance": -100, "interest_rate": 1.5, "monthly_payment": 50}],
        reverse_mortgages=[{"id": "r1", "mip_rate": 0.5}],
        housing_events=[{"id": "h1", "name": "Move", "event_date": "2028-01-01", "new_state": "Texas"}],
        roth_conversions=[{
            "id": "rc1", "name": "RC", "source_account": "trad_ira", "target_account": "roth_ira",
            "start_date": "2026-01-01", "end_date": "2026-12-31", "annual_amount": 10000, "withholding_rate": 0.8,
        }],
    )
    res = validate_config(bad)
    assert not res.valid
    paths = {e.path for e in res.errors}
    assert "$.withdrawal_order_mode" in paths
    assert "$.withdrawal_order[0]" in paths
    assert "$.ltc_funding_mode" in paths
    assert "$.debts[0].balance" in paths
    assert "$.debts[0].interest_rate" in paths
    assert "$.reverse_mortgages[0].mip_rate" in paths
    assert "$.housing_events[0].new_state" in paths
    assert "$.roth_conversions[0].withholding_rate" in paths


def test_zero_pypi_wheel_imports_clean_in_m1_modules():
    """Verify M1 src/ modules never import click, tabulate, matplotlib, or reportlab."""
    code = """
import sys
for mod in ("click", "tabulate", "matplotlib", "reportlab"):
    sys.modules[mod] = None
import retirement_planner.models
import retirement_planner.config.loader
import retirement_planner.config.validation
import retirement_planner.config.readiness
import retirement_planner.projection.withdrawals
import retirement_planner.contributions
import retirement_planner.access
import retirement_planner.fixes
import retirement_planner.household
import retirement_planner.engine
import retirement_planner.simulators
import retirement_planner.ltc_solver
import retirement_planner.provenance
"""
    proc = subprocess.run(
        [sys.executable, "-c", code],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
