"""Phase 3A Monte Carlo sharding parity and worker-boundary regression tests.

Verifies that sharded execution (``prepare_run`` -> ``run_chunk`` ->
``aggregate_results``) achieves bit-for-bit parity with single-threaded
``MonteCarloEngine.run(...)`` across sample plans, return methods, stochastic
mortality modes, boundary seeds/chunkings, JSON worker-boundary round-trips,
and parameter validation checks.
"""
from __future__ import annotations

from datetime import date
import json
from pathlib import Path

import pytest

from retirement_planner import RetirementPlanner
from retirement_planner.models import (
    Account,
    EconomicAssumptions,
    Expense,
    Person,
    Scenario,
    SocialSecurity,
)
from retirement_planner.simulators import MAX_SAFE_SEED, MonteCarloEngine


REPO_ROOT = Path(__file__).resolve().parents[2]
SAMPLE_PLAN_PATHS = {
    "demo": REPO_ROOT / "web" / "public" / "demo.json",
    "early-retirement-bridge": REPO_ROOT / "web" / "public" / "samples" / "early-retirement-bridge.json",
    "already-retired": REPO_ROOT / "web" / "public" / "samples" / "already-retired.json",
}


def _load_sample_planner(plan_name: str) -> RetirementPlanner:
    return RetirementPlanner.from_config(str(SAMPLE_PLAN_PATHS[plan_name]))


def _to_json_shocks(shocks):
    if shocks is None:
        return None
    return [
        s.tolist() if hasattr(s, "tolist") else [[float(v) for v in row] for row in s]
        for s in shocks
    ]


def _run_sharded(
    engine: MonteCarloEngine,
    *,
    chunk_sizes: list[int],
    scenario: str = "mean",
    return_volatility: float = 0.15,
    method: str = "gaussian",
    seed: int | None = 42,
    stress_level: float = 0.0,
    stochastic: bool = False,
    json_round_trip: bool = False,
) -> dict:
    num_simulations = sum(chunk_sizes)
    prep = engine.prepare_run(
        num_simulations=num_simulations,
        scenario=scenario,
        return_volatility=return_volatility,
        method=method,
        seed=seed,
        stress_level=stress_level,
        stochastic=stochastic,
    )

    shocks = prep.get("shocks")
    historical_start_indices = prep.get("historical_start_indices") or []
    death_ages = prep.get("death_ages")
    effective_seed = prep["effective_seed"]

    if json_round_trip:
        if method == "gaussian" and return_volatility > 0:
            assert shocks is not None, "Expected prepare_run to return shocks for gaussian vol > 0"
        if shocks is not None:
            shocks = json.loads(json.dumps(_to_json_shocks(shocks)))
        historical_start_indices = json.loads(json.dumps(list(historical_start_indices)))
        if death_ages is not None:
            death_ages = json.loads(json.dumps(list(death_ages)))

    all_results: list[dict] = []
    offset = 0
    for count in chunk_sizes:
        end = offset + count
        shocks_chunk = shocks[offset:end] if shocks is not None else None
        hist_chunk = historical_start_indices[offset:end] if historical_start_indices else None
        death_chunk = death_ages[offset:end] if death_ages is not None else None

        chunk_results = engine.run_chunk(
            count,
            scenario=scenario,
            return_volatility=return_volatility,
            method=method,
            stress_level=stress_level,
            stochastic=stochastic,
            shocks_chunk=shocks_chunk,
            historical_start_indices=hist_chunk,
            death_ages=death_chunk,
        )
        if json_round_trip:
            chunk_results = json.loads(json.dumps(chunk_results))
            if chunk_results:
                nw_by_year = chunk_results[0].get("net_worth_by_year", {})
                assert all(isinstance(k, str) for k in nw_by_year), (
                    "Expected JSON round-trip to convert net_worth_by_year keys to str"
                )
        all_results.extend(chunk_results)
        offset = end

    return engine.aggregate_results(
        all_results,
        effective_seed=effective_seed,
        method=method,
        scenario=scenario,
        num_simulations=num_simulations,
        stochastic=stochastic,
        return_volatility=return_volatility,
        stress_level=stress_level,
        historical_start_indices=historical_start_indices,
    )


# ---------------------------------------------------------------------------
# 1. Sample-plan parity across Gaussian, Historical, and zero-volatility
# ---------------------------------------------------------------------------
MODE_CASES = [
    ("gaussian_det", "gaussian", 0.15, False, "mean", 0.0),
    ("gaussian_stoch", "gaussian", 0.15, True, "mean", 0.0),
    ("historical_det", "historical", 0.15, False, "mean", 0.0),
    ("historical_stoch", "historical", 0.15, True, "mean", 0.0),
    ("zero_vol_det", "gaussian", 0.0, False, "mean", 0.0),
    ("zero_vol_stoch", "gaussian", 0.0, True, "mean", 0.0),
    ("stressed_pessimistic", "gaussian", 0.15, True, "pessimistic", 0.35),
]


