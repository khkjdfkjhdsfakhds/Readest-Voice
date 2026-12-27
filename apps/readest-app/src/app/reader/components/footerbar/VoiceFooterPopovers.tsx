import clsx from 'clsx';
import React, { useEffect, useMemo, useState } from 'react';
import { PiGear, PiMoon, PiSun } from 'react-icons/pi';
import { RiRestartLine } from 'react-icons/ri';
import {
  TbLayoutColumns,
  TbCarouselVertical,
  TbColumns1,
  TbColumns2,
  TbSunMoon,
} from 'react-icons/tb';
import { useBookViewState } from '@/app/reader/hooks/useBookViewState';
import { applyPageTurnAttributes } from '@/app/reader/hooks/useCapturedTurn';
import { useEnv } from '@/context/EnvContext';
import { saveViewSettings, saveViewSettingsPatch } from '@/helpers/settings';
import { getCurrentRendererLayout } from '@/hooks/useDuoPose';
import { useTranslation } from '@/hooks/useTranslation';
import {
  getVoiceDefaultTypographyPatch,
  getVoiceMobileTypographyPatch,
} from '@/services/settingsService';
import { useBookDataStore } from '@/store/bookDataStore';
import { useReaderProgressStore } from '@/store/readerProgressStore';
import { useReaderStore } from '@/store/readerStore';
import { useSettingsStore } from '@/store/settingsStore';
import { useThemeStore } from '@/store/themeStore';
import { customThemeToTheme, themes, type ThemeMode } from '@/styles/themes';
import type { PageTurnStyle, ViewSettings } from '@/types/book';
import { stubTranslation as _ } from '@/utils/misc';
import { getStyles } from '@/utils/style';
import { getTabletPageMode, usesTabletLayout } from '@/utils/tabletLayout';
import { isVoiceAndroidTablet } from '@/utils/voiceTablet';
import { getScrollGapAttr } from '@/utils/webtoon';
import { ANDROID_BOTTOM_INSET } from './utils';

interface VoiceFooterPopoversProps {
  bookKey: string;
  actionTab: string;
  onDismissHud: () => void;
}

const FONT_SIZE_MIN = 10;
const FONT_SIZE_MAX = 28;
const LINE_HEIGHT_PRESETS = [1.5, 1.85, 2.1] as const;
const MARGIN_PRESETS = [
  { id: 'compact', labelKey: _('Compact'), px: 32 },
  { id: 'comfortable', labelKey: _('Comfortable'), px: 64 },
  { id: 'wide', labelKey: _('Wide'), px: 88 },
] as const;

const MOBILE_MARGIN_PRESETS = [
  { id: 'compact', labelKey: _('Compact'), px: 12 },
  { id: 'comfortable', labelKey: _('Comfortable'), px: 18 },
  { id: 'wide', labelKey: _('Wide'), px: 28 },
] as const;

const CJK_FONT_PRESETS = [
  { id: 'PingFang SC', labelKey: _('PingFang SC'), category: 'Sans-serif' as const },
  { id: 'Songti SC', labelKey: _('Songti SC'), category: 'Serif' as const },
  { id: 'Kaiti SC', labelKey: _('Kaiti SC'), category: 'Serif' as const },
  { id: 'Yuanti SC', labelKey: _('Yuanti SC'), category: 'Sans-serif' as const },
  { id: 'Heiti SC', labelKey: _('Heiti SC'), category: 'Sans-serif' as const },
] as const;

const MOBILE_CJK_FONT_PRESETS = [
  { id: 'sans-serif', labelKey: _('System Heiti'), category: 'Sans-serif' as const },
  { id: 'MiSans L3', labelKey: _('MiSans L3'), category: 'Sans-serif' as const },
  { id: 'Source Han Serif CN', labelKey: _('Source Han Serif CN'), category: 'Serif' as const },
  { id: 'LXGW WenKai GB Screen', labelKey: _('LXGW WenKai GB Screen'), category: 'Serif' as const },
  { id: 'Kaiti', labelKey: _('Kaiti'), category: 'Serif' as const },
] as const;

const PAGE_TURN_STYLES: ReadonlyArray<{ value: PageTurnStyle; labelKey: string }> = [
  { value: 'slide', labelKey: _('Slide') },
  { value: 'curl', labelKey: _('Page Curl') },
  { value: 'flip', labelKey: _('Page Flip') },
  { value: 'push', labelKey: _('Push') },
];

