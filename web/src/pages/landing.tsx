import { useMemo, useState } from "preact/hooks";
import { validateConfig } from "../lib/config-validation";
import { rememberedPlan } from "../lib/drafts";

interface LandingProps {
  onOpenViewer: () => void;
  onOpenWizard: () => void;
}

interface SamplePlanMeta {
  id: string;
  path: string;
  title: string;
  subtitle: string;
  tags: string[];
}

const SAMPLE_PLANS: readonly SamplePlanMeta[] = [
  {
    id: "classic",
    path: "/demo.json",
    title: "Couple Retiring at 65",
    subtitle:
      "Fictional two-earner household with 401(k)s, Roth IRAs, brokerage, HSA, and Social Security.",
    tags: ["52-year horizon", "Guardrails", "CA tax"],
  },
  {
    id: "early",
    path: "/samples/early-retirement-bridge.json",
    title: "Early Retirement Bridge (Age 50)",
    subtitle:
      "Fictional early retirees funding pre-59.5 years via taxable bridge, Roth basis, and conversions.",
    tags: ["Penalty-free access", "Roth ladder", "Age 50"],
  },
  {
    id: "retired",
    path: "/samples/already-retired.json",
    title: "Already Retired Drawdown",
    subtitle:
      "Fictional single retiree at 67 coordinating Social Security, RMDs, and flexible spending cuts.",
    tags: ["Drawdown", "RMDs", "Single filer"],
  },
];

function getSavedDraftName(): string | null {
  try {
    const raw = sessionStorage.getItem("mantissa:config");
    if (raw) {
      const parsed = JSON.parse(raw) as { name?: unknown };
      return typeof parsed.name === "string" && parsed.name.trim()
        ? parsed.name.trim()
        : "Saved session plan";
    }
    const remembered = rememberedPlan();
    if (remembered) {
      const parsed = JSON.parse(remembered) as { config?: { name?: unknown } };
      const name = parsed.config?.name;
      return typeof name === "string" && name.trim() ? name.trim() : "Remembered local plan";
    }
  } catch {
    /* Malformed or unavailable storage is ignored on landing. */
  }
  return null;
}

/**
 * Landing page. Upload flow, curated fabricated samples, draft resume, and wizard entry point.
 */
