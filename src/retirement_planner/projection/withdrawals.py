"""Tax-efficient withdrawal engine, RMD table, and aggregate cost-basis tracker."""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date, datetime
from enum import Enum
from typing import Dict, List, Optional, Tuple

from ..access import AccessLedger, reaches_age
from ..contributions import ContributionPolicy, _NormalizedPolicyDict
from ..models import Account
from ..rules import RuleRegistry

# ---------------------------------------------------------------------------
# IRS Uniform Lifetime Table (Publication 590-B, Table III)
# Used for RMD calculations starting at age 73 (SECURE 2.0 Act).
# Key: age -> distribution period (divisor).
# Ages beyond the table use the last period minus 1 per year.
# ---------------------------------------------------------------------------
_UNIFIED_LIFETIME_TABLE: Dict[int, float] = {
    72: 27.4, 73: 26.5, 74: 25.5, 75: 24.6, 76: 23.7,
    77: 22.9, 78: 22.0, 79: 21.1, 80: 20.2, 81: 19.4,
    82: 18.5, 83: 17.7, 84: 16.8, 85: 16.0, 86: 15.2,
    87: 14.4, 88: 13.7, 89: 12.9, 90: 12.2, 91: 11.5,
    92: 10.8, 93: 10.1, 94: 9.5, 95: 8.9, 96: 8.4,
    97: 7.8, 98: 7.3, 99: 6.8, 100: 6.4, 101: 6.0,
    102: 5.6, 103: 5.2, 104: 4.9, 105: 4.6, 106: 4.3,
    107: 4.1, 108: 3.9, 109: 3.7, 110: 3.5, 111: 3.4,
    112: 3.3, 113: 3.1, 114: 3.0, 115: 2.9, 116: 2.8,
    117: 2.7, 118: 2.5, 119: 2.3, 120: 2.0,
}

RMD_START_AGE = 73  # SECURE 2.0 Act


def _rmd_divisor(age: int) -> float:
    """Return the IRS Uniform Lifetime Table divisor for *age*.

    For ages >= 120 that aren't in the table, use the last known
    divisor minus one per year beyond 120 (per IRS guidelines).
    """
    if age in _UNIFIED_LIFETIME_TABLE:
        return _UNIFIED_LIFETIME_TABLE[age]
    if age < RMD_START_AGE:
        return float("inf")
    last_divisor = _UNIFIED_LIFETIME_TABLE[max(_UNIFIED_LIFETIME_TABLE.keys())]
    years_past = age - max(_UNIFIED_LIFETIME_TABLE.keys())
    return max(last_divisor - years_past, 1.0)


class WithdrawalStrategy(Enum):
    """Withdrawal strategy options for stress scenarios."""

    fixed = "fixed"
    guardrails = "guardrails"
    floor_ceiling = "floor_ceiling"
    percent_of_portfolio = "percent_of_portfolio"
    dynamic = "dynamic"


@dataclass
class CostBasisTracker:
    """Tracks aggregate taxable-account basis.

    Core projections intentionally use aggregate basis, not synthetic shares.
    Values use the active convention. REAL-mode values are rebased annually
    so their nominal amount stays fixed; contributions establish new basis.
    Missing opening basis retains the market-value fallback with a warning.
    """

    basis_by_account: Dict[str, float] = field(default_factory=dict)

    def get_basis(self, account_id: str, default: float = 0.0) -> float:
        return self.basis_by_account.get(account_id, default)

    def set_basis(self, account_id: str, value: float):
        self.basis_by_account[account_id] = value

    def debit_basis(self, account_id: str, amount: float) -> float:
        """Reduce basis by *amount* (clamped to 0). Returns actual reduction."""
        current = self.basis_by_account.get(account_id, 0.0)
        reduction = min(current, amount)
        self.basis_by_account[account_id] = current - reduction
        return reduction


