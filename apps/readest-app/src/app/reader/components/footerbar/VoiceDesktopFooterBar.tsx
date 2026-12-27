import clsx from 'clsx';
import React, { useCallback, useEffect, useRef } from 'react';
import { IoIosList } from 'react-icons/io';
import { MdMoreHoriz, MdOutlineHeadphones } from 'react-icons/md';
import {
  RiArrowGoBackLine,
  RiArrowGoForwardLine,
  RiArrowLeftDoubleLine,
  RiArrowRightDoubleLine,
  RiFontSize,
} from 'react-icons/ri';
import { TbColumns2 } from 'react-icons/tb';
import { VscSymbolColor } from 'react-icons/vsc';
import { useBookViewState } from '@/app/reader/hooks/useBookViewState';
import { useEnv } from '@/context/EnvContext';
import { useTranslation } from '@/hooks/useTranslation';
import { useReaderStore } from '@/store/readerStore';
import { useSettingsStore } from '@/store/settingsStore';
import { useThemeStore } from '@/store/themeStore';
import { eventDispatcher } from '@/utils/event';
import { getHorizontalInsetStyle } from '@/utils/insets';
import { dismissBookHud } from '../../utils/hud';
import PageJumpInput from './PageJumpInput';
import VoiceFooterPopovers from './VoiceFooterPopovers';
import type { FooterBarChildProps } from './types';
import { ANDROID_BOTTOM_INSET, getNavigationIcon } from './utils';

