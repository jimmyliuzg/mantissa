"""Exercise the browser's embedded Python against the actual native engine."""
import ast
import json
from pathlib import Path


def test_browser_result_preserves_model_warnings():
    source = (Path(__file__).resolve().parents[2] / "web/src/engine/pyodide.ts").read_text()
    code = source.split("const code = `", 1)[1].split("\n`;", 1)[0]
    config = {
        "start_year": 2026, "balance_date": "2026-10-01",
        "primary": {"name": "A", "birth_date": "1990-01-01",
                    "retirement_date": "2026-01-01", "longevity_age": 37},
        "accounts": [{"id": "brokerage", "name": "Brokerage", "type": "brokerage",
                      "tax_treatment": "taxable", "balance": 100_000}],
        "expenses": [],
    }
    namespace = {"MANTISSA_CONFIG": config, "MANTISSA_SIMS": 1,
                 "MANTISSA_METHOD": "gaussian", "MANTISSA_SEED": 42}
    program = ast.parse(code)
    # The last expression is the JSON returned by Pyodide.
    last = program.body.pop()
    exec(compile(program, "browser-adapter", "exec"), namespace)
    result = json.loads(eval(compile(ast.Expression(last.value), "browser-result", "eval"), namespace))
    messages = [w["message"] for w in result["warnings"]]
    assert any("cost_basis" in message for message in messages)
    assert any("Whole-year" in message for message in messages)
    assert any("Access policy" in message for message in messages)
    assert len(messages) == len(set(messages))
    assert all(w["severity"] == "warning" and w["year"] is None for w in result["warnings"])
    assert "accessFailureRate" in result["kpis"]
    assert "portfolioDepletionRate" in result["kpis"]
    assert all("accessShortfall" in row for row in result["cashFlow"])


def test_total_only_browser_result_does_not_imply_account_access_validation():
    source = (Path(__file__).resolve().parents[2] / "web/src/engine/pyodide.ts").read_text()
    code = source.split("const code = `", 1)[1].split("\n`;", 1)[0]
    config = json.loads((Path(__file__).parents[1] / "fixtures/wizard-contract.json").read_text())[0]['config']
    namespace = {"MANTISSA_CONFIG": config, "MANTISSA_SIMS": 1,
                 "MANTISSA_METHOD": "gaussian", "MANTISSA_SEED": 42}
    program = ast.parse(code)
    last = program.body.pop()
    exec(compile(program, "browser-adapter", "exec"), namespace)
    result = json.loads(eval(compile(ast.Expression(last.value), "browser-result", "eval"), namespace))
    assert result['kpis']['provisional'] is True
    assert result['kpis']['accessAssessed'] is False
    assert 'accessFailureRate' not in result['kpis']
    assert result['inputReadiness']['access_assessed'] is False
    assert result['kpis']['spendingCutFrequency'] == 0
    assert all(row['accessibleSpendingBalance'] is None for row in result['cashFlow'])


