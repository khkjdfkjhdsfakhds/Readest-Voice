import { isQuickReadHighlightColor } from './highlightColors';
import {
  DEFAULT_QUICK_READ_SETTINGS as defaults,
  DEFAULT_SELECTION_BUBBLE_ACTIONS,
  CLOUD_PREFETCH_MODES,
  type CloudPrefetchMode,
  LEGACY_GEMINI_PROMPTS,
  SELECTION_BUBBLE_ACTION_KEYS,
  type QuickReadSettings,
} from './types';

const key = 'readestVoiceQuickReadSettings';
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
const ids = (value: unknown, fallback: string[] = []) => [
  ...new Set(
    Array.isArray(value)
      ? value.filter((id): id is string => typeof id === 'string' && /^[a-zA-Z0-9_.-]+$/.test(id))
      : fallback,
  ),
];

const isCloudPrefetchMode = (value: unknown): value is CloudPrefetchMode =>
  CLOUD_PREFETCH_MODES.some((mode) => mode === value);

export function normalizeQuickReadSettings(raw: unknown): QuickReadSettings {
  const value = object(raw);
  const prompts = object(value['geminiPromptTemplates']);
  const prompt = (name: keyof QuickReadSettings['geminiPromptTemplates']) => {
    const text = prompts[name];
    return typeof text === 'string' && text.trim() && !LEGACY_GEMINI_PROMPTS[name].includes(text)
      ? text
      : defaults.geminiPromptTemplates[name];
  };
  const bool = (
    name: 'skipCodeBlocks' | 'earconEnabled' | 'geminiAutoSubmit' | 'diskCacheEnabled',
  ) => (typeof value[name] === 'boolean' ? value[name] : defaults[name]);
  const mode = value['selectionBubbleMode'];
  const rawActions = value['selectionBubbleActions'];
  const validActionKeys = new Set<unknown>(SELECTION_BUBBLE_ACTION_KEYS);
  const actionKeys = new Set(
    Array.isArray(rawActions) ? rawActions.filter((key: unknown) => validActionKeys.has(key)) : [],
  );
  const selectionBubbleActions = SELECTION_BUBBLE_ACTION_KEYS.filter((key) => actionKeys.has(key));
  const color = value['quickReadHighlightColor'];
  return {
    diskCacheEnabled: bool('diskCacheEnabled'),
    quickReadHighlightColor: isQuickReadHighlightColor(color)
      ? color
      : defaults.quickReadHighlightColor,
    cloudPrefetchMode: isCloudPrefetchMode(value['cloudPrefetchMode'])
      ? value['cloudPrefetchMode']
      : defaults.cloudPrefetchMode,
    selectionBubbleMode:
      mode === 'manual' || mode === 'off'
        ? 'off'
        : mode === 'ai_apps_only'
          ? mode
          : defaults.selectionBubbleMode,
    selectionBubbleActions: selectionBubbleActions.length
      ? selectionBubbleActions
      : [...DEFAULT_SELECTION_BUBBLE_ACTIONS],
    skipCodeBlocks: bool('skipCodeBlocks'),
    earconEnabled: bool('earconEnabled'),
    cloudConfirmThreshold:
      typeof value['cloudConfirmThreshold'] === 'number' &&
      Number.isSafeInteger(value['cloudConfirmThreshold']) &&
      value['cloudConfirmThreshold'] > 0
        ? Math.min(value['cloudConfirmThreshold'], defaults.cloudConfirmThreshold)
        : defaults.cloudConfirmThreshold,
    aiBundleIds: ids(value['aiBundleIds'], defaults.aiBundleIds),
    disabledBubbleBundleIds: ids(value['disabledBubbleBundleIds']),
    geminiTarget:
      value['geminiTarget'] === 'web_app' || value['geminiTarget'] === 'native_app'
        ? value['geminiTarget']
        : defaults.geminiTarget,
    geminiAutoSubmit: bool('geminiAutoSubmit'),
    geminiPromptTemplates: {
      explain: prompt('explain'),
      translate: prompt('translate'),
      summarize: prompt('summarize'),
    },
  };
}

export const defaultQuickReadSnapshot = normalizeQuickReadSettings(null);
let current: QuickReadSettings | undefined;
const listeners = new Set<() => void>();
export function getQuickReadSettings(): QuickReadSettings {
  if (current) return current;
  if (typeof window === 'undefined') return defaultQuickReadSnapshot;
  try {
    current = normalizeQuickReadSettings(JSON.parse(window.localStorage.getItem(key) ?? 'null'));
  } catch {
    current = defaultQuickReadSnapshot;
  }
  return current;
}

export function subscribeQuickReadSettings(listener: () => void) {
  if (listeners.size === 0 && typeof window !== 'undefined') {
    window.addEventListener('storage', syncStoredSettings);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && typeof window !== 'undefined') {
      window.removeEventListener('storage', syncStoredSettings);
      current = undefined;
    }
  };
}

function syncStoredSettings(event: StorageEvent) {
  if (event.storageArea !== window.localStorage || (event.key !== null && event.key !== key))
    return;
  const previous = current;
  current = undefined;
  if (JSON.stringify(getQuickReadSettings()) === JSON.stringify(previous)) return;
  listeners.forEach((listener) => listener());
}

export function updateQuickReadSettings(patch: Partial<QuickReadSettings>) {
  const previous = getQuickReadSettings();
  const next = normalizeQuickReadSettings({ ...previous, ...patch });
  const json = JSON.stringify(next);
  if (json === JSON.stringify(previous)) return;
  try {
    localStorage.setItem(key, json);
  } catch {
    window.alert('无法保存随手朗读设置。本次运行期间仍会应用修改。');
  }
  current = next;
  listeners.forEach((listener) => listener());
}

export function parseNativeSettingChange(
  key: string,
  value: string,
): Partial<QuickReadSettings> | null {
  if (key === 'cloudPrefetchMode' && isCloudPrefetchMode(value))
    return { cloudPrefetchMode: value };
  if (key === 'skipCodeBlocks' || key === 'earconEnabled') {
    return value === 'true' || value === 'false' ? { [key]: value === 'true' } : null;
  }
  if (key === 'selectionBubbleMode' && ['off', 'ai_apps_only', 'all_apps'].includes(value)) {
    return { selectionBubbleMode: value as QuickReadSettings['selectionBubbleMode'] };
  }
  if (key === 'disabledBubbleBundleIds') {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? { disabledBubbleBundleIds: ids(parsed) } : null;
    } catch {
      return null;
    }
  }
  return null;
}
