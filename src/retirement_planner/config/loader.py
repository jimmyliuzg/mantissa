"""Load and parse Mantissa JSON plan configurations into Scenario models."""
from __future__ import annotations

import json
import warnings
from datetime import date
from typing import Any, Dict, Tuple

from ..models import (
    ACCOUNT_TAX_DEFAULTS,
    Account,
    AgeEvent,
    Bonus,
    Debt,
    Dependent,
    EconomicAssumptions,
    EquityComp,
    Expense,
    GlidepathConfig,
    HousingEvent,
    IncomeStream,
    LTCConfig,
    MonetaryConvention,
    Mortgage,
    Person,
    RefresherPolicy,
    ReverseMortgage,
    RolloverEvent,
    RothConversion,
    RSUGrant,
    Scenario,
    SocialSecurity,
    Windfall,
)
from .readiness import resolve_inputs
from .validation import validate_config


def load_scenario_from_config(config_path: str) -> Tuple[Scenario, Dict[str, Any], float]:
    """Load, validate, and parse a JSON plan file into ``(scenario, readiness, stress_level)``."""
    try:
        with open(config_path) as f:
            config = json.load(f)
    except json.JSONDecodeError as e:
        raise json.JSONDecodeError(
            f"Invalid JSON in config file '{config_path}': {e.msg}",
            e.doc,
            e.pos,
        )

    return load_scenario_from_dict(config)