class TestSamplePlanShardingParity:
    @pytest.mark.parametrize("plan_name", list(SAMPLE_PLAN_PATHS))
    @pytest.mark.parametrize(
        "label,method,return_volatility,stochastic,scenario,stress_level",
        MODE_CASES,
        ids=[c[0] for c in MODE_CASES],
    )
    def test_sharded_matches_single_threaded_bit_for_bit(
        self,
        plan_name: str,
        label: str,
        method: str,
        return_volatility: float,
        stochastic: bool,
        scenario: str,
        stress_level: float,
    ):
        planner = _load_sample_planner(plan_name)
        engine = MonteCarloEngine(planner)

        baseline = engine.run(
            num_simulations=20,
            scenario=scenario,
            return_volatility=return_volatility,
            method=method,
            seed=42,
            stress_level=stress_level,
            stochastic=stochastic,
        )
        sharded = _run_sharded(
            engine,
            chunk_sizes=[7, 6, 5, 2],
            scenario=scenario,
            return_volatility=return_volatility,
            method=method,
            seed=42,
            stress_level=stress_level,
            stochastic=stochastic,
        )

        assert sharded == baseline


# ---------------------------------------------------------------------------
# 2. Boundary seeds and simulation / chunk counts
# ---------------------------------------------------------------------------
class TestBoundarySeedsAndChunks:
    @pytest.mark.parametrize("seed", [0, 42, MAX_SAFE_SEED])
    @pytest.mark.parametrize("method", ["gaussian", "historical"])
    @pytest.mark.parametrize("stochastic", [False, True])
    def test_boundary_seeds_parity(self, seed: int, method: str, stochastic: bool):
        planner = _load_sample_planner("demo")
        engine = MonteCarloEngine(planner)

        baseline = engine.run(
            num_simulations=12,
            method=method,
            seed=seed,
            stochastic=stochastic,
        )
        sharded = _run_sharded(
            engine,
            chunk_sizes=[5, 4, 3],
            method=method,
            seed=seed,
            stochastic=stochastic,
        )

        assert sharded["run_metadata"]["effective_seed"] == seed
        assert sharded == baseline

    @pytest.mark.parametrize(
        "chunk_sizes",
        [
            [1],
            [1, 1, 1],
            [2, 1],
            [7, 6, 5, 2],
            [1] * 10,
            [20],
        ],
        ids=[
            "single_sim_1",
            "sims_lt_workers_1_1_1",
            "uneven_3_2_1",
            "uneven_20_7_6_5_2",
            "all_unit_chunks_10",
            "single_chunk_20",
        ],
    )
    @pytest.mark.parametrize("stochastic", [False, True])
    def test_chunk_splitting_invariance(self, chunk_sizes: list[int], stochastic: bool):
        planner = _load_sample_planner("early-retirement-bridge")
        engine = MonteCarloEngine(planner)
        num_simulations = sum(chunk_sizes)

        baseline = engine.run(
            num_simulations=num_simulations,
            method="gaussian",
            seed=42,
            stochastic=stochastic,
        )
        sharded = _run_sharded(
            engine,
            chunk_sizes=chunk_sizes,
            method="gaussian",
            seed=42,
            stochastic=stochastic,
        )

        assert sharded == baseline

    def test_unseeded_prepare_run_replays_identical_to_run(self):
        planner = _load_sample_planner("already-retired")
        engine = MonteCarloEngine(planner)

        prep = engine.prepare_run(
            num_simulations=10,
            method="historical",
            seed=None,
            stochastic=True,
        )
        effective_seed = prep["effective_seed"]
        assert 0 <= effective_seed <= MAX_SAFE_SEED

        chunk_a = engine.run_chunk(
            4,
            method="historical",
            stochastic=True,
            historical_start_indices=prep["historical_start_indices"][:4],
            death_ages=prep["death_ages"][:4],
        )
        chunk_b = engine.run_chunk(
            6,
            method="historical",
            stochastic=True,
            historical_start_indices=prep["historical_start_indices"][4:],
            death_ages=prep["death_ages"][4:],
        )
        sharded = engine.aggregate_results(
            chunk_a + chunk_b,
            effective_seed=effective_seed,
            method="historical",
            scenario="mean",
            num_simulations=10,
            stochastic=True,
            return_volatility=0.15,
            stress_level=0.0,
            historical_start_indices=prep["historical_start_indices"],
        )
        baseline = engine.run(
            num_simulations=10,
            method="historical",
            seed=effective_seed,
            stochastic=True,
        )
        assert sharded == baseline


