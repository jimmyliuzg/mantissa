import { getPath } from "./config-edit";
import { fmtMoney } from "./format";
import { items } from "./guided-editor";

export type MilestoneKind =
  | "start"
  | "career"
  | "housing"
  | "retire"
  | "dependent"
  | "expense"
  | "tax"
  | "health"
  | "ss"
  | "rmd"
  | "windfall"
  | "end";

export type MilestoneTier = "life" | "cashflow";

export interface PlanMilestone {
  year: number;
  label: string;
  detail?: string;
  kind: MilestoneKind;
  tier: MilestoneTier;
  priority: number;
}

export interface MilestoneYearGroup {
  year: number;
  primaryAge: number | null;
  spouseAge: number | null;
  events: PlanMilestone[];
}

export interface MilestoneVisualMeta {
  shortLabel: string;
  color: string;
  /** 16x16 SVG path data for crisp rendering in both timeline rows and chart pins. */
  iconPath: string;
}

export const MILESTONE_VISUALS: Record<MilestoneKind, MilestoneVisualMeta> = {
  start: {
    shortLabel: "Plan start",
    color: "var(--accent)",
    iconPath: "M4 3v10M4 4h7l-1.5 2.5L11 9H4",
  },
  career: {
    shortLabel: "Job / income",
    color: "var(--acct-taxable)",
    iconPath: "M3 6h10v7H3zM6 6V4.5A1.5 1.5 0 0 1 7.5 3h1A1.5 1.5 0 0 1 10 4.5V6",
  },
  housing: {
    shortLabel: "Home change",
    color: "var(--warn-line)",
    iconPath: "M2.5 8 8 3l5.5 5M4 7.5V13h8V7.5",
  },
  retire: {
    shortLabel: "Retirement",
    color: "var(--good)",
    iconPath: "M8 2.5 9.6 6l3.9.4-2.9 2.5.9 3.8L8 10.7 4.5 12.7l.9-3.8-2.9-2.5L6.4 6z",
  },
  dependent: {
    shortLabel: "Family",
    color: "var(--acct-exempt)",
    iconPath: "M8 6.5a2 2 0 1 0 0-4 2 2 0 0 0 0 4ZM4.5 13a3.5 3.5 0 0 1 7 0",
  },
  expense: {
    shortLabel: "Major expense",
    color: "var(--series-expenses)",
    iconPath: "M3 4.5h10v8H3zM3 7.5h10M6 10h2",
  },
  tax: {
    shortLabel: "Penalty-free 59½+",
    color: "var(--acct-roth)",
    iconPath: "M5 7V5a3 3 0 0 1 6 0M4 7h8v6H4z",
  },
  health: {
    shortLabel: "Medicare / health",
    color: "var(--acct-exempt)",
    iconPath: "M8 3.5v9M3.5 8h9",
  },
  ss: {
    shortLabel: "Social Security",
    color: "var(--series-income)",
    iconPath: "M8 2.5 13 5v3.5c0 2.7-2 4.3-5 5-3-.7-5-2.3-5-5V5z",
  },
  rmd: {
    shortLabel: "RMDs begin",
    color: "var(--series-taxes)",
    iconPath: "M3 5h10M5 8h6M8 8v5m0 0-2-2m2 2 2-2",
  },
  windfall: {
    shortLabel: "Cash / windfall",
    color: "var(--accent)",
    iconPath:
      "M8 2.5v11M10.5 5c0-1-1.1-1.5-2.5-1.5S5.5 4 5.5 5s1 1.5 2.5 1.8 2.5.8 2.5 1.9-1.1 1.8-2.5 1.8-2.5-.6-2.5-1.6",
  },
  end: {
    shortLabel: "Plan horizon",
    color: "var(--fg-muted)",
    iconPath: "M3 12h10M8 3v9m0-9 4 2.5L8 8",
  },
};

const PRIORITY: Record<MilestoneKind, number> = {
  retire: 100,
  housing: 92,
  career: 84,
  ss: 76,
  health: 70,
  rmd: 64,
  expense: 58,
  dependent: 50,
  tax: 44,
  windfall: 30,
  start: 20,
  end: 10,
};

function startYearOf(config: unknown): number {
  return Number(getPath(config, "start_year")) || new Date().getFullYear() + 1;
}

function birthYearOf(config: unknown, who: "primary" | "spouse"): number | null {
  const raw = String(getPath(config, `${who}.birth_date`) ?? "");
  const yr = Number(raw.slice(0, 4));
  return Number.isFinite(yr) && yr > 1900 ? yr : null;
}

function parseYear(raw: unknown): number | null {
  if (typeof raw !== "string" || raw.length < 4) return null;
  const yr = Number(raw.slice(0, 4));
  return Number.isFinite(yr) && yr > 1900 ? yr : null;
}