type ClickZoneMode = 'edge' | 'menu' | 'wide';

const CLICK_ZONE_OPTIONS: ReadonlyArray<{
  id: ClickZoneMode;
  labelKey: string;
  noteKey: string;
}> = [
  {
    id: 'edge',
    labelKey: _('Edge Only'),
    noteKey: _('Click outer edges to turn pages; click the middle to toggle the menu.'),
  },
  {
    id: 'menu',
    labelKey: _('Menu Only'),
    noteKey: _('Click anywhere on the page only to toggle the menu.'),
  },
  {
    id: 'wide',
    labelKey: _('Wide Area'),
    noteKey: _('Click left or right sides to turn pages; click the center to toggle the menu.'),
  },
];

const popoverButtonClass = (active: boolean) =>
  active
    ? 'border-primary bg-primary/12 text-primary eink-inverted'
    : 'border-base-content/10 bg-base-200/60 text-base-content/80 hover:bg-base-200 eink-bordered';

const FontPopoverContent: React.FC<{
  bookKey: string;
  viewSettings: ViewSettings | null;
  onDismissHud: () => void;
}> = ({ bookKey, viewSettings, onDismissHud }) => {
  const _ = useTranslation();
  const { envConfig, appService } = useEnv();
  const isMobile = !!appService?.isMobile;
  const setSettingsDialogBookKey = useSettingsStore((s) => s.setSettingsDialogBookKey);
  const setSettingsDialogOpen = useSettingsStore((s) => s.setSettingsDialogOpen);
  const setRequestedPanel = useSettingsStore((s) => s.setRequestedPanel);

  const fontSize = viewSettings?.defaultFontSize ?? (isMobile ? 15 : 17);
  const lineHeight = viewSettings?.lineHeight ?? 1.85;
  const outerMargin =
    viewSettings?.compactMarginLeftPx ?? viewSettings?.marginLeftPx ?? (isMobile ? 18 : 64);
  const getView = useReaderStore((s) => s.getView);
  const multiPane = useReaderStore((s) => s.bookKeys?.length > 1);
  const fixed = useBookDataStore((s) => s.getBookData(bookKey)?.isFixedLayout);
  const tablet = usesTabletLayout(viewSettings, {
    tablet: isVoiceAndroidTablet(),
    multiPane,
    fixed,
  });
  // A relocation publishes the actual column count after rotation or a split.
  const columns = useReaderProgressStore(() =>
    tablet ? (getView(bookKey)?.renderer?.columnCount ?? 1) : (viewSettings?.maxColumnCount ?? 2),
  );
  const columnGapMin = tablet ? 24 : 32;
  const columnGap = viewSettings?.columnGapPx ?? (tablet ? 24 : 72);
  const paragraphMargin = viewSettings?.paragraphMargin ?? 0.85;
  const showDualColumnGutter = columns > 1 && !viewSettings?.scrolled;
  const fontPresets = isMobile ? MOBILE_CJK_FONT_PRESETS : CJK_FONT_PRESETS;
  const marginPresets = isMobile ? MOBILE_MARGIN_PRESETS : MARGIN_PRESETS;
  const marginMin = isMobile ? 8 : 24;
  const marginMax = isMobile ? 48 : 96;
  const marginStep = isMobile ? 2 : 4;

  const activeFontId = !viewSettings?.overrideFont
    ? 'bookDefault'
    : viewSettings.defaultFont?.toLowerCase() === 'serif'
      ? viewSettings.serifFont || viewSettings.defaultCJKFont
      : viewSettings.sansSerifFont || viewSettings.defaultCJKFont;

  const handleFontSizeChange = (next: number) => {
    const clamped = Math.max(FONT_SIZE_MIN, Math.min(FONT_SIZE_MAX, Math.round(next)));
    void saveViewSettings(envConfig, bookKey, 'defaultFontSize', clamped);
  };

  const handleSelectFontPreset = (fontId: string, category: 'Sans-serif' | 'Serif') => {
    void saveViewSettingsPatch(envConfig, bookKey, {
      overrideFont: true,
      defaultCJKFont: fontId,
      defaultFont: category,
      ...(category === 'Serif' ? { serifFont: fontId } : { sansSerifFont: fontId }),
    });
  };

  const handleLineHeightChange = (next: number) => {
    const rounded = Math.round(Math.max(1.2, Math.min(2.4, next)) * 100) / 100;
    void saveViewSettingsPatch(envConfig, bookKey, {
      lineHeight: rounded,
      ...(viewSettings?.useBookLayout ? { useBookLayout: false } : {}),
    });
  };

  const handleOuterMarginChange = (px: number) => {
    const clamped = Math.max(marginMin, Math.min(marginMax, Math.round(px)));
    const gapPercent = isMobile
      ? Math.max(2, Math.min(10, Math.round(clamped / 3.6)))
      : Math.max(6, Math.min(14, Math.round(clamped / 6.4)));
    void saveViewSettingsPatch(
      envConfig,
      bookKey,
      {
        compactMarginLeftPx: clamped,
        compactMarginRightPx: clamped,
        marginLeftPx: clamped,
        marginRightPx: clamped,
        gapPercent,
      },
      false,
      false,
    );
  };

  const handleColumnGapChange = (px: number) => {
    const clamped = Math.max(columnGapMin, Math.min(112, Math.round(px)));
    void saveViewSettings(envConfig, bookKey, 'columnGapPx', clamped, false, false);
  };

  const handleParagraphMarginChange = (val: number) => {
    const rounded = Math.round(Math.max(0.4, Math.min(1.6, val)) * 100) / 100;
    void saveViewSettingsPatch(envConfig, bookKey, {
      paragraphMargin: rounded,
      ...(viewSettings?.useBookLayout ? { useBookLayout: false } : {}),
    });
  };

  const handleRestoreDefaults = () => {
    void saveViewSettingsPatch(envConfig, bookKey, {
      ...(isMobile ? getVoiceMobileTypographyPatch() : getVoiceDefaultTypographyPatch()),
      useBookLayout: false,
    });
  };

  const handleOpenMoreFontSettings = () => {
    onDismissHud();
    setRequestedPanel?.('Font');
    setSettingsDialogBookKey(bookKey);
    setSettingsDialogOpen(true);
  };

  return (
    <div className='flex flex-col gap-3.5 text-xs'>
      {/* Font size */}
      <div className='flex flex-col gap-1.5'>
        <div className='flex items-center justify-between'>
          <span className='font-medium text-base-content/80'>{_('Font Size')}</span>
          <span className='font-semibold tabular-nums text-base-content'>{fontSize}px</span>
        </div>
        <div className='flex items-center gap-2'>
          <button
            type='button'
            aria-label={_('Decrease Font Size')}
            disabled={fontSize <= FONT_SIZE_MIN}
            onClick={() => handleFontSizeChange(fontSize - 1)}
            className='btn btn-ghost btn-xs eink-bordered h-7 min-h-7 rounded-lg border border-base-content/15 px-2.5 font-semibold disabled:opacity-35'
          >
            A-
          </button>
          <input
            type='range'
            min={FONT_SIZE_MIN}
            max={FONT_SIZE_MAX}
            step={1}
            aria-label={_('Font Size')}
            value={fontSize}
            onChange={(e) => handleFontSizeChange(parseInt(e.target.value, 10))}
            className='range range-xs text-primary min-w-0 flex-1 cursor-pointer accent-current'
          />
          <button
            type='button'
            aria-label={_('Increase Font Size')}
            disabled={fontSize >= FONT_SIZE_MAX}
            onClick={() => handleFontSizeChange(fontSize + 1)}
            className='btn btn-ghost btn-xs eink-bordered h-7 min-h-7 rounded-lg border border-base-content/15 px-2.5 font-semibold disabled:opacity-35'
          >
            A+
          </button>
        </div>
      </div>

      {/* CJK Font presets */}
      <div className='flex flex-col gap-1.5'>
        <span className='font-medium text-base-content/80'>{_('Fonts')}</span>
        <div className='grid grid-cols-3 gap-1.5'>
          {fontPresets.map(({ id, labelKey, category }) => {
            const active = activeFontId === id;
            return (
              <button
                key={id}
                type='button'
                aria-pressed={active}
                onClick={() => handleSelectFontPreset(id, category)}
                className={clsx(
                  'rounded-xl border px-2.5 py-1.5 text-center font-medium transition-colors',
                  popoverButtonClass(active),
                )}
              >
                {_(labelKey)}
              </button>
            );
          })}
          <button
            type='button'
            aria-pressed={activeFontId === 'bookDefault'}
            onClick={() => void saveViewSettings(envConfig, bookKey, 'overrideFont', false)}
            className={clsx(
              'rounded-xl border px-2.5 py-1.5 text-center font-medium transition-colors',
              popoverButtonClass(activeFontId === 'bookDefault'),
            )}
          >
            {_('Book Default')}
          </button>
        </div>
      </div>

      {/* Line spacing */}
      <div className='flex flex-col gap-1.5'>
        <div className='flex items-center justify-between'>
          <span className='font-medium text-base-content/80'>{_('Line Spacing')}</span>
          <span className='font-medium tabular-nums text-base-content/70'>
            {Number(lineHeight.toFixed(2))}
          </span>
        </div>
        <div className='flex items-center gap-2'>
          <div className='flex shrink-0 items-center gap-1'>
            {LINE_HEIGHT_PRESETS.map((preset) => {
              const active = Math.abs(lineHeight - preset) < 0.01;
              return (
                <button
                  key={preset}
                  type='button'
                  aria-pressed={active}
                  onClick={() => handleLineHeightChange(preset)}
                  className={clsx(
                    'rounded-lg border px-2 py-1 text-[11px] font-medium tabular-nums transition-colors',
                    popoverButtonClass(active),
                  )}
                >
                  {preset}
                </button>
              );
            })}
          </div>
          <input
            type='range'
            min={1.2}
            max={2.4}
            step={0.05}
            aria-label={_('Line Spacing')}
            value={lineHeight}
            onChange={(e) => handleLineHeightChange(parseFloat(e.target.value))}
            className='range range-xs text-primary min-w-0 flex-1 cursor-pointer accent-current'
          />
        </div>
      </div>

      {/* Outer margin */}
      <div className='flex flex-col gap-1.5'>
        <div className='flex items-center justify-between'>
          <span className='font-medium text-base-content/80'>{_('Outer Margin')}</span>
          <span className='font-medium tabular-nums text-base-content/70'>{outerMargin}px</span>
        </div>
        <div className='flex items-center gap-2'>
          <div className='flex shrink-0 items-center gap-1'>
            {marginPresets.map(({ id, labelKey, px }) => {
              const active = outerMargin === px;
              return (
                <button
                  key={id}
                  type='button'
                  aria-pressed={active}
                  onClick={() => handleOuterMarginChange(px)}
                  className={clsx(
                    'rounded-lg border px-2 py-1 text-[11px] font-medium transition-colors',
                    popoverButtonClass(active),
                  )}
                >
                  {_(labelKey)}
                </button>
              );
            })}
          </div>
          <input
            type='range'
            min={marginMin}
            max={marginMax}
            step={marginStep}
            aria-label={_('Outer Margin')}
            value={outerMargin}
            onChange={(e) => handleOuterMarginChange(parseInt(e.target.value, 10))}
            className='range range-xs text-primary min-w-0 flex-1 cursor-pointer accent-current'
          />
        </div>
      </div>

      {/* Dual-column gutter */}
      {showDualColumnGutter && (
        <div className='flex items-center gap-3'>
          <span className='w-20 shrink-0 font-medium text-base-content/80'>
            {_('Column Spacing')}
          </span>
          <input
            type='range'
            min={columnGapMin}
            max={112}
            step={4}
            aria-label={_('Column Spacing')}
            value={columnGap}
            onChange={(e) => handleColumnGapChange(parseInt(e.target.value, 10))}
            className='range range-xs text-primary min-w-0 flex-1 cursor-pointer accent-current'
          />
          <span className='w-11 shrink-0 text-end font-medium tabular-nums text-base-content/70'>
            {columnGap}px
          </span>
        </div>
      )}

      {/* Paragraph spacing */}
      <div className='flex items-center gap-3'>
        <span className='w-20 shrink-0 font-medium text-base-content/80'>
          {_('Paragraph Spacing')}
        </span>
        <input
          type='range'
          min={0.4}
          max={1.6}
          step={0.05}
          aria-label={_('Paragraph Spacing')}
          value={paragraphMargin}
          onChange={(e) => handleParagraphMarginChange(parseFloat(e.target.value))}
          className='range range-xs text-primary min-w-0 flex-1 cursor-pointer accent-current'
        />
        <span className='w-11 shrink-0 text-end font-medium tabular-nums text-base-content/70'>
          {Number(paragraphMargin.toFixed(2))}em
        </span>
      </div>

      {/* Footer actions */}
      <div className='flex items-center justify-between border-t border-base-content/10 pt-2.5'>
        <button
          type='button'
          onClick={handleRestoreDefaults}
          className='btn btn-ghost btn-xs h-7 min-h-7 gap-1 px-2 font-normal text-base-content/75 hover:text-base-content'
        >
          <RiRestartLine className='h-3.5 w-3.5' />
          {_('Restore Default Typography')}
        </button>
        <button
          type='button'
          onClick={handleOpenMoreFontSettings}
          className='btn btn-ghost btn-xs h-7 min-h-7 gap-1 px-2 font-normal text-base-content/75 hover:text-base-content'
        >
          <PiGear className='h-3.5 w-3.5' />
          {_('More Font Settings')}
        </button>
      </div>
    </div>
  );
};

