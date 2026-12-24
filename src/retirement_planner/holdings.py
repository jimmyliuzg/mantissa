"""Holdings CSV parser, portfolio concentration/fee-drag analyzer, and plan sync."""
from __future__ import annotations

import copy
import csv
import io
import re
from typing import Any, Dict, List, Optional

from .models import ACCOUNT_TAX_DEFAULTS, Account
from .portfolio import DEFAULT_ASSET_CLASSES, optimize_asset_location


_NON_INVESTMENT_TYPES = {
    "checking",
    "savings",
    "cash",
    "money_market",
    "real_estate",
    "vehicle",
}

_CASH_TICKERS = {
    "SPAXX", "FDRXX", "FCASH", "VMFXX", "VMMXX", "SWVXX", "FDLXX", "CASH", "MMF", "USD",
}
_REIT_TICKERS = {"VNQ", "VGSLX", "SCHH", "IYR", "XLRE", "REIT"}
_BOND_TICKERS = {
    "BND", "BNDX", "AGG", "VBTLX", "FXNAX", "FTBFX", "BSV", "BIV", "BLV",
    "TLT", "IEF", "SHY", "SGOV", "VGIT", "SCHZ", "TIP", "VTIP", "MUB", "VTEB",
}
_INTL_TICKERS = {
    "VXUS", "IXUS", "VEA", "VWO", "VTIAX", "FTIHX", "FSPSX",
    "EFA", "EEM", "SCHF", "IEFA", "IEMG",
}

_ASSET_MIX_KEYS = ("us_equity", "intl_equity", "bond", "cash", "reit", "other")


def _parse_money(raw: Optional[str]) -> Optional[float]:
    if raw is None:
        return None
    s = raw.strip()
    if not s or s in {"--", "—"} or re.match(r"^n/?a$", s, re.IGNORECASE):
        return None
    negative = False
    if s.startswith("(") and s.endswith(")"):
        negative = True
        s = s[1:-1]
    s = re.sub(r"[$,\s]", "", s)
    if not s:
        return None
    try:
        num = float(s)
    except ValueError:
        return None
    return -num if negative else num


def _parse_percent(raw: Optional[str]) -> Optional[float]:
    if raw is None:
        return None
    s = raw.strip()
    if not s or s in {"--", "—"} or re.match(r"^n/?a$", s, re.IGNORECASE):
        return None
    has_pct = "%" in s
    cleaned = re.sub(r"[%,$\s]", "", s)
    if not cleaned:
        return None
    try:
        num = float(cleaned)
    except ValueError:
        return None
    if num < 0:
        return None
    if has_pct:
        return num / 100.0
    return num / 100.0 if num >= 0.05 else num


def _infer_asset_class(raw_class: Optional[str], ticker: str, name: str) -> str:
    cls = (raw_class or "").strip().lower()
    if cls:
        if any(k in cls for k in ("intl", "international", "foreign", "emerging")):
            return "intl_equity"
        if "reit" in cls or "real estate" in cls:
            return "reit"
        if any(k in cls for k in ("bond", "fixed", "treasury")):
            return "bond"
        if any(k in cls for k in ("cash", "money market", "short term")):
            return "cash"
        if any(k in cls for k in ("equity", "stock", "us_equity")):
            return "us_equity"

    sym = ticker.strip().upper().rstrip("*")
    desc = name.strip().lower()
    if sym in _CASH_TICKERS or "money market" in desc or "cash" in desc:
        return "cash"
    if sym in _REIT_TICKERS or "reit" in desc or "real estate" in desc:
        return "reit"
    if sym in _BOND_TICKERS or "bond" in desc or "treasury" in desc or "fixed income" in desc:
        return "bond"
    if sym in _INTL_TICKERS or any(
        k in desc for k in ("international", "emerging", "developed", "ex-us", "ex us")
    ):
        return "intl_equity"
    if sym and re.match(r"^[A-Z0-9.-]{1,10}$", sym):
        return "us_equity"
    return "other"


def _normalize_header(h: str) -> str:
    cleaned = h.lstrip("\ufeff").strip().lower()
    cleaned = re.sub(r"[^a-z0-9]+", "_", cleaned)
    return cleaned.strip("_")


