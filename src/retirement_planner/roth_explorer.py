"""Roth conversion optimizer using the engine's RuleRegistry and tax calculator."""
from __future__ import annotations

import copy
from dataclasses import replace
from datetime import date
import math
from typing import Any, Dict, List, Optional, Tuple

from .engine import RetirementPlanner
from .models import MonetaryConvention, RothConversion, TaxableIncome
from .projection.withdrawals import _rmd_divisor
from .tax_law import FilingStatus


_SUPPORTED_OBJECTIVES = {
    "highest_estate",
    "lowest_taxes",
    "fill_bracket",
    "irmaa_limit",
}


def _clone_planner_with_conversions(
    planner: RetirementPlanner,
    conversions: List[RothConversion],
) -> RetirementPlanner:
    new_scenario = replace(planner.scenario, roth_conversions=list(conversions))
    return RetirementPlanner._from_loaded(
        new_scenario,
        copy.deepcopy(planner.input_readiness),
        planner.stress_level,
    )


def _rmd_start_age(birth_year: int) -> float:
    if birth_year >= 1960:
        return 75.0
    if birth_year >= 1951:
        return 73.0
    if birth_year >= 1949:
        return 72.0
    return 70.5


def _resolve_accounts(
    planner: RetirementPlanner,
    source_account: Optional[str],
    target_account: Optional[str],
) -> Tuple[Optional[str], Optional[str]]:
    accounts = planner.scenario.accounts
    pretax_candidates = [
        a for a in accounts
        if a.tax_treatment == "pre_tax" and a.account_type != "inherited_ira"
    ]
    roth_candidates = [
        a for a in accounts
        if a.tax_treatment == "roth" and a.account_type != "inherited_roth_ira"
    ]

    src_id: Optional[str] = None
    if source_account and source_account in planner.accounts:
        acc = planner.accounts[source_account]
        if acc.tax_treatment == "pre_tax" and acc.account_type != "inherited_ira":
            src_id = source_account
    if src_id is None and pretax_candidates:
        src_id = pretax_candidates[0].id

    tgt_id: Optional[str] = None
    src_owner = (
        (planner.accounts[src_id].owner or "primary").lower()
        if src_id and src_id in planner.accounts
        else "primary"
    )
    if target_account and target_account in planner.accounts:
        acc = planner.accounts[target_account]
        if acc.tax_treatment == "roth" and acc.account_type != "inherited_roth_ira":
            tgt_id = target_account
    if tgt_id is None and roth_candidates:
        same_owner = [
            a for a in roth_candidates if (a.owner or "primary").lower() == src_owner
        ]
        tgt_id = same_owner[0].id if same_owner else roth_candidates[0].id

    return src_id, tgt_id


def _decompose_ordinary_base(
    planner: RetirementPlanner,
    row: Dict[str, Any],
    nominal_factor: float,
) -> Tuple[float, float, float, float]:
    """Return (non_ss_ord_nom, ss_nom, cg_nom, qdiv_nom) consistent with row ordinary_income_nominal."""
    ord_nom = float(row.get("ordinary_income_nominal", 0.0) or 0.0)
    cg_nom = float(row.get("capital_gains_nominal", 0.0) or 0.0)
    qdiv_nom = float(row.get("qualified_dividends_nominal", 0.0) or 0.0)
    ss_active = float((row.get("income_by_source") or {}).get("Social Security", 0.0) or 0.0)
    ss_nom = ss_active * nominal_factor

    if ss_nom <= 0.0:
        return ord_nom, 0.0, cg_nom, qdiv_nom

    status = FilingStatus(row.get("filing_status", "mfj"))
    loss_limit = -1500.0 if status == FilingStatus.MFS else -3000.0
    # Solve non_ss_ord + calculate_ss_taxable(ss_nom, non_ss_ord + max(cg, loss_limit) + qdiv) == ord_nom
    cap_adj = max(cg_nom, loss_limit) + qdiv_nom
    lo = 0.0
    hi = max(0.0, ord_nom)
    for _ in range(36):
        mid = 0.5 * (lo + hi)
        est = mid + planner.calculate_ss_taxable(ss_nom, mid + cap_adj)
        if est < ord_nom:
            lo = mid
        else:
            hi = mid
    non_ss_ord_nom = 0.5 * (lo + hi)
    return non_ss_ord_nom, ss_nom, cg_nom, qdiv_nom


