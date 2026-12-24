import { type McMethod, type RunResult, engine } from "@engine";
import { useEffect, useState } from "preact/hooks";
import { getPath, setPath } from "../../lib/config-edit";
import { fmtMoney, fmtPct } from "../../lib/format";
import type { PlanStore } from "../../state/plan-store";

interface GlidepathSpec {
  equity_by_age: Record<string, number>;
  pre_retirement_years: number;
  post_retirement_years: number;
  tent_equity_pct: number;
  tent_ramp_years: number;
}

const DEFAULT_GLIDEPATH: GlidepathSpec = {
  equity_by_age: { "30": 0.9, "45": 0.8, "60": 0.65, "75": 0.5, "90": 0.4 },
  pre_retirement_years: 3,
  post_retirement_years: 3,
  tent_equity_pct: 0.5,
  tent_ramp_years: 3,
};

const PRESETS: Record<string, { label: string; spec: GlidepathSpec }> = {
  lifecycle: {
    label: "Lifecycle (90% → 40%)",
    spec: DEFAULT_GLIDEPATH,
  },
  bond_tent: {
    label: "Bond Tent (30% at retirement)",
    spec: {
      equity_by_age: { "35": 0.85, "55": 0.7, "65": 0.55, "80": 0.55, "95": 0.5 },
      pre_retirement_years: 5,
      post_retirement_years: 5,
      tent_equity_pct: 0.3,
      tent_ramp_years: 5,
    },
  },
  rising_equity: {
    label: "Rising Equity Glidepath",
    spec: {
      equity_by_age: { "30": 0.85, "55": 0.55, "65": 0.45, "75": 0.6, "90": 0.7 },
      pre_retirement_years: 2,
      post_retirement_years: 3,
      tent_equity_pct: 0.45,
      tent_ramp_years: 5,
    },
  },
  flat_60_40: {
    label: "Flat 60 / 40",
    spec: {
      equity_by_age: { "30": 0.6, "65": 0.6, "95": 0.6 },
      pre_retirement_years: 0,
      post_retirement_years: 0,
      tent_equity_pct: 0.6,
      tent_ramp_years: 0,
    },
  },
};

function normalizeGlidepath(raw: unknown): GlidepathSpec {
  if (!raw || typeof raw !== "object") return structuredClone(DEFAULT_GLIDEPATH);
  const rec = raw as Record<string, unknown>;
  const mapRaw = rec.equity_by_age;
  const equity_by_age: Record<string, number> =
    mapRaw && typeof mapRaw === "object"
      ? Object.fromEntries(
          Object.entries(mapRaw as Record<string, unknown>).map(([k, v]) => [
            String(k),
            Math.max(0, Math.min(1, Number(v) || 0)),
          ]),
        )
      : { ...DEFAULT_GLIDEPATH.equity_by_age };
  return {
    equity_by_age,
    pre_retirement_years: Number(rec.pre_retirement_years ?? 3),
    post_retirement_years: Number(rec.post_retirement_years ?? 3),
    tent_equity_pct: Number(rec.tent_equity_pct ?? 0.5),
    tent_ramp_years: Number(rec.tent_ramp_years ?? 3),
  };
}

