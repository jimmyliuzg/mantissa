"""Unified reverse goal solver wrapping ltc_solver with reproducible config patches."""
from __future__ import annotations

import copy
from dataclasses import replace
from datetime import date
from typing import Any, Dict, List, Optional

from .engine import RetirementPlanner
from .ltc_solver import (
    solve_retirement_age,
    solve_savings_rate,
    solve_spending,
)
from .models import AgeEvent, Expense, IncomeStream, Person
from .simulators import MonteCarloEngine


def _safe_date_year(d: date, new_year: int) -> date:
    try:
        return date(new_year, d.month, d.day)
    except ValueError:
        return date(new_year, d.month, 28)


def _person_to_dict(p: Person) -> Dict[str, Any]:
    return {
        "name": p.name,
        "birth_date": p.birth_date.isoformat(),
        "retirement_date": p.retirement_date.isoformat(),
        "longevity_age": p.longevity_age,
        "coverage_type": p.coverage_type,
    }


def _expense_to_dict(e: Expense) -> Dict[str, Any]:
    out: Dict[str, Any] = {
        "id": e.id,
        "name": e.name,
        "monthly_amount": e.monthly_amount,
        "start_date": e.start_date.isoformat(),
        "end_date": e.end_date.isoformat(),
        "growth_rate": e.growth_rate,
        "real_growth_rate": e.real_growth_rate,
        "is_one_time": e.is_one_time,
        "one_time_amount": e.one_time_amount,
        "category": e.category,
        "is_must_spend": e.is_must_spend,
        "min_reduction": e.min_reduction,
        "tax_deductible": e.tax_deductible,
        "funding_account": e.funding_account,
        "payment_kind": e.payment_kind,
        "hsa_qualified": e.hsa_qualified,
    }
    if e.one_time_date is not None:
        out["one_time_date"] = e.one_time_date.isoformat()
    if e.repeat_every_years is not None:
        out["repeat_every_years"] = e.repeat_every_years
    return out


def _age_event_to_dict(ae: AgeEvent) -> Dict[str, Any]:
    return {
        "trigger_age": ae.trigger_age,
        "expense_id": ae.expense_id,
        "new_monthly_amount": ae.new_monthly_amount,
        "duration_years": ae.duration_years,
    }


def _income_stream_to_dict(s: IncomeStream) -> Dict[str, Any]:
    out: Dict[str, Any] = {
        "id": s.id,
        "name": s.name,
        "owner": s.owner,
        "monthly_amount": s.monthly_amount,
        "start_date": s.start_date.isoformat(),
        "end_date": s.end_date.isoformat(),
        "growth_rate": s.growth_rate,
        "is_w2": s.is_w2,
        "is_passive": s.is_passive,
        "is_ss": s.is_ss,
        "goes_to_account": s.goes_to_account,
        "stream_type": s.stream_type,
        "survivor_benefit_pct": s.survivor_benefit_pct,
    }
    if s.base_salary is not None:
        out["base_salary"] = dict(s.base_salary)
    if s.bonus is not None:
        out["bonus"] = {
            "annual": s.bonus.annual,
            "growth_rate": s.bonus.growth_rate,
            "payment_month": s.bonus.payment_month,
        }
    if s.equity is not None:
        eq = s.equity
        eq_dict: Dict[str, Any] = {
            "ticker": eq.ticker,
            "current_price": eq.current_price,
            "price_source": eq.price_source,
            "sell_to_cover": eq.sell_to_cover,
            "is_taxable": eq.is_taxable,
            "goes_to_account": eq.goes_to_account,
            "grants": [
                {
                    "id": g.id,
                    "grant_date": g.grant_date.isoformat(),
                    "total_shares": g.total_shares,
                    "vesting_pattern": g.vesting_pattern,
                    "cliff_shares": g.cliff_shares,
                    "periodic_shares": g.periodic_shares,
                    "cliff_replaces_first_vest": g.cliff_replaces_first_vest,
                    "status": g.status,
                    **({"cliff_date": g.cliff_date.isoformat()} if g.cliff_date else {}),
                    **({"first_vest_date": g.first_vest_date.isoformat()} if g.first_vest_date else {}),
                }
                for g in eq.grants
            ],
        }
        if eq.end_date is not None:
            eq_dict["end_date"] = eq.end_date.isoformat()
        if eq.refreshers is not None:
            rp = eq.refreshers
            eq_dict["refreshers"] = {
                "annual_shares": rp.annual_shares,
                "grant_month": rp.grant_month,
                "vesting_pattern": rp.vesting_pattern,
                "vesting_delay_months": rp.vesting_delay_months,
                "start_year": rp.start_year,
                "end_year": rp.end_year,
                "growth_rate": rp.growth_rate,
            }
        out["equity"] = eq_dict
    return out