def _marginal_fed_and_state(
    planner: RetirementPlanner,
    year: int,
    ord_nom: float,
    cg_nom: float,
    qdiv_nom: float,
    status: FilingStatus,
    inflation_rate: float,
    active_state: str,
) -> Tuple[float, float]:
    base_inc = TaxableIncome(
        ordinary=ord_nom,
        capital_gains=cg_nom,
        qualified_dividends=qdiv_nom,
        total=ord_nom + cg_nom + qdiv_nom,
    )
    bd_base = planner.calculate_taxes(
        year,
        base_inc,
        filing_status=status,
        inflation_rate=inflation_rate,
        state_override=active_state,
        return_breakdown=True,
    )
    step = 1000.0
    step_inc = TaxableIncome(
        ordinary=ord_nom + step,
        capital_gains=cg_nom,
        qualified_dividends=qdiv_nom,
        total=ord_nom + step + cg_nom + qdiv_nom,
    )
    bd_step = planner.calculate_taxes(
        year,
        step_inc,
        filing_status=status,
        inflation_rate=inflation_rate,
        state_override=active_state,
        return_breakdown=True,
    )
    fed_rate = float(bd_base.get("marginal_federal_rate", 0.0) or 0.0)
    state_rate = max(
        0.0,
        (float(bd_step.get("state_tax", 0.0) or 0.0) - float(bd_base.get("state_tax", 0.0) or 0.0))
        / step,
    )
    return fed_rate, state_rate


def _solve_year_conversion_nominal(
    planner: RetirementPlanner,
    row: Dict[str, Any],
    mode: str,
    target_bracket: float,
    irmaa_tier: int,
    irmaa_buffer: float,
    max_conv_nom: float,
    nominal_factor: float,
    inflation_rate: float,
) -> Tuple[float, float, float, float, float]:
    """Compute (conv_nom, ord_nom_base, target_ceiling_nom, est_fed_rate, est_state_rate)."""
    year = int(row["year"])
    status = FilingStatus(row.get("filing_status", "mfj"))
    active_state = str(row.get("active_state") or planner.scenario.state).upper()
    law = planner.rules.law_for_year(year, fallback_inflation=inflation_rate)

    non_ss_ord_nom, ss_nom, cg_nom, qdiv_nom = _decompose_ordinary_base(
        planner, row, nominal_factor
    )
    ord_nom_base = float(row.get("ordinary_income_nominal", 0.0) or 0.0)
    magi_nom_base = float(row.get("magi_nominal", 0.0) or 0.0)
    cap_adj = max(cg_nom, -1500.0 if status == FilingStatus.MFS else -3000.0) + qdiv_nom

    def ord_with_conv(c_nom: float) -> float:
        if ss_nom <= 0.0:
            return ord_nom_base + c_nom
        taxable_ss = planner.calculate_ss_taxable(ss_nom, non_ss_ord_nom + cap_adj + c_nom)
        return non_ss_ord_nom + taxable_ss + c_nom

    def magi_with_conv(c_nom: float) -> float:
        if ss_nom <= 0.0:
            return magi_nom_base + c_nom
        return ord_with_conv(c_nom) + cap_adj

    if mode == "irmaa_limit":
        finite_tiers = [t for t in law.irmaa_part_b if math.isfinite(t.magi_threshold)]
        if not finite_tiers:
            return 0.0, ord_nom_base, 0.0, 0.0, 0.0
        idx = max(0, min(int(irmaa_tier) - 1, len(finite_tiers) - 1))
        threshold = float(finite_tiers[idx].magi_threshold)
        ceiling_nom = max(0.0, threshold - max(0.0, float(irmaa_buffer)))
        if magi_nom_base >= ceiling_nom or max_conv_nom <= 0.0:
            fed_r, st_r = _marginal_fed_and_state(
                planner, year, ord_nom_base, cg_nom, qdiv_nom, status, inflation_rate, active_state
            )
            return 0.0, ord_nom_base, ceiling_nom, fed_r, st_r
        lo, hi = 0.0, min(max_conv_nom, max(0.0, ceiling_nom - magi_nom_base) + 1.0)
        for _ in range(36):
            mid = 0.5 * (lo + hi)
            if magi_with_conv(mid) <= ceiling_nom:
                lo = mid
            else:
                hi = mid
        conv_nom = min(max_conv_nom, lo)
        final_ord = ord_with_conv(conv_nom)
        fed_r, st_r = _marginal_fed_and_state(
            planner, year, final_ord, cg_nom, qdiv_nom, status, inflation_rate, active_state
        )
        return conv_nom, ord_nom_base, ceiling_nom, fed_r, st_r

    # fill_bracket mode
    brackets = law.federal_brackets.get(status) or law.federal_brackets[FilingStatus.MFJ]
    std_ded = float(law.standard_deduction.get(status, law.standard_deduction[FilingStatus.MFJ]))
    matching = [b for b in brackets if b.rate <= target_bracket + 1e-6]
    chosen = max(matching, key=lambda b: b.rate) if matching else brackets[0]

    if math.isinf(chosen.upper):
        ceiling_nom = float("inf")
        conv_nom = max_conv_nom
        final_ord = ord_with_conv(conv_nom)
        fed_r, st_r = _marginal_fed_and_state(
            planner, year, final_ord, cg_nom, qdiv_nom, status, inflation_rate, active_state
        )
        return conv_nom, ord_nom_base, max_conv_nom + ord_nom_base, fed_r, st_r

    ceiling_nom = std_ded + float(chosen.upper)
    if ord_nom_base >= ceiling_nom or max_conv_nom <= 0.0:
        fed_r, st_r = _marginal_fed_and_state(
            planner, year, ord_nom_base, cg_nom, qdiv_nom, status, inflation_rate, active_state
        )
        return 0.0, ord_nom_base, ceiling_nom, fed_r, st_r

    def within_target(c_nom: float) -> bool:
        cand_ord = ord_with_conv(c_nom)
        if cand_ord > ceiling_nom + 1e-6:
            return False
        bd = planner.calculate_taxes(
            year,
            TaxableIncome(
                ordinary=cand_ord,
                capital_gains=cg_nom,
                qualified_dividends=qdiv_nom,
                total=cand_ord + cg_nom + qdiv_nom,
            ),
            filing_status=status,
            inflation_rate=inflation_rate,
            state_override=active_state,
            return_breakdown=True,
        )
        return float(bd.get("marginal_federal_rate", 0.0) or 0.0) <= chosen.rate + 1e-9

    lo, hi = 0.0, min(max_conv_nom, max(0.0, ceiling_nom - ord_nom_base) + 1.0)
    if not within_target(0.0):
        conv_nom = 0.0
    elif within_target(hi):
        conv_nom = hi
    else:
        for _ in range(36):
            mid = 0.5 * (lo + hi)
            if within_target(mid):
                lo = mid
            else:
                hi = mid
        conv_nom = lo

    conv_nom = max(0.0, min(max_conv_nom, conv_nom))
    final_ord = ord_with_conv(conv_nom)
    fed_r, st_r = _marginal_fed_and_state(
        planner, year, final_ord, cg_nom, qdiv_nom, status, inflation_rate, active_state
    )
    return conv_nom, ord_nom_base, ceiling_nom, fed_r, st_r


