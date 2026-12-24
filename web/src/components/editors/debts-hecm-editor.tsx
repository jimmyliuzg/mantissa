import { getPath } from "../../lib/config-edit";
import { fmtMoney } from "../../lib/format";
import { items, nextItemId, removeListItem } from "../../lib/guided-editor";
import { US_STATES } from "../../lib/state-tax";
import type { PlanStore } from "../../state/plan-store";
import { Field } from "../plan-field";

const DEBT_TYPE_OPTIONS = [
  { value: "auto", label: "Auto loan" },
  { value: "student", label: "Student loan" },
  { value: "credit_card", label: "Credit card" },
  { value: "personal", label: "Personal loan" },
  { value: "other", label: "Other debt" },
];

export function DebtsAndHecmEditor({ store }: { store: PlanStore }) {
  const config = store.config.value;
  const debts = items(config, "debts");
  const reverseMortgages = items(config, "reverse_mortgages");
  const housingEvents = items(config, "housing_events");
  const accounts = items(config, "accounts");
  const realEstate = accounts.filter((a) => a.type === "real_estate");
  const startYear = Number(getPath(config, "start_year")) || new Date().getFullYear() + 1;
  const totalNonMortgageDebt = debts.reduce((s, d) => s + Number(d.balance ?? 0), 0);

  return (
    <>
      {housingEvents.length > 0 && (
        <section class="panel">
          <h2>Relocation state on housing events</h2>
          <p class="muted small">
            Optionally switch your state tax schedule starting in the year a housing event occurs.
          </p>
          <div class="editor-grid">
            {housingEvents.map((he, index) => (
              <Field
                key={String(he.id ?? index)}
                store={store}
                field={{
                  path: `housing_events.${index}.new_state`,
                  label: `${String(he.name ?? `Event ${index + 1}`)} → New state`,
                  kind: "select",
                  optional: true,
                  fallback: "",
                  options: [
                    { value: "", label: "Keep current state" },
                    ...US_STATES.map((s) => ({ value: s.code, label: `${s.name} (${s.code})` })),
                  ],
                }}
              />
            ))}
          </div>
        </section>
      )}

      <section class="panel">
        <div class="section-header-row">
          <div>
            <h2>
              Non-mortgage debts{" "}
              <span class="pill">
                {debts.length} · {fmtMoney(totalNonMortgageDebt)}
              </span>
            </h2>
            <p class="muted small">
              Model auto, student, credit card, or personal loans and compare payoff strategies in
              the Debt Payoff Explorer.
            </p>
          </div>
          <button
            type="button"
            class="btn btn--primary btn--sm"
            onClick={() => {
              store.setConfigField("debts", [
                ...debts,
                {
                  id: nextItemId(debts, "debt"),
                  name: "Auto / personal loan",
                  debt_type: "auto",
                  balance: 25_000,
                  interest_rate: 0.06,
                  monthly_payment: 500,
                  start_date: `${startYear}-01-01`,
                  end_date: `${startYear + 5}-01-01`,
                  is_tax_deductible: false,
                },
              ]);
            }}
          >
            + Add debt
          </button>
        </div>

        {debts.length === 0 ? (
          <p class="muted small">No non-mortgage debts configured.</p>
        ) : (
          <div class="editor-cards-grid">
            {debts.map((item, index) => {
              const prefix = `debts.${index}`;
              return (
                <fieldset key={String(item.id ?? index)} class="editor-card">
                  <legend>{String(item.name ?? `Debt ${index + 1}`)}</legend>
                  <Field store={store} field={{ path: `${prefix}.name`, label: "Debt name" }} />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.debt_type`,
                      label: "Debt type",
                      kind: "select",
                      options: DEBT_TYPE_OPTIONS,
                      fallback: "personal",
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
                      label: "APR (%)",
                      kind: "percent",
                      min: 0,
                      max: 50,
                    }}
                  />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.monthly_payment`,
                      label: "Monthly payment ($)",
                      kind: "number",
                      min: 0,
                    }}
                  />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.minimum_payment`,
                      label: "Minimum monthly payment ($)",
                      kind: "number",
                      min: 0,
                      optional: true,
                    }}
                  />
                  <Field
                    store={store}
                    field={{ path: `${prefix}.start_date`, label: "Start date", kind: "date" }}
                  />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.end_date`,
                      label: "Payoff / end date",
                      kind: "date",
                      optional: true,
                    }}
                  />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.is_tax_deductible`,
                      label: "Interest tax-deductible",
                      kind: "checkbox",
                      fallback: false,
                    }}
                  />
                  <button
                    type="button"
                    class="btn btn--sm btn--danger"
                    onClick={() => store.replaceConfig(removeListItem(config, "debts", index))}
                  >
                    Remove debt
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
              Reverse mortgage / HECM <span class="muted small">({reverseMortgages.length})</span>
            </h2>
            <p class="muted small">
              Model a Home Equity Conversion Mortgage credit line as a tax-free retirement liquidity
              backstop or scheduled draw.
            </p>
          </div>
          <button
            type="button"
            class="btn btn--sm"
            onClick={() => {
              store.setConfigField("reverse_mortgages", [
                ...reverseMortgages,
                {
                  id: nextItemId(reverseMortgages, "hecm"),
                  name: "HECM Line of Credit",
                  property_id: String(realEstate[0]?.id ?? ""),
                  enabled: true,
                  start_year: startYear + 5,
                  initial_principal_limit: 0,
                  ltv_pct: 0.5,
                  interest_rate: 0.065,
                  mip_rate: 0.005,
                  annual_draw: 0,
                  use_as_liquidity_backstop: true,
                  credit_line_growth: true,
                },
              ]);
            }}
          >
            + Add HECM / Reverse Mortgage
          </button>
        </div>

        {reverseMortgages.length === 0 ? (
          <p class="muted small">No reverse mortgages configured.</p>
        ) : (
          <div class="editor-cards-grid">
            {reverseMortgages.map((rm, index) => {
              const prefix = `reverse_mortgages.${index}`;
              return (
                <fieldset key={String(rm.id ?? index)} class="editor-card">
                  <legend>{String(rm.name ?? `HECM ${index + 1}`)}</legend>
                  <Field store={store} field={{ path: `${prefix}.name`, label: "Label" }} />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.enabled`,
                      label: "Enabled",
                      kind: "checkbox",
                      fallback: true,
                    }}
                  />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.property_id`,
                      label: "Linked property",
                      kind: "select",
                      optional: true,
                      options: [
                        { value: "", label: "Unlinked / standalone" },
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
                      path: `${prefix}.start_year`,
                      label: "Start year",
                      kind: "number",
                      min: 2000,
                      max: 2200,
                      step: 1,
                      fallback: startYear + 5,
                    }}
                  />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.ltv_pct`,
                      label: "Principal limit LTV (%)",
                      kind: "percent",
                      min: 0,
                      max: 100,
                      fallback: 0.5,
                    }}
                  />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.initial_principal_limit`,
                      label: "Principal limit override ($ · 0 = auto LTV)",
                      kind: "number",
                      min: 0,
                      fallback: 0,
                    }}
                  />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.interest_rate`,
                      label: "Interest rate (%)",
                      kind: "percent",
                      min: 0,
                      max: 25,
                      fallback: 0.065,
                    }}
                  />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.mip_rate`,
                      label: "Annual MIP rate (%)",
                      kind: "percent",
                      min: 0,
                      max: 5,
                      fallback: 0.005,
                    }}
                  />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.annual_draw`,
                      label: "Scheduled annual draw ($)",
                      kind: "number",
                      min: 0,
                      fallback: 0,
                    }}
                  />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.use_as_liquidity_backstop`,
                      label: "Use as retirement shortfall backstop",
                      kind: "checkbox",
                      fallback: true,
                    }}
                  />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.credit_line_growth`,
                      label: "Unused credit line grows with rate + MIP",
                      kind: "checkbox",
                      fallback: true,
                    }}
                  />
                  <button
                    type="button"
                    class="btn btn--sm btn--danger"
                    onClick={() =>
                      store.replaceConfig(removeListItem(config, "reverse_mortgages", index))
                    }
                  >
                    Remove HECM
                  </button>
                </fieldset>
              );
            })}
          </div>
        )}
      </section>
    </>
  );
}