def _find_col(headers: List[str], candidates: List[str]) -> int:
    for cand in candidates:
        if cand in headers:
            return headers.index(cand)
    for cand in candidates:
        for idx, h in enumerate(headers):
            if cand in h:
                return idx
    return -1


def parse_holdings_csv(
    csv_text: str,
    default_account_id: str = "brokerage",
) -> List[dict]:
    """Parse Fidelity, Vanguard, Schwab, Simplifi, or generic holdings CSV text."""
    if not csv_text or not csv_text.strip():
        return []

    rows = [
        row for row in csv.reader(io.StringIO(csv_text.lstrip("\ufeff")))
        if any(cell.strip() for cell in row)
    ]
    if not rows:
        return []

    header_idx = -1
    headers: List[str] = []
    for i in range(min(len(rows), 15)):
        norm = [_normalize_header(c) for c in rows[i]]
        has_ticker = any(c in {"symbol", "ticker"} for c in norm)
        has_val = any(
            c in {"current_value", "market_value", "total_value", "value", "balance"}
            for c in norm
        )
        if has_ticker and has_val:
            header_idx = i
            headers = norm
            break

    if header_idx < 0:
        return []

    ticker_col = _find_col(headers, ["symbol", "ticker"])
    name_col = _find_col(
        headers,
        ["description", "security_description", "name", "fund_name", "security"],
    )
    shares_col = _find_col(headers, ["quantity", "shares", "qty"])
    price_col = _find_col(headers, ["last_price", "share_price", "price"])
    value_col = _find_col(
        headers,
        ["current_value", "market_value", "total_value", "value", "balance"],
    )
    basis_col = _find_col(
        headers,
        ["cost_basis_total", "cost_basis", "total_cost_basis", "basis"],
    )
    er_col = _find_col(headers, ["expense_ratio", "er", "net_expense_ratio"])
    class_col = _find_col(headers, ["asset_class", "type", "security_type", "category"])
    acct_id_col = _find_col(headers, ["account_id"])
    acct_name_col = _find_col(headers, ["account_name", "account_number", "account"])

    holdings: List[dict] = []
    for row in rows[header_idx + 1:]:
        if len(row) < 2:
            continue
        raw_ticker = row[ticker_col].strip() if 0 <= ticker_col < len(row) else ""
        raw_name = row[name_col].strip() if 0 <= name_col < len(row) else ""
        lt = raw_ticker.lower()
        ln = raw_name.lower()

        if (
            not raw_ticker
            or lt == "total"
            or "account total" in lt
            or "pending activity" in lt
            or ln.startswith("total")
            or lt.startswith("the data and information")
            or lt.startswith("brokerage services")
        ):
            continue

        clean_ticker = re.sub(r"\*\*$", "", raw_ticker).strip()
        shares = _parse_money(row[shares_col]) if 0 <= shares_col < len(row) else None
        price = _parse_money(row[price_col]) if 0 <= price_col < len(row) else None
        mv = _parse_money(row[value_col]) if 0 <= value_col < len(row) else None
        if mv is None and shares is not None and price is not None:
            mv = shares * price
        if mv is None or mv < 0.0:
            continue

        cost_basis = _parse_money(row[basis_col]) if 0 <= basis_col < len(row) else None
        er = _parse_percent(row[er_col]) if 0 <= er_col < len(row) else None
        raw_class = row[class_col] if 0 <= class_col < len(row) else None
        account_id = (
            row[acct_id_col].strip()
            if (0 <= acct_id_col < len(row) and row[acct_id_col].strip())
            else default_account_id
        )
        account_name = (
            row[acct_name_col].strip()
            if (0 <= acct_name_col < len(row) and row[acct_name_col].strip())
            else None
        )

        rec: Dict[str, Any] = {
            "account_id": account_id,
            "ticker": clean_ticker,
            "name": raw_name or clean_ticker,
            "asset_class": _infer_asset_class(raw_class, clean_ticker, raw_name),
            "shares": shares if shares is not None else 0.0,
            "price": price if price is not None else (mv / shares if shares and shares > 0 else 0.0),
            "market_value": mv,
            "expense_ratio": er if er is not None else 0.0,
        }
        if account_name:
            rec["account_name"] = account_name
        if cost_basis is not None:
            rec["cost_basis"] = cost_basis
        holdings.append(rec)

    return holdings


