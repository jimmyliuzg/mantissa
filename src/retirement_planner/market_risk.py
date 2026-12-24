"""Market risk and sequence-of-returns stress test runner."""
from __future__ import annotations

from typing import Any, Dict, List, Optional

from .engine import RetirementPlanner
from .portfolio import STRESS_SCENARIOS
from .simulators import MonteCarloEngine


def _build_override_series(
    planner: RetirementPlanner,
    scenario_id: str,
    custom_downturn: Optional[Dict[str, Any]],
) -> tuple[str, List[Dict[str, float]]]:
    if scenario_id == "custom" or (scenario_id not in STRESS_SCENARIOS and custom_downturn is not None):
        cd = custom_downturn or {}
        drop_pct = max(0.0, min(0.95, float(cd.get("drop_pct", 0.35))))
        duration_years = max(1, int(cd.get("duration_years", 2)))
        recovery_years = max(0, int(cd.get("recovery_years", 3)))
        bond_return = float(cd.get("bond_return", 0.03))
        inf_rate = float(cd.get("inflation_rate", planner.scenario.economic.general_inflation))

        eq_down = (1.0 - drop_pct) ** (1.0 / duration_years) - 1.0
        series: List[Dict[str, float]] = [
            {"equity": eq_down, "bond": bond_return, "inflation": inf_rate}
            for _ in range(duration_years)
        ]
        if recovery_years > 0:
            eq_rec = min(0.40, (1.0 / max(0.05, 1.0 - drop_pct)) ** (1.0 / recovery_years) - 1.0)
            series.extend(
                {"equity": eq_rec, "bond": bond_return, "inflation": inf_rate}
                for _ in range(recovery_years)
            )
        return f"Custom Downturn (-{drop_pct * 100:.0f}% over {duration_years}y)", series

    if scenario_id not in STRESS_SCENARIOS:
        raise ValueError(
            f"Unknown stress scenario '{scenario_id}'; expected one of {sorted(STRESS_SCENARIOS)} or 'custom'"
        )
    sc = STRESS_SCENARIOS[scenario_id]
    series = [
        {"equity": float(eq), "bond": float(bd), "inflation": float(inf)}
        for eq, bd, inf in zip(sc.equity_returns, sc.bond_returns, sc.inflation_rates)
    ]
    return sc.name, series