const VoiceDesktopFooterBar: React.FC<FooterBarChildProps> = ({
  bookKey,
  gridInsets,
  actionTab,
  progressValid,
  progressFraction,
  navigationHandlers,
  forceMobileLayout,
  isVisible: isVisibleProp,
  onSetActionTab,
  onCloseHud,
}) => {
  const _ = useTranslation();
  const { appService } = useEnv();
  const hoveredBookKey = useReaderStore((s) => s.hoveredBookKey);
  const setHoveredBookKey = useReaderStore((s) => s.setHoveredBookKey);
  const dismissHud = useReaderStore((s) => s.dismissHud);
  const getView = useReaderStore((s) => s.getView);
  const getViewState = useReaderStore((s) => s.getViewState);
  const getProgress = useReaderStore((s) => s.getProgress);
  const getViewSettings = useReaderStore((s) => s.getViewSettings);
  const hasNavigationButtons = useThemeStore((s) => !!s.navigationBarInsets);
  const setSettingsDialogBookKey = useSettingsStore((s) => s.setSettingsDialogBookKey);
  const setSettingsDialogOpen = useSettingsStore((s) => s.setSettingsDialogOpen);
  const setRequestedPanel = useSettingsStore((s) => s.setRequestedPanel);

  useBookViewState(bookKey);

  const view = getView(bookKey);
  const progress = getProgress(bookKey);
  const viewState = getViewState(bookKey);
  const viewSettings = getViewSettings(bookKey);
  const isVisible = isVisibleProp ?? hoveredBookKey === bookKey;

  const [progressValue, setProgressValue] = React.useState(
    progressValid ? progressFraction * 100 : 0,
  );
  const rangeInputRef = useRef<HTMLInputElement>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isVisible && rangeInputRef.current && document.activeElement === rangeInputRef.current) {
      rangeInputRef.current.blur();
    }
  }, [isVisible]);

  const [shownFraction, setShownFraction] = React.useState<number | null>(null);
  if (progressValid && progressFraction !== shownFraction) {
    setShownFraction(progressFraction);
    setProgressValue(progressFraction * 100);
  }

  const [previewFraction, setPreviewFraction] = React.useState<number | null>(null);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPreviewFraction(null);
  }, [progress]);

  const handleProgressChange = useCallback(
    (value: number) => {
      setProgressValue(value);
      setPreviewFraction(value / 100);
      navigationHandlers.onProgressChange(value);
    },
    [navigationHandlers],
  );

  const closeHud = useCallback(() => {
    if (onCloseHud) {
      onCloseHud();
    } else {
      dismissBookHud(bookKey, dismissHud, setHoveredBookKey);
    }
  }, [onCloseHud, dismissHud, bookKey, setHoveredBookKey]);

  const handleWrapperKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (!isVisible || e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      if (actionTab) {
        onSetActionTab('');
      } else {
        closeHud();
      }
      const activeEl = document.activeElement as HTMLElement | null;
      if (activeEl && wrapperRef.current?.contains(activeEl)) {
        activeEl.blur();
      }
    },
    [actionTab, closeHud, isVisible, onSetActionTab],
  );

  const handleReadAloud = useCallback(() => {
    const liveViewState = getViewState(bookKey);
    closeHud();
    if (liveViewState?.ttsEnabled) {
      eventDispatcher.dispatch('tts-open-dashboard', { bookKey, view: 'controls' });
    } else {
      eventDispatcher.dispatch('tts-speak', { bookKey });
    }
  }, [bookKey, closeHud, getViewState]);

  const handleMoreSettings = useCallback(() => {
    closeHud();
    setRequestedPanel?.(null);
    setSettingsDialogBookKey(bookKey);
    setSettingsDialogOpen(true);
  }, [bookKey, closeHud, setRequestedPanel, setSettingsDialogBookKey, setSettingsDialogOpen]);

  const effectiveFraction = previewFraction ?? (progressValid ? progressFraction : 0);
  const displayedPercent =
    progressValid || previewFraction !== null ? `${Math.round(effectiveFraction * 100)}%` : '—';
  const showHistory = Boolean(view?.history?.canGoBack || view?.history?.canGoForward);

  const actionItems = [
    {
      id: 'toc',
      label: _('Table of Contents'),
      icon: <IoIosList className='h-[18px] w-[18px]' />,
      active: false,
      onClick: () => onSetActionTab('toc'),
    },
    {
      id: 'font',
      label: _('Typography'),
      icon: <RiFontSize className='h-[18px] w-[18px]' />,
      active: actionTab === 'font',
      onClick: () => onSetActionTab('font'),
    },
    {
      id: 'theme',
      label: _('Theme'),
      icon: <VscSymbolColor className='h-[18px] w-[18px]' />,
      active: actionTab === 'theme',
      onClick: () => onSetActionTab('theme'),
    },
    {
      id: 'pageTurn',
      label: _('Page Turn'),
      icon: <TbColumns2 className='h-[18px] w-[18px]' />,
      active: actionTab === 'pageTurn',
      onClick: () => onSetActionTab('pageTurn'),
    },
    {
      id: 'tts',
      label: _('Read Aloud'),
      icon: (
        <MdOutlineHeadphones
          className={clsx('h-[18px] w-[18px]', viewState?.ttsEnabled && 'not-eink:text-blue-500')}
        />
      ),
      active: !!viewState?.ttsEnabled,
      onClick: handleReadAloud,
    },
    {
      id: 'more',
      label: _('More'),
      icon: <MdMoreHoriz className='h-[18px] w-[18px]' />,
      active: false,
      onClick: handleMoreSettings,
    },
  ];

  return (
    <div
      ref={wrapperRef}
      dir={viewSettings?.rtl ? 'rtl' : 'ltr'}
      onKeyDown={handleWrapperKeyDown}
      className='pointer-events-none flex w-full flex-col items-center'
      style={{
        ...getHorizontalInsetStyle(gridInsets, hasNavigationButtons, 16),
        ...(forceMobileLayout || appService?.isAndroidApp
          ? {
              paddingBottom: appService?.isAndroidApp
                ? `calc(${ANDROID_BOTTOM_INSET} + 6px)`
                : `${gridInsets.bottom * 0.33 + 6}px`,
            }
          : {}),
      }}
    >
      {isVisible && (actionTab === 'font' || actionTab === 'theme' || actionTab === 'pageTurn') && (
        <VoiceFooterPopovers bookKey={bookKey} actionTab={actionTab} onDismissHud={closeHud} />
      )}
      <div
        data-voice-footer-dock=''
        className={clsx(
          'w-[min(740px,calc(100%-1rem))] sm:w-[min(740px,calc(100%-2rem))] mx-auto mb-2 sm:mb-3 rounded-2xl border border-base-content/10',
          'not-eink:bg-base-100/95 not-eink:backdrop-blur-md eink:bg-base-100 eink:border-base-content',
          'shadow-xl px-2.5 sm:px-4 py-2 sm:py-2.5 flex flex-col gap-2',
          isVisible ? 'pointer-events-auto' : 'pointer-events-none',
        )}
      >
        {/* Top progress row */}
        <div className='flex items-center gap-2'>
          {showHistory && (
            <div className='flex items-center gap-0.5'>
              <button
                type='button'
                aria-label={_('Go Back')}
                title={_('Go Back')}
                disabled={!view?.history?.canGoBack}
                onClick={navigationHandlers.onGoBack}
                className='btn btn-ghost btn-xs h-7 min-h-7 w-7 p-0 text-base-content/75 disabled:opacity-30'
              >
                {getNavigationIcon(
                  viewSettings?.rtl,
                  <RiArrowGoBackLine className='h-3.5 w-3.5' />,
                  <RiArrowGoForwardLine className='h-3.5 w-3.5' />,
                )}
              </button>
              <button
                type='button'
                aria-label={_('Go Forward')}
                title={_('Go Forward')}
                disabled={!view?.history?.canGoForward}
                onClick={navigationHandlers.onGoForward}
                className='btn btn-ghost btn-xs h-7 min-h-7 w-7 p-0 text-base-content/75 disabled:opacity-30'
              >
                {getNavigationIcon(
                  viewSettings?.rtl,
                  <RiArrowGoForwardLine className='h-3.5 w-3.5' />,
                  <RiArrowGoBackLine className='h-3.5 w-3.5' />,
                )}
              </button>
            </div>
          )}

          <button
            type='button'
            aria-label={_('Previous Section')}
            title={_('Previous Section')}
            onClick={navigationHandlers.onPrevSection}
            className='btn btn-ghost btn-xs h-7 min-h-7 w-7 shrink-0 p-0 text-base-content/80 hover:text-base-content'
          >
            {getNavigationIcon(
              viewSettings?.rtl,
              <RiArrowLeftDoubleLine className='h-4 w-4' />,
              <RiArrowRightDoubleLine className='h-4 w-4' />,
            )}
          </button>

          <PageJumpInput
            bookKey={bookKey}
            showFraction
            previewFraction={previewFraction}
            className='shrink-0 text-xs font-medium text-base-content/80'
          />

          <input
            ref={rangeInputRef}
            type='range'
            min={0}
            max={100}
            step={0.5}
            aria-label={_('Jump to Location')}
            value={progressValue}
            onChange={(e) => handleProgressChange(parseFloat(e.target.value))}
            className='range range-xs text-primary min-w-0 flex-1 cursor-pointer accent-current'
          />

          <span className='w-10 shrink-0 text-end text-xs font-medium tabular-nums text-base-content/70'>
            {displayedPercent}
          </span>

          <button
            type='button'
            aria-label={_('Next Section')}
            title={_('Next Section')}
            onClick={navigationHandlers.onNextSection}
            className='btn btn-ghost btn-xs h-7 min-h-7 w-7 shrink-0 p-0 text-base-content/80 hover:text-base-content'
          >
            {getNavigationIcon(
              viewSettings?.rtl,
              <RiArrowRightDoubleLine className='h-4 w-4' />,
              <RiArrowLeftDoubleLine className='h-4 w-4' />,
            )}
          </button>
        </div>

        {/* Bottom 6-button action row */}
        <div className='grid grid-cols-6 gap-0.5 pt-0.5 sm:gap-1'>
          {actionItems.map(({ id, label, icon, active, onClick }) => (
            <button
              key={id}
              type='button'
              aria-label={label}
              aria-pressed={
                id === 'font' || id === 'theme' || id === 'pageTurn' ? active : undefined
              }
              onClick={onClick}
              className={clsx(
                'flex flex-col items-center justify-center gap-0.5 rounded-xl px-0.5 py-1.5 text-[10px] font-medium transition-colors sm:px-1 sm:text-[11px]',
                active
                  ? 'bg-primary/12 text-primary eink-inverted'
                  : 'text-base-content/75 hover:bg-base-content/8 hover:text-base-content',
              )}
            >
              {icon}
              <span className='max-w-full truncate leading-tight'>{label}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
};

export default React.memo(VoiceDesktopFooterBar);
