import { mergeBookshelfStates, migrateBookshelfSettings } from '@/services/bookshelves/state';
import { readPendingBookshelves } from '@/services/bookshelves/journal';
import { FileSystem } from '@/types/system';
import { LibrarySecondarySortByType, ReadSettings, SystemSettings } from '@/types/settings';
import { DEFAULT_HIGHLIGHT_COLORS, UserHighlightColor, ViewSettings } from '@/types/book';
import { v4 as uuidv4 } from 'uuid';
import {
  DEFAULT_BOOK_LAYOUT,
  DEFAULT_BOOK_STYLE,
  DEFAULT_BOOK_FONT,
  DEFAULT_BOOK_LANGUAGE,
  DEFAULT_VIEW_CONFIG,
  DEFAULT_READSETTINGS,
  SYSTEM_SETTINGS_VERSION,
  DEFAULT_TTS_CONFIG,
  DEFAULT_MOBILE_VIEW_SETTINGS,
  DEFAULT_SYSTEM_SETTINGS,
  DEFAULT_CJK_VIEW_SETTINGS,
  DEFAULT_MOBILE_READSETTINGS,
  DEFAULT_SCREEN_CONFIG,
  DEFAULT_TRANSLATOR_CONFIG,
  SETTINGS_FILENAME,
  DEFAULT_MOBILE_SYSTEM_SETTINGS,
  DEFAULT_ANNOTATOR_CONFIG,
  DEFAULT_WORD_LENS_CONFIG,
  DEFAULT_EINK_VIEW_SETTINGS,
  DEFAULT_VIEW_SETTINGS_CONFIG,
} from './constants';
import { DEFAULT_AI_SETTINGS } from './ai/constants';
import { getTargetLang, isCJKEnv } from '@/utils/misc';
import { isVoiceAppLocal } from '@/utils/voiceApp';
import { mergeCustomTTSState, seedVoiceCustomTTSPresets } from '@/services/tts/localVoicePrivacy';
import { safeLoadJSON, safeSaveJSON } from './persistence';
import { ensureDeviceIdentity } from './deviceIdentity';

export interface Context {
  fs: FileSystem;
  isMobile: boolean;
  isAndroidApp?: boolean;
  isDesktopApp?: boolean;
  isEink: boolean;
  isAppDataSandbox: boolean;
  isIOSApp?: boolean;
}

export const getVoiceDefaultTypographyPatch = (): Partial<ViewSettings> => ({
  defaultFont: 'Sans-serif',
  sansSerifFont: 'PingFang SC',
  serifFont: 'Songti SC',
  defaultCJKFont: 'PingFang SC',
  overrideFont: true,
  overrideLayout: false,
  defaultFontSize: 17,
  lineHeight: 1.85,
  paragraphMargin: 0.85,
  textIndent: 2,
  fullJustification: true,
  maxInlineSize: 640,
  marginTopPx: 52,
  marginBottomPx: 52,
  marginLeftPx: 64,
  marginRightPx: 64,
  compactMarginTopPx: 24,
  compactMarginBottomPx: 24,
  compactMarginLeftPx: 64,
  compactMarginRightPx: 64,
  gapPercent: 10,
  columnGapPx: 72,
});

export const getVoiceDefaultViewSettings = (): Partial<ViewSettings> => ({
  ...getVoiceDefaultTypographyPatch(),
  maxColumnCount: 2,
  animated: true,
  pageTurnStyle: 'slide',
  clickTurnZone: 'edge',
  ttsPlayerStyle: 'minimal',
  ttsHighlightGranularity: 'sentence',
  ttsHighlightOptions: { style: 'highlight', color: '#3b82f6' },
});

/**
 * Mobile/Android typography patch aligned with macOS Readest Voice (clean Heiti,
 * comfortable line height, narrow mobile margins, crisp font size under 1.25x scale).
 */
export const getVoiceMobileTypographyPatch = (): Partial<ViewSettings> => ({
  defaultFont: 'Sans-serif',
  sansSerifFont: 'sans-serif',
  serifFont: 'Source Han Serif CN',
  defaultCJKFont: 'sans-serif',
  overrideFont: true,
  overrideLayout: false,
  defaultFontSize: 15,
  lineHeight: 1.85,
  paragraphMargin: 0.85,
  textIndent: 2,
  fullJustification: true,
  maxInlineSize: 640,
  marginTopPx: 44,
  marginBottomPx: 44,
  marginLeftPx: 18,
  marginRightPx: 18,
  compactMarginTopPx: 16,
  compactMarginBottomPx: 16,
  compactMarginLeftPx: 18,
  compactMarginRightPx: 18,
  gapPercent: 5,
  columnGapPx: 24,
});

