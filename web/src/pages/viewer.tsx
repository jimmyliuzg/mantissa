import type { McPercentilePoint, RunResult } from "@engine";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { CashFlowChart } from "../components/cash-flow-chart";
import { CashFlowSankey } from "../components/cash-flow-sankey";
import { ConfigDrawer } from "../components/config-drawer";
import { KpiRow } from "../components/kpi-row";
import { ModelWarnings } from "../components/model-warnings";
import { MonteCarloFan } from "../components/monte-carlo-fan";
import { OutcomeSummary, SpendingDetail } from "../components/outcome-summary";
import { PlanComparison } from "../components/plan-comparison";
import { PlanReview } from "../components/plan-review";
import { PortfolioChart } from "../components/portfolio-chart";
import { RothConversionExplorer } from "../components/roth-conversion-explorer";
import { RunBadge, RunProgress } from "../components/run-progress";
import { ShareBar } from "../components/share-bar";
import { SocialSecurityExplorer } from "../components/ss-claiming-explorer";
import { TaxLedger } from "../components/tax-ledger";
import { WhatIfExplorer } from "../components/what-if-explorer";
import { getPath } from "../lib/config-edit";
import { validateConfig } from "../lib/config-validation";
import {
  clearDrafts,
  rememberedPlan,
  remembersPlan,
  saveDraft,
  setRememberPlan,
} from "../lib/drafts";
import { cashFlowCsv, downloadFile, markdownReport } from "../lib/export";
import { focusConfigField } from "../lib/guided-editor";
import { decodeConfig, decodeSnapshot, readShareFromLocation } from "../lib/share-codec";
import { type PlanStore, createPlanStore } from "../state/plan-store";
import "./viewer.css";

type ResultsTab = "overview" | "cashflow" | "explorers" | "ledger" | "whatif";

type InitialState = {
  kind: "config" | "snapshot";
  config: unknown;
  sims: number;
  seed: number;
  result?: RunResult;
  reviewed?: boolean;
};

export function loadInitial(): InitialState {
  const share = readShareFromLocation();
  if (share) {
    if (share.kind === "snapshot") {
      const decoded = decodeSnapshot(share.hash);
      return {
        kind: "snapshot",
        config: decoded.config,
        sims: decoded.sims,
        seed: decoded.seed,
        result: decoded.result,
      };
    }
    const decoded = decodeConfig(share.hash);
    return {
      kind: "config",
      config: decoded.config,
      sims: decoded.sims,
      seed: decoded.seed,
    };
  }
  const raw = sessionStorage.getItem("mantissa:config");
  if (raw) {
    const config = validateConfig(JSON.parse(raw));
    let sims = 1000;
    let seed = 42;
    try {
      const options = JSON.parse(sessionStorage.getItem("mantissa:run-options") ?? "{}");
      if ([500, 1000, 5000].includes(options.sims)) sims = options.sims;
      if (Number.isSafeInteger(options.seed)) seed = options.seed;
    } catch {
      /* Default settings remain valid. */
    }
    return {
      kind: "config",
      config,
      sims,
      seed,
      reviewed: sessionStorage.getItem("mantissa:reviewed-config") === JSON.stringify(config),
    };
  }
  const remembered = rememberedPlan();
  if (remembered) {
    const value = JSON.parse(remembered);
    const config = validateConfig(value.config);
    saveDraft(config, value.sims, value.seed);
    return {
      kind: "config",
      config,
      sims: [500, 1000, 5000].includes(value.sims) ? value.sims : 1000,
      seed: Number.isSafeInteger(value.seed) ? value.seed : 42,
    };
  }
  throw new Error("No saved plan is available. Start a plan or import an existing one.");
}