def _account_tax_treatment(acct: Account) -> str:
    return (
        getattr(acct, "tax_treatment", None)
        or ACCOUNT_TAX_DEFAULTS.get(acct.account_type, "taxable")
    )


def analyze_holdings(
    holdings: List[dict],
    accounts: List[Account],
    target_equity_pct: Optional[float] = None,
) -> Dict[str, Any]:
    """Compute asset mix, concentration, tax diversification, fee drag, and asset location."""
    acct_by_id = {a.id: a for a in accounts}

    # If holdings omitted, gather persisted holdings from accounts
    effective_holdings = list(holdings or [])
    if not effective_holdings:
        for a in accounts:
            for h in getattr(a, "holdings", []) or []:
                rec = dict(h)
                rec.setdefault("account_id", a.id)
                effective_holdings.append(rec)

    total_value = sum(max(0.0, float(h.get("market_value", 0.0) or 0.0)) for h in effective_holdings)

    mix_dollars: Dict[str, float] = {k: 0.0 for k in _ASSET_MIX_KEYS}
    tax_dollars: Dict[str, float] = {
        "taxable": 0.0,
        "pre_tax": 0.0,
        "roth": 0.0,
        "tax_exempt": 0.0,
    }
    by_ticker: Dict[str, Dict[str, Any]] = {}
    weighted_fee_sum = 0.0
    acct_holding_totals: Dict[str, float] = {}
    acct_class_totals: Dict[str, Dict[str, float]] = {}

    for h in effective_holdings:
        mv = max(0.0, float(h.get("market_value", 0.0) or 0.0))
        cls = str(h.get("asset_class") or "other")
        if cls not in mix_dollars:
            cls = "other"
        mix_dollars[cls] += mv

        aid = str(h.get("account_id") or "")
        acct_holding_totals[aid] = acct_holding_totals.get(aid, 0.0) + mv
        acct_class_totals.setdefault(aid, {})
        acct_class_totals[aid][cls] = acct_class_totals[aid].get(cls, 0.0) + mv

        acct = acct_by_id.get(aid)
        tt = _account_tax_treatment(acct) if acct is not None else "taxable"
        if tt not in tax_dollars:
            tt = "taxable"
        tax_dollars[tt] += mv

        er = max(0.0, float(h.get("expense_ratio", 0.0) or 0.0))
        weighted_fee_sum += mv * er

        ticker = str(h.get("ticker") or "OTHER").strip().upper() or "OTHER"
        name = str(h.get("name") or ticker)
        if ticker not in by_ticker:
            by_ticker[ticker] = {"ticker": ticker, "name": name, "market_value": 0.0}
        by_ticker[ticker]["market_value"] += mv

    asset_mix = {
        k: {
            "dollars": round(v, 2),
            "pct": round(v / total_value, 6) if total_value > 0.0 else 0.0,
        }
        for k, v in mix_dollars.items()
    }
    tax_diversification = {
        k: {
            "dollars": round(v, 2),
            "pct": round(v / total_value, 6) if total_value > 0.0 else 0.0,
        }
        for k, v in tax_dollars.items()
    }

    equity_dollars = mix_dollars["us_equity"] + mix_dollars["intl_equity"] + mix_dollars["reit"]
    effective_equity_pct = round(equity_dollars / total_value, 6) if total_value > 0.0 else 0.0
    eff_target = float(target_equity_pct) if target_equity_pct is not None else None
    drift_pct = (
        round(effective_equity_pct - eff_target, 6)
        if eff_target is not None
        else None
    )

    sorted_tickers = sorted(by_ticker.values(), key=lambda x: -x["market_value"])
    top_holdings = []
    concentrated_tickers = []
    for item in sorted_tickers:
        w = (item["market_value"] / total_value) if total_value > 0.0 else 0.0
        sev = "high" if w >= 0.20 else ("warning" if w >= 0.10 else "normal")
        top_holdings.append({
            "ticker": item["ticker"],
            "name": item["name"],
            "market_value": round(item["market_value"], 2),
            "weight_pct": round(w, 6),
            "severity": sev,
        })
        if w >= 0.10:
            concentrated_tickers.append({
                "ticker": item["ticker"],
                "weight_pct": round(w, 6),
                "severity": sev,
            })

    max_single_weight = top_holdings[0]["weight_pct"] if top_holdings else 0.0

    weighted_er = (weighted_fee_sum / total_value) if total_value > 0.0 else 0.0
    annual_fee = total_value * weighted_er
    gross_growth = 0.06
    projected_10yr_drag = (
        total_value * ((1.0 + gross_growth) ** 10 - (1.0 + gross_growth - weighted_er) ** 10)
        if total_value > 0.0 and weighted_er > 0.0
        else 0.0
    )

    # Asset location recommendations via portfolio.optimize_asset_location()
    loc_accounts: Dict[str, dict] = {}
    for a in accounts:
        if a.account_type in {"real_estate", "vehicle"}:
            continue
        bal = acct_holding_totals.get(a.id, max(0.0, float(a.balance or 0.0)))
        if bal <= 0.0:
            continue
        loc_accounts[a.id] = {
            "type": a.account_type,
            "balance": bal,
            "tax_treatment": _account_tax_treatment(a),
        }

    if total_value > 0.0:
        eq_target = eff_target if eff_target is not None else effective_equity_pct
        eq_target = max(0.0, min(1.0, eq_target))
        bond_target = 1.0 - eq_target
        us_share = mix_dollars["us_equity"] / max(1e-9, mix_dollars["us_equity"] + mix_dollars["intl_equity"])
        if mix_dollars["us_equity"] + mix_dollars["intl_equity"] <= 0.0:
            us_share = 0.70
        target_alloc: Dict[str, float] = {}
        if eq_target > 0.0:
            target_alloc["us_equity"] = round(eq_target * us_share, 4)
            if 1.0 - us_share > 0.0:
                target_alloc["intl_equity"] = round(eq_target * (1.0 - us_share), 4)
        if bond_target > 0.0:
            target_alloc["us_bonds"] = round(bond_target, 4)
    else:
        eq_target = eff_target if eff_target is not None else 0.70
        target_alloc = {
            "us_equity": round(eq_target * 0.70, 4),
            "intl_equity": round(eq_target * 0.30, 4),
            "us_bonds": round(1.0 - eq_target, 4),
        }

    loc_map = optimize_asset_location(loc_accounts, target_alloc, DEFAULT_ASSET_CLASSES)
    recommendations: List[Dict[str, Any]] = []
    for aid, alloc_dollars in loc_map.items():
        acct = acct_by_id.get(aid)
        if acct is None:
            continue
        tt = _account_tax_treatment(acct)
        cls_map = acct_class_totals.get(aid, {})
        if cls_map:
            current_class = max(cls_map.items(), key=lambda kv: kv[1])[0]
        elif acct.asset_class:
            current_class = acct.asset_class
        else:
            current_class = "mixed"

        acct_tot = sum(alloc_dollars.values())
        rec_weights = {
            k: round(v / acct_tot, 4) if acct_tot > 0.0 else 0.0
            for k, v in alloc_dollars.items()
            if v > 0.0
        }
        if tt == "pre_tax":
            rationale = "Favor bonds/ordinary-income assets in pre-tax accounts to shelter ordinary tax drag."
        elif tt == "roth":
            rationale = "Favor highest-growth equities in Roth accounts for tax-free compounding."
        elif tt == "taxable":
            rationale = "Favor tax-efficient broad equities in taxable accounts for LTCG rates and foreign tax credits."
        else:
            rationale = "Favor long-term growth equities for tax-exempt accounts."

        recommendations.append({
            "account_id": aid,
            "account_name": acct.name,
            "tax_treatment": tt,
            "current_asset_class": current_class,
            "recommended_allocations": rec_weights,
            "rationale": rationale,
        })

    return {
        "total_value": round(total_value, 2),
        "asset_mix": asset_mix,
        "effective_equity_pct": effective_equity_pct,
        "target_equity_pct": eff_target,
        "drift_pct": drift_pct,
        "concentration": {
            "top_holdings": top_holdings[:10],
            "max_single_weight_pct": max_single_weight,
            "concentrated_tickers": concentrated_tickers,
        },
        "tax_diversification": tax_diversification,
        "fee_drag": {
            "weighted_expense_ratio": round(weighted_er, 6),
            "annual_fee_dollars": round(annual_fee, 2),
            "projected_10yr_fee_drag": round(projected_10yr_drag, 2),
        },
        "asset_location_recommendations": recommendations,
    }


