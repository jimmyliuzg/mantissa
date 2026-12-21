import type { Warning } from "../engine/types";

export function ModelWarnings({ warnings }: { warnings: Warning[] }) {
  if (!warnings?.length) return null;
  return (
    <section class="panel panel--warnings" aria-label="Model limitations">
      <details class="model-warnings-details">
        <summary>
          Model limitations <span class="pill">{warnings.length}</span>
        </summary>
        <ul>
          {warnings.map((warning) => (
            <li key={`${warning.category}-${warning.year ?? "all"}-${warning.message}`}>
              {warning.message.replace(/\binput_readiness\b/g, "Input readiness below")}
            </li>
          ))}
        </ul>
      </details>
    </section>
  );
}