/**
 * Mobile/Android ViewSettings defaults for standalone Readest Voice:
 * single-column narrow margins + outer 15% edge tap zones + zero-reflow overlay TTS.
 */
export const getVoiceMobileViewSettings = (): Partial<ViewSettings> => ({
  ...getVoiceMobileTypographyPatch(),
  maxColumnCount: 1,
  spreadMode: 'none',
  animated: true,
  pageTurnStyle: 'slide',
  clickTurnZone: 'edge',
  disableDoubleClick: true,
  ttsPlayerStyle: 'minimal',
  ttsHighlightGranularity: 'sentence',
  ttsHighlightOptions: { style: 'highlight', color: '#3b82f6' },
});

export const VOICE_UI_PROFILE_VERSION = 4;

const PHASE2_TO_PHASE3_SCALARS: ReadonlyArray<{
  key: keyof ViewSettings;
  legacyValues: readonly unknown[];
}> = [
  { key: 'serifFont', legacyValues: ['Bitter'] },
  { key: 'defaultFontSize', legacyValues: [20] },
  { key: 'paragraphMargin', legacyValues: [0.9] },
  { key: 'maxInlineSize', legacyValues: [720] },
  { key: 'marginTopPx', legacyValues: [48] },
  { key: 'marginBottomPx', legacyValues: [48] },
  { key: 'marginLeftPx', legacyValues: [48] },
  { key: 'marginRightPx', legacyValues: [48] },
  { key: 'compactMarginTopPx', legacyValues: [16] },
  { key: 'compactMarginBottomPx', legacyValues: [16] },
  { key: 'compactMarginLeftPx', legacyValues: [16, 48] },
  { key: 'compactMarginRightPx', legacyValues: [16, 48] },
  { key: 'gapPercent', legacyValues: [8] },
  { key: 'columnGapPx', legacyValues: [48] },
  { key: 'clickTurnZone', legacyValues: [] },
];

/**
 * Upgrade untouched Phase 2 Voice defaults (or unset fields) to Phase 3 WeRead
 * defaults using the raw on-disk viewSettings snapshot before default merging.
 */
export function upgradeVoicePhase3Defaults(
  settings: SystemSettings,
  rawSavedViewSettings?: Partial<ViewSettings>,
): void {
  const view = settings.globalViewSettings;
  const phase3 = getVoiceDefaultViewSettings();
  const raw = rawSavedViewSettings;

  for (const { key, legacyValues } of PHASE2_TO_PHASE3_SCALARS) {
    const rawValue = raw?.[key];
    if (rawValue === undefined || legacyValues.includes(rawValue)) {
      (view as unknown as Record<string, unknown>)[key] = phase3[key];
    }
  }

  const hasSavedAnimated = raw?.animated !== undefined;
  const hasSavedPageTurnStyle = raw?.pageTurnStyle !== undefined;
  const effectiveRawAnimated = raw?.animated ?? false;
  const effectiveRawStyle = raw?.pageTurnStyle ?? 'push';
  if (raw?.disableClick === true) {
    if (!hasSavedAnimated) {
      view.animated = false;
    }
    if (!hasSavedPageTurnStyle) {
      view.pageTurnStyle = 'push';
    }
  } else if (effectiveRawAnimated === false && effectiveRawStyle === 'push') {
    view.animated = true;
    view.pageTurnStyle = 'slide';
  } else {
    view.animated = effectiveRawAnimated;
    view.pageTurnStyle = effectiveRawStyle;
  }
}

const MOBILE_PRE_V4_SCALARS: ReadonlyArray<{
  key: keyof ViewSettings;
  legacyValues: readonly unknown[];
}> = [
  { key: 'overrideFont', legacyValues: [false] },
  { key: 'sansSerifFont', legacyValues: ['Roboto'] },
  { key: 'serifFont', legacyValues: ['Bitter'] },
  { key: 'defaultCJKFont', legacyValues: ['LXGW WenKai GB Screen'] },
  { key: 'defaultFontSize', legacyValues: [16, 18] },
  { key: 'lineHeight', legacyValues: [1.6, 1.8] },
  { key: 'compactMarginLeftPx', legacyValues: [16] },
  { key: 'compactMarginRightPx', legacyValues: [16] },
];

/**
 * Upgrade untouched mobile Voice v3 / upstream defaults to v4 (system Heiti font,
 * overrideFont: true, 15px base font with 1.85 line height) while preserving
 * any explicit user font, font size, or margin customizations.
 */
