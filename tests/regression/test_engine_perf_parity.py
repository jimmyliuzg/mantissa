"""Phase 1 performance optimization parity and edge-case regression suite.

Verifies that engine speedups (shallow structural snapshots, frozen
ContributionLimits, _NormalizedPolicyDict validation fast-path, pre-bucketed
withdrawals, precomputed year schedules, tuple tax brackets, and lazy
restricted-capacity evaluation) preserve exact observable behavior across all
edge cases and representative plans.
"""
from __future__ import annotations

from copy import deepcopy
from datetime import date
from pathlib import Path

import numpy as np
import pytest

from retirement_planner import RetirementPlanner
from retirement_planner.access import AccessLedger
from retirement_planner.contributions import (
    ContributionPolicy,
    validate_contribution_policy,
)
from retirement_planner.models import (
    Account,
    Dependent,
    EconomicAssumptions,
    Expense,
    HousingEvent,
    IncomeStream,
    MonetaryConvention,
    Mortgage,
    Person,
    RolloverEvent,
    RothConversion,
    Scenario,
    SocialSecurity,
    TaxableIncome,
    Windfall,
)
from retirement_planner.rules import RuleRegistry
from retirement_planner.sensitivity import SensitivityAnalyzer
from retirement_planner.simulators import MonteCarloEngine
from retirement_planner.tax_law import FilingStatus


REPO_ROOT = Path(__file__).resolve().parents[2]
SAMPLE_PLAN_PATHS = {
    "demo": REPO_ROOT / "web" / "public" / "demo.json",
    "early-retirement-bridge": REPO_ROOT / "web" / "public" / "samples" / "early-retirement-bridge.json",
    "already-retired": REPO_ROOT / "web" / "public" / "samples" / "already-retired.json",
}

PARITY_SUMMARY_KEYS = (
    "final_net_worth",
    "lifetime_taxes",
    "out_of_savings_year",
    "access_shortfall_year",
    "portfolio_depletion_year",
    "outcomes",
)


def _base_scenario(**overrides) -> Scenario:
    defaults = dict(
        name="Perf Parity Test",
        description="",
        start_year=2026,
        primary=Person("Primary", date(1980, 1, 1), date(2032, 1, 1), 90, coverage_type="auto"),
        spouse=Person("Spouse", date(1982, 1, 1), date(2034, 1, 1), 92, coverage_type="auto"),
        economic=EconomicAssumptions(
            general_inflation=0.025,
            ss_cola=0.025,
            medical_inflation=0.04,
            housing_appreciation=0.03,
            equity_real_return=0.06,
            bond_real_return=0.02,
        ),
        accounts=[
            Account("cash", "Checking", "checking", "taxable", 60_000, cost_basis=60_000, growth_rate=0.0, asset_class="cash"),
            Account("brok", "Brokerage", "brokerage", "taxable", 400_000, cost_basis=250_000, equity_pct=0.7),
            Account("401k_p", "Primary 401k", "401k", "pre_tax", 350_000, owner="primary", contribution_priority=1, annual_contribution_cap=23_500),
            Account("roth_p", "Primary Roth", "roth_ira", "roth", 120_000, owner="primary", roth_contribution_basis=60_000, roth_first_contribution_year=2018),
        ],
        income_streams=[
            IncomeStream("salary_p", "Primary Salary", owner="primary", monthly_amount=12_000, start_date=date(2026, 1, 1), end_date=date(2031, 12, 31), is_w2=True),
        ],
        expenses=[
            Expense("living", "Living", monthly_amount=5_000, start_date=date(2026, 1, 1), end_date=date(2080, 12, 31), is_must_spend=True),
            Expense("medical", "Medical", monthly_amount=800, start_date=date(2026, 1, 1), end_date=date(2080, 12, 31), category="medical", is_must_spend=True),
            Expense("charity", "Charity", monthly_amount=300, start_date=date(2026, 1, 1), end_date=date(2080, 12, 31), tax_deductible=True, is_must_spend=False, min_reduction=0.5),
        ],
        mortgages=[],
        social_security=SocialSecurity(primary_benefit_at_67=2_800, spouse_benefit_at_67=2_000),
        monetary_convention=MonetaryConvention.REAL,
        legacy_goal=100_000,
        state="CA",
    )
    defaults.update(overrides)
    return Scenario(**defaults)


def _assert_collect_projections_parity(planner: RetirementPlanner, *, rng_seed: int | None = None, **sim_kwargs) -> tuple[dict, dict]:
    """Run with collect_projections=False and True and assert exact parity."""
    rng_a = np.random.default_rng(rng_seed) if rng_seed is not None else None
    rng_b = np.random.default_rng(rng_seed) if rng_seed is not None else None
    res_fast = planner.run_single_simulation(collect_projections=False, rng=rng_a, **sim_kwargs)
    res_proj = planner.run_single_simulation(collect_projections=True, rng=rng_b, **sim_kwargs)
    for key in PARITY_SUMMARY_KEYS:
        assert res_fast[key] == res_proj[key], f"Mismatch on {key!r}: {res_fast[key]} != {res_proj[key]}"
    assert "projections" not in res_fast
    assert len(res_proj["projections"]) > 0
    return res_fast, res_proj


