"""Debt payoff strategy analyzer (Current vs Avalanche vs Snowball)."""
from __future__ import annotations

from dataclasses import dataclass
from datetime import date
from typing import Any, Dict, List, Optional

from .models import Debt, Mortgage


MAX_PAYOFF_MONTHS = 600


@dataclass
class _LoanState:
    id: str
    name: str
    balance: float
    interest_rate: float
    monthly_payment: float
    min_payment: float
    total_interest: float = 0.0
    total_paid: float = 0.0
    payoff_month: Optional[int] = None


def _build_loans(
    debts: List[Debt],
    mortgages: Optional[List[Mortgage]],
    include_mortgages: bool,
) -> List[_LoanState]:
    loans: List[_LoanState] = []
    for d in debts:
        bal = max(0.0, float(getattr(d, "balance", 0.0) or 0.0))
        rate = max(0.0, float(getattr(d, "interest_rate", 0.0) or 0.0))
        pmt = max(0.0, float(getattr(d, "monthly_payment", 0.0) or 0.0))
        raw_min = getattr(d, "minimum_payment", None)
        min_pmt = (
            max(0.0, float(raw_min))
            if raw_min is not None and float(raw_min) > 0.0
            else pmt
        )
        loans.append(
            _LoanState(
                id=str(d.id),
                name=str(getattr(d, "name", d.id) or d.id),
                balance=bal,
                interest_rate=rate,
                monthly_payment=pmt,
                min_payment=min_pmt,
                payoff_month=0 if bal <= 1e-6 else None,
            )
        )
    if include_mortgages and mortgages:
        for m in mortgages:
            bal = max(0.0, float(getattr(m, "balance", 0.0) or 0.0))
            rate = max(0.0, float(getattr(m, "interest_rate", 0.0) or 0.0))
            pmt = max(0.0, float(getattr(m, "monthly_payment", 0.0) or 0.0))
            loans.append(
                _LoanState(
                    id=str(m.id),
                    name=str(getattr(m, "name", m.id) or m.id),
                    balance=bal,
                    interest_rate=rate,
                    monthly_payment=pmt,
                    min_payment=pmt,
                    payoff_month=0 if bal <= 1e-6 else None,
                )
            )
    return loans


def _simulate_strategy(
    template_loans: List[_LoanState],
    strategy: str,
    extra_monthly: float,
    eff_start_year: int,
) -> tuple[Dict[str, Any], Dict[int, float]]:
    loans = [
        _LoanState(
            id=l.id,
            name=l.name,
            balance=l.balance,
            interest_rate=l.interest_rate,
            monthly_payment=l.monthly_payment,
            min_payment=l.min_payment,
            payoff_month=0 if l.balance <= 1e-6 else None,
        )
        for l in template_loans
    ]

    yearly_balances: Dict[int, float] = {
        0: round(sum(l.balance for l in loans), 2)
    }

    if not loans or all(l.balance <= 1e-6 for l in loans):
        return (
            {
                "months_to_payoff": 0,
                "payoff_year": eff_start_year if loans else None,
                "paid_off": True,
                "total_interest": 0.0,
                "total_paid": 0.0,
                "interest_saved_vs_current": 0.0,
                "months_saved_vs_current": 0,
                "per_debt_payoff": [
                    {
                        "id": l.id,
                        "name": l.name,
                        "months": 0,
                        "payoff_year": eff_start_year,
                        "total_interest": 0.0,
                        "paid_off": True,
                    }
                    for l in loans
                ],
            },
            yearly_balances,
        )

    total_budget = sum(l.monthly_payment for l in loans) + (
        max(0.0, extra_monthly) if strategy != "current" else 0.0
    )

    for month in range(1, MAX_PAYOFF_MONTHS + 1):
        active = [l for l in loans if l.balance > 1e-6]
        if not active:
            break

        # Accrue monthly interest
        dues: Dict[str, float] = {}
        for l in active:
            interest = l.balance * (l.interest_rate / 12.0)
            l.total_interest += interest
            dues[l.id] = l.balance + interest

        if strategy == "current":
            for l in active:
                due = dues[l.id]
                pmt = min(due, l.monthly_payment)
                l.total_paid += pmt
                l.balance = max(0.0, due - pmt)
                if l.balance <= 1e-6:
                    l.balance = 0.0
                    l.payoff_month = month
        else:
            # Pay minimum required on each active loan first
            remaining_budget = total_budget
            for l in active:
                due = dues[l.id]
                min_pmt = min(due, l.min_payment, remaining_budget)
                l.total_paid += min_pmt
                dues[l.id] = due - min_pmt
                remaining_budget = max(0.0, remaining_budget - min_pmt)

            # Direct extra/freed payment by deterministic priority order
            if strategy == "avalanche":
                ordered = sorted(
                    active,
                    key=lambda l: (-l.interest_rate, l.balance, l.id),
                )
            else:  # snowball
                ordered = sorted(
                    active,
                    key=lambda l: (l.balance, -l.interest_rate, l.id),
                )

            for l in ordered:
                if remaining_budget <= 1e-9:
                    break
                due_rem = dues[l.id]
                if due_rem <= 1e-9:
                    continue
                extra_pmt = min(due_rem, remaining_budget)
                l.total_paid += extra_pmt
                dues[l.id] = due_rem - extra_pmt
                remaining_budget = max(0.0, remaining_budget - extra_pmt)

            for l in active:
                l.balance = max(0.0, dues[l.id])
                if l.balance <= 1e-6:
                    l.balance = 0.0
                    l.payoff_month = month

        if month % 12 == 0 or all(l.balance <= 1e-6 for l in loans):
            yr_idx = (month + 11) // 12
            if month % 12 == 0:
                yearly_balances[yr_idx] = round(sum(l.balance for l in loans), 2)

        if all(l.balance <= 1e-6 for l in loans):
            break

    paid_off = all(l.balance <= 1e-6 for l in loans)
    months_to_payoff = (
        max((l.payoff_month or 0) for l in loans)
        if paid_off
        else MAX_PAYOFF_MONTHS
    )
    payoff_year = (
        eff_start_year + (months_to_payoff - 1) // 12
        if (paid_off and months_to_payoff > 0)
        else (eff_start_year if paid_off else None)
    )
    total_interest = round(sum(l.total_interest for l in loans), 2)
    total_paid = round(sum(l.total_paid for l in loans), 2)

    per_debt = [
        {
            "id": l.id,
            "name": l.name,
            "months": l.payoff_month if l.payoff_month is not None else MAX_PAYOFF_MONTHS,
            "payoff_year": (
                eff_start_year + (l.payoff_month - 1) // 12
                if (l.payoff_month is not None and l.payoff_month > 0)
                else (eff_start_year if l.payoff_month == 0 else None)
            ),
            "total_interest": round(l.total_interest, 2),
            "paid_off": l.payoff_month is not None,
        }
        for l in loans
    ]

    return (
        {
            "months_to_payoff": months_to_payoff,
            "payoff_year": payoff_year,
            "paid_off": paid_off,
            "total_interest": total_interest,
            "total_paid": total_paid,
            "interest_saved_vs_current": 0.0,
            "months_saved_vs_current": 0,
            "per_debt_payoff": per_debt,
        },
        yearly_balances,
    )