@dataclass
class WithdrawalResult:
    """Details of a single withdrawal from one account."""

    account_id: str
    account_type: str      # "pre_tax", "taxable", "roth"
    amount: float          # Gross withdrawal
    tax_treatment: str     # "ordinary", "capital_gains", "tax_free"
    taxable_amount: float  # Amount subject to tax (could be less than amount)
    capital_gain: float    # Realized capital gain from this withdrawal


class WithdrawalEngine:
    """Manages tax-efficient withdrawals from investment accounts.

    Withdrawal priority (when covering a shortfall):
      1. RMD from pre-tax accounts (age 73+, forced)
      2. Taxable brokerage accounts (favorable LTCG treatment)
      3. Pre-tax accounts (401k, traditional IRA)
      4. Roth accounts (last resort — tax-free but depletes runway)

    Each withdrawal returns a ``WithdrawalResult`` that records the
    tax treatment so the engine can build a ``TaxableIncome`` object.
    """

    def __init__(
        self,
        accounts: Dict[str, Account],
        cost_basis: CostBasisTracker,
        access_policy="unrestricted",
        birth_dates=None,
        start_year=None,
        contribution_policy=None,
        rule_registry=None,
        withdrawal_order_mode: str = "traditional",
        withdrawal_order: Optional[List[str]] = None,
        retirement_dates: Optional[Dict[str, date]] = None,
    ):
        self.accounts = accounts
        self.cost_basis = cost_basis
        self.access_policy = access_policy
        self.access_start_year = start_year or datetime.now().year
        self.birth_dates = birth_dates or {}
        self.retirement_dates = retirement_dates or {}
        self.active_owners = None
        self.withdrawal_order_mode = withdrawal_order_mode or "traditional"
        self.withdrawal_order = list(withdrawal_order or [])
        self.access = AccessLedger(accounts, start_year or datetime.now().year)
        self.nominal_factor = 1.0
        self.owner_map = {}
        self.owner_ages = {}
        self.sale_date = None
        self._withdrawals: List[WithdrawalResult] = []
        self.last_rmds_by_account: Dict[str, float] = {}
        self.last_inherited_rmds_by_account: Dict[str, float] = {}
        self.rmd_reference_balances = None
        self.rmd_year = None
        self.rules = rule_registry or RuleRegistry()
        self.contribution_policy = contribution_policy or {}
        self.contribution_filing_status = "single"
        self.contribution_inflation = 0.025
        self.employer_hsa_contributions = {}
        self.last_contribution_deductions = {}
        self.last_contribution_warnings = []
        self._eligible_contrib = sorted(
            (a for a in accounts.values() if a.contribution_priority > 0),
            key=lambda a: a.contribution_priority,
        )
        self._pretax_accounts = [
            (aid, a) for aid, a in accounts.items() if a.tax_treatment == "pre_tax"
        ]
        self._inherited_accounts = [
            (aid, a)
            for aid, a in accounts.items()
            if a.account_type in {"inherited_ira", "inherited_roth_ira"}
        ]
        self._liquid_taxable = [
            (aid, a)
            for aid, a in accounts.items()
            if a.liquid
            and a.tax_treatment == "taxable"
            and a.account_type not in {"hsa", "real_estate", "vehicle", "529"}
        ]
        self._liquid_pretax = [
            (aid, a)
            for aid, a in accounts.items()
            if a.liquid
            and a.tax_treatment == "pre_tax"
            and a.account_type not in {"real_estate", "vehicle", "529"}
        ]
        self._liquid_hsa = [
            (aid, a)
            for aid, a in accounts.items()
            if a.liquid and a.account_type == "hsa"
        ]
        self._liquid_roth = [
            (aid, a)
            for aid, a in accounts.items()
            if a.liquid
            and a.tax_treatment == "roth"
            and a.account_type not in {"real_estate", "vehicle", "529"}
        ]
        dest = next(
            (aid for aid, a in accounts.items() if a.tax_treatment == "taxable" and a.liquid),
            None,
        )
        if dest is None:
            dest = next(
                (aid for aid, a in accounts.items() if a.account_type == "checking" and a.liquid),
                None,
            )
        self._rmd_reinvest_dest = dest
        self._age_cache: Dict[tuple, bool] = {}
        self._policy_cache: Dict[tuple, ContributionPolicy] = {}
        self._cached_policy_obj = None
        self._cached_rules_obj = None

    @property
    def withdrawals(self) -> List[WithdrawalResult]:
        return list(self._withdrawals)

    def clear(self):
        """Reset withdrawals for a new year."""
        self._withdrawals = []
        self.last_rmds_by_account = {}
        self.last_inherited_rmds_by_account = {}

    @staticmethod
    def calculate_rmd(account_balance: float, age: int) -> float:
        """Calculate Required Minimum Distribution for a pre-tax account.

        RMDs begin at age 73 (SECURE 2.0 Act). Returns 0 if the
        account holder is under 73 or has a zero/negative balance.
        """
        if age < RMD_START_AGE or account_balance <= 0:
            return 0.0
        divisor = _rmd_divisor(age)
        return account_balance / divisor

    def calculate_withdrawal_needed(
        self,
        year: int,
        expenses: float,
        income: float,
        ss_income: float = 0.0,
    ) -> float:
        """How much must be withdrawn from accounts to cover the gap."""
        return max(0.0, expenses - income)

    def execute_withdrawals(
        self,
        needed: float,
        balances: Dict[str, float],
        year: int,
        primary_age: int,
        spouse_age: int,
        sale_date: Optional[date] = None,
        owner_map: Optional[Dict[str, str]] = None,
        access_date: Optional[date] = None,
        active_owners: Optional[set] = None,
    ) -> List[WithdrawalResult]:
        """Withdraw from accounts in tax-efficient order until *needed* is met.

        Returns a list of ``WithdrawalResult`` objects. Side-effects
        update *balances* and ``cost_basis`` in place.
        """
        self.clear()
        self.rmd_year = year
        remaining = needed
        self.owner_map = owner_map or {}
        self.owner_ages = {"primary": primary_age, "spouse": spouse_age}
        self.sale_date = access_date or sale_date or date(year, 1, 1)
        self.active_owners = active_owners

        # Step 1: Force RMDs from pre-tax accounts (age 73+) & inherited 10-yr distributions
        has_inherited = bool(self._inherited_accounts)
        if (self._pretax_accounts and (primary_age >= 70 or spouse_age >= 70)) or has_inherited:
            remaining = self._withdraw_rmds(
                balances, primary_age, spouse_age, remaining, owner_map
            )

        if remaining <= 0.0:
            return self._withdrawals

        mode = self.withdrawal_order_mode
        if mode == "custom":
            seen = set()
            for aid in self.withdrawal_order:
                if remaining <= 0.0:
                    break
                if aid in seen:
                    continue
                account = self.accounts.get(aid)
                if account is None:
                    continue
                if (
                    not account.liquid
                    or account.account_type in {"real_estate", "vehicle", "529"}
                    or getattr(account, "exclude_from_withdrawals", False)
                ):
                    continue
                seen.add(aid)
                remaining = self._withdraw_bucket(
                    balances, remaining, [(aid, account)], self._tax_treatment_for(account)
                )
            if remaining > 0.0:
                for bucket, tt in (
                    (self._liquid_taxable, "capital_gains"),
                    (self._liquid_pretax, "ordinary"),
                    (self._liquid_hsa, "ordinary"),
                    (self._liquid_roth, "tax_free"),
                ):
                    if remaining <= 0.0:
                        break
                    rem_bucket = [(aid, a) for aid, a in bucket if aid not in seen]
                    if rem_bucket:
                        remaining = self._withdraw_bucket(balances, remaining, rem_bucket, tt)
        elif mode == "proportional":
            avail_map: Dict[str, float] = {}
            for aid, account in self.accounts.items():
                if (
                    not account.liquid
                    or account.account_type in {"real_estate", "vehicle", "529"}
                    or getattr(account, "exclude_from_withdrawals", False)
                ):
                    continue
                bal = balances.get(aid, 0.0)
                if bal <= 0.0:
                    continue
                avail = self.available(account, bal)
                if avail > 0.0:
                    avail_map[aid] = avail
            total_avail = sum(avail_map.values())
            if total_avail > 0.0:
                if remaining >= total_avail:
                    draws = [(aid, avail) for aid, avail in avail_map.items()]
                else:
                    target = remaining
                    draws = [
                        (aid, min(avail, target * avail / total_avail))
                        for aid, avail in avail_map.items()
                    ]
                    residual = target - sum(d for _, d in draws)
                    if 1e-9 < residual < 0.01:
                        for idx in range(len(draws) - 1, -1, -1):
                            aid, d = draws[idx]
                            cap = avail_map[aid] - d
                            if cap > 0.0:
                                add = min(residual, cap)
                                draws[idx] = (aid, d + add)
                                residual -= add
                                if residual <= 1e-12:
                                    break
                for aid, draw in draws:
                    if draw <= 0.0:
                        continue
                    account = self.accounts[aid]
                    self._apply_single_withdrawal(
                        aid, account, balances, draw, self._tax_treatment_for(account)
                    )
                    remaining = max(0.0, remaining - draw)
        else:
            # Traditional: Taxable -> Pre-tax -> HSA -> Roth
            remaining = self._withdraw_bucket(
                balances, remaining, self._liquid_taxable, "capital_gains"
            )
            if remaining > 0.0:
                remaining = self._withdraw_bucket(
                    balances, remaining, self._liquid_pretax, "ordinary"
                )
                if remaining > 0.0:
                    remaining = self._withdraw_bucket(
                        balances, remaining, self._liquid_hsa, "ordinary"
                    )
                    if remaining > 0.0:
                        remaining = self._withdraw_bucket(
                            balances, remaining, self._liquid_roth, "tax_free"
                        )

        return self._withdrawals

    def _withdraw_rmds(
        self,
        balances: Dict[str, float],
        primary_age: int,
        spouse_age: int,
        remaining: float,
        owner_map: Optional[Dict[str, str]] = None,
    ) -> float:
        """Force RMDs from all pre-tax accounts, return remaining shortfall."""
        groups: Dict[tuple, List[Tuple[str, float]]] = {}
        for account_id, account in self._pretax_accounts:
            if account.account_type in {"inherited_ira", "inherited_roth_ira"}:
                continue
            balance = balances.get(account_id, 0.0)
            if balance <= 0:
                continue
            owner = (
                owner_map.get(account_id) if owner_map is not None else None
            ) or (account.owner or "primary").lower()
            owner_age = spouse_age if owner == "spouse" else primary_age
            birth_year = self.rmd_year - owner_age if self.rmd_year is not None else 1955
            rmd_age = (
                75
                if birth_year >= 1960
                else 73
                if birth_year >= 1951
                else 72
                if birth_year >= 1949
                else 70.5
            )
            if owner_age < rmd_age:
                continue
            group = "ira" if account.account_type in {"trad_ira", "traditional_ira"} else account_id
            reference = (
                self.rmd_reference_balances.get(account_id, balance)
                if self.rmd_reference_balances is not None
                else balance
            )
            groups.setdefault((owner, group), []).append((account_id, reference))

        rmds: Dict[str, float] = {}
        for (owner, _group), members in groups.items():
            age = spouse_age if owner == "spouse" else primary_age
            total_balance = sum(balance for _, balance in members)
            total_rmd = total_balance / _rmd_divisor(age)
            for aid, balance in members:
                if total_balance > 0 and total_rmd > 0:
                    rmds[aid] = total_rmd * balance / total_balance

        inherited_dists: List[Tuple[str, Account, float, str]] = []
        if self._inherited_accounts and self.rmd_year is not None:
            for aid, account in self._inherited_accounts:
                balance = balances.get(aid, 0.0)
                if balance <= 0:
                    continue
                start_yr = account.inherited_start_year or self.access_start_year
                if self.rmd_year >= start_yr:
                    end_yr = start_yr + 10
                    rem = max(1, end_yr - self.rmd_year + 1)
                    mandatory = balance if self.rmd_year >= end_yr else balance / rem
                    actual = min(mandatory, balance)
                    if actual > 0:
                        tt = "ordinary" if account.account_type == "inherited_ira" else "tax_free"
                        inherited_dists.append((aid, account, actual, tt))

        if not rmds and not inherited_dists:
            return remaining

        capped = {aid: min(rmd, balances.get(aid, 0.0)) for aid, rmd in rmds.items()}
        total_capped = sum(capped.values()) + sum(act for _, _, act, _ in inherited_dists)

        original_need = remaining
        for account_id, amount in capped.items():
            if amount <= 0:
                continue
            balance = balances[account_id]
            actual = min(amount, balance)
            gain = actual - self.cost_basis.debit_basis(account_id, actual)
            balances[account_id] = balance - actual
            self.last_rmds_by_account[account_id] = self.last_rmds_by_account.get(account_id, 0.0) + actual
            self._withdrawals.append(
                WithdrawalResult(
                    account_id=account_id,
                    account_type=self.accounts[account_id].account_type,
                    amount=actual,
                    tax_treatment="ordinary",
                    taxable_amount=actual,
                    capital_gain=max(0.0, gain),
                )
            )
            remaining = max(0.0, remaining - actual)

        for aid, account, actual, tt in inherited_dists:
            balance = balances[aid]
            actual = min(actual, balance)
            if actual <= 0:
                continue
            balances[aid] = balance - actual
            self.last_rmds_by_account[aid] = self.last_rmds_by_account.get(aid, 0.0) + actual
            self.last_inherited_rmds_by_account[aid] = self.last_inherited_rmds_by_account.get(aid, 0.0) + actual
            self._withdrawals.append(
                WithdrawalResult(
                    account_id=aid,
                    account_type=account.account_type,
                    amount=actual,
                    tax_treatment=tt,
                    taxable_amount=actual if tt == "ordinary" else 0.0,
                    capital_gain=0.0,
                )
            )
            remaining = max(0.0, remaining - actual)

        surplus = max(0.0, total_capped - original_need)
        if surplus > 0:
            destination = self._rmd_reinvest_dest
            if destination is not None:
                balances[destination] = balances.get(destination, 0.0) + surplus
                self.cost_basis.set_basis(
                    destination, self.cost_basis.get_basis(destination, 0.0) + surplus
                )
                self._withdrawals.append(
                    WithdrawalResult(
                        account_id=destination,
                        account_type=self.accounts[destination].account_type,
                        amount=surplus,
                        tax_treatment="rmd_reinvested",
                        taxable_amount=0.0,
                        capital_gain=0.0,
                    )
                )

        return remaining

    def _owner(self, account):
        return self.owner_map.get(account.id, (account.owner or "primary").lower())

    def _old_enough(self, account, age):
        owner = self._owner(account)
        birth = self.birth_dates.get(owner)
        if birth:
            key = (owner, age, self.sale_date)
            res = self._age_cache.get(key)
            if res is not None:
                return res
            res = reaches_age(birth, age, self.sale_date)
            self._age_cache[key] = res
            return res
        return self.owner_ages.get(owner, 0) >= age

    def _is_owner_retired(self, account) -> bool:
        owner = self._owner(account)
        if self.active_owners is not None:
            return owner not in self.active_owners
        ret_date = self.retirement_dates.get(owner)
        if ret_date is not None:
            check_date = date(self.rmd_year, 1, 1) if self.rmd_year is not None else self.sale_date
            if check_date is not None:
                return check_date >= ret_date
        return False

    @staticmethod
    def _tax_treatment_for(account: Account) -> str:
        if account.tax_treatment == "taxable":
            return "capital_gains"
        if account.tax_treatment == "roth":
            return "tax_free"
        return "ordinary"

    def available(self, account, balance):
        if not account.liquid or account.account_type in {"real_estate", "vehicle", "529"}:
            return 0.0
        if getattr(account, "exclude_from_withdrawals", False):
            return 0.0
        if account.account_type in {"inherited_ira", "inherited_roth_ira"}:
            return balance
        if account.account_type == "hsa":
            return (
                balance
                if self.access_policy == "penalty_free" and self._old_enough(account, 65)
                else 0.0
            )
        if self.access_policy == "unrestricted" or account.tax_treatment == "taxable":
            return balance
        if account.tax_treatment == "pre_tax":
            if getattr(account, "early_withdrawal_exempt", False):
                return balance
            if account.account_type == "457b" and self._is_owner_retired(account):
                return balance
            return balance if self._old_enough(account, 59.5) else 0.0
        if account.tax_treatment == "roth":
            if getattr(account, "early_withdrawal_exempt", False):
                return balance
            owner = self._owner(account)
            old = self._old_enough(account, 59.5)
            if account.account_type != "roth_ira":
                first = account.roth_first_contribution_year or self.access_start_year
                return balance if old and self.rmd_year >= first + 5 else 0.0
            if self.access.qualified(owner, self.rmd_year, old):
                return balance
            if account.account_type == "roth_ira":
                return min(
                    balance,
                    self.access.available_principal(owner, self.rmd_year, old) / self.nominal_factor,
                )
        return 0.0

    def _apply_single_withdrawal(
        self,
        account_id: str,
        account: Account,
        balances: Dict[str, float],
        withdraw: float,
        tax_treatment: str,
    ) -> None:
        balance = balances.get(account_id, 0.0)
        capital_gain = 0.0
        taxable_amount = 0.0
        if tax_treatment == "capital_gains" and balance > 0.0:
            basis_used = self.cost_basis.debit_basis(
                account_id, self.cost_basis.get_basis(account_id) * withdraw / balance
            )
            capital_gain = (
                0.0
                if account.account_type in {"checking", "cash", "savings", "money_market"}
                else withdraw - basis_used
            )
            taxable_amount = capital_gain
        elif tax_treatment == "ordinary":
            taxable_amount = withdraw

        if account.tax_treatment == "roth" and account.account_type == "roth_ira":
            self.access.consume(self._owner(account), withdraw * self.nominal_factor)
        balances[account_id] = balance - withdraw

        self._withdrawals.append(
            WithdrawalResult(
                account_id=account_id,
                account_type=account.account_type,
                amount=withdraw,
                tax_treatment=tax_treatment,
                taxable_amount=taxable_amount,
                capital_gain=capital_gain,
            )
        )

    def _withdraw_bucket(
        self,
        balances: Dict[str, float],
        remaining: float,
        bucket: List[Tuple[str, Account]],
        tax_treatment: str,
    ) -> float:
        """Withdraw from a pre-filtered bucket of liquid accounts until remaining is 0."""
        if remaining <= 0.0 or not bucket:
            return remaining
        cb = self.cost_basis
        wds = self._withdrawals
        for account_id, account in bucket:
            if remaining <= 0.0:
                break
            balance = balances.get(account_id, 0.0)
            if balance <= 0.0:
                continue

            avail = self.available(account, balance)
            withdraw = remaining if remaining < avail else avail
            if withdraw <= 0.0:
                continue

            capital_gain = 0.0
            taxable_amount = 0.0
            if tax_treatment == "capital_gains":
                basis_used = cb.debit_basis(
                    account_id, cb.get_basis(account_id) * withdraw / balance
                )
                capital_gain = (
                    0.0
                    if account.account_type in {"checking", "cash", "savings", "money_market"}
                    else withdraw - basis_used
                )
                taxable_amount = capital_gain
            elif tax_treatment == "ordinary":
                taxable_amount = withdraw

            if account.tax_treatment == "roth" and account.account_type == "roth_ira":
                self.access.consume(self._owner(account), withdraw * self.nominal_factor)
            balances[account_id] = balance - withdraw
            remaining = max(0.0, remaining - withdraw)

            wds.append(
                WithdrawalResult(
                    account_id=account_id,
                    account_type=account.account_type,
                    amount=withdraw,
                    tax_treatment=tax_treatment,
                    taxable_amount=taxable_amount,
                    capital_gain=capital_gain,
                )
            )
        return remaining

    def _withdraw_from_category(
        self,
        balances: Dict[str, float],
        remaining: float,
        category_filter,
        tax_treatment: str,
        sale_date: Optional[date] = None,
    ) -> float:
        """Withdraw from accounts matching *category_filter* until remaining is 0."""
        for account_id, account in self.accounts.items():
            if remaining <= 0:
                break
            if not category_filter(account):
                continue
            if (
                account.account_type == "real_estate"
                or account.account_type in {"vehicle", "529"}
                or not account.liquid
            ):
                continue
            balance = balances.get(account_id, 0.0)
            if balance <= 0:
                continue

            withdraw = min(remaining, self.available(account, balance))
            if withdraw <= 0:
                continue

            capital_gain = 0.0
            taxable_amount = 0.0
            if tax_treatment == "capital_gains":
                basis_used = self.cost_basis.debit_basis(
                    account_id, self.cost_basis.get_basis(account_id) * withdraw / balance
                )
                capital_gain = (
                    0.0
                    if account.account_type in {"checking", "cash", "savings", "money_market"}
                    else withdraw - basis_used
                )
                taxable_amount = capital_gain
            elif tax_treatment == "ordinary":
                taxable_amount = withdraw

            if account.tax_treatment == "roth" and account.account_type == "roth_ira":
                self.access.consume(self._owner(account), withdraw * self.nominal_factor)
            balances[account_id] = balance - withdraw
            remaining = max(0.0, remaining - withdraw)

            self._withdrawals.append(
                WithdrawalResult(
                    account_id=account_id,
                    account_type=account.account_type,
                    amount=withdraw,
                    tax_treatment=tax_treatment,
                    taxable_amount=taxable_amount,
                    capital_gain=capital_gain,
                )
            )
        return remaining

    def _get_contribution_policy(self) -> ContributionPolicy:
        if isinstance(self.contribution_policy, _NormalizedPolicyDict):
            if (
                self._cached_policy_obj is not self.contribution_policy
                or self._cached_rules_obj is not self.rules
            ):
                self._policy_cache.clear()
                self._cached_policy_obj = self.contribution_policy
                self._cached_rules_obj = self.rules
            cp_key = (self.contribution_filing_status, self.contribution_inflation)
            service = self._policy_cache.get(cp_key)
            if service is None:
                service = ContributionPolicy(
                    self.contribution_policy,
                    self.contribution_filing_status,
                    self.rules,
                    self.contribution_inflation,
                )
                self._policy_cache[cp_key] = service
            return service
        return ContributionPolicy(
            self.contribution_policy,
            self.contribution_filing_status,
            self.rules,
            self.contribution_inflation,
        )

    def contribute(
        self,
        balances: Dict[str, float],
        available_savings: float,
        year: Optional[int] = None,
        active_owners: Optional[set] = None,
        ages: Optional[dict] = None,
        wages_by_owner: Optional[dict] = None,
        monetary_factor: float = 1.0,
        magi_nominal: Optional[float] = None,
    ) -> Dict[str, float]:
        """Allocate employee cash under user caps and owner/year legal limits."""
        self.last_contribution_deductions = {}
        self.last_contribution_warnings = []
        if available_savings <= 0.0 or not self._eligible_contrib:
            return {}
        contributions = {}
        if monetary_factor <= 0:
            raise ValueError("monetary_factor must be positive")
        policy_year = year if year is not None else self.access_start_year
        service = self._get_contribution_policy()
        compensation = {
            owner: max(0.0, value * monetary_factor)
            for owner, value in (wages_by_owner or {}).items()
        }
        remaining = available_savings
        owner_deferrals, owner_457b_deferrals, ira_consumed, ira_consumed_by_type, hsa_consumed = {}, {}, {}, {}, {}
        for account in self._eligible_contrib:
            if remaining <= 0:
                break
            if (
                year is not None
                and account.contribution_end_date
                and date(year, 1, 1) >= account.contribution_end_date
            ):
                continue
            kind, owner = account.account_type, (account.owner or "primary").lower()
            is_457b = kind in {"457b", "roth_457b"}
            workplace = kind in {"401k", "trad_401k", "roth_401k", "403b", "roth_403b", "457b", "roth_457b"}
            if workplace and active_owners is not None and owner not in active_owners:
                continue
            cap = account.contribution_caps_by_year.get(year, account.annual_contribution_cap)
            if year in account.contribution_caps_by_year and cap == 0:
                continue
            employee = min(remaining, cap / monetary_factor) if cap > 0 else remaining
            if workplace and year is not None:
                limits = self.rules.contributions_for_year(policy_year, self.contribution_inflation)
                age = (ages or {}).get(owner, 0)
                legal = limits.elec_deferral_limit + (
                    limits.super_catch_up_60_63
                    if 60 <= age <= 63
                    else limits.catch_up_50_plus
                    if age >= 50
                    else 0
                )
                owner_limit = legal / monetary_factor
                deferral_bucket = owner_457b_deferrals if is_457b else owner_deferrals
                if wages_by_owner is not None:
                    total_workplace = owner_deferrals.get(owner, 0.0) + owner_457b_deferrals.get(owner, 0.0)
                    wage_rem = max(0.0, wages_by_owner.get(owner, 0.0) - total_workplace)
                    owner_limit = min(owner_limit, deferral_bucket.get(owner, 0.0) + wage_rem)
                employee = min(employee, max(0.0, owner_limit - deferral_bucket.get(owner, 0.0)))
                deferral_bucket[owner] = deferral_bucket.get(owner, 0.0) + employee
            decision = service.limit_for(
                kind,
                owner,
                policy_year,
                (ages or {}).get(owner, 0),
                magi_nominal=magi_nominal,
                compensation_by_owner_nominal=compensation,
                ira_contributed_by_owner_nominal=ira_consumed,
                ira_contributed_by_type_nominal=ira_consumed_by_type,
                hsa_contributed_by_owner_nominal=hsa_consumed,
                employer_hsa_contributions_nominal_by_owner=self.employer_hsa_contributions,
                ages_by_owner=ages or {},
            )
            if decision is not None:
                self.last_contribution_warnings.extend(decision.warnings)
                employee = min(employee, decision.allowed_additional_nominal / monetary_factor)
            if employee <= 0:
                continue
            if kind in {"trad_ira", "traditional_ira", "roth_ira"}:
                ira_consumed[owner] = ira_consumed.get(owner, 0.0) + employee * monetary_factor
                category = "roth_ira" if kind == "roth_ira" else "traditional_ira"
                owner_type_usage = ira_consumed_by_type.setdefault(category, {})
                owner_type_usage[owner] = owner_type_usage.get(owner, 0.0) + employee * monetary_factor
            if kind == "hsa":
                hsa_consumed[owner] = hsa_consumed.get(owner, 0.0) + employee * monetary_factor
            if decision is not None and decision.deductible_additional_nominal:
                self.last_contribution_deductions[account.id] = min(
                    employee, decision.deductible_additional_nominal / monetary_factor
                )
            remaining -= employee
            match = 0.0
            if account.employer_match > 0:
                matchable = (
                    min(employee, account.employer_match_limit)
                    if account.employer_match_limit > 0
                    else employee
                )
                match = matchable * account.employer_match
            total = employee + match
            balances[account.id] = balances.get(account.id, 0.0) + total
            contributions[account.id] = total
            if account.tax_treatment == "roth" and kind == "roth_ira":
                self.access.add_contribution(owner, employee * self.nominal_factor, policy_year)
            if account.tax_treatment == "taxable":
                self.cost_basis.set_basis(
                    account.id, self.cost_basis.get_basis(account.id, 0.0) + total
                )
        return contributions
