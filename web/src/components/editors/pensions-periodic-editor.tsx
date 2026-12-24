import { useState } from "preact/hooks";
import { getPath, setPath } from "../../lib/config-edit";
import { fmtMoney } from "../../lib/format";
import {
  type ConfigObject,
  configFieldId,
  items,
  nextItemId,
  removeListItem,
} from "../../lib/guided-editor";
import type { PlanStore } from "../../state/plan-store";
import { Field } from "../plan-field";

const STREAM_TYPE_OPTIONS = [
  { value: "w2", label: "W-2 Wages / Employment" },
  { value: "pension", label: "Pension" },
  { value: "annuity", label: "Annuity" },
  { value: "passive", label: "Passive / Dividends / Trust" },
  { value: "rental", label: "Rental Income" },
];

export function StreamTypeFields({
  store,
  index,
  item,
  hasSpouse,
}: {
  store: PlanStore;
  index: number;
  item: ConfigObject;
  hasSpouse: boolean;
}) {
  const prefix = `income_streams.${index}`;
  const inferredType =
    typeof item.stream_type === "string" && item.stream_type
      ? item.stream_type
      : item.is_passive === true
        ? "passive"
        : item.is_w2 === false
          ? "pension"
          : "w2";
  const isPensionOrAnnuity = inferredType === "pension" || inferredType === "annuity";

  return (
    <>
      <label class="row" htmlFor={configFieldId(`${prefix}.stream_type`)}>
        <span>Income stream type</span>
        <select
          id={configFieldId(`${prefix}.stream_type`)}
          value={inferredType}
          onChange={(e) => {
            const nextType = e.currentTarget.value;
            let next = setPath(store.config.value, `${prefix}.stream_type`, nextType);
            next = setPath(next, `${prefix}.is_w2`, nextType === "w2");
            next = setPath(
              next,
              `${prefix}.is_passive`,
              nextType === "passive" || nextType === "rental",
            );
            store.replaceConfig(next);
          }}
        >
          {STREAM_TYPE_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      </label>
      {isPensionOrAnnuity && hasSpouse && (
        <Field
          store={store}
          field={{
            path: `${prefix}.survivor_benefit_pct`,
            label: "Survivor benefit (%)",
            kind: "percent",
            min: 0,
            max: 100,
            fallback: 0,
            optional: true,
            hint: "Share of this pension/annuity continued to surviving spouse after owner dies.",
          }}
        />
      )}
    </>
  );
}

const EXPENSE_CATEGORIES = [
  { value: "general", label: "General" },
  { value: "housing", label: "Housing" },
  { value: "medical", label: "Medical / healthcare" },
  { value: "education", label: "Education" },
  { value: "charity", label: "Charity" },
  { value: "travel", label: "Travel" },
];

export function DetailedBudgeterAndPeriodicPanel({ store }: { store: PlanStore }) {
  const config = store.config.value;
  const expenses = items(config, "expenses");
  const accounts = items(config, "accounts");
  const [viewMode, setViewMode] = useState<"basic" | "detailed">("basic");

  const startYear = Number(getPath(config, "start_year")) || new Date().getFullYear() + 1;
  const birthRaw = String(getPath(config, "primary.birth_date") ?? "");
  const birthYear = Number(birthRaw.slice(0, 4));
  const endYear = Math.max(
    startYear,
    (Number.isFinite(birthYear) && birthYear > 1900 ? birthYear : startYear - 40) +
      Number(getPath(config, "primary.longevity_age") ?? 90),
  );

  const [pName, setPName] = useState("Vehicle replacement");
  const [pAmount, setPAmount] = useState(35_000);
  const [pInterval, setPInterval] = useState(7);
  const [pStartYear, setPStartYear] = useState(startYear + 3);
  const [pEndYear, setPEndYear] = useState(endYear);
  const [pCategory, setPCategory] = useState("general");
  const [pMustSpend, setPMustSpend] = useState(false);

  const periodicExpenses = expenses.filter((e) => Number(e.repeat_every_years ?? 0) >= 1);

  const categorySummary = EXPENSE_CATEGORIES.map((cat) => {
    const matching = expenses.filter(
      (e) => String(e.category ?? "general") === cat.value && e.is_one_time !== true,
    );
    const monthlyTotal = matching.reduce((sum, e) => {
      const rep = Number(e.repeat_every_years ?? 0);
      if (rep >= 1) {
        const ann =
          Number(e.one_time_amount ?? 0) > 0
            ? Number(e.one_time_amount)
            : Number(e.monthly_amount ?? 0) * 12;
        return sum + ann / (12 * rep);
      }
      return sum + Number(e.monthly_amount ?? 0);
    }, 0);
    return { ...cat, count: matching.length, monthlyTotal };
  });

  return (
    <section class="panel">
      <div class="section-header-row">
        <div>
          <h2>Detailed budgeter &amp; periodic expenses</h2>
          <p class="muted small">
            Model recurring multi-year expenses (e.g., new car every 7 years, roof replacement) or
            switch to the category budgeter view.
          </p>
        </div>
        <fieldset class="segmented segmented--xs" aria-label="Budgeter mode">
          <button
            type="button"
            class={`segmented__btn ${viewMode === "basic" ? "segmented__btn--active" : ""}`}
            aria-pressed={viewMode === "basic"}
            onClick={() => setViewMode("basic")}
          >
            Basic
          </button>
          <button
            type="button"
            class={`segmented__btn ${viewMode === "detailed" ? "segmented__btn--active" : ""}`}
            aria-pressed={viewMode === "detailed"}
            onClick={() => setViewMode("detailed")}
          >
            Detailed Budgeter
          </button>
        </fieldset>
      </div>

      {viewMode === "detailed" && (
        <div class="table-wrap" style={{ marginBottom: "14px" }}>
          <table class="review-data-table">
            <thead>
              <tr>
                <th>Budget Category</th>
                <th class="num-col">Items</th>
                <th class="num-col">Avg Monthly ($)</th>
                <th class="num-col">Avg Annual ($)</th>
              </tr>
            </thead>
            <tbody>
              {categorySummary.map((row) => (
                <tr key={row.value}>
                  <th>{row.label}</th>
                  <td class="num-col mono">{row.count}</td>
                  <td class="num-col mono">{fmtMoney(row.monthlyTotal)}</td>
                  <td class="num-col mono">{fmtMoney(row.monthlyTotal * 12)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <details open={periodicExpenses.length > 0} class="nested-details">
        <summary>Periodic repeating expenses ({periodicExpenses.length})</summary>
        <div class="editor-grid editor-grid--3col" style={{ marginTop: "10px" }}>
          <label class="row">
            <span>Expense label</span>
            <input type="text" value={pName} onInput={(e) => setPName(e.currentTarget.value)} />
          </label>
          <label class="row">
            <span>Amount per occurrence ($)</span>
            <input
              type="number"
              min={0}
              step="any"
              value={pAmount}
              onInput={(e) => setPAmount(Math.max(0, Number(e.currentTarget.value) || 0))}
            />
          </label>
          <label class="row">
            <span>Repeat every (years)</span>
            <input
              type="number"
              min={1}
              max={50}
              step={1}
              value={pInterval}
              onInput={(e) =>
                setPInterval(Math.max(1, Math.round(Number(e.currentTarget.value) || 1)))
              }
            />
          </label>
          <label class="row">
            <span>First year</span>
            <input
              type="number"
              min={1950}
              max={2200}
              step={1}
              value={pStartYear}
              onInput={(e) => setPStartYear(Number(e.currentTarget.value) || startYear)}
            />
          </label>
          <label class="row">
            <span>Last year</span>
            <input
              type="number"
              min={1950}
              max={2200}
              step={1}
              value={pEndYear}
              onInput={(e) => setPEndYear(Number(e.currentTarget.value) || endYear)}
            />
          </label>
          <label class="row">
            <span>Category</span>
            <select value={pCategory} onChange={(e) => setPCategory(e.currentTarget.value)}>
              {EXPENSE_CATEGORIES.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
          <label class="row">
            <input
              type="checkbox"
              checked={pMustSpend}
              onChange={(e) => setPMustSpend(e.currentTarget.checked)}
            />
            <span>Must-spend essential</span>
          </label>
        </div>
        <div style={{ marginTop: "8px" }}>
          <button
            type="button"
            class="btn btn--sm btn--primary"
            onClick={() => {
              const newId = nextItemId(expenses, "periodic");
              const sYr = Math.min(pStartYear, pEndYear);
              const eYr = Math.max(pStartYear, pEndYear);
              store.setConfigField("expenses", [
                ...expenses,
                {
                  id: newId,
                  name: pName.trim() || "Periodic expense",
                  monthly_amount: 0,
                  one_time_amount: pAmount,
                  repeat_every_years: Math.max(1, Math.round(pInterval)),
                  start_date: `${sYr}-01-01`,
                  end_date: `${eYr}-12-31`,
                  category: pCategory,
                  is_one_time: false,
                  is_must_spend: pMustSpend,
                  min_reduction: pMustSpend ? 0 : 0.5,
                },
              ]);
            }}
          >
            + Add periodic expense
          </button>
        </div>

        {periodicExpenses.length > 0 && (
          <div class="editor-cards-grid" style={{ marginTop: "12px" }}>
            {expenses.map((item, index) => {
              if (Number(item.repeat_every_years ?? 0) < 1) return null;
              const prefix = `expenses.${index}`;
              return (
                <fieldset key={String(item.id ?? index)} class="editor-card">
                  <legend>
                    {String(item.name ?? `Periodic ${index + 1}`)} · Every{" "}
                    {String(item.repeat_every_years)}y
                  </legend>
                  <Field store={store} field={{ path: `${prefix}.name`, label: "Name" }} />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.one_time_amount`,
                      label: "Occurrence amount ($)",
                      kind: "number",
                      min: 0,
                    }}
                  />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.repeat_every_years`,
                      label: "Repeat every (years)",
                      kind: "number",
                      min: 1,
                      max: 50,
                      step: 1,
                    }}
                  />
                  <Field
                    store={store}
                    field={{
                      path: `${prefix}.funding_account`,
                      label: "Dedicated funding account",
                      kind: "select",
                      optional: true,
                      options: [
                        { value: "", label: "General cash flow / withdrawal order" },
                        ...accounts.map((a) => ({
                          value: String(a.id),
                          label: String(a.name ?? a.id),
                        })),
                      ],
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
                  <button
                    type="button"
                    class="btn btn--sm btn--danger"
                    onClick={() => store.replaceConfig(removeListItem(config, "expenses", index))}
                  >
                    Remove periodic
                  </button>
                </fieldset>
              );
            })}
          </div>
        )}
      </details>
    </section>
  );
}