def _build_strategy_schedule(
    planner: RetirementPlanner,
    source_account: str,
    target_account: str,
    years: List[int],
    mode: str,
    target_bracket: float,
    irmaa_tier: int,
    irmaa_buffer: float,
    tax_source: str,
    max_annual_amount: float,
) -> Tuple[List[Dict[str, Any]], List[RothConversion]]:
    """Build sequential conversion schedule across *years* honoring remaining pre-tax balance and RMD reserve."""
    is_nom = planner.scenario.monetary_convention == MonetaryConvention.NOMINAL
    inflation_rate = planner.scenario.economic.get_rate("mean")["general_inflation"]
    src_acct = planner.accounts[source_account]
    src_owner = (src_acct.owner or "primary").lower()
    src_birth_year = (
        planner.scenario.spouse.birth_date.year
        if src_owner == "spouse" and planner.scenario.spouse is not None
        else planner.scenario.primary.birth_date.year
    )
    src_rmd_start_age = _rmd_start_age(src_birth_year)

    schedule: List[Dict[str, Any]] = []
    conversions: List[RothConversion] = []

    for y in years:
        curr_planner = _clone_planner_with_conversions(planner, conversions)
        curr_rows = curr_planner.project_cash_flow()
        row = next((r for r in curr_rows if r["year"] == y), None)
        if row is None:
            continue

        nominal_factor = 1.0 if is_nom else (1.0 + inflation_rate) ** (y - planner.start_year)
        # Available pre-tax balance at start/end of year before conversion:
        # Since no conversion is yet scheduled for year y in `curr_planner`,
        # approximate remaining convertible balance after any year-y RMD.
        bal_end = float((row.get("account_balances") or {}).get(source_account, 0.0) or 0.0)
        rmd_y = float((row.get("rmd_by_account") or {}).get(source_account, 0.0) or 0.0)
        src_age = y - src_birth_year
        rmd_reserve = 0.0
        if src_age >= src_rmd_start_age and bal_end > 0.0 and rmd_y <= 0.0:
            rmd_reserve = bal_end / _rmd_divisor(int(src_age))
        available_active = max(0.0, bal_end - rmd_reserve)
        if max_annual_amount > 0.0:
            available_active = min(available_active, max_annual_amount)
        max_conv_nom = available_active * nominal_factor

        conv_nom, ord_nom_base, ceiling_nom, fed_r, st_r = _solve_year_conversion_nominal(
            curr_planner,
            row,
            mode=mode,
            target_bracket=target_bracket,
            irmaa_tier=irmaa_tier,
            irmaa_buffer=irmaa_buffer,
            max_conv_nom=max_conv_nom,
            nominal_factor=nominal_factor,
            inflation_rate=inflation_rate,
        )
        conv_active = round(conv_nom / nominal_factor, 2) if nominal_factor > 0 else 0.0
        if conv_active < 1.0:
            conv_active = 0.0
        if max_annual_amount > 0.0:
            conv_active = min(conv_active, max_annual_amount)
        conv_active = min(conv_active, max(0.0, bal_end - rmd_reserve))

        withholding_rate = (
            round(max(0.0, min(0.45, fed_r + st_r)), 6)
            if tax_source == "pre_tax" and conv_active > 0.0
            else 0.0
        )

        if conv_active > 0.0:
            schedule.append({
                "year": y,
                "age": int(row["primary_age"]),
                "filing_status": str(row.get("filing_status", "mfj")),
                "projected_ordinary_nominal": round(ord_nom_base, 2),
                "target_ceiling_nominal": round(ceiling_nom, 2) if math.isfinite(ceiling_nom) else 0.0,
                "conversion_amount": round(conv_active, 2),
                "withholding_rate": withholding_rate,
                "estimated_marginal_rate": round(fed_r, 4),
            })
            conversions.append(
                RothConversion(
                    id=f"roth_opt_{y}",
                    name=f"Roth Conversion ({y})",
                    source_account=source_account,
                    target_account=target_account,
                    start_date=date(y, 1, 1),
                    end_date=date(y, 12, 31),
                    annual_amount=round(conv_active, 2),
                    withholding_rate=withholding_rate,
                )
            )

    return schedule, conversions


