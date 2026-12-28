// Firm kinds. This is the pure TypeScript twin of the firm_kind enum
// (supabase/migrations/20261210120001_schema.sql).

export const FIRM_KINDS = ["adjusting_firm", "carrier_claims_office"] as const;

export type FirmKind = (typeof FIRM_KINDS)[number];

export const LINES_OF_BUSINESS = ["property", "auto"] as const;

export type LineOfBusiness = (typeof LINES_OF_BUSINESS)[number];