export function upgradeVoiceMobileDefaults(
  settings: SystemSettings,
  rawSavedViewSettings?: Partial<ViewSettings>,
): void {
  const view = settings.globalViewSettings;
  const mobile = getVoiceMobileTypographyPatch();
  const raw = rawSavedViewSettings;

  for (const { key, legacyValues } of MOBILE_PRE_V4_SCALARS) {
    const rawValue = raw?.[key];
    if (rawValue === undefined || legacyValues.includes(rawValue)) {
      (view as unknown as Record<string, unknown>)[key] = mobile[key];
    }
  }

  if (
    raw?.defaultFont === undefined ||
    (raw.defaultFont === 'Serif' && (raw.serifFont === undefined || raw.serifFont === 'Bitter'))
  ) {
    view.defaultFont = mobile.defaultFont ?? 'Sans-serif';
  }
}

export function getDefaultViewSettings(ctx: Context): ViewSettings {
  return {
    ...DEFAULT_BOOK_LAYOUT,
    ...DEFAULT_BOOK_STYLE,
    ...DEFAULT_BOOK_FONT,
    ...DEFAULT_BOOK_LANGUAGE,
    ...DEFAULT_VIEW_CONFIG,
    ...DEFAULT_TTS_CONFIG,
    ttsHighlightOptions: { ...DEFAULT_TTS_CONFIG.ttsHighlightOptions },
    ...DEFAULT_SCREEN_CONFIG,
    ...DEFAULT_ANNOTATOR_CONFIG,
    ...DEFAULT_WORD_LENS_CONFIG,
    ...DEFAULT_VIEW_SETTINGS_CONFIG,
    spreadMode: ctx.isDesktopApp ? 'auto' : 'none',
    ...(ctx.isMobile ? DEFAULT_MOBILE_VIEW_SETTINGS : {}),
    ...(isCJKEnv() ? DEFAULT_CJK_VIEW_SETTINGS : {}),
    ...(isVoiceAppLocal()
      ? ctx.isMobile
        ? getVoiceMobileViewSettings()
        : getVoiceDefaultViewSettings()
      : {}),
    ...(ctx.isEink ? DEFAULT_EINK_VIEW_SETTINGS : {}),
    ...{ ...DEFAULT_TRANSLATOR_CONFIG, translateTargetLang: getTargetLang() },
  };
}

/**
 * Normalize highlight color prefs into the current shape:
 * - `userHighlightColors` becomes `UserHighlightColor[]`. Legacy `string[]` entries
 *   are lifted into `{ hex }`. A legacy `highlightColorLabels` map (shipped only in
 *   draft builds of this feature) is folded in: hex entries attach to matching user
 *   colors, named entries move into `defaultHighlightLabels`.
 */
export function migrateHighlightColorPrefs(read: ReadSettings): void {
  const rawUser = (read.userHighlightColors ?? []) as unknown[];
  const userColors: UserHighlightColor[] = rawUser
    .map((entry) => {
      if (typeof entry === 'string') {
        return { hex: entry.trim().toLowerCase() };
      }
      if (entry && typeof entry === 'object' && 'hex' in entry) {
        const { hex, label } = entry as UserHighlightColor;
        return {
          hex: typeof hex === 'string' ? hex.trim().toLowerCase() : '',
          ...(label?.trim() ? { label: label.trim() } : {}),
        };
      }
      return { hex: '' };
    })
    .filter((entry) => entry.hex.startsWith('#'));

  read.defaultHighlightLabels = { ...(read.defaultHighlightLabels ?? {}) };

  const legacyLabels = (read as unknown as { highlightColorLabels?: unknown }).highlightColorLabels;
  if (legacyLabels && typeof legacyLabels === 'object') {
    const labels = legacyLabels as Record<string, unknown>;
    for (const name of DEFAULT_HIGHLIGHT_COLORS) {
      const value = labels[name];
      if (typeof value === 'string' && value.trim() && !read.defaultHighlightLabels[name]) {
        read.defaultHighlightLabels[name] = value.trim();
      }
    }
    for (const entry of userColors) {
      if (entry.label) continue;
      const value = labels[entry.hex];
      if (typeof value === 'string' && value.trim()) {
        entry.label = value.trim();
      }
    }
    delete (read as unknown as { highlightColorLabels?: unknown }).highlightColorLabels;
  }

  read.userHighlightColors = userColors;
}

/**
 * `librarySortBy2` was renamed to `libraryThenSortBy` (#5119). Carry a stored
 * pre-rename pick over so users keep their "Then by" sort, then drop the legacy
 * key so a later explicit `'none'` isn't resurrected on the next load.
 */
