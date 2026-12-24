export type StateTaxTier = "full" | "no_income_tax" | "simplified" | "unmodeled";

export const US_STATES: ReadonlyArray<{ code: string; name: string }> = [
  { code: "AL", name: "Alabama" },
  { code: "AK", name: "Alaska" },
  { code: "AZ", name: "Arizona" },
  { code: "AR", name: "Arkansas" },
  { code: "CA", name: "California" },
  { code: "CO", name: "Colorado" },
  { code: "CT", name: "Connecticut" },
  { code: "DE", name: "Delaware" },
  { code: "DC", name: "District of Columbia" },
  { code: "FL", name: "Florida" },
  { code: "GA", name: "Georgia" },
  { code: "HI", name: "Hawaii" },
  { code: "ID", name: "Idaho" },
  { code: "IL", name: "Illinois" },
  { code: "IN", name: "Indiana" },
  { code: "IA", name: "Iowa" },
  { code: "KS", name: "Kansas" },
  { code: "KY", name: "Kentucky" },
  { code: "LA", name: "Louisiana" },
  { code: "ME", name: "Maine" },
  { code: "MD", name: "Maryland" },
  { code: "MA", name: "Massachusetts" },
  { code: "MI", name: "Michigan" },
  { code: "MN", name: "Minnesota" },
  { code: "MS", name: "Mississippi" },
  { code: "MO", name: "Missouri" },
  { code: "MT", name: "Montana" },
  { code: "NE", name: "Nebraska" },
  { code: "NV", name: "Nevada" },
  { code: "NH", name: "New Hampshire" },
  { code: "NJ", name: "New Jersey" },
  { code: "NM", name: "New Mexico" },
  { code: "NY", name: "New York" },
  { code: "NC", name: "North Carolina" },
  { code: "ND", name: "North Dakota" },
  { code: "OH", name: "Ohio" },
  { code: "OK", name: "Oklahoma" },
  { code: "OR", name: "Oregon" },
  { code: "PA", name: "Pennsylvania" },
  { code: "RI", name: "Rhode Island" },
  { code: "SC", name: "South Carolina" },
  { code: "SD", name: "South Dakota" },
  { code: "TN", name: "Tennessee" },
  { code: "TX", name: "Texas" },
  { code: "UT", name: "Utah" },
  { code: "VT", name: "Vermont" },
  { code: "VA", name: "Virginia" },
  { code: "WA", name: "Washington" },
  { code: "WV", name: "West Virginia" },
  { code: "WI", name: "Wisconsin" },
  { code: "WY", name: "Wyoming" },
];

const NO_INCOME_TAX_STATES = new Set(["AK", "FL", "NH", "NV", "SD", "TN", "TX", "WA", "WY"]);

const SIMPLIFIED_STATES = new Set([
  "AZ",
  "CO",
  "CT",
  "DC",
  "GA",
  "IA",
  "ID",
  "IL",
  "IN",
  "KY",
  "LA",
  "MA",
  "MD",
  "MI",
  "MN",
  "MS",
  "NC",
  "NJ",
  "NY",
  "OH",
  "OR",
  "PA",
  "UT",
  "VA",
  "WI",
]);

export function stateTaxTier(state: string): StateTaxTier {
  const code = state.trim().toUpperCase();
  if (code === "CA") return "full";
  if (NO_INCOME_TAX_STATES.has(code)) return "no_income_tax";
  if (SIMPLIFIED_STATES.has(code)) return "simplified";
  return "unmodeled";
}

export function stateTaxNotice(state: string): string | null {
  const code = state.trim().toUpperCase();
  if (!code) return null;
  const tier = stateTaxTier(code);
  if (tier === "full") return null;
  if (tier === "no_income_tax") {
    if (code === "WA") {
      return "Washington has no ordinary state income tax. Washington's 7% capital-gains excise tax above the indexed exemption is modeled.";
    }
    return null;
  }
  if (tier === "simplified") {
    return `State income tax for ${code} uses a simplified schedule with standard deductions. Local/city taxes and state-specific retirement exclusions are not modeled.`;
  }
  return `State income tax is not modeled for ${code} and will be zero. Federal taxes are still modeled. Results may overstate available spending.`;
}