def load_scenario_from_dict(config: Dict[str, Any]) -> Tuple[Scenario, Dict[str, Any], float]:
    """Validate and parse an in-memory config dict into ``(scenario, readiness, stress_level)``."""
    validation = validate_config(config)
    validation.raise_for_errors()

    config, readiness = resolve_inputs(config)
    validate_config(config).raise_for_errors()

    primary_cfg = config["primary"]
    spouse_cfg = config.get("spouse")
    for who, pcfg in (("primary", primary_cfg), ("spouse", spouse_cfg or {})):
        if "social_security_benefit" in pcfg or "ss_claiming_age" in pcfg:
            warnings.warn(
                f"{who}.social_security_benefit / ss_claiming_age are "
                f"legacy fields not honored by the engine — configure "
                f"'social_security' (benefits at 67 + claiming age) "
                f"instead; the settings are ignored.",
                UserWarning,
            )

    primary = Person(
        name=primary_cfg["name"],
        birth_date=date.fromisoformat(primary_cfg["birth_date"]),
        retirement_date=date.fromisoformat(primary_cfg["retirement_date"]),
        longevity_age=primary_cfg.get("longevity_age", 90),
        coverage_type=primary_cfg.get("coverage_type", "auto"),
    )

    spouse = None
    if spouse_cfg:
        spouse = Person(
            name=spouse_cfg["name"],
            birth_date=date.fromisoformat(spouse_cfg["birth_date"]),
            retirement_date=date.fromisoformat(spouse_cfg["retirement_date"]),
            longevity_age=spouse_cfg.get("longevity_age", 90),
            coverage_type=spouse_cfg.get("coverage_type", "auto"),
        )

    # Parse accounts
    accounts = []
    for acc_config in config.get("accounts", []):
        for dead in ("growth_rate_optimistic", "growth_rate_pessimistic"):
            if dead in acc_config:
                warnings.warn(
                    f"account '{acc_config.get('id')}': '{dead}' is not "
                    f"honored by the engine (use 'economic' rates or "
                    f"'equity_pct'); the setting is ignored.",
                    UserWarning,
                )
        accounts.append(
            Account(
                id=acc_config["id"],
                name=acc_config["name"],
                account_type=acc_config["type"],
                tax_treatment=acc_config.get(
                    "tax_treatment", ACCOUNT_TAX_DEFAULTS.get(acc_config["type"], "taxable")
                ),
                balance=acc_config["balance"],
                growth_rate=acc_config.get("growth_rate"),
                monthly_contribution=acc_config.get("monthly_contribution", 0.0),
                employer_match=acc_config.get("employer_match", 0.0),
                employer_match_limit=acc_config.get("employer_match_limit", 0.0),
                contribution_priority=acc_config.get("contribution_priority", 0),
                annual_contribution_cap=acc_config.get("annual_contribution_cap", 0.0),
                expense_ratio=acc_config.get("expense_ratio", 0.0),
                equity_pct=acc_config.get("equity_pct"),
                owner=acc_config.get("owner", "primary"),
                asset_class=acc_config.get("asset_class"),
                cost_basis=acc_config.get("cost_basis"),
                roth_contribution_basis=acc_config.get("roth_contribution_basis", 0.0),
                roth_conversion_basis=acc_config.get("roth_conversion_basis", []),
                roth_first_contribution_year=acc_config.get("roth_first_contribution_year"),
                contribution_caps_by_year={
                    int(k): v for k, v in acc_config.get("contribution_caps_by_year", {}).items()
                },
                contribution_end_date=(
                    date.fromisoformat(acc_config["contribution_end_date"])
                    if acc_config.get("contribution_end_date")
                    else None
                ),
                return_volatility=acc_config.get("return_volatility"),
                interest_yield=acc_config.get("interest_yield", 0.0),
                capital_gain_yield=acc_config.get("capital_gain_yield", 0.0),
                dividend_yield=acc_config.get("dividend_yield", 0.0),
                qualified_dividend_share=acc_config.get("qualified_dividend_share", 0.0),
                reinvest_distributions=acc_config.get("reinvest_distributions", True),
                is_depreciating=acc_config.get("is_depreciating", acc_config["type"] == "vehicle"),
                liquid=acc_config.get("liquid", acc_config["type"] != "business"),
                exclude_from_withdrawals=acc_config.get("exclude_from_withdrawals", False),
                early_withdrawal_exempt=acc_config.get("early_withdrawal_exempt", False),
                turnover_pct=acc_config.get("turnover_pct", 0.0),
                inherited_start_year=acc_config.get("inherited_start_year"),
                holdings=acc_config.get("holdings", []),
            )
        )

    # Resolve savings allocation priorities
    savings_order = config.get("savings_order", [])
    raw_accounts = {a["id"]: a for a in config.get("accounts", [])}
    accounts_by_id = {a.id: a for a in accounts}
    for position, acc_id in enumerate(savings_order, start=1):
        acct = accounts_by_id.get(acc_id)
        if acct is None:
            continue
        if "contribution_priority" not in raw_accounts.get(acc_id, {}):
            acct.contribution_priority = position
    next_priority = len(savings_order) + 1
    for acct in accounts:
        if acct.contribution_priority == 0 and acct.monthly_contribution > 0:
            acct.contribution_priority = next_priority
            next_priority += 1
            if "annual_contribution_cap" not in raw_accounts.get(acct.id, {}):
                acct.annual_contribution_cap = acct.monthly_contribution * 12

    # Parse economic assumptions
    econ_config = config.get("economic", {})
    economic = EconomicAssumptions(
        general_inflation=econ_config.get("inflation", 0.0254),
        general_inflation_optimistic=econ_config.get("inflation_optimistic", 0.0203),
        general_inflation_pessimistic=econ_config.get("inflation_pessimistic", 0.0305),
        medical_inflation=econ_config.get("medical_inflation", 0.0336),
        medical_inflation_optimistic=econ_config.get("medical_inflation_optimistic", 0.0269),
        medical_inflation_pessimistic=econ_config.get("medical_inflation_pessimistic", 0.0403),
        housing_appreciation=econ_config.get("housing_appreciation", 0.044),
        housing_appreciation_optimistic=econ_config.get("housing_appreciation_optimistic", 0.0528),
        housing_appreciation_pessimistic=econ_config.get("housing_appreciation_pessimistic", 0.0352),
        equity_real_return=econ_config.get("equity_real_return", 0.06),
        equity_real_return_optimistic=econ_config.get("equity_real_return_optimistic", 0.08),
        equity_real_return_pessimistic=econ_config.get("equity_real_return_pessimistic", 0.04),
        bond_real_return=econ_config.get("bond_real_return", 0.025),
        bond_return_volatility=econ_config.get("bond_return_volatility", 0.06),
        equity_bond_correlation=econ_config.get("equity_bond_correlation", 0.0),
        bond_real_return_optimistic=econ_config.get("bond_real_return_optimistic", 0.035),
        bond_real_return_pessimistic=econ_config.get("bond_real_return_pessimistic", 0.015),
    )

    # Parse income streams
    income_streams = []
    for ic in config.get("income_streams", []):
        base_salary = ic["base_salary"] if "base_salary" in ic else None
        bonus = None
        if "bonus" in ic:
            bc = ic["bonus"]
            bonus = Bonus(
                annual=bc.get("annual", 0),
                growth_rate=bc.get("growth_rate", 0),
                payment_month=bc.get("payment_month", 3),
            )
        equity = None
        if ic.get("equity"):
            ec = ic["equity"]
            grants = [
                RSUGrant(
                    id=g["id"],
                    grant_date=date.fromisoformat(g["grant_date"]),
                    total_shares=g["total_shares"],
                    vesting_pattern=g["vesting_pattern"],
                    cliff_shares=g.get("cliff_shares", 0),
                    periodic_shares=g.get("periodic_shares", 0),
                    cliff_date=date.fromisoformat(g["cliff_date"]) if g.get("cliff_date") else None,
                    cliff_replaces_first_vest=g.get("cliff_replaces_first_vest", False),
                    status=g.get("status", "active"),
                    first_vest_date=(
                        date.fromisoformat(g["first_vest_date"])
                        if g.get("first_vest_date")
                        else None
                    ),
                )
                for g in ec.get("grants", [])
            ]
            refresher = None
            if ec.get("refreshers"):
                rp = ec["refreshers"]
                refresher = RefresherPolicy(
                    annual_shares=rp["annual_shares"],
                    grant_month=rp["grant_month"],
                    vesting_pattern=rp["vesting_pattern"],
                    vesting_delay_months=rp.get("vesting_delay_months", 3),
                    start_year=rp["start_year"],
                    end_year=rp["end_year"],
                    growth_rate=rp.get("growth_rate", 0),
                )
            equity = EquityComp(
                ticker=ec.get("ticker", ""),
                current_price=ec.get("current_price", 0),
                price_source=ec.get("price_source", "manual"),
                grants=grants,
                refreshers=refresher,
                end_date=(
                    date.fromisoformat(ec["end_date"])
                    if ec.get("end_date")
                    else date.fromisoformat(ic["end_date"])
                    if ic.get("end_date")
                    else None
                ),
                sell_to_cover=ec.get("sell_to_cover", True),
                is_taxable=ec.get("is_taxable", True),
                goes_to_account=ec.get("goes_to_account", ""),
            )

        monthly_amount = ic.get("monthly_amount", 0)
        if base_salary and monthly_amount == 0:
            monthly_amount = base_salary["annual"] / 12

        if ic.get("is_ss") or ic.get("is_passive"):
            warnings.warn(
                f"income_stream '{ic.get('id')}': 'is_ss'/'is_passive' "
                f"are legacy fields not honored by the engine (all "
                f"streams are treated as ordinary income); ignored.",
                UserWarning,
            )

        stream_type = ic.get("stream_type", "w2")
        is_w2 = ic.get("is_w2", stream_type == "w2")
        if stream_type in {"pension", "annuity", "passive", "rental"} and "is_w2" not in ic:
            is_w2 = False

        income_streams.append(
            IncomeStream(
                id=ic["id"],
                name=ic["name"],
                owner=ic["owner"],
                monthly_amount=monthly_amount,
                start_date=date.fromisoformat(ic["start_date"]),
                end_date=date.fromisoformat(ic["end_date"]),
                growth_rate=ic.get("growth_rate", 0.0),
                is_w2=is_w2,
                is_passive=ic.get("is_passive", False),
                is_ss=ic.get("is_ss", False),
                goes_to_account=ic.get("goes_to_account", ""),
                base_salary=base_salary,
                bonus=bonus,
                equity=equity,
                stream_type=stream_type,
                survivor_benefit_pct=ic.get("survivor_benefit_pct", 0.0),
            )
        )

    # Parse expenses
    expenses = []
    for ec in config.get("expenses", []):
        if ec.get("growth_rate") and ec.get("real_growth_rate"):
            warnings.warn(
                f"expense '{ec.get('id')}': both 'growth_rate' and "
                f"'real_growth_rate' set — 'real_growth_rate' wins.",
                UserWarning,
            )
        one_time_date = ec.get("one_time_date")
        expenses.append(
            Expense(
                id=ec["id"],
                name=ec["name"],
                monthly_amount=ec["monthly_amount"],
                start_date=date.fromisoformat(ec["start_date"]),
                end_date=date.fromisoformat(ec["end_date"]),
                growth_rate=ec.get("growth_rate", 0.0),
                real_growth_rate=ec.get("real_growth_rate", 0.0),
                is_one_time=ec.get("is_one_time", False),
                one_time_amount=ec.get("one_time_amount", 0.0),
                one_time_date=date.fromisoformat(one_time_date) if one_time_date else None,
                category=ec.get("category", "general"),
                is_must_spend=ec.get("is_must_spend", True),
                min_reduction=ec.get("min_reduction", 0.0),
                tax_deductible=ec.get("tax_deductible", False),
                funding_account=ec.get("funding_account", ""),
                payment_kind=ec.get("payment_kind", "cash"),
                hsa_qualified=ec.get("hsa_qualified", False),
                repeat_every_years=ec.get("repeat_every_years"),
            )
        )

    mortgages = [
        Mortgage(
            id=mc["id"],
            name=mc["name"],
            property_id=mc["property_id"],
            balance=mc["balance"],
            interest_rate=mc["interest_rate"],
            monthly_payment=mc["monthly_payment"],
            start_date=date.fromisoformat(mc["start_date"]),
            end_date=date.fromisoformat(mc["end_date"]),
            is_tax_deductible=mc.get("is_tax_deductible", True),
            deduction_kind=mc.get("deduction_kind", "none"),
            deductible_debt_limit=mc.get("deductible_debt_limit", 750_000),
            ca_deductible_debt_limit=mc.get("ca_deductible_debt_limit", 1_000_000),
            rate_changes=mc.get("rate_changes", []),
        )
        for mc in config.get("mortgages", [])
    ]

    windfalls = [
        Windfall(
            id=wf["id"],
            name=wf["name"],
            amount=wf["amount"],
            date=date.fromisoformat(wf["date"]),
            goes_to_account=wf.get("goes_to_account", ""),
            is_taxable=wf.get("is_taxable", True),
            source_account=wf.get("source_account", ""),
            taxable_amount=wf.get("taxable_amount"),
            taxable_kind=wf.get("taxable_kind", "ordinary"),
            wage_owner=wf.get("wage_owner"),
        )
        for wf in config.get("windfalls", [])
    ]

    housing_events = [
        HousingEvent(
            id=he["id"],
            name=he["name"],
            event_date=date.fromisoformat(he["event_date"]),
            sale_price=he.get("sale_price", 0.0),
            purchase_price=he.get("purchase_price", 0.0),
            down_payment=he.get("down_payment", 0.0),
            mortgage_amount=he.get("mortgage_amount", 0.0),
            mortgage_rate=he.get("mortgage_rate", 0.05),
            mortgage_term_years=he.get("mortgage_term_years", 30),
            property_id=he.get("property_id", ""),
            goes_to_account=he.get("goes_to_account", "joint_brokerage"),
            funding_account=he.get("funding_account", "joint_brokerage"),
            new_mortgage_id=he.get("new_mortgage_id", ""),
            selling_costs=he.get("selling_costs", 0.0),
            purchase_costs=he.get("purchase_costs", 0.0),
            exclusion_eligible=he.get("exclusion_eligible", True),
            mortgage_deduction_kind=he.get("mortgage_deduction_kind", "none"),
            deductible_debt_limit=he.get("deductible_debt_limit", 750_000),
            ca_deductible_debt_limit=he.get("ca_deductible_debt_limit", 1_000_000),
            new_state=(he["new_state"].strip().upper() if he.get("new_state") else None),
        )
        for he in config.get("housing_events", [])
    ]

    roth_conversions = [
        RothConversion(
            id=rc["id"],
            name=rc["name"],
            source_account=rc["source_account"],
            target_account=rc["target_account"],
            start_date=date.fromisoformat(rc["start_date"]),
            end_date=date.fromisoformat(rc["end_date"]),
            annual_amount=rc["annual_amount"],
            withholding_rate=rc.get("withholding_rate", 0.0),
        )
        for rc in config.get("roth_conversions", [])
    ]

    rollover_events = [
        RolloverEvent(
            id=ro["id"],
            name=ro["name"],
            event_date=date.fromisoformat(ro["event_date"]),
            source_account=ro["source_account"],
            target_account=ro["target_account"],
        )
        for ro in config.get("rollover_events", [])
    ]

    dependents = [
        Dependent(
            name=dep.get("name", "Child"),
            birth_date=date.fromisoformat(dep["birth_date"]),
        )
        for dep in config.get("dependents", [])
    ]

    age_events = [
        AgeEvent(
            trigger_age=ae["trigger_age"],
            expense_id=ae["expense_id"],
            new_monthly_amount=ae.get("new_monthly_amount"),
            duration_years=ae.get("duration_years", -1),
        )
        for ae in config.get("age_events", [])
    ]

    ss_config = config.get("social_security", {})
    if ss_config is None:
        ss_config = {"primary_benefit_at_67": 0, "spouse_benefit_at_67": 0}
    if "family_size" in config:
        warnings.warn(
            "'family_size' is superseded by 'dependents' (ACA family "
            "size is now dynamic: spouses + children under 26); the "
            "setting is ignored.",
            UserWarning,
        )
    social_security = SocialSecurity(
        primary_benefit_at_67=ss_config.get("primary_benefit_at_67", 3000),
        primary_claiming_age=ss_config.get("primary_claiming_age", 67),
        spouse_benefit_at_67=ss_config.get("spouse_benefit_at_67", 2500),
        spouse_claiming_age=ss_config.get("spouse_claiming_age", 67),
        cola_rate=ss_config.get("cola_rate", economic.ss_cola),
        spousal_topup_enabled=ss_config.get("spousal_topup_enabled", False),
        benefit_reduction_pct=ss_config.get("benefit_reduction_pct", 0.0),
        benefit_reduction_year=ss_config.get("benefit_reduction_year"),
    )

    debts = [
        Debt(
            id=dc["id"],
            name=dc.get("name", dc["id"]),
            debt_type=dc.get("debt_type", "personal"),
            balance=dc.get("balance", 0.0),
            interest_rate=dc.get("interest_rate", 0.06),
            monthly_payment=dc.get("monthly_payment", 0.0),
            start_date=(
                date.fromisoformat(dc["start_date"])
                if dc.get("start_date")
                else date(2025, 1, 1)
            ),
            end_date=(
                date.fromisoformat(dc["end_date"])
                if dc.get("end_date")
                else None
            ),
            minimum_payment=dc.get("minimum_payment"),
            is_tax_deductible=dc.get("is_tax_deductible", False),
        )
        for dc in config.get("debts", [])
    ]

    reverse_mortgages = [
        ReverseMortgage(
            id=rm["id"],
            name=rm.get("name", "HECM Line of Credit"),
            property_id=rm.get("property_id", ""),
            enabled=rm.get("enabled", True),
            start_year=rm.get("start_year", 2026),
            initial_principal_limit=rm.get("initial_principal_limit", 0.0),
            ltv_pct=rm.get("ltv_pct", 0.50),
            interest_rate=rm.get("interest_rate", 0.065),
            mip_rate=rm.get("mip_rate", 0.005),
            annual_draw=rm.get("annual_draw", 0.0),
            use_as_liquidity_backstop=rm.get("use_as_liquidity_backstop", True),
            credit_line_growth=rm.get("credit_line_growth", True),
        )
        for rm in config.get("reverse_mortgages", [])
    ]

    ltc_config = None
    raw_ltc = config.get("ltc_config")
    if raw_ltc:
        ltc_config = LTCConfig(
            base_probability=raw_ltc.get("base_probability", 0.02),
            min_duration=raw_ltc.get("min_duration", 1),
            max_duration=raw_ltc.get("max_duration", 5),
            mean_duration=raw_ltc.get("mean_duration", 2.5),
            annual_cost=raw_ltc.get("annual_cost", 100_000),
            start_age=raw_ltc.get("start_age", 75),
            end_age=raw_ltc.get("end_age", 100),
            ltc_inflation=raw_ltc.get("ltc_inflation", 0.05),
            copay_pct=raw_ltc.get("copay_pct", 1.0),
            asset_shield=raw_ltc.get("asset_shield", 0.0),
        )

    glidepath = None
    gp_config = config.get("glidepath")
    if gp_config:
        glidepath = GlidepathConfig(
            equity_by_age={int(k): v for k, v in gp_config.get("equity_by_age", {}).items()},
            pre_retirement_years=gp_config.get("pre_retirement_years", 5),
            post_retirement_years=gp_config.get("post_retirement_years", 5),
            tent_equity_pct=gp_config.get("tent_equity_pct", 0.30),
            tent_ramp_years=gp_config.get("tent_ramp_years", 3),
        )

    scenario = Scenario(
        name=config.get("name", "Default Scenario"),
        description=config.get("description", ""),
        primary=primary,
        spouse=spouse,
        economic=economic,
        accounts=accounts,
        income_streams=income_streams,
        expenses=expenses,
        mortgages=mortgages,
        windfalls=windfalls,
        housing_events=housing_events,
        roth_conversions=roth_conversions,
        rollover_events=rollover_events,
        dependents=dependents,
        age_events=age_events,
        social_security=social_security,
        glidepath=glidepath,
        legacy_goal=config.get("legacy_goal", 2_000_000),
        state=config.get("state", "CA"),
        savings_order=savings_order,
        surplus_account_id=config.get("surplus_account_id"),
        withdrawal_strategy=config.get("withdrawal_strategy", "fixed"),
        withdrawal_rate=config.get("withdrawal_rate", 0.04),
        guardrail_floor_pct=config.get("guardrail_floor_pct", 0.90),
        guardrail_ceiling_pct=config.get("guardrail_ceiling_pct", 1.10),
        survivor_expense_ratio=config.get("survivor_expense_ratio", 0.75),
        monetary_convention=MonetaryConvention(config.get("monetary_convention", "real")),
        start_year=config.get("start_year"),
        balance_date=(
            date.fromisoformat(config["balance_date"]) if config.get("balance_date") else None
        ),
        tax_inputs={int(k): v for k, v in config.get("tax_inputs", {}).items()},
        withdrawal_access_policy=config.get("withdrawal_access_policy", "penalty_free"),
        policy=config.get("policy"),
        contribution_policy=config.get("contribution_policy", {}),
        withdrawal_order_mode=config.get("withdrawal_order_mode", "traditional"),
        withdrawal_order=list(config.get("withdrawal_order") or []),
        debts=debts,
        reverse_mortgages=reverse_mortgages,
        ltc_config=ltc_config,
        ltc_funding_mode=config.get("ltc_funding_mode", "self_fund"),
        ltc_insurance_annual_premium=config.get("ltc_insurance_annual_premium", 0.0),
        medicare_config=config.get("medicare_config"),
    )

    stress_level = max(0.0, min(1.0, config.get("stress_level", 0.0)))
    return scenario, readiness, stress_level
