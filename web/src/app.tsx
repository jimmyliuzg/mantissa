import { useEffect, useState } from "preact/hooks";
import { TopBar } from "./components/top-bar";
import { rememberedPlan } from "./lib/drafts";
import { FullPlanPage } from "./pages/full-plan";
import { Landing } from "./pages/landing";
import { Viewer } from "./pages/viewer";
import { Wizard } from "./pages/wizard";

/**
 * Tiny client-side router. Hash-routed views so static hosts
 * (e.g. GitHub Pages) work without SPA rewrite configuration:
 *   - landing:   / or #/
 *   - viewer:    /#/review
 *   - wizard:    /#/wizard
 *   - full-plan: #/full-plan
 */
function getRoute(): "landing" | "viewer" | "wizard" | "full-plan" {
  const hash = window.location.hash.replace(/^#\/?/, "");
  if (hash.startsWith("full-plan")) return "full-plan";
  if (hash.startsWith("review")) return "viewer";
  if (hash.startsWith("wizard")) return "wizard";
  return "landing";
}

function detectSavedDraft(): boolean {
  try {
    return Boolean(sessionStorage.getItem("mantissa:config") || rememberedPlan());
  } catch {
    return false;
  }
}

export function App() {
  const [route, setRoute] = useState(getRoute());
  const [hasDraft, setHasDraft] = useState(detectSavedDraft);

  useEffect(() => {
    const onHash = () => {
      setRoute(getRoute());
      setHasDraft(detectSavedDraft());
    };
    const skip = document.querySelector<HTMLAnchorElement>(".skip-link");
    const focusMain = (event: Event) => {
      event.preventDefault();
      document.getElementById("main-content")?.focus();
    };
    skip?.addEventListener("click", focusMain);
    window.addEventListener("hashchange", onHash);
    return () => {
      window.removeEventListener("hashchange", onHash);
      skip?.removeEventListener("click", focusMain);
    };
  }, []);

  return (
    <div class="app">
      <TopBar route={route === "full-plan" ? "viewer" : route} hasDraft={hasDraft} />
      <main id="main-content" tabIndex={-1}>
        {route === "landing" && (
          <Landing
            onOpenViewer={() => navigate("#/review")}
            onOpenWizard={() => navigate("#/wizard")}
          />
        )}
        {route === "viewer" && <Viewer />}
        {route === "wizard" && <Wizard />}
        {route === "full-plan" && <FullPlanPage />}
      </main>
      <footer>
        <span>Mantissa · Retirement Lab</span>
        <span class="muted">
          Calculated locally on your device. Shared links include plan data.
        </span>
      </footer>
    </div>
  );
}

function navigate(path: string) {
  window.location.hash = path.replace(/^\//, "");
}