export function Landing({ onOpenViewer, onOpenWizard }: LandingProps) {
  const [err, setErr] = useState<string | null>(null);
  const [loadingSample, setLoadingSample] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const savedDraftName = useMemo(getSavedDraftName, []);

  async function loadSample(samplePath: string, sampleId: string) {
    if (loadingSample) return;
    setLoadingSample(sampleId);
    setErr(null);
    try {
      const base = (import.meta as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? "/";
      const res = await fetch(`${base.replace(/\/$/, "")}${samplePath}`);
      if (!res.ok) throw new Error(`sample fetch failed (${res.status})`);
      const parsed = validateConfig(JSON.parse(await res.text()));
      const serialized = JSON.stringify(parsed);
      sessionStorage.setItem("mantissa:config", serialized);
      sessionStorage.removeItem("mantissa:run-options");
      // Built-in samples skip the preflight PlanReview wall and run immediately.
      sessionStorage.setItem("mantissa:reviewed-config", serialized);
      onOpenViewer();
    } catch (e) {
      setErr(`Could not load the sample: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setLoadingSample(null);
    }
  }

  async function onDemo(e: Event) {
    e.preventDefault();
    await loadSample("/demo.json", "demo");
  }

  async function onFile(file: File) {
    setErr(null);
    try {
      if (file.size > 2_000_000) throw new Error("Plan files must be smaller than 2 MB.");
      const text = await file.text();
      const parsed = validateConfig(JSON.parse(text));
      sessionStorage.setItem("mantissa:config", JSON.stringify(parsed));
      sessionStorage.removeItem("mantissa:run-options");
      sessionStorage.removeItem("mantissa:reviewed-config");
      onOpenViewer();
    } catch (e) {
      setErr(`Could not import this plan: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  function onDrop(e: DragEvent) {
    e.preventDefault();
    setDragActive(false);
    const file = e.dataTransfer?.files?.[0];
    if (file) void onFile(file);
  }

  return (
    <section class="landing">
      <div class="landing-hero">
        <p class="eyebrow">Private, in-browser retirement engine</p>
        <h1>Plan your retirement with a clearer picture.</h1>
        <p class="lede">
          Explore when you can retire, how much you can spend, and how your savings hold up across
          market regimes. Start with a few estimates, then refine accounts, taxes, and policy rules
          at your own pace. Everything runs locally on your device.
        </p>
      </div>

      {savedDraftName && (
        <div class="resume-banner">
          <div>
            <strong>Resume your active plan</strong>
            <p class="muted small">“{savedDraftName}” is ready in this browser.</p>
          </div>
          <button type="button" class="btn btn--primary" onClick={onOpenViewer}>
            Continue editing →
          </button>
        </div>
      )}

      <div class="tiles">
        <button type="button" class="tile tile--wizard" onClick={onOpenWizard}>
          <span class="tile-badge">Recommended</span>
          <span class="tile-title">Start a plan</span>
          <span class="tile-body">
            A 9-step guided setup. Add detailed accounts and rules after your first estimate.
          </span>
        </button>
        <button type="button" class="tile" onClick={onDemo} disabled={loadingSample !== null}>
          <span class="tile-badge">Instant demo</span>
          <span class="tile-title">
            {loadingSample === "demo" ? "Loading sample…" : "Explore a sample plan"}
          </span>
          <span class="tile-body">
            Jump straight into a working projection with fictional data — no setup required.
          </span>
        </button>
        <label
          class={`tile tile--upload ${dragActive ? "tile--drag" : ""}`}
          onDragOver={(e) => {
            e.preventDefault();
            setDragActive(true);
          }}
          onDragLeave={() => setDragActive(false)}
          onDrop={onDrop}
        >
          <span class="tile-badge">JSON file</span>
          <span class="tile-title">Import an existing plan</span>
          <span class="tile-body">
            Drop or choose a Mantissa .json file. Validated and simulated on your device.
          </span>
          <input
            aria-label="Import an existing plan"
            type="file"
            accept=".json,application/json"
            onChange={(e) => {
              const f = e.currentTarget.files?.[0];
              if (f) void onFile(f);
            }}
          />
        </label>
      </div>

      {err && (
        <p class="error" role="alert">
          {err}
        </p>
      )}

      <section class="landing-samples" aria-label="Fabricated sample plans">
        <div class="landing-samples__header">
          <h2>Or start from a specific scenario</h2>
          <p class="muted small">
            Three fictional households illustrating different retirement phases.
          </p>
        </div>
        <div class="sample-cards">
          {SAMPLE_PLANS.map((sample) => (
            <button
              key={sample.id}
              type="button"
              class="sample-card"
              disabled={loadingSample !== null}
              onClick={() => void loadSample(sample.path, sample.id)}
            >
              <span class="sample-card__title">
                {loadingSample === sample.id ? "Loading…" : sample.title}
              </span>
              <span class="sample-card__body">{sample.subtitle}</span>
              <span class="sample-card__tags">
                {sample.tags.map((tag) => (
                  <span key={tag} class="pill">
                    {tag}
                  </span>
                ))}
              </span>
            </button>
          ))}
        </div>
      </section>

      <section class="capability-strip" aria-label="Engine highlights">
        <div class="capability">
          <strong>Monte Carlo &amp; Historical</strong>
          <p class="muted small">
            Test Gaussian simulations and historical market sequences with replayable seeds.
          </p>
        </div>
        <div class="capability">
          <strong>Account Access &amp; Taxes</strong>
          <p class="muted small">
            Separate spending shortfalls from early-retirement access gaps, RMDs, and capital gains.
          </p>
        </div>
        <div class="capability">
          <strong>What-If &amp; Goal Solvers</strong>
          <p class="muted small">
            Sweep retirement age, spending, or stress pullbacks and compare scenarios side by side.
          </p>
        </div>
        <div class="capability">
          <strong>Local-First Privacy</strong>
          <p class="muted small">
            Python runs in a Web Worker via Pyodide. Your plan never leaves your browser unless you
            share a link.
          </p>
        </div>
      </section>

      <details class="landing-cli">
        <summary>Using the command line or an existing plan?</summary>
        <p class="small">
          Run <code>mantissa init</code> to create a starter plan, or import a config you already
          use. See the{" "}
          <a
            href="https://github.com/jimmyliuzg/mantissa"
            rel="noopener noreferrer"
            target="_blank"
          >
            Mantissa documentation
          </a>{" "}
          for the configuration format.
        </p>
      </details>
    </section>
  );
}