# ---------------------------------------------------------------------------
# 3. JSON round-trip simulation across worker boundary
# ---------------------------------------------------------------------------
class TestJsonWorkerBoundaryRoundTrip:
    @pytest.mark.parametrize("plan_name", list(SAMPLE_PLAN_PATHS))
    @pytest.mark.parametrize("method", ["gaussian", "historical"])
    @pytest.mark.parametrize("stochastic", [False, True])
    def test_json_round_trip_shocks_and_chunk_results_parity(
        self, plan_name: str, method: str, stochastic: bool
    ):
        planner = _load_sample_planner(plan_name)
        engine = MonteCarloEngine(planner)

        baseline = engine.run(
            num_simulations=20,
            method=method,
            seed=42,
            stochastic=stochastic,
        )
        sharded = _run_sharded(
            engine,
            chunk_sizes=[7, 6, 5, 2],
            method=method,
            seed=42,
            stochastic=stochastic,
            json_round_trip=True,
        )

        assert sharded == baseline
        yp_keys = list(sharded["yearly_percentiles"].keys())
        assert all(isinstance(k, int) for k in yp_keys)
        assert yp_keys == sorted(yp_keys)

    @pytest.mark.parametrize("stochastic", [False, True])
    def test_json_round_trip_two_and_three_digit_ages_sorted_numerically(self, stochastic: bool):
        """Ensure ages spanning <100 and >=100 (e.g. '36' vs '100') normalize to int keys."""
        scenario = Scenario(
            name="Centenarian Horizon",
            description="",
            start_year=2026,
            primary=Person("Primary", date(1990, 1, 1), date(2050, 1, 1), 105),
            spouse=None,
            economic=EconomicAssumptions(),
            accounts=[
                Account("brok", "Brokerage", "brokerage", "taxable", 1_500_000, cost_basis=1_000_000, equity_pct=0.7),
            ],
            income_streams=[],
            expenses=[
                Expense("living", "Living", monthly_amount=3_000, start_date=date(2026, 1, 1), end_date=date(2110, 12, 31), is_must_spend=True),
            ],
            mortgages=[],
            social_security=SocialSecurity(primary_benefit_at_67=2_000),
        )
        engine = MonteCarloEngine(RetirementPlanner(scenario))

        baseline = engine.run(
            num_simulations=15,
            method="gaussian",
            seed=4,
            stochastic=stochastic,
        )
        sharded = _run_sharded(
            engine,
            chunk_sizes=[6, 5, 4],
            method="gaussian",
            seed=4,
            stochastic=stochastic,
            json_round_trip=True,
        )

        assert sharded == baseline
        yp_keys = list(sharded["yearly_percentiles"].keys())
        assert any(age < 100 for age in yp_keys)
        assert any(age >= 100 for age in yp_keys)
        assert all(isinstance(k, int) for k in yp_keys)
        assert yp_keys == sorted(yp_keys)
        if stochastic:
            dist_ages = [row["age"] for row in sharded["mortality_distribution"]]
            assert all(isinstance(a, int) for a in dist_ages)
            assert dist_ages == sorted(dist_ages)

    def test_cross_chunk_model_warnings_deduplication_order_and_wrapper_hook(self):
        """run_chunk preserves planner.run_single_simulation hooks and warning order."""
        def make_wrapped_engine():
            planner = _load_sample_planner("already-retired")
            original = planner.run_single_simulation
            call_idx = 0

            def wrapped(*args, **kwargs):
                nonlocal call_idx
                res = original(*args, **kwargs)
                res["model_warnings"].append(f"sim-warning-{call_idx % 2}")
                if call_idx == 3:
                    res["model_warnings"].append("late-unique-warning")
                call_idx += 1
                return res

            planner.run_single_simulation = wrapped
            return MonteCarloEngine(planner)

        baseline = make_wrapped_engine().run(num_simulations=6, seed=42)
        sharded = _run_sharded(
            make_wrapped_engine(),
            chunk_sizes=[2, 2, 2],
            seed=42,
            json_round_trip=True,
        )
        assert sharded == baseline
        assert sharded["model_warnings"][-3:] == [
            "sim-warning-0",
            "sim-warning-1",
            "late-unique-warning",
        ]


# ---------------------------------------------------------------------------
# 4. Validation errors on prepare_run
# ---------------------------------------------------------------------------
class TestShardingValidationErrors:
    @pytest.mark.parametrize(
        "kwargs",
        [
            {"num_simulations": 0},
            {"num_simulations": -1},
            {"num_simulations": -100},
            {"num_simulations": True},
            {"num_simulations": 2.5},
            {"method": "invalid"},
            {"method": ""},
            {"method": 123},
            {"stress_level": -0.01},
            {"stress_level": 1.01},
            {"stress_level": float("nan")},
            {"stress_level": float("inf")},
            {"stress_level": True},
            {"scenario": "unknown"},
            {"return_volatility": -0.1},
            {"return_volatility": float("nan")},
            {"seed": -1},
            {"seed": MAX_SAFE_SEED + 1},
            {"seed": True},
            {"stochastic": "yes"},
        ],
    )
    def test_prepare_run_rejects_invalid_inputs(self, kwargs: dict):
        engine = MonteCarloEngine(_load_sample_planner("already-retired"))
        with pytest.raises(ValueError):
            engine.prepare_run(**kwargs)
