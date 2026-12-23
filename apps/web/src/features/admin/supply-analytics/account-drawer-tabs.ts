import type { AccountDrawerTab } from '../supply/account-drawer-tabs.ts';
import { EconomicsLabel, EconomicsTab, HistoryLabel, HistoryTab, UsageLabel, UsageTab } from './account-tabs.tsx';

/** Analytics tabs of the account detail drawer, mounted by the inventory screens. */
export const accountDrawerTabs: readonly AccountDrawerTab[] = [
  { id: 'usage', Label: UsageLabel, Content: UsageTab },
  { id: 'economics', Label: EconomicsLabel, Content: EconomicsTab },
  { id: 'history', Label: HistoryLabel, Content: HistoryTab },
];
