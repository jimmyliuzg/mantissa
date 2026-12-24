import {
  EngineRpcUnavailableError,
  type HoldingsAnalyzeResult,
  type RunResult,
  analyzeHoldings,
  hasRpcSupport,
} from "@engine";
import { useCallback, useEffect, useState } from "preact/hooks";
import { fmtMoney, fmtPct } from "../../lib/format";
import { items } from "../../lib/guided-editor";
import {
  type HoldingAssetClass,
  type ParsedHolding,
  parseHoldingsCsv,
  syncHoldingsToPlanConfig,
} from "../../lib/holdings-csv";
import type { PlanStore } from "../../state/plan-store";

const ASSET_CLASS_LABELS: Record<string, string> = {
  us_equity: "U.S. Equity",
  intl_equity: "International Equity",
  bond: "Bonds / Fixed Income",
  cash: "Cash / Money Market",
  reit: "REITs",
  other: "Other",
};

function initialHoldingsFromConfig(config: unknown): ParsedHolding[] {
  const accounts = items(config, "accounts");
  const out: ParsedHolding[] = [];
  for (const acct of accounts) {
    const id = String(acct.id ?? "");
    const raw = acct.holdings;
    if (!Array.isArray(raw)) continue;
    for (const h of raw) {
      if (!h || typeof h !== "object") continue;
      const rec = h as Record<string, unknown>;
      out.push({
        account_id: String(rec.account_id ?? id),
        ticker: String(rec.ticker ?? ""),
        name: String(rec.name ?? rec.ticker ?? ""),
        asset_class: String(rec.asset_class ?? "us_equity") as HoldingAssetClass,
        shares: Number(rec.shares ?? 0),
        price: Number(rec.price ?? 0),
        market_value: Number(rec.market_value ?? 0),
        ...(typeof rec.cost_basis === "number" ? { cost_basis: rec.cost_basis } : {}),
        expense_ratio: Number(rec.expense_ratio ?? 0),
      });
    }
  }
  return out;
}

