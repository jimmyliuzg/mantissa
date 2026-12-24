"""
Core retirement planning engine.

Key design decisions:
- The engine supports two monetary conventions via ``MonetaryConvention``:
  * REAL (default): all simulation values are in constant (base-year)
    purchasing-power dollars; investment returns are real.
  * NOMINAL: all values are in year-of-production dollars; expenses,
    income, and returns inflate with the general price level.
- Tax brackets are always nominal (they come from tax_law.py as
  actual IRS values).  In REAL mode the engine temporarily converts
  real income to nominal before calling calculate_taxes() and converts
  the resulting tax back to real.
- Withdrawals follow a tax-efficient order: RMD → taxable → pre-tax → Roth.
- Taxes distinguish ordinary income, long-term capital gains, and tax-free.
"""
from __future__ import annotations
from typing import Any, Dict, List, Optional, Tuple
from datetime import datetime, date
import json
import math
import warnings
import numpy as np
from dataclasses import dataclass, field, replace
from enum import Enum

from .models import (
    Scenario, Person, Account, IncomeStream, Expense, ACCOUNT_TAX_DEFAULTS,
    Mortgage, Windfall, HousingEvent, RothConversion, RolloverEvent,
    Dependent, EconomicAssumptions, SocialSecurity, AgeEvent, TaxableIncome,
    AssetAllocation, GlidepathConfig, MonetaryConvention,
)

from .access import AccessLedger, reaches_age
from .config.loader import load_scenario_from_config, load_scenario_from_dict
from .investment_income import distribute
from .monetary import MonetaryPolicy
from .outcomes import OutcomeTracker
from .fixes import process_housing_event, process_roth_conversions, apply_medical_inflation
from .spending import realize_spending
from .tax_lots import calculate_121_exclusion
from .projection.services import make_year_context, make_state
from .projection.tax_eval import EngineTaxEvaluator
from .projection.withdrawals import (
    _UNIFIED_LIFETIME_TABLE,
    RMD_START_AGE,
    _rmd_divisor,
    WithdrawalStrategy,
    CostBasisTracker,
    WithdrawalResult,
    WithdrawalEngine,
)
from .sim_integration import calculate_401k_limit, compute_survivor_ss_benefit
from .state_tax import calculate_other_state_tax, state_tax_warning
from .rules import RuleRegistry
from .contributions import ContributionPolicy, validate_contribution_policy
from .household import (
    survivor_snapshot,
    normalize_filing_status,
    MortalityModel,
    rollover_pretax_ownership,
    stochastic_alive_snapshot,
    estimate_medicare_annual_cost,
)
from .ltc_solver import ltc_probability_by_age
from .tax_law import (
    TaxLawRegistry, FilingStatus,
    calculate_irmaa as tax_law_irmaa,
    calculate_aca_subsidy as tax_law_aca,
    calculate_estate_tax as tax_law_estate,
)


def _year_active_fraction(start_date: date, end_date: date, year: int) -> float:
    """Fraction of *year* during which a dated stream is active.

    End dates are exclusive: a stream ending on Jan 1 of *year* is
    treated as ending on Dec 31 of the prior year (e.g. a 30-year
    mortgage taken in 2023 ends on 2053-01-01 and makes its last
    payment in 2052).

    Returns 1.0 for streams spanning the full year and 0.0 for streams
    inactive in *year*.
    """
    from datetime import timedelta
    effective_end = end_date
    if end_date.month == 1 and end_date.day == 1:
        effective_end = end_date - timedelta(days=1)
    if year < start_date.year or year > effective_end.year:
        return 0.0
    year_start = date(year, 1, 1)
    year_end = date(year, 12, 31)
    days_in_year = (year_end - year_start).days + 1
    active_start = max(start_date, year_start)
    active_end = min(effective_end, year_end)
    if active_end < active_start:
        return 0.0
    active_days = (active_end - active_start).days + 1
    return active_days / days_in_year



# ---------------------------------------------------------------------------
# Tax calculation — delegates to tax_law.py for versioned brackets
# ---------------------------------------------------------------------------
# ACA (Affordable Care Act) subsidy constants — 2024 base year
# ---------------------------------------------------------------------------
_FPL_BASE_FAMILY_OF_4 = 31_200      # 2024 Federal Poverty Level for family of 4
_FPL_PER_ADDITIONAL_PERSON = 5_380  # Additional per person beyond 4

# Applicable percentage of household income used to calculate
# the "expected contribution" toward the second-lowest silver plan.
_ACA_APPLICABLE_PERCENTAGES: List[Tuple[float, float]] = [
    (1.33, 0.021),
    (1.50, 0.030),
    (2.00, 0.040),
    (2.50, 0.063),
    (3.00, 0.081),
    (4.00, 0.097),
]
_ACA_FPL_CLIFF_RATIO = 4.0  # No subsidy above 400% FPL (2024 baseline)

# Second-lowest silver plan monthly premiums (2024 approximations)
_ACA_SILVER_PREMIUMS: Dict[str, Dict[int, float]] = {
    "CA": {1: 800, 2: 1600, 3: 1800, 4: 2000, 5: 2200},
    "_default": {1: 800, 2: 1600, 3: 1800, 4: 2000, 5: 2200},
}

# ---------------------------------------------------------------------------
# Federal estate tax constants — 2024 base year
# ---------------------------------------------------------------------------
_ESTATE_TAX_RATE = 0.40
_ESTATE_EXEMPTION_SINGLE = 13_610_000   # $13.61M per person (2024)
_ESTATE_EXEMPTION_MFJ = 27_220_000      # $27.22M combined (2024)



# ---------------------------------------------------------------------------
# Fast tuple-bracket helper (bit-for-bit identical to tax_law.bracket_tax)
# ---------------------------------------------------------------------------
def _bracket_tax_tuples(
    taxable_income: float, brackets: Tuple[Tuple[float, float], ...]
) -> float:
    if taxable_income <= 0.0:
        return 0.0
    tax = 0.0
    prev = 0.0
    for upper, rate in brackets:
        if taxable_income <= upper:
            return tax + (taxable_income - prev) * rate
        tax += (upper - prev) * rate
        prev = upper
    return tax


def ss_claiming_factor(claiming_age: float) -> float:
    """SSA actuarial claiming factor relative to FRA 67 for ages in [62.0, 70.0]."""
    claiming_months = round(max(62.0, min(70.0, float(claiming_age))) * 12)
    months_delta = claiming_months - 67 * 12
    if months_delta == 0:
        return 1.0
    if months_delta > 0:
        return 1.0 + months_delta * (0.08 / 12.0)
    months_early = -months_delta
    first_36 = min(36, months_early)
    beyond_36 = max(0, months_early - 36)
    return 1.0 - first_36 * (5.0 / 900.0) - beyond_36 * (5.0 / 1200.0)


