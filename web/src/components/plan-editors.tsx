import type { McMethod } from "@engine";
import { useEffect, useState } from "preact/hooks";
import { getPath, setPath } from "../lib/config-edit";
import { validateConfig } from "../lib/config-validation";
import { fmtMoney, fmtPct } from "../lib/format";
import {
  type ConfigObject,
  accountTax,
  configFieldId,
  effectiveSavingsOrder,
  items,
  nextItemId,
  removeAccount,
  removeListItem,
  setSavingsOrder,
} from "../lib/guided-editor";
import {
  MILESTONE_VISUALS,
  computeLifePhases,
  extractPlanMilestones,
  groupMilestonesByYear,
} from "../lib/milestones";
import { US_STATES, stateTaxNotice } from "../lib/state-tax";
import type { PlanStore } from "../state/plan-store";
import { ConfirmButton } from "./confirm-button";
import { DebtsAndHecmEditor } from "./editors/debts-hecm-editor";
import { HealthcareLtcEditor } from "./editors/healthcare-ltc-editor";
import {
  DetailedBudgeterAndPeriodicPanel,
  StreamTypeFields,
} from "./editors/pensions-periodic-editor";
import { WithdrawalOrderEditor } from "./editors/withdrawal-order-editor";
import { Field } from "./plan-field";
import { RuleControls } from "./rule-controls";

export { PlanEstateEditor } from "./editors/estate-checklist";

function FrequencyAmountField({
  store,
  path,
  defaultPeriod = "monthly",
}: {
  store: PlanStore;
  path: string;
  defaultPeriod?: "monthly" | "annual";
}) {
  const [period, setPeriod] = useState<"monthly" | "annual">(defaultPeriod);
  const monthly = Number(getPath(store.config.value, path) ?? 0);
  const shown = period === "annual" ? monthly * 12 : monthly;
  const id = configFieldId(path);
  const commit = (raw: string) => {
    const val = Number(raw);
    if (Number.isFinite(val) && val >= 0) {
      store.setConfigField(path, period === "annual" ? val / 12 : val);
    }
  };
  return (
    <div class="editor-field">
      <div class="field-label-row">
        <label class="field-label-text" htmlFor={id}>
          {period === "annual" ? "Annual amount ($)" : "Monthly amount ($)"}
        </label>
        <fieldset class="segmented segmented--xs" aria-label="Amount frequency">
          <button
            type="button"
            class={`segmented__btn ${period === "monthly" ? "segmented__btn--active" : ""}`}
            aria-pressed={period === "monthly"}
            onClick={() => setPeriod("monthly")}
          >
            /mo
          </button>
          <button
            type="button"
            class={`segmented__btn ${period === "annual" ? "segmented__btn--active" : ""}`}
            aria-pressed={period === "annual"}
            onClick={() => setPeriod("annual")}
          >
            /yr
          </button>
        </fieldset>
      </div>
      <input
        id={id}
        type="number"
        min={0}
        step="any"
        value={Number(shown.toFixed(2))}
        onChange={(e) => commit(e.currentTarget.value)}
        onBlur={(e) => commit(e.currentTarget.value)}
      />
      <p class="muted small mono field-preview">
        {period === "annual"
          ? `${fmtMoney(monthly)}/mo · ${fmtMoney(monthly * 12)}/yr`
          : `${fmtMoney(monthly * 12)}/yr`}
      </p>
    </div>
  );
}

const ACCOUNT_TYPES = [
  "checking",
  "savings",
  "money_market",
  "brokerage",
  "401k",
  "403b",
  "457b",
  "roth_401k",
  "roth_403b",
  "roth_457b",
  "trad_ira",
  "roth_ira",
  "inherited_ira",
  "inherited_roth_ira",
  "hsa",
  "529",
  "business",
  "real_estate",
  "vehicle",
  "other",
];

const ACCOUNT_TYPE_LABELS: Record<string, string> = {
  checking: "Checking",
  savings: "Savings",
  money_market: "Money Market",
  brokerage: "Taxable Brokerage",
  "401k": "401(k)",
  trad_401k: "Traditional 401(k)",
  "403b": "403(b)",
  "457b": "457(b)",
  roth_401k: "Roth 401(k)",
  roth_403b: "Roth 403(b)",
  roth_457b: "Roth 457(b)",
  trad_ira: "Traditional IRA",
  roth_ira: "Roth IRA",
  inherited_ira: "Inherited IRA (10-yr)",
  inherited_roth_ira: "Inherited Roth IRA (10-yr)",
  hsa: "HSA",
  "529": "529 Plan",
  business: "Business / Private Equity",
  real_estate: "Real Estate",
  vehicle: "Vehicle",
  other: "Other",
};

const WORKPLACE_TYPES = new Set([
  "401k",
  "trad_401k",
  "roth_401k",
  "403b",
  "457b",
  "roth_403b",
  "roth_457b",
]);

const TAX_BADGE_LABELS: Record<string, { label: string; cls: string }> = {
  taxable: { label: "Taxable", cls: "pill--taxable" },
  pre_tax: { label: "Pre-tax", cls: "pill--pre-tax" },
  roth: { label: "Roth", cls: "pill--roth" },
  tax_exempt: { label: "Tax-exempt", cls: "pill--exempt" },
};

function ownerOptionsFor(config: unknown) {
  const pName = String(getPath(config, "primary.name") || "You");
  if (!getPath(config, "spouse")) return [{ value: "primary", label: pName }];
  const sName = String(getPath(config, "spouse.name") || "Partner");
  return [
    { value: "primary", label: pName },
    { value: "spouse", label: sName },
  ];
}

const TAX_OPTIONS = [
  { value: "taxable", label: "Taxable" },
  { value: "pre_tax", label: "Pre-tax" },
  { value: "roth", label: "Roth" },
  { value: "tax_exempt", label: "Tax-exempt" },
];

const COVERAGE_OPTIONS = [
  { value: "auto", label: "Auto (ACA <65, Medicare 65+)" },
  { value: "employer", label: "Employer coverage" },
  { value: "aca", label: "ACA marketplace" },
  { value: "medicare", label: "Medicare" },
  { value: "none", label: "None / modeled manually" },
];

const STRATEGIES = [
  { value: "fixed", label: "Keep planned spending" },
  { value: "guardrails", label: "Guardrails (floor & ceiling)" },
  { value: "dynamic", label: "Dynamic" },
  { value: "percent_of_portfolio", label: "Percentage of portfolio" },
  { value: "floor_ceiling", label: "Floor and ceiling" },
];

function startYearOf(config: unknown): number {
  return Number(getPath(config, "start_year")) || new Date().getFullYear() + 1;
}

function openingYearOf(config: unknown): number {
  return Number(getPath(config, "start_year")) || new Date().getFullYear();
}

function effectiveAccountTax(account: ConfigObject): string {
  return String(account.tax_treatment ?? accountTax(String(account.type ?? "other")));
}

function accountOwner(account: ConfigObject): string {
  return String(account.owner ?? "primary").toLowerCase();
}

function birthYearOf(config: unknown, who: "primary" | "spouse"): number | null {
  const raw = String(getPath(config, `${who}.birth_date`) ?? "");
  const yr = Number(raw.slice(0, 4));
  return Number.isFinite(yr) && yr > 1900 ? yr : null;
}

/* ============================================================================
 * 1. Summary & Household (Snapshot Hero + People-First Cards + Life Phases)
 * ========================================================================== */
function personInitials(name: string, fallback: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return fallback;
  const first = parts[0] ?? "";
  if (parts.length === 1) return first.slice(0, 2).toUpperCase();
  const last = parts[parts.length - 1] ?? "";
  return `${first[0] ?? ""}${last[0] ?? ""}`.toUpperCase();
}