export function InvestmentsToday({
  store,
  result,
}: {
  store: PlanStore;
  result?: RunResult | null;
}) {
  const config = store.config.value;
  const accounts = items(config, "accounts").filter(
    (a) => !["real_estate", "vehicle"].includes(String(a.type ?? "")),
  );
  const defaultAccountId = String(accounts[0]?.id ?? "brokerage");

  const [holdings, setHoldings] = useState<ParsedHolding[]>(() =>
    initialHoldingsFromConfig(config),
  );
  const [csvText, setCsvText] = useState("");
  const [csvStatus, setCsvStatus] = useState("");
  const [targetAccountId, setTargetAccountId] = useState(defaultAccountId);
  const [targetEquityPct, setTargetEquityPct] = useState(() => {
    const eff = result?.cashFlow[0]?.effectiveEquityPct;
    return typeof eff === "number" ? Math.round(eff * 100) : 70;
  });
  const [analysis, setAnalysis] = useState<HoldingsAnalyzeResult | null>(null);
  const [analyzeError, setAnalyzeError] = useState("");
  const [analyzing, setAnalyzing] = useState(false);
  const [syncMessage, setSyncMessage] = useState("");

  // Manual entry state
  const [mAccountId, setMAccountId] = useState(defaultAccountId);
  const [mTicker, setMTicker] = useState("VTI");
  const [mName, setMName] = useState("Vanguard Total Stock Market ETF");
  const [mClass, setMClass] = useState<HoldingAssetClass>("us_equity");
  const [mValue, setMValue] = useState(50_000);
  const [mBasis, setMBasis] = useState("");
  const [mErPct, setMErPct] = useState(0.03);

  const runAnalysis = useCallback(
    async (itemsToAnalyze: ParsedHolding[]) => {
      if (itemsToAnalyze.length === 0) {
        setAnalysis(null);
        return;
      }
      setAnalyzing(true);
      setAnalyzeError("");
      try {
        const res = await analyzeHoldings(config, {
          holdings: itemsToAnalyze,
          target_equity_pct: targetEquityPct / 100,
        });
        setAnalysis(res);
      } catch (caught) {
        if (caught instanceof EngineRpcUnavailableError) {
          setAnalyzeError("Portfolio analytics require the Python engine RPC worker.");
        } else {
          setAnalyzeError(caught instanceof Error ? caught.message : String(caught));
        }
      } finally {
        setAnalyzing(false);
      }
    },
    [config, targetEquityPct],
  );

  useEffect(() => {
    if (hasRpcSupport() && holdings.length > 0) {
      void runAnalysis(holdings);
    }
  }, [holdings, runAnalysis]);

  const handleImportCsv = (rawText: string) => {
    const parsed = parseHoldingsCsv(rawText, targetAccountId || defaultAccountId);
    if (parsed.holdings.length > 0) {
      setHoldings((prev) => [...prev, ...parsed.holdings]);
      setCsvStatus(
        `Imported ${parsed.holdings.length} holding(s) (${parsed.detectedFormat} format).`,
      );
      setSyncMessage("");
    } else {
      setCsvStatus(parsed.warnings.join(" ") || "No holdings parsed.");
    }
  };

  const handleSyncToPlan = () => {
    const summary = syncHoldingsToPlanConfig(config, holdings);
    store.replaceConfig(summary.config);
    const skippedSuffix =
      summary.skippedAccounts.length > 0
        ? ` Unmatched account IDs skipped: ${summary.skippedAccounts.join(", ")}.`
        : "";
    setSyncMessage(
      `Synced ${summary.updatedAccounts} account(s) to My Plan (balances, equity %, expense ratios, and holdings updated).${skippedSuffix}`,
    );
  };

  const totalLocalValue = holdings.reduce((sum, h) => sum + (Number(h.market_value) || 0), 0);

  return (
    <div class="plan-page">
      <section class="panel">
        <div class="section-header-row">
          <div>
            <h2>
              Investments: Today{" "}
              <span class="pill">
                {holdings.length} holdings · {fmtMoney(totalLocalValue)}
              </span>
            </h2>
            <p class="muted small">
              Import brokerage CSVs locally (Fidelity, Vanguard, Schwab, Simplifi) or enter holdings
              manually to analyze asset mix, fee drag, concentration, and asset location.
            </p>
          </div>
          <div class="plan-toolbar__group">
            <button
              type="button"
              class="btn btn--primary btn--sm"
              disabled={holdings.length === 0}
              onClick={handleSyncToPlan}
            >
              Sync to My Plan
            </button>
            {holdings.length > 0 && (
              <button
                type="button"
                class="btn btn--sm btn--ghost"
                onClick={() => {
                  setHoldings([]);
                  setAnalysis(null);
                  setSyncMessage("");
                }}
              >
                Clear holdings
              </button>
            )}
          </div>
        </div>

        {syncMessage && (
          <output class="coverage-notice" style={{ marginBottom: "12px", display: "block" }}>
            {syncMessage}
          </output>
        )}

        <div class="editor-grid">
          <label class="row">
            <span>Default account for CSV rows</span>
            <select
              value={targetAccountId}
              onChange={(e) => setTargetAccountId(e.currentTarget.value)}
            >
              {accounts.map((a) => (
                <option key={String(a.id)} value={String(a.id)}>
                  {String(a.name ?? a.id)} ({String(a.id)})
                </option>
              ))}
            </select>
          </label>
          <label class="row">
            <span>Upload brokerage CSV (100% local)</span>
            <input
              type="file"
              accept=".csv,text/csv"
              onChange={async (e) => {
                const file = e.currentTarget.files?.[0];
                if (!file) return;
                const text = await file.text();
                setCsvText(text);
                handleImportCsv(text);
              }}
            />
          </label>
          <label class="row">
            <span>Target equity mix (%)</span>
            <input
              type="number"
              min={0}
              max={100}
              step={5}
              value={targetEquityPct}
              onInput={(e) =>
                setTargetEquityPct(Math.max(0, Math.min(100, Number(e.currentTarget.value) || 0)))
              }
            />
          </label>
        </div>

        <details class="nested-details" style={{ marginTop: "10px" }}>
          <summary>Paste CSV text</summary>
          <textarea
            class="advanced-json"
            rows={4}
            placeholder="Symbol,Description,Current Value,Cost Basis Total,Expense Ratio,Asset Class"
            value={csvText}
            onInput={(e) => setCsvText(e.currentTarget.value)}
            style={{ marginTop: "8px" }}
          />
          <button
            type="button"
            class="btn btn--sm"
            style={{ marginTop: "6px" }}
            onClick={() => handleImportCsv(csvText)}
          >
            Parse CSV
          </button>
        </details>

        {csvStatus && (
          <p class="muted small" style={{ marginTop: "8px" }}>
            {csvStatus}
          </p>
        )}

        <details class="nested-details" style={{ marginTop: "10px" }}>
          <summary>Add holding manually</summary>
          <div class="editor-grid editor-grid--3col" style={{ marginTop: "8px" }}>
            <label class="row">
              <span>Account</span>
              <select value={mAccountId} onChange={(e) => setMAccountId(e.currentTarget.value)}>
                {accounts.map((a) => (
                  <option key={String(a.id)} value={String(a.id)}>
                    {String(a.name ?? a.id)}
                  </option>
                ))}
              </select>
            </label>
            <label class="row">
              <span>Ticker</span>
              <input
                type="text"
                value={mTicker}
                onInput={(e) => setMTicker(e.currentTarget.value)}
              />
            </label>
            <label class="row">
              <span>Name</span>
              <input type="text" value={mName} onInput={(e) => setMName(e.currentTarget.value)} />
            </label>
            <label class="row">
              <span>Asset class</span>
              <select
                value={mClass}
                onChange={(e) => setMClass(e.currentTarget.value as HoldingAssetClass)}
              >
                {Object.entries(ASSET_CLASS_LABELS).map(([k, lbl]) => (
                  <option key={k} value={k}>
                    {lbl}
                  </option>
                ))}
              </select>
            </label>
            <label class="row">
              <span>Market value ($)</span>
              <input
                type="number"
                min={0}
                step="any"
                value={mValue}
                onInput={(e) => setMValue(Math.max(0, Number(e.currentTarget.value) || 0))}
              />
            </label>
            <label class="row">
              <span>Cost basis ($ · optional)</span>
              <input
                type="number"
                min={0}
                step="any"
                placeholder="Preserve existing if blank"
                value={mBasis}
                onInput={(e) => setMBasis(e.currentTarget.value)}
              />
            </label>
            <label class="row">
              <span>Expense ratio (%)</span>
              <input
                type="number"
                min={0}
                max={5}
                step={0.01}
                value={mErPct}
                onInput={(e) => setMErPct(Math.max(0, Number(e.currentTarget.value) || 0))}
              />
            </label>
          </div>
          <button
            type="button"
            class="btn btn--sm btn--primary"
            style={{ marginTop: "8px" }}
            onClick={() => {
              const parsedBasis = mBasis.trim() !== "" ? Number(mBasis) : undefined;
              const nextHolding: ParsedHolding = {
                account_id: mAccountId || defaultAccountId,
                ticker: mTicker.trim().toUpperCase() || "CUSTOM",
                name: mName.trim() || mTicker.trim() || "Holding",
                asset_class: mClass,
                shares: 0,
                price: 0,
                market_value: mValue,
                ...(parsedBasis !== undefined && Number.isFinite(parsedBasis)
                  ? { cost_basis: parsedBasis }
                  : {}),
                expense_ratio: mErPct / 100,
              };
              setHoldings((prev) => [...prev, nextHolding]);
              setSyncMessage("");
            }}
          >
            + Add holding
          </button>
        </details>
      </section>

      {holdings.length > 0 && (
        <section class="panel">
          <div class="section-header-row">
            <h2>Imported &amp; Manual Holdings</h2>
            <button
              type="button"
              class="btn btn--sm"
              disabled={analyzing}
              onClick={() => void runAnalysis(holdings)}
            >
              {analyzing ? "Analyzing…" : "Analyze holdings"}
            </button>
          </div>
          <div class="table-wrap">
            <table class="review-data-table">
              <thead>
                <tr>
                  <th>Account</th>
                  <th>Ticker</th>
                  <th>Name</th>
                  <th>Asset Class</th>
                  <th class="num-col">Market Value</th>
                  <th class="num-col">Cost Basis</th>
                  <th class="num-col">ER</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {holdings.map((h, idx) => (
                  <tr key={`${h.account_id}-${h.ticker}-${idx}`}>
                    <td>
                      <select
                        aria-label={`Account for ${h.ticker}`}
                        value={h.account_id}
                        onChange={(e) => {
                          const val = e.currentTarget.value;
                          setHoldings((prev) =>
                            prev.map((item, i) =>
                              i === idx ? { ...item, account_id: val } : item,
                            ),
                          );
                        }}
                      >
                        {accounts.map((a) => (
                          <option key={String(a.id)} value={String(a.id)}>
                            {String(a.name ?? a.id)}
                          </option>
                        ))}
                        {!accounts.some((a) => String(a.id) === h.account_id) && (
                          <option value={h.account_id}>{h.account_id}</option>
                        )}
                      </select>
                    </td>
                    <th class="mono">{h.ticker}</th>
                    <td>{h.name}</td>
                    <td>{ASSET_CLASS_LABELS[h.asset_class] ?? h.asset_class}</td>
                    <td class="num-col mono">{fmtMoney(h.market_value)}</td>
                    <td class="num-col mono">
                      {typeof h.cost_basis === "number" ? fmtMoney(h.cost_basis) : "—"}
                    </td>
                    <td class="num-col mono">{((h.expense_ratio ?? 0) * 100).toFixed(2)}%</td>
                    <td>
                      <button
                        type="button"
                        class="btn btn--sm"
                        onClick={() => setHoldings((prev) => prev.filter((_, i) => i !== idx))}
                      >
                        Remove
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {analyzeError && (
            <output class="muted small" style={{ marginTop: "8px", display: "block" }}>
              {analyzeError}
            </output>
          )}
        </section>
      )}

      {analysis && (
        <>
          <section class="panel">
            <h2>Asset Mix, Fee Drag &amp; Concentration</h2>
            <div class="review-stats">
              <div class="review-stat">
                <span>Total analyzed value</span>
                <strong class="mono">{fmtMoney(analysis.total_value)}</strong>
              </div>
              <div class="review-stat">
                <span>Effective equity mix</span>
                <strong class="mono">
                  {fmtPct(analysis.effective_equity_pct)}
                  {analysis.target_equity_pct !== null
                    ? ` (target ${fmtPct(analysis.target_equity_pct)})`
                    : ""}
                </strong>
              </div>
              <div class="review-stat">
                <span>Weighted expense ratio</span>
                <strong class="mono">
                  {(analysis.fee_drag.weighted_expense_ratio * 100).toFixed(3)}% (
                  {fmtMoney(analysis.fee_drag.annual_fee_dollars)}/yr)
                </strong>
              </div>
              <div class="review-stat">
                <span>Projected 10-yr fee drag</span>
                <strong class="mono">{fmtMoney(analysis.fee_drag.projected_10yr_fee_drag)}</strong>
              </div>
            </div>

            <div class="review-columns" style={{ marginTop: "12px" }}>
              <div>
                <h3>Asset Class Breakdown</h3>
                <table class="review-data-table">
                  <thead>
                    <tr>
                      <th>Asset Class</th>
                      <th class="num-col">Dollars</th>
                      <th class="num-col">Share</th>
                    </tr>
                  </thead>
                  <tbody>
                    {Object.entries(analysis.asset_mix).map(([cls, slice]) => (
                      <tr key={cls}>
                        <th>{ASSET_CLASS_LABELS[cls] ?? cls}</th>
                        <td class="num-col mono">{fmtMoney(slice.dollars)}</td>
                        <td class="num-col mono">{fmtPct(slice.pct)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div>
                <h3>Tax Diversification</h3>
                <table class="review-data-table">
                  <thead>
                    <tr>
                      <th>Tax Bucket</th>
                      <th class="num-col">Dollars</th>
                      <th class="num-col">Share</th>
                    </tr>
                  </thead>
                  <tbody>
                    {Object.entries(analysis.tax_diversification).map(([bucket, slice]) => (
                      <tr key={bucket}>
                        <th>{bucket}</th>
                        <td class="num-col mono">{fmtMoney(slice.dollars)}</td>
                        <td class="num-col mono">{fmtPct(slice.pct)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {analysis.concentration.concentrated_tickers.length > 0 && (
              <div style={{ marginTop: "12px" }}>
                <h3>Concentration Risk Alerts</h3>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
                  {analysis.concentration.concentrated_tickers.map((ct) => (
                    <span key={ct.ticker} class="pill">
                      {ct.ticker}: {fmtPct(ct.weight_pct)} ({ct.severity})
                    </span>
                  ))}
                </div>
              </div>
            )}
          </section>

          {analysis.asset_location_recommendations.length > 0 && (
            <section class="panel">
              <h2>Asset Location Recommendations</h2>
              <div class="table-wrap">
                <table class="review-data-table">
                  <thead>
                    <tr>
                      <th>Account</th>
                      <th>Tax Bucket</th>
                      <th>Current Class</th>
                      <th>Rationale</th>
                    </tr>
                  </thead>
                  <tbody>
                    {analysis.asset_location_recommendations.map((rec) => (
                      <tr key={rec.account_id}>
                        <th>{rec.account_name}</th>
                        <td>{rec.tax_treatment}</td>
                        <td>{rec.current_asset_class}</td>
                        <td>{rec.rationale}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}
