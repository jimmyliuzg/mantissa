"""Unit tests for Phase 3 withdrawal modes, exemptions, inherited 10-yr RMD, and workplace accounts."""
from __future__ import annotations

from datetime import date

import pytest

from retirement_planner import RetirementPlanner
from retirement_planner.config.validation import validate_config
from retirement_planner.models import (
    ACCOUNT_TAX_DEFAULTS,
    Account,
)
from retirement_planner.projection.withdrawals import CostBasisTracker, WithdrawalEngine


def _make_accounts():
    return {
        "taxable": Account(
            id="taxable",
            name="Brokerage",
            account_type="brokerage",
            tax_treatment="taxable",
            balance=100_000.0,
            cost_basis=80_000.0,
        ),
        "trad_ira": Account(
            id="trad_ira",
            name="Trad IRA",
            account_type="trad_ira",
            tax_treatment="pre_tax",
            balance=200_000.0,
        ),
        "roth_ira": Account(
            id="roth_ira",
            name="Roth IRA",
            account_type="roth_ira",
            tax_treatment="roth",
            balance=100_000.0,
            roth_contribution_basis=100_000.0,
            roth_first_contribution_year=2015,
        ),
    }


def test_account_tax_defaults_include_phase3_types():
    assert ACCOUNT_TAX_DEFAULTS["403b"] == "pre_tax"
    assert ACCOUNT_TAX_DEFAULTS["457b"] == "pre_tax"
    assert ACCOUNT_TAX_DEFAULTS["roth_403b"] == "roth"
    assert ACCOUNT_TAX_DEFAULTS["roth_457b"] == "roth"
    assert ACCOUNT_TAX_DEFAULTS["inherited_ira"] == "pre_tax"
    assert ACCOUNT_TAX_DEFAULTS["inherited_roth_ira"] == "roth"
    assert ACCOUNT_TAX_DEFAULTS["business"] == "taxable"


def test_business_defaults_to_non_liquid_in_loader():
    cfg = {
        "name": "Business test",
        "start_year": 2026,
        "primary": {
            "name": "Alex",
            "birth_date": "1970-01-01",
            "retirement_date": "2035-01-01",
            "longevity_age": 90,
        },
        "accounts": [
            {"id": "biz", "name": "Private Biz", "type": "business", "balance": 500_000},
            {"id": "biz_liq", "name": "Liquid Biz", "type": "business", "balance": 50_000, "liquid": True},
        ],
    }
    res = validate_config(cfg)
    assert res.valid
    planner = RetirementPlanner.from_dict(cfg)
    assert planner.accounts["biz"].liquid is False
    assert planner.accounts["biz_liq"].liquid is True


def test_custom_withdrawal_order_and_fallback():
    accounts = _make_accounts()
    balances = {aid: a.balance for aid, a in accounts.items()}
    cb = CostBasisTracker({"taxable": 80_000.0})
    we = WithdrawalEngine(
        accounts,
        cb,
        access_policy="unrestricted",
        start_year=2026,
        withdrawal_order_mode="custom",
        withdrawal_order=["roth_ira", "trad_ira"],
    )
    wds = we.execute_withdrawals(150_000.0, balances, 2026, 65, 65)
    by_acc = {w.account_id: w.amount for w in wds}
    assert by_acc["roth_ira"] == pytest.approx(100_000.0)
    assert by_acc["trad_ira"] == pytest.approx(50_000.0)
    assert "taxable" not in by_acc
    assert balances["roth_ira"] == pytest.approx(0.0)
    assert balances["trad_ira"] == pytest.approx(150_000.0)
    assert balances["taxable"] == pytest.approx(100_000.0)

    # Now draw 300k: drains roth_ira (0), trad_ira (150k), and falls back to taxable (100k)
    wds2 = we.execute_withdrawals(250_000.0, balances, 2026, 65, 65)
    by_acc2 = {w.account_id: w.amount for w in wds2}
    assert by_acc2["trad_ira"] == pytest.approx(150_000.0)
    assert by_acc2["taxable"] == pytest.approx(100_000.0)


def test_proportional_withdrawal_mode_single_pass():
    accounts = _make_accounts()
    balances = {aid: a.balance for aid, a in accounts.items()}  # total = 400k (25%, 50%, 25%)
    cb = CostBasisTracker({"taxable": 80_000.0})
    we = WithdrawalEngine(
        accounts,
        cb,
        access_policy="unrestricted",
        start_year=2026,
        withdrawal_order_mode="proportional",
    )
    wds = we.execute_withdrawals(100_000.0, balances, 2026, 65, 65)
    assert len(wds) == 3  # single-pass: exactly 1 WithdrawalResult per account
    by_acc = {w.account_id: w.amount for w in wds}
    assert by_acc["taxable"] == pytest.approx(25_000.0)
    assert by_acc["trad_ira"] == pytest.approx(50_000.0)
    assert by_acc["roth_ira"] == pytest.approx(25_000.0)
    # 25% of taxable sold -> 25% of 80k basis consumed -> 60k remaining
    assert cb.get_basis("taxable") == pytest.approx(60_000.0)