def test_browser_outcomes_match_native_engine_and_keep_unassessed_access_null():
    from retirement_planner import RetirementPlanner, MonteCarloEngine
    from tempfile import NamedTemporaryFile
    source = (Path(__file__).resolve().parents[2] / "web/src/engine/pyodide.ts").read_text()
    code = source.split("const code = `", 1)[1].split("\n`;", 1)[0]
    config={"start_year":2030,"primary":{"name":"Example","birth_date":"1990-01-01","retirement_date":"2030-01-01","longevity_age":40},
            "accounts":[{"id":"cash","name":"Cash","type":"checking","balance":100_000,"growth_rate":0}],
            "withdrawal_access_policy":"unrestricted","legacy_goal":200_000}
    namespace={"MANTISSA_CONFIG":config,"MANTISSA_SIMS":1,"MANTISSA_METHOD":"gaussian","MANTISSA_SEED":42}
    program=ast.parse(code);last=program.body.pop()
    exec(compile(program,"browser-adapter","exec"),namespace)
    browser=json.loads(eval(compile(ast.Expression(last.value),"browser-result","eval"),namespace))
    with NamedTemporaryFile(mode='w',suffix='.json') as f:
        json.dump(config,f);f.flush()
        planner=RetirementPlanner.from_config(f.name)
    native=MonteCarloEngine(planner).run(num_simulations=1,seed=42)
    assert browser['runMetadata'] == native['run_metadata']
    assert browser['runMetadata']['effective_seed'] == 42
    assert browser['runMetadata']['config_fingerprint'] == planner.config_fingerprint()
    assert browser['outcomes'] == native['outcomes']
    assert browser['outcomes']['planned_spending_met_rate'] == 1
    assert browser['outcomes']['legacy_target_met_rate'] == 0
    assert browser['outcomes']['account_access_met_rate'] is None
    assert browser['kpis']['accessAssessed'] is False
    assert browser['cashFlow'][0]['accountAccessMet'] is None
    assert browser['cashFlow'][0]['fundingShortfall'] == 0
    assert 'balancesByTreatment' in browser['cashFlow'][0]
    assert 'withdrawalsByTreatment' in browser['cashFlow'][0]
    assert 'contributionsByTreatment' in browser['cashFlow'][0]
    assert browser['cashFlow'][0]['balancesByTreatment']['taxable'] >= 0
    assert 'magiNominal' in browser['cashFlow'][0]
    assert 'withdrawals' in browser['cashFlow'][0]
    assert 'contributions' in browser['cashFlow'][0]


_SAMPLE_PLANS = [
    Path(__file__).resolve().parents[2] / "web/public/demo.json",
    Path(__file__).resolve().parents[2] / "web/public/samples/early-retirement-bridge.json",
    Path(__file__).resolve().parents[2] / "web/public/samples/already-retired.json",
]


def test_from_dict_and_from_json_match_from_config_across_sample_plans():
    import pytest
    from retirement_planner import RetirementPlanner, MonteCarloEngine

    for plan_path in _SAMPLE_PLANS:
        raw_json = plan_path.read_text(encoding="utf-8")
        config = json.loads(raw_json)

        from_cfg = RetirementPlanner.from_config(str(plan_path))
        from_dict = RetirementPlanner.from_dict(config)
        from_json = RetirementPlanner.from_json(raw_json)

        for candidate in (from_dict, from_json):
            assert candidate.input_readiness == from_cfg.input_readiness
            assert candidate.model_warnings == from_cfg.model_warnings
            assert candidate.stress_level == pytest.approx(from_cfg.stress_level)
            assert candidate.config_fingerprint() == from_cfg.config_fingerprint()
            assert candidate.project_cash_flow() == from_cfg.project_cash_flow()

            mc_cfg = MonteCarloEngine(from_cfg).run(10, seed=42)
            mc_cand = MonteCarloEngine(candidate).run(10, seed=42)
            # Compare all deterministic & statistical fields (exclude wall-clock timestamps if any).
            assert mc_cand["outcomes"] == mc_cfg["outcomes"]
            assert mc_cand["success_rate"] == mc_cfg["success_rate"]
            assert mc_cand["median_final_nw"] == mc_cfg["median_final_nw"]
            assert mc_cand["p10_final_nw"] == mc_cfg["p10_final_nw"]
            assert mc_cand["p90_final_nw"] == mc_cfg["p90_final_nw"]
            assert mc_cand["median_taxes"] == mc_cfg["median_taxes"]
            assert mc_cand["yearly_percentiles"] == mc_cfg["yearly_percentiles"]
            assert mc_cand["run_metadata"] == mc_cfg["run_metadata"]
            assert mc_cand["model_warnings"] == mc_cfg["model_warnings"]


def test_from_dict_and_from_json_error_handling():
    import pytest
    from retirement_planner import RetirementPlanner

    with pytest.raises(json.JSONDecodeError, match="Invalid JSON in config string"):
        RetirementPlanner.from_json("{not valid json")

    invalid_config = {"primary": {"name": "Broken"}}
    with pytest.raises(ValueError) as dict_exc:
        RetirementPlanner.from_dict(invalid_config)
    with pytest.raises(ValueError) as json_exc:
        RetirementPlanner.from_json(json.dumps(invalid_config))
    assert str(dict_exc.value) == str(json_exc.value)