const ThemePopoverContent: React.FC = () => {
  const _ = useTranslation();
  const { settings } = useSettingsStore();
  const { themeMode, themeColor, isDarkMode, setThemeMode, setThemeColor } = useThemeStore();

  const customThemes = settings.globalReadSettings?.customThemes;
  const allThemes = useMemo(
    () => themes.concat((customThemes ?? []).map(customThemeToTheme)),
    [customThemes],
  );

  const modes: ReadonlyArray<{ mode: ThemeMode; label: string; icon: React.ReactNode }> = [
    { mode: 'light', label: _('Light'), icon: <PiSun className='h-3.5 w-3.5' /> },
    { mode: 'dark', label: _('Dark'), icon: <PiMoon className='h-3.5 w-3.5' /> },
    { mode: 'auto', label: _('Auto'), icon: <TbSunMoon className='h-3.5 w-3.5' /> },
  ];

  return (
    <div className='flex flex-col gap-3.5 text-xs'>
      <div className='flex items-center justify-between gap-3'>
        <span className='font-medium text-base-content/80'>{_('Theme Mode')}</span>
        <div
          role='radiogroup'
          aria-label={_('Theme Mode')}
          className='bg-base-200/80 eink-bordered inline-flex items-center rounded-xl p-0.5'
        >
          {modes.map(({ mode, label, icon }) => {
            const active = themeMode === mode;
            return (
              <button
                key={mode}
                type='button'
                role='radio'
                aria-checked={active}
                aria-label={label}
                onClick={() => setThemeMode(mode)}
                className={clsx(
                  'inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-medium transition-colors',
                  active
                    ? 'bg-base-100 text-base-content eink-inverted shadow-xs'
                    : 'text-base-content/65 hover:text-base-content',
                )}
              >
                {icon}
                <span>{label}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className='flex flex-col gap-2'>
        <span className='font-medium text-base-content/80'>{_('Theme Color')}</span>
        <div role='radiogroup' aria-label={_('Theme Color')} className='grid grid-cols-4 gap-2'>
          {allThemes.map(({ name, label, colors }) => {
            const active = themeColor === name;
            const palette = isDarkMode ? colors.dark : colors.light;
            const translatedLabel = _(label);
            return (
              <button
                key={name}
                type='button'
                role='radio'
                aria-checked={active}
                aria-label={translatedLabel}
                onClick={() => setThemeColor(name)}
                className={clsx(
                  'flex flex-col items-center justify-center gap-0.5 rounded-xl px-2 py-2 transition-all',
                  active
                    ? 'ring-2 ring-primary ring-offset-2 ring-offset-base-100 eink-inverted'
                    : 'eink-bordered border border-base-content/15 hover:opacity-90',
                )}
                style={{
                  backgroundColor: palette['base-100'],
                  color: palette['base-content'],
                }}
              >
                <span className='text-sm font-bold leading-none'>Aa</span>
                <span className='max-w-full truncate text-[11px] font-medium'>
                  {translatedLabel}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
};

const PageTurnPopoverContent: React.FC<{
  bookKey: string;
  viewSettings: ViewSettings | null;
}> = ({ bookKey, viewSettings }) => {
  const _ = useTranslation();
  const { envConfig, appService } = useEnv();
  const bookKeys = useReaderStore((s) => s.bookKeys);
  const getView = useReaderStore((s) => s.getView);
  const getViewSettings = useReaderStore((s) => s.getViewSettings);
  const getBookData = useBookDataStore((s) => s.getBookData);

  const isScrolled = !!viewSettings?.scrolled;
  const isFixedLayout = !!getBookData(bookKey)?.isFixedLayout;
  const maxColumnCount = viewSettings?.maxColumnCount ?? 2;
  const spreadMode = viewSettings?.spreadMode ?? 'auto';
  const tablet = usesTabletLayout(viewSettings, {
    tablet: isVoiceAndroidTablet(),
    fixed: isFixedLayout,
    multiPane: bookKeys?.length > 1,
  });
  const activeLayoutMode = isScrolled
    ? 'scroll'
    : tablet && viewSettings
      ? getTabletPageMode(viewSettings)
      : isFixedLayout
        ? spreadMode === 'none'
          ? 'single'
          : 'two'
        : maxColumnCount === 1
          ? 'single'
          : 'two';
  const isEink = !!viewSettings?.isEink;
  const animated = !!viewSettings?.animated;
  const pageTurnStyle: PageTurnStyle = viewSettings?.pageTurnStyle || 'push';

  const activeClickZone: ClickZoneMode = viewSettings?.disableClick
    ? 'menu'
    : (viewSettings?.clickTurnZone ?? 'wide') === 'edge'
      ? 'edge'
      : 'wide';

  const getTargetPaneKeys = () => {
    const isSettingsGlobal = viewSettings?.isGlobal ?? true;
    return isSettingsGlobal
      ? bookKeys.includes(bookKey)
        ? bookKeys
        : [...bookKeys, bookKey]
      : [bookKey];
  };

  const syncTargetPanes = (
    syncPane: (
      targetView: NonNullable<ReturnType<typeof getView>>,
      freshSettings: ViewSettings,
      targetIsFixedLayout: boolean,
      targetKey: string,
    ) => void,
  ) => {
    for (const targetKey of getTargetPaneKeys()) {
      const targetView = getView(targetKey);
      const freshSettings = getViewSettings(targetKey);
      if (!targetView || !freshSettings) continue;
      const targetIsFixedLayout = !!getBookData(targetKey)?.isFixedLayout;
      syncPane(targetView, freshSettings, targetIsFixedLayout, targetKey);
    }
  };

  const handleLayoutChange = (mode: 'auto' | 'two' | 'single' | 'scroll') => {
    const nextScrolled = mode === 'scroll';
    const targetKeys = getTargetPaneKeys();
    const anyFixedLayout = targetKeys.some((key) => !!getBookData(key)?.isFixedLayout);
    const webtoonByKey = new Map(
      targetKeys.map((key) => [key, !!getViewSettings(key)?.webtoonMode]),
    );
    const anyTargetWebtoon = Array.from(webtoonByKey.values()).some(Boolean);
    const patch: Partial<ViewSettings> = nextScrolled
      ? { scrolled: true, scrolledDirection: 'vertical' }
      : {
          scrolled: false,
          ...(tablet ? { tabletPageMode: mode } : { maxColumnCount: mode === 'single' ? 1 : 2 }),
          ...(anyFixedLayout ? { spreadMode: mode === 'single' ? 'none' : 'auto' } : {}),
          ...(anyTargetWebtoon ? { webtoonMode: false } : {}),
        };
    const savePromise = saveViewSettingsPatch(envConfig, bookKey, patch, false, false);
    syncTargetPanes((targetView, freshSettings, targetIsFixedLayout, targetKey) => {
      const layout = getCurrentRendererLayout(freshSettings, targetView, {
        multiPane: bookKeys.length > 1,
        fixed: targetIsFixedLayout,
      });
      targetView.renderer.setAttribute('flow', nextScrolled ? 'scrolled' : 'paginated');
      if (!targetIsFixedLayout && (tablet || !nextScrolled)) {
        targetView.renderer.setAttribute('max-column-count', String(layout.maxColumnCount));
      }
      if (nextScrolled) {
        targetView.renderer.setAttribute('scroll-direction', 'vertical');
      } else {
        if (targetIsFixedLayout) {
          targetView.renderer.setAttribute('spread', layout.spreadMode);
        }
        if (webtoonByKey.get(targetKey)) {
          targetView.renderer.setAttribute('scroll-gap', getScrollGapAttr(false));
        }
      }
      const nextInlineSize = layout.maxInlineSize;
      targetView.renderer.setAttribute('max-inline-size', `${nextInlineSize}px`);
      targetView.renderer.setStyles?.(getStyles(freshSettings));
      applyPageTurnAttributes(targetView, freshSettings, targetIsFixedLayout);
    });
    void savePromise;
  };

  const handleToggleAnimated = () => {
    if (isEink) return;
    const nextAnimated = !animated;
    const savePromise = saveViewSettings(
      envConfig,
      bookKey,
      'animated',
      nextAnimated,
      false,
      false,
    );
    syncTargetPanes((targetView, freshSettings, targetIsFixedLayout) => {
      if (typeof targetView.renderer.toggleAttribute === 'function') {
        targetView.renderer.toggleAttribute('animated', nextAnimated);
      } else if (nextAnimated) {
        targetView.renderer.setAttribute('animated', '');
      } else {
        targetView.renderer.removeAttribute('animated');
      }
      applyPageTurnAttributes(targetView, freshSettings, targetIsFixedLayout);
    });
    void savePromise;
  };

  const handleSelectPageTurnStyle = (style: PageTurnStyle) => {
    const savePromise = saveViewSettings(envConfig, bookKey, 'pageTurnStyle', style, false, false);
    syncTargetPanes((targetView, freshSettings, targetIsFixedLayout) => {
      applyPageTurnAttributes(targetView, freshSettings, targetIsFixedLayout);
    });
    void savePromise;
  };

  const handleSelectClickZone = (zone: ClickZoneMode) => {
    const patch: Partial<ViewSettings> =
      zone === 'menu'
        ? { disableClick: true }
        : { disableClick: false, clickTurnZone: zone === 'edge' ? 'edge' : 'wide' };
    void saveViewSettingsPatch(envConfig, bookKey, patch, false, false);
  };

  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1024,
  );
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const isNarrowMobilePortrait = !!appService?.isMobile && viewportWidth < 600;
  const layoutOptions = [
    ...(tablet
      ? [{ id: 'auto' as const, label: _('Auto'), icon: <TbLayoutColumns className='h-4 w-4' /> }]
      : []),
    ...(tablet || !isNarrowMobilePortrait
      ? [{ id: 'two' as const, label: _('Two Columns'), icon: <TbColumns2 className='h-4 w-4' /> }]
      : []),
    { id: 'single' as const, label: _('Single Column'), icon: <TbColumns1 className='h-4 w-4' /> },
    {
      id: 'scroll' as const,
      label: _('Vertical Scroll'),
      icon: <TbCarouselVertical className='h-4 w-4' />,
    },
  ];

  const activeZoneMeta =
    CLICK_ZONE_OPTIONS.find((item) => item.id === activeClickZone) ?? CLICK_ZONE_OPTIONS[0]!;

  return (
    <div className='flex flex-col gap-3.5 text-xs'>
      {/* Reading layout */}
      <div className='flex flex-col gap-1.5'>
        <span className='font-medium text-base-content/80'>{_('Reading Layout')}</span>
        <div
          role='radiogroup'
          aria-label={_('Reading Layout')}
          className={clsx(
            'grid gap-1.5',
            tablet
              ? viewportWidth < 600
                ? 'grid-cols-2'
                : 'grid-cols-4'
              : isNarrowMobilePortrait
                ? 'grid-cols-2'
                : 'grid-cols-3',
          )}
        >
          {layoutOptions.map(({ id, label, icon }) => {
            const active = activeLayoutMode === id;
            return (
              <button
                key={id}
                type='button'
                role='radio'
                aria-checked={active}
                aria-label={label}
                onClick={() => handleLayoutChange(id)}
                className={clsx(
                  'flex items-center justify-center gap-1.5 rounded-xl border px-2.5 py-2 font-medium transition-colors',
                  popoverButtonClass(active),
                )}
              >
                {icon}
                <span>{label}</span>
              </button>
            );
          })}
        </div>
        {tablet && (
          <span className='text-base-content/60'>
            {_(
              'Auto uses two columns in landscape and one in portrait. Narrow windows always use one column.',
            )}
          </span>
        )}
      </div>

      {/* Page-turn animation */}
      {!isScrolled && (
        <div className='flex flex-col gap-2 border-t border-base-content/10 pt-3'>
          <div className='flex items-center justify-between'>
            <span className='font-medium text-base-content/80'>{_('Page Turn Animation')}</span>
            <input
              type='checkbox'
              role='switch'
              aria-label={_('Page Turn Animation')}
              aria-checked={animated && !isEink}
              checked={animated && !isEink}
              disabled={isEink}
              onChange={handleToggleAnimated}
              className='toggle toggle-sm toggle-primary'
            />
          </div>
          <div className='grid grid-cols-4 gap-1.5'>
            {PAGE_TURN_STYLES.map(({ value, labelKey }) => {
              const active = pageTurnStyle === value;
              const disabled = !animated || isEink;
              return (
                <button
                  key={value}
                  type='button'
                  aria-pressed={active}
                  disabled={disabled}
                  onClick={() => handleSelectPageTurnStyle(value)}
                  className={clsx(
                    'rounded-xl border px-2 py-1.5 text-center font-medium transition-colors disabled:opacity-40',
                    popoverButtonClass(active),
                  )}
                >
                  {_(labelKey)}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Click-to-turn zone */}
      <div className='flex flex-col gap-1.5 border-t border-base-content/10 pt-3'>
        <span className='font-medium text-base-content/80'>{_('Click-to-Turn Zone')}</span>
        <div
          role='radiogroup'
          aria-label={_('Click-to-Turn Zone')}
          className='grid grid-cols-3 gap-1.5'
        >
          {CLICK_ZONE_OPTIONS.map(({ id, labelKey }) => {
            const active = activeClickZone === id;
            const label = _(labelKey);
            return (
              <button
                key={id}
                type='button'
                role='radio'
                aria-checked={active}
                aria-label={label}
                onClick={() => handleSelectClickZone(id)}
                className={clsx(
                  'rounded-xl border px-2.5 py-1.5 text-center font-medium transition-colors',
                  popoverButtonClass(active),
                )}
              >
                {label}
              </button>
            );
          })}
        </div>
        <p className='text-[11px] leading-snug text-base-content/60'>{_(activeZoneMeta.noteKey)}</p>
      </div>
    </div>
  );
};

const VoiceFooterPopovers: React.FC<VoiceFooterPopoversProps> = ({
  bookKey,
  actionTab,
  onDismissHud,
}) => {
  const getViewSettings = useReaderStore((s) => s.getViewSettings);
  useBookViewState(bookKey);
  const viewSettings = getViewSettings(bookKey);

  if (actionTab !== 'font' && actionTab !== 'theme' && actionTab !== 'pageTurn') {
    return null;
  }

  return (
    <div
      data-voice-footer-popover={actionTab}
      style={
        isVoiceAndroidTablet()
          ? {
              width: 'min(560px, calc(100% - 1rem))',
              // Keep the dock and system bars reachable even in a short split window.
              maxHeight: `clamp(64px, 100dvh - 160px - env(safe-area-inset-top) - ${ANDROID_BOTTOM_INSET}, min(560px, 68dvh))`,
              overflowY: 'auto',
              overscrollBehaviorY: 'contain',
            }
          : undefined
      }
      className={clsx(
        'pointer-events-auto mb-2.5 w-[min(540px,calc(100%-1rem))] sm:w-[min(540px,calc(100%-2rem))] max-h-[min(64vh,520px)] overflow-y-auto',
        'rounded-2xl border border-base-content/10 shadow-2xl p-3 sm:p-4',
        'not-eink:bg-base-100/95 not-eink:backdrop-blur-md eink:bg-base-100 eink:border-base-content',
      )}
    >
      {actionTab === 'font' && (
        <FontPopoverContent
          bookKey={bookKey}
          viewSettings={viewSettings}
          onDismissHud={onDismissHud}
        />
      )}
      {actionTab === 'theme' && <ThemePopoverContent />}
      {actionTab === 'pageTurn' && (
        <PageTurnPopoverContent bookKey={bookKey} viewSettings={viewSettings} />
      )}
    </div>
  );
};

export default React.memo(VoiceFooterPopovers);
