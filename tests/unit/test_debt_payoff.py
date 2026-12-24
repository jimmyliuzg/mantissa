"""Unit tests for debt_payoff.py (Avalanche vs Snowball vs Current)."""
from __future__ import annotations

from datetime import date

from retirement_planner.debt_payoff import debt_payoff_compare
from retirement_planner.models import Debt, Mortgage


def test_avalanche_saves_more_interest_than_snowball():
    debts = [
        Debt(id="card", name="Credit Card", debt_type="credit_card", balance=8_000, interest_rate=0.22, monthly_payment=250),
        Debt(id="auto", name="Auto Loan", debt_type="auto", balance=5_000, interest_rate=0.05, monthly_payment=200),
        Debt(id="student", name="Student Loan", debt_type="student", balance=18_000, interest_rate=0.065, monthly_payment=300),
    ]
    res = debt_payoff_compare(debts, extra_monthly=300.0, start_year=2026)
    cur = res["strategies"]["current"]
    ava = res["strategies"]["avalanche"]
    sno = res["strategies"]["snowball"]

    assert cur["paid_off"] is True
    assert ava["paid_off"] is True
    assert sno["paid_off"] is True
    assert ava["total_interest"] <= sno["total_interest"]
    assert ava["total_interest"] < cur["total_interest"]
    assert ava["interest_saved_vs_current"] > 0
    assert ava["months_saved_vs_current"] > 0
    assert len(res["annual_balances"]) >= 2
    assert res["annual_balances"][0]["year"] == 2026


def test_deterministic_tie_breaking():
    debts = [
        Debt(id="b_loan", name="Loan B", balance=5_000, interest_rate=0.10, monthly_payment=150),
        Debt(id="a_loan", name="Loan A", balance=5_000, interest_rate=0.10, monthly_payment=150),
    ]
    res = debt_payoff_compare(debts, extra_monthly=200.0, start_year=2026)
    ava_per = {d["id"]: d["months"] for d in res["strategies"]["avalanche"]["per_debt_payoff"]}
    assert ava_per["a_loan"] <= ava_per["b_loan"]


def test_negative_amortization_warning_and_600_month_cap():
    debts = [
        Debt(id="neg", name="Balloon Card", balance=20_000, interest_rate=0.24, monthly_payment=200),  # interest = $400/mo
    ]
    res = debt_payoff_compare(debts, extra_monthly=0.0, start_year=2026)
    cur = res["strategies"]["current"]
    assert cur["paid_off"] is False
    assert cur["payoff_year"] is None
    assert cur["months_to_payoff"] == 600
    assert any("non-amortizing" in w.lower() or "negatively" in w.lower() for w in res["warnings"])


def test_include_mortgages_and_empty_debts():
    mort = Mortgage(
        id="m1",
        name="Primary Mortgage",
        property_id="home",
        balance=100_000,
        interest_rate=0.06,
        monthly_payment=1_000,
        start_date=date(2026, 1, 1),
        end_date=date(2056, 1, 1),
    )
    res_with_m = debt_payoff_compare([], mortgages=[mort], extra_monthly=250.0, include_mortgages=True, start_year=2026)
    assert res_with_m["strategies"]["avalanche"]["months_to_payoff"] < res_with_m["strategies"]["current"]["months_to_payoff"]

    res_empty = debt_payoff_compare([], include_mortgages=False, start_year=2026)
    assert res_empty["strategies"]["current"]["paid_off"] is True
    assert res_empty["annual_balances"] == []
