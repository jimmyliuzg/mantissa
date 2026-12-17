# Mantissa Web

Static browser interface for building, analyzing, and comparing Mantissa retirement plans. Plan calculations run locally in a Web Worker using Pyodide; plans are not uploaded to a server.

## Develop

```bash
# From the web/ directory
bash scripts/build-wheel.sh
npm install
npm run dev
```

`npm run lint` runs Biome format and lint checks. `npm run build` type-checks and builds the static site. `npm run preview` serves the production build locally. `npm test` runs the Vitest suite; `npm run test:integration` runs the mounted wizard, editor, sharing, and viewer lifecycle tests in jsdom. Browser automation scripts under `scripts/` are historical and are not part of the current test commands.

## Current experience

- **Guided setup & fabricated samples:** Start with a nine-step guided setup (with clickable progress steps, split current/retirement budgets, spouse details, and an already-retired path), drag-and-drop import a JSON plan, resume an active draft, or explore three completely fabricated sample scenarios (*Couple Retiring at 65*, *Early Retirement Bridge at 50*, and *Already Retired Drawdown*).
- **Tabbed results workspace:**
  - *Overview:* Separate spending, account-access, and legacy KPIs, financial snapshot, Monte Carlo fan chart (with retirement marker, legacy target line, and baseline median overlay), outcome notes, model limitations, input readiness, and replay metadata.
  - *Cash Flow & Sankey:* Diverging annual cash-flow chart, interactive year-by-year sources-to-uses Sankey diagram with milestone jumps, stacked portfolio composition by tax treatment or accessible-vs.-restricted bridge view, and deterministic spending/cut breakdown.
  - *Roth & Social Security:* Bracket-filling / IRMAA-capped Roth conversion ladder explorer with baseline comparison and Social Security claiming-age break-even and strategy comparison, both with one-click *Apply to plan*.
  - *Taxes & Ledger:* Annual tax trajectory with MAGI/ACA/filing tooltips plus a phase-filtered, searchable year-by-year ledger.
  - *What-If & Solver:* 5-point sensitivity sweeps (retirement age, spending scale, stress pullback, equity return) and a binary-search goal solver (max sustainable spending or earliest qualifying retirement year) with one-click *Apply to plan*.
- **Full guided editor:** Edit accounts, `savings_order` vs. `surplus_account_id`, contribution eligibility, future rule forecasts, Roth conversions, windfalls, mortgages, age-based spending steps, Gaussian vs. historical return models, replay seed, real vs. nominal convention, early-retirement access policy, and stress pullback — or drop into Advanced JSON.
- **Sharing & exports:** Download JSON plans, cash-flow CSVs, structured Markdown reports, print layouts, or self-contained `c1-` / `s2-` share links (older `s1-` links remain readable). Switch between Auto, Light, and Dark color themes from the header.

State income tax uses a full model for California, 0% for no-income-tax states (with Washington's 7% capital-gains excise tax), and simplified inflation-indexed schedules for 25 other major states + DC. Remaining states omit state income tax and are clearly disclosed in the interface.

For the Python command-line tool and configuration reference, see the [Mantissa project](https://github.com/jimmyliuzg/mantissa).