def debt_payoff_compare(
    debts: List[Debt],
    mortgages: Optional[List[Mortgage]] = None,
    extra_monthly: float = 0.0,
    include_mortgages: bool = False,
    start_year: Optional[int] = None,
) -> Dict[str, Any]:
    """Compare Current, Avalanche, and Snowball debt payoff strategies."""
    eff_start_year = int(start_year) if start_year is not None else date.today().year
    eff_extra = max(0.0, float(extra_monthly or 0.0))
    loans = _build_loans(debts or [], mortgages, include_mortgages)

    warnings: List[str] = []
    for l in loans:
        if l.balance <= 0.0:
            continue
        monthly_int = l.balance * (l.interest_rate / 12.0)
        if l.monthly_payment <= monthly_int + 1e-9:
            warnings.append(
                f"Loan '{l.name}' ({l.id}) is non-amortizing or negatively amortizing at current "
                f"payment (${l.monthly_payment:,.2f}/mo <= monthly interest ${monthly_int:,.2f}/mo)."
            )

    current_sum, current_yr = _simulate_strategy(loans, "current", 0.0, eff_start_year)
    avalanche_sum, avalanche_yr = _simulate_strategy(loans, "avalanche", eff_extra, eff_start_year)
    snowball_sum, snowball_yr = _simulate_strategy(loans, "snowball", eff_extra, eff_start_year)

    for strat_sum in (avalanche_sum, snowball_sum):
        strat_sum["interest_saved_vs_current"] = round(
            current_sum["total_interest"] - strat_sum["total_interest"], 2
        )
        strat_sum["months_saved_vs_current"] = (
            current_sum["months_to_payoff"] - strat_sum["months_to_payoff"]
        )

    if not current_sum["paid_off"]:
        msg = "Current payment schedule does not pay off all debt within 600 months (50 years)."
        if msg not in warnings:
            warnings.append(msg)

    max_yr_idx = max(
        max(current_yr.keys(), default=0),
        max(avalanche_yr.keys(), default=0),
        max(snowball_yr.keys(), default=0),
    )
    annual_balances: List[Dict[str, Any]] = []
    if loans:
        for yr_idx in range(max_yr_idx + 1):
            c_val = current_yr.get(yr_idx, 0.0 if yr_idx > 0 else round(sum(l.balance for l in loans), 2))
            a_val = avalanche_yr.get(yr_idx, 0.0 if yr_idx > 0 else round(sum(l.balance for l in loans), 2))
            s_val = snowball_yr.get(yr_idx, 0.0 if yr_idx > 0 else round(sum(l.balance for l in loans), 2))
            annual_balances.append({
                "year": eff_start_year + yr_idx,
                "current": c_val,
                "avalanche": a_val,
                "snowball": s_val,
            })

    return {
        "strategies": {
            "current": current_sum,
            "avalanche": avalanche_sum,
            "snowball": snowball_sum,
        },
        "annual_balances": annual_balances,
        "warnings": warnings,
    }