export function migrateLibraryThenSort(settings: SystemSettings): void {
  const legacy = settings as unknown as { librarySortBy2?: LibrarySecondarySortByType };
  if (!legacy.librarySortBy2) return;
  if (settings.libraryThenSortBy === 'none') {
    settings.libraryThenSortBy = legacy.librarySortBy2;
  }
  delete legacy.librarySortBy2;
}

export async function loadSettings(ctx: Context): Promise<SystemSettings> {
  const voiceSystemDefaults: Partial<SystemSettings> = isVoiceAppLocal()
    ? {
        autoCheckUpdates: false,
        openBookInNewWindow: false,
        autoImportBooksOnOpen: true,
        voiceUiProfileVersion: VOICE_UI_PROFILE_VERSION,
      }
    : {};
  const voiceReadDefaults: Partial<ReadSettings> = isVoiceAppLocal()
    ? { isSideBarPinned: false }
    : {};
  const defaultSettings: SystemSettings = {
    ...DEFAULT_SYSTEM_SETTINGS,
    ...(ctx.isMobile ? DEFAULT_MOBILE_SYSTEM_SETTINGS : {}),
    ...voiceSystemDefaults,
    version: SYSTEM_SETTINGS_VERSION,
    localBooksDir: await ctx.fs.getPrefix('Books'),
    koreaderSyncDeviceId: uuidv4(),
    globalReadSettings: {
      ...DEFAULT_READSETTINGS,
      ...(ctx.isMobile ? DEFAULT_MOBILE_READSETTINGS : {}),
      ...voiceReadDefaults,
    },
    globalViewSettings: getDefaultViewSettings(ctx),
  } as SystemSettings;

  // Read back this window's own saves, including any started during the read:
  // a window re-reads settings.json when another window saves (#8532), and
  // must not drop its own change from memory.
  let settings: SystemSettings;
  let saves: number;
  do {
    saves = saveCount;
    await settingsWrites.catch(() => {});
    settings = await safeLoadJSON<SystemSettings>(
      ctx.fs,
      SETTINGS_FILENAME,
      'Settings',
      defaultSettings,
    );
  } while (saves !== saveCount);

  // Inspect raw on-disk viewSettings and profile version before spreading defaults
  // so migration distinguishes fresh installs and user customizations from pre-v3 files.
  const hasSavedSettings = settings !== defaultSettings;
  const savedVoiceUiProfileVersion = hasSavedSettings
    ? (settings.voiceUiProfileVersion ?? 0)
    : VOICE_UI_PROFILE_VERSION;
  const rawSavedViewSettings: Partial<ViewSettings> | undefined =
    hasSavedSettings && settings.globalViewSettings
      ? { ...settings.globalViewSettings }
      : undefined;

  const version = settings.version ?? 0;
  if (ctx.isAppDataSandbox || version < SYSTEM_SETTINGS_VERSION) {
    settings.version = SYSTEM_SETTINGS_VERSION;
  }
  settings = {
    ...DEFAULT_SYSTEM_SETTINGS,
    ...(ctx.isMobile ? DEFAULT_MOBILE_SYSTEM_SETTINGS : {}),
    ...voiceSystemDefaults,
    ...settings,
  };
  settings.globalReadSettings = {
    ...DEFAULT_READSETTINGS,
    ...(ctx.isMobile ? DEFAULT_MOBILE_READSETTINGS : {}),
    ...voiceReadDefaults,
    ...settings.globalReadSettings,
  };
  migrateHighlightColorPrefs(settings.globalReadSettings);
  settings.globalViewSettings = {
    ...getDefaultViewSettings(ctx),
    ...settings.globalViewSettings,
  };
  let upgradedVoiceProfile = false;
  if (
    isVoiceAppLocal() &&
    hasSavedSettings &&
    savedVoiceUiProfileVersion < VOICE_UI_PROFILE_VERSION
  ) {
    if (ctx.isMobile) {
      upgradeVoiceMobileDefaults(settings, rawSavedViewSettings);
    } else if (savedVoiceUiProfileVersion < 3) {
      upgradeVoicePhase3Defaults(settings, rawSavedViewSettings);
    }
    settings.voiceUiProfileVersion = VOICE_UI_PROFILE_VERSION;
    upgradedVoiceProfile = true;
  }
  settings.aiSettings = {
    ...DEFAULT_AI_SETTINGS,
    ...settings.aiSettings,
  };

  // No await from the re-read to the return, so no save can start unseen.
  settings.localBooksDir = defaultSettings.localBooksDir;

  // Coerce stale `'wikipedia'` quick-action to `'dictionary'`. The Wikipedia
  // annotation tool was removed; Wikipedia is now reachable as a tab inside
  // the unified dictionary popup. Without this guard, users who had set the
  // quick action to wikipedia would get a no-op.
  if ((settings.globalViewSettings.annotationQuickAction as string) === 'wikipedia') {
    settings.globalViewSettings.annotationQuickAction = 'dictionary';
  }

  migrateLibraryThenSort(settings);
  // Recover this account's durable edits offline without refreshing its token.
  // Other accounts' edits stay in the journal until their owner signs in.
  const user = JSON.parse(localStorage.getItem('user') || '{}') as { id?: string };
  for (const row of readPendingBookshelves()) {
    if (row.user_id && row.user_id !== user.id) continue;
    settings.bookshelves = mergeBookshelfStates(settings.bookshelves, {
      rows: { [row.replica_id]: row },
    });
  }

  if (settings.bookshelves) settings.bookshelves = mergeBookshelfStates(settings.bookshelves);

  let needsSave =
    upgradedVoiceProfile ||
    !settings.kosync.deviceId ||
    !settings.bookorbit.deviceId ||
    !settings.replicaDeviceId;
  if (needsSave) {
    // A fresh install still shares the nested defaults.
    settings.kosync = { ...settings.kosync, deviceId: settings.kosync.deviceId || uuidv4() };
    settings.bookorbit = {
      ...settings.bookorbit,
      deviceId: settings.bookorbit.deviceId || uuidv4(),
    };
    settings.replicaDeviceId ||= uuidv4();
  }

  if (
    seedVoiceCustomTTSPresets(settings, { isMobile: ctx.isMobile, isAndroidApp: ctx.isAndroidApp })
  ) {
    needsSave = true;
  }

  // Persist fresh IDs before the iOS keychain check can yield to another load.
  if (ctx.isIOSApp) {
    if (needsSave) await saveSettings(ctx.fs, settings);
    needsSave = await ensureDeviceIdentity(settings);
  }
  if (migrateBookshelfSettings(settings) || needsSave) await saveSettings(ctx.fs, settings);

  return settings;
}

