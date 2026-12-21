"""Regression tests for Phase 1 telemetry and config wiring."""
from __future__ import annotations

import pytest

from retirement_planner import RetirementPlanner
from retirement_planner.config.validation import validate_config


def _base_config(**overrides):
    cfg = {
        "name": "Phase 1 telemetry test",
        "start_year": 2026,
        "state": "CA",
        "primary": {
            "name": "Alex",
            "birth_date": "1958-01-01",
            "retirement_date": "2026-01-01",
            "longevity_age": 78,
            "coverage_type": "medicare",
        },
        "spouse": None,
        "economic": {
            "inflation": 0.025,
            "equity_real_return": 0.06,
            "equity_real_return_optimistic": 0.08,
            "equity_real_return_pessimistic": 0.03,
            "bond_real_return": 0.025,
        },
        "accounts": [
            {
                "id": "brokerage",
                "name": "Brokerage",
                "type": "brokerage",
                "tax_treatment": "taxable",
                "balance": 500_000,
                "cost_basis": 300_000,
            },
            {
                "id": "trad_ira",
                "name": "Traditional IRA",
                "type": "trad_ira",
                "tax_treatment": "pre_tax",
                "balance": 1_200_000,
            },
            {
                "id": "roth_ira",
                "name": "Roth IRA",
                "type": "roth_ira",
                "tax_treatment": "roth",
                "balance": 150_000,
                "roth_contribution_basis": 100_000,
                "roth_first_contribution_year": 2015,
            },
        ],
        "income_streams": [],
        "expenses": [
            {
                "id": "living",
                "name": "Living",
                "monthly_amount": 8_000,
                "start_date": "2026-01-01",
                "end_date": "2036-12-31",
                "is_must_spend": True,
            }
        ],
        "roth_conversions": [
            {
                "id": "conv_1",
                "name": "Bridge conversion",
                "source_account": "trad_ira",
                "target_account": "roth_ira",
                "start_date": "2026-01-01",
                "end_date": "2028-12-31",
                "annual_amount": 250_000,
            }
        ],
        "social_security": {
            "primary_benefit_at_67": 2500,
            "primary_claiming_age": 67,
        },
        "glidepath": {
            "equity_by_age": {"60": 0.6, "70": 0.5, "80": 0.4},
            "pre_retirement_years": 2,
            "post_retirement_years": 2,
            "tent_equity_pct": 0.35,
            "tent_ramp_years": 2,
        },
        "withdrawal_strategy": "guardrails",
        "guardrail_floor_pct": 0.85,
        "guardrail_ceiling_pct": 1.15,
    }
    cfg.update(overrides)
    return cfg


def test_loader_wires_coverage_type_and_guardrail_bounds():
    planner = RetirementPlanner.from_dict(_base_config())
    assert planner.scenario.primary.coverage_type == "medicare"
    assert planner.scenario.guardrail_floor_pct == pytest.approx(0.85)
    assert planner.scenario.guardrail_ceiling_pct == pytest.approx(1.15)


def test_validation_rejects_invalid_coverage_and_guardrail_bounds():
    bad_cov = _base_config()
    bad_cov["primary"]["coverage_type"] = "bogus"
    res = validate_config(bad_cov)
    assert not res.valid
    assert any("coverage_type" in e.path for e in res.errors)

    bad_guard = _base_config(guardrail_floor_pct=1.2, guardrail_ceiling_pct=1.1)
    res2 = validate_config(bad_guard)
    assert not res2.valid
    assert any("guardrail_floor_pct" in e.path for e in res2.errors)


def test_deterministic_telemetry_emits_tax_breakdown_rmd_irmaa_roth_and_equity():
    planner = RetirementPlanner.from_dict(_base_config())
    rows = planner.project_cash_flow()
    assert len(rows) > 0

    for row in rows:
        # Tax components reconcile with total taxes in active convention
        component_sum = row["federal_tax"] + row["state_tax"] + row["payroll_tax"]
        assert component_sum == pytest.approx(row["taxes"], abs=1e-2)
        assert 0.0 <= row["effective_tax_rate"] <= 1.0
        assert 0.0 <= row["marginal_federal_rate"] <= 0.5
        assert 0.0 <= row["effective_equity_pct"] <= 1.0
        assert isinstance(row["investment_growth_by_account"], dict)

    # Roth conversions executed in 2026-2028
    y2026 = next(r for r in rows if r["year"] == 2026)
    assert y2026["roth_conversions_executed"] == pytest.approx(250_000, rel=1e-3)
    assert y2026["roth_conversions_by_account"]["trad_ira"] == pytest.approx(250_000, rel=1e-3)

    # Bond tent active around retirement age 68 (ret_age=68, post=2 -> 0.35 equity)
    assert y2026["effective_equity_pct"] == pytest.approx(0.35, abs=1e-6)

    # High MAGI in 2026 triggers IRMAA surcharge two years later (2028) for Medicare-covered adult
    y2028 = next(r for r in rows if r["year"] == 2028)
    assert y2028["irmaa_magi_lookback_nominal"] > 220_000
    assert y2028["irmaa_surcharge"] > 0.0

    # RMD kicks in at age 73 (2031 for 1958 birth year)
    y2031 = next(r for r in rows if r["primary_age"] == 73)
    assert y2031["rmd_total"] > 0.0
    assert y2031["rmd_by_account"].get("trad_ira", 0.0) == pytest.approx(y2031["rmd_total"])


def test_optimistic_mean_pessimistic_projections_diverge():
    planner = RetirementPlanner.from_dict(_base_config())
    pess = planner.project_cash_flow(scenario_name="pessimistic")[-1]["net_worth"]
    mean = planner.project_cash_flow(scenario_name="mean")[-1]["net_worth"]
    opt = planner.project_cash_flow(scenario_name="optimistic")[-1]["net_worth"]
    assert pess < mean < opt


def test_marginal_rate_is_zero_when_ordinary_taxable_is_zero_and_windfall_auto_routes():
    cfg = _base_config(
        roth_conversions=[],
        social_security={"primary_benefit_at_67": 0, "primary_claiming_age": 67},
        windfalls=[
            {
                "id": "wf_auto",
                "name": "Auto-routed windfall",
                "amount": 100_000,
                "date": "2027-06-01",
                "goes_to_account": "",
                "is_taxable": True,
            }
        ],
    )
    # Only Roth account + brokerage so year 2026 has 0 ordinary taxable income
    cfg["accounts"] = [
        {
            "id": "brokerage",
            "name": "Brokerage",
            "type": "brokerage",
            "tax_treatment": "taxable",
            "balance": 500_000,
            "cost_basis": 500_000,
        },
        {
            "id": "roth_ira",
            "name": "Roth IRA",
            "type": "roth_ira",
            "tax_treatment": "roth",
            "balance": 500_000,
            "roth_contribution_basis": 500_000,
            "roth_first_contribution_year": 2015,
        },
    ]
    rows = RetirementPlanner.from_dict(cfg).project_cash_flow()
    y2026 = next(r for r in rows if r["year"] == 2026)
    assert y2026["marginal_federal_rate"] == 0.0
    # Auto-routed taxable windfall in 2027 is deposited and keeps effective_tax_rate sane (< 1.0)
    y2027 = next(r for r in rows if r["year"] == 2027)
    assert y2027["taxes"] > 0.0
    assert 0.0 < y2027["effective_tax_rate"] < 0.6

