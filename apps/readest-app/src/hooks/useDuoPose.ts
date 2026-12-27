import { useEffect, useState } from 'react';
import { useSettingsStore } from '@/store/settingsStore';
import { useThemeStore } from '@/store/themeStore';
import { ViewSettings } from '@/types/book';
import { DuoPose, getDuoPose, getRendererLayout, RendererLayout } from '@/utils/duo';
import { isVoiceAndroidTablet } from '@/utils/voiceTablet';
import { getReadingScreenInsets, getRecordedScreenInsets } from '@/utils/insets';

const readPose = (isIPhoneDuo: boolean): DuoPose =>
  getDuoPose(isIPhoneDuo, window.innerWidth, window.innerHeight);

/**
 * The width the page lays out in: the viewport inside the side insets the
 * reading page keeps (see getReadingScreenInsets), so showing the toolbar and
 * its status strip does not change the layout.
 */
const readPageWidth = () => {
  const { safeAreaInsets, statusBarHiddenInsets, isIPhoneDuo } = useThemeStore.getState();
  const { alwaysShowStatusBar } = useSettingsStore.getState().settings;
  const insets =
    safeAreaInsets &&
    getReadingScreenInsets(
      safeAreaInsets,
      isIPhoneDuo && !alwaysShowStatusBar
        ? getRecordedScreenInsets(statusBarHiddenInsets, window.innerWidth, window.innerHeight)
        : null,
      window.innerWidth,
      window.innerHeight,
    );
  return window.innerWidth - (insets?.left ?? 0) - (insets?.right ?? 0);
};

/**
 * Measure the actual tablet reading pane when mounted. The Duo uses the
 * viewport minus its symmetric safe area.
 */
export const getCurrentRendererLayout = (
  viewSettings: ViewSettings,
  pane?: Element | null,
  { multiPane, fixed }: { multiPane?: boolean; fixed?: boolean } = {},
): RendererLayout => {
  const { isIPhoneDuo, duoFold } = useThemeStore.getState();
  const tablet = isVoiceAndroidTablet();
  const area = tablet ? pane : null;
  return getRendererLayout(
    viewSettings,
    readPose(isIPhoneDuo),
    area?.clientWidth || readPageWidth(),
    duoFold,
    {
      tablet,
      pageHeight: area?.clientHeight || window.innerHeight,
      multiPane,
      fixed,
    },
  );
};

/**
 * The current iPhone Duo pose, kept up to date as the device folds, unfolds
 * or turns. Always `off` on other devices, which never subscribe to resize.
 */
export const useDuoPose = (): DuoPose => {
  const isIPhoneDuo = useThemeStore((s) => s.isIPhoneDuo);
  const [pose, setPose] = useState<DuoPose>(() => readPose(isIPhoneDuo));

  useEffect(() => {
    setPose(readPose(isIPhoneDuo));
    if (!isIPhoneDuo) return;
    const handleResize = () => setPose(readPose(true));
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, [isIPhoneDuo]);

  return pose;
};