# ---------------------------------------------------------------------------
# 1. AccessLedger.snapshot() / restore()
# ---------------------------------------------------------------------------
class TestAccessLedgerSnapshotRestore:
    def test_double_restore_preserves_buckets_and_principal_without_aliasing(self):
        accounts = {
            "r1": Account(
                "r1", "Roth 1", "roth_ira", "roth", 100_000, owner="primary",
                roth_contribution_basis=20_000,
                roth_conversion_basis=[{"year": 2022, "amount": 15_000}, {"year": 2024, "amount": 25_000}],
                roth_first_contribution_year=2020,
            ),
            "r2": Account(
                "r2", "Roth 2", "roth_ira", "roth", 50_000, owner="primary",
                roth_contribution_basis=10_000,
                roth_conversion_basis=[{"year": 2023, "amount": 12_000}],
                roth_first_contribution_year=2021,
            ),
            "rs": Account(
                "rs", "Spouse Roth", "roth_ira", "roth", 40_000, owner="spouse",
                roth_contribution_basis=8_000,
                roth_conversion_basis=[{"year": 2021, "amount": 5_000}],
                roth_first_contribution_year=2021,
            ),
        }
        ledger = AccessLedger(accounts, start_year=2026)

        snap = ledger.snapshot()
        expected_contribs = deepcopy(ledger.contributions)
        expected_convs = deepcopy(ledger.conversions)
        expected_first = deepcopy(ledger.first_year)
        expected_schedule = ledger.schedule()
        expected_primary_2027 = ledger.available_principal("primary", 2027, old_enough=False)
        expected_primary_2028 = ledger.available_principal("primary", 2028, old_enough=False)
        expected_spouse_2026 = ledger.available_principal("spouse", 2026, old_enough=False)

        # First mutation cycle
        ledger.consume("primary", 46_000)  # eats 30k regular + 15k (2022) + 1k (2023)
        ledger.add_conversion("primary", 18_000, year=2026)
        ledger.add_contribution("spouse", 7_000, year=2019)
        ledger.consume("spouse", 10_000)
        assert ledger.contributions != expected_contribs
        assert ledger.conversions != expected_convs

        # First restore
        ledger.restore(snap)
        assert ledger.contributions == expected_contribs
        assert ledger.conversions == expected_convs
        assert ledger.first_year == expected_first
        assert ledger.schedule() == expected_schedule
        assert ledger.available_principal("primary", 2027, old_enough=False) == expected_primary_2027
        assert ledger.available_principal("primary", 2028, old_enough=False) == expected_primary_2028
        assert ledger.available_principal("spouse", 2026, old_enough=False) == expected_spouse_2026

        # Second mutation cycle using the exact same snapshot (guards against aliasing)
        ledger.consume("primary", 60_000)
        ledger.add_conversion("primary", 50_000, year=2018)
        ledger.add_conversion("spouse", 22_000, year=2026)
        ledger.add_contribution("primary", 9_000, year=2017)

        # Second restore from the same snap
        ledger.restore(snap)
        assert ledger.contributions == expected_contribs
        assert ledger.conversions == expected_convs
        assert ledger.first_year == expected_first
        assert ledger.schedule() == expected_schedule
        assert ledger.available_principal("primary", 2027, old_enough=False) == expected_primary_2027
        assert ledger.available_principal("primary", 2028, old_enough=False) == expected_primary_2028
        assert ledger.available_principal("spouse", 2026, old_enough=False) == expected_spouse_2026

        # Verify mutating the restored ledger does not mutate another restore
        ledger.conversions["primary"][0]["amount"] = 0.0
        ledger.restore(snap)
        assert ledger.conversions == expected_convs


# ---------------------------------------------------------------------------
# 2. ContributionPolicy validation & HSA edge cases
# ---------------------------------------------------------------------------
class TestContributionPolicyParity:
    @pytest.mark.parametrize("bad_policy,pattern", [
        (
            {"_normalized_contribution_policy": True, "owners": {"joint": {"hsa_eligible": True}}},
            "owner must be primary or spouse",
        ),
        (
            {"_normalized_contribution_policy": True, "owners": {"primary": {"workplace_plan": "yes"}}},
            "workplace_plan must be a boolean",
        ),
        (
            {"_normalized_contribution_policy": True, "owners": {"primary": {"hsa_eligible_months": 13}}},
            "hsa_eligible_months",
        ),
        (
            {"_normalized_contribution_policy": True, "owners": {"primary": {"bogus_field": 1}}},
            "not a supported field",
        ),
        (
            {"_normalized_contribution_policy": True, "unexpected_root": {}},
            "not a supported field",
        ),
    ])
    def test_untrusted_raw_dict_with_normalized_marker_is_still_validated(self, bad_policy, pattern):
        with pytest.raises(ValueError, match=pattern):
            validate_contribution_policy(bad_policy)

    def test_normalized_policy_roundtrip_and_hsa_rules_match_raw(self):
        raw_policy = {
            "owners": {
                "primary": {
                    "hsa_coverage": "individual",
                    "hsa_eligible": False,
                    "hsa_eligible_by_year": {"2026": True, "2027": True},
                    "hsa_coverage_by_year": {"2026": "family", "2027": "individual"},
                    "hsa_eligible_months_by_year": {"2026": 6, "2027": 12},
                    "hsa_employer_contribution_by_year": {"2026": 1_000, "2027": 5_000},
                },
                "spouse": {
                    "hsa_coverage": "individual",
                    "hsa_employer_contribution_by_year": {"2026": 500},
                },
            }
        }
        normalized = validate_contribution_policy(raw_policy)
        assert validate_contribution_policy(normalized) == normalized

        rules = RuleRegistry()
        raw_svc = ContributionPolicy(raw_policy, "MFJ", rules)
        norm_svc = ContributionPolicy(normalized, "MFJ", rules)

        for year, owner, age, kwargs in [
            (2026, "primary", 55, {"employer_hsa_contributions_nominal_by_owner": {"primary": 1_000}}),
            (2027, "primary", 55, {"employer_hsa_contributions_nominal_by_owner": {"primary": 5_000}}),
            (2026, "spouse", 45, {"employer_hsa_contributions_nominal_by_owner": {"spouse": 500}}),
        ]:
            res_raw = raw_svc.limit_for("hsa", owner, year, age, **kwargs)
            res_norm = norm_svc.limit_for("hsa", owner, year, age, **kwargs)
            assert res_raw == res_norm

        # 2026 primary: family (8,750) + catchup (1,000) * 6/12 = 4,875 pool;
        # primary employer (1,000) + spouse employer (500) share the family pool -> 3,375 remaining
        r2026 = norm_svc.limit_for("hsa", "primary", 2026, 55, employer_hsa_contributions_nominal_by_owner={"primary": 1_000})
        assert r2026.maximum_nominal == pytest.approx(4_375.0)
        assert r2026.allowed_additional_nominal == pytest.approx(3_375.0)

        # 2027 primary: employer contribution (5,000) exceeds cap -> 0 allowed additional
        r2027 = norm_svc.limit_for("hsa", "primary", 2027, 45, employer_hsa_contributions_nominal_by_owner={"primary": 5_000})
        assert r2027.allowed_additional_nominal == 0.0

        # Spouse has undeclared eligibility + employer HSA contribution -> warning & 0 allowed
        r_spouse = norm_svc.limit_for("hsa", "spouse", 2026, 45, employer_hsa_contributions_nominal_by_owner={"spouse": 500})
        assert r_spouse.allowed_additional_nominal == 0.0
        assert r_spouse.warnings and "not explicitly declared" in r_spouse.warnings[0]