export function PlanSummaryEditor({ store }: { store: PlanStore }) {
  const config = store.config.value;
  const dependents = items(config, "dependents");
  const accounts = items(config, "accounts");
  const mortgages = items(config, "mortgages");
  const debts = items(config, "debts");

  const allMilestones = extractPlanMilestones(config);
  const lifeMilestones = allMilestones.filter((m) => m.tier === "life");
  const cashflowCount = allMilestones.length - lifeMilestones.length;
  const [showCashEvents, setShowCashEvents] = useState(false);
  const visibleMilestones = showCashEvents ? allMilestones : lifeMilestones;
  const yearGroups = groupMilestonesByYear(config, visibleMilestones);
  const phases = computeLifePhases(config);
  const totalPhaseYears = phases.reduce((s, p) => s + p.years, 0) || 1;

  const hasSpouse = getPath(config, "spouse") != null;
  const startYr = startYearOf(config);
  const planName = String(getPath(config, "name") || "Retirement plan");
  const stateCode = String(getPath(config, "state") || "CA").toUpperCase();
  const stateEntry = US_STATES.find((s) => s.code === stateCode);
  const stateLabel = stateEntry ? `${stateEntry.name} (${stateEntry.code})` : stateCode;
  const balanceDate = String(getPath(config, "balance_date") ?? "");
  const legacyGoal = Number(getPath(config, "legacy_goal") ?? 0);

  const totalAssets = accounts.reduce((sum, a) => sum + Number(a.balance ?? 0), 0);
  const totalDebt =
    mortgages.reduce((sum, m) => sum + Number(m.balance ?? m.principal ?? 0), 0) +
    debts.reduce((sum, d) => sum + Number(d.balance ?? 0), 0);
  const currentNetWorth = totalAssets - totalDebt;

  const pBirth = birthYearOf(config, "primary");
  const sBirth = hasSpouse ? birthYearOf(config, "spouse") : null;
  const pRetYr = Number(String(getPath(config, "primary.retirement_date") ?? "").slice(0, 4));
  const pLong = Number(getPath(config, "primary.longevity_age") ?? 90);
  const sLong = Number(getPath(config, "spouse.longevity_age") ?? 90);
  const yearsToRetire = Number.isFinite(pRetYr) ? Math.max(0, pRetYr - startYr) : 0;
  const horizonEndYear = Math.max(
    startYr + 1,
    pBirth ? pBirth + pLong : startYr + 40,
    sBirth ? sBirth + sLong : startYr + 1,
  );
  const retirementRunway = Math.max(
    0,
    horizonEndYear - (Number.isFinite(pRetYr) ? Math.max(startYr, pRetYr) : startYr),
  );

  const addSpouse = () => {
    const pBirthStr = String(getPath(config, "primary.birth_date") ?? "1980-01-01");
    const pRetStr = String(getPath(config, "primary.retirement_date") ?? "2045-01-01");
    let next = setPath(config, "spouse", {
      name: "Partner",
      birth_date: pBirthStr,
      retirement_date: pRetStr,
      longevity_age: 92,
      coverage_type: "auto",
    });
    const existingSs = getPath(next, "social_security");
    if (existingSs == null || typeof existingSs !== "object") {
      next = setPath(next, "social_security", {
        primary_benefit_at_67: 0,
        primary_claiming_age: 67,
        spouse_benefit_at_67: 0,
        spouse_claiming_age: 67,
      });
    } else {
      if (getPath(next, "social_security.spouse_benefit_at_67") == null) {
        next = setPath(next, "social_security.spouse_benefit_at_67", 0);
      }
      if (getPath(next, "social_security.spouse_claiming_age") == null) {
        next = setPath(next, "social_security.spouse_claiming_age", 67);
      }
    }
    store.replaceConfig(next);
  };

  const removeSpouse = () => {
    let next = setPath(config, "spouse", null);
    const accts = items(next, "accounts").map((a) =>
      a.owner === "spouse" ? { ...a, owner: "primary" } : a,
    );
    next = setPath(next, "accounts", accts);
    const streams = items(next, "income_streams").map((s) =>
      s.owner === "spouse" ? { ...s, owner: "primary" } : s,
    );
    next = setPath(next, "income_streams", streams);
    if (getPath(next, "social_security") != null) {
      next = setPath(next, "social_security.spouse_benefit_at_67", 0);
    }
    store.replaceConfig(next);
  };

  const stateNoticeText = stateTaxNotice(stateCode);

  return (
    <div class="plan-page summary-page">
      {/* Tier 1: Household Snapshot Hero */}
      <section class="panel summary-hero">
        <div class="summary-hero__top">
          <div>
            <div class="summary-hero__eyebrow">
              <span class="pill pill--accent">
                {hasSpouse ? "Married Filing Jointly" : "Single"}
              </span>
              <span class="pill">{stateLabel}</span>
              {balanceDate && <span class="muted small">Balances as of {balanceDate}</span>}
            </div>
            <h2 class="summary-hero__title">{planName}</h2>
          </div>
        </div>

        <div class="summary-kpis">
          <div class="summary-kpi">
            <span class="summary-kpi__label">Starting net worth</span>
            <strong class="summary-kpi__value mono">{fmtMoney(currentNetWorth)}</strong>
            <span class="summary-kpi__sub muted small">
              {fmtMoney(totalAssets)} assets
              {totalDebt > 0 ? ` · ${fmtMoney(totalDebt)} debt` : ""}
            </span>
          </div>
          <div class="summary-kpi">
            <span class="summary-kpi__label">Time to retirement</span>
            <strong class="summary-kpi__value mono">
              {yearsToRetire === 0
                ? "Retired"
                : `${yearsToRetire} yr${yearsToRetire === 1 ? "" : "s"}`}
            </strong>
            <span class="summary-kpi__sub muted small">
              {Number.isFinite(pRetYr) ? `Target year ${pRetYr}` : `Starts ${startYr}`}
            </span>
          </div>
          <div class="summary-kpi">
            <span class="summary-kpi__label">Retirement runway</span>
            <strong class="summary-kpi__value mono">{retirementRunway} yrs</strong>
            <span class="summary-kpi__sub muted small">Modeled through {horizonEndYear}</span>
          </div>
          <div class="summary-kpi">
            <span class="summary-kpi__label">Legacy goal</span>
            <strong class="summary-kpi__value mono">
              {legacyGoal > 0 ? fmtMoney(legacyGoal) : "No target"}
            </strong>
            <span class="summary-kpi__sub muted small">
              {hasSpouse
                ? `Survivor spend ${Math.round(Number(getPath(config, "survivor_expense_ratio") ?? 0.75) * 100)}%`
                : "Today’s purchasing power"}
            </span>
          </div>
        </div>

        {stateNoticeText && <output class="coverage-notice">{stateNoticeText}</output>}

        <details class="summary-edit-drawer">
          <summary class="summary-edit-drawer__trigger">Edit plan settings &amp; location</summary>
          <div class="summary-edit-drawer__body">
            <div class="editor-grid">
              <Field store={store} field={{ path: "name", label: "Plan name" }} />
              <Field
                store={store}
                field={{
                  path: "balance_date",
                  label: "Statement date",
                  kind: "date",
                  optional: true,
                }}
              />
              <Field
                store={store}
                field={{
                  path: "state",
                  label: "State of residence",
                  kind: "select",
                  options: US_STATES.map((s) => ({
                    value: s.code,
                    label: `${s.name} (${s.code})`,
                  })),
                  fallback: "CA",
                  hint: "Full model for CA, 0% for no-tax states (with WA LTCG), and simplified schedules for 25 other major states + DC.",
                }}
              />
              <Field
                store={store}
                field={{
                  path: "legacy_goal",
                  label: "Legacy goal (today’s dollars)",
                  kind: "number",
                  min: 0,
                }}
              />
              {hasSpouse && (
                <Field
                  store={store}
                  field={{
                    path: "survivor_expense_ratio",
                    label: "Survivor spending ratio (%)",
                    kind: "percent",
                    min: 10,
                    max: 100,
                    fallback: 0.75,
                    optional: true,
                    hint: "Share of household expenses that continues after the first spouse passes.",
                  }}
                />
              )}
            </div>
          </div>
        </details>
      </section>

      {/* Tier 2: People-First Household Roster & Dependents */}
      <section class="panel">
        <div class="section-header-row">
          <div>
            <h2>Household members</h2>
            <p class="muted small">
              Ages, retirement timing, healthcare path, and Social Security at a glance. Expand any
              card to edit.
            </p>
          </div>
          {!hasSpouse ? (
            <button type="button" class="btn btn--sm" onClick={addSpouse}>
              + Add spouse / partner
            </button>
          ) : (
            <ConfirmButton
              label="Remove spouse"
              confirmLabel="Confirm remove spouse"
              onConfirm={removeSpouse}
            />
          )}
        </div>

        <div class="member-grid">
          {(["primary", "spouse"] as const)
            .filter((person) => getPath(config, person) != null)
            .map((person) => {
              const pName = String(
                getPath(config, `${person}.name`) ?? (person === "primary" ? "You" : "Partner"),
              );
              const bYr = birthYearOf(config, person);
              const curAge = bYr ? Math.max(0, startYr - bYr) : null;
              const retYr = Number(
                String(getPath(config, `${person}.retirement_date`) ?? "").slice(0, 4),
              );
              const retAge = bYr && Number.isFinite(retYr) ? Math.max(0, retYr - bYr) : null;
              const longAge = Number(getPath(config, `${person}.longevity_age`) ?? 90);
              const cov = String(getPath(config, `${person}.coverage_type`) ?? "auto");
              const covLabel = COVERAGE_OPTIONS.find((o) => o.value === cov)?.label ?? cov;
              const ssBen = Number(getPath(config, `social_security.${person}_benefit_at_67`) ?? 0);
              const ssAge = Number(getPath(config, `social_security.${person}_claiming_age`) ?? 67);
              const rmdAge = bYr && bYr >= 1960 ? 75 : 73;

              return (
                <article key={person} class="member-card" data-role={person}>
                  <div class="member-card__head">
                    <div class="member-avatar" data-role={person} aria-hidden="true">
                      {personInitials(pName, person === "primary" ? "P" : "S")}
                    </div>
                    <div class="member-card__identity">
                      <div class="member-card__name-row">
                        <h3>{pName}</h3>
                        <span class="pill">{person === "primary" ? "Primary" : "Spouse"}</span>
                      </div>
                      <p class="member-card__ages muted small">
                        {curAge !== null ? `Age ${curAge}` : "Birth date unset"}
                        {" → "}
                        {retAge !== null
                          ? `Retires at ${retAge} (${retYr})`
                          : Number.isFinite(retYr)
                            ? `Retires ${retYr}`
                            : "Retirement unset"}
                        {" → "}
                        Plan to {longAge}
                      </p>
                    </div>
                  </div>

                  <dl class="member-stats">
                    <div>
                      <dt>Social Security</dt>
                      <dd class="mono">
                        {ssBen > 0 ? `${fmtMoney(ssBen)}/mo · claim ${ssAge}` : "Not modeled"}
                      </dd>
                    </div>
                    <div>
                      <dt>Healthcare</dt>
                      <dd>{covLabel}</dd>
                    </div>
                    <div>
                      <dt>RMDs begin</dt>
                      <dd class="mono">
                        Age {rmdAge}
                        {bYr ? ` (${bYr + rmdAge})` : ""}
                      </dd>
                    </div>
                  </dl>

                  <details class="summary-edit-drawer">
                    <summary class="summary-edit-drawer__trigger">
                      Edit {pName}’s profile &amp; Social Security
                    </summary>
                    <div class="summary-edit-drawer__body">
                      <div class="editor-grid">
                        <Field
                          store={store}
                          field={{
                            path: `${person}.name`,
                            label: `${person === "primary" ? "Your" : "Partner’s"} name`,
                          }}
                        />
                        <Field
                          store={store}
                          field={{
                            path: `${person}.birth_date`,
                            label: "Birth date",
                            kind: "date",
                          }}
                        />
                        <Field
                          store={store}
                          field={{
                            path: `${person}.retirement_date`,
                            label: "Retirement date",
                            kind: "date",
                          }}
                        />
                        <Field
                          store={store}
                          field={{
                            path: `${person}.longevity_age`,
                            label: "Plan through age",
                            kind: "number",
                            min: 1,
                            max: 120,
                            step: 1,
                            fallback: 90,
                          }}
                        />
                        <Field
                          store={store}
                          field={{
                            path: `${person}.coverage_type`,
                            label: "Healthcare coverage",
                            kind: "select",
                            options: COVERAGE_OPTIONS,
                            fallback: "auto",
                          }}
                        />
                        <Field
                          store={store}
                          field={{
                            path: `social_security.${person}_benefit_at_67`,
                            label: "Social Security at 67 ($/month)",
                            kind: "number",
                            min: 0,
                            fallback: person === "primary" ? 3000 : 2500,
                          }}
                        />
                        <Field
                          store={store}
                          field={{
                            path: `social_security.${person}_claiming_age`,
                            label: "Claim Social Security at age",
                            kind: "number",
                            min: 62,
                            max: 70,
                            fallback: 67,
                          }}
                        />
                      </div>
                    </div>
                  </details>
                </article>
              );
            })}
        </div>

        {/* Dependents + Shared SS COLA footer inside Household */}
        <div class="household-subbar">
          <div class="household-subbar__deps">
            <div class="household-subbar__head">
              <div>
                <strong>Dependents ({dependents.length})</strong>
                <span class="muted small">
                  {" "}
                  · Drives ACA household size (&lt;26) &amp; Child Tax Credit (&lt;17)
                </span>
              </div>
              <button
                type="button"
                class="btn btn--sm"
                onClick={() => {
                  const next: ConfigObject = {
                    name: `Child ${dependents.length + 1}`,
                    birth_date: `${startYr - 5}-01-01`,
                  };
                  store.setConfigField("dependents", [...dependents, next]);
                }}
              >
                + Add dependent
              </button>
            </div>
            {dependents.length > 0 && (
              <div class="editor-items-list" style={{ marginTop: "8px" }}>
                {dependents.map((dep, index) => {
                  const depBirth = Number(String(dep.birth_date ?? "").slice(0, 4));
                  const depAge =
                    Number.isFinite(depBirth) && depBirth > 1900
                      ? Math.max(0, startYr - depBirth)
                      : null;
                  return (
                    // biome-ignore lint/suspicious/noArrayIndexKey: dependents have no unique id in schema; index keeps focus stable while editing
                    <details key={index} class="editor-item">
                      <summary class="editor-item__summary">
                        <span class="editor-item__title-group">
                          <strong class="editor-item__name">
                            {String(dep.name ?? `Child ${index + 1}`)}
                          </strong>
                          {depAge !== null && <span class="pill">Age {depAge}</span>}
                          {Number.isFinite(depBirth) && depBirth > 1900 && (
                            <span class="muted small">ACA through {depBirth + 26}</span>
                          )}
                        </span>
                        <span class="muted small mono">{String(dep.birth_date ?? "")}</span>
                      </summary>
                      <div class="editor-item__body">
                        <div class="editor-grid">
                          <Field
                            store={store}
                            field={{ path: `dependents.${index}.name`, label: "Name" }}
                          />
                          <Field
                            store={store}
                            field={{
                              path: `dependents.${index}.birth_date`,
                              label: "Birth date",
                              kind: "date",
                            }}
                          />
                        </div>
                        <div class="editor-item__footer">
                          <button
                            type="button"
                            class="btn btn--sm btn--danger"
                            onClick={() =>
                              store.replaceConfig(removeListItem(config, "dependents", index))
                            }
                          >
                            Remove
                          </button>
                        </div>
                      </div>
                    </details>
                  );
                })}
              </div>
            )}
          </div>

          <details class="summary-edit-drawer">
            <summary class="summary-edit-drawer__trigger">
              Social Security COLA:{" "}
              <span class="mono">
                {(
                  Number(
                    getPath(config, "social_security.cola_rate") ??
                      getPath(config, "economic.inflation") ??
                      0.0254,
                  ) * 100
                ).toFixed(2)}
                %
              </span>
            </summary>
            <div class="summary-edit-drawer__body">
              <div class="editor-grid">
                <Field
                  store={store}
                  field={{
                    path: "social_security.cola_rate",
                    label: "Social Security COLA (%)",
                    kind: "percent",
                    min: 0,
                    max: 15,
                    fallback: Number(getPath(config, "economic.inflation") ?? 0.0254),
                    optional: true,
                  }}
                />
              </div>
            </div>
          </details>
        </div>
      </section>

      {/* Tier 3: Visual Life Phases Ribbon + Chronological Life Events */}
      <section class="panel">
        <div class="section-header-row">
          <div>
            <h2>Life phases &amp; financial journey</h2>
            <p class="muted small">
              Your planning horizon segmented into key stages, followed by chronological life
              milestones.
            </p>
          </div>
          {cashflowCount > 0 && (
            <fieldset class="segmented" aria-label="Journey event filter">
              <button
                type="button"
                class={`segmented__btn ${!showCashEvents ? "segmented__btn--active" : ""}`}
                aria-pressed={!showCashEvents}
                onClick={() => setShowCashEvents(false)}
              >
                Life events ({lifeMilestones.length})
              </button>
              <button
                type="button"
                class={`segmented__btn ${showCashEvents ? "segmented__btn--active" : ""}`}
                aria-pressed={showCashEvents}
                onClick={() => setShowCashEvents(true)}
              >
                All (+{cashflowCount} windfalls)
              </button>
            </fieldset>
          )}
        </div>

        {phases.length > 0 && (
          <div class="life-phases" aria-label="Retirement life phases">
            <div class="life-phases__bar">
              {phases.map((phase) => (
                <div
                  key={phase.id}
                  class="life-phases__seg"
                  style={
                    {
                      flexGrow: phase.years,
                      "--phase-color": phase.color,
                    } as Record<string, string | number>
                  }
                  title={`${phase.label}: ${phase.startYear}–${phase.endYear} (${phase.years} yrs)`}
                >
                  <span class="life-phases__seg-bar" />
                  <div class="life-phases__seg-meta">
                    <strong>{phase.label}</strong>
                    <span class="muted small mono">
                      {phase.startYear}–{phase.endYear} · {phase.years}y
                    </span>
                    <span class="muted small">
                      {Math.round((phase.years / totalPhaseYears) * 100)}% · {phase.subtitle}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        <ol class="journey-timeline journey-timeline--rail">
          {yearGroups.map((group) => {
            const lead = group.events[0];
            const leadColor = lead ? MILESTONE_VISUALS[lead.kind].color : "var(--accent)";
            return (
              <li key={group.year} class="journey-year">
                <div class="journey-year__stamp">
                  <span class="journey-year__num mono">{group.year}</span>
                  {group.primaryAge !== null && (
                    <span class="journey-year__age muted small">
                      Age {group.primaryAge}
                      {group.spouseAge !== null ? ` / ${group.spouseAge}` : ""}
                    </span>
                  )}
                </div>
                <div class="journey-year__node" aria-hidden="true">
                  <span class="journey-year__dot" style={{ borderColor: leadColor }} />
                </div>
                <div class="journey-year__events">
                  {group.events.map((ev, idx) => {
                    const vis = MILESTONE_VISUALS[ev.kind];
                    return (
                      <span
                        key={`${group.year}-${ev.kind}-${ev.label}-${idx}`}
                        class="journey-chip"
                        data-kind={ev.kind}
                        style={{ "--chip-accent": vis.color } as Record<string, string>}
                      >
                        <svg
                          class="journey-chip__icon"
                          viewBox="0 0 16 16"
                          width="13"
                          height="13"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="1.6"
                          stroke-linecap="round"
                          stroke-linejoin="round"
                          aria-hidden="true"
                        >
                          <path d={vis.iconPath} />
                        </svg>
                        <span class="journey-chip__label">{ev.label}</span>
                        {ev.detail && <span class="journey-chip__detail mono">{ev.detail}</span>}
                      </span>
                    );
                  })}
                </div>
              </li>
            );
          })}
        </ol>
      </section>
    </div>
  );
}

/* ============================================================================
 * 2. Accounts & Savings
 * ========================================================================== */
export function PlanAccountsEditor({ store }: { store: PlanStore }) {
  const config = store.config.value;
  const accounts = items(config, "accounts");
  const order = effectiveSavingsOrder(config);
  const [error, setError] = useState("");
  const [openIds, setOpenIds] = useState<Record<string, boolean>>(() => {
    const initial: Record<string, boolean> = {};
    if (accounts.length <= 2) {
      for (const a of accounts) initial[String(a.id)] = true;
    }
    return initial;
  });

  const totalBalance = accounts.reduce((sum, a) => sum + Number(a.balance ?? 0), 0);
  const allExpanded = accounts.length > 0 && accounts.every((a) => Boolean(openIds[String(a.id)]));
  const toggleAllAccounts = () => {
    const next: Record<string, boolean> = {};
    if (!allExpanded) {
      for (const a of accounts) next[String(a.id)] = true;
    }
    setOpenIds(next);
  };
  const ownerMap = new Map(ownerOptionsFor(config).map((o) => [o.value, o.label]));
  const eligibleSurplus = accounts.filter(
    (account) =>
      account.liquid !== false &&
      (account.tax_treatment ?? accountTax(String(account.type))) === "taxable" &&
      !["hsa", "529", "real_estate", "vehicle"].includes(String(account.type)),
  );
  const addablePriority = accounts.filter(
    (account) =>
      account.liquid !== false &&
      !["real_estate", "vehicle"].includes(String(account.type)) &&
      !order.includes(String(account.id)),
  );

  return (
    <div class="plan-page">
      <section class="panel">
        <div class="section-header-row">
          <div>
            <h2>
              Accounts &amp; Assets{" "}
              <span class="pill">
                {accounts.length} · {fmtMoney(totalBalance)}
              </span>
            </h2>
            <p class="muted small">
              Click any account row to edit balances, tax buckets, employer matching, fees, and cost
              basis.
            </p>
          </div>
          <div class="plan-toolbar__group">
            {accounts.length > 1 && (
              <button type="button" class="btn btn--sm btn--ghost" onClick={toggleAllAccounts}>
                {allExpanded ? "Collapse all" : "Expand all"}
              </button>
            )}
            <button
              type="button"
              class="btn btn--primary btn--sm"
              onClick={() => {
                const newId = nextItemId(accounts, "account");
                setOpenIds((prev) => ({ ...prev, [newId]: true }));
                store.setConfigField("accounts", [
                  ...accounts,
                  {
                    id: newId,
                    name: "New account",
                    type: "brokerage",
                    tax_treatment: "taxable",
                    owner: "primary",
                    balance: 0,
                  },
                ]);
              }}
            >
              + Add account
            </button>
          </div>
        </div>

        {getPath(config, "input_metadata.account_breakdown") === "missing" && (
          <div class="coverage-notice" style={{ marginBottom: "12px" }}>
            <p class="small" style={{ margin: "0 0 8px" }}>
              Replace the total savings estimate with your actual accounts. Remove the estimate to
              avoid counting the same money twice, then confirm your breakdown so early-retirement
              account access can be assessed.
            </p>
            <button
              type="button"
              class="btn btn--sm btn--primary"
              onClick={() => store.setConfigField("input_metadata.account_breakdown", "provided")}
            >
              Confirm account breakdown
            </button>
          </div>
        )}

        {error && (
          <p class="error small" role="alert">
            {error}
          </p>
        )}

        <div class="editor-items-list">
          {accounts.map((account, index) => {
            const prefix = `accounts.${index}`;
            const id = String(account.id);
            const type = String(account.type ?? "other");
            const tax = String(account.tax_treatment ?? accountTax(type));
            const cash = ["checking", "savings", "money_market"].includes(type);
            const isWorkplace = WORKPLACE_TYPES.has(type);
            const isInherited = ["inherited_ira", "inherited_roth_ira"].includes(type);
            const taxBadge = TAX_BADGE_LABELS[tax] ?? { label: tax, cls: "" };
            const ownerLabel = ownerMap.get(String(account.owner ?? "primary")) ?? "You";
            return (
              <details
                key={id}
                class="editor-item"
                open={Boolean(openIds[id])}
                onToggle={(e) => {
                  const isOpen = e.currentTarget.open;
                  setOpenIds((prev) => (prev[id] === isOpen ? prev : { ...prev, [id]: isOpen }));
                }}
              >
                <summary class="editor-item__summary">
                  <span class="editor-item__title-group">
                    <strong class="editor-item__name">
                      {String(account.name ?? `Account ${index + 1}`)}
                    </strong>
                    <span class={`pill ${taxBadge.cls}`}>{taxBadge.label}</span>
                    <span class="muted small">
                      {ACCOUNT_TYPE_LABELS[type] ?? type} · {ownerLabel}
                    </span>
                  </span>
                  <span class="editor-item__value mono">
                    {fmtMoney(Number(account.balance ?? 0))}
                  </span>
                </summary>
                <div class="editor-item__body">
                  <div class="editor-grid">
                    <Field
                      store={store}
                      field={{ path: `${prefix}.name`, label: "Account name" }}
                    />
                    <label class="row" htmlFor={configFieldId(`${prefix}.type`)}>
                      <span>Account type</span>
                      <select
                        id={configFieldId(`${prefix}.type`)}
                        value={type}
                        onChange={(event) => {
                          const selected = event.currentTarget.value;
                          const newTax = accountTax(selected);
                          let next = setPath(config, `${prefix}.type`, selected);
                          next = setPath(next, `${prefix}.tax_treatment`, newTax);
                          if (account.owner === "joint" && newTax !== "taxable")
                            next = setPath(next, `${prefix}.owner`, "primary");
                          if (["checking", "savings", "money_market"].includes(selected))
                            next = setPath(next, `${prefix}.asset_class`, "cash");
                          else if (cash && account.asset_class === "cash")
                            next = setPath(next, `${prefix}.asset_class`, null);
                          if (selected === "business" && account.liquid === undefined)
                            next = setPath(next, `${prefix}.liquid`, false);
                          if (
                            ["inherited_ira", "inherited_roth_ira"].includes(selected) &&
                            account.inherited_start_year == null
                          ) {
                            next = setPath(
                              next,
                              `${prefix}.inherited_start_year`,
                              openingYearOf(config),
                            );
                          }
                          if (!WORKPLACE_TYPES.has(selected)) {
                            next = setPath(next, `${prefix}.employer_match`, 0);
                            next = setPath(next, `${prefix}.employer_match_limit`, 0);
                          }
                          if (selected !== "roth_ira") {
                            next = setPath(next, `${prefix}.roth_contribution_basis`, 0);
                            next = setPath(next, `${prefix}.roth_conversion_basis`, []);
                          }
                          if (
                            getPath(next, "surplus_account_id") === account.id &&
                            (newTax !== "taxable" ||
                              ["hsa", "529", "real_estate", "vehicle"].includes(selected))
                          ) {
                            next = JSON.parse(
                              JSON.stringify(setPath(next, "surplus_account_id", undefined)),
                            );
                          }
                          store.replaceConfig(next);
                        }}
                      >
                        {[...new Set([...ACCOUNT_TYPES, type])].map((value) => (
                          <option value={value} key={value}>
                            {ACCOUNT_TYPE_LABELS[value] ?? value.replaceAll("_", " ")}
                          </option>
                        ))}
                      </select>
                    </label>
                    <Field
                      store={store}
                      field={{
                        path: `${prefix}.tax_treatment`,
                        label: "Tax treatment",
                        kind: "select",
                        options:
                          accountTax(type) === "taxable"
                            ? TAX_OPTIONS
                            : type === "401k"
                              ? TAX_OPTIONS.filter((o) => ["pre_tax", "roth"].includes(o.value))
                              : TAX_OPTIONS.filter((o) => o.value === accountTax(type)),
                        fallback: accountTax(type),
                      }}
                    />
                    <Field
                      store={store}
                      field={{
                        path: `${prefix}.owner`,
                        label: "Owner",
                        kind: "select",
                        options: ownerOptionsFor(config),
                        fallback: "primary",
                      }}
                    />
                    <Field
                      store={store}
                      field={{
                        path: `${prefix}.balance`,
                        label: "Balance ($)",
                        kind: "number",
                        min: 0,
                      }}
                    />
                    {tax === "taxable" && !cash && !["real_estate", "vehicle"].includes(type) && (
                      <Field
                        store={store}
                        field={{
                          path: `${prefix}.cost_basis`,
                          label: "Taxable cost basis ($)",
                          kind: "number",
                          min: 0,
                          optional: true,
                        }}
                      />
                    )}
                    {isInherited && (
                      <Field
                        store={store}
                        field={{
                          path: `${prefix}.inherited_start_year`,
                          label: "Year inherited (10-year rule)",
                          kind: "number",
                          min: 1900,
                          max: 2200,
                          step: 1,
                          fallback: openingYearOf(config),
                          optional: true,
                        }}
                      />
                    )}
                    {tax === "roth" && (
                      <>
                        {type === "roth_ira" && (
                          <Field
                            store={store}
                            field={{
                              path: `${prefix}.roth_contribution_basis`,
                              label: "Roth regular contributions ($)",
                              kind: "number",
                              min: 0,
                              fallback: 0,
                              optional: true,
                            }}
                          />
                        )}
                        <Field
                          store={store}
                          field={{
                            path: `${prefix}.roth_first_contribution_year`,
                            label: "First Roth contribution year",
                            kind: "number",
                            min: 1900,
                            max: openingYearOf(config),
                            step: 1,
                            optional: true,
                          }}
                        />
                      </>
                    )}
                  </div>
                  <details class="nested-details">
                    <summary>Allocation, matching, fees &amp; yields</summary>
                    <div class="editor-grid" style={{ marginTop: "8px" }}>
                      {isWorkplace && (
                        <>
                          <Field
                            store={store}
                            field={{
                              path: `${prefix}.employer_match`,
                              label: "Employer match rate (%)",
                              kind: "percent",
                              min: 0,
                              max: 200,
                              fallback: 0,
                              optional: true,
                              hint: "Match fraction on employee contribution up to limit (e.g., 50% or 100%).",
                            }}
                          />
                          <Field
                            store={store}
                            field={{
                              path: `${prefix}.employer_match_limit`,
                              label: "Matched employee contribution cap ($)",
                              kind: "number",
                              min: 0,
                              fallback: 0,
                              optional: true,
                            }}
                          />
                        </>
                      )}
                      <Field
                        store={store}
                        field={{
                          path: `${prefix}.equity_pct`,
                          label: "Equity allocation override (%)",
                          kind: "percent",
                          min: 0,
                          max: 100,
                          optional: true,
                          hint: "Leave blank to follow the portfolio glidepath.",
                        }}
                      />
                      <Field
                        store={store}
                        field={{
                          path: `${prefix}.liquid`,
                          label: "Liquid / available for withdrawals",
                          kind: "checkbox",
                          fallback: true,
                        }}
                      />
                      <Field
                        store={store}
                        field={{
                          path: `${prefix}.exclude_from_withdrawals`,
                          label: "Exclude from voluntary withdrawals (RMDs still apply)",
                          kind: "checkbox",
                          fallback: false,
                        }}
                      />
                      <Field
                        store={store}
                        field={{
                          path: `${prefix}.early_withdrawal_exempt`,
                          label: "Early withdrawal exempt (Rule of 55 / 72(t))",
                          kind: "checkbox",
                          fallback: false,
                        }}
                      />
                      <Field
                        store={store}
                        field={{
                          path: `${prefix}.growth_rate`,
                          label: "Real return override (%)",
                          kind: "percent",
                          optional: true,
                        }}
                      />
                      <Field
                        store={store}
                        field={{
                          path: `${prefix}.expense_ratio`,
                          label: "Annual fees (%)",
                          kind: "percent",
                          min: 0,
                          max: 10,
                          fallback: 0,
                          optional: true,
                        }}
                      />
                      <Field
                        store={store}
                        field={{
                          path: `${prefix}.contribution_end_date`,
                          label: "Stop contributions on",
                          kind: "date",
                          optional: true,
                        }}
                      />
                      {tax === "taxable" && (
                        <>
                          <Field
                            store={store}
                            field={{
                              path: `${prefix}.investment_income_profile`,
                              label: "Investment income profile",
                              kind: "select",
                              optional: true,
                              fallback: "",
                              options: [
                                { value: "", label: "Custom yields / no profile" },
                                { value: "none", label: "No distributions" },
                                { value: "stock_index", label: "Stock index (illustrative)" },
                                { value: "balanced", label: "Balanced (illustrative)" },
                                { value: "income", label: "Income (illustrative)" },
                                { value: "cash", label: "Cash (illustrative)" },
                              ],
                            }}
                          />
                          <Field
                            store={store}
                            field={{
                              path: `${prefix}.dividend_yield`,
                              label: "Dividend yield (%)",
                              kind: "percent",
                              min: 0,
                              max: 100,
                              optional: true,
                            }}
                          />
                          <Field
                            store={store}
                            field={{
                              path: `${prefix}.interest_yield`,
                              label: "Interest yield (%)",
                              kind: "percent",
                              min: 0,
                              max: 100,
                              optional: true,
                            }}
                          />
                          {!["real_estate", "vehicle", "business"].includes(type) && !cash && (
                            <Field
                              store={store}
                              field={{
                                path: `${prefix}.turnover_pct`,
                                label: "Annual portfolio turnover (%)",
                                kind: "percent",
                                min: 0,
                                max: 100,
                                fallback: 0,
                                optional: true,
                                hint: "Fraction of unrealized gains realized annually as capital gains.",
                              }}
                            />
                          )}
                          <Field
                            store={store}
                            field={{
                              path: `${prefix}.qualified_dividend_share`,
                              label: "Qualified dividend share (%)",
                              kind: "percent",
                              min: 0,
                              max: 100,
                              optional: true,
                            }}
                          />
                        </>
                      )}
                    </div>
                  </details>
                  <div class="editor-item__footer">
                    <button
                      type="button"
                      class="btn btn--sm btn--danger"
                      onClick={() => {
                        try {
                          store.replaceConfig(removeAccount(config, String(account.id)));
                          setError("");
                        } catch (caught) {
                          setError(caught instanceof Error ? caught.message : String(caught));
                        }
                      }}
                    >
                      Remove account
                    </button>
                  </div>
                </div>
              </details>
            );
          })}
        </div>
      </section>

      <section class="panel">
        <h2>Savings priority order &amp; excess cash</h2>
        <p class="muted small">
          Working-year surplus funds accounts below in order up to their annual caps (0 =
          unlimited). Remaining surplus flows to the excess savings destination.
        </p>
        <ol class="savings-order-list">
          {order.map((id, index) => {
            const accountIndex = accounts.findIndex((a) => a.id === id);
            const account = accounts[accountIndex];
            if (!account) return null;
            return (
              <li key={id} class="savings-order-item">
                <div>
                  <strong>{String(account.name)}</strong>
                  <Field
                    store={store}
                    field={{
                      path: `accounts.${accountIndex}.annual_contribution_cap`,
                      label: "Annual contribution cap ($)",
                      kind: "number",
                      min: 0,
                      fallback:
                        Number(account.monthly_contribution) > 0
                          ? Number(account.monthly_contribution) * 12
                          : 0,
                    }}
                  />
                </div>
                <div class="plan-toolbar__group">
                  <button
                    type="button"
                    class="btn btn--sm"
                    disabled={index === 0}
                    onClick={() => {
                      const next = [...order];
                      const prev = next[index - 1];
                      const cur = next[index];
                      if (prev !== undefined && cur !== undefined) {
                        next[index - 1] = cur;
                        next[index] = prev;
                      }
                      store.replaceConfig(setSavingsOrder(config, next));
                    }}
                  >
                    ↑ Earlier
                  </button>
                  <button
                    type="button"
                    class="btn btn--sm"
                    disabled={index === order.length - 1}
                    onClick={() => {
                      const next = [...order];
                      const cur = next[index];
                      const after = next[index + 1];
                      if (cur !== undefined && after !== undefined) {
                        next[index] = after;
                        next[index + 1] = cur;
                      }
                      store.replaceConfig(setSavingsOrder(config, next));
                    }}
                  >
                    ↓ Later
                  </button>
                  <button
                    type="button"
                    class="btn btn--sm"
                    onClick={() =>
                      store.replaceConfig(
                        setSavingsOrder(
                          config,
                          order.filter((v) => v !== id),
                        ),
                      )
                    }
                  >
                    Remove
                  </button>
                </div>
              </li>
            );
          })}
        </ol>
        <div class="editor-grid">
          {addablePriority.length > 0 && (
            <label class="row">
              <span>Add account to savings order</span>
              <select
                value=""
                onChange={(e) => {
                  if (e.currentTarget.value) {
                    store.replaceConfig(setSavingsOrder(config, [...order, e.currentTarget.value]));
                  }
                }}
              >
                <option value="">Choose an account…</option>
                {addablePriority.map((a) => (
                  <option key={String(a.id)} value={String(a.id)}>
                    {String(a.name)}
                  </option>
                ))}
              </select>
            </label>
          )}
          <Field
            store={store}
            field={{
              path: "surplus_account_id",
              label: "Excess savings destination",
              kind: "select",
              optional: true,
              fallback: "",
              options: [
                { value: "", label: "Automatic: checking, taxable brokerage, then cash" },
                ...eligibleSurplus.map((a) => ({
                  value: String(a.id),
                  label: String(a.name),
                })),
              ],
            }}
          />
        </div>
      </section>
    </div>
  );
}

/* ============================================================================
 * 3. Income & Windfalls
 * ========================================================================== */
export function PlanIncomeEditor({ store }: { store: PlanStore }) {
  const config = store.config.value;
  const streams = items(config, "income_streams");
  const windfalls = items(config, "windfalls");
  const accounts = items(config, "accounts");
  const hasSpouse = getPath(config, "spouse") != null;
  const taxableAccounts = accounts.filter(
    (a) =>
      effectiveAccountTax(a) === "taxable" &&
      !["real_estate", "vehicle", "hsa", "529"].includes(String(a.type)),
  );
  const startYear = startYearOf(config);
  const ownerMap = new Map(ownerOptionsFor(config).map((o) => [o.value, o.label]));
  const [openStreamIds, setOpenStreamIds] = useState<Record<string, boolean>>(() => {
    const initial: Record<string, boolean> = {};
    if (streams.length <= 2) {
      for (const s of streams) initial[String(s.id ?? "")] = true;
    }
    return initial;
  });
  const allStreamsOpen =
    streams.length > 0 && streams.every((s, idx) => Boolean(openStreamIds[String(s.id ?? idx)]));
  const toggleAllStreams = () => {
    const next: Record<string, boolean> = {};
    if (!allStreamsOpen) {
      streams.forEach((s, idx) => {
        next[String(s.id ?? idx)] = true;
      });
    }
    setOpenStreamIds(next);
  };

  return (
    <div class="plan-page">
      <section class="panel">
        <div class="section-header-row">
          <div>
            <h2>
              Income streams <span class="muted small">({streams.length})</span>
            </h2>
            <p class="muted small">
              Salaries, bonuses, consulting, pensions, or passive income. Toggle /mo or /yr when
              entering amounts.
            </p>
          </div>
          <div class="plan-toolbar__group">
            {streams.length > 1 && (
              <button type="button" class="btn btn--sm btn--ghost" onClick={toggleAllStreams}>
                {allStreamsOpen ? "Collapse all" : "Expand all"}
              </button>
            )}
            <button
              type="button"
              class="btn btn--primary btn--sm"
              onClick={() => {
                const retDate = String(
                  getPath(config, "primary.retirement_date") ?? `${startYear + 15}-01-01`,
                );
                const newId = nextItemId(streams, "income");
                setOpenStreamIds((prev) => ({ ...prev, [newId]: true }));
                store.setConfigField("income_streams", [
                  ...streams,
                  {
                    id: newId,
                    name: "New income stream",
                    owner: "primary",
                    monthly_amount: 5000,
                    start_date: `${startYear}-01-01`,
                    end_date: retDate,
                    growth_rate: 0,
                    is_w2: true,
                  },
                ]);
              }}
            >
              + Add income
            </button>
          </div>
        </div>

        <div class="editor-items-list">
          {streams.map((item, index) => {
            const prefix = `income_streams.${index}`;
            const keyId = String(item.id ?? index);
            const complexComp =
              item.base_salary != null || item.bonus != null || item.equity != null;
            const monthly = Number(item.monthly_amount ?? 0);
            const ownerLabel = ownerMap.get(String(item.owner ?? "primary")) ?? "You";
            const yearsText =
              item.start_date || item.end_date
                ? `${String(item.start_date ?? "").slice(0, 4)}–${String(item.end_date ?? "").slice(0, 4)}`
                : "";
            return (
              <details
                key={keyId}
                class="editor-item"
                open={Boolean(openStreamIds[keyId])}
                onToggle={(e) => {
                  const isOpen = e.currentTarget.open;
                  setOpenStreamIds((prev) =>
                    prev[keyId] === isOpen ? prev : { ...prev, [keyId]: isOpen },
                  );
                }}
              >
                <summary class="editor-item__summary">
                  <span class="editor-item__title-group">
                    <strong class="editor-item__name">
                      {String(item.name ?? `Income ${index + 1}`)}
                    </strong>
                    <span class="pill">
                      {item.stream_type === "pension"
                        ? "Pension"
                        : item.stream_type === "annuity"
                          ? "Annuity"
                          : item.stream_type === "rental"
                            ? "Rental"
                            : item.stream_type === "passive" || item.is_passive === true
                              ? "Passive"
                              : item.is_w2 !== false
                                ? "W-2"
                                : "Other"}
                    </span>
                    <span class="muted small">
                      {ownerLabel}
                      {yearsText ? ` · ${yearsText}` : ""}
                    </span>
                  </span>
                  <span class="editor-item__value mono">
                    {complexComp ? "Structured comp" : `${fmtMoney(monthly * 12)}/yr`}
                  </span>
                </summary>
                <div class="editor-item__body">
                  <div class="editor-grid">
                    <Field store={store} field={{ path: `${prefix}.name`, label: "Income name" }} />
                    {complexComp ? (
                      <p class="muted small">
                        Uses structured salary/bonus/equity compensation fields. Edit detailed
                        equity tranches in Assumptions &amp; Glidepath → Advanced JSON.
                      </p>
                    ) : (
                      <FrequencyAmountField
                        store={store}
                        path={`${prefix}.monthly_amount`}
                        defaultPeriod={item.is_w2 !== false ? "annual" : "monthly"}
                      />
                    )}
                    <Field
                      store={store}
                      field={{ path: `${prefix}.start_date`, label: "Start date", kind: "date" }}
                    />
                    <Field
                      store={store}
                      field={{ path: `${prefix}.end_date`, label: "End date", kind: "date" }}
                    />
                    <Field
                      store={store}
                      field={{
                        path: `${prefix}.owner`,
                        label: "Owner",
                        kind: "select",
                        options: ownerOptionsFor(config),
                        fallback: "primary",
                      }}
                    />
                    <Field
                      store={store}
                      field={{
                        path: `${prefix}.growth_rate`,
                        label: "Annual real growth (%)",
                        kind: "percent",
                        fallback: 0,
                        optional: true,
                      }}
                    />
                    <Field
                      store={store}
                      field={{
                        path: `${prefix}.is_w2`,
                        label: "W-2 wages (subject to payroll tax)",
                        kind: "checkbox",
                        fallback: true,
                      }}
                    />
                    <StreamTypeFields
                      store={store}
                      index={index}
                      item={item}
                      hasSpouse={hasSpouse}
                    />
                  </div>
                  <div class="editor-item__footer">
                    <button
                      type="button"
                      class="btn btn--sm btn--danger"
                      onClick={() =>
                        store.replaceConfig(removeListItem(config, "income_streams", index))
                      }
                    >
                      Remove income
                    </button>
                  </div>
                </div>
              </details>
            );
          })}
        </div>
      </section>

      <section class="panel">
        <h2>Social Security benefits</h2>
        <p class="muted small">
          Estimated age-67 Full Retirement Age monthly benefits and claiming ages (synced with
          Summary &amp; Household).
        </p>
        <div class="editor-grid editor-grid--3col">
          <Field
            store={store}
            field={{
              path: "social_security.primary_benefit_at_67",
              label: `${String(getPath(config, "primary.name") || "Primary")} benefit at 67 ($/mo)`,
              kind: "number",
              min: 0,
              fallback: 3000,
            }}
          />
          <Field
            store={store}
            field={{
              path: "social_security.primary_claiming_age",
              label: `${String(getPath(config, "primary.name") || "Primary")} claiming age`,
              kind: "number",
              min: 62,
              max: 70,
              fallback: 67,
            }}
          />
          {hasSpouse && (
            <>
              <Field
                store={store}
                field={{
                  path: "social_security.spouse_benefit_at_67",
                  label: `${String(getPath(config, "spouse.name") || "Partner")} benefit at 67 ($/mo)`,
                  kind: "number",
                  min: 0,
                  fallback: 2500,
                }}
              />
              <Field
                store={store}
                field={{
                  path: "social_security.spouse_claiming_age",
                  label: `${String(getPath(config, "spouse.name") || "Partner")} claiming age`,
                  kind: "number",
                  min: 62,
                  max: 70,
                  fallback: 67,
                }}
              />
            </>
          )}
          <Field
            store={store}
            field={{
              path: "social_security.cola_rate",
              label: "Social Security COLA (%)",
              kind: "percent",
              min: 0,
              max: 15,
              fallback: Number(getPath(config, "economic.inflation") ?? 0.0254),
              optional: true,
            }}
          />
        </div>
      </section>

      <section class="panel">
        <div class="section-header-row">
          <div>
            <h2>
              Windfalls &amp; lump sums <span class="muted small">({windfalls.length})</span>
            </h2>
            <p class="muted small">
              One-time inflows such as inheritances, bonuses, or private equity liquidity events.
            </p>
          </div>
          <button
            type="button"
            class="btn btn--sm"
            onClick={() => {
              store.setConfigField("windfalls", [
                ...windfalls,
                {
                  id: nextItemId(windfalls, "windfall"),
                  name: "One-time windfall",
                  amount: 50_000,
                  date: `${startYear + 2}-01-01`,
                  goes_to_account: String(taxableAccounts[0]?.id ?? ""),
                  is_taxable: false,
                },
              ]);
            }}
          >
            + Add windfall
          </button>
        </div>

        <div class="editor-cards-grid">
          {windfalls.map((item, index) => {
            const prefix = `windfalls.${index}`;
            return (
              <fieldset key={String(item.id ?? index)} class="editor-card">
                <legend>{String(item.name ?? `Windfall ${index + 1}`)}</legend>
                <Field store={store} field={{ path: `${prefix}.name`, label: "Name" }} />
                <Field
                  store={store}
                  field={{ path: `${prefix}.amount`, label: "Amount ($)", kind: "number", min: 0 }}
                />
                <Field
                  store={store}
                  field={{ path: `${prefix}.date`, label: "Date", kind: "date" }}
                />
                <Field
                  store={store}
                  field={{
                    path: `${prefix}.goes_to_account`,
                    label: "Deposit into",
                    kind: "select",
                    optional: true,
                    options: [
                      { value: "", label: "Automatic taxable destination" },
                      ...(taxableAccounts.length ? taxableAccounts : accounts).map((a) => ({
                        value: String(a.id),
                        label: String(a.name ?? a.id),
                      })),
                    ],
                  }}
                />
                <Field
                  store={store}
                  field={{
                    path: `${prefix}.is_taxable`,
                    label: "Taxable event",
                    kind: "checkbox",
                    fallback: false,
                  }}
                />
                {item.is_taxable === true && (
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.taxable_kind`,
                      label: "Tax character",
                      kind: "select",
                      options: [
                        { value: "ordinary", label: "Ordinary income" },
                        { value: "capital_gains", label: "Long-term capital gains" },
                      ],
                      fallback: "ordinary",
                    }}
                  />
                )}
                <button
                  type="button"
                  class="btn btn--sm btn--danger"
                  onClick={() => store.replaceConfig(removeListItem(config, "windfalls", index))}
                >
                  Remove windfall
                </button>
              </fieldset>
            );
          })}
        </div>
      </section>
    </div>
  );
}

/* ============================================================================
 * 4. Spending & Age Steps
 * ========================================================================== */
export function PlanExpensesEditor({ store }: { store: PlanStore }) {
  const config = store.config.value;
  const expenses = items(config, "expenses");
  const ageEvents = items(config, "age_events");
  const accounts = items(config, "accounts");
  const [error, setError] = useState("");
  const [openExpenseIds, setOpenExpenseIds] = useState<Record<string, boolean>>(() => {
    const initial: Record<string, boolean> = {};
    if (expenses.length <= 2) {
      expenses.forEach((e, idx) => {
        initial[String(e.id ?? idx)] = true;
      });
    }
    return initial;
  });
  const startYear = startYearOf(config);
  const birthYear = birthYearOf(config, "primary") ?? startYear - 40;
  const endYear = Math.max(
    startYear,
    birthYear + Number(getPath(config, "primary.longevity_age") ?? 90),
  );

  const essentialMonthly = expenses
    .filter((e) => e.is_one_time !== true && e.is_must_spend !== false)
    .reduce((sum, e) => sum + Number(e.monthly_amount ?? 0), 0);
  const discretionaryMonthly = expenses
    .filter((e) => e.is_one_time !== true && e.is_must_spend === false)
    .reduce((sum, e) => sum + Number(e.monthly_amount ?? 0), 0);
  const allExpensesOpen =
    expenses.length > 0 && expenses.every((e, idx) => Boolean(openExpenseIds[String(e.id ?? idx)]));
  const toggleAllExpenses = () => {
    const next: Record<string, boolean> = {};
    if (!allExpensesOpen) {
      expenses.forEach((e, idx) => {
        next[String(e.id ?? idx)] = true;
      });
    }
    setOpenExpenseIds(next);
  };

  return (
    <div class="plan-page">
      <section class="panel">
        <div class="section-header-row">
          <div>
            <h2>
              Spending budget{" "}
              <span class="pill">
                Essential {fmtMoney(essentialMonthly)}/mo · Discretionary{" "}
                {fmtMoney(discretionaryMonthly)}/mo
              </span>
            </h2>
            <p class="muted small">
              Click any row to edit monthly or annual budgets, essential vs. flexible priority, and
              max stress/guardrail cuts.
            </p>
          </div>
          <div class="plan-toolbar__group">
            {expenses.length > 1 && (
              <button type="button" class="btn btn--sm btn--ghost" onClick={toggleAllExpenses}>
                {allExpensesOpen ? "Collapse all" : "Expand all"}
              </button>
            )}
            <button
              type="button"
              class="btn btn--primary btn--sm"
              onClick={() => {
                const newId = nextItemId(expenses, "expense");
                setOpenExpenseIds((prev) => ({ ...prev, [newId]: true }));
                store.setConfigField("expenses", [
                  ...expenses,
                  {
                    id: newId,
                    name: "New recurring expense",
                    monthly_amount: 1000,
                    start_date: `${startYear}-01-01`,
                    end_date: `${endYear}-12-31`,
                    category: "general",
                    is_must_spend: true,
                    min_reduction: 0,
                  },
                ]);
              }}
            >
              + Add recurring
            </button>
            <button
              type="button"
              class="btn btn--sm"
              onClick={() => {
                const newId = nextItemId(expenses, "onetime");
                setOpenExpenseIds((prev) => ({ ...prev, [newId]: true }));
                store.setConfigField("expenses", [
                  ...expenses,
                  {
                    id: newId,
                    name: "One-time purchase",
                    monthly_amount: 0,
                    is_one_time: true,
                    one_time_amount: 25_000,
                    one_time_date: `${startYear + 3}-01-01`,
                    start_date: `${startYear + 3}-01-01`,
                    end_date: `${startYear + 3}-12-31`,
                    category: "general",
                    is_must_spend: false,
                    min_reduction: 0.5,
                  },
                ]);
              }}
            >
              + Add one-time
            </button>
          </div>
        </div>

        {error && (
          <p class="error small" role="alert">
            {error}
          </p>
        )}

        <div class="editor-items-list">
          {expenses.map((item, index) => {
            const prefix = `expenses.${index}`;
            const keyId = String(item.id ?? index);
            const isOneTime = item.is_one_time === true;
            const isMust = item.is_must_spend !== false;
            const monthly = Number(item.monthly_amount ?? 0);
            const amountSummary = isOneTime
              ? `${fmtMoney(Number(item.one_time_amount ?? 0))} (${String(item.one_time_date ?? "").slice(0, 4)})`
              : `${fmtMoney(monthly)}/mo · ${fmtMoney(monthly * 12)}/yr`;
            return (
              <details
                key={keyId}
                class="editor-item"
                open={Boolean(openExpenseIds[keyId])}
                onToggle={(e) => {
                  const isOpen = e.currentTarget.open;
                  setOpenExpenseIds((prev) =>
                    prev[keyId] === isOpen ? prev : { ...prev, [keyId]: isOpen },
                  );
                }}
              >
                <summary class="editor-item__summary">
                  <span class="editor-item__title-group">
                    <strong class="editor-item__name">
                      {String(item.name ?? `Expense ${index + 1}`)}
                    </strong>
                    <span class="pill">
                      {isOneTime ? "One-time" : isMust ? "Must spend" : "Flexible"}
                    </span>
                    {typeof item.category === "string" && item.category !== "general" && (
                      <span class="muted small">{item.category}</span>
                    )}
                  </span>
                  <span class="editor-item__value mono">{amountSummary}</span>
                </summary>
                <div class="editor-item__body">
                  <div class="editor-grid">
                    <Field
                      store={store}
                      field={{ path: `${prefix}.name`, label: "Spending name" }}
                    />
                    {isOneTime ? (
                      <>
                        <Field
                          store={store}
                          field={{
                            path: `${prefix}.one_time_amount`,
                            label: "One-time amount ($)",
                            kind: "number",
                            min: 0,
                          }}
                        />
                        <Field
                          store={store}
                          field={{
                            path: `${prefix}.one_time_date`,
                            label: "Payment date",
                            kind: "date",
                          }}
                        />
                      </>
                    ) : (
                      <>
                        <FrequencyAmountField
                          store={store}
                          path={`${prefix}.monthly_amount`}
                          defaultPeriod="monthly"
                        />
                        <Field
                          store={store}
                          field={{
                            path: `${prefix}.start_date`,
                            label: "Start date",
                            kind: "date",
                          }}
                        />
                        <Field
                          store={store}
                          field={{ path: `${prefix}.end_date`, label: "End date", kind: "date" }}
                        />
                      </>
                    )}
                    <Field
                      store={store}
                      field={{
                        path: `${prefix}.category`,
                        label: "Category",
                        kind: "select",
                        options: [
                          { value: "general", label: "General" },
                          { value: "housing", label: "Housing" },
                          { value: "medical", label: "Medical / healthcare" },
                          { value: "education", label: "Education" },
                          { value: "charity", label: "Charity" },
                          { value: "travel", label: "Travel" },
                        ],
                        fallback: "general",
                      }}
                    />
                    <Field
                      store={store}
                      field={{
                        path: `${prefix}.is_must_spend`,
                        label: "Must-spend essential",
                        kind: "checkbox",
                        fallback: true,
                      }}
                    />
                    {!isMust && (
                      <Field
                        store={store}
                        field={{
                          path: `${prefix}.min_reduction`,
                          label: "Max stress / guardrail cut (%)",
                          kind: "percent",
                          min: 0,
                          max: 100,
                          fallback: 0,
                          hint: "How much this item can be cut under guardrails or stress pullbacks.",
                        }}
                      />
                    )}
                  </div>
                  <details class="nested-details">
                    <summary>Growth, tax &amp; account funding</summary>
                    <div class="editor-grid" style={{ marginTop: "8px" }}>
                      <Field
                        store={store}
                        field={{
                          path: `${prefix}.real_growth_rate`,
                          label: "Real growth above inflation (%)",
                          kind: "percent",
                          fallback: Number(item.growth_rate ?? 0),
                          optional: true,
                        }}
                      />
                      <Field
                        store={store}
                        field={{
                          path: `${prefix}.tax_deductible`,
                          label: "Tax-deductible charity",
                          kind: "checkbox",
                          fallback: false,
                        }}
                      />
                      <Field
                        store={store}
                        field={{
                          path: `${prefix}.hsa_qualified`,
                          label: "HSA-qualified medical expense",
                          kind: "checkbox",
                          fallback: false,
                        }}
                      />
                      <label class="row" htmlFor={configFieldId(`${prefix}.funding_account`)}>
                        <span>Dedicated funding account</span>
                        <select
                          id={configFieldId(`${prefix}.funding_account`)}
                          value={String(item.funding_account ?? "")}
                          onChange={(e) => {
                            const selectedId = e.currentTarget.value;
                            const chosen = accounts.find((a) => String(a.id) === selectedId);
                            let next = setPath(config, `${prefix}.funding_account`, selectedId);
                            if (chosen && String(chosen.type) === "hsa") {
                              next = setPath(next, `${prefix}.hsa_qualified`, true);
                            }
                            store.replaceConfig(next);
                          }}
                        >
                          <option value="">General cash flow / withdrawal order</option>
                          {accounts
                            .filter((a) => !["pre_tax", "roth"].includes(effectiveAccountTax(a)))
                            .map((a) => (
                              <option key={String(a.id)} value={String(a.id)}>
                                {String(a.name ?? a.id)}
                              </option>
                            ))}
                        </select>
                      </label>
                    </div>
                  </details>
                  <div class="editor-item__footer">
                    <button
                      type="button"
                      class="btn btn--sm btn--danger"
                      onClick={() => {
                        try {
                          store.replaceConfig(removeListItem(config, "expenses", index));
                          setError("");
                        } catch (caught) {
                          setError(caught instanceof Error ? caught.message : String(caught));
                        }
                      }}
                    >
                      Remove
                    </button>
                  </div>
                </div>
              </details>
            );
          })}
        </div>
      </section>

      <section class="panel">
        <div class="section-header-row">
          <div>
            <h2>
              Age-based spending steps <span class="muted small">({ageEvents.length})</span>
            </h2>
            <p class="muted small">
              Automatically adjust a recurring expense when{" "}
              {getPath(config, "spouse") != null ? "the younger spouse" : "the primary person"}{" "}
              reaches a milestone age (e.g., healthcare at 65 or reduced travel at 80).
            </p>
          </div>
          <button
            type="button"
            class="btn btn--sm"
            disabled={expenses.filter((e) => e.is_one_time !== true).length === 0}
            onClick={() => {
              const target = expenses.find((e) => e.is_one_time !== true);
              if (!target) return;
              store.setConfigField("age_events", [
                ...ageEvents,
                {
                  trigger_age: 65,
                  expense_id: String(target.id),
                  new_monthly_amount: Number(target.monthly_amount ?? 1500),
                  duration_years: -1,
                },
              ]);
            }}
          >
            + Add age step
          </button>
        </div>

        <div class="editor-cards-grid">
          {ageEvents.map((item, index) => {
            const prefix = `age_events.${index}`;
            const recurringExpenses = expenses.filter((e) => e.is_one_time !== true);
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: age_events have no unique id in schema; index preserves input focus
              <fieldset key={index} class="editor-card">
                <legend>
                  Age {String(item.trigger_age ?? "?")} · {String(item.expense_id ?? "expense")}
                </legend>
                <Field
                  store={store}
                  field={{
                    path: `${prefix}.trigger_age`,
                    label:
                      getPath(config, "spouse") != null
                        ? "Trigger age (younger spouse)"
                        : "Primary trigger age",
                    kind: "number",
                    min: 18,
                    max: 115,
                    step: 1,
                  }}
                />
                <Field
                  store={store}
                  field={{
                    path: `${prefix}.expense_id`,
                    label: "Expense to adjust",
                    kind: "select",
                    options: recurringExpenses.map((e) => ({
                      value: String(e.id),
                      label: String(e.name ?? e.id),
                    })),
                  }}
                />
                <Field
                  store={store}
                  field={{
                    path: `${prefix}.new_monthly_amount`,
                    label: "New monthly amount ($)",
                    kind: "number",
                    min: 0,
                  }}
                />
                <Field
                  store={store}
                  field={{
                    path: `${prefix}.duration_years`,
                    label: "Duration (years · -1 = permanent)",
                    kind: "number",
                    min: -1,
                    max: 80,
                    step: 1,
                    fallback: -1,
                  }}
                />
                <button
                  type="button"
                  class="btn btn--sm btn--danger"
                  onClick={() => {
                    const next = ageEvents.filter((_, i) => i !== index);
                    store.replaceConfig(setPath(config, "age_events", next));
                  }}
                >
                  Remove step
                </button>
              </fieldset>
            );
          })}
        </div>
      </section>

      <DetailedBudgeterAndPeriodicPanel store={store} />

      <HealthcareLtcEditor store={store} />
    </div>
  );
}

/* ============================================================================
 * 5. Housing & Debts (Housing Events + Mortgages w/ ARM Rate Changes)
 * ========================================================================== */
export function PlanHousingEditor({ store }: { store: PlanStore }) {
  const config = store.config.value;
  const housingEvents = items(config, "housing_events");
  const mortgages = items(config, "mortgages");
  const accounts = items(config, "accounts");
  const realEstate = accounts.filter((a) => a.type === "real_estate");
  const taxable = accounts.filter(
    (a) =>
      a.liquid !== false &&
      effectiveAccountTax(a) === "taxable" &&
      !["real_estate", "vehicle", "hsa", "529"].includes(String(a.type)),
  );
  const startYear = startYearOf(config);

  return (
    <div class="plan-page">
      <section class="panel">
        <div class="section-header-row">
          <div>
            <h2>
              Housing events (Buy / Sell / Downsize){" "}
              <span class="muted small">({housingEvents.length})</span>
            </h2>
            <p class="muted small">
              Model future home sales, purchases, or trade-ups/downsizers with §121 capital-gains
              exclusion, closing costs, mortgage payoff, and new financing.
            </p>
          </div>
          <button
            type="button"
            class="btn btn--primary btn--sm"
            disabled={taxable.length === 0}
            title={
              taxable.length === 0
                ? "Add at least one liquid taxable account (checking, savings, or brokerage) to fund or receive housing cash flows."
                : undefined
            }
            onClick={() => {
              const fundingId = String(taxable[0]?.id ?? "");
              store.setConfigField("housing_events", [
                ...housingEvents,
                {
                  id: nextItemId(housingEvents, "housing"),
                  name: "Home upgrade / downsize",
                  event_date: `${startYear + 3}-06-01`,
                  property_id: String(realEstate[0]?.id ?? ""),
                  sale_price: 0,
                  selling_costs: 0,
                  purchase_price: 800_000,
                  purchase_costs: 15_000,
                  down_payment: 200_000,
                  mortgage_amount: 600_000,
                  mortgage_rate: 0.06,
                  mortgage_term_years: 30,
                  goes_to_account: fundingId,
                  funding_account: fundingId,
                  exclusion_eligible: true,
                  mortgage_deduction_kind: "itemized",
                },
              ]);
            }}
          >
            + Add housing event
          </button>
        </div>

        {housingEvents.length === 0 ? (
          <p class="muted small">No future home sales, purchases, or downsizings configured.</p>
        ) : (
          <div class="editor-cards-grid">
            {housingEvents.map((he, index) => {
              const prefix = `housing_events.${index}`;
              return (
                <fieldset key={String(he.id ?? index)} class="editor-card">
                  <legend>{String(he.name ?? `Housing event ${index + 1}`)}</legend>
                  <Field store={store} field={{ path: `${prefix}.name`, label: "Event name" }} />
                  <Field
                    store={store}
                    field={{ path: `${prefix}.event_date`, label: "Event date", kind: "date" }}
                  />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.property_id`,
                      label: "Property account",
                      kind: "select",
                      optional: true,
                      options: [
                        { value: "", label: "None / new property" },
                        ...realEstate.map((a) => ({
                          value: String(a.id),
                          label: String(a.name ?? a.id),
                        })),
                      ],
                    }}
                  />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.sale_price`,
                      label: "Sale price ($ · 0 if buy-only)",
                      kind: "number",
                      min: 0,
                      fallback: 0,
                    }}
                  />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.selling_costs`,
                      label: "Selling costs ($)",
                      kind: "number",
                      min: 0,
                      fallback: 0,
                    }}
                  />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.exclusion_eligible`,
                      label: "§121 primary-residence exclusion",
                      kind: "checkbox",
                      fallback: true,
                    }}
                  />
                  <label class="row" htmlFor={configFieldId(`${prefix}.purchase_price`)}>
                    <span>Purchase price ($ · 0 if sell-only)</span>
                    <input
                      id={configFieldId(`${prefix}.purchase_price`)}
                      type="number"
                      min={0}
                      step="any"
                      value={Number(he.purchase_price ?? 0)}
                      onChange={(e) => {
                        const val = Math.max(0, Number(e.currentTarget.value) || 0);
                        let next = setPath(config, `${prefix}.purchase_price`, val);
                        if (val === 0) {
                          next = setPath(next, `${prefix}.down_payment`, 0);
                          next = setPath(next, `${prefix}.mortgage_amount`, 0);
                        } else if (Number(he.mortgage_amount ?? 0) > val) {
                          next = setPath(next, `${prefix}.mortgage_amount`, val);
                        }
                        store.replaceConfig(next);
                      }}
                    />
                  </label>
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.down_payment`,
                      label: "Down payment ($)",
                      kind: "number",
                      min: 0,
                      fallback: 0,
                    }}
                  />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.purchase_costs`,
                      label: "Closing / purchase costs ($)",
                      kind: "number",
                      min: 0,
                      fallback: 0,
                    }}
                  />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.mortgage_amount`,
                      label: "New mortgage principal ($)",
                      kind: "number",
                      min: 0,
                      fallback: 0,
                    }}
                  />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.mortgage_rate`,
                      label: "New mortgage rate (%)",
                      kind: "percent",
                      min: 0,
                      max: 25,
                      fallback: 0.06,
                    }}
                  />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.mortgage_term_years`,
                      label: "Term (years)",
                      kind: "number",
                      min: 1,
                      max: 40,
                      step: 1,
                      fallback: 30,
                    }}
                  />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.funding_account`,
                      label: "Down payment source",
                      kind: "select",
                      options: taxable.map((a) => ({
                        value: String(a.id),
                        label: String(a.name ?? a.id),
                      })),
                    }}
                  />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.goes_to_account`,
                      label: "Net sale proceeds to",
                      kind: "select",
                      options: taxable.map((a) => ({
                        value: String(a.id),
                        label: String(a.name ?? a.id),
                      })),
                    }}
                  />
                  <button
                    type="button"
                    class="btn btn--sm btn--danger"
                    onClick={() =>
                      store.replaceConfig(removeListItem(config, "housing_events", index))
                    }
                  >
                    Remove housing event
                  </button>
                </fieldset>
              );
            })}
          </div>
        )}
      </section>

      <section class="panel">
        <div class="section-header-row">
          <div>
            <h2>
              Mortgages <span class="muted small">({mortgages.length})</span>
            </h2>
            <p class="muted small">
              Amortizing nominal mortgages with optional ARM rate resets and interest-deduction
              classification.
            </p>
          </div>
          <button
            type="button"
            class="btn btn--primary btn--sm"
            onClick={() => {
              store.setConfigField("mortgages", [
                ...mortgages,
                {
                  id: nextItemId(mortgages, "mortgage"),
                  name: "Primary mortgage",
                  property_id: String(realEstate[0]?.id ?? "home"),
                  balance: 350_000,
                  interest_rate: 0.055,
                  monthly_payment: 2200,
                  start_date: `${startYear}-01-01`,
                  end_date: `${startYear + 20}-01-01`,
                  deduction_kind: "itemized",
                },
              ]);
            }}
          >
            + Add mortgage
          </button>
        </div>

        {mortgages.length === 0 ? (
          <p class="muted small">No mortgages configured.</p>
        ) : (
          <div class="editor-cards-grid">
            {mortgages.map((item, index) => {
              const prefix = `mortgages.${index}`;
              const rateChanges = Array.isArray(item.rate_changes)
                ? (item.rate_changes as ConfigObject[])
                : [];
              return (
                <fieldset key={String(item.id ?? index)} class="editor-card">
                  <legend>{String(item.name ?? `Mortgage ${index + 1}`)}</legend>
                  <Field store={store} field={{ path: `${prefix}.name`, label: "Mortgage name" }} />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.property_id`,
                      label: "Linked property",
                      kind: "select",
                      options: [
                        ...(realEstate.some((a) => String(a.id) === "home")
                          ? []
                          : [{ value: "home", label: "home (default)" }]),
                        ...realEstate.map((a) => ({
                          value: String(a.id),
                          label: String(a.name ?? a.id),
                        })),
                      ],
                    }}
                  />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.balance`,
                      label: "Remaining balance ($)",
                      kind: "number",
                      min: 0,
                    }}
                  />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.interest_rate`,
                      label: "Interest rate (%)",
                      kind: "percent",
                      min: 0,
                      max: 30,
                    }}
                  />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.monthly_payment`,
                      label: "Monthly P&I payment ($)",
                      kind: "number",
                      min: 0,
                    }}
                  />
                  <Field
                    store={store}
                    field={{ path: `${prefix}.start_date`, label: "Start date", kind: "date" }}
                  />
                  <Field
                    store={store}
                    field={{ path: `${prefix}.end_date`, label: "Payoff date", kind: "date" }}
                  />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.deduction_kind`,
                      label: "Interest tax deduction",
                      kind: "select",
                      options: [
                        { value: "none", label: "None" },
                        { value: "itemized", label: "Itemized primary residence" },
                        { value: "rental", label: "Rental property deduction" },
                      ],
                      fallback: "none",
                    }}
                  />
                  <details class="nested-details">
                    <summary>ARM rate resets ({rateChanges.length})</summary>
                    {rateChanges.map((_rc, rcIdx) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: rate_changes have no unique id in schema; index preserves input focus
                      <div key={rcIdx} class="sub-item-row">
                        <Field
                          store={store}
                          field={{
                            path: `${prefix}.rate_changes.${rcIdx}.date`,
                            label: "Reset date",
                            kind: "date",
                          }}
                        />
                        <Field
                          store={store}
                          field={{
                            path: `${prefix}.rate_changes.${rcIdx}.interest_rate`,
                            label: "New rate (%)",
                            kind: "percent",
                            min: 0,
                            max: 30,
                          }}
                        />
                        <button
                          type="button"
                          class="btn btn--sm"
                          onClick={() => {
                            const next = rateChanges.filter((_, i) => i !== rcIdx);
                            store.setConfigField(`${prefix}.rate_changes`, next);
                          }}
                        >
                          Remove reset
                        </button>
                      </div>
                    ))}
                    <button
                      type="button"
                      class="btn btn--sm"
                      onClick={() =>
                        store.setConfigField(`${prefix}.rate_changes`, [
                          ...rateChanges,
                          { date: `${startYear + 5}-01-01`, interest_rate: 0.065 },
                        ])
                      }
                    >
                      + Add ARM rate reset
                    </button>
                  </details>
                  <button
                    type="button"
                    class="btn btn--sm btn--danger"
                    onClick={() => store.replaceConfig(removeListItem(config, "mortgages", index))}
                  >
                    Remove mortgage
                  </button>
                </fieldset>
              );
            })}
          </div>
        )}
      </section>

      <DebtsAndHecmEditor store={store} />
    </div>
  );
}

/* ============================================================================
 * 6. Withdrawals, Roth Conversions & Rollovers
 * ========================================================================== */
export function PlanMoneyFlowsEditor({
  store,
  onOpenExplorers,
}: {
  store: PlanStore;
  onOpenExplorers: () => void;
}) {
  const config = store.config.value;
  const strategy = String(getPath(config, "withdrawal_strategy") ?? "fixed");
  const accounts = items(config, "accounts");
  const conversions = items(config, "roth_conversions");
  const rollovers = items(config, "rollover_events");
  const startYear = startYearOf(config);

  const preTax = accounts.filter((a) => effectiveAccountTax(a) === "pre_tax");
  const roth = accounts.filter((a) => effectiveAccountTax(a) === "roth");

  const validConversionPair = (() => {
    for (const src of preTax) {
      const target = roth.find(
        (r) => String(r.id) !== String(src.id) && accountOwner(r) === accountOwner(src),
      );
      if (target) return { src, target };
    }
    return null;
  })();

  const validRolloverPair = (() => {
    for (const src of preTax) {
      const target = preTax.find(
        (t) => String(t.id) !== String(src.id) && accountOwner(t) === accountOwner(src),
      );
      if (target) return { src, target };
    }
    return null;
  })();

  return (
    <div class="plan-page">
      <section class="panel">
        <h2>Withdrawal strategy &amp; access rules</h2>
        <div class="editor-grid">
          <Field
            store={store}
            field={{
              path: "withdrawal_strategy",
              label: "Spending strategy",
              kind: "select",
              options: STRATEGIES,
              fallback: "fixed",
            }}
          />
          {(strategy === "percent_of_portfolio" || strategy === "floor_ceiling") && (
            <Field
              store={store}
              field={{
                path: "withdrawal_rate",
                label: "Target withdrawal rate (%)",
                kind: "percent",
                min: 0.5,
                max: 25,
                fallback: 0.04,
              }}
            />
          )}
          {strategy === "guardrails" && (
            <>
              <Field
                store={store}
                field={{
                  path: "guardrail_floor_pct",
                  label: "Guardrail floor (% of base spending)",
                  kind: "percent",
                  min: 10,
                  max: 100,
                  fallback: 0.9,
                }}
              />
              <Field
                store={store}
                field={{
                  path: "guardrail_ceiling_pct",
                  label: "Guardrail ceiling (% of base spending)",
                  kind: "percent",
                  min: 100,
                  max: 200,
                  fallback: 1.1,
                }}
              />
            </>
          )}
          <Field
            store={store}
            field={{
              path: "withdrawal_access_policy",
              label: "Early-retirement access",
              kind: "select",
              options: [
                { value: "penalty_free", label: "Penalty-free rules (default)" },
                { value: "unrestricted", label: "Unrestricted (diagnostic)" },
              ],
              fallback: "penalty_free",
            }}
          />
          <Field
            store={store}
            field={{
              path: "stress_level",
              label: "Discretionary stress pullback (%)",
              kind: "percent",
              min: 0,
              max: 100,
              fallback: 0,
              optional: true,
              hint: "Scales discretionary spending cuts across all active years.",
            }}
          />
        </div>
      </section>

      <WithdrawalOrderEditor store={store} />

      <section class="panel">
        <div class="section-header-row">
          <div>
            <h2>
              Scheduled Roth conversions <span class="muted small">({conversions.length})</span>
            </h2>
            <p class="muted small">
              Annual pre-tax to Roth conversions, or use the Roth Conversion Explorer to size a
              bracket-filling ladder automatically.
            </p>
          </div>
          <div class="plan-toolbar__group">
            <button type="button" class="btn btn--sm" onClick={onOpenExplorers}>
              Open Roth Explorer →
            </button>
            <button
              type="button"
              class="btn btn--primary btn--sm"
              disabled={!validConversionPair}
              title={
                !validConversionPair
                  ? "Requires at least one pre-tax account and one Roth account with the same owner."
                  : undefined
              }
              onClick={() => {
                if (!validConversionPair) return;
                store.setConfigField("roth_conversions", [
                  ...conversions,
                  {
                    id: nextItemId(conversions, "roth_conv"),
                    name: "Roth conversion schedule",
                    source_account: String(validConversionPair.src.id),
                    target_account: String(validConversionPair.target.id),
                    annual_amount: 40_000,
                    start_date: `${startYear}-01-01`,
                    end_date: `${startYear + 4}-12-31`,
                  },
                ]);
              }}
            >
              + Add conversion
            </button>
          </div>
        </div>

        {conversions.length === 0 ? (
          <p class="muted small">
            {validConversionPair
              ? "No scheduled Roth conversions configured."
              : "To add a Roth conversion, configure at least one pre-tax account and one Roth account under the same owner."}
          </p>
        ) : (
          <div class="editor-cards-grid">
            {conversions.map((item, index) => {
              const prefix = `roth_conversions.${index}`;
              const srcAcct = preTax.find((a) => String(a.id) === String(item.source_account));
              const matchingRoth = srcAcct
                ? roth.filter((r) => accountOwner(r) === accountOwner(srcAcct))
                : roth;
              return (
                <fieldset key={String(item.id ?? index)} class="editor-card">
                  <legend>{String(item.name ?? `Conversion ${index + 1}`)}</legend>
                  <Field store={store} field={{ path: `${prefix}.name`, label: "Label" }} />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.source_account`,
                      label: "From pre-tax account",
                      kind: "select",
                      options: preTax.map((a) => ({
                        value: String(a.id),
                        label: `${String(a.name ?? a.id)} (${accountOwner(a)})`,
                      })),
                    }}
                  />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.target_account`,
                      label: "To Roth account",
                      kind: "select",
                      options: (matchingRoth.length ? matchingRoth : roth).map((a) => ({
                        value: String(a.id),
                        label: `${String(a.name ?? a.id)} (${accountOwner(a)})`,
                      })),
                    }}
                  />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.annual_amount`,
                      label: "Annual amount ($)",
                      kind: "number",
                      min: 0,
                    }}
                  />
                  <Field
                    store={store}
                    field={{ path: `${prefix}.start_date`, label: "Start date", kind: "date" }}
                  />
                  <Field
                    store={store}
                    field={{ path: `${prefix}.end_date`, label: "End date", kind: "date" }}
                  />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.withholding_rate`,
                      label: "Tax withheld from conversion (%)",
                      kind: "percent",
                      min: 0,
                      max: 50,
                      fallback: 0,
                      optional: true,
                      hint: "0% pays taxes from taxable cash flow; >0% withholds from the conversion.",
                    }}
                  />
                  <button
                    type="button"
                    class="btn btn--sm btn--danger"
                    onClick={() =>
                      store.replaceConfig(removeListItem(config, "roth_conversions", index))
                    }
                  >
                    Remove conversion
                  </button>
                </fieldset>
              );
            })}
          </div>
        )}
      </section>

      <section class="panel">
        <div class="section-header-row">
          <div>
            <h2>
              401(k) / IRA Rollovers <span class="muted small">({rollovers.length})</span>
            </h2>
            <p class="muted small">
              Tax-free pre-tax rollover (e.g., rolling a 401(k) into a Traditional IRA at retirement
              to consolidate Roth conversion ladders).
            </p>
          </div>
          <button
            type="button"
            class="btn btn--sm"
            disabled={!validRolloverPair}
            title={
              !validRolloverPair
                ? "Requires at least two pre-tax accounts with the same owner (e.g., 401(k) and Traditional IRA)."
                : undefined
            }
            onClick={() => {
              if (!validRolloverPair) return;
              store.setConfigField("rollover_events", [
                ...rollovers,
                {
                  id: nextItemId(rollovers, "rollover"),
                  name: "401(k) to Traditional IRA rollover",
                  event_date: String(
                    getPath(config, "primary.retirement_date") ?? `${startYear + 5}-01-01`,
                  ),
                  source_account: String(validRolloverPair.src.id),
                  target_account: String(validRolloverPair.target.id),
                },
              ]);
            }}
          >
            + Add rollover
          </button>
        </div>

        {rollovers.length === 0 ? (
          <p class="muted small">
            {validRolloverPair
              ? "No pre-tax rollover events configured."
              : "To add a rollover, configure at least two pre-tax accounts (such as a 401(k) and a Traditional IRA) under the same owner."}
          </p>
        ) : (
          <div class="editor-cards-grid">
            {rollovers.map((ro, index) => {
              const prefix = `rollover_events.${index}`;
              const srcAcct = preTax.find((a) => String(a.id) === String(ro.source_account));
              const matchingTargets = srcAcct
                ? preTax.filter(
                    (a) =>
                      String(a.id) !== String(srcAcct.id) &&
                      accountOwner(a) === accountOwner(srcAcct),
                  )
                : preTax;
              return (
                <fieldset key={String(ro.id ?? index)} class="editor-card">
                  <legend>{String(ro.name ?? `Rollover ${index + 1}`)}</legend>
                  <Field store={store} field={{ path: `${prefix}.name`, label: "Label" }} />
                  <Field
                    store={store}
                    field={{ path: `${prefix}.event_date`, label: "Rollover date", kind: "date" }}
                  />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.source_account`,
                      label: "Source account",
                      kind: "select",
                      options: preTax.map((a) => ({
                        value: String(a.id),
                        label: `${String(a.name ?? a.id)} (${accountOwner(a)})`,
                      })),
                    }}
                  />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.target_account`,
                      label: "Target account",
                      kind: "select",
                      options: (matchingTargets.length ? matchingTargets : preTax).map((a) => ({
                        value: String(a.id),
                        label: `${String(a.name ?? a.id)} (${accountOwner(a)})`,
                      })),
                    }}
                  />
                  <button
                    type="button"
                    class="btn btn--sm btn--danger"
                    onClick={() =>
                      store.replaceConfig(removeListItem(config, "rollover_events", index))
                    }
                  >
                    Remove rollover
                  </button>
                </fieldset>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}

/* ============================================================================
 * 7. Assumptions, Glidepath & Policy
 * ========================================================================== */
function computeGlidepathSeries(
  gp: Record<string, unknown>,
  startAge: number,
  endAge: number,
  retAge: number,
): Array<{ age: number; equity: number }> {
  const rawMap = (gp.equity_by_age as Record<string, number> | undefined) ?? {};
  const anchors = Object.entries(rawMap)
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

  const pre = Number(gp.pre_retirement_years ?? 5);
  const post = Number(gp.post_retirement_years ?? 5);
  const tentEq = Number(gp.tent_equity_pct ?? 0.3);
  const ramp = Number(gp.tent_ramp_years ?? 3);
  const tentStart = retAge - pre;
  const tentEnd = retAge + post;

  const out: Array<{ age: number; equity: number }> = [];
  for (let age = Math.max(18, startAge); age <= Math.min(110, endAge); age++) {
    const normal = interp(age);
    let eq = normal;
    if (age >= tentStart && age <= tentEnd) eq = tentEq;
    else if (age > tentEnd && ramp > 0 && age < tentEnd + ramp) {
      eq = tentEq + ((age - tentEnd) / ramp) * (normal - tentEq);
    }
    out.push({ age, equity: Math.max(0, Math.min(1, eq)) });
  }
  return out;
}

export function PlanAssumptionsEditor({ store }: { store: PlanStore }) {
  const config = store.config.value;
  const gp = getPath(config, "glidepath") as Record<string, unknown> | undefined;
  const startYear = startYearOf(config);
  const birth = birthYearOf(config, "primary") ?? startYear - 40;
  const startAge = Math.max(18, startYear - birth);
  const retYear = Number(String(getPath(config, "primary.retirement_date") ?? "").slice(0, 4));
  const retAge = Number.isFinite(retYear) ? retYear - birth : 65;
  const endAge = Number(getPath(config, "primary.longevity_age") ?? 92);

  const gpSeries = gp ? computeGlidepathSeries(gp, startAge, endAge, retAge) : [];
  const gpAnchors = gp
    ? Object.entries((gp.equity_by_age as Record<string, number>) ?? {})
        .map(([age, val]) => ({ age: Number(age), val: Number(val) }))
        .sort((a, b) => a.age - b.age)
    : [];

  const [newAnchorAge, setNewAnchorAge] = useState(65);
  const [newAnchorEquity, setNewAnchorEquity] = useState(55);
  const [jsonText, setJsonText] = useState(() => JSON.stringify(config, null, 2));
  const [jsonError, setJsonError] = useState<string | null>(null);
  useEffect(() => {
    setJsonText(JSON.stringify(config, null, 2));
  }, [config]);

  return (
    <div class="plan-page">
      <section class="panel">
        <div class="section-header-row">
          <div>
            <h2>Portfolio glidepath &amp; bond tent</h2>
            <p class="muted small">
              Age-based equity allocation schedule with an optional bond tent around retirement to
              dampen sequence-of-returns risk.
            </p>
          </div>
          {gp ? (
            <button
              type="button"
              class="btn btn--sm btn--danger"
              onClick={() => store.removeConfigField("glidepath")}
            >
              Remove glidepath (100% equity)
            </button>
          ) : (
            <button
              type="button"
              class="btn btn--primary btn--sm"
              onClick={() =>
                store.setConfigField("glidepath", {
                  equity_by_age: { "30": 0.9, "45": 0.8, "60": 0.65, "75": 0.5, "90": 0.4 },
                  pre_retirement_years: 3,
                  post_retirement_years: 3,
                  tent_equity_pct: 0.5,
                  tent_ramp_years: 3,
                })
              }
            >
              Enable glidepath &amp; bond tent
            </button>
          )}
        </div>

        {gp && (
          <>
            {gpSeries.length > 1 && (
              <div class="glidepath-chart-wrap">
                <svg
                  viewBox="0 0 600 160"
                  class="chart"
                  role="img"
                  aria-label="Equity glidepath percentage by age"
                >
                  {[0, 0.25, 0.5, 0.75, 1].map((v) => {
                    const y = 132 - v * 114;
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
                    points={gpSeries
                      .map((pt, idx) => {
                        const x = 40 + (idx / Math.max(1, gpSeries.length - 1)) * 545;
                        const y = 132 - pt.equity * 114;
                        return `${x.toFixed(1)},${y.toFixed(1)}`;
                      })
                      .join(" ")}
                  />
                  <text x={40} y={150} font-size="10" fill="currentColor">
                    Age {gpSeries[0]?.age}
                  </text>
                  <text x={585} y={150} text-anchor="end" font-size="10" fill="currentColor">
                    Age {gpSeries.at(-1)?.age}
                  </text>
                </svg>
              </div>
            )}

            <div class="editor-grid editor-grid--4col" style={{ marginTop: "10px" }}>
              <Field
                store={store}
                field={{
                  path: "glidepath.tent_equity_pct",
                  label: "Bond-tent equity (%)",
                  kind: "percent",
                  min: 0,
                  max: 100,
                  fallback: 0.3,
                }}
              />
              <Field
                store={store}
                field={{
                  path: "glidepath.pre_retirement_years",
                  label: "Tent years before retirement",
                  kind: "number",
                  min: 0,
                  max: 20,
                  step: 1,
                  fallback: 5,
                }}
              />
              <Field
                store={store}
                field={{
                  path: "glidepath.post_retirement_years",
                  label: "Tent years after retirement",
                  kind: "number",
                  min: 0,
                  max: 20,
                  step: 1,
                  fallback: 5,
                }}
              />
              <Field
                store={store}
                field={{
                  path: "glidepath.tent_ramp_years",
                  label: "Post-tent ramp years",
                  kind: "number",
                  min: 0,
                  max: 20,
                  step: 1,
                  fallback: 3,
                }}
              />
            </div>

            <div class="table-wrap" style={{ marginTop: "10px" }}>
              <table class="review-data-table">
                <thead>
                  <tr>
                    <th>Age anchor</th>
                    <th class="num-col">Target equity %</th>
                    <th class="num-col">Target bond %</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {gpAnchors.map((anchor) => (
                    <tr key={anchor.age}>
                      <th>Age {anchor.age}</th>
                      <td class="num-col">
                        <input
                          type="number"
                          min={0}
                          max={100}
                          step={5}
                          style={{ width: "80px" }}
                          value={Math.round(anchor.val * 100)}
                          onChange={(e) => {
                            const pct = Number(e.currentTarget.value);
                            if (Number.isFinite(pct) && pct >= 0 && pct <= 100) {
                              store.setConfigField(
                                `glidepath.equity_by_age.${anchor.age}`,
                                Number((pct / 100).toFixed(4)),
                              );
                            }
                          }}
                        />
                        %
                      </td>
                      <td class="num-col">{fmtPct(1 - anchor.val)}</td>
                      <td>
                        {gpAnchors.length > 1 && (
                          <button
                            type="button"
                            class="btn btn--sm"
                            onClick={() => {
                              const nextMap = {
                                ...((gp.equity_by_age as Record<string, number>) ?? {}),
                              };
                              delete nextMap[String(anchor.age)];
                              store.setConfigField("glidepath.equity_by_age", nextMap);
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
            <div class="whatif-controls" style={{ marginTop: "8px" }}>
              <label>
                Add age anchor
                <input
                  type="number"
                  min={18}
                  max={110}
                  step={1}
                  value={newAnchorAge}
                  onInput={(e) => setNewAnchorAge(Number(e.currentTarget.value))}
                />
              </label>
              <label>
                Equity (%)
                <input
                  type="number"
                  min={0}
                  max={100}
                  step={5}
                  value={newAnchorEquity}
                  onInput={(e) => setNewAnchorEquity(Number(e.currentTarget.value))}
                />
              </label>
              <button
                type="button"
                class="btn btn--sm"
                disabled={
                  !Number.isInteger(newAnchorAge) ||
                  newAnchorAge < 18 ||
                  newAnchorAge > 110 ||
                  gpAnchors.some((a) => a.age === newAnchorAge)
                }
                onClick={() => {
                  const pct = Math.max(0, Math.min(100, newAnchorEquity));
                  store.setConfigField(
                    `glidepath.equity_by_age.${newAnchorAge}`,
                    Number((pct / 100).toFixed(4)),
                  );
                }}
              >
                + Add anchor
              </button>
            </div>
          </>
        )}
      </section>

      <section class="panel">
        <h2>Economic assumptions (Average / Optimistic / Pessimistic)</h2>
        <p class="muted small">
          Switch the global Optimistic / Average / Pessimistic toggle in the header to test these
          presets immediately.
        </p>
        <div class="editor-grid editor-grid--3col">
          <Field
            store={store}
            field={{
              path: "economic.inflation",
              label: "Inflation · Average (%)",
              kind: "percent",
              min: 0,
              fallback: 0.0254,
              optional: true,
            }}
          />
          <Field
            store={store}
            field={{
              path: "economic.inflation_optimistic",
              label: "Inflation · Optimistic (%)",
              kind: "percent",
              min: 0,
              fallback: 0.0203,
              optional: true,
            }}
          />
          <Field
            store={store}
            field={{
              path: "economic.inflation_pessimistic",
              label: "Inflation · Pessimistic (%)",
              kind: "percent",
              min: 0,
              fallback: 0.0305,
              optional: true,
            }}
          />
          <Field
            store={store}
            field={{
              path: "economic.equity_real_return",
              label: "Equity real return · Avg (%)",
              kind: "percent",
              fallback: 0.06,
              optional: true,
            }}
          />
          <Field
            store={store}
            field={{
              path: "economic.equity_real_return_optimistic",
              label: "Equity real return · Opt (%)",
              kind: "percent",
              fallback: 0.08,
              optional: true,
            }}
          />
          <Field
            store={store}
            field={{
              path: "economic.equity_real_return_pessimistic",
              label: "Equity real return · Pess (%)",
              kind: "percent",
              fallback: 0.04,
              optional: true,
            }}
          />
          <Field
            store={store}
            field={{
              path: "economic.bond_real_return",
              label: "Bond real return · Avg (%)",
              kind: "percent",
              fallback: 0.025,
              optional: true,
            }}
          />
          <Field
            store={store}
            field={{
              path: "economic.bond_real_return_optimistic",
              label: "Bond real return · Opt (%)",
              kind: "percent",
              fallback: 0.035,
              optional: true,
            }}
          />
          <Field
            store={store}
            field={{
              path: "economic.bond_real_return_pessimistic",
              label: "Bond real return · Pess (%)",
              kind: "percent",
              fallback: 0.015,
              optional: true,
            }}
          />
          <Field
            store={store}
            field={{
              path: "economic.medical_inflation",
              label: "Medical inflation (%)",
              kind: "percent",
              min: 0,
              fallback: 0.0336,
              optional: true,
            }}
          />
          <Field
            store={store}
            field={{
              path: "economic.housing_appreciation",
              label: "Housing appreciation (%)",
              kind: "percent",
              fallback: 0.044,
              optional: true,
            }}
          />
          <Field
            store={store}
            field={{
              path: "economic.bond_return_volatility",
              label: "Bond volatility (%)",
              kind: "percent",
              min: 0,
              max: 100,
              fallback: 0.06,
              optional: true,
            }}
          />
          <Field
            store={store}
            field={{
              path: "economic.equity_bond_correlation",
              label: "Equity–bond correlation",
              kind: "number",
              min: -1,
              max: 1,
              step: 0.05,
              fallback: 0,
              optional: true,
            }}
          />
        </div>
      </section>

      <section class="panel">
        <h2>Simulation settings</h2>
        <div class="editor-grid">
          <label class="row">
            <span>Return model</span>
            <select
              value={store.method?.value ?? "gaussian"}
              onChange={(e) => store.setMethod?.(e.currentTarget.value as McMethod)}
            >
              <option value="gaussian">Monte Carlo (Gaussian)</option>
              <option value="historical">Historical sequences</option>
            </select>
          </label>
          <label class="row">
            <span>Simulations</span>
            <select
              value={String(store.sims.value)}
              onChange={(e) => store.setSims(Number(e.currentTarget.value))}
            >
              <option value="500">500 · fast</option>
              <option value="1000">1,000 · default</option>
              <option value="5000">5,000 · thorough</option>
            </select>
          </label>
          <label class="row">
            <span>Stochastic mortality (SSA tables)</span>
            <input
              type="checkbox"
              checked={Boolean(store.stochastic?.value)}
              onChange={(e) => store.setStochastic?.(e.currentTarget.checked)}
            />
          </label>
          <label class="row">
            <span>Replay seed</span>
            <input
              type="number"
              min={0}
              max={4294967295}
              step={1}
              value={store.seed ?? 42}
              onChange={(e) => {
                const parsed = Number(e.currentTarget.value);
                if (Number.isSafeInteger(parsed) && parsed >= 0) store.setSeed?.(parsed);
              }}
            />
          </label>
          <button
            type="button"
            class="btn btn--sm"
            onClick={() => store.setSeed?.(Math.floor(Math.random() * 1_000_000) + 1)}
          >
            Randomize seed
          </button>
        </div>
      </section>

      <section class="panel">
        <h2>Contribution eligibility &amp; policy forecasts</h2>
        <RuleControls store={store} />
      </section>

      <section class="panel">
        <details>
          <summary>
            <strong>Advanced JSON editor</strong>
          </summary>
          <textarea
            id="advanced-plan-json"
            class="advanced-json"
            value={jsonText}
            onInput={(e) => setJsonText(e.currentTarget.value)}
            rows={14}
            spellcheck={false}
          />
          {jsonError && (
            <p class="error small" role="alert">
              {jsonError}
            </p>
          )}
          <button
            type="button"
            class="btn btn--sm"
            onClick={() => {
              try {
                store.replaceConfig(validateConfig(JSON.parse(jsonText)));
                setJsonError(null);
              } catch (caught) {
                setJsonError(caught instanceof Error ? caught.message : String(caught));
              }
            }}
          >
            Apply JSON
          </button>
        </details>
      </section>
    </div>
  );
}
