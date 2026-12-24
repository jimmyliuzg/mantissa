import type { RunResult } from "@engine";
import { getPath } from "../../lib/config-edit";
import { fmtMoney, fmtPct } from "../../lib/format";
import type { PlanStore } from "../../state/plan-store";
import { Field } from "../plan-field";

export const ESTATE_CHECKLIST_ITEMS: ReadonlyArray<{
  key: string;
  label: string;
  detail: string;
}> = [
  {
    key: "will",
    label: "Last Will & Testament",
    detail: "Specifies asset distribution, executor, and final wishes.",
  },
  {
    key: "trust",
    label: "Revocable Living Trust",
    detail: "Helps avoid probate and manage incapacity or multi-state real estate.",
  },
  {
    key: "financial_poa",
    label: "Durable Financial Power of Attorney",
    detail: "Authorizes a trusted agent to manage finances if incapacitated.",
  },
  {
    key: "healthcare_proxy",
    label: "Healthcare Proxy & Advance Directive",
    detail: "Names a medical decision-maker and documents care preferences.",
  },
  {
    key: "beneficiaries",
    label: "Beneficiary Designations Audit",
    detail: "Verify primary & contingent beneficiaries on 401(k), IRA, HSA, and life policies.",
  },
  {
    key: "guardianship",
    label: "Guardianship Designations",
    detail: "Nominates guardians for minor dependents or special-needs family members.",
  },
  {
    key: "digital_assets",
    label: "Digital Assets & Letter of Instruction",
    detail: "Documents account inventory, password vault access, and key contacts.",
  },
];

export function PlanEstateEditor({
  store,
  result,
}: {
  store: PlanStore;
  result?: RunResult | null;
}) {
  const config = store.config.value;
  const hasSpouse = getPath(config, "spouse") != null;
  const rawChecklist = getPath(config, "input_metadata.estate_checklist");
  const checklist: Record<string, boolean> =
    rawChecklist && typeof rawChecklist === "object" && !Array.isArray(rawChecklist)
      ? (rawChecklist as Record<string, boolean>)
      : {};

  const completedCount = ESTATE_CHECKLIST_ITEMS.filter((item) =>
    Boolean(checklist[item.key]),
  ).length;

  const finalRow = result?.cashFlow.at(-1);
  const projectedFinalNw = finalRow?.netWorth ?? result?.kpis.medianFinalNetWorth ?? null;
  const projectedAfterEstate = finalRow?.netWorthAfterEstate ?? null;
  const projectedEstateTax = finalRow?.estateTax ?? null;
  const legacyRate = result?.outcomes?.legacy_target_met_rate ?? null;

  const toggleItem = (key: string, checked: boolean) => {
    store.setConfigField("input_metadata.estate_checklist", {
      ...checklist,
      [key]: checked,
    });
  };

  return (
    <div class="plan-page">
      <section class="panel">
        <h2>Legacy target &amp; survivor spending</h2>
        <p class="muted small">
          Set your target estate legacy and household spending continuity after the first spouse
          passes.
        </p>
        <div class="editor-grid">
          <Field
            store={store}
            field={{
              path: "legacy_goal",
              label: "Legacy goal (today’s dollars)",
              kind: "number",
              min: 0,
              fallback: 0,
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
                hint: "Share of household expenses that continues after one spouse dies.",
              }}
            />
          )}
        </div>
      </section>

      {result && (
        <section class="panel">
          <h2>Projected estate summary</h2>
          <div class="review-stats">
            <div class="review-stat">
              <span>Deterministic final net worth</span>
              <strong class="mono">
                {projectedFinalNw !== null ? fmtMoney(projectedFinalNw) : "—"}
              </strong>
            </div>
            <div class="review-stat">
              <span>Estimated estate tax (final year)</span>
              <strong class="mono">
                {projectedEstateTax !== null ? fmtMoney(projectedEstateTax) : "$0"}
              </strong>
            </div>
            <div class="review-stat">
              <span>Net worth after estate tax</span>
              <strong class="mono">
                {projectedAfterEstate !== null
                  ? fmtMoney(projectedAfterEstate)
                  : projectedFinalNw !== null
                    ? fmtMoney(projectedFinalNw)
                    : "—"}
              </strong>
            </div>
            {legacyRate !== null && (
              <div class="review-stat">
                <span>Monte Carlo legacy goal met</span>
                <strong class="mono">{fmtPct(legacyRate)}</strong>
              </div>
            )}
          </div>
        </section>
      )}

      <section class="panel">
        <div class="section-header-row">
          <div>
            <h2>
              7-Item Estate Document Checklist{" "}
              <span class="pill">
                {completedCount} / {ESTATE_CHECKLIST_ITEMS.length} completed
              </span>
            </h2>
            <p class="muted small">
              Saved inside your plan’s local metadata (never sent to external servers).
            </p>
          </div>
        </div>

        <ul class="savings-order-list" style={{ listStyle: "none", paddingLeft: 0 }}>
          {ESTATE_CHECKLIST_ITEMS.map((item) => {
            const checked = Boolean(checklist[item.key]);
            return (
              <li key={item.key} class="savings-order-item">
                <label class="row" style={{ flex: 1 }}>
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={(e) => toggleItem(item.key, e.currentTarget.checked)}
                  />
                  <span>
                    <strong>{item.label}</strong>
                    <small class="muted" style={{ display: "block" }}>
                      {item.detail}
                    </small>
                  </span>
                </label>
                <span class={`pill ${checked ? "pill--roth" : ""}`}>
                  {checked ? "Complete" : "Pending"}
                </span>
              </li>
            );
          })}
        </ul>
      </section>
    </div>
  );
}