function buildCurve(
  gp: GlidepathSpec,
  startAge: number,
  endAge: number,
  retAge: number,
): Array<{ age: number; equity: number }> {
  const anchors = Object.entries(gp.equity_by_age)
    .map(([a, e]) => [Number(a), Number(e)] as const)
    .filter(([a, e]) => Number.isFinite(a) && Number.isFinite(e))
    .sort((x, y) => x[0] - y[0]);
  if (anchors.length === 0) return [];

  const interp = (age: number): number => {
    const first = anchors[0];
    const last = anchors[anchors.length - 1];
    if (!first || !last) return 1;
    if (age <= first[0]) return first[1];
    if (age >= last[0]) return last[1];
    for (let i = 0; i < anchors.length - 1; i++) {
      const a0 = anchors[i];
      const a1 = anchors[i + 1];
      if (a0 && a1 && age >= a0[0] && age <= a1[0]) {
        const t = (age - a0[0]) / Math.max(1, a1[0] - a0[0]);
        return a0[1] + t * (a1[1] - a0[1]);
      }
    }
    return last[1];
  };

  const tentStart = retAge - gp.pre_retirement_years;
  const tentEnd = retAge + gp.post_retirement_years;
  const hasTent = gp.pre_retirement_years > 0 || gp.post_retirement_years > 0;
  const out: Array<{ age: number; equity: number }> = [];
  for (let age = Math.max(18, startAge); age <= Math.min(110, endAge); age++) {
    const normal = interp(age);
    let eq = normal;
    if (hasTent) {
      if (age >= tentStart && age <= tentEnd) eq = gp.tent_equity_pct;
      else if (age > tentEnd && gp.tent_ramp_years > 0 && age < tentEnd + gp.tent_ramp_years) {
        eq =
          gp.tent_equity_pct +
          ((age - tentEnd) / gp.tent_ramp_years) * (normal - gp.tent_equity_pct);
      }
    }
    out.push({ age, equity: Math.max(0, Math.min(1, eq)) });
  }
  return out;
}

