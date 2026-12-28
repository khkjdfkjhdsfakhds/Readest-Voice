import { useSyncExternalStore } from 'react';
import {
  defaultQuickReadSnapshot,
  getQuickReadSettings,
  subscribeQuickReadSettings,
} from './settings';

const defaults = () => defaultQuickReadSnapshot;
const skipSubscription = () => () => {};

export function useQuickReadSettings(enabled = true) {
  return useSyncExternalStore(
    enabled ? subscribeQuickReadSettings : skipSubscription,
    enabled ? getQuickReadSettings : defaults,
    defaults,
  );
}
