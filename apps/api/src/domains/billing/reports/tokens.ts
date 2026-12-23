// Token columns shared by the reports. Sums travel as text, so they stay exact in SQL.
import { Prisma } from '@muxai/database';

export interface TokenRow {
  input: string;
  cachedInput: string;
  cacheWrite: string;
  output: string;
}

/** For queries that call usage_records `u`. */
export const TOKEN_SUMS = Prisma.sql`
  COALESCE(SUM(u.input_tokens), 0)::text AS input,
  COALESCE(SUM(u.cached_input_tokens), 0)::text AS "cachedInput",
  COALESCE(SUM(u.cache_write_tokens), 0)::text AS "cacheWrite",
  COALESCE(SUM(u.output_tokens), 0)::text AS output`;

export const readTokens = (row: TokenRow) => ({
  inputTokens: Number(row.input), // non-money: token count
  cachedInputTokens: Number(row.cachedInput), // non-money: token count
  cacheWriteTokens: Number(row.cacheWrite), // non-money: token count
  outputTokens: Number(row.output), // non-money: token count
});
