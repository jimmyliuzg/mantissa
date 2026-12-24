"""Unit tests for holdings.py (CSV parsing, analysis, asset location, and plan sync)."""
from __future__ import annotations

from retirement_planner.engine import RetirementPlanner
from retirement_planner.holdings import (
    analyze_holdings,
    parse_holdings_csv,
    sync_holdings_to_config,
)
from retirement_planner.models import Account


FIDELITY_CSV = """Account Number,Account Name,Symbol,Description,Quantity,Last Price,Current Value,Cost Basis Total,Expense Ratio
Z12345678,Brokerage,VTI,Vanguard Total Stock Market ETF,100,$250.00,"$25,000.00","$18,000.00",0.03%
Z12345678,Brokerage,BND,Vanguard Total Bond Market ETF,200,$75.00,"$15,000.00","$14,500.00",0.03%
Z12345678,Brokerage,SPAXX**,Fidelity Government Money Market,5000,$1.00,"$5,000.00",,0.42%
Total,,,Total Account Value,,,"$45,000.00",,
The data and information in this spreadsheet is provided for informational purposes only.
"""

VANGUARD_CSV = """Fund Name,Ticker,Shares,Share Price,Total Value,Cost Basis,Asset Class,Expense Ratio
Vanguard Total International Stock,VXUS,300,$60.00,"$18,000.00","$15,000.00",International Equity,0.07%
Vanguard Real Estate ETF,VNQ,100,$90.00,"$9,000.00","$8,000.00",REIT,0.12%
"""


def test_parse_fidelity_and_vanguard_csvs():
    fid = parse_holdings_csv(FIDELITY_CSV, default_account_id="brokerage")
    assert len(fid) == 3
    assert fid[0]["ticker"] == "VTI"
    assert fid[0]["market_value"] == 25_000.0
    assert fid[0]["cost_basis"] == 18_000.0
    assert abs(fid[0]["expense_ratio"] - 0.0003) < 1e-9
    assert fid[0]["asset_class"] == "us_equity"
    assert fid[1]["asset_class"] == "bond"
    assert fid[2]["ticker"] == "SPAXX"
    assert fid[2]["asset_class"] == "cash"
    assert "cost_basis" not in fid[2]

    van = parse_holdings_csv(VANGUARD_CSV, default_account_id="ira")
    assert len(van) == 2
    assert van[0]["asset_class"] == "intl_equity"
    assert van[1]["asset_class"] == "reit"


def test_analyze_holdings_metrics_and_asset_location():
    accounts = [
        Account(id="brokerage", name="Brokerage", account_type="brokerage", tax_treatment="taxable", balance=45_000),
        Account(id="trad_ira", name="Trad IRA", account_type="trad_ira", tax_treatment="pre_tax", balance=60_000),
        Account(id="roth_ira", name="Roth IRA", account_type="roth_ira", tax_treatment="roth", balance=40_000),
    ]
    holdings = [
        {"account_id": "brokerage", "ticker": "VTI", "name": "VTI", "asset_class": "us_equity", "market_value": 45_000, "expense_ratio": 0.0003},
        {"account_id": "trad_ira", "ticker": "BND", "name": "BND", "asset_class": "bond", "market_value": 60_000, "expense_ratio": 0.0003},
        {"account_id": "roth_ira", "ticker": "VXUS", "name": "VXUS", "asset_class": "intl_equity", "market_value": 40_000, "expense_ratio": 0.0007},
    ]
    res = analyze_holdings(holdings, accounts, target_equity_pct=0.70)
    assert res["total_value"] == 145_000.0
    assert abs(res["effective_equity_pct"] - 85_000 / 145_000) < 1e-4
    assert res["drift_pct"] is not None
    assert len(res["concentration"]["concentrated_tickers"]) == 3  # all >= 10%
    assert res["concentration"]["max_single_weight_pct"] > 0.40
    assert res["fee_drag"]["annual_fee_dollars"] > 0
    assert res["fee_drag"]["projected_10yr_fee_drag"] > res["fee_drag"]["annual_fee_dollars"]
    assert len(res["asset_location_recommendations"]) == 3


def test_sync_holdings_clears_asset_class_and_preserves_partial_basis():
    base_cfg = {
        "name": "Sync Test",
        "start_year": 2026,
        "state": "CA",
        "primary": {"name": "Alex", "birth_date": "1970-01-01", "retirement_date": "2035-01-01", "longevity_age": 90},
        "economic": {"inflation": 0.025, "equity_real_return": 0.06, "bond_real_return": 0.02},
        "accounts": [
            {
                "id": "brokerage",
                "name": "Brokerage",
                "type": "brokerage",
                "tax_treatment": "taxable",
                "balance": 100_000,
                "cost_basis": 77_777.0,
                "asset_class": "equity",
                "equity_pct": 1.0,
            }
        ],
        "income_streams": [],
        "expenses": [],
    }
    # Partial cost basis (second holding omits cost_basis) -> must preserve existing 77,777.0
    partial_holdings = [
        {"account_id": "brokerage", "ticker": "VTI", "asset_class": "us_equity", "market_value": 60_000, "cost_basis": 40_000, "expense_ratio": 0.0003},
        {"account_id": "brokerage", "ticker": "BND", "asset_class": "bond", "market_value": 40_000, "expense_ratio": 0.0003},
    ]
    synced = sync_holdings_to_config(base_cfg, partial_holdings)
    acct = synced["accounts"][0]
    assert acct["balance"] == 100_000.0
    assert acct["equity_pct"] == 0.6
    assert "asset_class" not in acct  # cleared so engine uses equity_pct=0.6
    assert acct["cost_basis"] == 77_777.0
    assert len(acct["holdings"]) == 2

    # Engine respects synced equity_pct=0.6 (growth = 0.6*6% + 0.4*2% - 0.03% = 4.37%)
    planner = RetirementPlanner.from_dict(synced)
    rows = planner.project_cash_flow()
    assert rows[0]["account_balances"]["brokerage"] == pytest.approx(100_000 * (1 + 0.6 * 0.06 + 0.4 * 0.02 - 0.0003))

    # Full cost basis -> updates cost_basis
    full_holdings = [
        {"account_id": "brokerage", "ticker": "VTI", "asset_class": "us_equity", "market_value": 60_000, "cost_basis": 40_000, "expense_ratio": 0.0003},
        {"account_id": "brokerage", "ticker": "BND", "asset_class": "bond", "market_value": 40_000, "cost_basis": 38_000, "expense_ratio": 0.0003},
    ]
    synced_full = sync_holdings_to_config(base_cfg, full_holdings)
    assert synced_full["accounts"][0]["cost_basis"] == 78_000.0


import pytest
