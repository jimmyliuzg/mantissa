import { type MacroScenario, type McMethod, type RunResult, engine } from "@engine";
import { useEffect, useRef, useState } from "preact/hooks";
import { fmtMoney, fmtPct } from "../lib/format";
import {
  MAX_SCENARIOS,
  type SavedScenario,
  type ScenarioWorkspace,
  configFingerprint,
  extractScenarioSummary,
} from "../lib/scenarios";
import { ConfirmButton } from "./confirm-button";

interface ScenarioManagerProps {
  workspace: ScenarioWorkspace;
  sims: number;
  seed: number;
  method: McMethod;
  macroScenario: MacroScenario;
  stochastic: boolean;
  onSelect: (id: string) => void;
  onDuplicate: (sourceId: string, name?: string) => void;
  onRename: (id: string, name: string, notes: string) => void;
  onDelete: (id: string) => void;
  onPromote: (id: string) => void;
  onSyncBaseFacts: (targetId: string) => void;
  onBatchSummaries: (
    updates: Array<{
      id: string;
      fingerprint: string;
      summary: SavedScenario["summary"];
      result?: RunResult;
    }>,
  ) => void;
}

const COMPARE_SIM_OPTIONS = [250, 500, 1000] as const;
function snapCompareSims(sims: number): number {
  const target = Math.min(sims, 1000);
  return COMPARE_SIM_OPTIONS.reduce((best, opt) =>
    Math.abs(opt - target) < Math.abs(best - target) ? opt : best,
  );
}