# ---------------------------------------------------------------------------
# 3. SensitivityAnalyzer cache invalidation
# ---------------------------------------------------------------------------
class TestSensitivityCacheInvalidation:
    @pytest.mark.parametrize("variable,values", [
        ("inflation", [0.015, 0.035, 0.055]),
        ("medical_inflation", [0.02, 0.05, 0.08]),
        ("housing_appreciation", [0.0, 0.04, 0.08]),
        ("investment_return_mean", [0.02, 0.06, 0.10]),
    ])
    def test_sensitivity_mutations_invalidate_caches_cleanly(self, variable, values):
        scenario = _base_scenario(
            accounts=[
                Account("cash", "Cash", "checking", "taxable", 50_000, growth_rate=0.0, asset_class="cash"),
                Account("brok", "Brokerage", "brokerage", "taxable", 2_000_000, cost_basis=1_000_000, growth_rate=0.06),
                Account("home", "Home", "real_estate", "taxable", 400_000, cost_basis=250_000, liquid=False),
            ],
            income_streams=[],
            expenses=[
                Expense("living", "Living", monthly_amount=3_000, start_date=date(2026, 1, 1), end_date=date(2080, 12, 31), is_must_spend=True),
                Expense("medical", "Medical", monthly_amount=800, start_date=date(2026, 1, 1), end_date=date(2080, 12, 31), category="medical", is_must_spend=True),
            ],
            social_security=SocialSecurity(primary_benefit_at_67=2_500, spouse_benefit_at_67=0),
            spouse=None,
        )
        planner = RetirementPlanner(scenario)
        analyzer = SensitivityAnalyzer(planner)

        # Warm caches before running sensitivity
        baseline = planner.run_single_simulation(return_volatility=0.0)["final_net_worth"]
        original_val = analyzer._get_variable_value(variable, planner.scenario)

        results = analyzer.run(variable, values, num_simulations=3)
        assert len(results) == len(values)
        assert len({r["avg_final_nw"] for r in results}) == len(values)

        # Verify direct in-place mutation on the same planner matches a fresh planner
        for v in values:
            analyzer._set_variable(variable, v, planner.scenario)
            reused_run = planner.run_single_simulation(return_volatility=0.0)
            fresh_run = RetirementPlanner(deepcopy(planner.scenario)).run_single_simulation(return_volatility=0.0)
            assert reused_run["final_net_worth"] == pytest.approx(fresh_run["final_net_worth"], rel=1e-12)
            assert reused_run["lifetime_taxes"] == pytest.approx(fresh_run["lifetime_taxes"], rel=1e-12)

        analyzer._restore_variable(variable, original_val, planner.scenario)
        # Restore economic fields if scalar
        if variable == "inflation":
            planner.scenario.economic.general_inflation = original_val
            planner.scenario.economic.ss_cola = original_val
        elif variable == "medical_inflation":
            planner.scenario.economic.medical_inflation = original_val
        elif variable == "housing_appreciation":
            planner.scenario.economic.housing_appreciation = original_val
        assert planner.run_single_simulation(return_volatility=0.0)["final_net_worth"] == pytest.approx(baseline, rel=1e-12)

    def test_in_place_economic_and_rules_mutation_invalidates_caches(self):
        """Mutating scenario.economic CMA returns, account.growth_rate, or rules on the
        same RetirementPlanner invalidates any year/tax caches cleanly."""
        scenario = _base_scenario(
            accounts=[
                Account("brok", "Brokerage", "brokerage", "taxable", 5_000_000, cost_basis=500_000, growth_rate=None, equity_pct=0.8),
            ],
            income_streams=[],
            expenses=[
                Expense("living", "Living", monthly_amount=12_000, start_date=date(2026, 1, 1), end_date=date(2080, 12, 31), is_must_spend=True),
            ],
            spouse=None,
        )
        planner = RetirementPlanner(scenario)
        base_res = planner.run_single_simulation(return_volatility=0.0)

        # Mutate CMA equity_real_return in place
        planner.scenario.economic.equity_real_return = 0.03
        low_cma_res = planner.run_single_simulation(return_volatility=0.0)
        fresh_low_cma = RetirementPlanner(deepcopy(planner.scenario)).run_single_simulation(return_volatility=0.0)
        assert low_cma_res["final_net_worth"] < base_res["final_net_worth"]
        assert low_cma_res["final_net_worth"] == pytest.approx(fresh_low_cma["final_net_worth"], rel=1e-12)

        # Override account.growth_rate from None -> explicit 0.09
        planner.scenario.accounts[0].growth_rate = 0.09
        high_acct_res = planner.run_single_simulation(return_volatility=0.0)
        fresh_high_acct = RetirementPlanner(deepcopy(planner.scenario)).run_single_simulation(return_volatility=0.0)
        assert high_acct_res["final_net_worth"] > base_res["final_net_worth"]
        assert high_acct_res["final_net_worth"] == pytest.approx(fresh_high_acct["final_net_worth"], rel=1e-12)

        # Mutate scenario.state in place (CA -> TX)
        planner.scenario.state = "TX"
        tx_res = planner.run_single_simulation(return_volatility=0.0)
        fresh_tx = RetirementPlanner(deepcopy(planner.scenario)).run_single_simulation(return_volatility=0.0)
        assert tx_res["lifetime_taxes"] < high_acct_res["lifetime_taxes"]
        assert tx_res["lifetime_taxes"] == pytest.approx(fresh_tx["lifetime_taxes"], rel=1e-12)
        planner.scenario.state = "CA"

        # Swap rules registry in place (verifies year/tax caches key on self.rules identity)
        planner.rules = RuleRegistry({"schema_version": 1, "tax_threshold_growth_rate": 0.08})
        alt_rules_res = planner.run_single_simulation(return_volatility=0.0)
        fresh_alt_rules = RetirementPlanner(deepcopy(planner.scenario))
        fresh_alt_rules.rules = RuleRegistry({"schema_version": 1, "tax_threshold_growth_rate": 0.08})
        assert alt_rules_res["lifetime_taxes"] != high_acct_res["lifetime_taxes"]
        assert alt_rules_res["lifetime_taxes"] == pytest.approx(
            fresh_alt_rules.run_single_simulation(return_volatility=0.0)["lifetime_taxes"], rel=1e-12,
        )

    def test_in_place_coverage_type_mutation_invalidates_year_cache(self):
        """Mutating primary.coverage_type or spouse.coverage_type in place on the
        same RetirementPlanner invalidates _get_year_cache so ACA, IRMAA, and taxes
        match a freshly constructed RetirementPlanner."""
        scenario = _base_scenario(
            start_year=2026,
            primary=Person("Primary", date(1964, 1, 1), date(2026, 1, 1), 75, coverage_type="auto"),
            spouse=Person("Spouse", date(1960, 1, 1), date(2026, 1, 1), 79, coverage_type="auto"),
            accounts=[
                Account("cash", "Cash", "checking", "taxable", 150_000, cost_basis=150_000, growth_rate=0.0, asset_class="cash"),
                Account("brok", "Brokerage", "brokerage", "taxable", 150_000, cost_basis=150_000, growth_rate=0.04),
                Account("ira_p", "Primary IRA", "trad_ira", "pre_tax", 2_000_000, owner="primary", growth_rate=0.04),
                Account("roth_p", "Primary Roth", "roth_ira", "roth", 100_000, owner="primary", growth_rate=0.04, roth_contribution_basis=100_000, roth_first_contribution_year=2018),
            ],
            income_streams=[],
            expenses=[
                Expense("living", "Living", monthly_amount=2_500, start_date=date(2026, 1, 1), end_date=date(2050, 12, 31), is_must_spend=True),
                Expense("medical", "Medical", monthly_amount=1_500, start_date=date(2026, 1, 1), end_date=date(2050, 12, 31), category="medical", is_must_spend=True),
            ],
            roth_conversions=[
                RothConversion("rc1", "Ladder", "ira_p", "roth_p", date(2028, 1, 1), date(2034, 12, 31), annual_amount=300_000),
            ],
            social_security=SocialSecurity(primary_benefit_at_67=0, spouse_benefit_at_67=0),
            legacy_goal=0,
        )
        planner = RetirementPlanner(scenario)

        # Warm _year_caches with initial coverage_type="auto" for both spouses
        _, base_proj = _assert_collect_projections_parity(planner, return_volatility=0.0)
        base_rows = {row["year"]: row for row in base_proj["projections"]}
        assert base_rows[2026]["aca_family_size"] == 1
        assert base_rows[2026]["medicare_adult_count"] == 1
        assert base_rows[2026]["aca_subsidy"] > 0.0
        assert base_rows[2031]["aca_family_size"] == 0
        assert base_rows[2031]["medicare_adult_count"] == 2

        def _assert_matches_fresh():
            reused_fast, reused_proj = _assert_collect_projections_parity(planner, return_volatility=0.0)
            fresh_planner = RetirementPlanner(deepcopy(planner.scenario))
            fresh_fast, fresh_proj = _assert_collect_projections_parity(fresh_planner, return_volatility=0.0)
            for key in PARITY_SUMMARY_KEYS:
                assert reused_fast[key] == fresh_fast[key], f"Mismatch on {key!r}"
            assert len(reused_proj["projections"]) == len(fresh_proj["projections"])
            for r_row, f_row in zip(reused_proj["projections"], fresh_proj["projections"]):
                assert r_row["year"] == f_row["year"]
                assert r_row["aca_family_size"] == f_row["aca_family_size"]
                assert r_row["medicare_adult_count"] == f_row["medicare_adult_count"]
                assert r_row["aca_subsidy"] == pytest.approx(f_row["aca_subsidy"], rel=1e-12, abs=1e-9)
                assert r_row["cash_expenses"] == pytest.approx(f_row["cash_expenses"], rel=1e-12, abs=1e-9)
                assert r_row["taxes"] == pytest.approx(f_row["taxes"], rel=1e-12, abs=1e-9)
                assert r_row["net_worth"] == pytest.approx(f_row["net_worth"], rel=1e-12, abs=1e-9)
            return reused_fast, {row["year"]: row for row in reused_proj["projections"]}

        # 1. Mutate primary.coverage_type in place ("auto" -> "employer"): removes ACA and primary IRMAA
        planner.scenario.primary.coverage_type = "employer"
        res_p, rows_p = _assert_matches_fresh()
        assert rows_p[2026]["aca_family_size"] == 0
        assert rows_p[2026]["aca_subsidy"] == 0.0
        assert rows_p[2031]["medicare_adult_count"] == 1
        assert rows_p[2031]["cash_expenses"] < base_rows[2031]["cash_expenses"]
        assert res_p["lifetime_taxes"] != base_proj["lifetime_taxes"]
        assert res_p["final_net_worth"] != base_proj["final_net_worth"]

        # 2. Mutate spouse.coverage_type in place ("auto" -> "none"): removes remaining Medicare IRMAA
        planner.scenario.spouse.coverage_type = "none"
        res_s, rows_s = _assert_matches_fresh()
        assert rows_s[2026]["medicare_adult_count"] == 0
        assert rows_s[2031]["medicare_adult_count"] == 0
        assert rows_s[2031]["cash_expenses"] < rows_p[2031]["cash_expenses"]
        assert res_s["lifetime_taxes"] != res_p["lifetime_taxes"]
        assert res_s["final_net_worth"] != res_p["final_net_worth"]

        # 3. Mutate both to explicit overrides ("aca" / "medicare") on the same planner
        planner.scenario.primary.coverage_type = "aca"
        planner.scenario.spouse.coverage_type = "medicare"
        _, rows_override = _assert_matches_fresh()
        assert rows_override[2026]["aca_family_size"] == 1
        assert rows_override[2026]["medicare_adult_count"] == 1
        assert rows_override[2031]["medicare_adult_count"] == 1
        assert rows_override[2031]["cash_expenses"] < base_rows[2031]["cash_expenses"]


