"""CLI tests for Phase 2 & Phase 3 JSON-emitting analyzer commands."""
from __future__ import annotations

import json

from click.testing import CliRunner

from retirement_planner.cli import main
from retirement_planner.engine import RetirementPlanner
from retirement_planner.guardrails import compute_spending_guardrails
from retirement_planner.market_risk import run_market_risk_stress
from retirement_planner.roth_explorer import optimize_roth_conversions


def _cli_plan():
    return {
        "name": "CLI Parity Plan",
        "start_year": 2026,
        "state": "CA",
        "primary": {
            "name": "Alex",
            "birth_date": "1964-01-01",
            "retirement_date": "2028-01-01",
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
                "balance": 400_000,
                "cost_basis": 250_000,
                "equity_pct": 0.70,
            },
            {
                "id": "trad_ira",
                "name": "Traditional IRA",
                "type": "trad_ira",
                "tax_treatment": "pre_tax",
                "balance": 600_000,
                "equity_pct": 0.60,
            },
            {
                "id": "roth_ira",
                "name": "Roth IRA",
                "type": "roth_ira",
                "tax_treatment": "roth",
                "balance": 100_000,
                "roth_contribution_basis": 100_000,
                "roth_first_contribution_year": 2015,
                "equity_pct": 0.90,
            },
        ],
        "income_streams": [
            {
                "id": "salary",
                "name": "Salary",
                "owner": "primary",
                "monthly_amount": 10_000,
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
                "monthly_amount": 6_000,
                "start_date": "2026-01-01",
                "end_date": "2055-12-31",
            }
        ],
        "debts": [
            {
                "id": "auto",
                "name": "Auto Loan",
                "debt_type": "auto",
                "balance": 15_000,
                "interest_rate": 0.06,
                "monthly_payment": 450,
                "start_date": "2026-01-01",
            }
        ],
        "social_security": {
            "primary_benefit_at_67": 2_800,
            "primary_claiming_age": 67,
            "spouse_benefit_at_67": 0,
        },
        "savings_order": ["brokerage"],
        "surplus_account_id": "brokerage",
    }


def test_cli_roth_explore_guardrails_market_risk_parity(tmp_path):
    plan_path = tmp_path / "plan.json"
    plan_path.write_text(json.dumps(_cli_plan()))
    runner = CliRunner()
    planner = RetirementPlanner.from_config(str(plan_path))

    # 1. roth-explore JSON + parity
    r1 = runner.invoke(
        main,
        ["roth-explore", "-c", str(plan_path), "--objective", "fill_bracket", "--target-bracket", "0.22", "--format", "json"],
    )
    assert r1.exit_code == 0, r1.output
    data1 = json.loads(r1.output)
    py1 = optimize_roth_conversions(planner, objective="fill_bracket", target_bracket=0.22)
    assert data1 == py1

    # 2. guardrails JSON + parity + --output
    out_g = tmp_path / "guardrails.json"
    r2 = runner.invoke(
        main,
        ["guardrails", "-c", str(plan_path), "--floor", "0.85", "--ceiling", "1.15", "--format", "json", "-o", str(out_g)],
    )
    assert r2.exit_code == 0, r2.output
    data2 = json.loads(out_g.read_text())
    py2 = compute_spending_guardrails(planner, floor_pct=0.85, ceiling_pct=1.15)
    assert data2 == py2

    # 3. market-risk JSON + parity
    r3 = runner.invoke(
        main,
        ["market-risk", "-c", str(plan_path), "--scenario", "global_financial_crisis", "--exclude-accounts", "roth_ira", "--format", "json"],
    )
    assert r3.exit_code == 0, r3.output
    data3 = json.loads(r3.output)
    py3 = run_market_risk_stress(planner, scenario_id="global_financial_crisis", exclude_accounts=["roth_ira"])
    assert data3 == py3


def test_cli_solve_debt_payoff_and_holdings_analyze(tmp_path):
    plan_path = tmp_path / "plan.json"
    plan_path.write_text(json.dumps(_cli_plan()))
    csv_path = tmp_path / "holdings.csv"
    csv_path.write_text(
        "Account ID,Symbol,Description,Current Value,Expense Ratio,Asset Class\n"
        "brokerage,VTI,Vanguard Total Stock,300000,0.03%,us_equity\n"
        "trad_ira,BND,Vanguard Total Bond,600000,0.03%,bond\n"
    )
    runner = CliRunner()

    # 4. solve JSON
    r4 = runner.invoke(
        main,
        ["solve", "-c", str(plan_path), "--lever", "spending", "--target-success", "0.90", "--simulations", "25", "--seed", "42", "--format", "json"],
    )
    assert r4.exit_code == 0, r4.output
    d4 = json.loads(r4.output)
    assert d4["lever"] == "spending"
    assert "candidate_config_patch" in d4

    # 5. debt-payoff JSON + table
    r5 = runner.invoke(
        main,
        ["debt-payoff", "-c", str(plan_path), "--extra-monthly", "200", "--format", "json"],
    )
    assert r5.exit_code == 0, r5.output
    d5 = json.loads(r5.output)
    assert d5["strategies"]["avalanche"]["months_saved_vs_current"] > 0

    # 6. holdings-analyze JSON
    r6 = runner.invoke(
        main,
        ["holdings-analyze", "-c", str(plan_path), "--csv", str(csv_path), "--target-equity", "0.60", "--format", "json"],
    )
    assert r6.exit_code == 0, r6.output
    d6 = json.loads(r6.output)
    assert d6["total_value"] == 900_000.0
    assert abs(d6["effective_equity_pct"] - 300_000 / 900_000) < 1e-4
    assert len(d6["asset_location_recommendations"]) > 0

    # Also verify table output succeeds on all commands
    for args in (
        ["roth-explore", "-c", str(plan_path)],
        ["guardrails", "-c", str(plan_path)],
        ["market-risk", "-c", str(plan_path)],
        ["debt-payoff", "-c", str(plan_path)],
        ["holdings-analyze", "-c", str(plan_path), "--csv", str(csv_path)],
    ):
        res = runner.invoke(main, args)
        assert res.exit_code == 0, res.output