def _summarize_plan(
    planner: RetirementPlanner,
    conversions: List[RothConversion],
) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    p = _clone_planner_with_conversions(planner, conversions)
    sim = p.run_single_simulation(return_volatility=0.0, collect_projections=True)
    rows = sim.get("projections", [])
    return sim, rows


def optimize_roth_conversions(
    planner: RetirementPlanner,
    objective: str = "fill_bracket",
    target_bracket: float = 0.22,
    irmaa_tier: int = 1,
    irmaa_buffer: float = 1000.0,
    tax_source: str = "taxable",
    start_year: Optional[int] = None,
    end_year: Optional[int] = None,
    max_annual_amount: float = 0.0,
    source_account: Optional[str] = None,
    target_account: Optional[str] = None,
) -> Dict[str, Any]:
    """Optimize a multi-year Roth conversion schedule using the Python tax engine."""
    if objective not in _SUPPORTED_OBJECTIVES:
        raise ValueError(
            f"Unsupported objective '{objective}'; expected one of {sorted(_SUPPORTED_OBJECTIVES)}"
        )
    if tax_source not in {"taxable", "pre_tax"}:
        raise ValueError(f"Unsupported tax_source '{tax_source}'; expected 'taxable' or 'pre_tax'")

    base_sim, base_rows = _summarize_plan(planner, [])
    base_lifetime_taxes = float(base_sim.get("lifetime_taxes", 0.0) or 0.0)
    base_lifetime_irmaa = sum(float(r.get("irmaa_surcharge", 0.0) or 0.0) for r in base_rows)
    base_peak_rmd = max((float(r.get("rmd_total", 0.0) or 0.0) for r in base_rows), default=0.0)
    base_estate = float(
        base_sim.get("net_worth_after_estate")
        if base_sim.get("net_worth_after_estate") is not None
        else base_sim.get("final_net_worth", 0.0)
    )

    src_id, tgt_id = _resolve_accounts(planner, source_account, target_account)
    if not src_id or not tgt_id or not base_rows:
        return {
            "objective": objective,
            "tax_source": tax_source,
            "source_account": src_id,
            "target_account": tgt_id,
            "start_year": start_year,
            "end_year": end_year,
            "schedule": [],
            "roth_conversions": [],
            "annual_comparison": [],
            "summary": {
                "total_converted": 0.0,
                "active_years": 0,
                "lifetime_taxes_before": round(base_lifetime_taxes, 2),
                "lifetime_taxes_after": round(base_lifetime_taxes, 2),
                "lifetime_irmaa_before": round(base_lifetime_irmaa, 2),
                "lifetime_irmaa_after": round(base_lifetime_irmaa, 2),
                "peak_rmd_before": round(base_peak_rmd, 2),
                "peak_rmd_after": round(base_peak_rmd, 2),
                "estate_value_before": round(base_estate, 2),
                "estate_value_after": round(base_estate, 2),
            },
            "warning": "Roth conversion optimization requires at least one pre-tax account and one Roth account.",
        }

    first_row_year = int(base_rows[0]["year"])
    last_row_year = int(base_rows[-1]["year"])
    p_birth_year = planner.scenario.primary.birth_date.year
    p_rmd_year = p_birth_year + int(_rmd_start_age(p_birth_year))
    eff_start = (
        max(first_row_year, min(last_row_year, int(start_year)))
        if start_year is not None
        else max(first_row_year, min(last_row_year, planner.scenario.primary.retirement_date.year))
    )
    eff_end = (
        max(first_row_year, min(last_row_year, int(end_year)))
        if end_year is not None
        else max(eff_start, min(last_row_year, p_rmd_year - 1))
    )
    years = [int(r["year"]) for r in base_rows if eff_start <= int(r["year"]) <= eff_end]

    if not years:
        return {
            "objective": objective,
            "tax_source": tax_source,
            "source_account": src_id,
            "target_account": tgt_id,
            "start_year": eff_start,
            "end_year": eff_end,
            "schedule": [],
            "roth_conversions": [],
            "annual_comparison": [],
            "summary": {
                "total_converted": 0.0,
                "active_years": 0,
                "lifetime_taxes_before": round(base_lifetime_taxes, 2),
                "lifetime_taxes_after": round(base_lifetime_taxes, 2),
                "lifetime_irmaa_before": round(base_lifetime_irmaa, 2),
                "lifetime_irmaa_after": round(base_lifetime_irmaa, 2),
                "peak_rmd_before": round(base_peak_rmd, 2),
                "peak_rmd_after": round(base_peak_rmd, 2),
                "estate_value_before": round(base_estate, 2),
                "estate_value_after": round(base_estate, 2),
            },
            "warning": "Selected conversion window has no projection years.",
        }

    if objective in {"fill_bracket", "irmaa_limit"}:
        schedule, conversions = _build_strategy_schedule(
            planner,
            src_id,
            tgt_id,
            years,
            mode=objective,
            target_bracket=float(target_bracket),
            irmaa_tier=int(irmaa_tier),
            irmaa_buffer=float(irmaa_buffer),
            tax_source=tax_source,
            max_annual_amount=max(0.0, float(max_annual_amount or 0.0)),
        )
        opt_sim, opt_rows = _summarize_plan(planner, conversions)
    else:
        # Evaluate candidate grid: [none, fill_10, fill_12, fill_22, fill_24, fill_32, irmaa_limit]
        candidates: List[Tuple[List[Dict[str, Any]], List[RothConversion], Dict[str, Any], List[Dict[str, Any]]]] = [
            ([], [], base_sim, base_rows)
        ]
        grid: List[Tuple[str, float, int]] = [
            ("fill_bracket", 0.10, 1),
            ("fill_bracket", 0.12, 1),
            ("fill_bracket", 0.22, 1),
            ("fill_bracket", 0.24, 1),
            ("fill_bracket", 0.32, 1),
            ("irmaa_limit", 0.22, int(irmaa_tier)),
        ]
        for mode_i, brk_i, tier_i in grid:
            sched_i, convs_i = _build_strategy_schedule(
                planner,
                src_id,
                tgt_id,
                years,
                mode=mode_i,
                target_bracket=brk_i,
                irmaa_tier=tier_i,
                irmaa_buffer=float(irmaa_buffer),
                tax_source=tax_source,
                max_annual_amount=max(0.0, float(max_annual_amount or 0.0)),
            )
            sim_i, rows_i = _summarize_plan(planner, convs_i)
            candidates.append((sched_i, convs_i, sim_i, rows_i))

        if objective == "highest_estate":
            best = max(
                candidates,
                key=lambda item: float(
                    item[2].get("net_worth_after_estate")
                    if item[2].get("net_worth_after_estate") is not None
                    else item[2].get("final_net_worth", 0.0)
                ),
            )
        else:  # lowest_taxes
            best = min(
                candidates,
                key=lambda item: (
                    float(item[2].get("lifetime_taxes", 0.0) or 0.0)
                    + sum(float(r.get("irmaa_surcharge", 0.0) or 0.0) for r in item[3])
                ),
            )
        schedule, conversions, opt_sim, opt_rows = best

    pre_tax_ids = {a.id for a in planner.scenario.accounts if a.tax_treatment == "pre_tax"}
    roth_ids = {a.id for a in planner.scenario.accounts if a.tax_treatment == "roth"}

    annual_comparison = []
    for b_row, a_row in zip(base_rows, opt_rows):
        b_bal = b_row.get("account_balances") or {}
        a_bal = a_row.get("account_balances") or {}
        annual_comparison.append({
            "year": int(b_row["year"]),
            "primary_age": int(b_row["primary_age"]),
            "rmd_before": round(float(b_row.get("rmd_total", 0.0) or 0.0), 2),
            "rmd_after": round(float(a_row.get("rmd_total", 0.0) or 0.0), 2),
            "effective_tax_rate_before": round(float(b_row.get("effective_tax_rate", 0.0) or 0.0), 6),
            "effective_tax_rate_after": round(float(a_row.get("effective_tax_rate", 0.0) or 0.0), 6),
            "irmaa_before": round(float(b_row.get("irmaa_surcharge", 0.0) or 0.0), 2),
            "irmaa_after": round(float(a_row.get("irmaa_surcharge", 0.0) or 0.0), 2),
            "pre_tax_balance_before": round(sum(float(b_bal.get(aid, 0.0) or 0.0) for aid in pre_tax_ids), 2),
            "pre_tax_balance_after": round(sum(float(a_bal.get(aid, 0.0) or 0.0) for aid in pre_tax_ids), 2),
            "roth_balance_before": round(sum(float(b_bal.get(aid, 0.0) or 0.0) for aid in roth_ids), 2),
            "roth_balance_after": round(sum(float(a_bal.get(aid, 0.0) or 0.0) for aid in roth_ids), 2),
            "net_worth_before": round(float(b_row.get("net_worth", 0.0) or 0.0), 2),
            "net_worth_after": round(float(a_row.get("net_worth", 0.0) or 0.0), 2),
        })

    opt_lifetime_taxes = float(opt_sim.get("lifetime_taxes", 0.0) or 0.0)
    opt_lifetime_irmaa = sum(float(r.get("irmaa_surcharge", 0.0) or 0.0) for r in opt_rows)
    opt_peak_rmd = max((float(r.get("rmd_total", 0.0) or 0.0) for r in opt_rows), default=0.0)
    opt_estate = float(
        opt_sim.get("net_worth_after_estate")
        if opt_sim.get("net_worth_after_estate") is not None
        else opt_sim.get("final_net_worth", 0.0)
    )

    roth_conversion_dicts = [
        {
            "id": rc.id,
            "name": rc.name,
            "source_account": rc.source_account,
            "target_account": rc.target_account,
            "start_date": rc.start_date.isoformat(),
            "end_date": rc.end_date.isoformat(),
            "annual_amount": rc.annual_amount,
            **({"withholding_rate": rc.withholding_rate} if rc.withholding_rate > 0 else {}),
        }
        for rc in conversions
    ]

    return {
        "objective": objective,
        "tax_source": tax_source,
        "source_account": src_id,
        "target_account": tgt_id,
        "start_year": eff_start,
        "end_year": eff_end,
        "schedule": schedule,
        "roth_conversions": roth_conversion_dicts,
        "annual_comparison": annual_comparison,
        "summary": {
            "total_converted": round(sum(item["conversion_amount"] for item in schedule), 2),
            "active_years": len(schedule),
            "lifetime_taxes_before": round(base_lifetime_taxes, 2),
            "lifetime_taxes_after": round(opt_lifetime_taxes, 2),
            "lifetime_irmaa_before": round(base_lifetime_irmaa, 2),
            "lifetime_irmaa_after": round(opt_lifetime_irmaa, 2),
            "peak_rmd_before": round(base_peak_rmd, 2),
            "peak_rmd_after": round(opt_peak_rmd, 2),
            "estate_value_before": round(base_estate, 2),
            "estate_value_after": round(opt_estate, 2),
        },
    }