# ---------------------------------------------------------------------------
# 4. calculate_taxes & run_single_simulation parity & edge cases
# ---------------------------------------------------------------------------
class TestEngineEdgeCasesAndParity:
    def test_capital_gain_yield_alone_triggers_distribute(self):
        """capital_gain_yield > 0 with dividend_yield == 0 and interest_yield == 0 still distributes."""
        base = _base_scenario(
            primary=Person("P", date(1975, 1, 1), date(2026, 1, 1), 56, coverage_type="none"),
            spouse=None,
            accounts=[
                Account(
                    "brok", "Brokerage", "brokerage", "taxable", 1_000_000,
                    cost_basis=1_000_000, growth_rate=0.05,
                    interest_yield=0.0, dividend_yield=0.0, capital_gain_yield=0.0,
                    reinvest_distributions=True,
                ),
            ],
            income_streams=[],
            expenses=[],
            social_security=SocialSecurity(primary_benefit_at_67=0, spouse_benefit_at_67=0),
            legacy_goal=0,
        )
        with_cg = deepcopy(base)
        with_cg.accounts[0].capital_gain_yield = 0.04

        p_zero = RetirementPlanner(base)
        p_cg = RetirementPlanner(with_cg)

        det_cg = p_cg.project_cash_flow()
        mc_fast, mc_proj = _assert_collect_projections_parity(p_cg, return_volatility=0.0)
        res_zero = p_zero.run_single_simulation(return_volatility=0.0)

        assert det_cg[0]["capital_gains_nominal"] > 30_000
        assert mc_proj["projections"][0]["capital_gains_nominal"] == pytest.approx(det_cg[0]["capital_gains_nominal"], rel=1e-9)
        assert mc_fast["lifetime_taxes"] > res_zero["lifetime_taxes"]
        # Reinvested capital gain distributions step up cost basis
        assert det_cg[1]["taxable_basis_nominal"]["brok"] > 1_000_000

    def test_complex_events_housing_rollover_roth_windfall_parity(self):
        """housing_events (sale+purchase+new property+new mortgage+rate_changes+defer_tax),
        rollover_events, roth_conversions (RMD reserve), windfalls (source_account + wage_owner),
        and collect_projections True vs False + deterministic parity."""
        accounts = [
            Account("cash", "Cash", "checking", "taxable", 150_000, cost_basis=150_000, growth_rate=0.0, asset_class="cash"),
            Account("brok", "Brokerage", "brokerage", "taxable", 800_000, cost_basis=400_000, growth_rate=0.05, dividend_yield=0.015, capital_gain_yield=0.01, qualified_dividend_share=0.8),
            Account("home", "Old Home", "real_estate", "taxable", 600_000, cost_basis=200_000, liquid=False),
            Account("401k_p", "401k", "401k", "pre_tax", 400_000, owner="primary", growth_rate=0.04),
            Account("ira_p", "Trad IRA", "trad_ira", "pre_tax", 200_000, owner="primary", growth_rate=0.04),
            Account("roth_p", "Roth IRA", "roth_ira", "roth", 100_000, owner="primary", growth_rate=0.05, roth_contribution_basis=50_000, roth_first_contribution_year=2015),
        ]
        mortgages = [
            Mortgage(
                "m1", "Old Mortgage", "home", 150_000, 0.04, 1_500,
                date(2026, 1, 1), date(2040, 1, 1), deduction_kind="itemized",
                rate_changes=[{"date": "2028-01-01", "interest_rate": 0.06, "monthly_payment": 1_800}],
            ),
        ]
        housing_events = [
            HousingEvent(
                "tradeup", "Trade Up", date(2029, 6, 1),
                sale_price=950_000, purchase_price=1_100_000,
                mortgage_amount=400_000, mortgage_rate=0.055, mortgage_term_years=30,
                property_id="home", goes_to_account="brok", funding_account="brok",
                new_mortgage_id="m2", selling_costs=25_000, purchase_costs=15_000,
                exclusion_eligible=True, mortgage_deduction_kind="itemized",
            ),
            # Second purchase creating a brand-new real_estate property account at runtime
            HousingEvent(
                "cabin", "Buy Cabin", date(2031, 5, 1),
                purchase_price=300_000, mortgage_amount=150_000, mortgage_rate=0.06,
                property_id="cabin_prop", funding_account="brok", new_mortgage_id="m3",
                purchase_costs=5_000,
            ),
        ]
        rollover_events = [
            RolloverEvent("ro1", "401k Rollover", date(2027, 3, 1), source_account="401k_p", target_account="ira_p"),
        ]
        # Span past age 73 (born 1957 -> age 73 in 2030) so RMD reserve limits Roth conversion
        roth_conversions = [
            RothConversion("rc1", "Ladder", "ira_p", "roth_p", date(2028, 1, 1), date(2033, 12, 31), annual_amount=80_000),
        ]
        windfalls = [
            Windfall("w_transfer", "Rebalance", 50_000, date(2027, 7, 1), goes_to_account="cash", source_account="brok", is_taxable=False),
            Windfall("w_bonus", "Consulting Bonus", 40_000, date(2028, 4, 1), goes_to_account="cash", is_taxable=True, taxable_kind="ordinary", wage_owner="primary"),
        ]

        for convention in (MonetaryConvention.REAL, MonetaryConvention.NOMINAL):
            scenario = _base_scenario(
                start_year=2026,
                primary=Person("P", date(1957, 1, 1), date(2026, 1, 1), 85, coverage_type="auto"),
                spouse=Person("S", date(1960, 1, 1), date(2026, 1, 1), 88, coverage_type="auto"),
                accounts=deepcopy(accounts),
                income_streams=[],
                expenses=[
                    Expense("living", "Living", 4_500, date(2026, 1, 1), date(2060, 12, 31), is_must_spend=True),
                ],
                mortgages=deepcopy(mortgages),
                housing_events=deepcopy(housing_events),
                rollover_events=deepcopy(rollover_events),
                roth_conversions=deepcopy(roth_conversions),
                windfalls=deepcopy(windfalls),
                monetary_convention=convention,
            )
            planner = RetirementPlanner(scenario)
            det_rows = planner.project_cash_flow()
            _, proj_run = _assert_collect_projections_parity(planner, return_volatility=0.0)
            mc_rows = proj_run["projections"]

            assert len(det_rows) == len(mc_rows)
            for d_row, m_row in zip(det_rows, mc_rows):
                assert d_row["year"] == m_row["year"]
                assert d_row["income"] == pytest.approx(m_row["income"], rel=1e-9, abs=1e-6)
                assert d_row["expenses"] == pytest.approx(m_row["expenses"], rel=1e-9, abs=1e-6)
                assert d_row["taxes"] == pytest.approx(m_row["taxes"], rel=1e-9, abs=1e-6)
                assert d_row["net_worth"] == pytest.approx(m_row["net_worth"], rel=1e-9, abs=1e-6)

            # Seeded stochastic return + collect_projections parity
            _assert_collect_projections_parity(planner, rng_seed=42, return_volatility=0.15)

    def test_stochastic_mortality_zero_vol_and_historical_method(self):
        planner = RetirementPlanner(_base_scenario())

        # stochastic=True, return_volatility=0.0: deterministic returns, sampled death_age
        fast, proj = _assert_collect_projections_parity(
            planner, rng_seed=42, return_volatility=0.0, stochastic=True,
        )
        assert fast["death_age"] is not None
        assert fast["death_age"] == proj["death_age"]

        # method="historical" with deterministic & stochastic mortality
        mc = MonteCarloEngine(planner)
        hist_det_a = mc.run(num_simulations=8, method="historical", seed=42, stochastic=False)
        hist_det_b = mc.run(num_simulations=8, method="historical", seed=42, stochastic=False)
        assert hist_det_a == hist_det_b
        assert hist_det_a["method"] == "historical"

        hist_stoch = mc.run(num_simulations=8, method="historical", seed=42, stochastic=True)
        assert hist_stoch["run_metadata"]["mortality_mode"] == "stochastic"
        assert hist_stoch["mortality_distribution"]

    @pytest.mark.parametrize("state", ["CA", "NY", "WA", "TX", "VT"])
    def test_state_tax_parity_across_states_and_conventions(self, state):
        # Direct calculate_taxes checks across states and statuses
        planner = RetirementPlanner(_base_scenario(state=state))
        inc_ord = TaxableIncome(ordinary=120_000, capital_gains=0, total=120_000)
        inc_cg = TaxableIncome(ordinary=50_000, capital_gains=400_000, total=450_000)

        t_ord_mfj = planner.calculate_taxes(2026, inc_ord, inflation_rate=0.025, filing_status=FilingStatus.MFJ)
        t_ord_single = planner.calculate_taxes(2026, inc_ord, inflation_rate=0.025, filing_status=FilingStatus.SINGLE)
        t_cg_mfj = planner.calculate_taxes(2026, inc_cg, inflation_rate=0.025, filing_status=FilingStatus.MFJ)

        assert t_ord_mfj > 0 and t_ord_single > t_ord_mfj
        assert t_cg_mfj > t_ord_mfj

        # Switch state in place on same planner to ensure tax bundle cache keys on state
        planner.scenario.state = "TX"
        t_tx_ord = planner.calculate_taxes(2026, inc_ord, inflation_rate=0.025, filing_status=FilingStatus.MFJ)
        t_tx_cg = planner.calculate_taxes(2026, inc_cg, inflation_rate=0.025, filing_status=FilingStatus.MFJ)
        planner.scenario.state = state
        assert planner.calculate_taxes(2026, inc_ord, inflation_rate=0.025, filing_status=FilingStatus.MFJ) == pytest.approx(t_ord_mfj)

        if state == "TX":
            assert t_ord_mfj == pytest.approx(t_tx_ord)
            assert t_cg_mfj == pytest.approx(t_tx_cg)
        elif state == "WA":
            # WA has no wage income tax, but levies 7% excise tax on LTCG above exemption (~270k indexed)
            assert t_ord_mfj == pytest.approx(t_tx_ord)
            assert t_cg_mfj > t_tx_cg
        elif state == "VT":
            # VT is unmodeled in state_tax.py: falls back to 0 state tax with an explicit warning
            assert t_ord_mfj == pytest.approx(t_tx_ord)
            assert any("VT" in w for w in planner.model_warnings)
        else:
            # CA and NY tax ordinary income above TX (federal-only)
            assert t_ord_mfj > t_tx_ord

        # Full simulation parity in both REAL and NOMINAL
        for conv in (MonetaryConvention.REAL, MonetaryConvention.NOMINAL):
            p = RetirementPlanner(_base_scenario(state=state, monetary_convention=conv))
            det = p.project_cash_flow()
            _, proj = _assert_collect_projections_parity(p, return_volatility=0.0)
            assert det[-1]["net_worth"] == pytest.approx(proj["projections"][-1]["net_worth"], rel=1e-9, abs=1e-5)

    def test_nominal_vs_real_equivalence_single_and_couple_rollover(self):
        # Single household (spouse=None)
        single_real = RetirementPlanner(_base_scenario(
            spouse=None,
            monetary_convention=MonetaryConvention.REAL,
            accounts=[
                Account("brok", "Brok", "brokerage", "taxable", 600_000, cost_basis=300_000, growth_rate=0.05),
            ],
            income_streams=[],
            social_security=SocialSecurity(primary_benefit_at_67=2_200, spouse_benefit_at_67=0),
        ))
        single_nom = RetirementPlanner(_base_scenario(
            spouse=None,
            monetary_convention=MonetaryConvention.NOMINAL,
            accounts=[
                Account("brok", "Brok", "brokerage", "taxable", 600_000, cost_basis=300_000, growth_rate=0.05),
            ],
            income_streams=[],
            social_security=SocialSecurity(primary_benefit_at_67=2_200, spouse_benefit_at_67=0),
        ))
        r_res, _ = _assert_collect_projections_parity(single_real, return_volatility=0.0)
        n_res, _ = _assert_collect_projections_parity(single_nom, return_volatility=0.0)
        horizon = single_real.scenario.primary.birth_date.year + single_real.scenario.primary.longevity_age - single_real.start_year
        factor = 1.025 ** horizon
        assert r_res["final_net_worth"] * factor == pytest.approx(n_res["final_net_worth"], abs=1.0)

        # Two spouses with asymmetric longevity -> rollover_pretax_ownership
        couple = RetirementPlanner(_base_scenario(
            start_year=2026,
            primary=Person("P", date(1956, 1, 1), date(2026, 1, 1), 72, coverage_type="auto"),  # dies 2028
            spouse=Person("S", date(1964, 1, 1), date(2026, 1, 1), 85, coverage_type="auto"),   # age 64 in 2028, lives to 2049
            accounts=[
                Account("cash", "Cash", "checking", "taxable", 500_000, cost_basis=500_000, growth_rate=0.0, asset_class="cash"),
                Account("ira_p", "Primary IRA", "trad_ira", "pre_tax", 400_000, owner="primary", growth_rate=0.04),
            ],
            income_streams=[],
            expenses=[Expense("living", "Living", 3_000, date(2026, 1, 1), date(2060, 12, 31))],
            social_security=SocialSecurity(primary_benefit_at_67=2_500, spouse_benefit_at_67=1_500),
        ))
        det = {row["year"]: row for row in couple.project_cash_flow()}
        _, proj = _assert_collect_projections_parity(couple, return_volatility=0.0)
        mc_by_year = {row["year"]: row for row in proj["projections"]}
        # In 2029 (primary dead, spouse age 65 < 75), rolled-over IRA has no RMD until spouse (born 1964) turns 75 (2039)
        assert det[2029]["withdrawals_by_account"].get("ira_p", 0.0) == 0.0
        assert mc_by_year[2029]["withdrawals_by_account"].get("ira_p", 0.0) == 0.0
        assert det[2038]["withdrawals_by_account"].get("ira_p", 0.0) == 0.0
        assert det[2039]["withdrawals_by_account"].get("ira_p", 0.0) > 0.0
        assert mc_by_year[2039]["withdrawals_by_account"].get("ira_p", 0.0) == pytest.approx(
            det[2039]["withdrawals_by_account"]["ira_p"], rel=1e-9,
        )
        # Original Account owner was not mutated
        assert couple.accounts["ira_p"].owner == "primary"

    @pytest.mark.parametrize("case,accounts,exp_access_yr,exp_depl_yr", [
        (
            "pure_access_shortfall",
            [Account("ira", "IRA", "trad_ira", "pre_tax", 500_000, growth_rate=0.0)],
            2026,
            None,
        ),
        (
            "pure_depletion_shortfall",
            [Account("cash", "Cash", "checking", "taxable", 1_000, cost_basis=1_000, growth_rate=0.0, asset_class="cash")],
            None,
            2026,
        ),
        (
            "both_access_and_depletion",
            [
                Account("cash", "Cash", "checking", "taxable", 1_000, cost_basis=1_000, growth_rate=0.0, asset_class="cash"),
                Account("ira", "IRA", "trad_ira", "pre_tax", 5_000, growth_rate=0.0),
            ],
            2026,
            2026,
        ),
    ])
    def test_unfunded_shortfall_parity_without_projections(self, case, accounts, exp_access_yr, exp_depl_yr):
        """When unfunded > 0, collect_projections=False still computes exact access vs depletion shortfall."""
        planner = RetirementPlanner(_base_scenario(
            start_year=2026,
            primary=Person("Young", date(1990, 1, 1), date(2026, 1, 1), 40, coverage_type="none"),
            spouse=None,
            accounts=accounts,
            income_streams=[],
            expenses=[Expense("living", "Living", 1_500, date(2026, 1, 1), date(2040, 12, 31))],
            social_security=SocialSecurity(primary_benefit_at_67=0, spouse_benefit_at_67=0),
            legacy_goal=0,
            withdrawal_access_policy="penalty_free",
        ))
        fast, proj = _assert_collect_projections_parity(planner, return_volatility=0.0)
        assert fast["access_shortfall_year"] == exp_access_yr
        assert fast["portfolio_depletion_year"] == exp_depl_yr
        assert proj["access_shortfall_year"] == exp_access_yr
        assert proj["portfolio_depletion_year"] == exp_depl_yr

    def test_contribution_deductions_not_leaked_into_non_contributing_years(self):
        """When a deductible IRA contribution occurs in year 1 and year 2 has negative
        available savings, year 2's projection row must report {} contribution_deductions
        rather than leaking year 1's cached last_contribution_deductions."""
        planner = RetirementPlanner(_base_scenario(
            start_year=2026,
            primary=Person("P", date(1980, 1, 1), date(2027, 1, 1), 65),
            spouse=None,
            accounts=[
                Account("cash", "Cash", "checking", "taxable", 20_000, cost_basis=20_000, growth_rate=0.0, asset_class="cash"),
                Account("ira", "Trad IRA", "trad_ira", "pre_tax", 50_000, owner="primary", contribution_priority=1, annual_contribution_cap=7_000),
            ],
            income_streams=[
                IncomeStream("sal", "Salary", owner="primary", monthly_amount=5_000, start_date=date(2026, 1, 1), end_date=date(2026, 12, 31), is_w2=True),
            ],
            expenses=[
                Expense("living", "Living", 3_000, date(2026, 1, 1), date(2050, 12, 31), is_must_spend=True),
            ],
            social_security=SocialSecurity(primary_benefit_at_67=0, spouse_benefit_at_67=0),
            contribution_policy={"owners": {"primary": {"workplace_plan": False, "ira_deduction": "deductible"}}},
        ))
        rows = planner.project_cash_flow()
        assert rows[0]["year"] == 2026
        assert rows[0]["contribution_deductions"] == {"ira": pytest.approx(7_000.0)}
        assert rows[1]["year"] == 2027
        assert rows[1]["contributions"] == {}
        assert rows[1]["contribution_deductions"] == {}


