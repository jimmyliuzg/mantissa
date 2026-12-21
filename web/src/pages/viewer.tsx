import type { MacroScenario, McMethod, McPercentilePoint, RunResult } from "@engine";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { CashFlowChart } from "../components/cash-flow-chart";
import { CashFlowSankey } from "../components/cash-flow-sankey";
import { KpiRow } from "../components/kpi-row";
import { LiveKpiStrip } from "../components/live-kpi-strip";
import { ModelWarnings } from "../components/model-warnings";
import { MonteCarloFan } from "../components/monte-carlo-fan";
import { OutcomeSummary, SpendingDetail } from "../components/outcome-summary";
import { PlanComparison } from "../components/plan-comparison";
import {
  PlanAccountsEditor,
  PlanAssumptionsEditor,
  PlanExpensesEditor,
  PlanHousingEditor,
  PlanIncomeEditor,
  PlanMoneyFlowsEditor,
  PlanSummaryEditor,
} from "../components/plan-editors";
import { PlanReview } from "../components/plan-review";
import { PortfolioChart } from "../components/portfolio-chart";
import { RothConversionExplorer } from "../components/roth-conversion-explorer";
import { RunBadge, RunProgress } from "../components/run-progress";
import { ScenarioManager } from "../components/scenario-manager";
import { ShareBar } from "../components/share-bar";
import { SocialSecurityExplorer } from "../components/ss-claiming-explorer";
import { TaxLedger } from "../components/tax-ledger";
import { WhatIfExplorer } from "../components/what-if-explorer";
import {
  type NavCounts,
  WorkspaceNav,
  type WorkspaceView,
  isPlanEditorView,
  viewForConfigPath,
} from "../components/workspace-nav";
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
import { focusConfigField, items } from "../lib/guided-editor";
import {
  MAX_SCENARIOS,
  type ScenarioWorkspace,
  clearScenarioWorkspace,
  configFingerprint,
  deleteScenario,
  duplicateScenario,
  extractScenarioSummary,
  loadScenarioWorkspace,
  promoteScenarioToBaseline,
  renameScenario,
  saveScenarioWorkspace,
  syncBaseFactsFromBaseline,
  updateScenarioConfig,
  updateScenarioSummary,
} from "../lib/scenarios";
import { decodeConfig, decodeSnapshot, readShareFromLocation } from "../lib/share-codec";
import { type PlanStore, createPlanStore } from "../state/plan-store";
import "./viewer.css";

type InitialState = {
  kind: "config" | "snapshot";
  config: unknown;
  sims: number;
  seed: number;
  method?: McMethod;
  macroScenario?: MacroScenario;
  stochastic?: boolean;
  isShared?: boolean;
  result?: RunResult;
  reviewed?: boolean;
};

