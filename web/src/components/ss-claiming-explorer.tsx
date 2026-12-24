import { type McMethod, type RunResult, type SsCompareResult, engine } from "@engine";
import { useMemo, useState } from "preact/hooks";
import {
  EngineRpcUnavailableError,
  compareSocialSecurity,
  hasRpcSupport,
} from "../engine/explorer-client";
import { getPath, setPath } from "../lib/config-edit";
import { fmtMoney, fmtPct } from "../lib/format";
import type { PlanStore } from "../state/plan-store";

/** Exact SSA claiming-age adjustment relative to Full Retirement Age 67 (supports fractional ages). */
export function ssClaimingFactor(claimingAge: number): number {
  const clamped = Math.min(70, Math.max(62, claimingAge));
  const months = Math.round(clamped * 12);
  const delta = months - 67 * 12;
  if (delta === 0) return 1.0;
  if (delta > 0) return 1.0 + delta * (0.08 / 12);
  const monthsEarly = -delta;
  const first36 = Math.min(36, monthsEarly);
  const beyond36 = Math.max(0, monthsEarly - 36);
  return 1.0 - first36 * (5 / 900) - beyond36 * (5 / 1200);
}

/** Cumulative real Social Security collected from claimingAge through longevityAge (inclusive). */
export function cumulativeRealSS(
  monthlyAt67: number,
  claimingAge: number,
  longevityAge: number,
): number {
  if (monthlyAt67 <= 0 || longevityAge < claimingAge) return 0;
  const annual = monthlyAt67 * 12 * ssClaimingFactor(claimingAge);
  return annual * (longevityAge - claimingAge + 1);
}

/** Age at which delaying from earlyAge to lateAge breaks even in real cumulative dollars. */
export function ssBreakEvenAge(earlyAge: number, lateAge: number): number | null {
  if (lateAge <= earlyAge) return null;
  const rEarly = ssClaimingFactor(earlyAge);
  const rLate = ssClaimingFactor(lateAge);
  if (rLate <= rEarly) return null;
  const age = (rLate * lateAge - rEarly * earlyAge) / (rLate - rEarly);
  return Number(age.toFixed(1));
}

function splitAgeYearsMonths(age: number): { years: number; months: number } {
  const totalMonths = Math.round(Math.min(70, Math.max(62, age)) * 12);
  return { years: Math.floor(totalMonths / 12), months: totalMonths % 12 };
}

function joinAgeYearsMonths(years: number, months: number): number {
  return Number((Math.min(70, Math.max(62, years)) + months / 12).toFixed(4));
}

interface StrategyPreset {
  id: string;
  label: string;
  primaryAge: number;
  spouseAge?: number;
}

interface EvaluatedStrategy extends StrategyPreset {
  config: unknown;
  result: RunResult;
  primaryMonthly: number;
  spouseMonthly: number;
}

export interface SocialSecurityExplorerCache {
  evalSims: number;
  evaluated: EvaluatedStrategy[];
  rpcCompare?: SsCompareResult | null;
}

