"""Spending guardrails and safe monthly spending target analyzer."""
from __future__ import annotations

import copy
from dataclasses import replace
from datetime import date
from typing import Any, Dict, List, Optional

from .engine import RetirementPlanner
from .models import AgeEvent, Expense


def _liquid_portfolio_from_row(planner: RetirementPlanner, row: Dict[str, Any]) -> float:
    balances = row.get("account_balances") or {}
    return float(planner._liquid_portfolio(balances))


def _solve_safe_monthly_spending(
    planner: RetirementPlanner,
    ret_year: int,
    planned_annual_ret_spending: float,
    initial_portfolio: float,
) -> float:
    """Binary search deterministic sustainable monthly spending from retirement to longevity."""
    ret_age = ret_year - planner.scenario.primary.birth_date.year
    ret_expenses = [
        e for e in planner.scenario.expenses
        if not e.is_one_time and e.repeat_every_years is None
        and e.end_date.year >= ret_year and e.monthly_amount > 0
    ]

    def _succeeds_with_scale(scale: float) -> bool:
        new_expenses: List[Expense] = []
        new_age_events = list(planner.scenario.age_events)
        for e in planner.scenario.expenses:
            if e in ret_expenses:
                if e.start_date.year < ret_year:
                    # Preserve pre-retirement spending; apply scale from retirement onward
                    has_ret_event = any(
                        ae.expense_id == e.id and ae.trigger_age == ret_age
                        for ae in new_age_events
                    )
                    new_expenses.append(e)
                    if not has_ret_event:
                        new_age_events.append(
                            AgeEvent(
                                trigger_age=ret_age,
                                expense_id=e.id,
                                new_monthly_amount=e.monthly_amount * scale,
                                duration_years=-1,
                            )
                        )
                    else:
                        new_age_events = [
                            replace(ae, new_monthly_amount=(ae.new_monthly_amount or e.monthly_amount) * scale)
                            if (ae.expense_id == e.id and ae.trigger_age >= ret_age)
                            else ae
                            for ae in new_age_events
                        ]
                else:
                    new_expenses.append(replace(e, monthly_amount=e.monthly_amount * scale))
            elif e.start_date.year >= ret_year:
                new_expenses.append(
                    replace(
                        e,
                        monthly_amount=e.monthly_amount * scale,
                        one_time_amount=e.one_time_amount * scale,
                    )
                )
            else:
                new_expenses.append(e)

        cand_scenario = replace(
            planner.scenario,
            expenses=new_expenses,
            age_events=new_age_events,
        )
        cand_planner = RetirementPlanner._from_loaded(
            cand_scenario,
            copy.deepcopy(planner.input_readiness),
            planner.stress_level,
        )
        sim = cand_planner.run_single_simulation(return_volatility=0.0, collect_projections=False)
        return (
            sim.get("out_of_savings_year") is None
            and sim.get("portfolio_depletion_year") is None
            and float(sim.get("final_net_worth", 0.0) or 0.0) >= 0.0
        )

    if planned_annual_ret_spending > 0.0 and ret_expenses:
        lo, hi = 0.0, 2.0
        while hi < 16.0 and _succeeds_with_scale(hi):
            lo = hi
            hi *= 2.0
        for _ in range(20):
            mid = 0.5 * (lo + hi)
            if _succeeds_with_scale(mid):
                lo = mid
            else:
                hi = mid
        return (planned_annual_ret_spending * lo) / 12.0

    # Fallback when plan has 0 expenses: test adding a flat monthly retirement expense
    max_yr = max(ret_year, planner.scenario.primary.birth_date.year + planner.scenario.primary.longevity_age)
    max_monthly = max(1000.0, initial_portfolio / 12.0)

    def _succeeds_with_monthly(monthly_amt: float) -> bool:
        added = Expense(
            id="__guardrail_probe",
            name="Retirement Spending",
            monthly_amount=monthly_amt,
            start_date=date(ret_year, 1, 1),
            end_date=date(max_yr, 12, 31),
        )
        cand_scenario = replace(
            planner.scenario,
            expenses=list(planner.scenario.expenses) + [added],
        )
        cand_planner = RetirementPlanner._from_loaded(
            cand_scenario,
            copy.deepcopy(planner.input_readiness),
            planner.stress_level,
        )
        sim = cand_planner.run_single_simulation(return_volatility=0.0, collect_projections=False)
        return (
            sim.get("out_of_savings_year") is None
            and sim.get("portfolio_depletion_year") is None
            and float(sim.get("final_net_worth", 0.0) or 0.0) >= 0.0
        )

    lo, hi = 0.0, max_monthly
    for _ in range(20):
        mid = 0.5 * (lo + hi)
        if _succeeds_with_monthly(mid):
            lo = mid
        else:
            hi = mid
    return lo