function parseMethod(v: unknown): McMethod | undefined {
  return v === "gaussian" || v === "historical" ? v : undefined;
}
function parseMacroScenario(v: unknown): MacroScenario | undefined {
  return v === "optimistic" || v === "mean" || v === "pessimistic" ? v : undefined;
}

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
        method: parseMethod(decoded.result.runMetadata?.method ?? decoded.result.mc.method),
        macroScenario: parseMacroScenario(decoded.result.runMetadata?.scenario),
        stochastic: decoded.result.runMetadata?.mortality_mode === "stochastic",
        isShared: true,
        result: decoded.result,
      };
    }
    const decoded = decodeConfig(share.hash);
    return {
      kind: "config",
      config: decoded.config,
      sims: decoded.sims,
      seed: decoded.seed,
      isShared: true,
    };
  }
  const raw = sessionStorage.getItem("mantissa:config");
  if (raw) {
    const config = validateConfig(JSON.parse(raw));
    let sims = 1000;
    let seed = 42;
    let method: McMethod | undefined;
    let macroScenario: MacroScenario | undefined;
    let stochastic: boolean | undefined;
    try {
      const options = JSON.parse(sessionStorage.getItem("mantissa:run-options") ?? "{}");
      if ([500, 1000, 5000].includes(options.sims)) sims = options.sims;
      if (Number.isSafeInteger(options.seed)) seed = options.seed;
      method = parseMethod(options.method);
      macroScenario = parseMacroScenario(options.scenario);
      if (typeof options.stochastic === "boolean") stochastic = options.stochastic;
    } catch {
      /* Default settings remain valid. */
    }
    return {
      kind: "config",
      config,
      sims,
      seed,
      method,
      macroScenario,
      stochastic,
      reviewed: sessionStorage.getItem("mantissa:reviewed-config") === JSON.stringify(config),
    };
  }
  const remembered = rememberedPlan();
  if (remembered) {
    const value = JSON.parse(remembered);
    const config = validateConfig(value.config);
    const sims = [500, 1000, 5000].includes(value.sims) ? value.sims : 1000;
    const seed = Number.isSafeInteger(value.seed) ? value.seed : 42;
    const method = parseMethod(value.method);
    const macroScenario = parseMacroScenario(value.scenario);
    const stochastic = typeof value.stochastic === "boolean" ? value.stochastic : undefined;
    saveDraft(config, sims, seed, { method, scenario: macroScenario, stochastic });
    return {
      kind: "config",
      config,
      sims,
      seed,
      method,
      macroScenario,
      stochastic,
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
          if (!initial.isShared) {
            saveDraft(initial.config, initial.sims, initial.seed, {
              method: initial.method,
              scenario: initial.macroScenario,
              stochastic: initial.stochastic,
            });
            sessionStorage.setItem("mantissa:reviewed-config", JSON.stringify(initial.config));
          }
          setReview(false);
        }}
      />
    );
  return <ViewerBody initial={initial} />;
}