export function SocialSecurityExplorer({
  store,
  method,
  seed,
  cache,
  onSaveAsScenario,
  canSaveScenario = false,
}: {
  store: PlanStore;
  method: McMethod;
  seed: number;
  cache?: { current: SocialSecurityExplorerCache | null };
  onSaveAsScenario?: (config: unknown, suggestedName: string) => void;
  canSaveScenario?: boolean;
}) {
  const config = store.config.value;
  const hasSpouse = getPath(config, "spouse") != null;
  const primaryBenefit67 = Number(getPath(config, "social_security.primary_benefit_at_67") ?? 0);
  const spouseBenefit67 = Number(getPath(config, "social_security.spouse_benefit_at_67") ?? 0);
  const currentPrimaryAge = Number(getPath(config, "social_security.primary_claiming_age") ?? 67);
  const currentSpouseAge = Number(getPath(config, "social_security.spouse_claiming_age") ?? 67);
  const currentTopup = Boolean(getPath(config, "social_security.spousal_topup_enabled") ?? false);
  const currentCutPct = Number(getPath(config, "social_security.benefit_reduction_pct") ?? 0);
  const currentCutYear = Number(getPath(config, "social_security.benefit_reduction_year") ?? 2033);
  const primaryLongevity = Number(getPath(config, "primary.longevity_age") ?? 92);
  const spouseLongevity = Number(getPath(config, "spouse.longevity_age") ?? 92);

  const [evalSims, setEvalSims] = useState(cache?.current?.evalSims ?? 250);
  const [running, setRunning] = useState(false);
  const [runningRpc, setRunningRpc] = useState(false);
  const [error, setError] = useState("");
  const [evaluated, setEvaluated] = useState<EvaluatedStrategy[]>(cache?.current?.evaluated ?? []);
  const [rpcCompare, setRpcCompare] = useState<SsCompareResult | null>(
    cache?.current?.rpcCompare ?? null,
  );

  // Fractional age & stress-test controls
  const pSplit = splitAgeYearsMonths(currentPrimaryAge);
  const sSplit = splitAgeYearsMonths(currentSpouseAge);
  const [customPrimaryYears, setCustomPrimaryYears] = useState(pSplit.years);
  const [customPrimaryMonths, setCustomPrimaryMonths] = useState(pSplit.months);
  const [customSpouseYears, setCustomSpouseYears] = useState(sSplit.years);
  const [customSpouseMonths, setCustomSpouseMonths] = useState(sSplit.months);
  const [spousalTopup, setSpousalTopup] = useState(currentTopup);
  const [cutEnabled, setCutEnabled] = useState(currentCutPct > 0);
  const [cutPct, setCutPct] = useState(currentCutPct > 0 ? Math.round(currentCutPct * 100) : 22);
  const [cutYear, setCutYear] = useState(currentCutYear);
  const [timelineTab, setTimelineTab] = useState<"monthly" | "cumulative">("monthly");

  const customPrimaryAge = joinAgeYearsMonths(customPrimaryYears, customPrimaryMonths);
  const customSpouseAge = joinAgeYearsMonths(customSpouseYears, customSpouseMonths);

  const singlePreview = useMemo(() => {
    return [62, 65, 67, 70].map((age) => ({
      age,
      factor: ssClaimingFactor(age),
      monthly: primaryBenefit67 * ssClaimingFactor(age),
      cumulative: cumulativeRealSS(primaryBenefit67, age, primaryLongevity),
      breakEvenVs62: age > 62 ? ssBreakEvenAge(62, age) : null,
    }));
  }, [primaryBenefit67, primaryLongevity]);

  const presets: StrategyPreset[] = useMemo(() => {
    if (!hasSpouse) {
      return [
        { id: "p62", label: "Claim early (62)", primaryAge: 62 },
        { id: "p65", label: "Claim at Medicare (65)", primaryAge: 65 },
        { id: "p67", label: "Full Retirement Age (67)", primaryAge: 67 },
        { id: "p70", label: "Maximum delayed (70)", primaryAge: 70 },
      ];
    }
    const primaryHigher = primaryBenefit67 >= spouseBenefit67;
    return [
      { id: "both62", label: "Both early (62 / 62)", primaryAge: 62, spouseAge: 62 },
      { id: "both67", label: "Both FRA (67 / 67)", primaryAge: 67, spouseAge: 67 },
      {
        id: "split62_70",
        label: primaryHigher ? "Split: higher delays (70 / 62)" : "Split: higher delays (62 / 70)",
        primaryAge: primaryHigher ? 70 : 62,
        spouseAge: primaryHigher ? 62 : 70,
      },
      {
        id: "split67_70",
        label: primaryHigher ? "Split: FRA + delay (70 / 67)" : "Split: FRA + delay (67 / 70)",
        primaryAge: primaryHigher ? 70 : 67,
        spouseAge: primaryHigher ? 67 : 70,
      },
      { id: "both70", label: "Both delay to max (70 / 70)", primaryAge: 70, spouseAge: 70 },
    ];
  }, [hasSpouse, primaryBenefit67, spouseBenefit67]);

  function buildConfiguredSsPlan(pAge: number, sAge?: number): unknown {
    let next = JSON.parse(JSON.stringify(config));
    next = setPath(next, "social_security.primary_claiming_age", pAge);
    if (hasSpouse && sAge !== undefined) {
      next = setPath(next, "social_security.spouse_claiming_age", sAge);
    }
    next = setPath(next, "social_security.spousal_topup_enabled", spousalTopup);
    next = setPath(next, "social_security.benefit_reduction_pct", cutEnabled ? cutPct / 100 : 0);
    next = setPath(next, "social_security.benefit_reduction_year", cutEnabled ? cutYear : null);
    return next;
  }

  async function runMatrix() {
    setRunning(true);
    setError("");
    setEvaluated([]);
    try {
      if (!engine.isReady()) await engine.bootstrap();
      const activeScenario = store.scenario?.value ?? "mean";
      const activeStochastic = Boolean(store.stochastic?.value);
      const opts = {
        simulations: evalSims,
        method,
        seed,
        ...(activeScenario !== "mean" ? { scenario: activeScenario } : {}),
        ...(activeStochastic ? { stochastic: true } : {}),
      };
      const tasks = presets.map((preset) => ({
        preset,
        next: buildConfiguredSsPlan(preset.primaryAge, preset.spouseAge),
      }));
      const slots: Array<EvaluatedStrategy | undefined> = new Array(tasks.length);
      let aborted = false;
      try {
        const rows = await Promise.all(
          tasks.map(async ({ preset, next }, index) => {
            const res = await engine.run(next, opts);
            const row: EvaluatedStrategy = {
              ...preset,
              config: next,
              result: res,
              primaryMonthly: primaryBenefit67 * ssClaimingFactor(preset.primaryAge),
              spouseMonthly:
                hasSpouse && preset.spouseAge !== undefined
                  ? spouseBenefit67 * ssClaimingFactor(preset.spouseAge)
                  : 0,
            };
            if (!aborted) {
              slots[index] = row;
              setEvaluated(slots.filter((r): r is EvaluatedStrategy => r !== undefined));
            }
            return row;
          }),
        );
        setEvaluated(rows);
        if (cache) cache.current = { evalSims, evaluated: rows, rpcCompare };
      } catch (err) {
        aborted = true;
        setEvaluated([]);
        if (cache) cache.current = null;
        throw err;
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(false);
    }
  }

  async function runEngineTimelines() {
    setRunningRpc(true);
    setError("");
    try {
      const strategies = [
        {
          id: "custom",
          label: hasSpouse
            ? `Custom (${customPrimaryYears}y ${customPrimaryMonths}m / ${customSpouseYears}y ${customSpouseMonths}m)`
            : `Custom (${customPrimaryYears}y ${customPrimaryMonths}m)`,
          primary_age: customPrimaryAge,
          ...(hasSpouse ? { spouse_age: customSpouseAge } : {}),
        },
        ...presets.map((p) => ({
          id: p.id,
          label: p.label,
          primary_age: p.primaryAge,
          ...(hasSpouse && p.spouseAge !== undefined ? { spouse_age: p.spouseAge } : {}),
        })),
      ];
      const res = await compareSocialSecurity(config, {
        strategies,
        eval_sims: 0,
        method,
        seed,
        spousal_topup: spousalTopup,
        benefit_reduction_pct: cutEnabled ? cutPct / 100 : 0,
        benefit_reduction_year: cutEnabled ? cutYear : null,
      });
      setRpcCompare(res);
      if (cache) cache.current = { evalSims, evaluated, rpcCompare: res };
    } catch (e) {
      if (!(e instanceof EngineRpcUnavailableError)) {
        setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setRunningRpc(false);
    }
  }

  const noBenefitsConfigured = primaryBenefit67 <= 0 && (!hasSpouse || spouseBenefit67 <= 0);

  return (
    <section class="panel" aria-label="Social Security claiming explorer">
      <h2>Social Security claiming optimizer</h2>
      <p class="muted small">
        Compare claiming ages 62–70 (with exact months), spousal 50% top-up, survivor step-up,
        benefit-cut stress testing, and full-plan Monte Carlo impact. Current plan: primary at age{" "}
        <strong>{currentPrimaryAge}</strong>
        {hasSpouse ? `, spouse at age ${currentSpouseAge}` : ""}.
      </p>

      {noBenefitsConfigured ? (
        <output class="coverage-notice">
          Enter estimated monthly Social Security benefits at age 67 under Household &amp; Social
          Security in the editor to compare claiming strategies.
        </output>
      ) : (
        <>
          <div class="table-wrap" style={{ marginBottom: "12px" }}>
            <table class="review-data-table">
              <caption>
                Primary claiming age preview (through longevity age {primaryLongevity})
              </caption>
              <thead>
                <tr>
                  <th>Claiming age</th>
                  <th class="num-col">% of FRA</th>
                  <th class="num-col">Monthly benefit</th>
                  <th class="num-col">Cumulative real (to {primaryLongevity})</th>
                  <th class="num-col">Break-even vs. 62</th>
                </tr>
              </thead>
              <tbody>
                {singlePreview.map((item) => (
                  <tr key={item.age}>
                    <th>
                      Age {item.age}{" "}
                      {item.age === currentPrimaryAge && <span class="pill">Current</span>}
                    </th>
                    <td class="num-col">{fmtPct(item.factor)}</td>
                    <td class="num-col">{fmtMoney(item.monthly)}/mo</td>
                    <td class="num-col">{fmtMoney(item.cumulative)}</td>
                    <td class="num-col">
                      {item.breakEvenVs62 !== null ? `Age ${item.breakEvenVs62}` : "Baseline"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {hasSpouse && spouseBenefit67 > 0 && (
            <p class="muted small">
              Spouse FRA benefit: {fmtMoney(spouseBenefit67)}/mo (longevity age {spouseLongevity}).
              Delaying the higher earner’s benefit to 70 permanently increases the survivor benefit.
            </p>
          )}

          <div class="whatif-controls" style={{ marginTop: "10px" }}>
            <label>
              Primary custom age (yrs)
              <select
                value={String(customPrimaryYears)}
                onChange={(e) => {
                  const yr = Number(e.currentTarget.value);
                  setCustomPrimaryYears(yr);
                  if (yr === 70) setCustomPrimaryMonths(0);
                }}
              >
                {[62, 63, 64, 65, 66, 67, 68, 69, 70].map((y) => (
                  <option key={y} value={String(y)}>
                    {y}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Primary +months
              <select
                value={String(customPrimaryMonths)}
                disabled={customPrimaryYears === 70}
                onChange={(e) => setCustomPrimaryMonths(Number(e.currentTarget.value))}
              >
                {[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((m) => (
                  <option key={`pm-${m}`} value={String(m)}>
                    +{m} mo
                  </option>
                ))}
              </select>
            </label>

            {hasSpouse && (
              <>
                <label>
                  Spouse custom age (yrs)
                  <select
                    value={String(customSpouseYears)}
                    onChange={(e) => {
                      const yr = Number(e.currentTarget.value);
                      setCustomSpouseYears(yr);
                      if (yr === 70) setCustomSpouseMonths(0);
                    }}
                  >
                    {[62, 63, 64, 65, 66, 67, 68, 69, 70].map((y) => (
                      <option key={y} value={String(y)}>
                        {y}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Spouse +months
                  <select
                    value={String(customSpouseMonths)}
                    disabled={customSpouseYears === 70}
                    onChange={(e) => setCustomSpouseMonths(Number(e.currentTarget.value))}
                  >
                    {[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((m) => (
                      <option key={`sm-${m}`} value={String(m)}>
                        +{m} mo
                      </option>
                    ))}
                  </select>
                </label>
                <label
                  class="row"
                  style={{ flexDirection: "row", alignItems: "center", gap: "6px" }}
                >
                  <input
                    type="checkbox"
                    checked={spousalTopup}
                    onChange={(e) => setSpousalTopup(e.currentTarget.checked)}
                  />
                  <span>Spousal 50% excess top-up</span>
                </label>
              </>
            )}

            <label class="row" style={{ flexDirection: "row", alignItems: "center", gap: "6px" }}>
              <input
                type="checkbox"
                checked={cutEnabled}
                onChange={(e) => setCutEnabled(e.currentTarget.checked)}
              />
              <span>Trust-fund cut stress test</span>
            </label>

            {cutEnabled && (
              <>
                <label>
                  Cut (%)
                  <input
                    type="number"
                    min={5}
                    max={50}
                    step={1}
                    value={cutPct}
                    onChange={(e) => setCutPct(Number(e.currentTarget.value))}
                  />
                </label>
                <label>
                  Starting year
                  <input
                    type="number"
                    min={2026}
                    max={2060}
                    value={cutYear}
                    onChange={(e) => setCutYear(Number(e.currentTarget.value))}
                  />
                </label>
              </>
            )}

            <button
              type="button"
              class="btn btn--sm"
              onClick={() =>
                store.replaceConfig(buildConfiguredSsPlan(customPrimaryAge, customSpouseAge))
              }
            >
              Apply custom SS settings
            </button>
          </div>

          <div class="whatif-controls">
            <label>
              Simulations per strategy
              <select
                value={String(evalSims)}
                onChange={(e) => setEvalSims(Number(e.currentTarget.value))}
              >
                <option value="100">100 · quick</option>
                <option value="250">250 · balanced</option>
                <option value="500">500 · thorough</option>
              </select>
            </label>
            <button
              type="button"
              class="btn btn--primary"
              disabled={running}
              onClick={() => void runMatrix()}
            >
              {running
                ? "Comparing claiming strategies…"
                : `Compare ${presets.length} claiming strategies`}
            </button>
            {hasRpcSupport() && (
              <button
                type="button"
                class="btn"
                disabled={runningRpc}
                onClick={() => void runEngineTimelines()}
              >
                {runningRpc ? "Building timelines…" : "Compare income & break-even curves"}
              </button>
            )}
          </div>

          {error && (
            <p class="error small" role="alert">
              {error}
            </p>
          )}

          {rpcCompare && rpcCompare.strategies.length > 0 && (
            <div style={{ marginTop: "12px" }}>
              <div class="section-header-row">
                <h3>Engine Social Security timelines</h3>
                <div class="segmented" role="tablist" aria-label="SS timeline view">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={timelineTab === "monthly"}
                    class={`segmented__btn ${timelineTab === "monthly" ? "segmented__btn--active" : ""}`}
                    onClick={() => setTimelineTab("monthly")}
                  >
                    Monthly Income (with survivor step-up)
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={timelineTab === "cumulative"}
                    class={`segmented__btn ${timelineTab === "cumulative" ? "segmented__btn--active" : ""}`}
                    onClick={() => setTimelineTab("cumulative")}
                  >
                    Cumulative Lifetime Benefit
                  </button>
                </div>
              </div>
              <SsTimelineChart strategies={rpcCompare.strategies} mode={timelineTab} />
            </div>
          )}

          {evaluated.length > 0 && (
            <div class="table-wrap">
              <table class="review-data-table">
                <thead>
                  <tr>
                    <th>Strategy</th>
                    <th class="num-col">Monthly SS</th>
                    <th class="num-col">Adjusted funded</th>
                    <th class="num-col">Planned met</th>
                    <th class="num-col">Median taxes</th>
                    <th class="num-col">Median final NW</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {evaluated.map((row) => {
                    const isCurrent =
                      row.primaryAge === currentPrimaryAge &&
                      (!hasSpouse || row.spouseAge === currentSpouseAge);
                    return (
                      <tr key={row.id}>
                        <th>
                          {row.label} {isCurrent && <span class="pill">Current</span>}
                        </th>
                        <td class="num-col">
                          {fmtMoney(row.primaryMonthly + row.spouseMonthly)}/mo
                        </td>
                        <td class="num-col">
                          {fmtPct(
                            row.result.outcomes?.adjusted_spending_met_rate ??
                              row.result.kpis.successRate,
                          )}
                        </td>
                        <td class="num-col">
                          {row.result.outcomes
                            ? fmtPct(row.result.outcomes.planned_spending_met_rate)
                            : "—"}
                        </td>
                        <td class="num-col">{fmtMoney(row.result.kpis.medianLifetimeTaxes)}</td>
                        <td class="num-col">{fmtMoney(row.result.kpis.medianFinalNetWorth)}</td>
                        <td>
                          {!isCurrent && (
                            <div class="plan-toolbar__group">
                              <button
                                type="button"
                                class="btn btn--sm"
                                onClick={() => store.replaceConfig(row.config)}
                              >
                                Apply ages
                              </button>
                              {onSaveAsScenario && (
                                <button
                                  type="button"
                                  class="btn btn--sm btn--ghost"
                                  disabled={!canSaveScenario}
                                  title={
                                    canSaveScenario
                                      ? "Save this Social Security strategy as a new scenario"
                                      : "Maximum scenarios reached"
                                  }
                                  onClick={() => onSaveAsScenario(row.config, `SS: ${row.label}`)}
                                >
                                  Save as scenario
                                </button>
                              )}
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  );
}

const LINE_COLORS = [
  "var(--accent)",
  "var(--good)",
  "var(--warn-line)",
  "var(--acct-taxable)",
  "var(--series-taxes)",
  "var(--acct-exempt)",
];

function SsTimelineChart({
  strategies,
  mode,
}: {
  strategies: SsCompareResult["strategies"];
  mode: "monthly" | "cumulative";
}) {
  const w = 740;
  const h = 210;
  const m = { top: 16, right: 16, bottom: 26, left: 64 };
  const innerW = w - m.left - m.right;
  const innerH = h - m.top - m.bottom;

  const firstSeries =
    mode === "monthly"
      ? (strategies[0]?.monthly_timeline ?? [])
      : (strategies[0]?.cumulative_timeline ?? []);
  if (firstSeries.length === 0) return null;

  const maxV =
    Math.max(
      ...strategies.flatMap((s) =>
        mode === "monthly"
          ? s.monthly_timeline.map((p) => p.total_monthly)
          : s.cumulative_timeline.map((p) => p.cumulative_total),
      ),
      1,
    ) * 1.1;

  const xAt = (i: number) =>
    m.left + (firstSeries.length <= 1 ? innerW / 2 : (i / (firstSeries.length - 1)) * innerW);
  const yAt = (v: number) => m.top + innerH - (v / maxV) * innerH;

  return (
    <div style={{ marginBottom: "14px" }}>
      <div class="chart-legend">
        {strategies.map((s, idx) => (
          <span key={s.id} class="legend-item">
            <span
              class="legend-swatch legend-swatch--line"
              style={{ background: LINE_COLORS[idx % LINE_COLORS.length] }}
            />
            {s.label}
          </span>
        ))}
      </div>
      <div class="chart-wrap">
        <svg viewBox={`0 0 ${w} ${h}`} class="chart" role="img" aria-label={`SS ${mode} chart`}>
          {[0, maxV / 2, maxV].map((v) => (
            <g key={v}>
              <line
                x1={m.left}
                x2={w - m.right}
                y1={yAt(v)}
                y2={yAt(v)}
                stroke="currentColor"
                stroke-opacity="0.1"
              />
              <text
                x={m.left - 6}
                y={yAt(v) + 3}
                text-anchor="end"
                font-size="10"
                fill="currentColor"
              >
                {fmtMoney(v)}
              </text>
            </g>
          ))}
          {strategies.map((s, idx) => {
            const pts =
              mode === "monthly"
                ? s.monthly_timeline.map((p) => p.total_monthly)
                : s.cumulative_timeline.map((p) => p.cumulative_total);
            const path = pts
              .map((val, i) => `${i === 0 ? "M" : "L"} ${xAt(i)} ${yAt(val)}`)
              .join(" ");
            return (
              <path
                key={s.id}
                d={path}
                fill="none"
                stroke={LINE_COLORS[idx % LINE_COLORS.length]}
                stroke-width="2"
              />
            );
          })}
          {[0, Math.floor((firstSeries.length - 1) / 2), firstSeries.length - 1]
            .filter((idx, pos, arr) => idx >= 0 && arr.indexOf(idx) === pos)
            .map((idx) => (
              <text
                key={idx}
                x={xAt(idx)}
                y={h - 6}
                text-anchor="middle"
                font-size="10"
                fill="currentColor"
              >
                Age {firstSeries[idx]?.primary_age}
              </text>
            ))}
        </svg>
      </div>
    </div>
  );
}
