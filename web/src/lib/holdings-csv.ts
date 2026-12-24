import type { HoldingRecord } from "@engine";
import { getPath, setPath } from "./config-edit";

export type HoldingAssetClass = "us_equity" | "intl_equity" | "bond" | "cash" | "reit" | "other";

export interface ParsedHolding extends HoldingRecord {
  asset_class: HoldingAssetClass;
  account_name?: string;
}

export interface CsvParseResult {
  holdings: ParsedHolding[];
  warnings: string[];
  detectedFormat: string;
}

const NON_INVESTMENT_ACCOUNT_TYPES = new Set([
  "checking",
  "savings",
  "cash",
  "money_market",
  "real_estate",
  "vehicle",
]);

function splitCsvLine(line: string): string[] {
  const cells: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function parseMoney(raw: string | undefined): number | null {
  if (!raw) return null;
  let s = raw.trim();
  if (!s || s === "--" || s === "—" || /^n\/?a$/i.test(s)) return null;
  let negative = false;
  if (s.startsWith("(") && s.endsWith(")")) {
    negative = true;
    s = s.slice(1, -1);
  }
  s = s.replace(/[$,\s]/g, "");
  if (!s) return null;
  const num = Number(s);
  if (!Number.isFinite(num)) return null;
  return negative ? -num : num;
}

function parsePercent(raw: string | undefined): number | null {
  if (!raw) return null;
  const s = raw.trim();
  if (!s || s === "--" || s === "—" || /^n\/?a$/i.test(s)) return null;
  const hasPct = s.includes("%");
  const cleaned = s.replace(/[%,$\s]/g, "");
  if (!cleaned) return null;
  const num = Number(cleaned);
  if (!Number.isFinite(num) || num < 0) return null;
  if (hasPct) return num / 100;
  // Unmarked expense ratios >= 0.05 (e.g. 0.08 meaning 0.08% or 0.50 meaning 0.50%) vs decimal 0.0008
  return num >= 0.05 ? num / 100 : num;
}

export function inferAssetClass(
  rawClass: string | undefined,
  ticker: string,
  name: string,
): HoldingAssetClass {
  const cls = (rawClass ?? "").trim().toLowerCase();
  if (cls) {
    if (
      cls.includes("intl") ||
      cls.includes("international") ||
      cls.includes("foreign") ||
      cls.includes("emerging")
    ) {
      return "intl_equity";
    }
    if (cls.includes("reit") || cls.includes("real estate")) return "reit";
    if (cls.includes("bond") || cls.includes("fixed") || cls.includes("treasury")) return "bond";
    if (cls.includes("cash") || cls.includes("money market") || cls.includes("short term")) {
      return "cash";
    }
    if (cls.includes("equity") || cls.includes("stock") || cls.includes("us_equity")) {
      return "us_equity";
    }
  }
  const sym = ticker.trim().toUpperCase().replace(/\*\*$/, "");
  const desc = name.trim().toLowerCase();
  if (
    ["SPAXX", "FDRXX", "FCASH", "VMFXX", "VMMXX", "SWVXX", "FDLXX", "CASH", "MMF", "USD"].includes(
      sym,
    ) ||
    desc.includes("money market") ||
    desc.includes("cash")
  ) {
    return "cash";
  }
  if (
    ["VNQ", "VGSLX", "SCHH", "IYR", "XLRE", "REIT"].includes(sym) ||
    desc.includes("reit") ||
    desc.includes("real estate")
  ) {
    return "reit";
  }
  if (
    [
      "BND",
      "BNDX",
      "AGG",
      "VBTLX",
      "FXNAX",
      "FTBFX",
      "BSV",
      "BIV",
      "BLV",
      "TLT",
      "IEF",
      "SHY",
      "SGOV",
      "VGIT",
      "SCHZ",
      "TIP",
      "VTIP",
      "MUB",
      "VTEB",
    ].includes(sym) ||
    desc.includes("bond") ||
    desc.includes("treasury") ||
    desc.includes("fixed income")
  ) {
    return "bond";
  }
  if (
    [
      "VXUS",
      "IXUS",
      "VEA",
      "VWO",
      "VTIAX",
      "FTIHX",
      "FSPSX",
      "EFA",
      "EEM",
      "SCHF",
      "IEFA",
      "IEMG",
    ].includes(sym) ||
    desc.includes("international") ||
    desc.includes("emerging") ||
    desc.includes("developed") ||
    desc.includes("ex-us") ||
    desc.includes("ex us")
  ) {
    return "intl_equity";
  }
  if (sym && /^[A-Z0-9.-]{1,10}$/.test(sym)) {
    return "us_equity";
  }
  return "other";
}

function normalizeHeader(h: string): string {
  return h
    .replace(/^\uFEFF/, "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
}

function detectBrokerageFormat(headers: string[]): string {
  const joined = headers.join("|");
  if (joined.includes("account_number") && joined.includes("current_value")) return "Fidelity";
  if (
    joined.includes("fund_name") ||
    (joined.includes("share_price") && joined.includes("total_value"))
  )
    return "Vanguard";
  if (
    joined.includes("price") &&
    joined.includes("market_value") &&
    joined.includes("security_type")
  )
    return "Schwab";
  if (joined.includes("account_name") && joined.includes("security")) return "Simplifi";
  return "Generic";
}

function findColumn(headers: string[], candidates: string[]): number {
  for (const cand of candidates) {
    const idx = headers.indexOf(cand);
    if (idx >= 0) return idx;
  }
  for (const cand of candidates) {
    const idx = headers.findIndex((h) => h.includes(cand));
    if (idx >= 0) return idx;
  }
  return -1;
}

/**
 * Parse Fidelity, Vanguard, Schwab, Simplifi, or generic holdings CSV text locally.
 */
export function parseHoldingsCsv(csvText: string, defaultAccountId = "brokerage"): CsvParseResult {
  const warnings: string[] = [];
  const rawLines = csvText
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  if (rawLines.length === 0) {
    return { holdings: [], warnings: ["CSV text is empty."], detectedFormat: "Empty" };
  }

  let headerIdx = -1;
  let headers: string[] = [];
  for (let i = 0; i < Math.min(rawLines.length, 15); i++) {
    const row = splitCsvLine(rawLines[i] ?? "").map(normalizeHeader);
    const hasTicker = row.some((c) => ["symbol", "ticker"].includes(c));
    const hasValue = row.some((c) =>
      ["current_value", "market_value", "total_value", "value", "balance"].includes(c),
    );
    if (hasTicker && hasValue) {
      headerIdx = i;
      headers = row;
      break;
    }
  }

  if (headerIdx < 0) {
    return {
      holdings: [],
      warnings: [
        "Could not detect a holdings header row with Symbol/Ticker and Market/Current Value.",
      ],
      detectedFormat: "Unknown",
    };
  }

  const detectedFormat = detectBrokerageFormat(headers);
  const tickerCol = findColumn(headers, ["symbol", "ticker"]);
  const nameCol = findColumn(headers, [
    "description",
    "security_description",
    "name",
    "fund_name",
    "security",
  ]);
  const sharesCol = findColumn(headers, ["quantity", "shares", "qty"]);
  const priceCol = findColumn(headers, ["last_price", "share_price", "price"]);
  const valueCol = findColumn(headers, [
    "current_value",
    "market_value",
    "total_value",
    "value",
    "balance",
  ]);
  const basisCol = findColumn(headers, [
    "cost_basis_total",
    "cost_basis",
    "total_cost_basis",
    "basis",
  ]);
  const erCol = findColumn(headers, ["expense_ratio", "er", "net_expense_ratio"]);
  const classCol = findColumn(headers, ["asset_class", "type", "security_type", "category"]);
  const acctIdCol = findColumn(headers, ["account_id"]);
  const acctNameCol = findColumn(headers, ["account_name", "account_number", "account"]);

  const holdings: ParsedHolding[] = [];
  for (let i = headerIdx + 1; i < rawLines.length; i++) {
    const row = splitCsvLine(rawLines[i] ?? "");
    if (row.length < 2) continue;
    const rawTicker = (tickerCol >= 0 ? (row[tickerCol] ?? "") : "").trim();
    const rawName = (nameCol >= 0 ? (row[nameCol] ?? "") : "").trim();
    const lowerTicker = rawTicker.toLowerCase();
    const lowerName = rawName.toLowerCase();

    if (
      !rawTicker ||
      lowerTicker === "total" ||
      lowerTicker.includes("account total") ||
      lowerTicker.includes("pending activity") ||
      lowerName.startsWith("total") ||
      lowerTicker.startsWith("the data and information") ||
      lowerTicker.startsWith("brokerage services")
    ) {
      continue;
    }

    const cleanTicker = rawTicker.replace(/\*\*$/, "").trim();
    const shares = sharesCol >= 0 ? parseMoney(row[sharesCol]) : null;
    const price = priceCol >= 0 ? parseMoney(row[priceCol]) : null;
    let marketValue = valueCol >= 0 ? parseMoney(row[valueCol]) : null;
    if (marketValue === null && shares !== null && price !== null) {
      marketValue = shares * price;
    }
    if (marketValue === null || marketValue < 0) {
      continue;
    }

    const costBasis = basisCol >= 0 ? parseMoney(row[basisCol]) : null;
    const er = erCol >= 0 ? parsePercent(row[erCol]) : null;
    const rawClass = classCol >= 0 ? row[classCol] : undefined;
    const accountId =
      acctIdCol >= 0 && row[acctIdCol]?.trim() ? row[acctIdCol].trim() : defaultAccountId;
    const accountName =
      acctNameCol >= 0 && row[acctNameCol]?.trim() ? row[acctNameCol].trim() : undefined;

    holdings.push({
      account_id: accountId,
      ...(accountName ? { account_name: accountName } : {}),
      ticker: cleanTicker,
      name: rawName || cleanTicker,
      asset_class: inferAssetClass(rawClass, cleanTicker, rawName),
      shares: shares ?? 0,
      price: price ?? (shares && shares > 0 ? marketValue / shares : 0),
      market_value: marketValue,
      ...(costBasis !== null ? { cost_basis: costBasis } : {}),
      expense_ratio: er ?? 0,
    });
  }

  if (holdings.length === 0) {
    warnings.push("No valid holding rows were found in the CSV.");
  }
  return { holdings, warnings, detectedFormat };
}

export interface SyncHoldingsSummary {
  updatedAccounts: number;
  skippedAccounts: string[];
  config: unknown;
}

/**
 * Syncs imported/edited holdings back into `accounts[]` on a Mantissa config:
 * - Updates `balance` to sum of `market_value`
 * - Updates `equity_pct` to `(us_equity + intl_equity + reit) / total`
 * - Clears `asset_class` if `"equity"` or `"bond"` on non-cash/non-real-estate/non-vehicle
 *   accounts so `engine._account_allocation()` honors the synced `equity_pct`
 * - Updates weighted `expense_ratio`
 * - Updates taxable `cost_basis` ONLY when every holding in that account has an explicit `cost_basis`
 * - Saves normalized `holdings` array on the matching account
 */
export function syncHoldingsToPlanConfig(
  config: unknown,
  holdings: ParsedHolding[],
  accountMapping?: Record<string, string>,
): SyncHoldingsSummary {
  const accountsRaw = getPath(config, "accounts");
  if (!Array.isArray(accountsRaw)) {
    return { updatedAccounts: 0, skippedAccounts: [], config };
  }

  const grouped = new Map<string, ParsedHolding[]>();
  for (const h of holdings) {
    const mappedId =
      accountMapping?.[h.account_id] ||
      (h.account_name ? accountMapping?.[h.account_name] : undefined) ||
      h.account_id;
    const bucket = grouped.get(mappedId) ?? [];
    bucket.push({ ...h, account_id: mappedId });
    grouped.set(mappedId, bucket);
  }

  const knownIds = new Set(accountsRaw.map((a) => String((a as Record<string, unknown>).id)));
  const skippedAccounts = [...grouped.keys()].filter((id) => !knownIds.has(id));
  let updatedAccounts = 0;

  const nextAccounts = accountsRaw.map((raw) => {
    const rawObj = raw as Record<string, unknown>;
    const id = String(rawObj.id ?? "");
    const acctHoldings = grouped.get(id);
    if (!acctHoldings || acctHoldings.length === 0) return { ...rawObj };

    const type = String(rawObj.type ?? "other");
    const isNonInvestment = NON_INVESTMENT_ACCOUNT_TYPES.has(type);
    const shouldClearAssetClass =
      !isNonInvestment && (rawObj.asset_class === "equity" || rawObj.asset_class === "bond");

    const { asset_class: existingClass, ...rest } = rawObj;
    const acct: Record<string, unknown> =
      shouldClearAssetClass || existingClass === undefined
        ? { ...rest }
        : { ...rest, asset_class: existingClass };

    updatedAccounts++;
    const totalValue = acctHoldings.reduce(
      (sum, h) => sum + Math.max(0, Number(h.market_value) || 0),
      0,
    );
    const equityValue = acctHoldings.reduce((sum, h) => {
      if (["us_equity", "intl_equity", "reit"].includes(h.asset_class)) {
        return sum + Math.max(0, Number(h.market_value) || 0);
      }
      return sum;
    }, 0);
    const weightedEr =
      totalValue > 0
        ? acctHoldings.reduce(
            (sum, h) =>
              sum +
              Math.max(0, Number(h.market_value) || 0) * Math.max(0, Number(h.expense_ratio) || 0),
            0,
          ) / totalValue
        : Number(acct.expense_ratio ?? 0);

    acct.balance = Number(totalValue.toFixed(2));
    acct.expense_ratio = Number(weightedEr.toFixed(6));

    if (!isNonInvestment && totalValue > 0) {
      acct.equity_pct = Number(Math.max(0, Math.min(1, equityValue / totalValue)).toFixed(4));
    }

    const tax = String(acct.tax_treatment ?? "taxable");
    if (tax === "taxable" && !isNonInvestment) {
      const allHaveBasis = acctHoldings.every(
        (h) =>
          typeof h.cost_basis === "number" && Number.isFinite(h.cost_basis) && h.cost_basis >= 0,
      );
      if (allHaveBasis) {
        acct.cost_basis = Number(
          acctHoldings.reduce((sum, h) => sum + Number(h.cost_basis ?? 0), 0).toFixed(2),
        );
      }
    }

    acct.holdings = acctHoldings.map((h) => ({
      account_id: id,
      ticker: h.ticker,
      name: h.name ?? h.ticker,
      asset_class: h.asset_class,
      shares: h.shares ?? 0,
      price: h.price ?? 0,
      market_value: h.market_value,
      ...(typeof h.cost_basis === "number" && Number.isFinite(h.cost_basis)
        ? { cost_basis: h.cost_basis }
        : {}),
      expense_ratio: h.expense_ratio ?? 0,
    }));

    return acct;
  });

  return {
    updatedAccounts,
    skippedAccounts,
    config: setPath(config, "accounts", nextAccounts),
  };
}