function personName(config: unknown, who: "primary" | "spouse"): string {
  return String(getPath(config, `${who}.name`) || (who === "primary" ? "You" : "Partner"));
}

/**
 * Extract structured, deduplicated milestones from a plan config.
 * - Combines identical same-year spouse milestones (e.g., "Jimmy & Faith retire")
 * - Detects career/income transitions (new jobs, mid-career ends, pensions/annuities starting)
 * - Separates true life milestones ("life") from routine lump-sum cash inflows ("cashflow")
 */
export function extractPlanMilestones(config: unknown): PlanMilestone[] {
  const start = startYearOf(config);
  const raw: PlanMilestone[] = [];
  const hasSpouse = getPath(config, "spouse") != null;
  const pName = personName(config, "primary");
  const sName = hasSpouse ? personName(config, "spouse") : "";
  const pBirth = birthYearOf(config, "primary");
  const sBirth = hasSpouse ? birthYearOf(config, "spouse") : null;
  const pRetYr = parseYear(getPath(config, "primary.retirement_date"));
  const sRetYr = hasSpouse ? parseYear(getPath(config, "spouse.retirement_date")) : null;

  raw.push({
    year: start,
    label: "Plan start",
    kind: "start",
    tier: "life",
    priority: PRIORITY.start,
  });

  // Helper to emit a person milestone that merges cleanly when primary & spouse share the same year.
  const pushPaired = (
    kind: MilestoneKind,
    pYear: number | null,
    sYear: number | null,
    bothLabel: string,
    pLabel: string,
    sLabel: string,
    detail?: string,
  ) => {
    const pOk = pYear !== null && pYear >= start;
    const sOk = hasSpouse && sYear !== null && sYear >= start;
    if (pOk && sOk && pYear === sYear) {
      raw.push({
        year: pYear,
        label: bothLabel,
        detail,
        kind,
        tier: "life",
        priority: PRIORITY[kind],
      });
    } else {
      if (pOk) {
        raw.push({
          year: pYear,
          label: pLabel,
          detail,
          kind,
          tier: "life",
          priority: PRIORITY[kind],
        });
      }
      if (sOk) {
        raw.push({
          year: sYear,
          label: sLabel,
          detail,
          kind,
          tier: "life",
          priority: PRIORITY[kind],
        });
      }
    }
  };

  // Retirement
  pushPaired(
    "retire",
    pRetYr,
    sRetYr,
    `${pName} & ${sName} retire`,
    `${pName} retires`,
    `${sName} retires`,
  );

  // Age 59.5+ penalty-free access
  pushPaired(
    "tax",
    pBirth && pBirth + 60 > start ? pBirth + 60 : null,
    sBirth && sBirth + 60 > start ? sBirth + 60 : null,
    "Penalty-free retirement access (59½+) — both",
    `${pName} penalty-free access (59½+)`,
    `${sName} penalty-free access (59½+)`,
  );

  // Medicare age 65
  pushPaired(
    "health",
    pBirth && pBirth + 65 > start ? pBirth + 65 : null,
    sBirth && sBirth + 65 > start ? sBirth + 65 : null,
    "Medicare eligibility (65) — both",
    `${pName} Medicare begins (65)`,
    `${sName} Medicare begins (65)`,
  );

  // Social Security claiming
  const pSsBen = Number(getPath(config, "social_security.primary_benefit_at_67") ?? 0);
  const sSsBen = Number(getPath(config, "social_security.spouse_benefit_at_67") ?? 0);
  const pSsAge = Number(getPath(config, "social_security.primary_claiming_age") ?? 67);
  const sSsAge = Number(getPath(config, "social_security.spouse_claiming_age") ?? 67);
  const pSsYr = pBirth && pSsBen > 0 ? pBirth + Math.floor(pSsAge) : null;
  const sSsYr = sBirth && sSsBen > 0 ? sBirth + Math.floor(sSsAge) : null;
  const bothSsLabel =
    pSsAge === sSsAge
      ? `Social Security starts (${pSsAge}) — both`
      : `Social Security starts (${pName} ${pSsAge}, ${sName} ${sSsAge})`;
  pushPaired(
    "ss",
    pSsYr,
    sSsYr,
    bothSsLabel,
    `${pName} claims Social Security (${pSsAge})`,
    `${sName} claims Social Security (${sSsAge})`,
  );

  // RMDs begin (73 or 75 under SECURE 2.0)
  const pRmdAge = pBirth && pBirth >= 1960 ? 75 : 73;
  const sRmdAge = sBirth && sBirth >= 1960 ? 75 : 73;
  pushPaired(
    "rmd",
    pBirth && pBirth + pRmdAge > start ? pBirth + pRmdAge : null,
    sBirth && sBirth + sRmdAge > start ? sBirth + sRmdAge : null,
    pRmdAge === sRmdAge
      ? `RMDs begin (${pRmdAge}) — both`
      : `RMDs begin (${pName} ${pRmdAge}, ${sName} ${sRmdAge})`,
    `${pName} RMDs begin (${pRmdAge})`,
    `${sName} RMDs begin (${sRmdAge})`,
  );

  // Plan horizon / longevity end
  const pLong = Number(getPath(config, "primary.longevity_age") ?? 90);
  const sLong = Number(getPath(config, "spouse.longevity_age") ?? 90);
  pushPaired(
    "end",
    pBirth ? pBirth + pLong : null,
    sBirth ? sBirth + sLong : null,
    pLong === sLong
      ? `Plan horizon (age ${pLong}) — both`
      : `Plan horizon (${pName} ${pLong}, ${sName} ${sLong})`,
    `${pName} plan horizon (age ${pLong})`,
    `${sName} plan horizon (age ${sLong})`,
  );

  // Housing / Relocation events
  for (const he of items(config, "housing_events")) {
    const yr = parseYear(he.event_date);
    if (yr !== null && yr >= start) {
      const stateTag =
        typeof he.new_state === "string" && he.new_state.trim()
          ? `Relocate to ${he.new_state.trim().toUpperCase()}`
          : undefined;
      raw.push({
        year: yr,
        label: String(he.name ?? "Housing change"),
        detail: stateTag,
        kind: "housing",
        tier: "life",
        priority: PRIORITY.housing,
      });
    }
  }

  // Career / Income transitions (jobs starting after plan start, ending before retirement, or pensions/annuities starting)
  const retirementYears = new Set([pRetYr, sRetYr].filter((y): y is number => y !== null));
  for (const inc of items(config, "income_streams")) {
    const sYr = parseYear(inc.start_date);
    const eYr = parseYear(inc.end_date);
    const label = String(inc.name ?? "Income stream");
    const streamType = String(inc.stream_type ?? (inc.is_w2 === false ? "passive" : "w2"));
    const monthly = Number(inc.monthly_amount ?? 0);
    const amountDetail = monthly > 0 ? `${fmtMoney(monthly * 12)}/yr` : undefined;

    if (sYr !== null && sYr > start) {
      const verb =
        streamType === "pension"
          ? "Pension starts"
          : streamType === "annuity"
            ? "Annuity starts"
            : "Starts";
      raw.push({
        year: sYr,
        label: `${label} (${verb.toLowerCase()})`,
        detail: amountDetail,
        kind: "career",
        tier: "life",
        priority: PRIORITY.career,
      });
    }
    // Only mark end date as a distinct job/income change if it isn't already the retirement year
    // and isn't the end of the plan horizon.
    const maxEnd = Math.max(
      pBirth ? pBirth + pLong : start + 40,
      sBirth ? sBirth + sLong : start + 40,
    );
    if (eYr !== null && eYr > start && !retirementYears.has(eYr) && eYr < maxEnd - 1) {
      raw.push({
        year: eYr,
        label: `${label} ends`,
        detail: amountDetail,
        kind: "career",
        tier: "life",
        priority: PRIORITY.career - 2,
      });
    }
  }

  // Major one-time expenses
  for (const exp of items(config, "expenses")) {
    if (exp.is_one_time === true) {
      const yr = parseYear(exp.one_time_date ?? exp.start_date);
      const amt = Number(exp.one_time_amount ?? 0);
      if (yr !== null && yr >= start && amt > 0) {
        raw.push({
          year: yr,
          label: String(exp.name ?? "One-time expense"),
          detail: fmtMoney(amt),
          kind: "expense",
          tier: "life",
          priority: PRIORITY.expense,
        });
      }
    }
  }

  // Dependents aging milestones (18 / 26 ACA)
  for (const dep of items(config, "dependents")) {
    const bYr = parseYear(dep.birth_date);
    if (!bYr) continue;
    const dName = String(dep.name ?? "Dependent");
    if (bYr + 18 >= start) {
      raw.push({
        year: bYr + 18,
        label: `${dName} turns 18`,
        kind: "dependent",
        tier: "life",
        priority: PRIORITY.dependent,
      });
    }
    if (bYr + 26 >= start) {
      raw.push({
        year: bYr + 26,
        label: `${dName} ages off ACA (26)`,
        kind: "dependent",
        tier: "life",
        priority: PRIORITY.dependent - 1,
      });
    }
  }

  // Windfalls / lump-sum cash events (kept in "cashflow" tier so life view stays uncluttered)
  for (const wf of items(config, "windfalls")) {
    const yr = parseYear(wf.date);
    const amt = Number(wf.amount ?? 0);
    if (yr !== null && yr >= start) {
      raw.push({
        year: yr,
        label: String(wf.name ?? "Windfall"),
        detail: amt > 0 ? fmtMoney(amt) : undefined,
        kind: "windfall",
        tier: "cashflow",
        priority: PRIORITY.windfall,
      });
    }
  }

  return raw.sort((a, b) => a.year - b.year || b.priority - a.priority);
}