# ---------------------------------------------------------------------------
# Main engine
# ---------------------------------------------------------------------------
class RetirementPlanner:
    """
    Main retirement planning engine.

    Projects year-by-year cash flow, account balances, taxes,
    and runs Monte Carlo simulations to calculate success rates.
    """

    def __init__(self, scenario: Scenario):
        self.scenario = scenario
        self.rules = RuleRegistry(scenario.policy)
        self.contribution_policy = validate_contribution_policy(scenario.contribution_policy)
        if scenario.withdrawal_access_policy not in {"penalty_free", "unrestricted"}:
            raise ValueError("Unknown withdrawal_access_policy")
        self.accounts = {a.id: a for a in scenario.accounts}
        for a in scenario.accounts:
            if a.employer_match > 0 and a.account_type not in {"401k", "trad_401k", "roth_401k", "403b", "roth_403b", "457b", "roth_457b"}:
                raise ValueError(
                    f"Account {a.id}: employer_match requires a workplace retirement account"
                )
            expected = ACCOUNT_TAX_DEFAULTS.get(a.account_type)
            if expected and a.tax_treatment != expected and not (a.account_type == "401k" and a.tax_treatment == "roth"):
                raise ValueError(f"Account {a.id}: tax_treatment conflicts with retirement account type")
        if scenario.surplus_account_id is not None:
            destination = self.accounts.get(scenario.surplus_account_id)
            if not destination or not destination.liquid or destination.tax_treatment != "taxable" or destination.account_type in {"real_estate", "vehicle", "hsa", "529"}:
                raise ValueError("surplus_account_id must reference a liquid unrestricted taxable account")
        self.start_year = scenario.start_year or datetime.now().year
        if scenario.balance_date and scenario.balance_date != date(self.start_year, 1, 1):
            warnings.warn(
                "Balances are dated inside a year but this engine projects whole years. "
                "Use consistent January opening balances or a later start_year; "
                "do not treat full-year cash flow as a remaining-year forecast.", UserWarning)
        # When set by MonteCarloEngine for historical simulations, the planner
        # uses this list of sequential returns instead of random gaussian draws.
        self._historical_return_override: Optional[List[float]] = None
        self.model_warnings = []
        if scenario.balance_date and scenario.balance_date != date(self.start_year, 1, 1):
            self.model_warnings.append("Whole-year model: starting balance dates differ from January opening balances; completed flows are not netted out.")
        missing_basis = [a.id for a in scenario.accounts if a.tax_treatment == "taxable" and a.balance > 0 and a.cost_basis is None and a.account_type not in {"checking", "cash", "savings", "money_market", "vehicle"}]
        if missing_basis:
            self.model_warnings.append("Missing aggregate cost_basis; market value assumed for: " + ", ".join(missing_basis))
        if any(w.source_account and w.is_taxable and w.taxable_amount is None for w in scenario.windfalls):
            self.model_warnings.append("Sourced windfalls without taxable_amount are treated as transfers with zero modeled income; reconcile K-1 income and basis separately.")
        _state_warning = state_tax_warning(scenario.state)
        if _state_warning:
            self.model_warnings.append(_state_warning)
        for he in scenario.housing_events:
            if he.new_state:
                _reloc_warning = state_tax_warning(he.new_state)
                if _reloc_warning and _reloc_warning not in self.model_warnings:
                    self.model_warnings.append(_reloc_warning)
        self.model_warnings.append("Access policy support is conservative: annual opening-date eligibility, declared Roth IRA contribution/conversion principal with five-year clocks, and explicit qualified HSA funding. SEPP, separation exceptions, inherited-account rules, penalties, IRA nondeductible basis and full tax-return/K-1 rules are not modeled. Investment distributions use declared yields or simplified profiles.")
        if scenario.withdrawal_access_policy == "unrestricted":
            self.model_warnings.append("Unrestricted withdrawal policy bypasses retirement access restrictions; bridge feasibility is not validated.")
        if any(a.tax_treatment == "roth" and a.roth_first_contribution_year is None for a in scenario.accounts):
            self.model_warnings.append("Missing Roth first-contribution year: opening year is used as a conservative five-year clock; undeclared contribution basis is zero.")
        # Stress level (0..1): discretionary expenses are cut by
        # min_reduction × stress_level (behavioral response to market
        # stress).  CLI --stress and the `stress` command set it.
        self.input_readiness = {"provisional": False, "access_assessed": True, "items": []}
        self.stress_level = 0.0
        self._rules_for_tax_registry = self.rules
        self._tax_registry = self.rules
        self._contribution_readiness()

    def _contribution_readiness(self):
        items = self.input_readiness["items"]
        known = {item["path"] for item in items}
        owners = self.contribution_policy.get("owners", {})
        for account in self.accounts.values():
            if account.contribution_priority <= 0:
                continue
            owner = (account.owner or "primary").lower()
            assumptions = owners.get(owner, {})
            path = None
            if account.account_type in {"trad_ira", "traditional_ira"} and assumptions.get("ira_deduction", "unknown") != "deductible":
                path = f"contribution_policy.owners.{owner}.ira_deduction"
                message = "Automatic traditional IRA contributions require confirmed deductible treatment; unknown/nondeductible funding is skipped because IRA basis is not modeled."
            elif account.account_type == "hsa" and (not assumptions.get("hsa_eligible") or assumptions.get("hsa_coverage", "none") == "none"):
                path = f"contribution_policy.owners.{owner}.hsa_eligible"
                message = "Automatic HSA contributions require declared eligibility and individual/family coverage; unconfirmed funding is skipped."
            if path:
                if path not in known:
                    items.append({"path": path, "status": "missing", "detail": message})
                    known.add(path)
                if message not in self.model_warnings:
                    self.model_warnings.append(message)
                self.input_readiness["provisional"] = True
        if self.rules.policy.get("changes"):
            message = "User rule forecasts are scenario assumptions, not published law. Effective-year rule metadata identifies overrides and projections."
            if message not in self.model_warnings:
                self.model_warnings.append(message)

    def config_fingerprint(self):
        from .provenance import scenario_fingerprint
        return scenario_fingerprint(self.scenario)

    @classmethod
    def _from_loaded(
        cls,
        scenario: Scenario,
        readiness: Dict[str, Any],
        stress_level: float,
    ) -> 'RetirementPlanner':
        """Construct a planner from a loaded ``(scenario, readiness, stress_level)`` tuple."""
        planner = cls(scenario)
        planner.input_readiness = readiness
        planner._contribution_readiness()
        if not readiness["access_assessed"]:
            planner.model_warnings.append("Account access unassessed: total-only savings use an aggregate taxable proxy. Separate account types before relying on early-retirement funding.")
        if readiness["provisional"]:
            planner.model_warnings.append("Provisional inputs: review missing and estimated fields in input_readiness before relying on results.")
        planner.stress_level = stress_level
        return planner

    @classmethod
    def from_config(cls, config_path: str) -> 'RetirementPlanner':
        """Load planner from JSON config file."""
        scenario, readiness, stress_level = load_scenario_from_config(config_path)
        return cls._from_loaded(scenario, readiness, stress_level)

    @classmethod
    def from_dict(cls, config: Dict[str, Any]) -> 'RetirementPlanner':
        """Load planner from an in-memory configuration dictionary."""
        scenario, readiness, stress_level = load_scenario_from_dict(config)
        return cls._from_loaded(scenario, readiness, stress_level)

    @classmethod
    def from_json(cls, raw_json: str) -> 'RetirementPlanner':
        """Load planner from a raw JSON configuration string."""
        try:
            config = json.loads(raw_json)
        except json.JSONDecodeError as e:
            raise json.JSONDecodeError(
                f"Invalid JSON in config string: {e.msg}",
                e.doc,
                e.pos,
            ) from e
        return cls.from_dict(config)

    # ------------------------------------------------------------------
    # Equity glidepath / asset allocation
    # ------------------------------------------------------------------
    def get_equity_allocation(self, age: int) -> AssetAllocation:
        """Return age-appropriate asset allocation based on glidepath.

        When no glidepath is configured, returns 100% equity (backward
        compatible with existing behavior).

        The bond tent widens the bond allocation around retirement:
        - Within [retirement - pre, retirement + post]: use tent_equity_pct
        - After the tent: gradually ramp back to normal glidepath
        """
        gp = self.scenario.glidepath
        if gp is None:
            return AssetAllocation(equity_pct=1.0, bond_pct=0.0)

        # --- Normal glidepath interpolation ---
        normal_eq = self._interpolate_glidepath(gp.equity_by_age, age)

        # --- Bond tent adjustment ---
        ret_age = (self.scenario.primary.retirement_date.year
                   - self.scenario.primary.birth_date.year)
        tent_start = ret_age - gp.pre_retirement_years
        tent_end = ret_age + gp.post_retirement_years

        if age < tent_start:
            # Before tent: normal glidepath
            equity = normal_eq
        elif age <= tent_end:
            # During tent: use tent_equity_pct
            equity = gp.tent_equity_pct
        else:
            # After tent: ramp back from tent_equity_pct to normal
            years_past_tent = age - tent_end
            if years_past_tent >= gp.tent_ramp_years:
                equity = normal_eq
            else:
                # Linear interpolation from tent value to glidepath value
                t = years_past_tent / gp.tent_ramp_years
                equity = gp.tent_equity_pct + t * (normal_eq - gp.tent_equity_pct)

        equity = max(0.0, min(1.0, equity))
        bond = 1.0 - equity
        return AssetAllocation(equity_pct=equity, bond_pct=bond)

    @staticmethod
    def _interpolate_glidepath(
        equity_by_age: Dict[int, float],
        age: int,
    ) -> float:
        """Linearly interpolate equity percentage between age anchors."""
        if not equity_by_age:
            return 1.0

        ages = sorted(equity_by_age.keys())

        # Clamp to range
        if age <= ages[0]:
            return equity_by_age[ages[0]]
        if age >= ages[-1]:
            return equity_by_age[ages[-1]]

        # Find bracketing ages
        for i in range(len(ages) - 1):
            if ages[i] <= age <= ages[i + 1]:
                a0, a1 = ages[i], ages[i + 1]
                e0, e1 = equity_by_age[a0], equity_by_age[a1]
                t = (age - a0) / (a1 - a0) if a1 != a0 else 0
                return e0 + t * (e1 - e0)

        return equity_by_age[ages[-1]]

    def get_growth_rate_for_allocation(
        self,
        account: Account,
        allocation: AssetAllocation,
        scenario: str = "mean",
    ) -> float:
        """Compute net growth rate for an account given an allocation.

        Returns: equity_rate * equity_pct + bond_rate * bond_pct,
        minus the account's expense ratio.

        Uses scenario-level capital market assumptions by default.
        If account.growth_rate is set, it overrides the equity rate
        for backward compatibility with legacy configs.
        """
        rates = self.scenario.economic.get_rate(scenario)
        inflation = rates["general_inflation"]

        # Scenario-level capital market assumptions
        bond_rate = rates["bond_real_return"]
        equity_rate = rates["equity_real_return"]

        # Per-account override: if growth_rate is set, use it as equity rate
        # (backward compatibility with configs that specify a single blended rate)
        if account.growth_rate is not None and account.growth_rate != 0:
            equity_rate = account.growth_rate

        if self.scenario.monetary_convention == MonetaryConvention.NOMINAL:
            bond_rate = (1.0 + bond_rate) * (1.0 + inflation) - 1.0
            equity_rate = (1.0 + equity_rate) * (1.0 + inflation) - 1.0

        gross_rate = (equity_rate * allocation.equity_pct
                      + bond_rate * allocation.bond_pct)
        net_rate = gross_rate - account.expense_ratio * (1 + inflation if self.scenario.monetary_convention == MonetaryConvention.NOMINAL else 1)
        return net_rate

    def _account_growth_rate(self, account: Account, year: int,
                             rates: Dict) -> float:
        """Deterministic annual growth rate for an account (no volatility).

        Mirrors the Monte Carlo growth step: allocation rates are already
        convention-adjusted inside get_growth_rate_for_allocation; the
        non-allocation rates (real estate, depreciating assets, cash) are
        real and get converted exactly once.
        """
        return self._annual_account_return(account, year, rates.get("scenario", "mean"), rates, 0.0)

    def _liquid_portfolio(self, balances):
        return sum(max(0.0, value) for aid, value in balances.items()
                   if aid in self.accounts and self.accounts[aid].liquid
                   and not self.accounts[aid].exclude_from_withdrawals
                   and self.accounts[aid].account_type not in {"real_estate", "vehicle", "529", "hsa"}) + max(0.0, balances.get("_unallocated_cash", 0.0))

    def _account_allocation(self, account: Account, year: int) -> AssetAllocation:
        if account.asset_class == "equity":
            return AssetAllocation(1.0, 0.0)
        if account.asset_class == "bond":
            return AssetAllocation(0.0, 1.0)
        if account.equity_pct is not None:
            return AssetAllocation(account.equity_pct, 1 - account.equity_pct)
        return self.get_equity_allocation(self._account_owner_age(account, year))

    def _annual_account_return(self, account, year, scenario_name, rates,
                               equity_volatility, equity_z=0.0, bond_z=0.0,
                               historical=None):
        inflation = rates["general_inflation"]
        policy = MonetaryPolicy(self.scenario.monetary_convention, self.start_year, inflation)
        # Cash, property and vehicles do not acquire stock-market shocks.
        if account.asset_class == "cash" or account.account_type in {"checking", "cash", "savings", "money_market"}:
            rate = account.growth_rate or 0.0
            return policy.portfolio_return_to_convention(rate - account.expense_ratio, inflation)
        if account.account_type == "real_estate" or account.is_depreciating or account.growth_rate == 0:
            rate = (-0.04 if account.is_depreciating else
                    account.growth_rate if account.growth_rate is not None else
                    rates["housing_appreciation"] if account.account_type == "real_estate" else 0.0)
            return policy.portfolio_return_to_convention(rate, inflation)
        allocation = self._account_allocation(account, year)
        mean = self.get_growth_rate_for_allocation(account, allocation, scenario_name)
        if historical is not None:
            # Historical series supplies EQUITY only; bonds use the configured CMA.
            equity_rate = historical
            if self.scenario.monetary_convention == MonetaryConvention.REAL:
                equity_rate = (1 + historical) / (1 + inflation) - 1
            bond_rate = policy.portfolio_return_to_convention(rates["bond_real_return"], inflation)
            return allocation.equity_pct * equity_rate + allocation.bond_pct * bond_rate - account.expense_ratio * (1 + inflation if self.scenario.monetary_convention == MonetaryConvention.NOMINAL else 1)
        if equity_volatility <= 0:
            return mean
        equity_vol = account.return_volatility if account.return_volatility is not None else equity_volatility
        bond_vol = self.scenario.economic.bond_return_volatility
        shock = allocation.equity_pct * equity_vol * equity_z + allocation.bond_pct * bond_vol * bond_z
        if self.scenario.monetary_convention == MonetaryConvention.NOMINAL:
            shock *= 1 + inflation
        return mean + shock

    def get_account_balance(self, account_id: str, year: int,
                            scenario: str = "mean") -> float:
        """Get projected account balance for a given year (deterministic)."""
        account = self.accounts.get(account_id)
        if not account:
            return 0.0

        years = year - self.start_year
        rates = self.scenario.economic.get_rate(scenario)
        rates["scenario"] = scenario
        rate = self._account_growth_rate(account, year, rates)
        return account.project_balance(years, rate)

    def _dependents_under_26(self, year: int) -> int:
        """Number of configured dependents under 26 in *year*.

        Children can stay on a parent's ACA plan until 26, so they count
        toward the household family size for subsidy calculation.
        """
        count = 0
        for dep in self.scenario.dependents:
            age = year - dep.birth_date.year
            if 0 <= age < 26:
                count += 1
        return count

    def _account_owner_age(self, account: Account, year: int) -> int:
        owner = (account.owner or "primary").lower()
        # Single-household (issue #3): there is no spouse, so any
        # account with owner 'spouse' falls back to the primary. The
        # legacy lookup-by-spouse-name still works because the
        # `owner in {"spouse", spouse_name}` branch only matches when
        # the spouse exists.
        if self.scenario.spouse is None:
            return year - self.scenario.primary.birth_date.year
        spouse_name = self.scenario.spouse.name.lower()
        person = self.scenario.spouse if owner in {"spouse", spouse_name} else self.scenario.primary
        return year - person.birth_date.year

    def calculate_net_worth(self, year: int, scenario: str = "mean",
                            mortgage_balances: Optional[Dict[str, float]] = None) -> Dict:
        """Calculate net worth at a given year.

        When *mortgage_balances* is provided (deterministic projections),
        outstanding mortgage balances are counted as liabilities so the
        result matches the Monte Carlo path's net-worth convention.
        """
        total_assets = 0
        total_liabilities = 0
        account_balances = {}

        for account_id, account in self.accounts.items():
            balance = self.get_account_balance(account_id, year, scenario)
            account_balances[account_id] = balance

            if balance >= 0:
                total_assets += balance
            else:
                total_liabilities += abs(balance)

        if mortgage_balances:
            total_liabilities += sum(
                b / nominal_factor for b in mortgage_balances.values() if b > 0)

        return {
            "total_assets": total_assets,
            "total_liabilities": total_liabilities,
            "net_worth": total_assets - total_liabilities,
            "accounts": account_balances,
        }

    # ------------------------------------------------------------------
    # Income
    # ------------------------------------------------------------------
    def _medical_expenses_base(self, year: int) -> float:
        """Current-year medical-category expense total (with age events)."""
        mods = self.calculate_age_events(year)
        total = 0.0
        for exp in self.scenario.expenses:
            if exp.is_one_time or exp.category != "medical":
                continue
            if exp.repeat_every_years is not None and exp.repeat_every_years >= 1:
                if year < exp.start_date.year or year > exp.end_date.year or (year - exp.start_date.year) % exp.repeat_every_years != 0:
                    continue
                if exp.one_time_amount > 0:
                    total += exp.one_time_amount
                    continue
            monthly = mods.get(exp.id, exp.monthly_amount)
            total += (monthly * 12
                      * _year_active_fraction(exp.start_date, exp.end_date, year))
        return total

    def _medical_inflation_extra(self, year: int, excess_rate: float) -> float:
        """Extra healthcare cost from medical inflation exceeding general.

        Age events step healthcare costs up (e.g. 65 -> Medicare costs,
        75 -> LTC).  The excess rate compounds only from the start of the
        CURRENT cost level (expense start or the latest age-event
        trigger), not from the simulation start — otherwise a $120K LTC
        step at 75 would compound for 50+ years.
        """
        if excess_rate <= 0 or year <= self.start_year:
            return 0.0
        mods = self.calculate_age_events(year)
        total_extra = 0.0
        for exp in self.scenario.expenses:
            if exp.is_one_time or exp.category != "medical":
                continue
            if exp.repeat_every_years is not None and exp.repeat_every_years >= 1:
                if year < exp.start_date.year or year > exp.end_date.year or (year - exp.start_date.year) % exp.repeat_every_years != 0:
                    continue
                if exp.one_time_amount > 0:
                    base = exp.one_time_amount
                else:
                    monthly = mods.get(exp.id, exp.monthly_amount)
                    base = monthly * 12 * _year_active_fraction(
                        exp.start_date, exp.end_date, year)
            else:
                monthly = mods.get(exp.id, exp.monthly_amount)
                base = monthly * 12 * _year_active_fraction(
                    exp.start_date, exp.end_date, year)
            if base <= 0:
                continue
            # Level start = the latest age-event trigger year (or expense
            # start).  Trigger age is relative to the younger person.
            younger_birth = max(
                self.scenario.primary.birth_date.year,
                self.scenario.spouse.birth_date.year
                if self.scenario.spouse is not None
                else self.scenario.primary.birth_date.year,
            )
            latest_trigger = 0
            for ev in self.scenario.age_events:
                if ev.expense_id == exp.id:
                    trigger_year = younger_birth + ev.trigger_age
                    if trigger_year <= year:
                        latest_trigger = max(latest_trigger, trigger_year)
            level_start = max(exp.start_date.year, latest_trigger)
            years = year - level_start
            if years > 0:
                total_extra += base * ((1.0 + excess_rate) ** years - 1.0)
        return total_extra

    def calculate_annual_income(
        self,
        year: int,
        scenario: str = "mean",
        *,
        primary_alive: bool = True,
        spouse_alive: bool = True,
    ) -> Dict:
        """Calculate total income for a year.

        Supports two modes per stream:
        - Legacy: monthly_amount × 12 × growth (unchanged)
        - Enhanced: base_salary + bonus + equity (new fields)
        """
        total_income = 0
        income_by_source = {}
        wages_by_owner = {}

        spouse_obj = self.scenario.spouse
        spouse_name_lower = spouse_obj.name.lower() if spouse_obj is not None else None

        for stream in self.scenario.income_streams:
            fraction = _year_active_fraction(
                stream.start_date, stream.end_date, year)
            if fraction <= 0:
                continue

            survivor_factor = 1.0
            if stream.stream_type in {"pension", "annuity"}:
                owner_norm = (stream.owner or "primary").lower()
                is_spouse_owner = (
                    spouse_obj is not None
                    and owner_norm in {"spouse", spouse_name_lower}
                )
                owner_alive = spouse_alive if is_spouse_owner else primary_alive
                if not owner_alive:
                    other_alive = (
                        (primary_alive if is_spouse_owner else spouse_alive)
                        and spouse_obj is not None
                    )
                    survivor_factor = stream.survivor_benefit_pct if other_alive else 0.0
                if survivor_factor <= 0.0:
                    continue

            total_before_stream = total_income
            years_active = year - stream.start_date.year

            if stream.base_salary or stream.equity:
                # Enhanced mode: base + bonus + equity
                stream_income = 0

                # Base salary (prorated for partial start/end years)
                if stream.base_salary:
                    base = stream.base_salary["annual"]
                    growth = stream.base_salary.get("growth_rate", 0)
                    stream_income += (base * (1 + growth) ** years_active
                                      * fraction)

                    # Bonus (annual lump sum) — skip if the stream ends
                    # before the payment month in the final year
                    if stream.bonus and stream.bonus.annual > 0:
                        payment_date = date(year, stream.bonus.payment_month, 1)
                        if stream.start_date <= payment_date < stream.end_date:
                            bonus_growth = stream.bonus.growth_rate
                            stream_income += (stream.bonus.annual
                                              * (1 + bonus_growth) ** years_active)

                    # RSU equity — day-exact via equity.end_date
                    # (defaulted to the stream end date at parse time)
                    if stream.equity and stream.equity.ticker:
                        rsu_income = self.calculate_annual_rsu_income(
                            year, stream.equity)
                        stream_income += rsu_income
                        if rsu_income * survivor_factor > 0:
                            income_by_source[f"{stream.name} — RSU"] = rsu_income * survivor_factor

                    stream_income *= survivor_factor
                    total_income += stream_income
                    income_by_source[stream.name] = stream_income
                else:
                    # Enhanced stream with equity only (no base salary)
                    if stream.equity and stream.equity.ticker:
                        rsu_income = self.calculate_annual_rsu_income(
                            year, stream.equity) * survivor_factor
                        stream_income += rsu_income
                        if rsu_income > 0:
                            income_by_source[f"{stream.name} — RSU"] = rsu_income
                    total_income += stream_income
            else:
                # Legacy mode: flat monthly amount with growth
                amount = (stream.monthly_amount * 12
                          * (1 + stream.growth_rate) ** years_active
                          * fraction * survivor_factor)
                total_income += amount
                income_by_source[stream.name] = amount
            if stream.stream_type == "w2" and stream.is_w2 and not stream.is_passive and not stream.is_ss:
                wages_by_owner[stream.owner] = wages_by_owner.get(stream.owner, 0.0) + total_income - total_before_stream

        return {"total": total_income, "by_source": income_by_source, "wages_by_owner": wages_by_owner}

    # ------------------------------------------------------------------
    # Equity Compensation — RSU vesting math (stateless)
    # ------------------------------------------------------------------
    def calculate_annual_rsu_income(self, year: int, equity) -> float:
        """Calculate total RSU income for a year from all active grants + refreshers.

        Args:
            year: Calendar year.
            equity: EquityComp instance with grants and optional refresher policy.

        Returns:
            Total RSU income in dollars (shares × current_price).
        """
        from .models import RSUGrant, EquityComp
        total_shares = 0.0

        # 1. Explicit grants
        for grant in equity.grants:
            if equity.end_date and grant.grant_date > equity.end_date:
                continue  # grant cancelled
            shares = self._vested_shares_in_year(grant, year, equity.end_date)
            total_shares += shares

        # 2. Auto-generated refreshers
        if equity.refreshers:
            policy = equity.refreshers
            for grant_year in range(policy.start_year, min(year, policy.end_year) + 1):
                if equity.end_date and date(grant_year, policy.grant_month, 1) > equity.end_date:
                    continue
                grant_shares = policy.annual_shares * (1 + policy.growth_rate) ** (grant_year - policy.start_year)
                grant_date = date(grant_year, policy.grant_month, 1)
                # Determine periodic shares based on vesting pattern
                if policy.vesting_pattern == "quarterly":
                    periodic = grant_shares / 4  # shares per quarter
                    total = grant_shares * 4     # 4 years × annual_shares
                elif policy.vesting_pattern == "monthly":
                    periodic = grant_shares / 12
                    total = grant_shares * 4
                else:
                    periodic = grant_shares
                    total = grant_shares * 4
                synthetic_grant = RSUGrant(
                    id=f"grant_{grant_year}",
                    grant_date=grant_date,
                    total_shares=total,
                    vesting_pattern=policy.vesting_pattern,
                    periodic_shares=periodic,
                    status="forecasted" if year > grant_year + 1 else "active",
                    first_vest_date=self._add_months(grant_date, policy.vesting_delay_months),
                )
                total_shares += self._vested_shares_in_year(synthetic_grant, year, equity.end_date)

        return total_shares * equity.current_price

    @staticmethod
    def _add_months(value: date, months: int) -> date:
        import calendar
        n = value.year * 12 + value.month - 1 + months
        year, month0 = divmod(n, 12)
        month = month0 + 1
        return date(year, month, min(value.day, calendar.monthrange(year, month)[1]))

    def _vested_shares_in_year(self, grant, year: int, end_date=None) -> float:
        """How many shares from this grant vest in a given year. Stateless."""
        if grant.status == "cancelled":
            return 0.0
        if grant.cliff_date and end_date and grant.cliff_date >= end_date:
            return 0.0
        if grant.first_vest_date and grant.vesting_pattern in {"quarterly", "monthly"}:
            interval = 3 if grant.vesting_pattern == "quarterly" else 1
            first = grant.first_vest_date
            total = 0.0
            for i in range(16 if interval == 3 else 48):
                vest = self._add_months(first, i * interval)
                if vest.year == year and (end_date is None or vest < end_date):
                    total += max(0.0, min(grant.periodic_shares, grant.total_shares - i * grant.periodic_shares))
            return total
        if end_date and date(year, 1, 1) >= end_date:
            return 0  # employment end is exclusive

        if end_date and end_date.year == year:
            # Dated legacy fallback for an employment-ending year. Explicit schedules win above.
            if grant.vesting_pattern == "cliff_quarterly":
                if grant.cliff_date is None:
                    return 0.0
                first = self._add_months(grant.cliff_date, 3) if grant.cliff_replaces_first_vest else date(grant.cliff_date.year + 1, 1, 1)
                interval = 3
                schedule = [(grant.cliff_date, grant.cliff_shares)]
            else:
                interval = 3 if grant.vesting_pattern == "quarterly" else 1
                first = self._add_months(grant.grant_date, 2 if interval == 3 else 0)
                schedule = []
            schedule += [(self._add_months(first, i * interval), grant.periodic_shares) for i in range(48)]
            vested = 0.0
            in_year = 0.0
            for vest, shares in sorted(schedule):
                actual = min(shares, max(0.0, grant.total_shares - vested))
                vested += actual
                if vest.year == year and vest < end_date:
                    in_year += actual
            return in_year
        if grant.vesting_pattern == "cliff_quarterly":
            return self._cliff_quarterly_vests(grant, year)
        elif grant.vesting_pattern == "quarterly":
            return self._quarterly_vests(grant, year)
        elif grant.vesting_pattern == "monthly":
            return self._monthly_vests(grant, year)
        return 0

    def _cliff_quarterly_vests(self, grant, year: int) -> float:
        """Cliff + quarterly vesting. Handles cliff_replaces_first_vest.

        Stateless: computes cumulative vests up to year and year-1, returns delta.
        """
        cumulative_now = self._cliff_quarterly_cumulative(grant, year)
        cumulative_prev = self._cliff_quarterly_cumulative(grant, year - 1)
        return min(cumulative_now - cumulative_prev, grant.total_shares - cumulative_prev)

    def _cliff_quarterly_cumulative(self, grant, year: int) -> float:
        """Cumulative shares vested through end of `year`."""
        if grant.cliff_date is None or year < grant.cliff_date.year:
            return 0.0

        total = grant.cliff_shares  # cliff always vests

        if grant.cliff_replaces_first_vest:
            # Cliff replaces Q1: Q2,Q3,Q4 in cliff year, then 4/yr after
            years_after_cliff = max(0, year - grant.cliff_date.year)
            if years_after_cliff == 0:
                total += grant.periodic_shares * 3  # Q2, Q3, Q4
            else:
                total += grant.periodic_shares * 3  # Q2-Q4 of cliff year
                total += grant.periodic_shares * 4 * years_after_cliff
        else:
            # Cliff only in cliff year, quarterly starts year after
            years_after_cliff = max(0, year - grant.cliff_date.year)
            total += grant.periodic_shares * 4 * years_after_cliff

        return min(total, grant.total_shares)

    def _quarterly_vests(self, grant, year: int) -> float:
        """Quarterly vesting, no cliff. Stateless cumulative approach."""
        cumulative_now = self._quarterly_cumulative(grant, year)
        cumulative_prev = self._quarterly_cumulative(grant, year - 1)
        return min(cumulative_now - cumulative_prev, grant.total_shares - cumulative_prev)

    def _quarterly_cumulative(self, grant, year: int) -> float:
        """Cumulative shares vested through end of `year`, capped at total_shares."""
        if year < grant.grant_date.year:
            return 0.0

        if year == grant.grant_date.year:
            months_active = 13 - grant.grant_date.month
            quarters = months_active // 3
            return min(grant.periodic_shares * quarters, grant.total_shares)

        years_after_grant = year - grant.grant_date.year
        first_year_quarters = (13 - grant.grant_date.month) // 3
        total_quarters = first_year_quarters + 4 * years_after_grant
        # Cap: 4-year vest = max 16 quarters
        total_quarters = min(total_quarters, 16)
        return min(grant.periodic_shares * total_quarters, grant.total_shares)

    def _monthly_vests(self, grant, year: int) -> float:
        """Monthly vesting. Stateless cumulative approach."""
        cumulative_now = self._monthly_cumulative(grant, year)
        cumulative_prev = self._monthly_cumulative(grant, year - 1)
        return min(cumulative_now - cumulative_prev, grant.total_shares - cumulative_prev)

    def _monthly_cumulative(self, grant, year: int) -> float:
        """Cumulative shares vested through end of `year`, capped at total_shares."""
        if year < grant.grant_date.year:
            return 0.0

        if year == grant.grant_date.year:
            months_active = 13 - grant.grant_date.month
            return min(grant.periodic_shares * months_active, grant.total_shares)

        years_after_grant = year - grant.grant_date.year
        first_year_months = 13 - grant.grant_date.month
        total_months = first_year_months + 12 * years_after_grant
        # Cap: 4-year vest = max 48 months
        total_months = min(total_months, 48)
        return min(grant.periodic_shares * total_months, grant.total_shares)

    # ------------------------------------------------------------------
    # Expenses  — FIX: no inflation multiplier (returns are real)
    # ------------------------------------------------------------------
    def calculate_annual_expenses(
        self,
        year: int,
        scenario: str = "mean",
        stress_level: float = 0.0,
        mortgage_balances: Optional[Dict[str, float]] = None,
        event_mortgage_terms: Optional[Dict[str, tuple]] = None,
        debt_balances: Optional[Dict[str, float]] = None,
    ) -> Dict:
        """Calculate total expenses for a year.

        Since investment returns are REAL (inflation-adjusted), all
        dollar amounts in the simulation are in constant purchasing-
        power terms.  Expenses are therefore **not** escalated by
        inflation — they already represent the real cost each year.

        Args:
            year: Calendar year.
            scenario: Economic scenario (for age-event overrides only).
            stress_level: 0.0 = normal, 1.0 = max stress (clamped) —
                discretionary expenses (is_must_spend=False) are cut by
                min_reduction x stress_level. Remaining reduction allowances
                are returned by expense ID for flexible spending strategies.
            mortgage_balances: Optional dict of mortgage.id -> remaining
                balance.  When provided, each year's payment is amortized:
                interest = balance * rate, principal = payment - interest,
                and the dict is updated in place.  Mortgages paid down to
                zero stop generating expenses.  When None, payments are
                modeled flat (legacy behavior).
        """
        stress_level = max(0.0, min(1.0, stress_level))
        total_expenses = 0
        debt_factor = (1 + self.scenario.economic.get_rate(scenario)["general_inflation"]) ** (year - self.start_year)
        expenses_by_category = {}
        mortgage_payments = {}
        debt_payments = {}
        expenses_by_id = {}
        planned_by_expense = {}
        reducible_by_expense = {}
        expense_mods = self.calculate_age_events(year)
        mortgage_interest = 0.0
        ca_mortgage_interest = 0.0
        rental_interest = 0.0

        for expense in self.scenario.expenses:
            amount = 0.0
            unreduced_amount = 0.0
            if expense.is_one_time:
                if expense.one_time_date and expense.one_time_date.year == year:
                    amount = expense.one_time_amount
                    unreduced_amount = amount
                    if not expense.is_must_spend:
                        amount *= (1.0 - expense.min_reduction * stress_level)
                    total_expenses += amount
                    expenses_by_category[expense.name] = expenses_by_category.get(expense.name, 0.0) + amount
            else:
                if expense.start_date.year <= year <= expense.end_date.year:
                    if expense.repeat_every_years is not None and expense.repeat_every_years >= 1:
                        if (year - expense.start_date.year) % expense.repeat_every_years == 0:
                            growth_rate = (
                                expense.real_growth_rate
                                if expense.real_growth_rate
                                else expense.growth_rate)
                            if expense.one_time_amount > 0:
                                amount = expense.one_time_amount
                                if growth_rate:
                                    amount *= (1 + growth_rate) ** (
                                        year - expense.start_date.year)
                            else:
                                monthly = expense_mods.get(expense.id, expense.monthly_amount)
                                amount = monthly * 12
                                if growth_rate:
                                    amount *= (1 + growth_rate) ** (
                                        year - expense.start_date.year)
                                amount *= _year_active_fraction(
                                    expense.start_date, expense.end_date, year)

                            unreduced_amount = amount
                            if stress_level > 0 and not expense.is_must_spend:
                                reduction = expense.min_reduction * stress_level
                                amount *= (1.0 - reduction)

                            total_expenses += amount
                            expenses_by_category[expense.name] = expenses_by_category.get(expense.name, 0.0) + amount
                    else:
                        monthly = expense.monthly_amount

                        # Apply age-event overrides
                        if expense.id in expense_mods:
                            monthly = expense_mods[expense.id]

                        # NO inflation multiplier — returns are real, so
                        # expenses stay flat in real terms.
                        amount = monthly * 12
                        # Explicit real growth (e.g. childcare costs outpace
                        # general inflation).  real_growth_rate wins; the
                        # legacy growth_rate is treated as REAL growth too
                        # (matching Account.growth_rate semantics).
                        growth_rate = (
                            expense.real_growth_rate
                            if expense.real_growth_rate
                            else expense.growth_rate)
                        if growth_rate:
                            amount *= (1 + growth_rate) ** (
                                year - expense.start_date.year)
                        # Prorate partial start/end years (end-exclusive)
                        amount *= _year_active_fraction(
                            expense.start_date, expense.end_date, year)

                        unreduced_amount = amount
                        # Apply stress reduction for discretionary expenses
                        if stress_level > 0 and not expense.is_must_spend:
                            reduction = expense.min_reduction * stress_level
                            amount *= (1.0 - reduction)

                        total_expenses += amount
                        expenses_by_category[expense.name] = expenses_by_category.get(expense.name, 0.0) + amount

            expenses_by_id[expense.id] = amount
            planned_by_expense[expense.id] = unreduced_amount
            if amount > 0 and not expense.is_must_spend:
                limit = max(0.0, min(1.0, expense.min_reduction))
                remaining_fraction = 1.0 - limit * stress_level
                # Stress cuts have already spent part of this category's
                # reduction allowance. Do not cut the same dollars twice.
                reducible_by_expense[expense.id] = (
                    amount * limit * (1.0 - stress_level) / remaining_fraction
                    if remaining_fraction > 0 else 0.0)

        # Add mortgage payments (amortized when balances are tracked).
        # Mortgages amortize monthly (US convention: nominal APR / 12);
        # annual-compounding on the year-start balance diverges from real
        # schedules and leaves a phantom residual liability.
        for mortgage in self.scenario.mortgages:
            if mortgage.start_date.year <= year <= mortgage.end_date.year:
                if mortgage_balances is not None:
                    balance = mortgage_balances.get(mortgage.id, 0.0)
                    if balance <= 0:
                        continue  # Paid off — no more payments
                    end = mortgage.end_date
                    for event in self.scenario.housing_events:
                        if event.sale_price > 0 and event.property_id == mortgage.property_id:
                            end = min(end, event.event_date)
                    fraction = _year_active_fraction(mortgage.start_date, end, year)
                    amount = 0.0
                    months = round(12 * fraction)
                    first_month = max(1, mortgage.start_date.month if mortgage.start_date.year == year else 1)
                    for month in range(first_month, first_month + months):
                        rate, monthly_payment = mortgage.interest_rate, mortgage.monthly_payment
                        for change in sorted(mortgage.rate_changes, key=lambda c: c["date"]):
                            if date.fromisoformat(change["date"]) <= date(year, min(month, 12), 1):
                                rate = change.get("interest_rate", rate)
                                monthly_payment = change.get("monthly_payment", monthly_payment)
                        monthly_rate = rate / 12
                        if balance <= 0:
                            break
                        interest = balance * monthly_rate
                        payment = min(
                            monthly_payment, balance + interest)
                        if mortgage.deduction_kind == "itemized":
                            mortgage_interest += interest * min(1.0, mortgage.deductible_debt_limit / balance)
                            ca_mortgage_interest += interest * min(1.0, mortgage.ca_deductible_debt_limit / balance)
                        elif mortgage.deduction_kind == "rental":
                            rental_interest += interest
                        balance -= payment - interest
                        amount += payment
                    mortgage_balances[mortgage.id] = max(0.0, balance)
                else:
                    amount = mortgage.monthly_payment * 12 * _year_active_fraction(
                        mortgage.start_date, mortgage.end_date, year)
                amount /= debt_factor
                total_expenses += amount
                expenses_by_category[f"Mortgage - {mortgage.name}"] = expenses_by_category.get(f"Mortgage - {mortgage.name}", 0.0) + amount
                mortgage_payments[f"Mortgage - {mortgage.name}"] = mortgage_payments.get(f"Mortgage - {mortgage.name}", 0.0) + amount

        # Mortgages created by housing events (not in scenario.mortgages):
        # amortize from the event date using the payment computed at
        # creation.  Terms stored as (rate, monthly_payment, start_date).
        if mortgage_balances is not None and event_mortgage_terms:
            static_ids = {m.id for m in self.scenario.mortgages}
            for mort_id, balance in list(mortgage_balances.items()):
                if mort_id in static_ids or balance <= 0:
                    continue
                terms = event_mortgage_terms.get(mort_id)
                if terms is None:
                    continue  # liability tracked, payment terms unknown
                rate, payment, start_date = terms
                if year < start_date.year:
                    continue
                months = 12
                if year == start_date.year:
                    # payments begin the month after the event
                    months = 12 - start_date.month
                amount = 0.0
                monthly_rate = rate / 12
                origin = next((he for he in self.scenario.housing_events if (he.new_mortgage_id or f"{he.id}_mortgage") == mort_id), None)
                for _ in range(months):
                    if balance <= 0:
                        break
                    interest = balance * monthly_rate
                    if origin and origin.mortgage_deduction_kind == "itemized":
                        mortgage_interest += interest * min(1.0, origin.deductible_debt_limit / balance)
                        ca_mortgage_interest += interest * min(1.0, origin.ca_deductible_debt_limit / balance)
                    elif origin and origin.mortgage_deduction_kind == "rental":
                        rental_interest += interest
                    pmt = min(payment, balance + interest)
                    balance -= pmt - interest
                    amount += pmt
                mortgage_balances[mort_id] = max(0.0, balance)
                if amount > 0:
                    amount /= debt_factor
                    total_expenses += amount
                    expenses_by_category[f"Mortgage - {mort_id}"] = expenses_by_category.get(f"Mortgage - {mort_id}", 0.0) + amount
                    mortgage_payments[f"Mortgage - {mort_id}"] = amount

        # Non-mortgage debts (amortized monthly identically to mortgages)
        for debt in self.scenario.debts:
            end = debt.end_date or date(2200, 12, 31)
            fraction = _year_active_fraction(debt.start_date, end, year)
            if fraction <= 0:
                continue
            monthly_pmt = debt.monthly_payment if debt.monthly_payment > 0 else (debt.minimum_payment or 0.0)
            if debt_balances is not None:
                balance = debt_balances.get(debt.id, 0.0)
                if balance <= 0:
                    continue
                months = round(12 * fraction)
                monthly_rate = debt.interest_rate / 12.0
                amount = 0.0
                for _ in range(months):
                    if balance <= 0:
                        break
                    interest = balance * monthly_rate
                    payment = min(monthly_pmt, balance + interest)
                    balance = max(0.0, balance + interest - payment)
                    amount += payment
                debt_balances[debt.id] = balance
            else:
                amount = monthly_pmt * 12 * fraction
            amount /= debt_factor
            if amount > 0:
                total_expenses += amount
                expenses_by_category[f"Debt - {debt.name}"] = expenses_by_category.get(f"Debt - {debt.name}", 0.0) + amount
                debt_payments[f"Debt - {debt.name}"] = debt_payments.get(f"Debt - {debt.name}", 0.0) + amount

        return {"total": total_expenses, "by_category": expenses_by_category, "by_expense": expenses_by_id, "mortgage_payments": mortgage_payments, "debt_payments": debt_payments, "planned_by_expense": planned_by_expense, "reducible_by_expense": reducible_by_expense, "mortgage_interest": mortgage_interest / debt_factor, "ca_mortgage_interest": ca_mortgage_interest / debt_factor, "rental_interest": rental_interest / debt_factor}

    def calculate_stress_expenses(
        self,
        year: int,
        stress_level: float = 0.0,
        scenario: str = "mean",
    ) -> Dict:
        """Calculate expenses under a stress scenario."""
        return self.calculate_annual_expenses(year, scenario, stress_level)

    def calculate_age_events(self, year: int) -> Dict[str, float]:
        """Return modified monthly amounts triggered by age events."""
        primary_age = year - self.scenario.primary.birth_date.year
        # Issue #3: single-household plans have no spouse; the
        # younger-age trigger is the primary's age.
        if self.scenario.spouse is None:
            spouse_age = primary_age
        else:
            spouse_age = year - self.scenario.spouse.birth_date.year
        younger_age = min(primary_age, spouse_age)

        mods: Dict[str, float] = {}
        for event in self.scenario.age_events:
            if younger_age < event.trigger_age:
                continue

            if event.duration_years > 0:
                years_since_trigger = younger_age - event.trigger_age
                if years_since_trigger >= event.duration_years:
                    continue

            if event.new_monthly_amount is not None:
                mods[event.expense_id] = event.new_monthly_amount
            else:
                for exp in self.scenario.expenses:
                    if exp.id == event.expense_id:
                        mods[event.expense_id] = exp.monthly_amount
                        break

        return mods

    # ------------------------------------------------------------------
    # Taxes  — uses TaxLawRegistry for versioned, year-aware brackets
    # ------------------------------------------------------------------
    def _get_tax_bundle(
        self,
        year: int,
        status: FilingStatus,
        inflation_rate: float,
        state_override: Optional[str] = None,
    ):
        if getattr(self, "_rules_for_tax_registry", None) is not self.rules:
            self._tax_registry = self.rules
            self._rules_for_tax_registry = self.rules
        elif not hasattr(self, "_tax_registry"):
            self._tax_registry = self.rules
            self._rules_for_tax_registry = self.rules
        registry = self._tax_registry
        eff_inf = inflation_rate if inflation_rate > 0 else 0.025
        state_code = str(state_override or getattr(self.scenario, "state", "CA")).upper()

        cache = getattr(self, "_tax_bundle_cache", None)
        if cache is None or getattr(self, "_tax_bundle_registry", None) is not registry:
            cache = self._tax_bundle_cache = {}
            self._tax_bundle_registry = registry

        key = (year, status, eff_inf, state_code)
        bundle = cache.get(key)
        if bundle is not None:
            return bundle

        law = registry.law_for_year(year, fallback_inflation=eff_inf)
        fed_list = law.federal_brackets.get(status, ())
        fed_b = tuple((b.upper, b.rate) for b in fed_list)
        cg_b = tuple((b.upper, b.rate) for b in law.ltcg_brackets.get(status, ()))
        ca_raw = law.ca_brackets_by_status.get(status, law.ca_brackets)
        ca_b = tuple((b.upper, b.rate) for b in ca_raw)
        salt_cap = law.salt_cap if law.salt_cap is not None else float("inf")
        salt_start = law.salt_phaseout_start
        floor = law.salt_floor
        if status == FilingStatus.MFS:
            salt_cap /= 2
            floor /= 2
            if salt_start is not None:
                salt_start /= 2
        top_threshold = (
            fed_list[-2].upper
            if len(fed_list) >= 2
            else (fed_list[-1].upper if fed_list else float("inf"))
        )
        std_ded = law.standard_deduction.get(status, 29_200)
        ca_std_ded = law.ca_standard_deduction.get(status, 0.0)
        ca_phase_start = law.ca_itemized_phaseout_start.get(status, float("inf"))
        amt_ex = law.amt_exemption.get(status, 0.0)
        amt_phase = law.amt_phaseout_start.get(status, 0.0)
        amt_split = law.amt_26_limit / (2.0 if status == FilingStatus.MFS else 1.0)
        amt_rate = law.amt_rate
        amt_phase_rate = law.amt_phaseout_rate
        niit_thresh = law.niit_thresholds.get(status, 200_000)
        niit_rate = law.niit_rate
        ctc_phase = (
            law.child_tax_credit_phaseout_mfj
            if status in (FilingStatus.MFJ, FilingStatus.QSS)
            else law.child_tax_credit_phaseout_single
        )
        payroll_thresh = (
            250_000
            if status == FilingStatus.MFJ
            else 125_000
            if status == FilingStatus.MFS
            else 200_000
        )
        bundle = (
            fed_b,
            cg_b,
            ca_b,
            salt_cap,
            salt_start,
            floor,
            top_threshold,
            std_ded,
            ca_std_ded,
            ca_phase_start,
            amt_ex,
            amt_phase,
            amt_split,
            amt_rate,
            amt_phase_rate,
            niit_thresh,
            niit_rate,
            ctc_phase,
            payroll_thresh,
            law.charitable_deduction_floor_pct,
            law.itemized_reduction_rate,
            law.social_security_wage_base,
            law.child_tax_credit,
            state_code,
            eff_inf,
        )
        if len(cache) > 256:
            cache.clear()
        cache[key] = bundle
        return bundle

    def calculate_taxes(
        self,
        year: int,
        income: "TaxableIncome",
        scenario: str = "mean",
        inflation_rate: float = 0.0,
        years_from_base: int = 0,
        # New parameters for Phase 1c
        salt_paid: float = 0.0,
        charitable_deductions: float = 0.0,
        qcd_amount: float = 0.0,
        num_children: int = 0,
        age: float = 0.0,
        ira_balance: float = 0.0,
        charitably_inclined: bool = False,
        # Phase 1d: filing status override
        filing_status=None,
        mortgage_interest: float = 0.0,
        ca_mortgage_interest: Optional[float] = None,
        ca_property_tax: float = 0.0,
        ca_income_adjustment: float = 0.0,
        charitable_limit_pct: float = 0.6,
        wages_by_owner: Optional[dict] = None,
        return_breakdown: bool = False,
        state_override: Optional[str] = None,
    ):
        """Calculate federal + CA state taxes using versioned tax law.

        Now includes: NIIT, AMT, SALT cap, QCD, child tax credit,
        and itemized vs standard deduction optimization.
        """
        status = filing_status if filing_status is not None else FilingStatus.MFJ
        (
            fed_b,
            cg_b,
            ca_b,
            salt_cap,
            salt_start,
            floor,
            top_threshold,
            std_ded,
            ca_std_ded,
            ca_phase_start,
            amt_ex,
            amt_phase,
            amt_split,
            amt_rate,
            amt_phase_rate,
            niit_thresh,
            niit_rate,
            ctc_phase,
            payroll_thresh,
            char_floor_pct,
            item_red_rate,
            ss_wage_base,
            ctc_amt,
            state_code,
            eff_inf,
        ) = self._get_tax_bundle(year, status, inflation_rate, state_override=state_override)

        # Only an actual QCD is excluded. Charitable intent alone cannot create one.
        ordinary_for_tax = max(0.0, income.ordinary - qcd_amount)
        inc_cg = income.capital_gains
        capital_gains = (inc_cg if inc_cg > 0.0 else 0.0) + income.qualified_dividends
        if inc_cg < 0.0:
            cap_loss_limit = -1500.0 if status == FilingStatus.MFS else -3000.0
            ordinary_for_tax = max(0.0, ordinary_for_tax + (inc_cg if inc_cg > cap_loss_limit else cap_loss_limit))
        magi = ordinary_for_tax + capital_gains

        if salt_start is not None and magi > salt_start:
            eff_salt_cap = max(floor, salt_cap - 0.30 * (magi - salt_start))
        else:
            eff_salt_cap = salt_cap
        salt_deduction = min(max(0.0, salt_paid), eff_salt_cap)

        if charitable_deductions > 0.0:
            charitable = min(charitable_deductions, max(0.0, magi * charitable_limit_pct))
            charitable = max(0.0, charitable - char_floor_pct * magi)
        else:
            charitable = 0.0

        itemized = salt_deduction + charitable + mortgage_interest
        if item_red_rate > 0.0 and itemized > 0.0 and magi > top_threshold:
            itemized -= item_red_rate * min(itemized, magi - top_threshold)
        deduction = std_ded if std_ded >= itemized else itemized

        # A deduction remaining after ordinary income also shelters preferential gains.
        ordinary_after_deduction = ordinary_for_tax - deduction
        if ordinary_after_deduction < 0.0:
            gain_after_deduction = max(0.0, capital_gains - (-ordinary_after_deduction))
            ordinary_after_deduction = 0.0
        else:
            gain_after_deduction = capital_gains

        federal_ordinary = _bracket_tax_tuples(ordinary_after_deduction, fed_b)
        if gain_after_deduction > 0.0:
            ltcg_tax = (
                _bracket_tax_tuples(ordinary_after_deduction + gain_after_deduction, cg_b)
                - _bracket_tax_tuples(ordinary_after_deduction, cg_b)
            )
        else:
            ltcg_tax = 0.0
        regular_tax = federal_ordinary + ltcg_tax

        # AMT (SALT and the standard deduction are AMT addbacks; qualified mortgage/gifts remain deductible).
        amt_ord = max(0.0, ordinary_for_tax - charitable - mortgage_interest)
        amt_gain = max(0.0, capital_gains - max(0.0, charitable + mortgage_interest - ordinary_for_tax))
        amti = amt_ord + amt_gain
        ex = amt_ex
        if amti > amt_phase:
            ex = max(0.0, amt_ex - (amti - amt_phase) * amt_phase_rate)
        amt_base = max(0.0, amti - ex)
        cg_base = min(amt_gain, amt_base)
        amt_base -= cg_base
        if amt_base <= amt_split:
            tmt = amt_base * amt_rate
        else:
            tmt = amt_split * amt_rate + (amt_base - amt_split) * 0.28
        if cg_base > 0.0:
            tmt += (
                _bracket_tax_tuples(amt_base + cg_base, cg_b)
                - _bracket_tax_tuples(amt_base, cg_b)
            )
        amt = tmt - regular_tax if tmt > regular_tax else 0.0

        # Child Tax Credit
        if num_children > 0:
            credit = num_children * ctc_amt
            if magi > ctc_phase:
                credit = max(0.0, credit - ((magi - ctc_phase) // 1_000 + 1) * 50)
        else:
            credit = 0.0

        federal_tax = regular_tax + amt - credit
        if federal_tax < 0.0:
            federal_tax = 0.0

        # NIIT
        niit_tax = 0.0
        if magi > niit_thresh:
            inv_inc = inc_cg + income.qualified_dividends + income.investment_ordinary
            if inv_inc > 0.0:
                excess = magi - niit_thresh
                niit_tax = (inv_inc if inv_inc < excess else excess) * niit_rate
                federal_tax += niit_tax

        # State tax
        if state_code == "CA":
            ca_total = max(0.0, ordinary_for_tax + capital_gains + ca_income_adjustment)
            ca_gifts = min(max(0.0, charitable_deductions), 0.5 * ca_total)
            ca_itemized = (
                ca_property_tax
                + ca_gifts
                + (mortgage_interest if ca_mortgage_interest is None else ca_mortgage_interest)
            )
            if magi > ca_phase_start and ca_itemized > 0.0:
                ca_itemized -= min(0.8 * ca_itemized, 0.06 * (magi - ca_phase_start))
            ca_deduction = ca_std_ded if ca_std_ded >= ca_itemized else ca_itemized
            ca_taxable = ca_total - ca_deduction
            if ca_taxable > 0.0:
                state_tax = _bracket_tax_tuples(ca_taxable, ca_b)
                if ca_taxable > 1_000_000.0:
                    state_tax += 0.01 * (ca_taxable - 1_000_000.0)
            else:
                state_tax = 0.0
        else:
            state_tax = calculate_other_state_tax(
                state_code,
                ordinary_for_tax,
                capital_gains,
                status,
                year,
                inflation_rate=eff_inf,
            )

        payroll_tax = 0.0
        if wages_by_owner:
            total_wages = 0.0
            for amount in wages_by_owner.values():
                if amount > 0.0:
                    total_wages += amount
                    ss_w = amount if amount < ss_wage_base else ss_wage_base
                    payroll_tax += 0.062 * ss_w + 0.0145 * amount
            if total_wages > payroll_thresh:
                payroll_tax += 0.009 * (total_wages - payroll_thresh)

        total_tax = federal_tax + state_tax + payroll_tax
        if not return_breakdown:
            return total_tax

        marginal_fed_rate = 0.0
        if ordinary_after_deduction > 0.0:
            for upper, rate in fed_b:
                marginal_fed_rate = rate
                if ordinary_after_deduction <= upper:
                    break

        return {
            "total": total_tax,
            "federal_tax": federal_tax,
            "federal_ordinary": federal_ordinary,
            "federal_ltcg": ltcg_tax,
            "amt": amt,
            "niit": niit_tax,
            "child_tax_credit": credit,
            "state_tax": state_tax,
            "payroll_tax": payroll_tax,
            "standard_deduction": std_ded,
            "itemized_deduction": itemized,
            "deduction_used": deduction,
            "marginal_federal_rate": marginal_fed_rate,
        }

    # ------------------------------------------------------------------
    # IRMAA — Income-Related Monthly Adjustment Amount (Medicare surcharges)
    # ------------------------------------------------------------------
    # 2024 MFJ thresholds and per-person surcharges (monthly).
    # Current-year premiums are based on MAGI from 2 years prior.
    _IRMAA_PART_B_TIERS: List[Tuple[float, float]] = [
        (206_000, 0.0),
        (258_000, 70.0),
        (322_000, 175.0),
        (386_000, 380.0),
        (750_000, 484.0),
        (float('inf'), 587.0),
    ]
    _IRMAA_PART_D_TIERS: List[Tuple[float, float]] = [
        (206_000, 0.0),
        (258_000, 10.0),
        (322_000, 26.0),
        (386_000, 43.0),
        (750_000, 60.0),
        (float('inf'), 77.0),
    ]

    def calculate_irmaa(self, magi_2_years_ago: float, age: int) -> float:
        """Calculate annual IRMAA Medicare surcharges for a couple.

        Uses 2024 MFJ tiers.  Returns the total annual surcharge for
        two people (both Part B + Part D).  Returns 0 if age < 65.
        """
        if age < 65:
            return 0.0

        # Part B surcharge per person
        part_b = 0.0
        for threshold, surcharge in self._IRMAA_PART_B_TIERS:
            if magi_2_years_ago <= threshold:
                part_b = surcharge
                break

        # Part D surcharge per person
        part_d = 0.0
        for threshold, surcharge in self._IRMAA_PART_D_TIERS:
            if magi_2_years_ago <= threshold:
                part_d = surcharge
                break

        per_person_monthly = part_b + part_d
        # x2 for couple, x12 for annual
        return per_person_monthly * 2 * 12

    # ------------------------------------------------------------------
    # Social Security taxation
    # ------------------------------------------------------------------
    def calculate_ss_taxable(self, ss_benefits: float,
                             other_income: float) -> float:
        """Calculate the taxable portion of Social Security benefits.

        Uses 2024 MFJ thresholds:
          - provisional_income = other_income + 50% of SS benefits
          - provisional_income <= $32K  -> $0 taxable
          - provisional_income <= $44K  -> lesser of 50% of SS or
                                           50% of (provisional - $32K)
          - provisional_income >  $44K  -> lesser of 85% of SS or
                                           $6K + 85% of (provisional - $44K)

        Args:
            ss_benefits: Annual Social Security benefits received.
            other_income: All other income (wages, interest, etc.)
                          -- does NOT include SS itself.
        """
        if ss_benefits <= 0:
            return 0.0

        provisional = other_income + 0.5 * ss_benefits

        lower_threshold = 32_000.0
        upper_threshold = 44_000.0

        if provisional <= lower_threshold:
            return 0.0

        if provisional <= upper_threshold:
            # Tier 2: lesser of 50% of SS or 50% of (provisional - $32K)
            return min(0.5 * ss_benefits,
                       0.5 * (provisional - lower_threshold))

        # Tier 3: lesser of 85% of SS or $6K + 85% of (provisional - $44K)
        tier2_amount = 0.5 * (upper_threshold - lower_threshold)  # $6,000
        tier3_calc = tier2_amount + 0.85 * (provisional - upper_threshold)
        return min(0.85 * ss_benefits, tier3_calc)

    # ------------------------------------------------------------------
    # NIIT -- Net Investment Income Tax
    # ------------------------------------------------------------------
    def calculate_niit(self, investment_income: float, magi: float) -> float:
        """Calculate Net Investment Income Tax (3.8% surtax).

        Applies to net investment income when MAGI exceeds $250K (MFJ).
        Investment income includes capital gains, dividends, and interest.
        """
        niit_threshold = 250_000.0
        niit_rate = 0.038

        if magi <= niit_threshold or investment_income <= 0:
            return 0.0

        # Tax on lesser of net investment income or excess MAGI over threshold
        excess_magi = magi - niit_threshold
        taxable_investment = min(investment_income, excess_magi)
        return taxable_investment * niit_rate

    # ------------------------------------------------------------------
    # ACA (Affordable Care Act) subsidies — pre-Medicare (age < 65)
    # ------------------------------------------------------------------
    def calculate_aca_subsidy(
        self,
        income: float,
        family_size: int = 2,
        state: str = "CA",
    ) -> float:
        """Calculate annual ACA premium subsidy for pre-Medicare retirees.

        The subsidy equals the second-lowest silver plan premium minus
        the household's expected contribution (income × applicable
        percentage based on FPL tier).  No subsidy is available above
        400% FPL (ACA cliff, 2024 rules).

        Args:
            income: Household MAGI (modified adjusted gross income).
            family_size: Number of people in the household.
            state: Two-letter state code for silver plan premium lookup.

        Returns:
            Annual subsidy (>= 0).  Returns 0 when income exceeds the
            400% FPL cliff.
        """
        # Compute Federal Poverty Level for this family size
        additional = family_size - 4
        fpl = _FPL_BASE_FAMILY_OF_4 + _FPL_PER_ADDITIONAL_PERSON * additional

        # FPL ratio
        fpl_ratio = income / fpl if fpl > 0 else 0.0

        # Cliff check — no subsidy above 400% FPL
        if fpl_ratio >= _ACA_FPL_CLIFF_RATIO:
            return 0.0

        # Find applicable percentage from tier table
        applicable_pct = 0.0
        for upper, pct in _ACA_APPLICABLE_PERCENTAGES:
            if fpl_ratio <= upper:
                applicable_pct = pct
                break

        expected_contribution = income * applicable_pct

        # Silver plan premium (monthly → annual)
        premiums = _ACA_SILVER_PREMIUMS.get(
            state, _ACA_SILVER_PREMIUMS["_default"])
        capped_size = min(family_size, 5)
        monthly_premium = premiums.get(capped_size, premiums[5])
        annual_premium = monthly_premium * 12

        subsidy = max(0.0, annual_premium - expected_contribution)
        return subsidy

    # ------------------------------------------------------------------
    # Federal estate tax
    # ------------------------------------------------------------------
    def calculate_estate_tax(
        self,
        net_worth: float,
        filing_status: str = "MFJ",
        inflation_rate: float = 0.0,
        years_from_base: int = 0,
    ) -> float:
        """Calculate federal estate tax due at end of life.

        The exemption is indexed to inflation.  Tax is 40% on the
        excess above the exemption.

        Args:
            net_worth: Total estate value at time of death.
            filing_status: ``'MFJ'`` for married filing jointly, else single.
            inflation_rate: Annual inflation rate for exemption indexing.
            years_from_base: Years since the 2024 base year.

        Returns:
            Federal estate tax owed.
        """
        # The exemption is indexed to inflation (nominal dollars); the
        # estate value arrives in the active convention, so convert it
        # to nominal before comparing, then convert the tax back.
        from .tax_law import estate_tax_on_taxable
        idx = (1.0 + inflation_rate) ** years_from_base
        if filing_status == "MFJ":
            exemption = _ESTATE_EXEMPTION_MFJ * idx
        else:
            exemption = _ESTATE_EXEMPTION_SINGLE * idx

        estate_nominal = net_worth * idx
        if estate_nominal <= exemption:
            return 0.0

        tax_nominal = estate_tax_on_taxable(estate_nominal - exemption)
        return tax_nominal / idx if idx else tax_nominal

    # ------------------------------------------------------------------
    # Social Security
    # ------------------------------------------------------------------
    def calculate_social_security(self, year: int, person: Person) -> float:
        """Calculate Social Security benefit for a year."""
        age = year - person.birth_date.year
        ss = self.scenario.social_security
        is_primary = person is self.scenario.primary or person.name == self.scenario.primary.name

        if is_primary:
            claiming_age = ss.primary_claiming_age
            benefit_at_67 = ss.primary_benefit_at_67
        else:
            claiming_age = ss.spouse_claiming_age
            benefit_at_67 = ss.spouse_benefit_at_67

        claiming_months = round(max(62.0, min(70.0, float(claiming_age))) * 12)
        start_age_int, start_month_rem = divmod(claiming_months, 12)
        effective_claiming_age = claiming_months / 12.0

        if age < start_age_int:
            return 0.0

        active_months_frac = (12 - start_month_rem) / 12.0 if age == start_age_int else 1.0
        years_since_claiming = max(0.0, age - effective_claiming_age)
        cola = ss.cola_rate
        factor = ss_claiming_factor(effective_claiming_age)
        monthly_benefit = benefit_at_67 * factor * (1 + cola) ** years_since_claiming
        annual = monthly_benefit * 12 * active_months_frac

        if ss.spousal_topup_enabled and self.scenario.spouse is not None:
            p_pia = ss.primary_benefit_at_67
            s_pia = ss.spouse_benefit_at_67
            if p_pia >= s_pia:
                higher_pia, higher_claim_age, higher_person = p_pia, ss.primary_claiming_age, self.scenario.primary
                lower_pia, lower_claim_age = s_pia, ss.spouse_claiming_age
                person_is_lower = not is_primary
            else:
                higher_pia, higher_claim_age, higher_person = s_pia, ss.spouse_claiming_age, self.scenario.spouse
                lower_pia, lower_claim_age = p_pia, ss.primary_claiming_age
                person_is_lower = is_primary

            if person_is_lower and lower_pia < 0.5 * higher_pia:
                higher_months = round(max(62.0, min(70.0, float(higher_claim_age))) * 12)
                higher_start_age_int, higher_start_month_rem = divmod(higher_months, 12)
                higher_age = year - higher_person.birth_date.year
                if higher_age >= higher_start_age_int and age >= start_age_int:
                    raw_excess = 0.5 * higher_pia - lower_pia
                    lower_eff_age = claiming_months / 12.0
                    if lower_eff_age < 67.0:
                        months_early = round((67.0 - lower_eff_age) * 12)
                        first_36 = min(36, months_early)
                        beyond_36 = max(0, months_early - 36)
                        spousal_factor = 1.0 - first_36 * (25.0 / 3600.0) - beyond_36 * (5.0 / 1200.0)
                    else:
                        spousal_factor = 1.0
                    higher_frac = (12 - higher_start_month_rem) / 12.0 if higher_age == higher_start_age_int else 1.0
                    eff_frac = min(active_months_frac, higher_frac)
                    annual += raw_excess * spousal_factor * ((1 + cola) ** years_since_claiming) * 12 * eff_frac

        if ss.benefit_reduction_pct > 0 and (
            ss.benefit_reduction_year is None or year >= ss.benefit_reduction_year
        ):
            annual *= (1.0 - ss.benefit_reduction_pct)

        return annual

    def _is_retired(self, year: int, person: Person) -> bool:
        """Check if *person* has reached retirement date by *year*."""
        return date(year, 1, 1) >= person.retirement_date

    # ------------------------------------------------------------------
    # Withdrawal strategy methods
    # ------------------------------------------------------------------
    def _minimum_spending(self, year: int, base_spending: float, expenses: Dict) -> float:
        """Protect obligations and the uncut portion of discretionary costs.

        The simulation supplies a cash floor after funding-account debits,
        survivor scaling, medical inflation and IRMAA. Direct strategy calls
        derive the reduction budget from current-year expense amounts.
        """
        if "spending_floor" in expenses:
            return max(0.0, min(base_spending, expenses["spending_floor"]))
        budget = expenses.get("reducible_by_expense")
        if budget is None:
            budget = self.calculate_annual_expenses(year)["reducible_by_expense"]
        policy = MonetaryPolicy(self.scenario.monetary_convention, self.start_year,
                                self.scenario.economic.general_inflation)
        reducible = policy.adjust_for_inflation(sum(budget.values()), year)
        return max(0.0, base_spending - reducible)

    def apply_guardrails(
        self,
        year: int,
        base_spending: float,
        portfolio_value: float,
        portfolio_peak: float,
    ) -> float:
        """Guardrails-based spending strategy.

        Adjusts spending within a floor/ceiling band around the base
        spending level.  If the portfolio drops >20% from its prior peak,
        spending is cut by 5% (down to floor).  If it rises >10% above
        peak, spending increases by 3% (up to ceiling).

        Args:
            year: Current calendar year.
            base_spending: This year's planned expenses
                (calculate_annual_expenses() total) — the spending anchor.
            portfolio_value: Current total portfolio value.
            portfolio_peak: Highest portfolio value seen so far.

        Returns:
            Adjusted spending amount.
        """
        scenario = self.scenario
        floor = base_spending * scenario.guardrail_floor_pct
        ceiling = base_spending * scenario.guardrail_ceiling_pct

        # Portfolio change from peak (as fraction)
        if portfolio_peak > 0:
            peak_change = (portfolio_value - portfolio_peak) / portfolio_peak
        else:
            peak_change = 0.0

        adjusted = base_spending

        if peak_change < -0.20:
            # Portfolio dropped >20% — cut spending by 5%
            adjusted = base_spending * 0.95
        elif peak_change > 0.10:
            # Portfolio grew >10% — allow 3% increase
            adjusted = base_spending * 1.03

        # Clamp to floor/ceiling
        adjusted = max(floor, min(ceiling, adjusted))
        return adjusted

    def apply_dynamic_spending(
        self,
        year: int,
        base_spending: float,
        portfolio_value: float,
        expenses: Dict,
    ) -> float:
        """Dynamic spending strategy based on portfolio health.

        Monitors the spending rate (spending / portfolio).  If above 5%,
        cuts discretionary expenses.  If below 3%, allows a 2% increase.

        Args:
            year: Current calendar year.
            base_spending: The baseline annual spending.
            portfolio_value: Current total portfolio value.
            expenses: Dict with 'total' and 'by_category' keys.

        Returns:
            Adjusted spending amount.
        """
        if portfolio_value <= 0:
            return base_spending

        spending_rate = base_spending / portfolio_value

        if spending_rate > 0.05:
            # Unsustainable — reduce spending by applying a 10% cut
            # (reduces discretionary as much as possible first)
            adjusted = base_spending * 0.90
        elif spending_rate < 0.03:
            # Conservative — allow a 2% bump
            adjusted = base_spending * 1.02
        else:
            adjusted = base_spending

        adjusted = max(self._minimum_spending(year, base_spending, expenses), adjusted)

        return adjusted

    def apply_percent_of_portfolio(
        self,
        year: int,
        portfolio_value: float,
        withdrawal_rate: float,
        floor_expenses: float,
    ) -> float:
        """Withdraw a fixed percentage of portfolio each year.

        The withdrawal is floored at minimum expenses (fixed costs
        like housing, food) so essential needs are always met.

        Args:
            year: Current calendar year.
            portfolio_value: Current total portfolio value.
            withdrawal_rate: Annual withdrawal rate (e.g., 0.04 = 4%).
            floor_expenses: Minimum expenses that must be covered.

        Returns:
            Adjusted spending amount.
        """
        if portfolio_value <= 0:
            return floor_expenses

        percent_withdrawal = portfolio_value * withdrawal_rate
        return max(floor_expenses, percent_withdrawal)

    def apply_floor_ceiling(
        self,
        year: int,
        base_spending: float,
        portfolio_value: float,
        floor: float,
        ceiling: float,
    ) -> float:
        """Floor/ceiling spending strategy.

        Hard floor: minimum expenses (sum of all is_must_spend=True expenses).
        Hard ceiling: maximum expenses (base + 20%).
        Spending adjusts within these bounds based on portfolio value.

        When portfolio is healthy (above 25x annual spending), allow
        spending near the ceiling.  When stressed (below 15x), cut
        toward the floor.  Otherwise, spend at the base level.

        Args:
            year: Current calendar year.
            base_spending: The baseline annual spending.
            portfolio_value: Current total portfolio value.
            floor: Hard minimum (must-spend expenses).
            ceiling: Hard maximum (base + 20%).

        Returns:
            Adjusted spending amount clamped to [floor, ceiling].
        """
        if base_spending <= 0 or portfolio_value <= 0:
            return floor

        # Portfolio coverage ratio (how many years of base spending)
        coverage = portfolio_value / base_spending

        if coverage >= 25.0:
            # Very healthy — spend near ceiling
            adjusted = ceiling
        elif coverage >= 20.0:
            # Healthy — allow 10% above base
            adjusted = base_spending * 1.10
        elif coverage >= 15.0:
            # Normal — spend base
            adjusted = base_spending
        elif coverage >= 10.0:
            # Stressed — reduce by 10%
            adjusted = base_spending * 0.90
        else:
            # Severely stressed — cut to floor
            adjusted = floor

        return max(floor, min(ceiling, adjusted))

    def apply_withdrawal_strategy(
        self,
        year: int,
        base_spending: float,
        portfolio_value: float,
        portfolio_peak: float,
        expenses: Dict,
    ) -> float:
        """Dispatcher: apply the configured withdrawal strategy.

        Args:
            year: Current calendar year.
            base_spending: This year's planned expenses from
                calculate_annual_expenses() — the spending anchor.
            portfolio_value: Current total portfolio value.
            portfolio_peak: High-water mark (for reporting only).
            expenses: Dict with 'total' and 'by_category' from expenses calculation.

        Returns:
            Adjusted annual spending amount.
        """
        strategy = getattr(self.scenario, 'withdrawal_strategy', 'fixed')

        # Compute planned portfolio: starting value adjusted for inflation
        # This is the Guyton-Klinger reference path, not a high-water mark
        years_from_start = year - self.start_year
        inflation = self.scenario.economic.general_inflation
        starting_portfolio = getattr(self, '_starting_portfolio', portfolio_value)
        planned_portfolio = starting_portfolio
        if self.scenario.monetary_convention == MonetaryConvention.NOMINAL:
            planned_portfolio *= (1 + inflation) ** years_from_start

        if strategy == 'fixed':
            return base_spending

        elif strategy == 'guardrails':
            return max(
                self._minimum_spending(year, base_spending, expenses),
                self.apply_guardrails(
                    year, base_spending, portfolio_value, planned_portfolio),
            )

        elif strategy == 'dynamic':
            return self.apply_dynamic_spending(
                year, base_spending, portfolio_value, expenses,
            )

        elif strategy == 'percent_of_portfolio':
            floor = self._minimum_spending(year, base_spending, expenses)
            withdrawal_rate = getattr(self.scenario, 'withdrawal_rate', 0.04)
            return self.apply_percent_of_portfolio(
                year, portfolio_value, withdrawal_rate, floor,
            )

        elif strategy == 'floor_ceiling':
            floor = self._minimum_spending(year, base_spending, expenses)
            ceiling = base_spending * 1.20
            return self.apply_floor_ceiling(
                year, base_spending, portfolio_value, floor, ceiling,
            )

        else:
            # Unknown strategy — fall back to fixed
            return base_spending

    # ------------------------------------------------------------------
    # Year-invariant precomputation cache for run_single_simulation
    # ------------------------------------------------------------------
    def _build_year_state_guard(self, rates: Dict[str, float]) -> tuple:
        sc = self.scenario
        p = sc.primary
        sp = sc.spouse
        eco = sc.economic
        ss = sc.social_security
        gp = sc.glidepath
        return (
            self.start_year,
            sc.state,
            sc.monetary_convention,
            sc.survivor_expense_ratio,
            (p.birth_date, p.retirement_date, p.longevity_age, p.name, p.coverage_type),
            None if sp is None else (sp.birth_date, sp.retirement_date, sp.longevity_age, sp.name, sp.coverage_type),
            tuple(d.birth_date for d in sc.dependents),
            (
                rates["general_inflation"],
                rates["ss_cola"],
                rates["medical_inflation"],
                rates["housing_appreciation"],
                rates["equity_real_return"],
                rates["bond_real_return"],
                eco.bond_return_volatility,
                eco.equity_bond_correlation,
            ),
            (
                ss.primary_benefit_at_67,
                ss.primary_claiming_age,
                ss.spouse_benefit_at_67,
                ss.spouse_claiming_age,
                ss.cola_rate,
                ss.spousal_topup_enabled,
                ss.benefit_reduction_pct,
                ss.benefit_reduction_year,
            ),
            None if gp is None else (
                tuple(sorted(gp.equity_by_age.items())),
                gp.pre_retirement_years,
                gp.post_retirement_years,
                gp.tent_equity_pct,
                gp.tent_ramp_years,
            ),
            tuple(
                (
                    aid,
                    a.account_type,
                    a.asset_class,
                    a.equity_pct,
                    a.growth_rate,
                    a.growth_rate_optimistic,
                    a.growth_rate_pessimistic,
                    a.expense_ratio,
                    a.return_volatility,
                    a.is_depreciating,
                    a.owner,
                    a.exclude_from_withdrawals,
                    a.early_withdrawal_exempt,
                    a.turnover_pct,
                    a.inherited_start_year,
                )
                for aid, a in self.accounts.items()
            ),
            tuple(
                (
                    s.id,
                    s.name,
                    s.owner,
                    s.monthly_amount,
                    s.start_date,
                    s.end_date,
                    s.growth_rate,
                    s.is_w2,
                    s.is_passive,
                    s.is_ss,
                    s.stream_type,
                    s.survivor_benefit_pct,
                    None if s.base_salary is None else tuple(sorted(s.base_salary.items())),
                    None if s.bonus is None else (s.bonus.annual, s.bonus.growth_rate, s.bonus.payment_month),
                    None if s.equity is None else (
                        s.equity.ticker,
                        s.equity.current_price,
                        s.equity.end_date,
                        tuple(
                            (
                                g.id,
                                g.grant_date,
                                g.total_shares,
                                g.vesting_pattern,
                                g.cliff_shares,
                                g.periodic_shares,
                                g.cliff_date,
                                g.cliff_replaces_first_vest,
                                g.status,
                                g.first_vest_date,
                            )
                            for g in s.equity.grants
                        ),
                        None if s.equity.refreshers is None else (
                            s.equity.refreshers.annual_shares,
                            s.equity.refreshers.grant_month,
                            s.equity.refreshers.vesting_pattern,
                            s.equity.refreshers.vesting_delay_months,
                            s.equity.refreshers.start_year,
                            s.equity.refreshers.end_year,
                            s.equity.refreshers.growth_rate,
                        ),
                    ),
                )
                for s in sc.income_streams
            ),
            tuple(
                (
                    e.id,
                    e.name,
                    e.monthly_amount,
                    e.start_date,
                    e.end_date,
                    e.growth_rate,
                    e.real_growth_rate,
                    e.is_one_time,
                    e.one_time_amount,
                    e.one_time_date,
                    e.category,
                    e.is_must_spend,
                    e.min_reduction,
                    e.repeat_every_years,
                )
                for e in sc.expenses
            ),
            tuple(
                (ev.trigger_age, ev.expense_id, ev.new_monthly_amount, ev.duration_years)
                for ev in sc.age_events
            ),
            len(sc.mortgages),
            tuple((he.id, he.event_date, he.sale_price, he.purchase_price, he.new_state) for he in sc.housing_events),
            sc.withdrawal_order_mode,
            tuple(sc.withdrawal_order),
            tuple((d.id, d.balance, d.interest_rate, d.monthly_payment, d.start_date, d.end_date) for d in sc.debts),
            tuple(
                (rm.id, rm.property_id, rm.enabled, rm.start_year, rm.initial_principal_limit, rm.ltv_pct, rm.interest_rate, rm.mip_rate, rm.annual_draw, rm.use_as_liquidity_backstop, rm.credit_line_growth)
                for rm in sc.reverse_mortgages
            ),
            None if sc.ltc_config is None else (
                sc.ltc_config.base_probability,
                sc.ltc_config.min_duration,
                sc.ltc_config.max_duration,
                sc.ltc_config.mean_duration,
                sc.ltc_config.annual_cost,
                sc.ltc_config.start_age,
                sc.ltc_config.end_age,
                sc.ltc_config.ltc_inflation,
                sc.ltc_config.copay_pct,
                sc.ltc_config.asset_shield,
            ),
            sc.ltc_funding_mode,
            sc.ltc_insurance_annual_premium,
            None if sc.medicare_config is None else tuple(sorted(sc.medicare_config.items())),
            tuple((rc.id, rc.annual_amount, rc.start_date, rc.end_date, rc.withholding_rate) for rc in sc.roth_conversions),
        )

    def _get_year_cache(
        self,
        scenario_name: str,
        stress_level: float,
        return_volatility: float,
        stochastic: bool,
    ):
        rates = self.scenario.economic.get_rate(scenario_name)
        rates["scenario"] = scenario_name
        state_guard = self._build_year_state_guard(rates)
        key = (scenario_name, stress_level, return_volatility, stochastic, state_guard)

        caches = getattr(self, "_year_caches", None)
        if caches is None or getattr(self, "_year_cache_rules", None) is not self.rules:
            caches = self._year_caches = {}
            self._year_cache_rules = self.rules

        cached = caches.get(key)
        if cached is not None:
            return cached

        inflation_rate = rates["general_inflation"]
        conv = self.scenario.monetary_convention
        is_nom = conv == MonetaryConvention.NOMINAL
        monetary_policy = MonetaryPolicy(conv, self.start_year, inflation_rate)

        primary_death_year = self.scenario.primary.birth_date.year + self.scenario.primary.longevity_age
        spouse_death_year = (
            self.scenario.spouse.birth_date.year + self.scenario.spouse.longevity_age
            if self.scenario.spouse is not None
            else primary_death_year
        )
        max_year = max(primary_death_year, spouse_death_year) + 1
        has_dynamic_mortgages = bool(self.scenario.mortgages or self.scenario.housing_events or self.scenario.debts)

        per_year = {}
        excess_med = rates.get("medical_inflation", 0.034) - rates.get("general_inflation", 0.025)
        one_plus_inf = 1.0 + inflation_rate
        bond_vol = self.scenario.economic.bond_return_volatility
        bond_rate = monetary_policy.portfolio_return_to_convention(rates["bond_real_return"], inflation_rate)
        exp_scale = one_plus_inf if is_nom else 1.0
        spouse_present = self.scenario.spouse is not None

        for year in range(self.start_year, max_year + 30):
            p_age = year - self.scenario.primary.birth_date.year
            s_age = (
                year - self.scenario.spouse.birth_date.year
                if spouse_present
                else p_age
            )
            years_from_base = year - self.start_year
            inf_factor = one_plus_inf ** years_from_base
            nominal_factor = 1.0 if is_nom else inf_factor
            adj_factor = inf_factor if is_nom else 1.0

            snap = (
                stochastic_alive_snapshot(year, self.scenario.dependents, p_age, s_age, spouse_present=spouse_present)
                if stochastic
                else survivor_snapshot(year, self.scenario.primary, self.scenario.spouse, self.scenario.dependents)
            )
            filing_status = normalize_filing_status(snap.filing_status)
            law = self.rules.law_for_year(year, fallback_inflation=inflation_rate)

            p_ret = self._is_retired(year, self.scenario.primary)
            s_ret = True if not spouse_present else self._is_retired(year, self.scenario.spouse)
            active_owners = frozenset(owner for owner, retired in (("primary", p_ret), ("spouse", s_ret)) if not retired)

            inc_data = self.calculate_annual_income(
                year, scenario_name, primary_alive=snap.primary_alive, spouse_alive=snap.spouse_alive
            )
            ss_p = self.calculate_social_security(year, self.scenario.primary)
            ss_s = (
                self.calculate_social_security(year, self.scenario.spouse)
                if spouse_present
                else 0.0
            )
            ss_inc = compute_survivor_ss_benefit(ss_p, ss_s, snap.primary_alive, snap.spouse_alive) * adj_factor
            med_extra = self._medical_inflation_extra(year, excess_med) * adj_factor
            surv_ratio = self.scenario.survivor_expense_ratio if snap.survivor is not None else 1.0

            exp_data = (
                None
                if has_dynamic_mortgages
                else self.calculate_annual_expenses(year, scenario_name, stress_level=stress_level)
            )

            num_children = sum(1 for dep in self.scenario.dependents if 0 <= year - dep.birth_date.year < 17)

            acct_params = {}
            for aid, account in self.accounts.items():
                if account.asset_class == "cash" or account.account_type in {"checking", "cash", "savings", "money_market"}:
                    r = monetary_policy.portfolio_return_to_convention((account.growth_rate or 0.0) - account.expense_ratio, inflation_rate)
                    if is_nom and year == self.start_year:
                        r = (1.0 + r) / one_plus_inf - 1.0
                    acct_params[aid] = ("fixed", r)
                elif account.account_type == "real_estate" or account.is_depreciating or account.growth_rate == 0:
                    rate = (
                        -0.04
                        if account.is_depreciating
                        else account.growth_rate
                        if account.growth_rate is not None
                        else rates["housing_appreciation"]
                        if account.account_type == "real_estate"
                        else 0.0
                    )
                    r = monetary_policy.portfolio_return_to_convention(rate, inflation_rate)
                    if is_nom and year == self.start_year:
                        r = (1.0 + r) / one_plus_inf - 1.0
                    acct_params[aid] = ("fixed", r)
                else:
                    alloc = self._account_allocation(account, year)
                    mean = self.get_growth_rate_for_allocation(account, alloc, scenario_name)
                    eq_vol = account.return_volatility if account.return_volatility is not None else return_volatility
                    eq_pct_vol = alloc.equity_pct * eq_vol
                    bond_pct_vol = alloc.bond_pct * bond_vol
                    exp_adj = account.expense_ratio * exp_scale
                    acct_params[aid] = (
                        "market",
                        mean,
                        eq_pct_vol,
                        bond_pct_vol,
                        alloc.equity_pct,
                        alloc.bond_pct,
                        bond_rate,
                        exp_adj,
                        is_nom and year == self.start_year,
                    )

            per_year[year] = (
                p_age,
                s_age,
                years_from_base,
                inf_factor,
                nominal_factor,
                adj_factor,
                snap,
                filing_status,
                law,
                p_ret,
                s_ret,
                active_owners,
                inc_data,
                ss_inc,
                med_extra,
                surv_ratio,
                exp_data,
                num_children,
                acct_params,
                date(year, 12, 31),
                date(year, 1, 1),
            )

        if len(caches) >= 32:
            caches.clear()
        cached = (rates, inflation_rate, is_nom, monetary_policy, max_year, has_dynamic_mortgages, per_year)
        caches[key] = cached
        return cached

    # ------------------------------------------------------------------
    # Monte Carlo single simulation
    # ------------------------------------------------------------------
    def run_single_simulation(
        self,
        scenario_name: str = "mean",
        return_volatility: float = 0.15,
        rng=None,
        collect_projections: bool = False,
        stress_level: Optional[float] = None,
        stochastic: bool = False,
        shocks=None,
        historical_returns: Optional[List[float]] = None,
        death_age_override: Optional[int] = None,
        ltc_events_override: Optional[List[Dict[str, Any]]] = None,
        return_override_series: Optional[List[Dict[str, float]]] = None,
        stress_start_year: Optional[int] = None,
        stress_exclude_accounts: Optional[List[str]] = None,
    ) -> Dict:
        """Run a single year-by-year projection with proper cash flow.

        This method implements:
        1. Investment returns (with optional volatility for Monte Carlo).
        2. Employee contributions + employer match during working years.
        3. Income from wages, Social Security, and other streams.
        4. Tax calculation that separates ordinary, capital gains, and
           tax-free income.
        5. Tax-efficient withdrawals (RMD → taxable → pre-tax → Roth).
        6. Windfall events.

        With *collect_projections* the per-year rows (income, expenses,
        taxes, ACA subsidy, net worth) are returned under "projections"
        — used by the MC↔deterministic parity harness.
        """
        if stress_level is None:
            stress_level = getattr(self, "stress_level", 0.0)
        stress_level = max(0.0, min(1.0, stress_level))

        (
            rates,
            inflation_rate,
            is_nom,
            monetary_policy,
            default_max_year,
            has_dynamic_mortgages,
            per_year,
        ) = self._get_year_cache(scenario_name, stress_level, return_volatility, stochastic)

        access_assessed = (
            self.input_readiness["access_assessed"]
            and self.scenario.withdrawal_access_policy == "penalty_free"
        )
        outcome_tracker = OutcomeTracker(access_assessed)
        years_with_spending_cuts = 0
        maximum_spending_cut_fraction = 0.0
        total_taxes = 0.0
        total_ss = 0.0
        total_contributions = 0.0
        total_aca_subsidy = 0.0
        total_aca_subsidy_estimate = 0.0
        total_estate_tax = 0.0
        peak_nw = 0.0
        out_of_savings_year = None
        access_shortfall_year = None
        portfolio_depletion_year = None
        net_worth_by_year: Dict[int, float] = {}
        projections = [] if collect_projections else None
        run_warnings = list(self.model_warnings)

        balances: Dict[str, float] = {aid: acc.balance for aid, acc in self.accounts.items()}
        mortgage_balances: Dict[str, float] = {m.id: m.balance for m in self.scenario.mortgages}
        debt_balances: Dict[str, float] = {d.id: d.balance for d in self.scenario.debts}
        hecm_balances: Dict[str, float] = {rm.id: 0.0 for rm in self.scenario.reverse_mortgages}
        hecm_limits: Dict[str, float] = {}
        hecm_closed: set = set()
        active_state: str = str(self.scenario.state).upper()
        ltc_onset_occurred: bool = False
        event_mortgage_terms: Dict[str, tuple] = {}
        has_housing_events = bool(self.scenario.housing_events)
        mortgage_property_map = (
            {m.id: m.property_id for m in self.scenario.mortgages}
            if has_housing_events
            else {}
        )

        cost_basis = CostBasisTracker()
        for aid, acc in self.accounts.items():
            if acc.tax_treatment == "taxable":
                cost_basis.set_basis(aid, acc.cost_basis if acc.cost_basis is not None else acc.balance)

        run_accounts = dict(self.accounts)
        surplus_destination = self.scenario.surplus_account_id
        if surplus_destination is None:
            surplus_destination = next(
                (aid for aid, a in run_accounts.items() if a.liquid and a.account_type == "checking"),
                None,
            )
        if surplus_destination is None:
            surplus_destination = next(
                (
                    aid
                    for aid, a in run_accounts.items()
                    if a.liquid
                    and a.tax_treatment == "taxable"
                    and a.account_type not in {"real_estate", "vehicle", "hsa", "529"}
                ),
                None,
            )
        if surplus_destination is None:
            surplus_destination = "_unallocated_cash"
            run_accounts[surplus_destination] = Account(
                surplus_destination,
                "Unallocated cash",
                "checking",
                "taxable",
                0,
                growth_rate=0,
                asset_class="cash",
            )
            balances[surplus_destination] = 0.0
            cost_basis.set_basis(surplus_destination, 0.0)

        birth_dates = {"primary": self.scenario.primary.birth_date}
        retirement_dates = {"primary": self.scenario.primary.retirement_date}
        if self.scenario.spouse:
            birth_dates["spouse"] = self.scenario.spouse.birth_date
            retirement_dates["spouse"] = self.scenario.spouse.retirement_date
        withdrawal_engine = WithdrawalEngine(
            run_accounts,
            cost_basis,
            self.scenario.withdrawal_access_policy,
            birth_dates,
            self.start_year,
            self.contribution_policy,
            self.rules,
            withdrawal_order_mode=self.scenario.withdrawal_order_mode,
            withdrawal_order=self.scenario.withdrawal_order,
            retirement_dates=retirement_dates,
        )
        withdrawal_engine.contribution_inflation = inflation_rate
        magi_history: Dict[int, float] = {}
        portfolio_peak = 0.0
        self._starting_portfolio = self._liquid_portfolio(balances)
        _hist_idx = 0
        hist_override = (
            historical_returns
            if historical_returns is not None
            else getattr(self, "_historical_return_override", None)
        )

        owner_map: Dict[str, str] = {
            aid: (acc.owner or "primary").lower()
            for aid, acc in self.accounts.items()
        }
        rollover_done = False

        stochastic_death_age = None
        if stochastic:
            if death_age_override is not None:
                stochastic_death_age = int(death_age_override)
            else:
                _mm = MortalityModel()
                stochastic_death_age = _mm.sample_death_age(
                    self.start_year - self.scenario.primary.birth_date.year,
                    is_male=_mm.primary_male,
                    rng=rng,
                )

        max_year = (
            self.scenario.primary.birth_date.year + stochastic_death_age + 1
            if stochastic and stochastic_death_age is not None
            else default_max_year
        )

        rho = self.scenario.economic.equity_bond_correlation
        bond_indep_coef = math.sqrt(max(0.0, 1.0 - rho * rho))
        one_plus_inf = 1.0 + inflation_rate
        generator = rng

        all_expenses = self.scenario.expenses
        medical_recurring_ids = [
            e.id for e in all_expenses if e.category == "medical" and not e.is_one_time
        ]
        charity_deductible_ids = [
            e.id for e in all_expenses if e.tax_deductible and e.category == "charity"
        ]
        funded_expense_defs = [
            (e.id, e.funding_account, run_accounts[e.funding_account], e.hsa_qualified, e.payment_kind)
            for e in all_expenses
            if e.funding_account
        ]
        liquid_economic_ids = [
            aid
            for aid, a in run_accounts.items()
            if a.liquid and not a.exclude_from_withdrawals and a.account_type not in {"real_estate", "vehicle", "529"}
        ]
        liquid_portfolio_ids = [
            aid
            for aid, a in self.accounts.items()
            if a.liquid and not a.exclude_from_withdrawals and a.account_type not in {"real_estate", "vehicle", "529", "hsa"}
        ]
        liquid_taxable_ids = (
            [
                aid
                for aid, a in run_accounts.items()
                if a.liquid
                and a.tax_treatment == "taxable"
                and a.account_type not in {"real_estate", "vehicle", "hsa", "529"}
            ]
            if collect_projections
            else ()
        )
        has_unalloc_cash = "_unallocated_cash" in balances
        has_rollovers = bool(self.scenario.rollover_events)
        has_roth_conv = bool(self.scenario.roth_conversions)
        has_windfalls = bool(self.scenario.windfalls)
        has_employer_hsa = any(
            facts.get("hsa_employer_contribution_by_year")
            for facts in self.contribution_policy.get("owners", {}).values()
        )
        has_pretax_accounts = bool(withdrawal_engine._pretax_accounts)
        has_inherited_accounts = bool(withdrawal_engine._inherited_accounts)
        has_contrib_accounts = bool(withdrawal_engine._eligible_contrib)
        eff_stress_start = stress_start_year if stress_start_year is not None else self.start_year
        stress_excluded_set = set(stress_exclude_accounts or ())

        # If LTCConfig is set on a direct stochastic call without pre-drawn ltc_events_override,
        # sample LTC events once using rng (never mutating global random).
        if (
            self.scenario.ltc_config is not None
            and ltc_events_override is None
            and (return_volatility > 0.0 or rng is not None or shocks is not None or hist_override is not None)
        ):
            ltc_cfg = self.scenario.ltc_config
            ltc_gen = rng if rng is not None else np.random.default_rng()
            p_start_age = self.start_year - self.scenario.primary.birth_date.year
            p_max_age = stochastic_death_age if (stochastic and stochastic_death_age is not None) else self.scenario.primary.longevity_age
            drawn_ltc: List[Dict[str, Any]] = []
            ltc_age = p_start_age
            while ltc_age <= p_max_age:
                if ltc_cfg.start_age <= ltc_age <= ltc_cfg.end_age:
                    if float(ltc_gen.random()) < ltc_probability_by_age(ltc_age, ltc_cfg):
                        dur_draw = int(round(float(ltc_gen.normal(ltc_cfg.mean_duration, 1.0))))
                        dur = max(ltc_cfg.min_duration, min(ltc_cfg.max_duration, dur_draw))
                        yrs_from = max(0, ltc_age - p_start_age)
                        inf_cost = float(ltc_cfg.annual_cost * ((1.0 + ltc_cfg.ltc_inflation) ** yrs_from))
                        drawn_ltc.append({
                            "start_age": int(ltc_age),
                            "duration_years": int(dur),
                            "annual_cost": inf_cost,
                            "copay_pct": float(ltc_cfg.copay_pct),
                        })
                        ltc_age += dur
                        continue
                ltc_age += 1
            ltc_events_override = drawn_ltc

        def employee_amount(aid: str, total: float) -> float:
            a = run_accounts[aid]
            if a.employer_match <= 0:
                return total
            uncapped = total / (1.0 + a.employer_match)
            if a.employer_match_limit > 0:
                capped = total - a.employer_match * a.employer_match_limit
                return uncapped if uncapped >= capped else capped
            return uncapped

        for sim_year_idx, year in enumerate(range(self.start_year, max_year)):
            year_entry = per_year.get(year)
            if year_entry is None:
                # Fallback only if stochastic mortality exceeds +30y precomputation
                p_age = year - self.scenario.primary.birth_date.year
                s_age = (
                    year - self.scenario.spouse.birth_date.year
                    if self.scenario.spouse is not None
                    else p_age
                )
                years_from_base = year - self.start_year
                inf_factor = one_plus_inf ** years_from_base
                nominal_factor = 1.0 if is_nom else inf_factor
                adj_factor = inf_factor if is_nom else 1.0
                snap = (
                    stochastic_alive_snapshot(
                        year, self.scenario.dependents, p_age, s_age, spouse_present=self.scenario.spouse is not None
                    )
                    if stochastic
                    else survivor_snapshot(year, self.scenario.primary, self.scenario.spouse, self.scenario.dependents)
                )
                filing_status = normalize_filing_status(snap.filing_status)
                law = self.rules.law_for_year(year, fallback_inflation=inflation_rate)
                primary_retired = self._is_retired(year, self.scenario.primary)
                spouse_retired = True if self.scenario.spouse is None else self._is_retired(year, self.scenario.spouse)
                active_owners = frozenset(
                    owner for owner, retired in (("primary", primary_retired), ("spouse", spouse_retired)) if not retired
                )
                income_data = self.calculate_annual_income(
                    year, scenario_name, primary_alive=snap.primary_alive, spouse_alive=snap.spouse_alive
                )
                ss_p = self.calculate_social_security(year, self.scenario.primary)
                ss_s = (
                    self.calculate_social_security(year, self.scenario.spouse)
                    if self.scenario.spouse is not None
                    else 0.0
                )
                ss_income = compute_survivor_ss_benefit(ss_p, ss_s, snap.primary_alive, snap.spouse_alive) * adj_factor
                excess_med = rates.get("medical_inflation", 0.034) - rates.get("general_inflation", 0.025)
                med_extra = self._medical_inflation_extra(year, excess_med) * adj_factor
                survivor_expense_ratio = self.scenario.survivor_expense_ratio if snap.survivor is not None else 1.0
                cached_exp_data = (
                    None
                    if has_dynamic_mortgages
                    else self.calculate_annual_expenses(year, scenario_name, stress_level=stress_level)
                )
                num_children = sum(1 for dep in self.scenario.dependents if 0 <= year - dep.birth_date.year < 17)
                acct_params = {}
                sale_date_end = date(year, 12, 31)
                access_date_start = date(year, 1, 1)
                primary_age, spouse_age = p_age, s_age
            else:
                (
                    primary_age,
                    spouse_age,
                    years_from_base,
                    inf_factor,
                    nominal_factor,
                    adj_factor,
                    snap,
                    filing_status,
                    law,
                    primary_retired,
                    spouse_retired,
                    active_owners,
                    income_data,
                    ss_income,
                    med_extra,
                    survivor_expense_ratio,
                    cached_exp_data,
                    num_children,
                    acct_params,
                    sale_date_end,
                    access_date_start,
                ) = year_entry

            if not stochastic and snap.survivor is not None and not rollover_done:
                deceased = "spouse" if snap.survivor == "primary" else "primary"
                rollover_pretax_ownership(owner_map, self.accounts, deceased, snap.survivor)
                rollover_done = True

            if stochastic:
                if primary_age > stochastic_death_age:
                    break
            elif primary_age > self.scenario.primary.longevity_age and (
                self.scenario.spouse is None or spouse_age > self.scenario.spouse.longevity_age
            ):
                break

            withdrawal_engine.nominal_factor = nominal_factor
            if not is_nom and year > self.start_year:
                bb = cost_basis.basis_by_account
                for aid in bb:
                    bb[aid] /= one_plus_inf
            rmd_factor = one_plus_inf if (not is_nom and year > self.start_year) else 1.0
            if (has_pretax_accounts and (primary_age >= 70 or spouse_age >= 70 or has_rollovers)) or has_inherited_accounts:
                withdrawal_engine.rmd_reference_balances = {aid: val / rmd_factor for aid, val in balances.items()}
            else:
                withdrawal_engine.rmd_reference_balances = None
            withdrawal_engine.rmd_year = year

            taxable_cash_opening = (
                sum(max(0.0, balances.get(aid, 0.0)) for aid in liquid_taxable_ids)
                if collect_projections
                else 0.0
            )

            # Shared equity/bond shocks preserve common market risk across accounts.
            if return_volatility > 0.0:
                if shocks is not None and sim_year_idx < len(shocks):
                    shock_pair = shocks[sim_year_idx]
                    sz0, sz1 = shock_pair[0], shock_pair[1]
                    equity_z = sz0 if isinstance(sz0, np.float64) else np.float64(sz0)
                    independent_bond_z = sz1 if isinstance(sz1, np.float64) else np.float64(sz1)
                else:
                    if generator is None:
                        generator = np.random.default_rng()
                    equity_z, independent_bond_z = generator.normal(size=2)
                bond_z = rho * equity_z + bond_indep_coef * independent_bond_z
            else:
                equity_z = bond_z = 0.0

            historical = (
                hist_override[_hist_idx]
                if hist_override is not None and _hist_idx < len(hist_override)
                else None
            )

            override_idx = year - eff_stress_start
            year_override = (
                return_override_series[override_idx]
                if return_override_series is not None and 0 <= override_idx < len(return_override_series)
                else None
            )

            investment_ordinary = investment_qualified = investment_cash = investment_capital_gains = 0.0
            turnover_capital_gains = 0.0
            investment_by_account = {} if collect_projections else None
            investment_growth_by_account = {} if collect_projections else None
            for account_id, opening in list(balances.items()):
                if opening <= 0.0:
                    continue
                account = run_accounts.get(account_id)
                if account is None:
                    continue
                is_non_market = (
                    account.asset_class == "cash"
                    or account.account_type in {"checking", "cash", "savings", "money_market", "real_estate"}
                    or account.is_depreciating
                    or account.growth_rate == 0
                )
                if year_override is not None and account_id not in stress_excluded_set and not is_non_market:
                    alloc = self._account_allocation(account, year)
                    nom_eq = float(year_override["equity"])
                    nom_bond = float(year_override["bond"])
                    inf_ov = year_override.get("inflation")
                    eff_inf = float(inf_ov) if inf_ov is not None else inflation_rate
                    if not is_nom:
                        eq_rate = (1.0 + nom_eq) / (1.0 + eff_inf) - 1.0
                        bond_rate = (1.0 + nom_bond) / (1.0 + eff_inf) - 1.0
                        exp_drag = account.expense_ratio
                    else:
                        eq_rate = nom_eq
                        bond_rate = nom_bond
                        exp_drag = account.expense_ratio * (1.0 + eff_inf)
                    actual_rate = alloc.equity_pct * eq_rate + alloc.bond_pct * bond_rate - exp_drag
                else:
                    p = acct_params.get(account_id)
                    if p is None:
                        actual_rate = self._annual_account_return(
                            account, year, scenario_name, rates, return_volatility,
                            equity_z, bond_z, historical,
                        )
                        if is_nom and year == self.start_year:
                            actual_rate = (1.0 + actual_rate) / one_plus_inf - 1.0
                    elif p[0] == "fixed":
                        actual_rate = p[1]
                    else:
                        _, mean, eq_pct_vol, bond_pct_vol, eq_pct, bond_pct, bond_rate, exp_adj, is_start_nom = p
                        if historical is not None:
                            eq_rate = historical if is_nom else ((1.0 + historical) / one_plus_inf - 1.0)
                            actual_rate = eq_pct * eq_rate + bond_pct * bond_rate - exp_adj
                        elif return_volatility <= 0.0:
                            actual_rate = mean
                        else:
                            shock = eq_pct_vol * equity_z + bond_pct_vol * bond_z
                            if is_nom:
                                shock *= one_plus_inf
                            actual_rate = mean + shock
                        if is_start_nom:
                            actual_rate = (1.0 + actual_rate) / one_plus_inf - 1.0

                grown = opening * (1.0 + actual_rate) if actual_rate > -1.0 else 0.0
                if collect_projections:
                    investment_growth_by_account[account_id] = grown - opening
                balances[account_id] = grown
                if (
                    account.tax_treatment == "taxable"
                    and account.account_type not in {"real_estate", "vehicle"}
                    and (account.dividend_yield or account.interest_yield or account.capital_gain_yield)
                ):
                    balance, basis, o_d, q_d, c_d, g_d = distribute(
                        account, opening, grown, cost_basis.get_basis(account_id, 0.0), rmd_factor
                    )
                    balances[account_id] = balance
                    cost_basis.set_basis(account_id, basis)
                    investment_ordinary += o_d
                    investment_qualified += q_d
                    investment_cash += c_d
                    investment_capital_gains += g_d
                    if collect_projections and (o_d + q_d + g_d > 0.0):
                        investment_by_account[account_id] = {
                            "ordinary": o_d,
                            "qualified_dividends": q_d,
                            "capital_gains": g_d,
                            "cash": c_d,
                            "reinvested": o_d + q_d + g_d - c_d,
                        }
                if (
                    account.tax_treatment == "taxable"
                    and account.turnover_pct > 0.0
                    and account.account_type not in {"real_estate", "vehicle", "checking", "cash", "savings", "money_market", "business"}
                ):
                    basis_now = cost_basis.get_basis(account_id, balances[account_id])
                    unrealized = max(0.0, balances[account_id] - basis_now)
                    realized_gain = unrealized * account.turnover_pct
                    if realized_gain > 0.0:
                        turnover_capital_gains += realized_gain
                        cost_basis.set_basis(account_id, basis_now + realized_gain)

            if hist_override is not None:
                _hist_idx += 1

            # HECM annual initialization & accrual
            if self.scenario.reverse_mortgages:
                for rm in self.scenario.reverse_mortgages:
                    if not rm.enabled or rm.id in hecm_closed or year < rm.start_year:
                        continue
                    if rm.id not in hecm_limits:
                        hecm_limits[rm.id] = (
                            rm.initial_principal_limit * inf_factor
                            if rm.initial_principal_limit > 0
                            else max(0.0, balances.get(rm.property_id, 0.0)) * nominal_factor * rm.ltv_pct
                        )
                    else:
                        accrual_rate = rm.interest_rate + rm.mip_rate
                        hecm_balances[rm.id] = hecm_balances.get(rm.id, 0.0) * (1.0 + accrual_rate)
                        if rm.credit_line_growth:
                            unused = max(0.0, hecm_limits[rm.id] - hecm_balances[rm.id])
                            hecm_limits[rm.id] = hecm_balances[rm.id] + unused * (1.0 + accrual_rate)

            # Income
            non_ss_income = income_data["total"]
            annual_income = non_ss_income * adj_factor + investment_cash + ss_income
            total_ss += ss_income

            # Expenses (never mutate cached_exp_data in place!)
            if cached_exp_data is not None:
                expense_data = dict(cached_exp_data) if collect_projections else cached_exp_data
            else:
                expense_data = self.calculate_annual_expenses(
                    year,
                    scenario_name,
                    stress_level=stress_level,
                    mortgage_balances=mortgage_balances,
                    event_mortgage_terms=event_mortgage_terms,
                    debt_balances=debt_balances,
                )
            annual_expenses = (expense_data["total"] * adj_factor + med_extra) * survivor_expense_ratio

            # Medicare base cost (before IRMAA)
            medicare_base_cost = 0.0
            if self.scenario.medicare_config:
                medicare_covered_count = (
                    (
                        1
                        if snap.primary_alive
                        and (primary_age >= 65 or self.scenario.primary.coverage_type == "medicare")
                        and self.scenario.primary.coverage_at_age(primary_age) == "medicare"
                        else 0
                    )
                    + (
                        1
                        if self.scenario.spouse is not None
                        and snap.spouse_alive
                        and (spouse_age >= 65 or self.scenario.spouse.coverage_type == "medicare")
                        and self.scenario.spouse.coverage_at_age(spouse_age) == "medicare"
                        else 0
                    )
                )
                medicare_base_cost = (
                    estimate_medicare_annual_cost(
                        self.scenario.medicare_config,
                        medicare_covered_count,
                        medical_inflation=rates.get("medical_inflation", 0.0336),
                        years_from_base=years_from_base,
                    )
                    / nominal_factor
                )
                annual_expenses += medicare_base_cost

            # IRMAA Medicare surcharges
            num_medicare = snap.medicare_adult_count
            irmaa_amount = 0.0
            magi_2yr_ago = 0.0
            if num_medicare > 0:
                magi_2yr_ago = magi_history.get(year - 2, 0.0)
                irmaa_amount = tax_law_irmaa(magi_2yr_ago, law, num_people=num_medicare) / nominal_factor
                annual_expenses += irmaa_amount

            aca_family_size = snap.aca_family_size

            # Realize spending
            scale_exp = adj_factor * survivor_expense_ratio
            by_exp = expense_data["by_expense"]
            planned_by_expense = {k: v * scale_exp for k, v in by_exp.items()}
            obligations = annual_expenses - sum(planned_by_expense.values())
            if obligations < 0.0:
                obligations = 0.0
            planned_by_expense["__obligations"] = obligations
            allowances = {k: v * scale_exp for k, v in expense_data["reducible_by_expense"].items()}
            spending_floor = annual_expenses - sum(allowances.values())
            if spending_floor < 0.0:
                spending_floor = 0.0
            planned_src = expense_data["planned_by_expense"]
            planned_spending = annual_expenses + sum((planned_src[k] - v) * scale_exp for k, v in by_exp.items())

            target = annual_expenses
            if primary_retired and spouse_retired:
                liq = sum(balances[aid] for aid in liquid_portfolio_ids if balances[aid] > 0.0)
                if has_unalloc_cash and balances["_unallocated_cash"] > 0.0:
                    liq += balances["_unallocated_cash"]
                ed_for_strat = dict(expense_data)
                ed_for_strat["spending_floor"] = spending_floor
                target = self.apply_withdrawal_strategy(year, annual_expenses, liq, portfolio_peak, ed_for_strat)
            actual_by_expense = realize_spending(planned_by_expense, allowances, target)
            annual_expenses = sum(actual_by_expense.values())
            spending_cut = planned_spending - annual_expenses
            if spending_cut < 0.0:
                spending_cut = 0.0

            if collect_projections:
                category_amounts = {}
                for expense in all_expenses:
                    category_amounts[expense.name] = category_amounts.get(expense.name, 0.0) + actual_by_expense.get(expense.id, 0.0)
                for key, value in expense_data["mortgage_payments"].items():
                    category_amounts[key] = category_amounts.get(key, 0.0) + value * scale_exp
                for key, value in expense_data.get("debt_payments", {}).items():
                    category_amounts[key] = category_amounts.get(key, 0.0) + value * scale_exp
                if medicare_base_cost > 0.0:
                    category_amounts["Medicare base premiums"] = (
                        category_amounts.get("Medicare base premiums", 0.0) + medicare_base_cost
                    )
                remainder = annual_expenses - sum(category_amounts.values())
                if abs(remainder) > 1e-7:
                    category_amounts["Medical inflation, IRMAA and strategy adjustments"] = (
                        category_amounts.get("Medical inflation, IRMAA and strategy adjustments", 0.0) + remainder
                    )
                expense_data["spending_floor"] = spending_floor
                expense_data["by_category"] = category_amounts
                expense_data["actual_by_expense"] = actual_by_expense

            # Account-funded expenses
            funded_expenses = 0.0
            funded_capital_gains = 0.0
            funded_by_expense = {}
            for eid, aid, source_account, hsa_q, pay_kind in funded_expense_defs:
                if eid not in actual_by_expense:
                    continue
                if source_account.account_type == "hsa" and not hsa_q:
                    continue
                if source_account.tax_treatment in {"pre_tax", "roth"}:
                    continue
                requested = actual_by_expense[eid]
                avail = balances.get(aid, 0.0)
                if avail < 0.0:
                    avail = 0.0
                funded = avail if avail < requested else requested
                if avail > 0.0:
                    used_basis = cost_basis.debit_basis(aid, cost_basis.get_basis(aid, 0.0) * funded / avail)
                    if (
                        source_account.tax_treatment == "taxable"
                        and pay_kind != "in_kind"
                        and source_account.account_type not in {"checking", "cash", "savings", "money_market"}
                    ):
                        funded_capital_gains += funded - used_basis
                balances[aid] -= funded
                funded_expenses += funded
                funded_by_expense[eid] = funded
            annual_expenses -= funded_expenses

            # Rollovers
            if has_rollovers:
                for ro in self.scenario.rollover_events:
                    if ro.event_date.year != year:
                        continue
                    source = balances.get(ro.source_account, 0.0)
                    if source <= 0.0:
                        continue
                    if withdrawal_engine.rmd_reference_balances is not None:
                        withdrawal_engine.rmd_reference_balances[ro.target_account] = (
                            withdrawal_engine.rmd_reference_balances.get(ro.target_account, 0.0)
                            + withdrawal_engine.rmd_reference_balances.get(ro.source_account, 0.0)
                        )
                        withdrawal_engine.rmd_reference_balances[ro.source_account] = 0.0
                    balances[ro.source_account] = 0.0
                    balances[ro.target_account] = balances.get(ro.target_account, 0.0) + source

            # Roth conversions
            _roth_conversion_income = 0.0
            _roth_tax_withheld = 0.0
            roth_conversions_by_account = {} if collect_projections else None
            if has_roth_conv:
                reserves = {}
                for aid, _account in withdrawal_engine._pretax_accounts:
                    age = spouse_age if owner_map[aid] == "spouse" else primary_age
                    birth_year = year - age
                    start_age = 75 if birth_year >= 1960 else 73 if birth_year >= 1951 else 72 if birth_year >= 1949 else 70.5
                    if age >= start_age:
                        ref_b = (
                            withdrawal_engine.rmd_reference_balances.get(aid, 0.0)
                            if withdrawal_engine.rmd_reference_balances is not None
                            else balances.get(aid, 0.0)
                        )
                        reserves[aid] = ref_b / _rmd_divisor(age)
                rc_result = process_roth_conversions(
                    [replace(rc, annual_amount=rc.annual_amount * adj_factor) for rc in self.scenario.roth_conversions],
                    year,
                    balances,
                    rmd_reserves=reserves,
                )
                for conversion in rc_result.conversions:
                    target_acct = run_accounts[conversion["target"]]
                    owner = owner_map.get(target_acct.id, (target_acct.owner or "primary").lower())
                    if target_acct.account_type == "roth_ira":
                        withdrawal_engine.access.add_conversion(owner, conversion["net_amount"] * nominal_factor, year)
                    if conversion.get("tax_withheld", 0.0) > 0.0 and self.scenario.withdrawal_access_policy == "penalty_free":
                        src_acct = run_accounts[conversion["source"]]
                        src_owner = owner_map.get(src_acct.id, (src_acct.owner or "primary").lower())
                        src_age = spouse_age if src_owner == "spouse" else primary_age
                        if src_age < 59.5:
                            run_warnings.append(
                                "Roth conversion tax withholding before age 59.5 may incur early-withdrawal penalties (penalties are unmodeled)."
                            )
                    if collect_projections and conversion["amount"] > 0:
                        src = conversion["source"]
                        roth_conversions_by_account[src] = roth_conversions_by_account.get(src, 0.0) + conversion["amount"]
                if rc_result.total_converted > 0:
                    _roth_conversion_income = rc_result.ordinary_income_added
                    _roth_tax_withheld = rc_result.tax_withheld

            # Windfalls
            wage_events = {}
            event_ordinary = 0.0
            event_capital_gains = funded_capital_gains + investment_capital_gains + turnover_capital_gains
            if has_windfalls:
                for windfall in self.scenario.windfalls:
                    if windfall.date.year != year:
                        continue
                    t_aid = windfall.goes_to_account or surplus_destination
                    if not t_aid or t_aid not in balances:
                        continue
                    amount = windfall.amount * adj_factor
                    if windfall.source_account:
                        s_aid = windfall.source_account
                        avail = max(0.0, balances.get(s_aid, 0.0))
                        amount = min(amount, avail)
                        basis_moved = cost_basis.debit_basis(s_aid, cost_basis.get_basis(s_aid, 0.0) * amount / avail) if avail else 0.0
                        balances[s_aid] -= amount
                    else:
                        basis_moved = amount
                    balances[t_aid] += amount
                    if run_accounts[t_aid].tax_treatment == "taxable":
                        cost_basis.set_basis(t_aid, cost_basis.get_basis(t_aid, 0.0) + basis_moved)
                    taxable = windfall.taxable_amount
                    if taxable is None:
                        taxable = windfall.amount if windfall.is_taxable and not windfall.source_account else 0.0
                    taxable *= adj_factor
                    if windfall.wage_owner:
                        wage_events[windfall.wage_owner] = wage_events.get(windfall.wage_owner, 0.0) + taxable
                    if windfall.taxable_kind == "capital_gains":
                        event_capital_gains += taxable
                    else:
                        event_ordinary += taxable

            # Housing events
            housing_shortfall = 0.0
            if has_housing_events:
                created_mortgages = set()
                for he in self.scenario.housing_events:
                    mortgages_before_event = set(mortgage_balances)
                    nominal_event = replace(
                        he,
                        **{
                            key: getattr(he, key) * inf_factor
                            for key in (
                                "sale_price",
                                "purchase_price",
                                "down_payment",
                                "mortgage_amount",
                                "selling_costs",
                                "purchase_costs",
                            )
                        },
                    )
                    nominal_balances = {aid: amount * nominal_factor for aid, amount in balances.items()}
                    before_event = dict(nominal_balances)
                    he_result = process_housing_event(
                        nominal_event,
                        year,
                        nominal_balances,
                        mortgage_balances,
                        cost_basis=cost_basis.get_basis(he.property_id or "real_estate", 0.0) * nominal_factor,
                        filing_status=filing_status.value,
                        state=active_state,
                        mortgage_property_map=mortgage_property_map,
                        event_mortgage_terms=event_mortgage_terms,
                        defer_tax=True,
                    )
                    balances = {aid: amount / nominal_factor for aid, amount in nominal_balances.items()}
                    if he.event_date.year == year and he.new_state:
                        active_state = he.new_state.upper()
                    hecm_payoff_nom = 0.0
                    if he.event_date.year == year and he.sale_price > 0 and self.scenario.reverse_mortgages:
                        remaining_sale_nom = max(0.0, he_result.sale_proceeds)
                        goes_to = he.goes_to_account or "joint_brokerage"
                        for rm in self.scenario.reverse_mortgages:
                            if not rm.enabled or rm.id in hecm_closed:
                                continue
                            if not rm.property_id or not he.property_id or rm.property_id == he.property_id:
                                loan_nom = hecm_balances.get(rm.id, 0.0)
                                if loan_nom > 0.0:
                                    payoff_nom = min(loan_nom, remaining_sale_nom)
                                    if payoff_nom > 0.0:
                                        remaining_sale_nom -= payoff_nom
                                        hecm_payoff_nom += payoff_nom
                                        balances[goes_to] = balances.get(goes_to, 0.0) - (payoff_nom / nominal_factor)
                                hecm_balances[rm.id] = 0.0
                                hecm_limits[rm.id] = 0.0
                                hecm_closed.add(rm.id)
                    created_mortgages.update(set(mortgage_balances) - mortgages_before_event)
                    event_capital_gains += he_result.taxable_gain / nominal_factor
                    housing_shortfall += he_result.funding_shortfall / nominal_factor
                    if he_result.event_type != "none":
                        destination = he.goes_to_account or "joint_brokerage"
                        net_sale_proceeds_nom = max(0.0, he_result.sale_proceeds - hecm_payoff_nom)
                        if net_sale_proceeds_nom > 0 and destination in run_accounts and run_accounts[destination].tax_treatment == "taxable":
                            cost_basis.set_basis(destination, cost_basis.get_basis(destination) + net_sale_proceeds_nom / nominal_factor)
                        funding = he.funding_account or "joint_brokerage"
                        available = max(0.0, before_event.get(funding, 0.0) + (net_sale_proceeds_nom if funding == destination else 0.0)) / nominal_factor
                        paid = min(available, he_result.purchase_funding / nominal_factor)
                        if paid > 0:
                            used_basis = cost_basis.debit_basis(funding, cost_basis.get_basis(funding) * paid / available)
                            if run_accounts[funding].account_type not in {"checking", "cash", "savings", "money_market"}:
                                event_capital_gains += paid - used_basis
                        property_id = he.property_id or f"property_{he.id}"
                        if he.purchase_price > 0 and property_id not in run_accounts:
                            run_accounts[property_id] = Account(property_id, "Purchased property", "real_estate", "taxable", 0.0, liquid=False)
                        cost_basis.set_basis(
                            property_id,
                            (nominal_event.purchase_price + nominal_event.purchase_costs) / nominal_factor if he.purchase_price > 0 else 0.0,
                        )
                if created_mortgages:
                    new_balances = {aid: mortgage_balances[aid] for aid in created_mortgages}
                    new_terms = {aid: event_mortgage_terms[aid] for aid in created_mortgages if aid in event_mortgage_terms}
                    new_expenses = self.calculate_annual_expenses(year, scenario_name, mortgage_balances=new_balances, event_mortgage_terms=new_terms, debt_balances={})
                    for aid in created_mortgages:
                        key = f"Mortgage - {aid}"
                        payment = new_expenses["by_category"].get(key, 0.0)
                        active_payment = payment * adj_factor
                        annual_expenses += active_payment
                        planned_spending += active_payment
                        actual_by_expense["__new_mortgage:" + aid] = active_payment
                        if collect_projections:
                            expense_data["by_category"][key] = expense_data["by_category"].get(key, 0.0) + active_payment
                    mortgage_balances.update(new_balances)
                    for field in ("mortgage_interest", "ca_mortgage_interest", "rental_interest"):
                        expense_data[field] += new_expenses.get(field, 0.0)
                if housing_shortfall > 1 and out_of_savings_year is None:
                    out_of_savings_year = year

            # LTC expenses (deterministic expected or sampled MC events) & HECM scheduled draws
            ltc_cost = 0.0
            ltc_premium = 0.0
            hecm_ltc_draw_active = 0.0
            if self.scenario.ltc_config is not None and snap.primary_alive:
                ltc_cfg = self.scenario.ltc_config
                raw_ltc = 0.0
                if ltc_events_override is not None:
                    for ev in ltc_events_override:
                        if ev["start_age"] <= primary_age < ev["start_age"] + ev["duration_years"]:
                            raw_ltc += (ev["annual_cost"] / nominal_factor) * ev["copay_pct"]
                            ltc_onset_occurred = True
                elif return_volatility == 0.0:
                    if ltc_cfg.start_age <= primary_age <= ltc_cfg.end_age:
                        inflated_annual = ltc_cfg.annual_cost * ((1.0 + ltc_cfg.ltc_inflation) ** years_from_base)
                        raw_ltc = (
                            ltc_probability_by_age(primary_age, ltc_cfg)
                            * (inflated_annual / nominal_factor)
                            * ltc_cfg.copay_pct
                        )
                if raw_ltc > 0.0:
                    portfolio_value_active = (
                        sum(max(0.0, balances.get(aid, 0.0)) for aid in liquid_portfolio_ids)
                        + (max(0.0, balances.get("_unallocated_cash", 0.0)) if has_unalloc_cash else 0.0)
                    )
                    if ltc_cfg.asset_shield > 0.0:
                        unprotected = max(0.0, portfolio_value_active - ltc_cfg.asset_shield * adj_factor)
                        ltc_cost = min(raw_ltc, unprotected)
                    else:
                        ltc_cost = raw_ltc
                if (
                    self.scenario.ltc_funding_mode == "insurance"
                    and self.scenario.ltc_insurance_annual_premium > 0.0
                    and not ltc_onset_occurred
                ):
                    ltc_premium = self.scenario.ltc_insurance_annual_premium * adj_factor
                ltc_added = ltc_cost + ltc_premium
                if ltc_added > 0.0:
                    annual_expenses += ltc_added
                    planned_spending += ltc_added
                    if collect_projections:
                        expense_data["by_category"]["Long-term care"] = (
                            expense_data["by_category"].get("Long-term care", 0.0) + ltc_added
                        )
                if ltc_cost > 0.0 and self.scenario.ltc_funding_mode == "home_equity" and self.scenario.reverse_mortgages:
                    rem_ltc_nom = ltc_cost * nominal_factor
                    for rm in self.scenario.reverse_mortgages:
                        if not rm.enabled or rm.id in hecm_closed or year < rm.start_year:
                            continue
                        avail_nom = max(0.0, hecm_limits.get(rm.id, 0.0) - hecm_balances.get(rm.id, 0.0))
                        draw_nom = min(rem_ltc_nom, avail_nom)
                        if draw_nom > 0.0:
                            hecm_balances[rm.id] = hecm_balances.get(rm.id, 0.0) + draw_nom
                            hecm_ltc_draw_active += draw_nom / nominal_factor
                            rem_ltc_nom -= draw_nom
                            if rem_ltc_nom <= 0.0:
                                break
            ltc_total_expense = ltc_cost + ltc_premium

            hecm_scheduled_draw_active = 0.0
            if self.scenario.reverse_mortgages:
                for rm in self.scenario.reverse_mortgages:
                    if not rm.enabled or rm.id in hecm_closed or year < rm.start_year or rm.annual_draw <= 0.0:
                        continue
                    req_nom = rm.annual_draw * adj_factor * nominal_factor
                    avail_nom = max(0.0, hecm_limits.get(rm.id, 0.0) - hecm_balances.get(rm.id, 0.0))
                    draw_nom = min(req_nom, avail_nom)
                    if draw_nom > 0.0:
                        hecm_balances[rm.id] = hecm_balances.get(rm.id, 0.0) + draw_nom
                        hecm_scheduled_draw_active += draw_nom / nominal_factor
            hecm_draw_active = hecm_ltc_draw_active + hecm_scheduled_draw_active

            outcome_tolerance = adj_factor
            if spending_cut > outcome_tolerance:
                years_with_spending_cuts += 1
                frac = spending_cut / planned_spending
                if frac > maximum_spending_cut_fraction:
                    maximum_spending_cut_fraction = frac

            # Fixed-point withdrawal / tax gross-up
            trial_needed = 0.0
            trial_magi = annual_income - investment_cash + investment_ordinary + investment_qualified + investment_capital_gains
            converged = False
            taxes = 0.0
            aca_subsidy = 0.0
            new_needed = 0.0
            tax_ordinary_nominal = 0.0
            tax_cg_nominal = 0.0

            ages = {"primary": primary_age, "spouse": spouse_age}
            wages_raw = income_data.get("wages_by_owner", {})
            wages_active = {owner: val * adj_factor for owner, val in wages_raw.items()}
            wages_for_tax = {owner: val * adj_factor * nominal_factor for owner, val in wages_raw.items()}
            for owner, val in wage_events.items():
                wages_for_tax[owner] = wages_for_tax.get(owner, 0.0) + val * nominal_factor
            cap_factor = inf_factor if not is_nom else 1.0

            raw_tax_in = self.scenario.tax_inputs.get(year)
            if raw_tax_in:
                tax_options = dict(raw_tax_in)
                for key in (
                    "salt_paid",
                    "charitable_deductions",
                    "mortgage_interest",
                    "ca_mortgage_interest",
                    "ca_property_tax",
                    "ca_income_adjustment",
                ):
                    if key in tax_options:
                        tax_options[key] = tax_options[key] * nominal_factor
                base_ca_adj = tax_options.pop("ca_income_adjustment", 0.0)
            else:
                tax_options = {}
                base_ca_adj = 0.0
            if "charitable_deductions" not in tax_options:
                q_giving = (
                    sum(actual_by_expense.get(eid, 0.0) for eid in charity_deductible_ids)
                    if charity_deductible_ids
                    else 0.0
                )
                tax_options["charitable_deductions"] = q_giving * nominal_factor
            if "mortgage_interest" not in tax_options:
                tax_options["mortgage_interest"] = expense_data.get("mortgage_interest", 0.0) * adj_factor * nominal_factor
            if "ca_mortgage_interest" not in tax_options:
                tax_options["ca_mortgage_interest"] = expense_data.get("ca_mortgage_interest", 0.0) * adj_factor * nominal_factor

            subsidy_used = 0.0
            pretax_deduction = hsa_deduction = ira_deduction = 0.0
            withdrawal_engine.contribution_filing_status = filing_status.value
            withdrawal_engine.contribution_inflation = inflation_rate

            # Employer HSA deposits
            employer_hsa = {"primary": 0.0, "spouse": 0.0}
            employer_hsa_by_account = {}
            if has_employer_hsa:
                hsa_service = ContributionPolicy(
                    self.contribution_policy, filing_status.value, self.rules, inflation_rate
                )
                for owner, facts in self.contribution_policy.get("owners", {}).items():
                    nom_amt = facts.get("hsa_employer_contribution_by_year", {}).get(year, 0.0)
                    if nom_amt <= 0:
                        continue
                    destinations = [
                        a for a in self.accounts.values()
                        if a.account_type == "hsa" and (a.owner or "primary").lower() == owner
                    ]
                    if not destinations:
                        raise ValueError(
                            f"contribution_policy.owners.{owner}: employer HSA deposits require an owned HSA account"
                        )
                    decision = hsa_service.limit_for(
                        "hsa",
                        owner,
                        year,
                        ages.get(owner, 0),
                        employer_hsa_contributions_nominal_by_owner=employer_hsa,
                        ages_by_owner=ages,
                    )
                    run_warnings.extend(decision.warnings)
                    if decision.warnings:
                        continue
                    if nom_amt > decision.allowed_additional_nominal + 0.01:
                        raise ValueError(
                            f"contribution_policy.owners.{owner}: employer HSA deposit exceeds eligible annual limit for {year}"
                        )
                    destination = sorted(destinations, key=lambda a: (a.contribution_priority or 999999, a.id))[0]
                    employer_hsa[owner] = nom_amt
                    active_amount = nom_amt / nominal_factor
                    balances[destination.id] += active_amount
                    employer_hsa_by_account[destination.id] = active_amount
            withdrawal_engine.employer_hsa_contributions = employer_hsa
            employer_hsa_ca = (employer_hsa["primary"] + employer_hsa["spouse"]) / nominal_factor

            # Precompute loop invariants outside the 40-pass fixed-point loop
            med_net = (
                sum(
                    max(0.0, actual_by_expense.get(eid, 0.0) - funded_by_expense.get(eid, 0.0))
                    for eid in medical_recurring_ids
                )
                if medical_recurring_ids
                else 0.0
            )
            premium_base = annual_expenses if annual_expenses < med_net else med_net
            loss_limit = (1500.0 if filing_status == FilingStatus.MFS else 3000.0) / nominal_factor
            ss_nominal = ss_income * nominal_factor
            inv_qual_nom = investment_qualified * nominal_factor
            inv_ord_nom = investment_ordinary * nominal_factor
            non_ss_active = non_ss_income * adj_factor
            rental_int = expense_data.get("rental_interest", 0.0)
            rmd_possible = (has_pretax_accounts and (primary_age >= 70 or spouse_age >= 70)) or has_inherited_accounts

            for _ in range(40):
                old_tax = taxes
                avail_for_contrib = annual_income - annual_expenses + subsidy_used - taxes + _roth_tax_withheld + hecm_draw_active
                if has_contrib_accounts and avail_for_contrib > 0.0:
                    contribution_basis = cost_basis.basis_by_account.copy()
                    contribution_access = withdrawal_engine.access.snapshot()
                    preview = withdrawal_engine.contribute(
                        balances.copy(),
                        avail_for_contrib,
                        year,
                        active_owners,
                        ages,
                        wages_active,
                        cap_factor,
                        (trial_magi + ira_deduction) * nominal_factor,
                    )
                    cost_basis.basis_by_account = contribution_basis
                    withdrawal_engine.access.restore(contribution_access)
                    ira_deduction = sum(withdrawal_engine.last_contribution_deductions.values())
                    pretax_deduction = (
                        sum(
                            employee_amount(aid, total)
                            for aid, total in preview.items()
                            if run_accounts[aid].tax_treatment == "pre_tax"
                            and run_accounts[aid].account_type in {"401k", "trad_401k", "403b", "457b"}
                        )
                        + ira_deduction
                    )
                    hsa_deduction = sum(
                        employee_amount(aid, total)
                        for aid, total in preview.items()
                        if run_accounts[aid].account_type == "hsa"
                    )
                else:
                    withdrawal_engine.last_contribution_deductions = {}
                    withdrawal_engine.last_contribution_warnings = []
                    ira_deduction = pretax_deduction = hsa_deduction = 0.0

                if trial_needed > 0.0 or rmd_possible:
                    trial_balances = balances.copy()
                    basis_snapshot = cost_basis.basis_by_account.copy()
                    access_snapshot = withdrawal_engine.access.snapshot()
                    trial_wd = withdrawal_engine.execute_withdrawals(
                        trial_needed,
                        trial_balances,
                        year,
                        primary_age,
                        spouse_age,
                        sale_date=sale_date_end,
                        owner_map=owner_map,
                        access_date=access_date_start,
                    )
                    cost_basis.basis_by_account = basis_snapshot
                    withdrawal_engine.access.restore(access_snapshot)
                else:
                    trial_wd = ()

                if aca_family_size > 0:
                    aca_subsidy = tax_law_aca(trial_magi * nominal_factor, aca_family_size, law, active_state) / nominal_factor
                subsidy_used = aca_subsidy if aca_subsidy < premium_base else premium_base
                expenses_after_subsidy = annual_expenses - subsidy_used
                if expenses_after_subsidy < 0.0:
                    expenses_after_subsidy = 0.0

                withdrawal_ordinary = withdrawal_cg = tax_free = 0.0
                for w in trial_wd:
                    tt = w.tax_treatment
                    if tt == "ordinary":
                        withdrawal_ordinary += w.taxable_amount
                    elif tt == "capital_gains":
                        withdrawal_cg += w.capital_gain
                    elif tt == "tax_free":
                        tax_free += w.amount

                cg_sum = withdrawal_cg + event_capital_gains
                allowed_capital_net = cg_sum if cg_sum > -loss_limit else -loss_limit
                other_income = (
                    non_ss_active
                    + _roth_conversion_income
                    + withdrawal_ordinary
                    + investment_ordinary
                    + investment_qualified
                    + event_ordinary
                    - pretax_deduction
                    - hsa_deduction
                    + allowed_capital_net
                )
                taxable_ss = self.calculate_ss_taxable(ss_nominal, other_income * nominal_factor) / nominal_factor

                ordinary = (
                    non_ss_active
                    + _roth_conversion_income
                    + withdrawal_ordinary
                    + taxable_ss
                    + event_ordinary
                    + investment_ordinary
                    - pretax_deduction
                    - hsa_deduction
                    - rental_int
                )
                capital_gains = cg_sum

                tax_ordinary_nominal = ordinary * nominal_factor
                tax_cg_nominal = capital_gains * nominal_factor
                tax_free_nominal = tax_free * nominal_factor
                taxable_income_for_tax = TaxableIncome(
                    ordinary=tax_ordinary_nominal,
                    capital_gains=tax_cg_nominal,
                    qualified_dividends=inv_qual_nom,
                    investment_ordinary=inv_ord_nom,
                    tax_free=tax_free_nominal,
                    total=tax_ordinary_nominal + tax_cg_nominal + tax_free_nominal + inv_qual_nom,
                )
                taxes_nominal = self.calculate_taxes(
                    year,
                    taxable_income_for_tax,
                    scenario_name,
                    filing_status=filing_status,
                    inflation_rate=inflation_rate,
                    years_from_base=years_from_base,
                    num_children=num_children,
                    wages_by_owner=wages_for_tax,
                    ca_income_adjustment=base_ca_adj + (hsa_deduction + employer_hsa_ca - taxable_ss) * nominal_factor,
                    state_override=active_state,
                    **tax_options,
                )
                taxes = taxes_nominal / nominal_factor

                trial_magi = (
                    annual_income
                    - investment_cash
                    + investment_ordinary
                    + investment_qualified
                    + withdrawal_ordinary
                    + allowed_capital_net
                    + _roth_conversion_income
                    + event_ordinary
                    - pretax_deduction
                    - hsa_deduction
                )

                new_needed = expenses_after_subsidy + taxes - annual_income - _roth_tax_withheld - hecm_draw_active
                if new_needed < 0.0:
                    new_needed = 0.0
                tol = abs(trial_needed) * 1e-6
                if tol < 0.05:
                    tol = 0.05
                if abs(new_needed - trial_needed) <= tol and abs(taxes - old_tax) <= 0.05:
                    converged = True
                    break
                trial_needed = new_needed

            run_warnings.extend(withdrawal_engine.last_contribution_warnings)
            if not converged:
                trial_needed = (trial_needed + new_needed) * 0.5

            needed = trial_needed
            if collect_projections:
                capacity_basis = cost_basis.basis_by_account.copy()
                capacity_access = withdrawal_engine.access.snapshot()
                economic_capacity = sum(
                    balances.get(aid, 0.0)
                    for aid in liquid_economic_ids
                    if balances.get(aid, 0.0) > 0.0
                )
                capacity_draws = withdrawal_engine.execute_withdrawals(
                    economic_capacity,
                    balances.copy(),
                    year,
                    primary_age,
                    spouse_age,
                    sale_date=sale_date_end,
                    owner_map=owner_map,
                    access_date=access_date_start,
                )
                accessible_capacity = sum(
                    w.amount for w in capacity_draws if w.tax_treatment != "rmd_reinvested"
                )
                cost_basis.basis_by_account = capacity_basis
                withdrawal_engine.access.restore(capacity_access)
                restricted_capacity = max(0.0, economic_capacity - accessible_capacity)
                withdrawals = (
                    withdrawal_engine.execute_withdrawals(
                        needed,
                        balances,
                        year,
                        primary_age,
                        spouse_age,
                        sale_date=sale_date_end,
                        owner_map=owner_map,
                        access_date=access_date_start,
                    )
                    if (needed > 0.0 or rmd_possible)
                    else ()
                )
                year_rmds_by_account = (
                    dict(withdrawal_engine.last_rmds_by_account)
                    if (needed > 0.0 or rmd_possible)
                    else {}
                )
            else:
                if needed > 0.0 or rmd_possible:
                    pre_balances = balances.copy()
                    pre_basis = cost_basis.basis_by_account.copy()
                    pre_access = withdrawal_engine.access.snapshot()
                    withdrawals = withdrawal_engine.execute_withdrawals(
                        needed,
                        balances,
                        year,
                        primary_age,
                        spouse_age,
                        sale_date=sale_date_end,
                        owner_map=owner_map,
                        access_date=access_date_start,
                    )
                else:
                    pre_balances = pre_basis = pre_access = None
                    withdrawals = ()

            covered = 0.0
            for w in withdrawals:
                covered += -w.amount if w.tax_treatment == "rmd_reinvested" else w.amount

            unfunded = needed - covered
            if unfunded < 0.0:
                unfunded = 0.0
            if unfunded > 0.0 and self.scenario.reverse_mortgages:
                for rm in self.scenario.reverse_mortgages:
                    if not rm.enabled or not rm.use_as_liquidity_backstop or rm.id in hecm_closed or year < rm.start_year:
                        continue
                    avail_nom = max(0.0, hecm_limits.get(rm.id, 0.0) - hecm_balances.get(rm.id, 0.0))
                    draw_nom = min(unfunded * nominal_factor, avail_nom)
                    if draw_nom > 0.0:
                        draw_act = draw_nom / nominal_factor
                        hecm_balances[rm.id] = hecm_balances.get(rm.id, 0.0) + draw_nom
                        covered += draw_act
                        unfunded = max(0.0, unfunded - draw_act)
                        if unfunded <= 0.0:
                            break
            if covered < needed - 1.0 and out_of_savings_year is None:
                out_of_savings_year = year
            if collect_projections:
                access_shortfall = min(unfunded, restricted_capacity)
                depletion_shortfall = max(0.0, unfunded - restricted_capacity)
            elif unfunded > 0.0:
                post_basis = cost_basis.basis_by_account
                post_access = withdrawal_engine.access.snapshot()
                cost_basis.basis_by_account = pre_basis
                withdrawal_engine.access.restore(pre_access)
                economic_capacity = sum(
                    pre_balances.get(aid, 0.0)
                    for aid in liquid_economic_ids
                    if pre_balances.get(aid, 0.0) > 0.0
                )
                cap_draws = withdrawal_engine.execute_withdrawals(
                    economic_capacity,
                    pre_balances,
                    year,
                    primary_age,
                    spouse_age,
                    sale_date=sale_date_end,
                    owner_map=owner_map,
                    access_date=access_date_start,
                )
                accessible_capacity = sum(
                    w.amount for w in cap_draws if w.tax_treatment != "rmd_reinvested"
                )
                cost_basis.basis_by_account = post_basis
                withdrawal_engine.access.restore(post_access)
                restricted_capacity = max(0.0, economic_capacity - accessible_capacity)
                access_shortfall = unfunded if unfunded < restricted_capacity else restricted_capacity
                depletion_shortfall = max(0.0, unfunded - restricted_capacity)
            else:
                access_shortfall = 0.0
                depletion_shortfall = 0.0

            if access_shortfall > outcome_tolerance and access_shortfall_year is None:
                access_shortfall_year = year
            if (depletion_shortfall > outcome_tolerance or housing_shortfall > outcome_tolerance) and portfolio_depletion_year is None:
                portfolio_depletion_year = year

            annual_outcomes = outcome_tracker.observe(
                year, unfunded, access_shortfall, depletion_shortfall,
                housing_shortfall, spending_cut, outcome_tolerance,
            )

            total_taxes += taxes
            total_aca_subsidy += subsidy_used
            total_aca_subsidy_estimate += aca_subsidy

            cap_loss_nom = -1500.0 if filing_status == FilingStatus.MFS else -3000.0
            magi = tax_ordinary_nominal + (tax_cg_nominal if tax_cg_nominal > cap_loss_nom else cap_loss_nom) + inv_qual_nom
            magi_history[year] = magi

            # Surplus savings
            contribs = {}
            available_savings = annual_income - expenses_after_subsidy - taxes + _roth_tax_withheld + hecm_draw_active
            if available_savings > 0.0:
                if has_contrib_accounts:
                    contribs = withdrawal_engine.contribute(
                        balances,
                        available_savings,
                        year,
                        active_owners,
                        ages,
                        wages_active,
                        cap_factor,
                        (trial_magi + ira_deduction) * nominal_factor,
                    )
                    total_contributions += sum(contribs.values())
                    run_warnings.extend(withdrawal_engine.last_contribution_warnings)
                    employee_spent = sum(employee_amount(aid, total) for aid, total in contribs.items())
                else:
                    withdrawal_engine.last_contribution_deductions = {}
                    withdrawal_engine.last_contribution_warnings = []
                    employee_spent = 0.0
                leftover = available_savings - employee_spent
                if leftover > 0.0:
                    balances[surplus_destination] += leftover
                    cost_basis.set_basis(
                        surplus_destination, cost_basis.get_basis(surplus_destination, 0.0) + leftover
                    )
            else:
                withdrawal_engine.last_contribution_deductions = {}
                withdrawal_engine.last_contribution_warnings = []

            # Track net worth
            total_assets = 0.0
            total_liabs = 0.0
            for b in balances.values():
                if b > 0.0:
                    total_assets += b
                elif b < 0.0:
                    total_liabs -= b
            if mortgage_balances:
                for b in mortgage_balances.values():
                    if b > 0.0:
                        total_liabs += b / nominal_factor
            if debt_balances:
                for b in debt_balances.values():
                    if b > 0.0:
                        total_liabs += b / nominal_factor
            if hecm_balances:
                for rm in self.scenario.reverse_mortgages:
                    hb = hecm_balances.get(rm.id, 0.0)
                    if hb > 0.0:
                        if snap.estate_event and rm.property_id and rm.property_id in balances:
                            hb = min(hb, max(0.0, balances[rm.property_id]) * nominal_factor)
                        total_liabs += hb / nominal_factor
            net_worth = total_assets - total_liabs
            net_worth_by_year[primary_age] = net_worth

            # Estate tax (second death only)
            year_estate_tax = 0.0
            if snap.estate_event and total_estate_tax == 0.0:
                estate_filing = FilingStatus.MFJ if snap.first_death_year is None else FilingStatus.SINGLE
                estate_nominal = net_worth * nominal_factor
                estate_tax_nominal = tax_law_estate(estate_nominal, law, estate_filing)
                year_estate_tax = estate_tax_nominal / nominal_factor
                total_estate_tax = year_estate_tax

            if projections is not None:
                tax_bd = self.calculate_taxes(
                    year,
                    taxable_income_for_tax,
                    scenario_name,
                    filing_status=filing_status,
                    inflation_rate=inflation_rate,
                    years_from_base=years_from_base,
                    num_children=num_children,
                    wages_by_owner=wages_for_tax,
                    ca_income_adjustment=base_ca_adj + (hsa_deduction + employer_hsa_ca - taxable_ss) * nominal_factor,
                    return_breakdown=True,
                    state_override=active_state,
                    **tax_options,
                )
                glidepath_alloc = self.get_equity_allocation(primary_age)
                gross_taxable_base = max(
                    0.0,
                    annual_income
                    - investment_cash
                    + investment_ordinary
                    + investment_qualified
                    + max(0.0, investment_capital_gains)
                    + _roth_conversion_income
                    + event_ordinary
                    + max(0.0, event_capital_gains)
                    + withdrawal_ordinary
                    + max(0.0, withdrawal_cg),
                )
                effective_tax_rate = (taxes / gross_taxable_base) if gross_taxable_base > 0.0 else 0.0
                rmd_total = sum(year_rmds_by_account.values())
                projections.append({
                    "year": year,
                    "primary_age": primary_age,
                    "spouse_age": spouse_age,
                    "income": annual_income,
                    "income_by_source": {
                        **{k: v * adj_factor for k, v in income_data["by_source"].items()},
                        **({"Social Security": ss_income} if ss_income > 0 else {}),
                        **({"Cash investment distributions": investment_cash} if investment_cash > 0 else {}),
                    },
                    "expenses_by_category": expense_data["by_category"],
                    "expenses_by_id": dict(actual_by_expense),
                    "planned_expenses": planned_spending,
                    **annual_outcomes,
                    "spending_cut": spending_cut,
                    "spending_cut_fraction": spending_cut / planned_spending if planned_spending else 0.0,
                    "investment_income": investment_ordinary + investment_qualified + investment_capital_gains,
                    "investment_cash_income": investment_cash,
                    "investment_income_by_account": investment_by_account,
                    "investment_growth_by_account": investment_growth_by_account,
                    "qualified_dividends_nominal": inv_qual_nom,
                    "capital_gain_distributions_nominal": investment_capital_gains * nominal_factor,
                    "magi_nominal": magi,
                    "input_readiness": self.input_readiness,
                    "rule_assumptions": self.rules.describe_year(year, fallback_inflation=inflation_rate),
                    "contribution_deductions": dict(withdrawal_engine.last_contribution_deductions),
                    "employer_hsa_contributions": dict(employer_hsa_by_account),
                    "net_cash_flow": annual_income - annual_expenses - taxes + subsidy_used,
                    "account_balances": dict(balances),
                    "taxable_cash_opening": taxable_cash_opening,
                    "accessible_spending_balance": accessible_capacity if access_assessed else None,
                    "restricted_spending_balance": restricted_capacity if access_assessed else None,
                    "access_shortfall": access_shortfall if access_assessed else None,
                    "portfolio_depletion_shortfall": depletion_shortfall,
                    "withdrawals_by_account": {
                        aid: sum(w.amount for w in withdrawals if w.account_id == aid and w.tax_treatment != "rmd_reinvested")
                        for aid in balances
                    },
                    "rmd_total": rmd_total,
                    "rmd_by_account": year_rmds_by_account,
                    "roth_conversions_executed": _roth_conversion_income,
                    "roth_conversions_by_account": roth_conversions_by_account,
                    "irmaa_surcharge": irmaa_amount,
                    "irmaa_magi_lookback_nominal": magi_2yr_ago,
                    "effective_equity_pct": glidepath_alloc.equity_pct,
                    "roth_conversion_schedule": withdrawal_engine.access.schedule(),
                    "taxable_basis_nominal": {aid: value * nominal_factor for aid, value in cost_basis.basis_by_account.items()},
                    "mortgage_balances_nominal": dict(mortgage_balances),
                    "debt_balances_nominal": dict(debt_balances),
                    "hecm_loan_balances_nominal": dict(hecm_balances),
                    "active_state": active_state,
                    "ltc_expenses": ltc_total_expense,
                    "medicare_base_expenses": medicare_base_cost,
                    "inherited_rmd_total": (
                        sum(withdrawal_engine.last_inherited_rmds_by_account.values())
                        if (needed > 0.0 or rmd_possible)
                        else 0.0
                    ),
                    "contributions": dict(contribs) if not primary_retired or not spouse_retired else {},
                    "withdrawals": sum(w.amount for w in withdrawals if w.tax_treatment != "rmd_reinvested"),
                    "estate_value_before_tax": net_worth if snap.estate_event else None,
                    "net_worth_after_estate": net_worth - year_estate_tax if snap.estate_event else None,
                    "approximations": [],
                    "model_warnings": list(dict.fromkeys(run_warnings)),
                    "expenses": annual_expenses + funded_expenses,
                    "cash_expenses": annual_expenses,
                    "funded_expenses": funded_expenses,
                    "taxes": taxes,
                    "federal_tax": tax_bd["federal_tax"] / nominal_factor,
                    "federal_ordinary_tax": tax_bd["federal_ordinary"] / nominal_factor,
                    "federal_ltcg_tax": tax_bd["federal_ltcg"] / nominal_factor,
                    "amt_tax": tax_bd["amt"] / nominal_factor,
                    "niit_tax": tax_bd["niit"] / nominal_factor,
                    "child_tax_credit": tax_bd["child_tax_credit"] / nominal_factor,
                    "state_tax": tax_bd["state_tax"] / nominal_factor,
                    "payroll_tax": tax_bd["payroll_tax"] / nominal_factor,
                    "effective_tax_rate": effective_tax_rate,
                    "marginal_federal_rate": tax_bd["marginal_federal_rate"],
                    "ordinary_income_nominal": tax_ordinary_nominal,
                    "capital_gains_nominal": tax_cg_nominal,
                    "aca_subsidy": subsidy_used,
                    "aca_subsidy_estimate": aca_subsidy,
                    "net_worth": net_worth,
                    "total_assets": total_assets,
                    "total_liabilities": total_liabs,
                    "primary_alive": snap.primary_alive,
                    "spouse_alive": snap.spouse_alive,
                    "filing_status": snap.filing_status.value,
                    "survivor": snap.survivor,
                    "estate_tax": year_estate_tax,
                    "aca_family_size": snap.aca_family_size,
                    "medicare_adult_count": snap.medicare_adult_count,
                    "expense_ratio": survivor_expense_ratio,
                })

            if net_worth > peak_nw:
                peak_nw = net_worth

            liq_end = sum(balances[aid] for aid in liquid_portfolio_ids if balances[aid] > 0.0)
            if has_unalloc_cash and balances["_unallocated_cash"] > 0.0:
                liq_end += balances["_unallocated_cash"]
            if liq_end > portfolio_peak:
                portfolio_peak = liq_end

            if net_worth <= 0 and out_of_savings_year is None:
                out_of_savings_year = year

        final_hecm_liab = 0.0
        for rm in self.scenario.reverse_mortgages:
            hb = hecm_balances.get(rm.id, 0.0)
            if hb > 0.0:
                if rm.property_id and rm.property_id in balances:
                    hb = min(hb, max(0.0, balances[rm.property_id]) * nominal_factor)
                final_hecm_liab += hb / nominal_factor
        final_nw = (
            sum(balances.values())
            - (sum(b / nominal_factor for b in mortgage_balances.values() if b > 0) if mortgage_balances else 0.0)
            - (sum(b / nominal_factor for b in debt_balances.values() if b > 0) if debt_balances else 0.0)
            - final_hecm_liab
        )
        final_nw_after_estate = final_nw - total_estate_tax
        legacy_goal_adj = monetary_policy.adjust_for_inflation(self.scenario.legacy_goal, year)
        success = bool(final_nw_after_estate > legacy_goal_adj and out_of_savings_year is None)

        legacy_estate_tax = total_estate_tax
        estate_tax_timing = "annual_projection"
        if not snap.estate_event:
            estate_filing = FilingStatus.MFJ if self.scenario.spouse is not None and snap.first_death_year is None else FilingStatus.SINGLE
            legacy_estate_tax = monetary_policy.from_nominal_after_tax(
                tax_law_estate(monetary_policy.to_nominal_for_tax(final_nw, year), law, estate_filing), year
            )
            estate_tax_timing = "terminal_estimate"
        goal_outcomes = outcome_tracker.finish(final_nw - legacy_estate_tax, legacy_goal_adj)
        goal_outcomes.update({
            "base_year": self.start_year,
            "final_year": year,
            "monetary_convention": self.scenario.monetary_convention.value,
            "legacy_target_base_year": self.scenario.legacy_goal,
            "final_wealth_after_estate": final_nw - legacy_estate_tax,
            "estate_tax": legacy_estate_tax,
            "estate_tax_timing": estate_tax_timing,
        })
        return {
            "success": success,
            "outcomes": goal_outcomes,
            "model_warnings": list(dict.fromkeys(run_warnings)),
            "input_readiness": self.input_readiness,
            "years_with_spending_cuts": years_with_spending_cuts,
            "maximum_spending_cut_fraction": maximum_spending_cut_fraction,
            "final_net_worth": final_nw,
            "estate_value_before_tax": final_nw,
            "net_worth_after_estate": final_nw_after_estate,
            "final_net_worth_after_estate_tax": final_nw_after_estate,
            "estate_tax": total_estate_tax,
            "aca_subsidy": total_aca_subsidy,
            "aca_subsidy_estimate": total_aca_subsidy_estimate,
            "peak_net_worth": peak_nw,
            "lifetime_taxes": total_taxes,
            "lifetime_ss": total_ss,
            "lifetime_contributions": total_contributions,
            "out_of_savings_year": out_of_savings_year,
            "access_shortfall_year": access_shortfall_year if access_assessed else None,
            "portfolio_depletion_year": portfolio_depletion_year,
            "withdrawal_access_policy": self.scenario.withdrawal_access_policy,
            "death_age": stochastic_death_age,
            "net_worth_by_year": net_worth_by_year,
            **({"projections": projections} if projections is not None else {}),
        }

    # ------------------------------------------------------------------
    # Asset location suggestions
    # ------------------------------------------------------------------
    def suggest_asset_location(self, accounts: Optional[List[Account]] = None) -> Dict[str, str]:
        """Suggest which asset class should be held in each account for tax efficiency.

        This is a recommendation only — it does not move money or change
        account settings.  The mapping follows standard asset-location wisdom:

        * **Roth IRA / Roth 401(k)** → "equity" (highest growth, tax-free)
        * **Traditional IRA / 401(k)** → "bond" (ordinary income, avoid
          wasting tax-free growth space)
        * **Taxable brokerage** → "equity" (tax-efficient index funds / munis;
          here we still suggest equity since index funds are more tax-efficient
          than bonds in taxable)
        * **HSA** → "equity" (triple tax advantage)
        * **Everything else** → "mixed" (no strong recommendation)

        Args:
            accounts: List of Account objects to evaluate.  If None, uses
                all accounts in the current scenario.

        Returns:
            Dict mapping account_id to suggested asset_class string.
        """
        if accounts is None:
            accounts = list(self.accounts.values())

        suggestions: Dict[str, str] = {}
        for account in accounts:
            acct_type = account.account_type.lower()
            tax = account.tax_treatment.lower()

            # Roth accounts → equity (tax-free growth)
            if tax == "roth" or "roth" in acct_type:
                suggestions[account.id] = "equity"
            # HSA → equity (triple tax advantage)
            elif acct_type == "hsa":
                suggestions[account.id] = "equity"
            # Traditional / pre-tax retirement accounts → bonds
            # (withdrawing bonds from pre-tax accounts avoids wasting
            #  tax-free growth space on low-return assets)
            elif tax == "pre_tax" or acct_type in ("401k", "trad_ira", "trad_401k", "traditional_ira"):
                suggestions[account.id] = "bond"
            # Taxable brokerage → equity (tax-efficient index funds)
            elif tax == "taxable":
                suggestions[account.id] = "equity"
            # Everything else (checking, real estate, vehicles, etc.)
            else:
                suggestions[account.id] = "mixed"

        return suggestions

    # ------------------------------------------------------------------
    # Deterministic cash flow projection
    # ------------------------------------------------------------------
    def project_cash_flow(
        self,
        scenario_name: str = "mean",
        stress_level: Optional[float] = None,
        return_override_series: Optional[List[Dict[str, float]]] = None,
        stress_start_year: Optional[int] = None,
        stress_exclude_accounts: Optional[List[str]] = None,
    ) -> List[Dict]:
        """Generate year-by-year cash flow projection (deterministic).

        *stress_level* (0..1) cuts discretionary expenses by
        min_reduction × stress_level — same semantics as the MC path.
        """
        from .approximations import ApproximationTracker, AGGREGATE_BASIS_WARNING, DETERMINISTIC_RETURNS_WARNING
        tracker = ApproximationTracker()
        tracker.add(DETERMINISTIC_RETURNS_WARNING)
        if any(a.tax_treatment == "taxable" for a in self.accounts.values()):
            tracker.add(AGGREGATE_BASIS_WARNING)
        rows = self.run_single_simulation(
            scenario_name,
            return_volatility=0.0,
            collect_projections=True,
            stress_level=stress_level,
            return_override_series=return_override_series,
            stress_start_year=stress_start_year,
            stress_exclude_accounts=stress_exclude_accounts,
        )["projections"]
        for row in rows:
            row["approximations"] = [a.as_dict() for a in tracker.for_year(row["year"])]
        return rows