def test_proportional_penny_residual_cleanup():
    accounts = {
        "a": Account("a", "A", "brokerage", "taxable", 100_000.0, cost_basis=100_000.0),
        "b": Account("b", "B", "brokerage", "taxable", 100_000.0, cost_basis=100_000.0),
        "c": Account("c", "C", "brokerage", "taxable", 100_000.0, cost_basis=100_000.0),
    }
    balances = {aid: a.balance for aid, a in accounts.items()}
    cb = CostBasisTracker({aid: 100_000.0 for aid in accounts})
    we = WithdrawalEngine(accounts, cb, access_policy="unrestricted", start_year=2026, withdrawal_order_mode="proportional")
    wds = we.execute_withdrawals(100_000.0, balances, 2026, 65, 65)
    assert sum(w.amount for w in wds) == pytest.approx(100_000.0, abs=1e-10)


def test_exclude_from_withdrawals_skips_voluntary_but_allows_rmd_and_no_false_access_fail():
    cfg = {
        "name": "Exclude test",
        "start_year": 2026,
        "primary": {
            "name": "Pat",
            "birth_date": "1972-01-01",  # age 54 (< 59.5)
            "retirement_date": "2026-01-01",
            "longevity_age": 56,
        },
        "economic": {"equity_real_return": 0.0, "bond_real_return": 0.0, "inflation": 0.0},
        "accounts": [
            {
                "id": "protected_ira",
                "name": "Protected IRA",
                "type": "trad_ira",
                "balance": 500_000,
                "exclude_from_withdrawals": True,
            },
            {
                "id": "cash",
                "name": "Cash",
                "type": "checking",
                "balance": 200_000,
                "growth_rate": 0.0,
            },
        ],
        "expenses": [
            {
                "id": "living",
                "name": "Living",
                "monthly_amount": 3_000,
                "start_date": "2026-01-01",
                "end_date": "2030-12-31",
            }
        ],
        "social_security": {"primary_benefit_at_67": 0},
    }
    rows = RetirementPlanner.from_dict(cfg).project_cash_flow()
    # protected_ira is excluded from liquid_economic_ids so restricted_spending_balance is 0 and access is met
    assert rows[0]["restricted_spending_balance"] == pytest.approx(0.0)
    assert rows[0]["account_access_met"] is True
    assert rows[0]["account_balances"]["protected_ira"] == pytest.approx(500_000.0)

    # Now test RMD age 75 with exclude_from_withdrawals=True: RMD still executes!
    cfg["primary"]["birth_date"] = "1950-01-01"
    cfg["primary"]["longevity_age"] = 77
    rows_rmd = RetirementPlanner.from_dict(cfg).project_cash_flow()
    assert rows_rmd[0]["rmd_total"] > 0.0
    assert rows_rmd[0]["rmd_by_account"]["protected_ira"] > 0.0


def test_early_withdrawal_exempt_and_457b_separation_rule():
    accounts = {
        "rule55_401k": Account(
            id="rule55_401k",
            name="Rule 55 401k",
            account_type="401k",
            tax_treatment="pre_tax",
            balance=100_000.0,
            early_withdrawal_exempt=True,
        ),
        "plan_457b": Account(
            id="plan_457b",
            name="457b",
            account_type="457b",
            tax_treatment="pre_tax",
            balance=100_000.0,
        ),
        "locked_ira": Account(
            id="locked_ira",
            name="Locked IRA",
            account_type="trad_ira",
            tax_treatment="pre_tax",
            balance=100_000.0,
        ),
    }
    cb = CostBasisTracker()
    we = WithdrawalEngine(
        accounts,
        cb,
        access_policy="penalty_free",
        birth_dates={"primary": date(1972, 1, 1)},  # age 54 in 2026
        start_year=2026,
        retirement_dates={"primary": date(2028, 1, 1)},
    )
    we.rmd_year = 2026
    we.sale_date = date(2026, 1, 1)
    we.owner_ages = {"primary": 54, "spouse": 54}
    # Before retirement: rule55_401k is exempt; 457b is not separated yet; locked_ira is < 59.5
    assert we.available(accounts["rule55_401k"], 100_000.0) == 100_000.0
    assert we.available(accounts["plan_457b"], 100_000.0) == 0.0
    assert we.available(accounts["locked_ira"], 100_000.0) == 0.0

    # After separation/retirement in 2028 (age 56 < 59.5): 457b becomes available!
    we.rmd_year = 2028
    we.sale_date = date(2028, 1, 1)
    we.owner_ages = {"primary": 56, "spouse": 56}
    assert we.available(accounts["plan_457b"], 100_000.0) == 100_000.0
    assert we.available(accounts["locked_ira"], 100_000.0) == 0.0


