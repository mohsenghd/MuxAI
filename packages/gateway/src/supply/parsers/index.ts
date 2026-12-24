// The fixed set of response parsers a profile can name. A seller with another answer shape needs a
// new parser here, reviewed like any other code. Owner: NOVA.
import type {
  BalanceParserId,
  IdentityParserId,
  QuotaParserId,
  SupplierBalanceReport,
  SupplierQuotaReport,
  Supported,
} from '@muxai/contracts';
import { parseJson } from '../../adapters/http.ts';
import { parseDeepSeekUserBalance } from './deepseek-balance.ts';
import { parseMoonshotUsersMeBalance } from './moonshot-balance.ts';
import { parseSyntheticAccount, parseSyntheticQuota } from './synthetic.ts';
import type { SyntheticAccountState } from './synthetic.ts';

/** From the raw text: an amount must never pass through a float. */
export const BALANCE_READERS: Record<
  BalanceParserId,
  (raw: string, reportedAt: string) => Supported<SupplierBalanceReport>
> = {
  deepseek_user_balance: parseDeepSeekUserBalance,
  moonshot_users_me_balance: parseMoonshotUsersMeBalance,
};

/** Throws for a body it cannot read exactly. */
export const QUOTA_READERS: Record<
  QuotaParserId,
  (raw: string, secrets: readonly string[]) => SupplierQuotaReport
> = {
  synthetic_quota_v1: (raw, secrets) => parseSyntheticQuota(parseJson(raw), secrets),
};

export const IDENTITY_READERS: Record<IdentityParserId, (raw: string) => SyntheticAccountState> = {
  synthetic_account_v1: (raw) => parseSyntheticAccount(parseJson(raw)),
};

export const isBalanceParser = (id: string): id is BalanceParserId =>
  Object.hasOwn(BALANCE_READERS, id);
export const isQuotaParser = (id: string): id is QuotaParserId => Object.hasOwn(QUOTA_READERS, id);