export function ScenarioManager({
  workspace,
  sims,
  seed,
  method,
  macroScenario,
  stochastic,
  onSelect,
  onDuplicate,
  onRename,
  onDelete,
  onPromote,
  onSyncBaseFacts,
  onBatchSummaries,
}: ScenarioManagerProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");
  const [draftNotes, setDraftNotes] = useState("");
  const [compareSims, setCompareSims] = useState(() => snapCompareSims(sims));
  const [runningAll, setRunningAll] = useState(false);
  const [error, setError] = useState("");
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const canAdd = workspace.scenarios.length < MAX_SCENARIOS;
  const baseline = workspace.scenarios.find((s) => s.isBaseline) ?? workspace.scenarios[0];

  function beginEdit(s: SavedScenario) {
    setEditingId(s.id);
    setDraftName(s.name);
    setDraftNotes(s.notes);
    setError("");
  }

  function commitEdit(id: string) {
    if (!draftName.trim()) {
      setError("Scenario name cannot be empty.");
      return;
    }
    onRename(id, draftName, draftNotes);
    setEditingId(null);
    setError("");
  }

  async function runAllScenarios() {
    setRunningAll(true);
    setError("");
    try {
      if (!engine.isReady()) await engine.bootstrap();
      const opts = {
        simulations: compareSims,
        method,
        seed,
        ...(macroScenario !== "mean" ? { scenario: macroScenario } : {}),
        ...(stochastic ? { stochastic: true } : {}),
      };
      const updates: Array<{
        id: string;
        fingerprint: string;
        summary: SavedScenario["summary"];
        result?: RunResult;
      }> = [];
      const snapshotList = workspace.scenarios.map((s) => ({
        id: s.id,
        config: s.config,
        summary: s.summary,
        fingerprint: configFingerprint(s.config),
      }));
      for (const s of snapshotList) {
        if (!mountedRef.current) return;
        if (
          s.summary &&
          s.summary.sims === compareSims &&
          s.summary.seed === seed &&
          s.summary.method === method &&
          s.summary.scenario === macroScenario &&
          s.summary.stochastic === stochastic
        ) {
          continue;
        }
        const res = await engine.run(s.config, opts);
        if (!mountedRef.current) return;
        updates.push({
          id: s.id,
          fingerprint: s.fingerprint,
          summary: extractScenarioSummary(res, {
            sims: compareSims,
            seed,
            method,
            scenario: macroScenario,
            stochastic,
          }),
          result: res,
        });
      }
      if (mountedRef.current) onBatchSummaries(updates);
    } catch (caught) {
      if (mountedRef.current) setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      if (mountedRef.current) setRunningAll(false);
    }
  }

  const metricRows: Array<{
    label: string;
    format: (s: SavedScenario) => string;
    raw: (s: SavedScenario) => number | null;
    isMoney?: boolean;
  }> = [
    {
      label: "Adjusted budget funded",
      raw: (s) => s.summary?.adjustedFunded ?? null,
      format: (s) =>
        s.summary?.adjustedFunded != null ? fmtPct(s.summary.adjustedFunded) : "Not run",
    },
    {
      label: "Planned spending met",
      raw: (s) => s.summary?.plannedMet ?? null,
      format: (s) => (s.summary?.plannedMet != null ? fmtPct(s.summary.plannedMet) : "—"),
    },
    {
      label: "No account-access gaps",
      raw: (s) => s.summary?.accessMet ?? null,
      format: (s) => (s.summary?.accessMet != null ? fmtPct(s.summary.accessMet) : "Unassessed"),
    },
    {
      label: "Legacy target met",
      raw: (s) => s.summary?.legacyMet ?? null,
      format: (s) => (s.summary?.legacyMet != null ? fmtPct(s.summary.legacyMet) : "No target"),
    },
    {
      label: "Median final net worth",
      raw: (s) => s.summary?.medianFinalNetWorth ?? null,
      format: (s) => (s.summary ? fmtMoney(s.summary.medianFinalNetWorth) : "Not run"),
      isMoney: true,
    },
    {
      label: "P10 final net worth",
      raw: (s) => s.summary?.p10FinalNetWorth ?? null,
      format: (s) => (s.summary ? fmtMoney(s.summary.p10FinalNetWorth) : "—"),
      isMoney: true,
    },
    {
      label: "Median lifetime taxes",
      raw: (s) => s.summary?.medianLifetimeTaxes ?? null,
      format: (s) => (s.summary ? fmtMoney(s.summary.medianLifetimeTaxes) : "—"),
      isMoney: true,
    },
    {
      label: "Lifetime IRMAA surcharges",
      raw: (s) => s.summary?.lifetimeIrmaa ?? null,
      format: (s) => (s.summary ? fmtMoney(s.summary.lifetimeIrmaa) : "—"),
      isMoney: true,
    },
    {
      label: "Peak annual RMD",
      raw: (s) => s.summary?.peakRmd ?? null,
      format: (s) => (s.summary ? fmtMoney(s.summary.peakRmd) : "—"),
      isMoney: true,
    },
  ];

  return (
    <div class="scenario-manager">
      <section class="panel">
        <div class="section-header-row">
          <div>
            <h2>
              Scenario Manager{" "}
              <span class="pill">
                {workspace.scenarios.length} / {MAX_SCENARIOS}
              </span>
            </h2>
            <p class="muted small">
              Maintain up to {MAX_SCENARIOS} scenarios locally in your browser to test retirement
              dates, spending targets, housing moves, or Roth strategies side-by-side.
            </p>
          </div>
          <div class="plan-toolbar__group">
            <button
              type="button"
              class="btn btn--primary"
              disabled={!canAdd || runningAll}
              onClick={() => {
                try {
                  onDuplicate(workspace.activeId);
                  setError("");
                } catch (e) {
                  setError(e instanceof Error ? e.message : String(e));
                }
              }}
            >
              + Duplicate active scenario
            </button>
          </div>
        </div>

        {error && (
          <p class="error small" role="alert">
            {error}
          </p>
        )}

        <div class="scenario-cards">
          {workspace.scenarios.map((s) => {
            const isActive = s.id === workspace.activeId;
            const isEditing = editingId === s.id;
            return (
              <article
                key={s.id}
                class={`scenario-card ${isActive ? "scenario-card--active" : ""}`}
              >
                {isEditing ? (
                  <div class="scenario-card__edit">
                    <label class="small">
                      Scenario name
                      <input
                        type="text"
                        value={draftName}
                        maxLength={80}
                        onInput={(e) => setDraftName(e.currentTarget.value)}
                      />
                    </label>
                    <label class="small">
                      Notes
                      <textarea
                        rows={2}
                        value={draftNotes}
                        placeholder="What changed in this scenario?"
                        onInput={(e) => setDraftNotes(e.currentTarget.value)}
                      />
                    </label>
                    <div class="plan-toolbar__group">
                      <button
                        type="button"
                        class="btn btn--sm btn--primary"
                        onClick={() => commitEdit(s.id)}
                      >
                        Save
                      </button>
                      <button type="button" class="btn btn--sm" onClick={() => setEditingId(null)}>
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <div class="scenario-card__head">
                      <h3>
                        {s.isBaseline && <span class="pill pill--accent">Baseline</span>} {s.name}
                      </h3>
                      {isActive && <span class="pill">Active</span>}
                    </div>
                    {s.notes && <p class="muted small">{s.notes}</p>}
                    <p class="small mono">
                      {s.summary
                        ? `Funded: ${fmtPct(s.summary.adjustedFunded ?? 0)} · Final NW: ${fmtMoney(s.summary.medianFinalNetWorth)}`
                        : "Run or open to compute metrics"}
                    </p>
                    <div class="plan-toolbar__group">
                      {!isActive && (
                        <button
                          type="button"
                          class="btn btn--sm btn--primary"
                          disabled={runningAll}
                          onClick={() => onSelect(s.id)}
                        >
                          Open
                        </button>
                      )}
                      <button
                        type="button"
                        class="btn btn--sm"
                        disabled={runningAll}
                        onClick={() => beginEdit(s)}
                      >
                        Rename / notes
                      </button>
                      {!s.isBaseline && (
                        <>
                          <button
                            type="button"
                            class="btn btn--sm"
                            disabled={runningAll}
                            onClick={() => onPromote(s.id)}
                          >
                            Set baseline
                          </button>
                          <button
                            type="button"
                            class="btn btn--sm"
                            disabled={runningAll}
                            title="Copy opening account balances and mortgages from Baseline"
                            onClick={() => onSyncBaseFacts(s.id)}
                          >
                            Sync balances
                          </button>
                        </>
                      )}
                      {workspace.scenarios.length > 1 && (
                        <ConfirmButton
                          label="Delete"
                          confirmLabel="Confirm delete"
                          disabled={runningAll}
                          onConfirm={() => {
                            try {
                              onDelete(s.id);
                              setError("");
                            } catch (e) {
                              setError(e instanceof Error ? e.message : String(e));
                            }
                          }}
                        />
                      )}
                    </div>
                  </>
                )}
              </article>
            );
          })}
        </div>
      </section>

      <section class="panel" aria-label="Side-by-side scenario comparison">
        <div class="section-header-row">
          <div>
            <h2>Side-by-side comparison</h2>
            <p class="muted small">
              Compare up to {MAX_SCENARIOS} scenarios using identical settings ({method}, seed{" "}
              {seed}, {macroScenario} rates{stochastic ? ", stochastic mortality" : ""}).
            </p>
          </div>
          <div class="whatif-controls">
            <label>
              Simulations
              <select
                value={String(compareSims)}
                onChange={(e) => setCompareSims(Number(e.currentTarget.value))}
              >
                <option value="250">250 · fast</option>
                <option value="500">500 · balanced</option>
                <option value="1000">1,000 · detailed</option>
              </select>
            </label>
            <button
              type="button"
              class="btn btn--primary"
              disabled={runningAll}
              onClick={() => void runAllScenarios()}
            >
              {runningAll
                ? "Running all scenarios…"
                : `Run & compare all (${workspace.scenarios.length})`}
            </button>
          </div>
        </div>

        <div class="table-wrap">
          <table class="review-data-table scenario-compare-table">
            <thead>
              <tr>
                <th>Metric</th>
                {workspace.scenarios.map((s) => {
                  const settingsMismatch =
                    s.summary &&
                    (s.summary.method !== method ||
                      s.summary.seed !== seed ||
                      s.summary.scenario !== macroScenario ||
                      s.summary.stochastic !== stochastic);
                  return (
                    <th key={s.id} class="num-col" title={s.name}>
                      <div>
                        {s.isBaseline ? "★ " : ""}
                        {s.name}
                        {s.id === workspace.activeId ? " (Active)" : ""}
                      </div>
                      {s.summary && !settingsMismatch && (
                        <div class="small muted" style={{ fontWeight: 400 }}>
                          {s.summary.sims.toLocaleString()} sims
                        </div>
                      )}
                      {settingsMismatch && (
                        <div class="small" style={{ color: "var(--warn)", fontWeight: 400 }}>
                          Different run settings — re-run all
                        </div>
                      )}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {metricRows.map((row) => {
                const baseVal = baseline ? row.raw(baseline) : null;
                return (
                  <tr key={row.label}>
                    <th>{row.label}</th>
                    {workspace.scenarios.map((s) => {
                      const val = row.raw(s);
                      const comparable =
                        Boolean(baseline?.summary && s.summary) &&
                        baseline?.summary?.method === s.summary?.method &&
                        baseline?.summary?.seed === s.summary?.seed &&
                        baseline?.summary?.scenario === s.summary?.scenario &&
                        baseline?.summary?.stochastic === s.summary?.stochastic &&
                        baseline?.summary?.sims === s.summary?.sims;
                      const diff =
                        !s.isBaseline && comparable && baseVal !== null && val !== null
                          ? val - baseVal
                          : null;
                      return (
                        <td key={s.id} class="num-col">
                          <div>{row.format(s)}</div>
                          {diff !== null && Math.abs(diff) > (row.isMoney ? 100 : 0.0005) && (
                            <div
                              class="small muted"
                              style={{
                                color:
                                  row.label.includes("tax") ||
                                  row.label.includes("IRMAA") ||
                                  row.label.includes("RMD")
                                    ? diff < 0
                                      ? "var(--good)"
                                      : "var(--bad)"
                                    : diff > 0
                                      ? "var(--good)"
                                      : "var(--bad)",
                              }}
                            >
                              {diff > 0 ? "+" : ""}
                              {row.isMoney ? fmtMoney(diff) : `${(diff * 100).toFixed(1)}pp`}
                            </div>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