/** Group milestones chronologically by year with computed primary/spouse ages. */
export function groupMilestonesByYear(
  config: unknown,
  milestones: PlanMilestone[],
): MilestoneYearGroup[] {
  const pBirth = birthYearOf(config, "primary");
  const hasSpouse = getPath(config, "spouse") != null;
  const sBirth = hasSpouse ? birthYearOf(config, "spouse") : null;
  const map = new Map<number, PlanMilestone[]>();

  for (const m of milestones) {
    const list = map.get(m.year);
    if (list) list.push(m);
    else map.set(m.year, [m]);
  }

  return [...map.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([year, events]) => ({
      year,
      primaryAge: pBirth ? year - pBirth : null,
      spouseAge: sBirth ? year - sBirth : null,
      events: events.sort((a, b) => b.priority - a.priority),
    }));
}

export interface LifePhase {
  id: string;
  label: string;
  startYear: number;
  endYear: number;
  years: number;
  color: string;
  subtitle: string;
}

/**
 * Partition the plan horizon into proportional, human-readable life phases
 * (Working → Early-Retirement Bridge → Active Retirement → Medicare/SS → RMD Era).
 */
export function computeLifePhases(config: unknown): LifePhase[] {
  const start = startYearOf(config);
  const pBirth = birthYearOf(config, "primary");
  const hasSpouse = getPath(config, "spouse") != null;
  const sBirth = hasSpouse ? birthYearOf(config, "spouse") : null;
  const pRet = parseYear(getPath(config, "primary.retirement_date")) ?? start;
  const sRet = hasSpouse ? (parseYear(getPath(config, "spouse.retirement_date")) ?? pRet) : pRet;
  const pLong = Number(getPath(config, "primary.longevity_age") ?? 90);
  const sLong = Number(getPath(config, "spouse.longevity_age") ?? 90);

  const horizonEnd = Math.max(
    start + 1,
    pBirth ? pBirth + pLong : start + 40,
    sBirth ? sBirth + sLong : start + 1,
  );
  const fullRetYear = Math.max(start, Math.min(horizonEnd, Math.max(pRet, sRet)));
  const penaltyFreeYear = pBirth ? pBirth + 60 : null;
  const medicareYear = pBirth ? pBirth + 65 : null;
  const rmdAge = pBirth && pBirth >= 1960 ? 75 : 73;
  const rmdYear = pBirth ? pBirth + rmdAge : null;

  const phases: LifePhase[] = [];
  let cursor = start;

  const pushPhase = (
    id: string,
    label: string,
    endYear: number,
    color: string,
    subtitle: string,
  ) => {
    const clampedEnd = Math.min(horizonEnd, endYear);
    if (clampedEnd > cursor) {
      phases.push({
        id,
        label,
        startYear: cursor,
        endYear: clampedEnd,
        years: clampedEnd - cursor,
        color,
        subtitle,
      });
      cursor = clampedEnd;
    }
  };

  if (fullRetYear > cursor) {
    pushPhase("working", "Accumulation", fullRetYear, "var(--accent)", "Working & saving");
  }
  if (penaltyFreeYear && penaltyFreeYear > cursor) {
    pushPhase(
      "bridge",
      "Early-retire bridge",
      penaltyFreeYear,
      "var(--warn-line)",
      "Pre-59½ liquidity",
    );
  }
  if (medicareYear && medicareYear > cursor) {
    pushPhase("active", "Active retirement", medicareYear, "var(--good)", "Pre-Medicare");
  }
  if (rmdYear && rmdYear > cursor) {
    pushPhase("medicare", "Medicare & SS", rmdYear, "var(--acct-exempt)", "65 to RMDs");
  }
  if (horizonEnd > cursor) {
    pushPhase("rmd", "RMD & legacy", horizonEnd, "var(--acct-taxable)", `Age ${rmdAge}+`);
  }

  return phases;
}

/**
 * Filter milestones for the Overview Monte Carlo fan chart x-axis pins:
 * excludes trivial start/end bookends and routine cashflow windfalls so pins highlight
 * true turning points (retirement, housing, job changes, major expenses, Medicare, SS, RMDs).
 */
export function extractChartTimelineEvents(config: unknown): PlanMilestone[] {
  const CHART_KINDS = new Set<MilestoneKind>([
    "retire",
    "housing",
    "career",
    "expense",
    "health",
    "ss",
    "rmd",
  ]);
  return extractPlanMilestones(config).filter((m) => m.tier === "life" && CHART_KINDS.has(m.kind));
}