export function Viewer() {
  const loaded = useMemo(() => {
    try {
      return { initial: loadInitial(), error: "" };
    } catch (error) {
      return {
        initial: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }, []);
  const [review, setReview] = useState(
    loaded.initial?.kind === "config" && !loaded.initial.reviewed,
  );
  if (!loaded.initial)
    return (
      <section class="viewer">
        <h1>Could not open this plan</h1>
        <p class="error" role="alert">
          {loaded.error}
        </p>
        <p>Your existing local draft has not been replaced.</p>
        <a href="#/">Start, resume or import a plan</a>
      </section>
    );
  const initial = loaded.initial;
  if (review)
    return (
      <PlanReview
        config={initial.config}
        sims={initial.sims}
        onRun={() => {
          saveDraft(initial.config, initial.sims, initial.seed);
          sessionStorage.setItem("mantissa:reviewed-config", JSON.stringify(initial.config));
          setReview(false);
        }}
      />
    );
  return <ViewerBody initial={initial} />;
}

export function ViewerBody({ initial }: { initial: InitialState }) {
  const [store] = useState(() => {
    const s = createPlanStore(
      initial.config,
      initial.sims,
      initial.seed,
      initial.result?.mc.method ?? "gaussian",
    );
    if (initial.kind === "snapshot" && initial.result) {
      s.state.value = {
        kind: "ready",
        result: initial.result,
        runId: 0,
        runtimeMs: initial.result.runtimeMs,
      };
      s.isCurrent.value = true;
    } else s.draftSaved.value = saveDraft(initial.config, initial.sims, initial.seed);
    return s;
  });
  const state = store.state.value;
  const config = store.config.value;
  const sims = store.sims.value;
  const method = store.method.value;
  const seed = store.seed;
  const [snapshot, setSnapshot] = useState(initial.kind === "snapshot");
  const [mobilePanel, setMobilePanel] = useState<"results" | "edit">("results");
  const [activeTab, setActiveTab] = useState<ResultsTab>("overview");
  const [baselinePercentiles, setBaselinePercentiles] = useState<McPercentilePoint[]>([]);
  const [remember, setRemember] = useState(remembersPlan());
  const [storageError, setStorageError] = useState("");
  const [refineMessage, setRefineMessage] = useState("");
  const lastReady = useRef<RunResult | null>(initial.result ?? null);
  const resultConfig = useRef(initial.config);
  if (state.kind === "ready") {
    lastReady.current = state.result;
    if (store.isCurrent.value) resultConfig.current = config;
  }
  const previous = useRef({ config, sims, method, seed });
  const scheduledRun = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearScheduledRun = () => {
    if (scheduledRun.current !== null) {
      clearTimeout(scheduledRun.current);
      scheduledRun.current = null;
    }
  };
  const initialKind = initial.kind;
  useEffect(() => {
    if (initialKind !== "snapshot") void store.bootstrap();
    return () => {
      if (["loading", "running"].includes(store.state.value.kind)) store.cancel();
    };
  }, [initialKind, store]);
  useEffect(() => {
    if (
      previous.current.config === config &&
      previous.current.sims === sims &&
      previous.current.method === method &&
      previous.current.seed === seed
    )
      return;
    previous.current = { config, sims, method, seed };
    setSnapshot(false);
    // An edited shared plan becomes a local draft; reloading must not reopen
    // the original immutable URL payload over the user's changes.
    if (readShareFromLocation()) history.replaceState(null, "", `${location.pathname}#/review`);
    try {
      sessionStorage.setItem("mantissa:reviewed-config", JSON.stringify(config));
    } catch {
      /* Download remains available when storage is disabled. */
    }
    scheduledRun.current = setTimeout(() => {
      scheduledRun.current = null;
      void store.rerun();
    }, 600);
    return () => {
      if (scheduledRun.current !== null) {
        clearTimeout(scheduledRun.current);
        scheduledRun.current = null;
      }
    };
  }, [config, sims, method, seed, store]);

  const result =
    state.kind === "ready"
      ? state.result
      : state.kind === "running" && state.partial
        ? state.partial
        : lastReady.current;
  const hasPartial = state.kind === "running" && Boolean(state.partial);
  const activeResultConfig =
    state.kind === "running" && state.partial
      ? (state.partialConfig ?? config)
      : resultConfig.current;
  const current = state.kind === "ready" && store.isCurrent.value;
  const busy = state.kind === "loading" || state.kind === "running";
  const name = String(getPath(config, "name") || "Retirement plan");

  function refine(path: string) {
    setMobilePanel("edit");
    requestAnimationFrame(() => {
      if (!focusConfigField(path))
        setRefineMessage(
          "Open the relevant plan section below. Advanced JSON includes every supported setting.",
        );
      else setRefineMessage("");
    });
  }

  return (
    <section class="viewer viewer--editable">
      <RunProgress state={state} sims={sims} />
      <header class="viewer-header">
        <div>
          <h1>{name}</h1>
          <p class="viewer-meta muted small">
            <span>
              {sims.toLocaleString()} {method === "historical" ? "historical" : "Monte Carlo"}{" "}
              simulations · seed {seed}
            </span>
            <RunBadge state={state} />
            {snapshot && <span class="pill">Shared snapshot</span>}
          </p>
        </div>
        <div class="viewer-actions">
          <ShareBar store={store} result={current ? result : null} />
          <button
            type="button"
            class="btn"
            onClick={() =>
              downloadFile(JSON.stringify(config, null, 2), "plan.json", "application/json")
            }
          >
            Download plan
          </button>
        </div>
      </header>
      {snapshot && (
        <p class="snapshot-banner">
          Shared snapshot: these saved results stay fixed until you edit or run again.
        </p>
      )}
      <div class="plan-toolbar">
        <div class="plan-toolbar__group">
          <button
            class="btn btn--primary"
            type="button"
            disabled={busy}
            onClick={() => {
              clearScheduledRun();
              setSnapshot(false);
              void store.rerun();
            }}
          >
            Run projection
          </button>
          {busy && (
            <button
              class="btn"
              type="button"
              onClick={() => {
                clearScheduledRun();
                store.cancel();
              }}
            >
              Stop calculation
            </button>
          )}
          <button
            class="btn"
            type="button"
            disabled={!store.canUndo.value}
            onClick={() => store.undo()}
          >
            Undo edit
          </button>
          <button
            class="btn"
            type="button"
            disabled={!store.canUndo.value}
            onClick={() => store.reset()}
          >
            Reset to opened plan
          </button>
        </div>
        <div class="plan-toolbar__group">
          <output class="muted small">
            {snapshot
              ? "Shared plan: edit or download to keep a local copy"
              : store.draftSaved.value
                ? "Draft saved in this browser session"
                : "Draft could not be saved. Download your plan."}
          </output>
          <label>
            <input
              type="checkbox"
              checked={remember}
              onChange={(event) => {
                const checked = event.currentTarget.checked;
                if (setRememberPlan(checked, config, sims, seed)) {
                  setRemember(checked);
                  setStorageError("");
                } else
                  setStorageError("This browser could not save the plan. Download it instead.");
              }}
            />{" "}
            Remember this plan on this device
          </label>
          <button
            class="btn btn--sm btn--danger"
            type="button"
            onClick={() => {
              clearDrafts();
              location.hash = "#/";
            }}
          >
            Clear local drafts
          </button>
        </div>
      </div>
      {storageError && (
        <p role="alert" class="error">
          {storageError}
        </p>
      )}
      {state.kind === "error" && (
        <div class="panel" role="alert">
          <p class="error">{state.message}</p>
          <div class="plan-toolbar__group">
            <button class="btn" type="button" onClick={() => void store.rerun()}>
              Retry projection
            </button>
            <button
              class="btn"
              type="button"
              disabled={!store.canUndo.value}
              onClick={() => store.undo()}
            >
              Undo last edit
            </button>
          </div>
        </div>
      )}
      <fieldset class="viewer-tabs" aria-label="Plan view">
        <button
          class="btn"
          type="button"
          aria-pressed={mobilePanel === "results"}
          onClick={() => setMobilePanel("results")}
        >
          Results
        </button>
        <button
          class="btn"
          type="button"
          aria-pressed={mobilePanel === "edit"}
          onClick={() => setMobilePanel("edit")}
        >
          Edit plan
        </button>
      </fieldset>
      {refineMessage && <output class="block-status">{refineMessage}</output>}
      <div class="layout" data-mobile-panel={mobilePanel}>
        <ConfigDrawer store={store} />
        <div class="results">
          {result ? (
            <>
              {!current && (
                <output class="result-status">
                  {hasPartial
                    ? "Deterministic cash flow is up to date. Monte Carlo simulations are still running…"
                    : busy
                      ? "Calculating your latest edits. Results below are from the previous completed run."
                      : state.kind === "error"
                        ? "Calculation failed. Results below are from the previous completed run."
                        : "Inputs changed or calculation stopped. Run again to update these results."}
                </output>
              )}

              <div class="results-tabs" role="tablist" aria-label="Result sections">
                {(
                  [
                    ["overview", "Overview"],
                    ["cashflow", "Cash Flow & Sankey"],
                    ["explorers", "Roth & Social Security"],
                    ["ledger", "Taxes & Ledger"],
                    ["whatif", "What-If & Solver"],
                  ] as const
                ).map(([tabKey, tabLabel]) => (
                  <button
                    key={tabKey}
                    type="button"
                    role="tab"
                    class="results-tab"
                    aria-selected={activeTab === tabKey}
                    onClick={() => setActiveTab(tabKey)}
                  >
                    {tabLabel}
                  </button>
                ))}
              </div>

              <Ready
                result={result}
                config={activeResultConfig}
                store={store}
                activeTab={activeTab}
                name={name}
                current={current}
                sims={sims}
                seed={seed}
                method={method}
                baselinePercentiles={baselinePercentiles}
                onBaselineChange={setBaselinePercentiles}
                onRefine={refine}
              />

              <div class="result-exports">
                <button
                  type="button"
                  class="btn"
                  disabled={!current}
                  onClick={() => downloadFile(cashFlowCsv(result), "cash-flow.csv", "text/csv")}
                >
                  Download cash-flow CSV
                </button>
                <button
                  type="button"
                  class="btn"
                  disabled={!current}
                  onClick={() =>
                    downloadFile(
                      markdownReport(name, result),
                      "retirement-report.md",
                      "text/markdown",
                    )
                  }
                >
                  Download Markdown report
                </button>
                <button
                  type="button"
                  class="btn"
                  disabled={!current}
                  onClick={() => window.print()}
                >
                  Print results
                </button>
                <p class="muted small">
                  Generated {new Date(result.generatedAt).toLocaleString()}.
                </p>
              </div>
            </>
          ) : busy ? (
            <output class="panel block-status">
              Loading the calculation engine and running your plan. You can keep editing.
            </output>
          ) : (
            <div class="panel">
              <p>Run the projection to see your results.</p>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

function Ready({
  result,
  config,
  store,
  activeTab,
  name,
  current,
  sims,
  seed,
  method,
  baselinePercentiles,
  onBaselineChange,
  onRefine,
}: {
  result: RunResult;
  config: unknown;
  store: PlanStore;
  activeTab: ResultsTab;
  name: string;
  current: boolean;
  sims: number;
  seed: number;
  method: "gaussian" | "historical";
  baselinePercentiles: McPercentilePoint[];
  onBaselineChange: (p: McPercentilePoint[]) => void;
  onRefine(path: string): void;
}) {
  const mcPending = Boolean(result.mcPending);
  const retirement = Number(String(getPath(config, "primary.retirement_date") ?? "").slice(0, 4));
  const retirementYear = Number.isFinite(retirement) ? retirement : undefined;
  const legacyGoal = Number(getPath(config, "legacy_goal") ?? 0);
  const units = result.outcomes
    ? result.outcomes.monetary_convention === "real"
      ? `${result.outcomes.base_year} purchasing power`
      : "nominal dollars for each year"
    : "the saved plan’s monetary convention";

  if (activeTab === "cashflow") {
    return (
      <>
        <section class="panel">
          <h2>Cash flow &amp; net worth</h2>
          <p class="muted small">
            Amounts in {units}. Above zero: income. Below zero: spending and taxes. The lower line
            shows net worth.
          </p>
          <div class="chart-legend">
            <span class="legend-item">
              <span
                class="legend-swatch"
                style={{ background: "var(--series-income)" }}
                aria-hidden="true"
              />
              Income
            </span>
            <span class="legend-item">
              <span
                class="legend-swatch"
                style={{ background: "var(--series-expenses)" }}
                aria-hidden="true"
              />
              Spending
            </span>
            <span class="legend-item">
              <span
                class="legend-swatch"
                style={{ background: "var(--series-taxes)" }}
                aria-hidden="true"
              />
              Taxes
            </span>
            <span class="legend-item">
              <span
                class="legend-swatch legend-swatch--line"
                style={{ background: "var(--series-networth)" }}
                aria-hidden="true"
              />
              Net worth
            </span>
          </div>
          <CashFlowChart rows={result.cashFlow} retirementYear={retirementYear} />
        </section>

        <CashFlowSankey rows={result.cashFlow} retirementYear={retirementYear} units={units} />

        <section class="panel">
          <h2>Portfolio composition &amp; liquidity bridge</h2>
          <p class="muted small">
            Track how balances evolve across tax treatments or inspect accessible versus
            penalty-restricted funds over time ({units}).
          </p>
          <PortfolioChart rows={result.cashFlow} retirementYear={retirementYear} />
        </section>

        <SpendingDetail rows={result.cashFlow} outcomes={result.outcomes} />
      </>
    );
  }

  if (activeTab === "explorers") {
    return (
      <>
        <RothConversionExplorer store={store} rows={result.cashFlow} method={method} seed={seed} />
        <SocialSecurityExplorer store={store} method={method} seed={seed} />
      </>
    );
  }

  if (activeTab === "ledger") {
    return (
      <>
        <TaxLedger rows={result.cashFlow} retirementYear={retirementYear} units={units} />
        <details class="panel">
          <summary>Raw result JSON ({result.cashFlow.length} years)</summary>
          <pre class="data">{JSON.stringify(result, null, 2)}</pre>
        </details>
      </>
    );
  }

  if (activeTab === "whatif") {
    return <WhatIfExplorer store={store} method={method} seed={seed} />;
  }

  // Default: Overview tab (keeps all key outcomes, warnings, readiness, fan chart, and comparison immediately visible)
  return (
    <>
      <KpiRow kpis={result.kpis} outcomes={result.outcomes} mcPending={mcPending} />
      <ModelWarnings warnings={result.warnings} />

      <section class="panel">
        <h2>Range of simulated outcomes</h2>
        <p class="muted small">
          Net worth in {units}. Outer band: 10th–90th percentiles; inner band: 25th–75th. Simulated
          ranges are not guarantees.
        </p>
        <div class="chart-legend">
          <span class="legend-item">
            <span
              class="legend-swatch"
              style={{ background: "var(--series-fan-edge)", opacity: 0.35 }}
              aria-hidden="true"
            />
            P10–P90 / P25–P75 range
          </span>
          <span class="legend-item">
            <span
              class="legend-swatch legend-swatch--dashed"
              style={{ borderColor: "var(--series-fan-median)" }}
              aria-hidden="true"
            />
            Simulated median
          </span>
          <span class="legend-item">
            <span
              class="legend-swatch legend-swatch--line"
              style={{ background: "var(--series-networth)" }}
              aria-hidden="true"
            />
            Configured projection
          </span>
          {baselinePercentiles.length > 0 && (
            <span class="legend-item">
              <span
                class="legend-swatch legend-swatch--dashed"
                style={{ borderColor: "var(--warn-line)" }}
                aria-hidden="true"
              />
              Baseline median
            </span>
          )}
        </div>
        <MonteCarloFan
          percentiles={result.mc.percentiles}
          cashFlow={result.cashFlow}
          medianFinal={result.kpis.medianFinalNetWorth}
          yearlyPercentiles={result.mc.yearlyPercentiles}
          retirementYear={retirementYear}
          legacyGoal={legacyGoal}
          baselinePercentiles={baselinePercentiles}
          mcPending={mcPending}
        />
      </section>

      <OutcomeSummary result={result} mcPending={mcPending} />

      <PlanComparison
        result={result}
        name={name}
        current={current}
        sims={sims}
        seed={seed}
        mcPending={mcPending}
        onBaselineChange={onBaselineChange}
      />

      {result.inputReadiness && (
        <section class="panel">
          <h2>{result.inputReadiness.provisional ? "Refine this estimate" : "Input readiness"}</h2>
          <p class="muted small">
            Input completeness does not verify statements or guarantee an outcome. Review the
            missing or estimated inputs that matter to your plan.
          </p>
          <details>
            <summary>Provided, estimated and missing inputs</summary>
            <ul>
              {result.inputReadiness.items.map((item) => (
                <li key={item.path}>
                  <strong>
                    {humanPath(item.path)}: {item.status}
                  </strong>{" "}
                  — {item.detail}{" "}
                  {item.status !== "provided" && (
                    <button class="linkish" type="button" onClick={() => onRefine(item.path)}>
                      Review input
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </details>
        </section>
      )}

      {result.runMetadata && (
        <section class="panel">
          <h2>Model rules and replay</h2>
          <p class="muted small">
            Model {result.runMetadata.model_version} · seed {result.runMetadata.effective_seed}.
            Published values, projected future values and user forecasts are tracked separately. A
            catalog baseline also includes the model’s documented approximations.
          </p>
          <details>
            <summary>Effective rules by year</summary>
            <p class="muted small">
              Catalog {result.runMetadata.rules_provenance?.catalog_version ?? "unavailable"}.
              Custom forecasts are assumptions, not enacted law. Full rule values remain in the
              native projection/export.
            </p>
            <div class="table-wrap">
              <table class="review-data-table">
                <thead>
                  <tr>
                    <th>Year</th>
                    <th>Tax rules</th>
                    <th>Contribution rules</th>
                  </tr>
                </thead>
                <tbody>
                  {Object.entries(result.runMetadata.rules_provenance?.effective_years ?? {}).map(
                    ([year, rules]) => (
                      <tr key={year}>
                        <th>{year}</th>
                        <td>{ruleStatusLabel(rules.tax?.status)}</td>
                        <td>{ruleStatusLabel(rules.contributions?.status)}</td>
                      </tr>
                    ),
                  )}
                </tbody>
              </table>
            </div>
          </details>
        </section>
      )}
    </>
  );
}

function ruleStatusLabel(status?: string) {
  return (
    (
      {
        catalog_baseline: "Catalog baseline",
        published: "Published",
        partial_published: "Published + projected",
        projected: "Projected",
        user: "User forecast",
      } as Record<string, string>
    )[status ?? ""] ?? "Unavailable"
  );
}

function humanPath(path: string) {
  return path
    .replace(/accounts\[(\d+)\]/g, (_, index: string) => `Account ${Number(index) + 1}`)
    .replace(/[._]/g, " ")
    .replace(/\b\w/g, (character) => character.toUpperCase());
}