# ---------------------------------------------------------------------------
# 5. Multi-plan seeded MC parity across sample plans
# ---------------------------------------------------------------------------
class TestSamplePlansParity:
    @pytest.mark.parametrize("plan_name", list(SAMPLE_PLAN_PATHS))
    def test_deterministic_and_seeded_mc_parity_on_sample_plans(self, plan_name):
        plan_path = SAMPLE_PLAN_PATHS[plan_name]
        planner = RetirementPlanner.from_config(str(plan_path))

        # Deterministic projection vs zero-vol simulation
        det_rows = planner.project_cash_flow()
        assert len(det_rows) > 0
        _, zero_vol_proj = _assert_collect_projections_parity(planner, return_volatility=0.0)
        mc_rows = zero_vol_proj["projections"]
        assert len(det_rows) == len(mc_rows)
        for d_row, m_row in zip(det_rows, mc_rows):
            assert d_row["year"] == m_row["year"]
            assert d_row["income"] == pytest.approx(m_row["income"], rel=1e-9, abs=1e-5)
            assert d_row["expenses"] == pytest.approx(m_row["expenses"], rel=1e-9, abs=1e-5)
            assert d_row["taxes"] == pytest.approx(m_row["taxes"], rel=1e-9, abs=1e-5)
            assert d_row["net_worth"] == pytest.approx(m_row["net_worth"], rel=1e-9, abs=1e-5)

        # Seeded stochastic return simulation collect_projections=False vs True
        _assert_collect_projections_parity(planner, rng_seed=42, return_volatility=0.15)

        # Seeded MonteCarloEngine(20 sims, seed=42) reproducibility and ordering invariants
        mc_engine = MonteCarloEngine(planner)
        run1 = mc_engine.run(num_simulations=20, seed=42)
        run2 = mc_engine.run(num_simulations=20, seed=42)
        assert run1 == run2
        assert run1["run_metadata"]["effective_seed"] == 42
        assert run1["num_simulations"] == 20
        assert 0.0 <= run1["success_rate"] <= 1.0
        assert (
            run1["p10_final_nw"]
            <= run1["p25_final_nw"]
            <= run1["median_final_nw"]
            <= run1["p75_final_nw"]
            <= run1["p90_final_nw"]
        )
        assert run1["yearly_percentiles"]
        for pcts in run1["yearly_percentiles"].values():
            assert pcts["p10"] <= pcts["p25"] <= pcts["p50"] <= pcts["p75"] <= pcts["p90"]
        assert run1["outcomes"]["denominators"]["spending"] == 20