def compute_spending_guardrails(
    planner: RetirementPlanner,
    floor_pct: Optional[float] = None,
    ceiling_pct: Optional[float] = None,
    target_success: float = 0.85,
) -> Dict[str, Any]:
    """Compute Guyton-Klinger spending guardrails and safe monthly spending target."""
    del target_success  # Deterministic cash-flow sustainability check
    eff_floor = float(
        floor_pct if floor_pct is not None else planner.scenario.guardrail_floor_pct
    )
    eff_ceiling = float(
        ceiling_pct if ceiling_pct is not None else planner.scenario.guardrail_ceiling_pct
    )

    sim = planner.run_single_simulation(return_volatility=0.0, collect_projections=True)
    rows = sim.get("projections", [])
    if not rows:
        return {
            "retirement_year": None,
            "initial_retirement_portfolio": 0.0,
            "planned_monthly_spending": 0.0,
            "safe_monthly_spending": 0.0,
            "initial_withdrawal_rate": 0.0,
            "average_withdrawal_rate": 0.0,
            "out_of_savings_year": None,
            "guardrail_floor_pct": eff_floor,
            "guardrail_ceiling_pct": eff_ceiling,
            "lower_guardrail": {
                "portfolio_threshold": 0.0,
                "monthly_spending": 0.0,
                "rule_text": "If savings drop to $0, reduce spending to $0/mo",
            },
            "upper_guardrail": {
                "portfolio_threshold": 0.0,
                "monthly_spending": 0.0,
                "rule_text": "If savings rise to $0, increase spending to $0/mo",
            },
            "annual_trajectory": [],
        }

    ret_year_cfg = planner.scenario.primary.retirement_date.year
    ret_idx = next((i for i, r in enumerate(rows) if int(r["year"]) >= ret_year_cfg), None)
    if ret_idx is None:
        ret_idx = len(rows) - 1
    ret_row = rows[ret_idx]
    eff_ret_year = int(ret_row["year"])

    if ret_idx > 0:
        p_ret = max(0.0, _liquid_portfolio_from_row(planner, rows[ret_idx - 1]))
    else:
        p_ret = max(0.0, float(planner._liquid_portfolio({a.id: a.balance for a in planner.scenario.accounts})))

    s_planned = float(ret_row.get("planned_expenses", ret_row.get("expenses", 0.0)) or 0.0)
    guaranteed_names = {"Social Security"} | {
        s.name for s in planner.scenario.income_streams if s.stream_type in {"pension", "annuity"}
    }
    income_by_source = ret_row.get("income_by_source") or {}
    guaranteed_income = sum(
        float(income_by_source.get(name, 0.0) or 0.0) for name in guaranteed_names
    )
    w_ret = max(0.0, s_planned - guaranteed_income)

    if p_ret <= 0.0:
        wr_base = 0.0
        lower_trigger = 0.0
        upper_trigger = 0.0
    elif w_ret <= 0.0:
        wr_base = 0.0
        lower_trigger = 0.80 * p_ret
        upper_trigger = 1.10 * p_ret
    else:
        wr_base = w_ret / p_ret
        lower_trigger = max(
            0.50 * p_ret,
            min(0.90 * p_ret, min(0.80 * p_ret, w_ret / max(wr_base * 1.20, 0.055))),
        )
        upper_trigger = min(
            1.50 * p_ret,
            max(1.05 * p_ret, max(1.10 * p_ret, w_ret / max(0.025, wr_base * 0.80))),
        )

    planned_monthly = s_planned / 12.0
    lower_monthly = (s_planned * eff_floor) / 12.0
    upper_monthly = (s_planned * eff_ceiling) / 12.0
    safe_monthly = _solve_safe_monthly_spending(planner, eff_ret_year, s_planned, p_ret)

    trajectory: List[Dict[str, Any]] = []
    for r in rows:
        port = max(0.0, _liquid_portfolio_from_row(planner, r))
        wd = max(0.0, float(r.get("withdrawals", 0.0) or 0.0))
        wr = (wd / port) if port > 0.0 else 0.0
        trajectory.append({
            "year": int(r["year"]),
            "primary_age": int(r["primary_age"]),
            "portfolio": round(port, 2),
            "withdrawals": round(wd, 2),
            "withdrawal_rate": round(wr, 6),
            "planned_spending": round(float(r.get("planned_expenses", r.get("expenses", 0.0)) or 0.0), 2),
            "lower_trigger_portfolio": round(lower_trigger, 2),
            "upper_trigger_portfolio": round(upper_trigger, 2),
        })

    ret_traj = [pt for pt in trajectory if pt["year"] >= eff_ret_year]
    avg_wr = (
        sum(pt["withdrawal_rate"] for pt in ret_traj) / len(ret_traj)
        if ret_traj
        else wr_base
    )

    return {
        "retirement_year": eff_ret_year,
        "initial_retirement_portfolio": round(p_ret, 2),
        "planned_monthly_spending": round(planned_monthly, 2),
        "safe_monthly_spending": round(safe_monthly, 2),
        "initial_withdrawal_rate": round(wr_base, 6),
        "average_withdrawal_rate": round(avg_wr, 6),
        "out_of_savings_year": sim.get("out_of_savings_year"),
        "guardrail_floor_pct": round(eff_floor, 4),
        "guardrail_ceiling_pct": round(eff_ceiling, 4),
        "lower_guardrail": {
            "portfolio_threshold": round(lower_trigger, 2),
            "monthly_spending": round(lower_monthly, 2),
            "rule_text": (
                f"If savings drop to ${lower_trigger:,.0f}, reduce spending to ${lower_monthly:,.0f}/mo"
            ),
        },
        "upper_guardrail": {
            "portfolio_threshold": round(upper_trigger, 2),
            "monthly_spending": round(upper_monthly, 2),
            "rule_text": (
                f"If savings rise to ${upper_trigger:,.0f}, increase spending to ${upper_monthly:,.0f}/mo"
            ),
        },
        "annual_trajectory": trajectory,
    }
