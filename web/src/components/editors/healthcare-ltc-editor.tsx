import { getPath } from "../../lib/config-edit";
import { fmtMoney } from "../../lib/format";
import { configFieldId } from "../../lib/guided-editor";
import type { PlanStore } from "../../state/plan-store";
import { Field } from "../plan-field";

const COVERAGE_OPTIONS = [
  { value: "auto", label: "Auto (ACA <65, Medicare 65+)" },
  { value: "employer", label: "Employer coverage" },
  { value: "aca", label: "ACA marketplace" },
  { value: "medicare", label: "Medicare" },
  { value: "none", label: "None / modeled manually" },
];

const LTC_FUNDING_OPTIONS = [
  { value: "self_fund", label: "Self-fund from portfolio" },
  { value: "home_equity", label: "Home equity / HECM credit line first" },
  { value: "insurance", label: "Long-term care insurance policy" },
];

export function HealthcareLtcEditor({ store }: { store: PlanStore }) {
  const config = store.config.value;
  const hasSpouse = getPath(config, "spouse") != null;
  const medicareCfg = getPath(config, "medicare_config") as Record<string, unknown> | undefined;
  const medicareMode = String(medicareCfg?.mode ?? "none");
  const ltcCfg = getPath(config, "ltc_config") as Record<string, unknown> | undefined;
  const ltcFundingMode = String(getPath(config, "ltc_funding_mode") ?? "self_fund");

  const partB = Number(medicareCfg?.part_b_monthly ?? 185);
  const partD = Number(medicareCfg?.part_d_monthly ?? 45);
  const medigap = Number(medicareCfg?.medigap_monthly ?? 200);
  const estimatedMedicareAnnual = (partB + partD + medigap) * 12;

  return (
    <section class="panel">
      <div class="section-header-row">
        <div>
          <h2>Pre-65 healthcare, Medicare 65+ &amp; Long-Term Care</h2>
          <p class="muted small">
            Configure pre-65 ACA/employer coverage, age-65+ Medicare Part B/D/Medigap costs, and
            long-term care event risk.
          </p>
        </div>
      </div>

      <div class="editor-grid" style={{ marginBottom: "14px" }}>
        <Field
          store={store}
          field={{
            path: "primary.coverage_type",
            label: `${String(getPath(config, "primary.name") || "Primary")} healthcare coverage`,
            kind: "select",
            options: COVERAGE_OPTIONS,
            fallback: "auto",
          }}
        />
        {hasSpouse && (
          <Field
            store={store}
            field={{
              path: "spouse.coverage_type",
              label: `${String(getPath(config, "spouse.name") || "Partner")} healthcare coverage`,
              kind: "select",
              options: COVERAGE_OPTIONS,
              fallback: "auto",
            }}
          />
        )}
      </div>

      <details class="nested-details" open={Boolean(medicareCfg)} style={{ marginBottom: "12px" }}>
        <summary>
          Medicare 65+ estimator{" "}
          {medicareCfg ? `(${fmtMoney(estimatedMedicareAnnual)}/yr per adult)` : "(inactive)"}
        </summary>
        <div class="editor-grid" style={{ marginTop: "10px" }}>
          <label class="row" htmlFor={configFieldId("medicare_config.mode")}>
            <span>Medicare baseline mode</span>
            <select
              id={configFieldId("medicare_config.mode")}
              value={medicareMode}
              onChange={(e) => {
                const selected = e.currentTarget.value;
                if (selected === "none") {
                  store.removeConfigField("medicare_config");
                } else {
                  store.setConfigField("medicare_config", {
                    part_b_monthly: partB,
                    part_d_monthly: partD,
                    medigap_monthly: medigap,
                    ...medicareCfg,
                    mode: selected,
                  });
                }
              }}
            >
              <option value="none">Manual / modeled via expenses</option>
              <option value="estimator">Medicare Estimator (Part B + Part D + Medigap)</option>
              <option value="itemized">Itemized Medicare premiums</option>
            </select>
          </label>
          {medicareCfg && (
            <>
              <Field
                store={store}
                field={{
                  path: "medicare_config.part_b_monthly",
                  label: "Part B monthly ($/adult)",
                  kind: "number",
                  min: 0,
                  fallback: 185,
                }}
              />
              <Field
                store={store}
                field={{
                  path: "medicare_config.part_d_monthly",
                  label: "Part D monthly ($/adult)",
                  kind: "number",
                  min: 0,
                  fallback: 45,
                }}
              />
              <Field
                store={store}
                field={{
                  path: "medicare_config.medigap_monthly",
                  label: "Medigap / Advantage monthly ($/adult)",
                  kind: "number",
                  min: 0,
                  fallback: 200,
                }}
              />
            </>
          )}
        </div>
      </details>

      <details class="nested-details" open={Boolean(ltcCfg)}>
        <summary>Long-Term Care (LTC) modeling {ltcCfg ? "· Enabled" : "· Off"}</summary>
        <div style={{ marginTop: "10px" }}>
          {!ltcCfg ? (
            <button
              type="button"
              class="btn btn--sm btn--primary"
              onClick={() =>
                store.setConfigField("ltc_config", {
                  base_probability: 0.02,
                  min_duration: 1,
                  max_duration: 5,
                  mean_duration: 2.5,
                  annual_cost: 100_000,
                  start_age: 75,
                  end_age: 100,
                  ltc_inflation: 0.05,
                  copay_pct: 1.0,
                  asset_shield: 0,
                })
              }
            >
              Enable Long-Term Care modeling
            </button>
          ) : (
            <>
              <div class="editor-grid editor-grid--3col">
                <Field
                  store={store}
                  field={{
                    path: "ltc_funding_mode",
                    label: "LTC funding strategy",
                    kind: "select",
                    options: LTC_FUNDING_OPTIONS,
                    fallback: "self_fund",
                  }}
                />
                {ltcFundingMode === "insurance" && (
                  <Field
                    store={store}
                    field={{
                      path: "ltc_insurance_annual_premium",
                      label: "Annual LTC insurance premium ($)",
                      kind: "number",
                      min: 0,
                      fallback: 3600,
                    }}
                  />
                )}
                <Field
                  store={store}
                  field={{
                    path: "ltc_config.annual_cost",
                    label: "Annual LTC care cost ($)",
                    kind: "number",
                    min: 0,
                    fallback: 100_000,
                  }}
                />
                <Field
                  store={store}
                  field={{
                    path: "ltc_config.copay_pct",
                    label: "Out-of-pocket share (%)",
                    kind: "percent",
                    min: 0,
                    max: 100,
                    fallback: 1.0,
                  }}
                />
                <Field
                  store={store}
                  field={{
                    path: "ltc_config.asset_shield",
                    label: "Protected asset shield ($)",
                    kind: "number",
                    min: 0,
                    fallback: 0,
                  }}
                />
                <Field
                  store={store}
                  field={{
                    path: "ltc_config.base_probability",
                    label: "Base annual onset risk (%)",
                    kind: "percent",
                    min: 0,
                    max: 50,
                    fallback: 0.02,
                  }}
                />
                <Field
                  store={store}
                  field={{
                    path: "ltc_config.ltc_inflation",
                    label: "LTC cost inflation (%)",
                    kind: "percent",
                    min: 0,
                    max: 25,
                    fallback: 0.05,
                  }}
                />
                <Field
                  store={store}
                  field={{
                    path: "ltc_config.start_age",
                    label: "LTC risk window start age",
                    kind: "number",
                    min: 40,
                    max: 110,
                    step: 1,
                    fallback: 75,
                  }}
                />
                <Field
                  store={store}
                  field={{
                    path: "ltc_config.end_age",
                    label: "LTC risk window end age",
                    kind: "number",
                    min: 45,
                    max: 120,
                    step: 1,
                    fallback: 100,
                  }}
                />
              </div>
              <div style={{ marginTop: "10px" }}>
                <button
                  type="button"
                  class="btn btn--sm btn--danger"
                  onClick={() => store.removeConfigField("ltc_config")}
                >
                  Disable LTC modeling
                </button>
              </div>
            </>
          )}
        </div>
      </details>
    </section>
  );
}