def _eval_mc(
    planner: RetirementPlanner,
    scenario_override: Any,
    simulations: int,
    method: str,
    seed: int,
) -> Dict[str, Any]:
    cand_planner = RetirementPlanner._from_loaded(
        scenario_override,
        copy.deepcopy(planner.input_readiness),
        planner.stress_level,
    )
    return MonteCarloEngine(cand_planner).run(
        num_simulations=int(simulations),
        method=method,
        seed=int(seed),
    )


def solve_plan_goal(
    planner: RetirementPlanner,
    lever: str = "spending",
    target_success: float = 0.90,
    simulations: int = 200,
    method: str = "gaussian",
    seed: int = 42,
) -> Dict[str, Any]:
    """Solve for spending, retirement age, or savings rate to hit *target_success*."""
    if lever not in {"spending", "retirement", "savings"}:
        raise ValueError(f"Unsupported lever '{lever}'; expected 'spending', 'retirement', or 'savings'")

    eff_target = max(0.05, min(0.99, float(target_success)))
    eff_sims = max(10, int(simulations))
    base_mc = MonteCarloEngine(planner).run(
        num_simulations=eff_sims,
        method=method,
        seed=int(seed),
    )
    baseline_success = float(base_mc.get("success_rate", 0.0) or 0.0)

    def _summary(mc_res: Dict[str, Any]) -> Dict[str, Any]:
        return {
            "success_rate": round(float(mc_res.get("success_rate", 0.0) or 0.0), 6),
            "median_final_nw": round(float(mc_res.get("median_final_nw", 0.0) or 0.0), 2),
            "p10_final_nw": round(float(mc_res.get("p10_final_nw", 0.0) or 0.0), 2),
            "p90_final_nw": round(float(mc_res.get("p90_final_nw", 0.0) or 0.0), 2),
            "median_taxes": round(float(mc_res.get("median_taxes", 0.0) or 0.0), 2),
        }

    # ------------------------------------------------------------------
    # Lever 1: Spending
    # ------------------------------------------------------------------
    if lever == "spending":
        base_annual = sum(
            (e.one_time_amount if e.is_one_time else e.monthly_amount * 12.0)
            for e in planner.scenario.expenses
        )
        if base_annual <= 0.0:
            return {
                "lever": lever,
                "lever_value": 0.0,
                "target_success_rate": eff_target,
                "actual_success_rate": round(baseline_success, 6),
                "converged": False,
                "iterations": 0,
                "message": "No modeled expenses to scale for spending solver.",
                "candidate_config_patch": {},
                "baseline_success_rate": round(baseline_success, 6),
                "candidate_summary": _summary(base_mc),
            }

        def _build_spending_scenario(annual_amount: float):
            scale = max(0.0, annual_amount / base_annual)
            new_exps = [
                replace(
                    e,
                    monthly_amount=round(e.monthly_amount * scale, 2),
                    one_time_amount=round(e.one_time_amount * scale, 2),
                )
                for e in planner.scenario.expenses
            ]
            new_aes = [
                replace(
                    ae,
                    new_monthly_amount=(
                        round(ae.new_monthly_amount * scale, 2)
                        if ae.new_monthly_amount is not None
                        else None
                    ),
                )
                for ae in planner.scenario.age_events
            ]
            return replace(planner.scenario, expenses=new_exps, age_events=new_aes)

        def _eval_spending(annual_amount: float) -> float:
            mc_res = _eval_mc(
                planner,
                _build_spending_scenario(annual_amount),
                eff_sims,
                method,
                seed,
            )
            return float(mc_res.get("success_rate", 0.0) or 0.0)

        min_spend = max(1_000.0, base_annual * 0.25)
        max_spend = max(min_spend + 10_000.0, base_annual * 2.5)
        sr = solve_spending(
            _eval_spending,
            target_success=eff_target,
            min_spending=min_spend,
            max_spending=max_spend,
            higher_is_better=False,
        )
        cand_scenario = _build_spending_scenario(sr.lever_value)
        cand_mc = _eval_mc(planner, cand_scenario, eff_sims, method, seed)
        actual_rate = float(cand_mc.get("success_rate", 0.0) or 0.0)
        patch: Dict[str, Any] = {
            "expenses": [_expense_to_dict(e) for e in cand_scenario.expenses],
        }
        if cand_scenario.age_events:
            patch["age_events"] = [_age_event_to_dict(ae) for ae in cand_scenario.age_events]

        lever_val = round(float(sr.lever_value), 2)
        converged = bool(sr.converged or abs(actual_rate - eff_target) <= 0.02)
        msg = (
            f"Target annual spending ${lever_val:,.0f}/yr (${lever_val / 12.0:,.0f}/mo) "
            f"achieves {actual_rate:.1%} success (target: {eff_target:.1%})"
            if converged
            else f"Best spending ${lever_val:,.0f}/yr → {actual_rate:.1%} success (target: {eff_target:.1%})"
        )
        return {
            "lever": lever,
            "lever_value": lever_val,
            "target_success_rate": eff_target,
            "actual_success_rate": round(actual_rate, 6),
            "converged": converged,
            "iterations": sr.iterations,
            "message": msg,
            "candidate_config_patch": patch,
            "baseline_success_rate": round(baseline_success, 6),
            "candidate_summary": _summary(cand_mc),
        }

    # ------------------------------------------------------------------
    # Lever 2: Retirement Age
    # ------------------------------------------------------------------
    if lever == "retirement":
        p = planner.scenario.primary
        birth_year = p.birth_date.year
        curr_age = p.retirement_date.year - birth_year
        min_age = max(30, planner.start_year - birth_year, curr_age - 15)
        max_age = min(80, max(min_age, p.longevity_age - 1))

        def _build_ret_scenario(age_val: int):
            clamped_age = max(min_age, min(max_age, int(age_val)))
            new_ret_date = _safe_date_year(p.retirement_date, birth_year + clamped_age)
            new_primary = replace(p, retirement_date=new_ret_date)
            new_streams = [
                replace(s, end_date=new_ret_date)
                if (
                    (s.owner or "primary").lower() == "primary"
                    and s.stream_type == "w2"
                    and s.is_w2
                    and s.end_date == p.retirement_date
                )
                else s
                for s in planner.scenario.income_streams
            ]
            return replace(planner.scenario, primary=new_primary, income_streams=new_streams)

        def _eval_ret_age(age_val: int) -> float:
            mc_res = _eval_mc(
                planner,
                _build_ret_scenario(age_val),
                eff_sims,
                method,
                seed,
            )
            return float(mc_res.get("success_rate", 0.0) or 0.0)

        sr = solve_retirement_age(
            _eval_ret_age,
            target_success=eff_target,
            min_age=min_age,
            max_age=max_age,
        )
        solved_age = max(min_age, min(max_age, int(round(sr.lever_value))))
        cand_scenario = _build_ret_scenario(solved_age)
        cand_mc = _eval_mc(planner, cand_scenario, eff_sims, method, seed)
        actual_rate = float(cand_mc.get("success_rate", 0.0) or 0.0)
        converged = bool(actual_rate >= eff_target - 0.02 and (sr.converged or actual_rate >= eff_target))
        patch = {
            "primary": _person_to_dict(cand_scenario.primary),
            "income_streams": [_income_stream_to_dict(s) for s in cand_scenario.income_streams],
        }
        msg = (
            f"Retiring at age {solved_age} ({cand_scenario.primary.retirement_date.year}) "
            f"achieves {actual_rate:.1%} success (target: {eff_target:.1%})"
            if converged
            else f"Best retirement age {solved_age} → {actual_rate:.1%} success (target: {eff_target:.1%})"
        )
        return {
            "lever": lever,
            "lever_value": float(solved_age),
            "target_success_rate": eff_target,
            "actual_success_rate": round(actual_rate, 6),
            "converged": converged,
            "iterations": sr.iterations,
            "message": msg,
            "candidate_config_patch": patch,
            "baseline_success_rate": round(baseline_success, 6),
            "candidate_summary": _summary(cand_mc),
        }

    # ------------------------------------------------------------------
    # Lever 3: Savings Rate
    # ------------------------------------------------------------------
    ret_year = planner.scenario.primary.retirement_date.year
    ret_age = ret_year - planner.scenario.primary.birth_date.year
    if planner.start_year >= ret_year:
        return {
            "lever": lever,
            "lever_value": 0.0,
            "target_success_rate": eff_target,
            "actual_success_rate": round(baseline_success, 6),
            "converged": False,
            "iterations": 0,
            "message": "Primary is already retired; pre-retirement savings rate cannot be increased.",
            "candidate_config_patch": {},
            "baseline_success_rate": round(baseline_success, 6),
            "candidate_summary": _summary(base_mc),
        }

    working_years = list(range(planner.start_year, ret_year))
    active_pre_ret_income = (
        sum(float(planner.calculate_annual_income(y)["total"]) for y in working_years)
        / len(working_years)
        if working_years
        else 0.0
    )
    if active_pre_ret_income <= 0.0:
        return {
            "lever": lever,
            "lever_value": 0.0,
            "target_success_rate": eff_target,
            "actual_success_rate": round(baseline_success, 6),
            "converged": False,
            "iterations": 0,
            "message": "No active pre-retirement income found to compute an extra savings rate.",
            "candidate_config_patch": {},
            "baseline_success_rate": round(baseline_success, 6),
            "candidate_summary": _summary(base_mc),
        }

    eligible_exps = [
        e for e in planner.scenario.expenses
        if not e.is_one_time
        and e.repeat_every_years is None
        and e.start_date.year < ret_year
        and e.monthly_amount > 0.0
    ]
    pre_ret_annual_expense = sum(e.monthly_amount * 12.0 for e in eligible_exps)

    def _build_savings_scenario(rate: float):
        clamped_rate = max(0.0, min(0.50, float(rate)))
        extra_annual_savings = clamped_rate * active_pre_ret_income
        if extra_annual_savings <= 0.0 or pre_ret_annual_expense <= 0.0:
            return planner.scenario

        factor = max(0.0, 1.0 - min(extra_annual_savings, pre_ret_annual_expense) / pre_ret_annual_expense)
        new_exps: List[Expense] = []
        new_aes = list(planner.scenario.age_events)
        existing_ret_ids = {
            ae.expense_id for ae in new_aes if ae.trigger_age == ret_age
        }
        for e in planner.scenario.expenses:
            if e in eligible_exps:
                new_exps.append(replace(e, monthly_amount=round(e.monthly_amount * factor, 2)))
                if e.end_date.year >= ret_year and e.id not in existing_ret_ids:
                    new_aes.append(
                        AgeEvent(
                            trigger_age=ret_age,
                            expense_id=e.id,
                            new_monthly_amount=e.monthly_amount,
                            duration_years=-1,
                        )
                    )
            else:
                new_exps.append(e)
        return replace(planner.scenario, expenses=new_exps, age_events=new_aes)

    if baseline_success >= eff_target:
        return {
            "lever": lever,
            "lever_value": 0.0,
            "target_success_rate": eff_target,
            "actual_success_rate": round(baseline_success, 6),
            "converged": True,
            "iterations": 1,
            "message": f"Current plan already achieves {baseline_success:.1%} success (0.0% extra savings needed).",
            "candidate_config_patch": {},
            "baseline_success_rate": round(baseline_success, 6),
            "candidate_summary": _summary(base_mc),
        }

    def _eval_savings(rate: float) -> float:
        mc_res = _eval_mc(
            planner,
            _build_savings_scenario(rate),
            eff_sims,
            method,
            seed,
        )
        return float(mc_res.get("success_rate", 0.0) or 0.0)

    sr = solve_savings_rate(
        _eval_savings,
        target_success=eff_target,
        min_rate=0.0,
        max_rate=0.50,
    )
    solved_rate = round(max(0.0, min(0.50, float(sr.lever_value))), 4)
    cand_scenario = _build_savings_scenario(solved_rate)
    cand_mc = _eval_mc(planner, cand_scenario, eff_sims, method, seed)
    actual_rate = float(cand_mc.get("success_rate", 0.0) or 0.0)
    converged = bool(sr.converged or actual_rate >= eff_target - 0.01)

    patch = {
        "expenses": [_expense_to_dict(e) for e in cand_scenario.expenses],
        "age_events": [_age_event_to_dict(ae) for ae in cand_scenario.age_events],
    }
    extra_annual = solved_rate * active_pre_ret_income
    msg = (
        f"Saving an extra {solved_rate:.1%} of pre-retirement income (${extra_annual:,.0f}/yr) "
        f"achieves {actual_rate:.1%} success (target: {eff_target:.1%})"
        if converged
        else f"Max tested extra savings rate {solved_rate:.1%} (${extra_annual:,.0f}/yr) → "
        f"{actual_rate:.1%} success (target: {eff_target:.1%})"
    )
    return {
        "lever": lever,
        "lever_value": solved_rate,
        "target_success_rate": eff_target,
        "actual_success_rate": round(actual_rate, 6),
        "converged": converged,
        "iterations": sr.iterations,
        "message": msg,
        "candidate_config_patch": patch,
        "baseline_success_rate": round(baseline_success, 6),
        "candidate_summary": _summary(cand_mc),
    }