export function ViewerBody({ initial }: { initial: InitialState }) {
  const isSharedSession = Boolean(initial.isShared || initial.kind === "snapshot");
  const [workspace, setWorkspace] = useState<ScenarioWorkspace>(() =>
    loadScenarioWorkspace(initial.config, isSharedSession),
  );
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  const [store] = useState(() => {
    const initialMethod = initial.method ?? initial.result?.mc.method ?? "gaussian";
    const initialMacro = initial.macroScenario ?? "mean";
    const initialStochastic = initial.stochastic ?? false;
    const s = createPlanStore(
      initial.config,
      initial.sims,
      initial.seed,
      initialMethod,
      initialMacro,
      initialStochastic,
    );
    if (initial.kind === "snapshot" && initial.result) {
      s.state.value = {
        kind: "ready",
        result: initial.result,
        runId: 0,
        runtimeMs: initial.result.runtimeMs,
      };
      s.isCurrent.value = true;
    } else if (!initial.isShared) {
      s.draftSaved.value = saveDraft(initial.config, initial.sims, initial.seed, {
        method: initialMethod,
        scenario: initialMacro,
        stochastic: initialStochastic,
      });
    }
    return s;
  });

  const state = store.state.value;
  const config = store.config.value;
  const sims = store.sims.value;
  const method = store.method.value;
  const macroScenario = store.scenario.value;
  const stochastic = store.stochastic.value;
  const seed = store.seed;

  const [snapshot, setSnapshot] = useState(initial.kind === "snapshot");
  const [activeView, setActiveView] = useState<WorkspaceView>("overview");
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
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

  const previous = useRef({ config, sims, method, seed, macroScenario, stochastic });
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

  // Persist scenario workspace edits cleanly (never overwrite saved scenarios from a shared link).
  useEffect(() => {
    if (!isSharedSession) saveScenarioWorkspace(workspace);
  }, [workspace, isSharedSession]);

  // Keep active scenario's stored config in sync when the user edits fields.
  useEffect(() => {
    if (snapshot) return;
    setWorkspace((prev) => {
      const active = prev.scenarios.find((s) => s.id === prev.activeId);
      if (active && JSON.stringify(active.config) === JSON.stringify(config)) return prev;
      return updateScenarioConfig(prev, prev.activeId, config);
    });
  }, [config, snapshot]);

  // Update active scenario's summary metrics when a full run completes.
  useEffect(() => {
    if (state.kind !== "ready" || !store.isCurrent.value) return;
    const summary = extractScenarioSummary(state.result, {
      sims,
      seed,
      method,
      scenario: macroScenario,
      stochastic,
    });
    setWorkspace((prev) => updateScenarioSummary(prev, prev.activeId, summary));
  }, [state, store.isCurrent.value, sims, seed, method, macroScenario, stochastic]);

  // Reactive debounced auto-recalculation on any variable or run-setting change.
  useEffect(() => {
    if (
      previous.current.config === config &&
      previous.current.sims === sims &&
      previous.current.method === method &&
      previous.current.seed === seed &&
      previous.current.macroScenario === macroScenario &&
      previous.current.stochastic === stochastic
    ) {
      return;
    }
    previous.current = { config, sims, method, seed, macroScenario, stochastic };
    setSnapshot(false);
    if (readShareFromLocation()) history.replaceState(null, "", `${location.pathname}#/review`);
    try {
      sessionStorage.setItem("mantissa:reviewed-config", JSON.stringify(config));
    } catch {
      /* Download remains available when storage is disabled. */
    }
    scheduledRun.current = setTimeout(() => {
      scheduledRun.current = null;
      void store.rerun();
    }, 300);
    return () => {
      if (scheduledRun.current !== null) {
        clearTimeout(scheduledRun.current);
        scheduledRun.current = null;
      }
    };
  }, [config, sims, method, seed, macroScenario, stochastic, store]);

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
  const monetaryConvention = String(getPath(config, "monetary_convention") ?? "real");

  const activeScenarioEntry =
    workspace.scenarios.find((s) => s.id === workspace.activeId) ?? workspace.scenarios[0];
  const baselineEntry = workspace.scenarios.find((s) => s.isBaseline) ?? workspace.scenarios[0];

  const counts: NavCounts = {
    accounts: items(config, "accounts").length,
    income: items(config, "income_streams").length + items(config, "windfalls").length,
    expenses: items(config, "expenses").length,
    housingAndDebts: items(config, "housing_events").length + items(config, "mortgages").length,
    conversionsAndRollovers:
      items(config, "roth_conversions").length + items(config, "rollover_events").length,
    scenarios: workspace.scenarios.length,
  };

  function selectView(view: WorkspaceView) {
    setActiveView(view);
    setMobileNavOpen(false);
    setRefineMessage("");
    if (typeof document !== "undefined") {
      document.documentElement.scrollTop = 0;
      document.body.scrollTop = 0;
    }
  }

  function refine(path: string) {
    const targetView = viewForConfigPath(path);
    setActiveView(targetView);
    setMobileNavOpen(false);
    requestAnimationFrame(() => {
      if (!focusConfigField(path)) {
        setRefineMessage(
          "Review the relevant section below. Advanced JSON under Assumptions & Glidepath includes every setting.",
        );
      } else {
        setRefineMessage("");
      }
    });
  }

  function resetActiveRunState() {
    clearScheduledRun();
    if (["loading", "running"].includes(store.state.value.kind)) store.cancel();
    lastReady.current = null;
  }

  function switchScenario(id: string) {
    const ws = workspaceRef.current;
    const target = ws.scenarios.find((s) => s.id === id);
    if (!target || id === ws.activeId) return;
    resetActiveRunState();
    setWorkspace((prev) => ({ ...prev, activeId: id }));
    store.loadScenarioConfig(JSON.parse(JSON.stringify(target.config)), true);
  }

  function handleDuplicateScenario(sourceId: string, customName?: string) {
    const ws = workspaceRef.current;
    const nextWs = duplicateScenario(ws, sourceId, customName);
    const created = nextWs.scenarios.find((s) => s.id === nextWs.activeId);
    resetActiveRunState();
    setWorkspace(nextWs);
    if (created) {
      store.loadScenarioConfig(JSON.parse(JSON.stringify(created.config)), true);
    }
  }

  function handleRenameScenario(id: string, nextName: string, nextNotes: string) {
    const trimmed = nextName.trim().slice(0, 80);
    const ws = workspaceRef.current;
    const nextWs = renameScenario(ws, id, trimmed, nextNotes);
    setWorkspace(nextWs);
    if (id === ws.activeId && trimmed) {
      store.setConfigField("name", trimmed);
    }
  }

  function handleDeleteScenario(id: string) {
    const ws = workspaceRef.current;
    const nextWs = deleteScenario(ws, id);
    const nextActive = nextWs.scenarios.find((s) => s.id === nextWs.activeId);
    if (id === ws.activeId) resetActiveRunState();
    setWorkspace(nextWs);
    if (id === ws.activeId && nextActive) {
      store.loadScenarioConfig(JSON.parse(JSON.stringify(nextActive.config)), true);
    }
  }

  function handleSyncBaseFacts(targetId: string) {
    const ws = workspaceRef.current;
    const nextWs = syncBaseFactsFromBaseline(ws, targetId);
    setWorkspace(nextWs);
    if (targetId === ws.activeId) {
      const updated = nextWs.scenarios.find((s) => s.id === targetId);
      if (updated) store.replaceConfig(JSON.parse(JSON.stringify(updated.config)));
    }
  }

  return (
    <section class="viewer viewer--workspace">
      <RunProgress state={state} sims={sims} />

      <header class="viewer-header">
        <div class="viewer-header__left">
          <button
            type="button"
            class="btn btn--sm mobile-nav-toggle"
            aria-expanded={mobileNavOpen}
            onClick={() => setMobileNavOpen((o) => !o)}
          >
            ☰ Menu
          </button>
          <div>
            <h1>{name}</h1>
            <p class="viewer-meta muted small">
              <span>
                {sims.toLocaleString()} {method === "historical" ? "historical" : "Monte Carlo"}{" "}
                simulations · seed {seed}
                {macroScenario !== "mean" ? ` · ${macroScenario} rates` : ""}
                {stochastic ? " · stochastic mortality" : ""}
              </span>
              <RunBadge state={state} />
              {snapshot && <span class="pill">Shared snapshot</span>}
            </p>
          </div>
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

      {/* Global Boldin-style control bar: 5-Scenario Switcher + Dollar Convention + Macro Preset + Actions */}
      <div class="plan-toolbar workspace-controls">
        <div class="plan-toolbar__group">
          <label class="scenario-switcher">
            <span class="small muted">Scenario</span>
            <select
              aria-label="Active scenario"
              value={workspace.activeId}
              onChange={(e) => switchScenario(e.currentTarget.value)}
            >
              {workspace.scenarios.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.isBaseline ? "★ " : ""}
                  {s.name}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            class="btn btn--sm"
            disabled={workspace.scenarios.length >= MAX_SCENARIOS}
            title={
              workspace.scenarios.length >= MAX_SCENARIOS
                ? `Maximum of ${MAX_SCENARIOS} scenarios reached`
                : "Duplicate active scenario to test a variation"
            }
            onClick={() => handleDuplicateScenario(workspace.activeId)}
          >
            + Duplicate ({workspace.scenarios.length}/{MAX_SCENARIOS})
          </button>
        </div>

        <div class="plan-toolbar__group">
          <fieldset class="segmented" aria-label="Dollar convention">
            <button
              type="button"
              class={`segmented__btn ${monetaryConvention !== "nominal" ? "segmented__btn--active" : ""}`}
              aria-pressed={monetaryConvention !== "nominal"}
              onClick={() => store.setConfigField("monetary_convention", "real")}
            >
              Today’s $
            </button>
            <button
              type="button"
              class={`segmented__btn ${monetaryConvention === "nominal" ? "segmented__btn--active" : ""}`}
              aria-pressed={monetaryConvention === "nominal"}
              onClick={() => store.setConfigField("monetary_convention", "nominal")}
            >
              Future $
            </button>
          </fieldset>

          <fieldset class="segmented" aria-label="Economic rate assumption">
            {(
              [
                ["pessimistic", "Pessimistic"],
                ["mean", "Average"],
                ["optimistic", "Optimistic"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                class={`segmented__btn ${macroScenario === key ? "segmented__btn--active" : ""}`}
                aria-pressed={macroScenario === key}
                onClick={() => store.setScenario(key as MacroScenario)}
              >
                {label}
              </button>
            ))}
          </fieldset>
        </div>

        <div class="plan-toolbar__group">
          <button
            class="btn btn--sm btn--primary"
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
              class="btn btn--sm"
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
            class="btn btn--sm"
            type="button"
            disabled={!store.canUndo.value}
            onClick={() => store.undo()}
          >
            Undo edit
          </button>
          <button
            class="btn btn--sm"
            type="button"
            disabled={!store.canUndo.value}
            onClick={() => store.reset()}
          >
            Reset to opened plan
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

      <div
        class={`ws-shell ${sidebarCollapsed ? "ws-shell--collapsed" : ""}`}
        data-mobile-nav={mobileNavOpen ? "open" : "closed"}
      >
        <button
          type="button"
          class="ws-mobile-backdrop"
          aria-label="Dismiss navigation menu"
          tabIndex={mobileNavOpen ? 0 : -1}
          onClick={() => setMobileNavOpen(false)}
        />
        <WorkspaceNav
          activeView={activeView}
          onSelect={selectView}
          counts={counts}
          collapsed={sidebarCollapsed}
          onToggleCollapse={() => setSidebarCollapsed((c) => !c)}
          onCloseMobile={() => setMobileNavOpen(false)}
        />

        <div class="ws-main">
          {/* Always-visible reactive KPI strip updates immediately as variables change */}
          <LiveKpiStrip
            result={result}
            state={state}
            isCurrent={current}
            macroScenario={macroScenario}
            baselineSummary={baselineEntry?.summary}
            activeIsBaseline={Boolean(activeScenarioEntry?.isBaseline)}
            canUndo={store.canUndo.value}
            onUndo={() => store.undo()}
            onJumpOverview={() => selectView("overview")}
            onJumpScenarios={() => selectView("scenarios")}
          />

          {refineMessage && <output class="block-status">{refineMessage}</output>}

          {!current && result && (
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

          {/* Dedicated My Plan editor pages */}
          {activeView === "plan-summary" && <PlanSummaryEditor store={store} />}
          {activeView === "plan-accounts" && <PlanAccountsEditor store={store} />}
          {activeView === "plan-income" && <PlanIncomeEditor store={store} />}
          {activeView === "plan-expenses" && <PlanExpensesEditor store={store} />}
          {activeView === "plan-housing" && <PlanHousingEditor store={store} />}
          {activeView === "plan-moneyflows" && (
            <PlanMoneyFlowsEditor store={store} onOpenExplorers={() => selectView("explorers")} />
          )}
          {activeView === "plan-assumptions" && <PlanAssumptionsEditor store={store} />}

          {/* 5-Scenario Manager */}
          {activeView === "scenarios" && (
            <ScenarioManager
              workspace={workspace}
              sims={sims}
              seed={seed}
              method={method}
              macroScenario={macroScenario}
              stochastic={stochastic}
              onSelect={switchScenario}
              onDuplicate={handleDuplicateScenario}
              onRename={handleRenameScenario}
              onDelete={handleDeleteScenario}
              onPromote={(id) => setWorkspace((prev) => promoteScenarioToBaseline(prev, id))}
              onSyncBaseFacts={handleSyncBaseFacts}
              onBatchSummaries={(updates) => {
                setWorkspace((prev) => {
                  let next = prev;
                  for (const u of updates) {
                    const existing = next.scenarios.find((s) => s.id === u.id);
                    if (
                      u.summary &&
                      existing &&
                      configFingerprint(existing.config) === u.fingerprint
                    ) {
                      next = updateScenarioSummary(next, u.id, u.summary);
                    }
                  }
                  return next;
                });
              }}
            />
          )}

          {/* Analytical / Explorer Views */}
          {!isPlanEditorView(activeView) &&
            activeView !== "scenarios" &&
            (result ? (
              <>
                <Ready
                  result={result}
                  config={activeResultConfig}
                  store={store}
                  activeView={activeView}
                  name={name}
                  current={current}
                  sims={sims}
                  seed={seed}
                  method={method}
                  macroScenario={macroScenario}
                  stochastic={stochastic}
                  baselinePercentiles={baselinePercentiles}
                  onBaselineChange={setBaselinePercentiles}
                  onRefine={refine}
                />

                {(activeView === "overview" ||
                  activeView === "cashflow" ||
                  activeView === "ledger") && (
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
                )}
              </>
            ) : busy ? (
              <output class="panel block-status">
                Loading the calculation engine and running your plan. You can edit inputs under My
                Plan while it loads.
              </output>
            ) : (
              <div class="panel">
                <p>Run the projection to see your results.</p>
              </div>
            ))}

          {/* Local draft persistence footer */}
          <div class="workspace-draft-bar">
            <output class="muted small">
              {snapshot
                ? "Shared plan: edit or download to keep a local copy"
                : store.draftSaved.value
                  ? "Draft & scenarios saved locally in this browser"
                  : "Draft could not be saved. Download your plan."}
            </output>
            <div class="plan-toolbar__group">
              <label class="small muted">
                <input
                  type="checkbox"
                  checked={remember}
                  onChange={(event) => {
                    const checked = event.currentTarget.checked;
                    if (
                      setRememberPlan(checked, config, sims, seed, {
                        method,
                        scenario: macroScenario,
                        stochastic,
                      })
                    ) {
                      setRemember(checked);
                      if (!isSharedSession) saveScenarioWorkspace(workspaceRef.current);
                      setStorageError("");
                    } else {
                      setStorageError("This browser could not save the plan. Download it instead.");
                    }
                  }}
                />{" "}
                Remember this plan on this device
              </label>
              <button
                class="btn btn--sm btn--danger"
                type="button"
                onClick={() => {
                  clearDrafts();
                  clearScenarioWorkspace();
                  location.hash = "#/";
                }}
              >
                Clear local drafts
              </button>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

function Ready({
  result,
  config,
  store,
  activeView,
  name,
  current,
  sims,
  seed,
  method,
  macroScenario,
  stochastic,
  baselinePercentiles,
  onBaselineChange,
  onRefine,
}: {
  result: RunResult;
  config: unknown;
  store: PlanStore;
  activeView: WorkspaceView;
  name: string;
  current: boolean;
  sims: number;
  seed: number;
  method: "gaussian" | "historical";
  macroScenario: MacroScenario;
  stochastic: boolean;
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

  if (activeView === "cashflow") {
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

  if (activeView === "explorers") {
    return (
      <>
        <RothConversionExplorer
          store={store}
          rows={result.cashFlow}
          method={method}
          seed={seed}
          current={current}
        />
        <SocialSecurityExplorer store={store} method={method} seed={seed} />
      </>
    );
  }

  if (activeView === "ledger") {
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

  if (activeView === "whatif") {
    return <WhatIfExplorer store={store} method={method} seed={seed} />;
  }

  // Overview
  return (
    <>
      <KpiRow kpis={result.kpis} outcomes={result.outcomes} mcPending={mcPending} compactOverview />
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
        method={method}
        macroScenario={macroScenario}
        stochastic={stochastic}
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
