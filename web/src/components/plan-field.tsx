import { useState } from "preact/hooks";
import { getPath } from "../lib/config-edit";
import { configFieldId } from "../lib/guided-editor";
import type { PlanStore } from "../state/plan-store";

export interface FieldDef {
  path: string;
  label: string;
  kind?: "number" | "date" | "text" | "select" | "percent" | "checkbox";
  options?: readonly (string | { value: string; label: string })[];
  hint?: string;
  optional?: boolean;
  min?: number;
  max?: number;
  step?: number;
  fallback?: unknown;
}

export function Field({ field, store }: { field: FieldDef; store: PlanStore }) {
  const actual = getPath(store.config.value, field.path);
  const value = actual ?? field.fallback;
  const scaled =
    field.kind === "percent" && typeof value === "number"
      ? Number((value * 100).toFixed(10))
      : value;
  const raw = scaled == null ? "" : String(scaled);
  const id = configFieldId(field.path);
  const [error, setError] = useState("");

  const commitNumber = (element: HTMLInputElement) => {
    if (element.value.trim() === "") {
      if (field.optional) {
        store.removeConfigField(field.path);
        setError("");
      } else {
        setError("Enter a value.");
      }
      return;
    }
    if (!element.checkValidity()) {
      setError(element.validationMessage);
      return;
    }
    const number = Number(element.value);
    if (Number.isFinite(number)) {
      store.setConfigField(field.path, field.kind === "percent" ? number / 100 : number);
      setError("");
    }
  };

  const commitInput = (element: HTMLInputElement) => {
    if (field.kind === "number" || field.kind === "percent") {
      commitNumber(element);
    } else if (element.value || field.kind !== "date") {
      store.setConfigField(field.path, element.value);
      setError("");
    } else if (field.optional) {
      store.removeConfigField(field.path);
      setError("");
    } else {
      setError("Enter a date.");
    }
  };

  const isDollarField =
    field.kind === "number" &&
    /\$|dollars/i.test(field.label) &&
    typeof value === "number" &&
    Number.isFinite(value) &&
    Math.abs(value) >= 1000;

  return (
    <div class="editor-field">
      <label class="row" htmlFor={id}>
        <span class="field-label-row">
          <span>{field.label}</span>
          {field.optional && actual != null && (
            <button
              type="button"
              class="field-reset-btn"
              aria-label={`Use default for ${field.label}`}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                store.removeConfigField(field.path);
                setError("");
              }}
            >
              Use default
            </button>
          )}
        </span>
        {field.kind === "select" ? (
          <select
            id={id}
            value={raw}
            onChange={(event) => {
              if (!event.currentTarget.value && field.optional) store.removeConfigField(field.path);
              else store.setConfigField(field.path, event.currentTarget.value);
            }}
          >
            {field.options?.map((option) =>
              typeof option === "string" ? (
                <option key={option} value={option}>
                  {option.replaceAll("_", " ")}
                </option>
              ) : (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ),
            )}
            {raw &&
              !field.options?.some(
                (option) => (typeof option === "string" ? option : option.value) === raw,
              ) && <option value={raw}>{raw}</option>}
          </select>
        ) : field.kind === "checkbox" ? (
          <input
            id={id}
            type="checkbox"
            checked={Boolean(value)}
            onChange={(event) => store.setConfigField(field.path, event.currentTarget.checked)}
          />
        ) : (
          <input
            id={id}
            type={
              field.kind === "percent" || field.kind === "number"
                ? "number"
                : field.kind === "date"
                  ? "date"
                  : "text"
            }
            value={raw}
            placeholder={field.optional ? "Default / unknown" : undefined}
            step={field.step ?? "any"}
            min={field.min}
            max={field.max}
            aria-invalid={error ? "true" : undefined}
            aria-describedby={error ? `${id}-error` : field.hint ? `${id}-hint` : undefined}
            onChange={(event) => commitInput(event.currentTarget)}
            onBlur={(event) => commitInput(event.currentTarget)}
          />
        )}
      </label>
      {isDollarField && !field.hint && (
        <p class="muted small mono field-preview">${Math.round(value).toLocaleString("en-US")}</p>
      )}
      {field.hint && (
        <p id={`${id}-hint`} class="muted small">
          {isDollarField ? `$${Math.round(value).toLocaleString("en-US")} · ` : ""}
          {field.hint}
        </p>
      )}
      {error && (
        <p class="error small" id={`${id}-error`} role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