def run_market_risk_stress(
    planner: RetirementPlanner,
    scenario_id: str = "early_retirement_crash",
    custom_downturn: Optional[Dict[str, Any]] = None,
    start_year: Optional[int] = None,
    exclude_accounts: Optional[List[str]] = None,
    simulations: int = 0,
    seed: int = 42,
    method: str = "gaussian",
) -> Dict[str, Any]:
    """Run deterministic (and optional MC) market crash stress test against baseline."""
    excluded = list(exclude_accounts or [])
    base_rows = planner.project_cash_flow()
    first_year = int(base_rows[0]["year"]) if base_rows else planner.start_year
    last_year = int(base_rows[-1]["year"]) if base_rows else planner.start_year

    if start_year is not None:
        eff_start_year = max(first_year, min(last_year, int(start_year)))
    else:
        ret_year = planner.scenario.primary.retirement_date.year
        eff_start_year = max(first_year, min(last_year, ret_year))

    scenario_name, series = _build_override_series(planner, scenario_id, custom_downturn)
    stress_rows = planner.project_cash_flow(
        return_override_series=series,
        stress_start_year=eff_start_year,
        stress_exclude_accounts=excluded,
    )

    trajectory: List[Dict[str, Any]] = []
    for b_row, s_row in zip(base_rows, stress_rows):
        shortfall = float(s_row.get("funding_shortfall", 0.0) or 0.0)
        trajectory.append({
            "year": int(b_row["year"]),
            "primary_age": int(b_row["primary_age"]),
            "baseline_nw": round(float(b_row.get("net_worth", 0.0) or 0.0), 2),
            "stressed_nw": round(float(s_row.get("net_worth", 0.0) or 0.0), 2),
            "baseline_income": round(float(b_row.get("income", 0.0) or 0.0), 2),
            "stressed_income": round(float(s_row.get("income", 0.0) or 0.0), 2),
            "baseline_spending": round(float(b_row.get("expenses", 0.0) or 0.0), 2),
            "stressed_spending": round(float(s_row.get("expenses", 0.0) or 0.0), 2),
            "shortfall": round(shortfall, 2),
        })

    baseline_final_nw = trajectory[-1]["baseline_nw"] if trajectory else 0.0
    stressed_final_nw = trajectory[-1]["stressed_nw"] if trajectory else 0.0
    final_nw_delta = round(stressed_final_nw - baseline_final_nw, 2)
    min_nw_delta = round(
        min((pt["stressed_nw"] - pt["baseline_nw"] for pt in trajectory), default=0.0),
        2,
    )
    first_shortfall_year = next(
        (pt["year"] for pt in trajectory if pt["shortfall"] > 1.0),
        None,
    )

    # Peak-to-trough drawdown from pre-crash net worth through stress window & horizon
    opening_nw = (
        sum(a.balance for a in planner.scenario.accounts)
        - sum(m.balance for m in planner.scenario.mortgages)
        - sum(d.balance for d in planner.scenario.debts)
    )
    running_peak = max(0.0, opening_nw)
    worst_dd = 0.0
    for pt in trajectory:
        if pt["year"] < eff_start_year:
            running_peak = max(running_peak, pt["stressed_nw"])
        else:
            running_peak = max(running_peak, pt["stressed_nw"])
            if running_peak > 0.0:
                dd = max(0.0, (running_peak - pt["stressed_nw"]) / running_peak)
                if dd > worst_dd:
                    worst_dd = dd

    # Recovery year: first year after crash begins where stressed_nw >= baseline_nw (or pre-crash peak if below baseline)
    gap_seen = False
    recovered_year: Optional[int] = None
    for pt in trajectory:
        if pt["year"] < eff_start_year:
            continue
        if pt["stressed_nw"] < pt["baseline_nw"] - 1.0:
            gap_seen = True
        elif gap_seen and pt["stressed_nw"] >= pt["baseline_nw"] - 1.0:
            recovered_year = pt["year"]
            break

    baseline_success_rate: Optional[float] = None
    stressed_success_rate: Optional[float] = None
    if simulations and simulations > 0:
        mc = MonteCarloEngine(planner)
        base_mc = mc.run(num_simulations=int(simulations), method=method, seed=int(seed))
        baseline_success_rate = round(float(base_mc.get("success_rate", 0.0) or 0.0), 6)

        prep = mc.prepare_run(num_simulations=int(simulations), method=method, seed=int(seed))
        shocks = prep["shocks"]
        hist_indices = prep["historical_start_indices"]
        death_ages = prep["death_ages"]
        ltc_events = prep["ltc_events"]
        stressed_runs = []
        for i in range(int(simulations)):
            kwargs: Dict[str, Any] = {
                "return_override_series": series,
                "stress_start_year": eff_start_year,
                "stress_exclude_accounts": excluded,
            }
            if death_ages is not None:
                kwargs["death_age_override"] = death_ages[i]
            if ltc_events is not None:
                kwargs["ltc_events_override"] = ltc_events[i]
            if method == "historical" and hist_indices is not None:
                seq = mc._get_return_sequence(hist_indices[i], num_years=100)
                res_i = planner.run_single_simulation(
                    "mean",
                    return_volatility=0.0,
                    historical_returns=seq,
                    **kwargs,
                )
            else:
                if shocks is not None:
                    kwargs["shocks"] = shocks[i]
                res_i = planner.run_single_simulation(
                    "mean",
                    return_volatility=0.15,
                    **kwargs,
                )
            stressed_runs.append(res_i)
        stressed_mc = mc.aggregate_results(
            stressed_runs,
            effective_seed=prep["effective_seed"],
            method=method,
            scenario="mean",
            num_simulations=int(simulations),
            stochastic=False,
            return_volatility=0.15,
            stress_level=planner.stress_level,
            historical_start_indices=hist_indices,
        )
        stressed_success_rate = round(float(stressed_mc.get("success_rate", 0.0) or 0.0), 6)

    return {
        "scenario_id": scenario_id,
        "scenario_name": scenario_name,
        "start_year": eff_start_year,
        "exclude_accounts": excluded,
        "trajectory": trajectory,
        "summary": {
            "final_nw_delta": final_nw_delta,
            "min_nw_delta": min_nw_delta,
            "first_shortfall_year": first_shortfall_year,
            "worst_year_drawdown_pct": round(worst_dd, 6),
            "recovered_year": recovered_year,
            "baseline_final_nw": baseline_final_nw,
            "stressed_final_nw": stressed_final_nw,
            "baseline_success_rate": baseline_success_rate,
            "stressed_success_rate": stressed_success_rate,
        },
    }