def sync_holdings_to_config(
    config: dict,
    holdings: List[dict],
    account_mapping: Optional[Dict[str, str]] = None,
) -> dict:
    """Sync parsed/edited holdings into config['accounts'] preserving engine & basis invariants."""
    cloned = copy.deepcopy(config)
    accounts = cloned.get("accounts")
    if not isinstance(accounts, list):
        return cloned

    grouped: Dict[str, List[dict]] = {}
    for h in holdings:
        raw_id = str(h.get("account_id") or "")
        raw_name = str(h.get("account_name") or "")
        mapped_id = (
            (account_mapping or {}).get(raw_id)
            or ((account_mapping or {}).get(raw_name) if raw_name else None)
            or raw_id
        )
        rec = dict(h)
        rec["account_id"] = mapped_id
        grouped.setdefault(mapped_id, []).append(rec)

    for acct in accounts:
        if not isinstance(acct, dict):
            continue
        aid = str(acct.get("id") or "")
        acct_holdings = grouped.get(aid)
        if not acct_holdings:
            continue

        acc_type = str(acct.get("type") or "other")
        is_non_inv = acc_type in _NON_INVESTMENT_TYPES

        total_val = sum(max(0.0, float(h.get("market_value", 0.0) or 0.0)) for h in acct_holdings)
        acct["balance"] = round(total_val, 2)

        if total_val > 0.0:
            weighted_er = sum(
                max(0.0, float(h.get("market_value", 0.0) or 0.0))
                * max(0.0, float(h.get("expense_ratio", 0.0) or 0.0))
                for h in acct_holdings
            ) / total_val
            acct["expense_ratio"] = round(weighted_er, 6)

        if not is_non_inv and total_val > 0.0:
            eq_val = sum(
                max(0.0, float(h.get("market_value", 0.0) or 0.0))
                for h in acct_holdings
                if h.get("asset_class") in {"us_equity", "intl_equity", "reit"}
            )
            acct["equity_pct"] = round(max(0.0, min(1.0, eq_val / total_val)), 4)
            if acct.get("asset_class") in {"equity", "bond"}:
                acct.pop("asset_class", None)

        tax_treatment = acct.get("tax_treatment") or ACCOUNT_TAX_DEFAULTS.get(acc_type, "taxable")
        if tax_treatment == "taxable" and not is_non_inv:
            all_have_basis = all(
                h.get("cost_basis") is not None
                and isinstance(h.get("cost_basis"), (int, float))
                and not isinstance(h.get("cost_basis"), bool)
                and float(h["cost_basis"]) >= 0.0
                for h in acct_holdings
            )
            if all_have_basis:
                acct["cost_basis"] = round(
                    sum(float(h["cost_basis"]) for h in acct_holdings),
                    2,
                )

        acct["holdings"] = [
            {
                "account_id": aid,
                "ticker": str(h.get("ticker") or ""),
                "name": str(h.get("name") or h.get("ticker") or ""),
                "asset_class": str(h.get("asset_class") or "other"),
                "shares": float(h.get("shares", 0.0) or 0.0),
                "price": float(h.get("price", 0.0) or 0.0),
                "market_value": float(h.get("market_value", 0.0) or 0.0),
                **(
                    {"cost_basis": float(h["cost_basis"])}
                    if h.get("cost_basis") is not None
                    and isinstance(h.get("cost_basis"), (int, float))
                    and not isinstance(h.get("cost_basis"), bool)
                    else {}
                ),
                "expense_ratio": float(h.get("expense_ratio", 0.0) or 0.0),
            }
            for h in acct_holdings
        ]

    return cloned
