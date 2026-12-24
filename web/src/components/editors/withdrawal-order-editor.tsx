import { useState } from "preact/hooks";
import { getPath } from "../../lib/config-edit";
import { fmtMoney } from "../../lib/format";
import {
  accountTax,
  configFieldId,
  effectiveWithdrawalOrder,
  items,
} from "../../lib/guided-editor";
import type { PlanStore } from "../../state/plan-store";
import { Field } from "../plan-field";

const TAX_LABEL: Record<string, string> = {
  taxable: "Taxable",
  pre_tax: "Pre-tax",
  roth: "Roth",
  tax_exempt: "Tax-exempt",
};

const ORDER_MODE_OPTIONS = [
  { value: "traditional", label: "Traditional (Taxable → Pre-tax → HSA → Roth)" },
  { value: "custom", label: "Custom account order (drag & drop)" },
  { value: "proportional", label: "Proportional across available accounts" },
];

export function WithdrawalOrderEditor({ store }: { store: PlanStore }) {
  const config = store.config.value;
  const mode = String(getPath(config, "withdrawal_order_mode") ?? "traditional");
  const accounts = items(config, "accounts");
  const orderedIds = effectiveWithdrawalOrder(config);
  const [dragIndex, setDragIndex] = useState<number | null>(null);

  const accountIndexById = new Map<string, number>();
  const accountById = new Map<string, Record<string, unknown>>();
  accounts.forEach((acct, idx) => {
    const id = String(acct.id);
    accountIndexById.set(id, idx);
    accountById.set(id, acct);
  });

  const commitOrder = (nextOrder: string[]) => {
    store.setConfigField("withdrawal_order", nextOrder);
  };

  const moveItem = (from: number, to: number) => {
    if (to < 0 || to >= orderedIds.length || from === to) return;
    const next = [...orderedIds];
    const [moved] = next.splice(from, 1);
    if (moved === undefined) return;
    next.splice(to, 0, moved);
    commitOrder(next);
  };

  return (
    <section class="panel">
      <div class="section-header-row">
        <div>
          <h2>Withdrawal order &amp; account access rules</h2>
          <p class="muted small">
            Choose how retirement spending shortfalls are drawn across accounts, exclude protected
            accounts from voluntary drawdowns, or mark Rule of 55 / 72(t) penalty-exempt accounts.
          </p>
        </div>
      </div>

      <div class="editor-grid" style={{ marginBottom: "12px" }}>
        <label class="row" htmlFor={configFieldId("withdrawal_order_mode")}>
          <span>Withdrawal ordering mode</span>
          <select
            id={configFieldId("withdrawal_order_mode")}
            value={mode}
            onChange={(e) => {
              const nextMode = e.currentTarget.value;
              store.setConfigField("withdrawal_order_mode", nextMode);
              if (nextMode === "custom" && !Array.isArray(getPath(config, "withdrawal_order"))) {
                store.setConfigField("withdrawal_order", orderedIds);
              }
            }}
          >
            {ORDER_MODE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </label>
      </div>

      {orderedIds.length === 0 ? (
        <p class="muted small">
          Add liquid investment or cash accounts to configure withdrawal order.
        </p>
      ) : (
        <>
          {mode === "custom" && (
            <p class="muted small" style={{ marginBottom: "8px" }}>
              Drag rows or use the Up/Down buttons to set the exact drawdown sequence (IRS RMDs and
              inherited 10-year distributions still execute first).
            </p>
          )}
          <ol class="savings-order-list" aria-label="Account withdrawal order">
            {orderedIds.map((id, idx) => {
              const acct = accountById.get(id);
              const acctIdx = accountIndexById.get(id);
              if (!acct || acctIdx === undefined) return null;
              const type = String(acct.type ?? "other");
              const tax = String(acct.tax_treatment ?? accountTax(type));
              const isExcluded = Boolean(acct.exclude_from_withdrawals);
              const isExempt = Boolean(acct.early_withdrawal_exempt);
              return (
                <li
                  key={id}
                  class="savings-order-item"
                  draggable={mode === "custom"}
                  data-account-id={id}
                  onDragStart={() => setDragIndex(idx)}
                  onDragOver={(e) => {
                    if (mode === "custom") e.preventDefault();
                  }}
                  onDrop={() => {
                    if (mode === "custom" && dragIndex !== null) {
                      moveItem(dragIndex, idx);
                    }
                    setDragIndex(null);
                  }}
                  onDragEnd={() => setDragIndex(null)}
                >
                  <div>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: "8px",
                        flexWrap: "wrap",
                      }}
                    >
                      {mode === "custom" && (
                        <span class="pill mono" aria-hidden="true">
                          #{idx + 1}
                        </span>
                      )}
                      <strong>{String(acct.name ?? id)}</strong>
                      <span class="pill">{TAX_LABEL[tax] ?? tax}</span>
                      <span class="muted small mono">{fmtMoney(Number(acct.balance ?? 0))}</span>
                      {isExcluded && <span class="pill">Excluded</span>}
                      {isExempt && <span class="pill">55/72(t) exempt</span>}
                    </div>
                    <div class="editor-grid" style={{ marginTop: "8px" }}>
                      <Field
                        store={store}
                        field={{
                          path: `accounts.${acctIdx}.exclude_from_withdrawals`,
                          label: "Exclude from voluntary withdrawals (RMDs still apply)",
                          kind: "checkbox",
                          fallback: false,
                        }}
                      />
                      <Field
                        store={store}
                        field={{
                          path: `accounts.${acctIdx}.early_withdrawal_exempt`,
                          label: "Early withdrawal exempt (Rule of 55 / 72(t))",
                          kind: "checkbox",
                          fallback: false,
                        }}
                      />
                    </div>
                  </div>
                  {mode === "custom" && (
                    <div class="plan-toolbar__group">
                      <button
                        type="button"
                        class="btn btn--sm"
                        disabled={idx === 0}
                        aria-label={`Move ${String(acct.name ?? id)} up`}
                        onClick={() => moveItem(idx, idx - 1)}
                      >
                        ↑ Up
                      </button>
                      <button
                        type="button"
                        class="btn btn--sm"
                        disabled={idx === orderedIds.length - 1}
                        aria-label={`Move ${String(acct.name ?? id)} down`}
                        onClick={() => moveItem(idx, idx + 1)}
                      >
                        ↓ Down
                      </button>
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        </>
      )}
    </section>
  );
}
