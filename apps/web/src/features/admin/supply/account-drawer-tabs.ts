import type { SupplyAccountDto } from '@muxai/contracts';
import type { ComponentType } from 'react';

/**
 * A tab of the account detail drawer. `Label` and `Content` are components, so a tab translates
 * with its own message namespace and fetches only while it is open.
 */
export interface AccountDrawerTab {
  /** Unique among all tabs of the drawer. */
  id: string;
  Label: ComponentType;
  Content: ComponentType<{ account: SupplyAccountDto }>;
}

/** Tabs contributed by the analytics owner, shown after "Overview". */
export { accountDrawerTabs as analyticsTabs } from '../supply-analytics/account-drawer-tabs.ts';