export function InvestmentsFuture({
  store,
  method,
  seed,
  onSaveAsScenario,
  canSaveScenario = false,
}: {
  store: PlanStore;
  method: McMethod;
  seed: number;
  onSaveAsScenario?: (config: unknown, suggestedName: string) => void;
  canSaveScenario?: boolean;
}) {
  const config = store.config.value;
  const startYear = Number(getPath(config, "start_year")) || new Date().getFullYear() + 1;
  const birthYear =
    Number(String(getPath(config, "primary.birth_date") ?? "").slice(0, 4)) || startYear - 40;
  const startAge = Math.max(18, startYear - birthYear);
  const retYear = Number(String(getPath(config, "primary.retirement_date") ?? "").slice(0, 4));
  const retAge = Number.isFinite(retYear) && retYear > 1900 ? retYear - birthYear : 65;
  const endAge = Number(getPath(config, "primary.longevity_age") ?? 92);

  const [draft, setDraft] = useState<GlidepathSpec>(() =>
    normalizeGlidepath(getPath(config, "glidepath")),
  );
  const [newAge, setNewAge] = useState(65);
  const [newEqPct, setNewEqPct] = useState(55);
  const [comparing, setComparing] = useState(false);
  const [compareError, setCompareError] = useState("");
  const [compareRes, setCompareRes] = useState<{
    current: RunResult;
    proposed: RunResult;
  } | null>(null);

  useEffect(() => {
    const gp = getPath(config, "glidepath");
    if (gp) setDraft(normalizeGlidepath(gp));
  }, [config]);

  const series = buildCurve(draft, startAge, endAge, retAge);
  const anchors = Object.entries(draft.equity_by_age)
    .map(([a, e]) => ({ age: Number(a), equity: Number(e) }))
    .sort((a, b) => a.age - b.age);

  const runComparison = async () => {
    setComparing(true);
    setCompareError("");
    try {
      if (!engine.isReady()) await engine.bootstrap();
      const opts = {
        simulations: Math.min(250, store.sims.value || 250),
        method,
        seed,
        scenario: store.scenario?.value ?? "mean",
        stochastic: Boolean(store.stochastic?.value),
      };
      const candidateConfig = setPath(config, "glidepath", draft);
      const [current, proposed] = await Promise.all([
        engine.run(config, opts),
        engine.run(candidateConfig, opts),
      ]);
      setCompareRes({ current, proposed });
    } catch (caught) {
      setCompareError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setComparing(false);
    }
  };

  return (
    <div class="plan-page">
      <section class="panel">
        <div class="section-header-row">
          <div>
            <h2>Investments: Future (Glidepath &amp; Bond Tent)</h2>
            <p class="muted small">
              Shape your lifetime equity-to-bond glidepath and retirement bond tent to balance
              long-term growth against sequence-of-returns risk.
            </p>
          </div>
          <div class="plan-toolbar__group">
            <button
              type="button"
              class="btn btn--primary btn--sm"
              onClick={() => store.setConfigField("glidepath", draft)}
            >
              Apply to plan
            </button>
            <button
              type="button"
              class="btn btn--sm"
              disabled={comparing}
              onClick={() => void runComparison()}
            >
              {comparing ? "Comparing…" : "Compare vs current"}
            </button>
            {onSaveAsScenario && canSaveScenario && (
              <button
                type="button"
                class="btn btn--sm"
                onClick={() =>
                  onSaveAsScenario(
                    setPath(config, "glidepath", draft),
                    `Glidepath (${Math.round(draft.tent_equity_pct * 100)}% tent)`,
                  )
                }
              >
                Save as scenario
              </button>
            )}
          </div>
        </div>

        <div class="plan-toolbar__group" style={{ marginBottom: "12px" }}>
          <span class="muted small">1-click presets:</span>
          {Object.entries(PRESETS).map(([key, preset]) => (
            <button
              key={key}
              type="button"
              class="btn btn--sm"
              onClick={() => setDraft(structuredClone(preset.spec))}
            >
              {preset.label}
            </button>
          ))}
        </div>

        {series.length > 1 && (
          <div class="glidepath-chart-wrap" style={{ marginBottom: "12px" }}>
            <svg
              viewBox="0 0 600 170"
              class="chart"
              role="img"
              aria-label="Future equity glidepath and bond tent curve"
            >
              {[0, 0.25, 0.5, 0.75, 1].map((v) => {
                const y = 140 - v * 120;
                return (
                  <g key={v}>
                    <line
                      x1={40}
                      x2={585}
                      y1={y}
                      y2={y}
                      stroke="currentColor"
                      stroke-opacity="0.12"
                    />
                    <text x={34} y={y + 3} text-anchor="end" font-size="10" fill="currentColor">
                      {Math.round(v * 100)}%
                    </text>
                  </g>
                );
              })}
              <polyline
                fill="none"
                stroke="var(--accent)"
                stroke-width="2.5"
                points={series
                  .map((pt, idx) => {
                    const x = 40 + (idx / Math.max(1, series.length - 1)) * 545;
                    const y = 140 - pt.equity * 120;
                    return `${x.toFixed(1)},${y.toFixed(1)}`;
                  })
                  .join(" ")}
              />
              <text x={40} y={160} font-size="10" fill="currentColor">
                Age {series[0]?.age}
              </text>
              <text x={585} y={160} text-anchor="end" font-size="10" fill="currentColor">
                Age {series.at(-1)?.age} (Retire @ {retAge})
              </text>
            </svg>
          </div>
        )}

        <div class="editor-grid editor-grid--4col">
          <label class="row">
            <span>Bond-tent equity (%)</span>
            <input
              type="number"
              min={0}
              max={100}
              step={5}
              value={Math.round(draft.tent_equity_pct * 100)}
              onInput={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  tent_equity_pct: Math.max(
                    0,
                    Math.min(1, (Number(e.currentTarget.value) || 0) / 100),
                  ),
                }))
              }
            />
          </label>
          <label class="row">
            <span>Tent years before retirement</span>
            <input
              type="number"
              min={0}
              max={20}
              step={1}
              value={draft.pre_retirement_years}
              onInput={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  pre_retirement_years: Math.max(0, Math.round(Number(e.currentTarget.value) || 0)),
                }))
              }
            />
          </label>
          <label class="row">
            <span>Tent years after retirement</span>
            <input
              type="number"
              min={0}
              max={20}
              step={1}
              value={draft.post_retirement_years}
              onInput={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  post_retirement_years: Math.max(
                    0,
                    Math.round(Number(e.currentTarget.value) || 0),
                  ),
                }))
              }
            />
          </label>
          <label class="row">
            <span>Post-tent ramp years</span>
            <input
              type="number"
              min={0}
              max={20}
              step={1}
              value={draft.tent_ramp_years}
              onInput={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  tent_ramp_years: Math.max(0, Math.round(Number(e.currentTarget.value) || 0)),
                }))
              }
            />
          </label>
        </div>

        <div class="table-wrap" style={{ marginTop: "12px" }}>
          <table class="review-data-table">
            <thead>
              <tr>
                <th>Age Anchor</th>
                <th class="num-col">Equity %</th>
                <th class="num-col">Bond %</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              {anchors.map((a) => (
                <tr key={a.age}>
                  <th>Age {a.age}</th>
                  <td class="num-col">
                    <input
                      type="number"
                      min={0}
                      max={100}
                      step={5}
                      style={{ width: "80px" }}
                      value={Math.round(a.equity * 100)}
                      onChange={(e) => {
                        const pct = Math.max(0, Math.min(100, Number(e.currentTarget.value) || 0));
                        setDraft((prev) => ({
                          ...prev,
                          equity_by_age: {
                            ...prev.equity_by_age,
                            [String(a.age)]: Number((pct / 100).toFixed(4)),
                          },
                        }));
                      }}
                    />
                    %
                  </td>
                  <td class="num-col mono">{fmtPct(1 - a.equity)}</td>
                  <td>
                    {anchors.length > 1 && (
                      <button
                        type="button"
                        class="btn btn--sm"
                        onClick={() => {
                          const nextMap = { ...draft.equity_by_age };
                          delete nextMap[String(a.age)];
                          setDraft((prev) => ({ ...prev, equity_by_age: nextMap }));
                        }}
                      >
                        Remove
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div class="whatif-controls">
          <label>
            Add age anchor
            <input
              type="number"
              min={18}
              max={110}
              step={1}
              value={newAge}
              onInput={(e) => setNewAge(Number(e.currentTarget.value) || 65)}
            />
          </label>
          <label>
            Equity (%)
            <input
              type="number"
              min={0}
              max={100}
              step={5}
              value={newEqPct}
              onInput={(e) => setNewEqPct(Number(e.currentTarget.value) || 0)}
            />
          </label>
          <button
            type="button"
            class="btn btn--sm"
            onClick={() => {
              const age = Math.max(18, Math.min(110, Math.round(newAge)));
              const eq = Math.max(0, Math.min(1, newEqPct / 100));
              setDraft((prev) => ({
                ...prev,
                equity_by_age: { ...prev.equity_by_age, [String(age)]: eq },
              }));
            }}
          >
            + Add anchor
          </button>
        </div>

        {compareError && (
          <p class="error small" role="alert">
            {compareError}
          </p>
        )}
      </section>

      {compareRes && (
        <section class="panel">
          <h2>Monte Carlo Comparison (Current vs. Proposed Glidepath)</h2>
          <div class="table-wrap">
            <table class="review-data-table">
              <thead>
                <tr>
                  <th>Metric</th>
                  <th class="num-col">Current Plan</th>
                  <th class="num-col">Proposed Glidepath</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th>Success Rate</th>
                  <td class="num-col mono">{fmtPct(compareRes.current.kpis.successRate)}</td>
                  <td class="num-col mono">{fmtPct(compareRes.proposed.kpis.successRate)}</td>
                </tr>
                <tr>
                  <th>Median Final Net Worth</th>
                  <td class="num-col mono">
                    {fmtMoney(compareRes.current.kpis.medianFinalNetWorth)}
                  </td>
                  <td class="num-col mono">
                    {fmtMoney(compareRes.proposed.kpis.medianFinalNetWorth)}
                  </td>
                </tr>
                <tr>
                  <th>P10 Final Net Worth</th>
                  <td class="num-col mono">{fmtMoney(compareRes.current.kpis.p10FinalNetWorth)}</td>
                  <td class="num-col mono">
                    {fmtMoney(compareRes.proposed.kpis.p10FinalNetWorth)}
                  </td>
                </tr>
                <tr>
                  <th>P90 Final Net Worth</th>
                  <td class="num-col mono">{fmtMoney(compareRes.current.kpis.p90FinalNetWorth)}</td>
                  <td class="num-col mono">
                    {fmtMoney(compareRes.proposed.kpis.p90FinalNetWorth)}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
