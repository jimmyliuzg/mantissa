"""Social Security claiming strategy comparison using engine actuarial formulas."""
from __future__ import annotations

import copy
from dataclasses import replace
from typing import Any, Dict, List, Optional

from .engine import RetirementPlanner, ss_claiming_factor
from .household import survivor_snapshot
from .sim_integration import compute_survivor_ss_benefit
from .simulators import MonteCarloEngine


def _default_strategies(planner: RetirementPlanner) -> List[Dict[str, Any]]:
    ss = planner.scenario.social_security
    if planner.scenario.spouse is None:
        return [
            {"id": "current", "label": f"Current ({ss.primary_claiming_age:g})", "primary_age": ss.primary_claiming_age},
            {"id": "early_62", "label": "Early (62)", "primary_age": 62.0},
            {"id": "fra_67", "label": "FRA (67)", "primary_age": 67.0},
            {"id": "delay_70", "label": "Max Lifetime (70)", "primary_age": 70.0},
        ]
    p_hi = ss.primary_benefit_at_67 >= ss.spouse_benefit_at_67
    return [
        {
            "id": "current",
            "label": f"Current ({ss.primary_claiming_age:g} / {ss.spouse_claiming_age:g})",
            "primary_age": ss.primary_claiming_age,
            "spouse_age": ss.spouse_claiming_age,
        },
        {"id": "both_62", "label": "Both Early (62 / 62)", "primary_age": 62.0, "spouse_age": 62.0},
        {"id": "both_67", "label": "Both FRA (67 / 67)", "primary_age": 67.0, "spouse_age": 67.0},
        {
            "id": "split_70_62",
            "label": "Higher Delays (70 / 62)" if p_hi else "Higher Delays (62 / 70)",
            "primary_age": 70.0 if p_hi else 62.0,
            "spouse_age": 62.0 if p_hi else 70.0,
        },
        {"id": "both_70", "label": "Both Delay (70 / 70)", "primary_age": 70.0, "spouse_age": 70.0},
    ]


def _compute_initial_monthlies(
    p_pia: float,
    s_pia: float,
    p_age: float,
    s_age: float,
    topup_enabled: bool,
    has_spouse: bool,
) -> tuple[float, float, float]:
    p_monthly = p_pia * ss_claiming_factor(p_age)
    s_monthly = s_pia * ss_claiming_factor(s_age) if has_spouse else 0.0
    topup_monthly = 0.0
    if topup_enabled and has_spouse:
        if p_pia >= s_pia:
            higher_pia, lower_pia, lower_age = p_pia, s_pia, s_age
            lower_is_spouse = True
        else:
            higher_pia, lower_pia, lower_age = s_pia, p_pia, p_age
            lower_is_spouse = False
        if lower_pia < 0.5 * higher_pia:
            raw_excess = 0.5 * higher_pia - lower_pia
            months = round(max(62.0, min(70.0, float(lower_age))) * 12)
            eff_lower_age = months / 12.0
            if eff_lower_age < 67.0:
                months_early = round((67.0 - eff_lower_age) * 12)
                first_36 = min(36, months_early)
                beyond_36 = max(0, months_early - 36)
                spousal_factor = 1.0 - first_36 * (25.0 / 3600.0) - beyond_36 * (5.0 / 1200.0)
            else:
                spousal_factor = 1.0
            topup_monthly = raw_excess * spousal_factor
            if lower_is_spouse:
                s_monthly += topup_monthly
            else:
                p_monthly += topup_monthly
    return p_monthly, s_monthly, topup_monthly