let settingsWrites: Promise<void> = Promise.resolve();
/**
 * The newest queued settings, or null once it is safely on disk. Saves run on
 * hot paths (every view-setting slider step) and each one reads settings.json
 * back to merge `bookshelves`, so a burst would otherwise do one read+write per
 * step. Only the newest object needs writing; the earlier callers still await a
 * link that resolves after a write carrying their data or newer, and reject with
 * it when it fails — the stamp is only dropped once the write succeeds, so the
 * next link retries instead of reporting a silent success.
 *
 * The stamp is dropped only when no save arrived during the write: callers such
 * as saveSysSettings change the store's object in place and save it again, so
 * the same object can carry changes the in-flight write never serialized.
 */
const SETTINGS_SAVE_LOCK_NAME = 'readest-settings-save';

async function withCrossWindowSettingsLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (locks && typeof locks.request === 'function') {
    return locks.request(SETTINGS_SAVE_LOCK_NAME, () => fn());
  }
  return fn();
}

let pendingSettings: SystemSettings | null = null;
let saveCount = 0;
export async function saveSettings(fs: FileSystem, settings: SystemSettings): Promise<void> {
  pendingSettings = settings;
  saveCount++;
  const write = async () => {
    await withCrossWindowSettingsLock(async () => {
      const next = pendingSettings;
      if (!next) return;
      const writing = saveCount;
      const disk = await safeLoadJSON<Partial<SystemSettings>>(
        fs,
        SETTINGS_FILENAME,
        'Settings',
        {},
      );
      const mergedCustomTTS = mergeCustomTTSState(disk, next);
      const hasCustomTTS = Object.keys(mergedCustomTTS).length > 0;
      const merged: SystemSettings =
        next.bookshelves || disk.bookshelves || hasCustomTTS
          ? {
              ...next,
              ...(next.bookshelves || disk.bookshelves
                ? { bookshelves: mergeBookshelfStates(disk.bookshelves, next.bookshelves) }
                : {}),
              ...mergedCustomTTS,
            }
          : next;
      await safeSaveJSON(fs, SETTINGS_FILENAME, 'Settings', merged);
      if (saveCount === writing) pendingSettings = null;
    });
  };
  settingsWrites = settingsWrites.catch(() => {}).then(write);
  await settingsWrites;
}