def test_inherited_ira_and_inherited_roth_10yr_depletion_without_double_rmd():
    cfg = {
        "name": "Inherited 10-yr test",
        "start_year": 2026,
        "primary": {
            "name": "Heir",
            "birth_date": "1951-01-01",  # age 75 (own RMD age too, to verify no double distribution!)
            "retirement_date": "2020-01-01",
            "longevity_age": 87,
        },
        "economic": {"equity_real_return": 0.0, "bond_real_return": 0.0, "inflation": 0.0},
        "accounts": [
            {
                "id": "inh_trad",
                "name": "Inherited IRA",
                "type": "inherited_ira",
                "balance": 110_000,
                "growth_rate": 0.0,
                "inherited_start_year": 2026,
            },
            {
                "id": "inh_roth",
                "name": "Inherited Roth IRA",
                "type": "inherited_roth_ira",
                "balance": 55_000,
                "growth_rate": 0.0,
                "inherited_start_year": 2026,
            },
            {
                "id": "cash",
                "name": "Checking",
                "type": "checking",
                "balance": 10_000,
                "growth_rate": 0.0,
            },
        ],
        "expenses": [],
        "social_security": {"primary_benefit_at_67": 0},
    }
    rows = RetirementPlanner.from_dict(cfg).project_cash_flow()
    # Year 2026: rem = 2036 - 2026 + 1 = 11 -> 110k/11 = 10k trad, 55k/11 = 5k roth
    y2026 = next(r for r in rows if r["year"] == 2026)
    assert y2026["rmd_by_account"]["inh_trad"] == pytest.approx(10_000.0)
    assert y2026["rmd_by_account"]["inh_roth"] == pytest.approx(5_000.0)
    assert y2026["inherited_rmd_total"] == pytest.approx(15_000.0)
    # Ordinary income only includes inherited_ira (10k), NOT inherited_roth_ira (tax-free!)
    assert y2026["ordinary_income_nominal"] == pytest.approx(10_000.0)

    # By end of 2036 (start_yr + 10), both inherited accounts are 100% depleted!
    y2036 = next(r for r in rows if r["year"] == 2036)
    assert y2036["account_balances"]["inh_trad"] == pytest.approx(0.0)
    assert y2036["account_balances"]["inh_roth"] == pytest.approx(0.0)


def test_403b_and_457b_separate_irc_deferral_limits():
    cfg = {
        "name": "403b + 457b test",
        "start_year": 2026,
        "primary": {
            "name": "Teacher",
            "birth_date": "1985-01-01",
            "retirement_date": "2045-01-01",
            "longevity_age": 43,
        },
        "economic": {"equity_real_return": 0.0, "bond_real_return": 0.0, "inflation": 0.0},
        "accounts": [
            {
                "id": "p403b",
                "name": "403(b)",
                "type": "403b",
                "balance": 0,
                "growth_rate": 0.0,
                "contribution_priority": 1,
                "employer_match": 0.05,
            },
            {
                "id": "p457b",
                "name": "457(b)",
                "type": "457b",
                "balance": 0,
                "growth_rate": 0.0,
                "contribution_priority": 2,
            },
        ],
        "income_streams": [
            {
                "id": "sal",
                "name": "Salary",
                "owner": "primary",
                "monthly_amount": 10_000,  # $120k/yr
                "start_date": "2026-01-01",
                "end_date": "2045-01-01",
                "stream_type": "w2",
            }
        ],
        "expenses": [
            {
                "id": "living",
                "name": "Living",
                "monthly_amount": 2_000,
                "start_date": "2026-01-01",
                "end_date": "2045-01-01",
            }
        ],
        "social_security": {"primary_benefit_at_67": 0},
    }
    rows = RetirementPlanner.from_dict(cfg).project_cash_flow()
    y2026 = rows[0]
    # Both 403b and 457b receive full separate deferral limits (23,500+ each in 2026),
    # plus 5% employer match on 403b!
    c403 = y2026["contributions"]["p403b"]
    c457 = y2026["contributions"]["p457b"]
    assert c457 >= 23_500.0
    assert c403 > c457  # includes 5% employer match
