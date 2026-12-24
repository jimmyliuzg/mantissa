import { type RunResult, engine } from "@engine";
import { useEffect, useMemo, useState } from "preact/hooks";
import { CashFlowChart } from "../components/cash-flow-chart";
import { ESTATE_CHECKLIST_ITEMS } from "../components/editors/estate-checklist";
import { MonteCarloFan } from "../components/monte-carlo-fan";
import { getPath } from "../lib/config-edit";
import { downloadFile, markdownReport } from "../lib/export";
import { fmtMoney, fmtPct } from "../lib/format";
import { items } from "../lib/guided-editor";
import { loadScenarioWorkspace } from "../lib/scenarios";
import { loadInitial } from "./viewer";

export function FullPlanPage({
  initialConfig,
  initialResult,
}: {
  initialConfig?: unknown;
  initialResult?: RunResult | null;
}) {
  const resolved = useMemo(() => {
    if (initialConfig) {
      return {
        config: initialConfig,
        sims: 100,
        seed: 42,
        method: "gaussian" as const,
        macroScenario: "mean" as const,
        stochastic: false,
        result: initialResult ?? null,
      };
    }
    const init = loadInitial();
    const ws = loadScenarioWorkspace(init.config, Boolean(init.isShared));
    const active = ws.scenarios.find((s) => s.id === ws.activeId);
    const activeConfig = active?.config ?? init.config;
    return {
      config: activeConfig,
      sims: Math.min(init.sims, 250),
      seed: init.seed,
      method: init.method ?? "gaussian",
      macroScenario: init.macroScenario ?? "mean",
      stochastic: Boolean(init.stochastic),
      result: initialResult ?? (init.kind === "snapshot" && init.result ? init.result : null),
    };
  }, [initialConfig, initialResult]);

  const [result, setResult] = useState<RunResult | null>(resolved.result);
  const [loading, setLoading] = useState(!resolved.result);
  const [error, setError] = useState("");

  useEffect(() => {
    if (resolved.result) {
      setResult(resolved.result);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError("");
    (async () => {
      if (!engine.isReady()) await engine.bootstrap();
      const res = await engine.run(resolved.config, {
        simulations: resolved.sims,
        method: resolved.method,
        seed: resolved.seed,
        scenario: resolved.macroScenario,
        stochastic: resolved.stochastic,
      });
      if (!cancelled) setResult(res);
    })()
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [resolved]);

  const config = resolved.config;
  const name = String(getPath(config, "name") || "Retirement plan");
  const accounts = items(config, "accounts");
  const incomeStreams = items(config, "income_streams");
  const expenses = items(config, "expenses");
  const mortgages = items(config, "mortgages");
  const debts = items(config, "debts");
  const reverseMortgages = items(config, "reverse_mortgages");
  const rothConversions = items(config, "roth_conversions");
  const retirementYear = Number(
    String(getPath(config, "primary.retirement_date") ?? "").slice(0, 4),
  );
  const validRetYear = Number.isFinite(retirementYear) ? retirementYear : undefined;
  const legacyGoal = Number(getPath(config, "legacy_goal") ?? 0);
  const survivorRatio = Number(getPath(config, "survivor_expense_ratio") ?? 0.75);
  const estateChecklist = (getPath(config, "input_metadata.estate_checklist") ?? {}) as Record<
    string,
    boolean
  >;

  const units = result?.outcomes
    ? result.outcomes.monetary_convention === "real"
      ? `${result.outcomes.base_year} purchasing power`
      : "nominal dollars"
    : String(getPath(config, "monetary_convention") ?? "real");

  return (
    <article class="full-plan-page">
      <div class="full-plan-toolbar no-print">
        <div class="plan-toolbar__group">
          <a class="btn btn--sm" href="#/review">
            ← Back to Workspace
          </a>
          <nav class="full-plan-jump" aria-label="Report sections">
            <a href="#sec-summary">Summary</a>
            <a href="#sec-accounts">Accounts &amp; Debt</a>
            <a href="#sec-income-expenses">Income &amp; Spending</a>
            <a href="#sec-cashflow">Cash Flow</a>
            <a href="#sec-taxes-rmd">Taxes &amp; RMDs</a>
            <a href="#sec-estate">Estate &amp; Checklist</a>
          </nav>
        </div>
        <div class="plan-toolbar__group">
          {result && (
            <button
              type="button"
              class="btn btn--sm"
              onClick={() =>
                downloadFile(
                  markdownReport(name, result),
                  "full-retirement-plan.md",
                  "text/markdown",
                )
              }
            >
              Download Markdown
            </button>
          )}
          <button type="button" class="btn btn--sm btn--primary" onClick={() => window.print()}>
            Print / Save PDF
          </button>
        </div>
      </div>

      <header class="panel full-plan-header">
        <h1>{name} — Full Retirement Plan Report</h1>
        <p class="muted small">
          Generated locally on {new Date().toLocaleDateString()} · Monetary units: {units} ·{" "}
          {result
            ? `${result.kpis.numSimulations} ${result.mc.method} simulations`
            : "Loading projection…"}
        </p>
      </header>

      {loading && (
        <output class="panel block-status">
          Running full-plan projection for printable report…
        </output>
      )}
      {error && (
        <p class="panel error" role="alert">
          {error}
        </p>
      )}

      {result && (
        <>
          <section id="sec-summary" class="panel">
            <h2>1. Executive Summary &amp; Monte Carlo Outcomes</h2>
            <div class="insight-kpi-grid">
              <div class="insight-kpi-card">
                <span class="small muted">Adjusted budget funded</span>
                <strong>
                  {fmtPct(result.outcomes?.adjusted_spending_met_rate ?? result.kpis.successRate)}
                </strong>
              </div>
              <div class="insight-kpi-card">
                <span class="small muted">Planned spending met</span>
                <strong>
                  {result.outcomes ? fmtPct(result.outcomes.planned_spending_met_rate) : "—"}
                </strong>
              </div>
              <div class="insight-kpi-card">
                <span class="small muted">Median final net worth</span>
                <strong>{fmtMoney(result.kpis.medianFinalNetWorth)}</strong>
              </div>
              <div class="insight-kpi-card">
                <span class="small muted">P10 / P90 final net worth</span>
                <strong>
                  {fmtMoney(result.kpis.p10FinalNetWorth)} /{" "}
                  {fmtMoney(result.kpis.p90FinalNetWorth)}
                </strong>
              </div>
              <div class="insight-kpi-card">
                <span class="small muted">Median lifetime taxes</span>
                <strong>{fmtMoney(result.kpis.medianLifetimeTaxes)}</strong>
              </div>
            </div>
            <div style={{ marginTop: "12px" }}>
              <MonteCarloFan
                percentiles={result.mc.percentiles}
                cashFlow={result.cashFlow}
                medianFinal={result.kpis.medianFinalNetWorth}
                yearlyPercentiles={result.mc.yearlyPercentiles}
                retirementYear={validRetYear}
                legacyGoal={legacyGoal}
              />
            </div>
          </section>

          <section id="sec-accounts" class="panel">
            <h2>2. Accounts, Mortgages &amp; Debt Schedule</h2>
            <div class="table-wrap">
              <table class="review-data-table">
                <thead>
                  <tr>
                    <th>Account</th>
                    <th>Type</th>
                    <th>Tax treatment</th>
                    <th>Owner</th>
                    <th class="num-col">Balance</th>
                    <th class="num-col">Annual contrib.</th>
                  </tr>
                </thead>
                <tbody>
                  {accounts.map((a) => (
                    <tr key={String(a.id ?? a.name)}>
                      <th>{String(a.name ?? a.id)}</th>
                      <td>{String(a.type ?? "—")}</td>
                      <td>{String(a.tax_treatment ?? "—")}</td>
                      <td>{String(a.owner ?? "primary")}</td>
                      <td class="num-col">{fmtMoney(Number(a.balance ?? 0))}</td>
                      <td class="num-col">{fmtMoney(Number(a.annual_contribution ?? 0))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {(mortgages.length > 0 || debts.length > 0 || reverseMortgages.length > 0) && (
              <div class="table-wrap" style={{ marginTop: "12px" }}>
                <table class="review-data-table">
                  <caption>Liabilities &amp; Home Equity Lines</caption>
                  <thead>
                    <tr>
                      <th>Item</th>
                      <th>Kind</th>
                      <th class="num-col">Balance / Limit</th>
                      <th class="num-col">Rate</th>
                      <th class="num-col">Monthly / Annual</th>
                    </tr>
                  </thead>
                  <tbody>
                    {mortgages.map((m) => (
                      <tr key={String(m.id ?? m.name)}>
                        <th>{String(m.name ?? "Mortgage")}</th>
                        <td>Mortgage</td>
                        <td class="num-col">{fmtMoney(Number(m.balance ?? 0))}</td>
                        <td class="num-col">{fmtPct(Number(m.interest_rate ?? 0))}</td>
                        <td class="num-col">{fmtMoney(Number(m.monthly_payment ?? 0))}/mo</td>
                      </tr>
                    ))}
                    {debts.map((d) => (
                      <tr key={String(d.id ?? d.name)}>
                        <th>{String(d.name ?? "Debt")}</th>
                        <td>{String(d.debt_type ?? "debt")}</td>
                        <td class="num-col">{fmtMoney(Number(d.balance ?? 0))}</td>
                        <td class="num-col">{fmtPct(Number(d.interest_rate ?? 0))}</td>
                        <td class="num-col">{fmtMoney(Number(d.monthly_payment ?? 0))}/mo</td>
                      </tr>
                    ))}
                    {reverseMortgages.map((rm) => (
                      <tr key={String(rm.id ?? rm.name)}>
                        <th>{String(rm.name ?? "HECM")}</th>
                        <td>Reverse Mortgage</td>
                        <td class="num-col">
                          {Number(rm.initial_principal_limit ?? 0) > 0
                            ? fmtMoney(Number(rm.initial_principal_limit))
                            : `${fmtPct(Number(rm.ltv_pct ?? 0.5))} LTV`}
                        </td>
                        <td class="num-col">{fmtPct(Number(rm.interest_rate ?? 0.065))}</td>
                        <td class="num-col">{fmtMoney(Number(rm.annual_draw ?? 0))}/yr</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section id="sec-income-expenses" class="panel">
            <h2>3. Income Streams &amp; Planned Spending</h2>
            <div class="table-wrap">
              <table class="review-data-table">
                <caption>Income streams ({incomeStreams.length})</caption>
                <thead>
                  <tr>
                    <th>Stream</th>
                    <th>Type</th>
                    <th>Owner</th>
                    <th>Dates</th>
                    <th class="num-col">Monthly</th>
                  </tr>
                </thead>
                <tbody>
                  {incomeStreams.map((s) => (
                    <tr key={String(s.id ?? s.name)}>
                      <th>{String(s.name ?? s.id)}</th>
                      <td>{String(s.stream_type ?? (s.is_w2 ? "w2" : "other"))}</td>
                      <td>{String(s.owner ?? "primary")}</td>
                      <td>
                        {String(s.start_date ?? "")} → {String(s.end_date ?? "")}
                      </td>
                      <td class="num-col">{fmtMoney(Number(s.monthly_amount ?? 0))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div class="table-wrap" style={{ marginTop: "12px" }}>
              <table class="review-data-table">
                <caption>Planned expenses ({expenses.length})</caption>
                <thead>
                  <tr>
                    <th>Expense</th>
                    <th>Dates</th>
                    <th>Cadence</th>
                    <th class="num-col">Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {expenses.map((e) => (
                    <tr key={String(e.id ?? e.name)}>
                      <th>{String(e.name ?? e.id)}</th>
                      <td>
                        {String(e.start_date ?? "")} → {String(e.end_date ?? "")}
                      </td>
                      <td>
                        {e.repeat_every_years
                          ? `Every ${e.repeat_every_years} yrs`
                          : Number(e.one_time_amount ?? 0) > 0
                            ? "One-time"
                            : "Monthly"}
                      </td>
                      <td class="num-col">
                        {Number(e.one_time_amount ?? 0) > 0
                          ? fmtMoney(Number(e.one_time_amount))
                          : `${fmtMoney(Number(e.monthly_amount ?? 0))}/mo`}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section id="sec-cashflow" class="panel">
            <h2>4. Annual Cash Flow &amp; Net Worth Projection</h2>
            <CashFlowChart rows={result.cashFlow} retirementYear={validRetYear} />
            <div class="table-wrap" style={{ marginTop: "12px" }}>
              <table class="review-data-table">
                <thead>
                  <tr>
                    <th>Year</th>
                    <th>Age</th>
                    <th class="num-col">Income</th>
                    <th class="num-col">Spending</th>
                    <th class="num-col">Taxes</th>
                    <th class="num-col">Withdrawals</th>
                    <th class="num-col">Net flow</th>
                    <th class="num-col">Net worth</th>
                  </tr>
                </thead>
                <tbody>
                  {result.cashFlow.map((row) => (
                    <tr key={row.year}>
                      <th>{row.year}</th>
                      <td>
                        {row.spouseAge !== null
                          ? `${row.primaryAge}/${row.spouseAge}`
                          : row.primaryAge}
                      </td>
                      <td class="num-col">{fmtMoney(row.income)}</td>
                      <td class="num-col">{fmtMoney(row.expenses)}</td>
                      <td class="num-col">{fmtMoney(row.taxes)}</td>
                      <td class="num-col">{fmtMoney(row.withdrawals ?? 0)}</td>
                      <td class="num-col">{fmtMoney(row.netCashFlow)}</td>
                      <td class="num-col">{fmtMoney(row.netWorth)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section id="sec-taxes-rmd" class="panel">
            <h2>5. Taxes, RMDs, IRMAA &amp; Roth Conversions</h2>
            <p class="muted small">
              Configured Roth conversion rules: {rothConversions.length}. Cumulative deterministic
              taxes: <strong>{fmtMoney(result.cashFlow.reduce((s, r) => s + r.taxes, 0))}</strong> ·
              Cumulative RMDs:{" "}
              <strong>
                {fmtMoney(result.cashFlow.reduce((s, r) => s + (r.rmdTotal ?? 0), 0))}
              </strong>{" "}
              · Lifetime IRMAA:{" "}
              <strong>
                {fmtMoney(result.cashFlow.reduce((s, r) => s + (r.irmaaSurcharge ?? 0), 0))}
              </strong>
            </p>
            <div class="table-wrap">
              <table class="review-data-table">
                <thead>
                  <tr>
                    <th>Year</th>
                    <th>Filing</th>
                    <th class="num-col">Federal</th>
                    <th class="num-col">State</th>
                    <th class="num-col">Payroll</th>
                    <th class="num-col">IRMAA</th>
                    <th class="num-col">RMD</th>
                    <th class="num-col">Roth Conv.</th>
                  </tr>
                </thead>
                <tbody>
                  {result.cashFlow.map((r) => (
                    <tr key={r.year}>
                      <th>{r.year}</th>
                      <td>{r.filingStatus ? r.filingStatus.toUpperCase() : "—"}</td>
                      <td class="num-col">{fmtMoney(r.federalTax ?? 0)}</td>
                      <td class="num-col">{fmtMoney(r.stateTax ?? 0)}</td>
                      <td class="num-col">{fmtMoney(r.payrollTax ?? 0)}</td>
                      <td class="num-col">{fmtMoney(r.irmaaSurcharge ?? 0)}</td>
                      <td class="num-col">{fmtMoney(r.rmdTotal ?? 0)}</td>
                      <td class="num-col">{fmtMoney(r.rothConversionsExecuted ?? 0)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section id="sec-estate" class="panel">
            <h2>6. Estate Plan, Checklist &amp; Model Disclosures</h2>
            <p class="small">
              Legacy target: <strong>{fmtMoney(legacyGoal)}</strong> · Survivor expense ratio:{" "}
              <strong>{fmtPct(survivorRatio)}</strong> · Terminal net worth after estate tax:{" "}
              <strong>
                {fmtMoney(
                  result.cashFlow.at(-1)?.netWorthAfterEstate ??
                    result.cashFlow.at(-1)?.netWorth ??
                    0,
                )}
              </strong>
            </p>
            <ul class="full-plan-checklist">
              {ESTATE_CHECKLIST_ITEMS.map((item) => (
                <li key={item.key}>
                  <span>{estateChecklist[item.key] ? "☑" : "☐"}</span> {item.label}
                </li>
              ))}
            </ul>

            {result.warnings.length > 0 && (
              <div style={{ marginTop: "12px" }}>
                <h3>Model Limitations &amp; Warnings</h3>
                <ul>
                  {result.warnings.map((w) => (
                    <li key={`${w.category}-${w.year ?? "all"}-${w.message}`} class="small">
                      {w.message}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>
        </>
      )}
    </article>
  );
}
