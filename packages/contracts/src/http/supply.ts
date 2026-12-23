// HTTP DTOs of the Supply Orchestrator. Operator only: every route lives under
// `/api/admin/supply`, needs a session cookie and a platform operator, and none of these shapes
// ever appears in a customer-facing response, export or page.
//
// File layout: one marked section per owner. Edit only inside your own section.
//   ORION  inventory   suppliers, agreements, plans, accounts, terms, renewals, credentials, pools,
//                      quota groups, workspace profiles, import/export, bulk
//   VEGA   capacity    quota definitions, windows, snapshots, reconciliations, holds, usage
//   NOVA   routing     pool policies (versions, preview, activate), decisions, simulator,
//                      distribution, incidents, health
//   TERRA  economics   expenses, cost rates, account economics, summary, overview,
//                      procurement plan, margin breaches
//
// Rules for every section (agreed with the web owners):
// - Zod schemas for request bodies, queries and responses; types inferred from them.
// - Envelope `{ data }`, lists `{ data, nextCursor }` (see ./common.ts); named filters, search, sort.
// - Money: nUSD decimal strings (moneyStringSchema). Quota amounts: whole-number strings
//   (wholeAmountStringSchema). `null` means unknown, never zero.
// - Every usage or quota figure carries `usageSource` and `confidence`; an estimate is never
//   shaped like a confirmed value.
// - Enumerations come from ../supply.ts. Server text that the UI must translate is a stable
//   code plus parameters (failed agreement clause, transition refusal, incident code), not prose.
// - Entities that have actions carry `allowedActions` with a disabled reason code, so the web
//   app never re-implements a status machine.
// - Credentials are write-only. A read returns `{ kind, last4, updatedAt }` and nothing else.
// - Bulk and import results are per row: `{ row, ok, code?, field? }`; import supports `dryRun`.
import { z } from 'zod';
import { USAGE_CONFIDENCE, USAGE_SOURCES } from '../supply.ts';

export const SUPPLY_ADMIN_BASE = '/api/admin/supply';

// ---------- Shared by every section (ASTRA) ----------

export const usageSourceSchema = z.enum(USAGE_SOURCES);
export const usageConfidenceSchema = z.enum(USAGE_CONFIDENCE);

/** A translatable reason: stable code plus parameters. */
export const reasonCodeSchema = z.object({
  code: z.string(),
  params: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
});
export type ReasonCode = z.infer<typeof reasonCodeSchema>;

/** One action the operator may or may not take on an entity right now. */
export const allowedActionSchema = z.object({
  action: z.string(),
  allowed: z.boolean(),
  /** Present when `allowed` is false. */
  disabledReason: reasonCodeSchema.optional(),
});
export type AllowedAction = z.infer<typeof allowedActionSchema>;

/** Result of one row of a bulk operation or an import. */
export const rowResultSchema = z.object({
  row: z.number().int().nonnegative(),
  ok: z.boolean(),
  id: z.string().optional(),
  code: z.string().optional(),
  field: z.string().optional(),
});
export type RowResult = z.infer<typeof rowResultSchema>;

// ---------- ORION: inventory ----------

// ---------- VEGA: capacity ----------

// ---------- NOVA: routing ----------

// ---------- TERRA: economics ----------