def compare_ss_strategies(
    planner: RetirementPlanner,
    strategies: Optional[List[Dict[str, Any]]] = None,
    eval_sims: int = 250,
    method: str = "gaussian",
    seed: int = 42,
    spousal_topup: Optional[bool] = None,
    benefit_reduction_pct: Optional[float] = None,
    benefit_reduction_year: Optional[int] = None,
) -> Dict[str, Any]:
    """Compare Social Security claiming strategies using the Python engine."""
    base_ss = planner.scenario.social_security
    has_spouse = planner.scenario.spouse is not None
    strat_defs = strategies if strategies else _default_strategies(planner)

    p_death_year = planner.scenario.primary.birth_date.year + planner.scenario.primary.longevity_age
    s_death_year = (
        planner.scenario.spouse.birth_date.year + planner.scenario.spouse.longevity_age
        if planner.scenario.spouse is not None
        else p_death_year
    )
    max_year = max(p_death_year, s_death_year)

    results: List[Dict[str, Any]] = []
    for idx, strat in enumerate(strat_defs):
        p_age = float(strat.get("primary_age", base_ss.primary_claiming_age))
        s_age = float(strat.get("spouse_age", base_ss.spouse_claiming_age))
        eff_topup = bool(spousal_topup) if spousal_topup is not None else base_ss.spousal_topup_enabled
        eff_cut_pct = (
            float(benefit_reduction_pct)
            if benefit_reduction_pct is not None
            else base_ss.benefit_reduction_pct
        )
        eff_cut_year = (
            benefit_reduction_year
            if benefit_reduction_year is not None
            else base_ss.benefit_reduction_year
        )

        new_ss = replace(
            base_ss,
            primary_claiming_age=p_age,
            spouse_claiming_age=s_age,
            spousal_topup_enabled=eff_topup,
            benefit_reduction_pct=eff_cut_pct,
            benefit_reduction_year=eff_cut_year,
        )
        cand_scenario = replace(planner.scenario, social_security=new_ss)
        cand_planner = RetirementPlanner._from_loaded(
            cand_scenario,
            copy.deepcopy(planner.input_readiness),
            planner.stress_level,
        )

        p_init_m, s_init_m, topup_m = _compute_initial_monthlies(
            new_ss.primary_benefit_at_67,
            new_ss.spouse_benefit_at_67,
            p_age,
            s_age,
            eff_topup,
            has_spouse,
        )

        monthly_timeline: List[Dict[str, Any]] = []
        cumulative_timeline: List[Dict[str, Any]] = []
        cumulative_total = 0.0

        for year in range(cand_planner.start_year, max_year + 1):
            p_cur_age = year - cand_scenario.primary.birth_date.year
            s_cur_age = (
                year - cand_scenario.spouse.birth_date.year
                if cand_scenario.spouse is not None
                else None
            )
            snap = survivor_snapshot(
                year,
                cand_scenario.primary,
                cand_scenario.spouse,
                cand_scenario.dependents,
            )
            ss_p_full = cand_planner.calculate_social_security(year, cand_scenario.primary)
            ss_s_full = (
                cand_planner.calculate_social_security(year, cand_scenario.spouse)
                if cand_scenario.spouse is not None
                else 0.0
            )
            survivor_step_up = False
            if cand_scenario.spouse is not None and snap.primary_alive != snap.spouse_alive:
                surv_total = compute_survivor_ss_benefit(
                    ss_p_full, ss_s_full, snap.primary_alive, snap.spouse_alive
                )
                if snap.primary_alive:
                    p_annual = surv_total
                    s_annual = 0.0
                    survivor_step_up = surv_total > ss_p_full + 1e-6
                else:
                    p_annual = 0.0
                    s_annual = surv_total
                    survivor_step_up = surv_total > ss_s_full + 1e-6
            else:
                p_annual = ss_p_full if snap.primary_alive else 0.0
                s_annual = ss_s_full if (cand_scenario.spouse is not None and snap.spouse_alive) else 0.0

            cut_applied = bool(
                eff_cut_pct > 0.0 and (eff_cut_year is None or year >= eff_cut_year)
            )
            annual_total = p_annual + s_annual
            cumulative_total += annual_total

            monthly_timeline.append({
                "year": year,
                "primary_age": p_cur_age,
                "spouse_age": s_cur_age,
                "primary_monthly": round(p_annual / 12.0, 2),
                "spouse_monthly": round(s_annual / 12.0, 2),
                "total_monthly": round(annual_total / 12.0, 2),
                "survivor_step_up": survivor_step_up,
                "benefit_cut_applied": cut_applied,
            })
            cumulative_timeline.append({
                "year": year,
                "primary_age": p_cur_age,
                "cumulative_total": round(cumulative_total, 2),
            })

        success_rate: Optional[float] = None
        adjusted_rate: Optional[float] = None
        median_final_nw: Optional[float] = None
        median_taxes: Optional[float] = None
        if eval_sims and eval_sims > 0:
            mc = MonteCarloEngine(cand_planner).run(
                num_simulations=int(eval_sims),
                method=method,
                seed=int(seed),
            )
            success_rate = round(float(mc.get("success_rate", 0.0) or 0.0), 6)
            adjusted_rate = round(
                float((mc.get("outcomes") or {}).get("adjusted_spending_met_rate", success_rate) or 0.0),
                6,
            )
            median_final_nw = round(float(mc.get("median_final_nw", 0.0) or 0.0), 2)
            median_taxes = round(float(mc.get("median_taxes", 0.0) or 0.0), 2)

        sid = str(strat.get("id") or f"strat_{idx + 1}")
        label = str(strat.get("label") or f"Age {p_age:g}" + (f" / {s_age:g}" if has_spouse else ""))
        results.append({
            "id": sid,
            "label": label,
            "primary_age": p_age,
            "spouse_age": s_age if has_spouse else None,
            "primary_monthly": round(p_init_m, 2),
            "spouse_monthly": round(s_init_m, 2),
            "spousal_topup_monthly": round(topup_m, 2),
            "lifetime_real_total": round(cumulative_total, 2),
            "monthly_timeline": monthly_timeline,
            "cumulative_timeline": cumulative_timeline,
            "success_rate": success_rate,
            "adjusted_spending_met_rate": adjusted_rate,
            "median_final_nw": median_final_nw,
            "median_taxes": median_taxes,
        })

    # Compute break-even age of each strategy relative to the earliest-claiming strategy
    break_even_ages: Dict[str, Optional[int]] = {}
    if results:
        ref = min(results, key=lambda r: float(r["primary_age"]))
        ref_by_age = {pt["primary_age"]: pt["cumulative_total"] for pt in ref["cumulative_timeline"]}
        for r in results:
            if r["id"] == ref["id"]:
                break_even_ages[r["id"]] = None
                continue
            be_age = next(
                (
                    pt["primary_age"]
                    for pt in r["cumulative_timeline"]
                    if pt["primary_age"] >= r["primary_age"]
                    and pt["cumulative_total"] > ref_by_age.get(pt["primary_age"], 0.0) + 1e-6
                ),
                None,
            )
            break_even_ages[r["id"]] = be_age

    return {
        "strategies": results,
        "break_even_ages": break_even_ages,
    }
