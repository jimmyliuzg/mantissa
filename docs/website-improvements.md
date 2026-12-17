# Website behavior notes

The web app is a static interface. Its Pyodide calculation engine runs in a Web Worker on the user's device. Config imports, projections, sensitivity sweeps, goal solving, and editing stay in the browser.

## Drafts, themes, and sharing

Wizard answers and the active plan are saved in session storage. The landing page surfaces a direct resume banner when a draft is present. The editor can explicitly remember the current plan in local storage on this device; clearing local drafts removes that remembered plan and the session drafts. Color theme preference (Auto, Light, Dark) is stored in local storage. Downloads provide a portable JSON plan, cash-flow CSV, or structured Markdown report.

Share links are self-contained. A config link opens a plan for review; an `s2-` snapshot link carries a frozen result, inputs, and run settings. Editing a snapshot starts a new local calculation. The decoder also accepts the older `s1-` snapshot format. Since plan details and results are embedded in the URL, links should be shared deliberately.

## Planning flow, workspace, and editor

The guided setup has nine clickable steps: age and retirement timing, spouse, savings, income, retirement spending, state, Social Security, risk tolerance, and review. Optional details support account balances and split current and retirement budgets. Users who are already retired can skip the future retirement date path. All bundled sample plans use completely fabricated household figures.

Results are organized into five tabs: **Overview**, **Cash Flow & Sankey** (annual cash-flow chart, interactive year-by-year sources-to-uses Sankey flow diagram, and tax-bucket / accessible-vs.-restricted bridge charts), **Roth & Social Security** (bracket-filling/IRMAA Roth conversion ladder explorer and Social Security claiming-age break-even/strategy comparison), **Taxes & Ledger** (annual tax chart and searchable year-by-year ledger), and **What-If & Solver** (5-point sensitivity sweeps and goal solving using the active return model and replay seed).

In the detailed editor, `surplus_account_id` identifies the destination for excess cash while `savings_order` controls the priority for funding contributions up to their configured caps. The editor also supports Gaussian vs. historical return models, replay seeds, real vs. nominal convention, access policy, stress pullbacks, Roth conversions, windfalls, mortgages, age-based spending steps, baseline comparison with fan-chart overlay, and print layout.

State income tax uses a full model for California, 0% for no-income-tax states (including Washington's 7% capital-gains excise tax), and simplified inflation-indexed schedules for 25 other major states + DC. Remaining states omit state income tax and display an explicit coverage notice.

## Development checks

Run `npm run lint`, `npm run typecheck`, `npm test`, and `npm run build` in `web/`. `npm run test:integration` runs the mounted wizard, guided editor, share dialog, and viewer lifecycle tests in jsdom. CI runs both Python and web checks on every push and pull request. Older scripts in `web/scripts/` may refer to earlier UI behavior; do not treat them as current end-to-end checks.
