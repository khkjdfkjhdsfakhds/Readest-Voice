import React, { useEffect, useState } from 'react';
import { useEnv } from '@/context/EnvContext';
import { useAuth } from '@/context/AuthContext';
import { useAppRouter } from '@/hooks/useAppRouter';
import { isCustomTTSAllowed } from '@/utils/access';
import { navigateToLogin, navigateToProfile } from '@/utils/nav';
import { useReaderStore } from '@/store/readerStore';
import { useSettingsStore } from '@/store/settingsStore';
import { useResetViewSettings } from '@/hooks/useResetSettings';
import { useTranslation } from '@/hooks/useTranslation';
import { saveViewSettings } from '@/helpers/settings';
import { getLocale, getOSPlatform } from '@/utils/misc';
import { isVoiceAppLocal } from '@/utils/voiceApp';
import { isTauriAppPlatform } from '@/services/environment';
import {
  QUICK_READ_HIGHLIGHT_COLORS,
  isQuickReadHighlightColor,
} from '@/services/tts/quickRead/highlightColors';
import { quickReadAudioCache } from '@/services/tts/quickRead/QuickReadAudioCache';
import { useQuickReadSettings } from '@/services/tts/quickRead/useQuickReadSettings';
import { updateQuickReadSettings as updateQuickRead } from '@/services/tts/quickRead/settings';
import {
  DEFAULT_GEMINI_PROMPTS,
  DEFAULT_SELECTION_BUBBLE_ACTIONS,
  SELECTION_BUBBLE_ACTION_KEYS,
  type GeminiTarget,
  type SelectionBubbleMode,
} from '@/services/tts/quickRead/types';
import { SettingsPanelPanelProp } from './SettingsDialog';
import {
  TTSHighlightGranularity,
  TTSMediaMetadataMode,
  TTSPlayerStyle,
} from '@/services/tts/types';
import { getTTSCacheConfig, setTTSCacheConfig } from '@/services/tts/providers/bookCacheStore';
import { TTSUtils } from '@/services/tts/TTSUtils';
import { loadVoiceLibrary, type VoiceLibrary } from '@/services/tts/voiceLibrary';
import { getEnabledCustomTTSServices } from '@/store/customTTSStore';
import { useBookDataStore } from '@/store/bookDataStore';
import { getVoiceLanguageName } from '@/components/tts/VoiceList';
import {
  BoxedList,
  NavigationRow,
  SettingsRow,
  SettingsSelect,
  SettingsSwitchRow,
} from './primitives';
import CustomTTSServices from './CustomTTSServices';
import QuickReadVoiceSettings, { QuickReadCacheUsage } from './QuickReadVoiceSettings';
import TTSVoicesPage from './TTSVoicesPage';
import TTSHighlightStyleEditor, { TTSHighlightStyle } from './theme/TTSHighlightStyleEditor';

const selectionBubbleActionLabels = {
  explain: '解释',
  copy: '复制',
  translate: '翻译',
  summarize: '总结',
  selection: '朗读',
  from_here: '从这读',
};

// Set when the voice library leaves for sign-in or the plans page, to the
// engine it had on show, so coming back reopens it instead of this panel. It
// lives for this app run only, like SettingsDialog's savedScroll: a full page
// load closes Settings anyway.
let returnToVoices: string | null = null;

const TTSPanel: React.FC<SettingsPanelPanelProp> = ({ bookKey, onRegisterReset }) => {
  const _ = useTranslation();
  const { envConfig, appService } = useEnv();
  const router = useAppRouter();
  const { token, user } = useAuth();
  const hasPremium = isCustomTTSAllowed(token);
  const { settings, setSettings, saveSettings, requestedSubPage, setRequestedSubPage } =
    useSettingsStore();
  const initialCustomTarget =
    typeof requestedSubPage === 'string' && requestedSubPage.startsWith('custom-tts') && hasPremium
      ? requestedSubPage.slice('custom-tts'.length).replace(/^:/, '') || null
      : undefined;
  const [showCustomServices, setShowCustomServices] = useState(initialCustomTarget !== undefined);
  const [customVisit, setCustomVisit] = useState(0);
  const [initialCustomServiceId, setInitialCustomServiceId] = useState<string | null>(
    initialCustomTarget ?? null,
  );
  const [returnTo, setReturnTo] = useState(() => returnToVoices);
  const [showVoices, setShowVoices] = useState(returnTo !== null);
  // Spent on this mount: a later open of Settings starts on this panel again.
  useEffect(() => {
    returnToVoices = null;
  }, []);
  useEffect(() => {
    if (requestedSubPage === 'quick-read') {
      setShowVoices(false);
      setShowCustomServices(false);
      setRequestedSubPage?.(null);
      return;
    }
    if (typeof requestedSubPage !== 'string' || !requestedSubPage.startsWith('custom-tts')) return;
    if (hasPremium) {
      setInitialCustomServiceId(
        requestedSubPage.slice('custom-tts'.length).replace(/^:/, '') || null,
      );
      setShowVoices(false);
      setShowCustomServices(true);
      setCustomVisit((visit) => visit + 1);
    }
    setRequestedSubPage?.(null);
  }, [requestedSubPage, hasPremium, setRequestedSubPage]);
  const [voiceLibrary, setVoiceLibrary] = useState<VoiceLibrary | null>(null);
  const [defaultVoiceName, setDefaultVoiceName] = useState<string | null>(null);
  const { getBookData } = useBookDataStore();
  // With a book open, its language; else the UI language.
  const voiceLang =
    (bookKey && getBookData(bookKey)?.book?.primaryLanguage) || getLocale().split('-')[0]!;
  const { getViewSettings } = useReaderStore();
  const viewSettings = getViewSettings(bookKey) || settings.globalViewSettings;
  const showInlineReadings = ['ja', 'ko'].includes(getLocale().toLowerCase().split('-')[0]!);

  const [ttsMediaMetadata, setTtsMediaMetadata] = useState<TTSMediaMetadataMode>(
    viewSettings.ttsMediaMetadata ?? 'sentence',
  );
  const [ttsPlayerStyle, setTtsPlayerStyle] = useState<TTSPlayerStyle>(
    viewSettings.ttsPlayerStyle ?? 'full',
  );
  const [ttsHighlightGranularity, setTtsHighlightGranularity] = useState<TTSHighlightGranularity>(
    viewSettings.ttsHighlightGranularity ?? 'word',
  );
  const [ttsSkipInlineAnnotations, setTtsSkipInlineAnnotations] = useState(
    viewSettings.ttsSkipInlineAnnotations ?? false,
  );
  const ttsHideTextAhead = viewSettings.ttsHideTextAhead ?? false;
  const [ttsHighlightStyle, setTtsHighlightStyle] = useState(
    viewSettings.ttsHighlightOptions.style,
  );
  const [ttsHighlightColor, setTtsHighlightColor] = useState(
    viewSettings.ttsHighlightOptions.color,
  );
  const [customTtsHighlightColors, setCustomTtsHighlightColors] = useState(
    settings.globalReadSettings.customTtsHighlightColors || [],
  );

  const [ttsCacheConfig, setTtsCacheConfigState] = useState(getTTSCacheConfig());
  const showMacQuickRead = isVoiceAppLocal() && isTauriAppPlatform() && getOSPlatform() === 'macos';
  const quickReadSettings = useQuickReadSettings(showMacQuickRead);
  const { selectionBubbleActions } = quickReadSettings;
  const [axTrusted, setAxTrusted] = useState<boolean | null>(null);
  const [hotkeyStatus, setHotkeyStatus] = useState<
    Array<{ action: string; shortcut: string; registered: boolean }>
  >([]);

  useEffect(() => {
    if (!showMacQuickRead) return;
    void import('@tauri-apps/api/core').then(({ invoke }) => {
      invoke<boolean>('quick_read_get_ax_status')
        .then(setAxTrusted)
        .catch(() => setAxTrusted(null));
      invoke<string>('quick_read_get_hotkey_status')
        .then((raw) => {
          const parsed = JSON.parse(raw) as Array<{
            action: string;
            shortcut: string;
            registered: boolean;
          }>;
          setHotkeyStatus(Array.isArray(parsed) ? parsed : []);
        })
        .catch(() => setHotkeyStatus([]));
    });
  }, [showMacQuickRead]);

  const updateTTSCacheConfig = (config: typeof ttsCacheConfig) => {
    setTtsCacheConfigState(config);
    setTTSCacheConfig(config);
  };

  const resetToDefaults = useResetViewSettings();

  const handleReset = () => {
    resetToDefaults({
      ttsMediaMetadata: setTtsMediaMetadata as React.Dispatch<React.SetStateAction<string>>,
      ttsPlayerStyle: setTtsPlayerStyle as React.Dispatch<React.SetStateAction<string>>,
      ttsHighlightGranularity: setTtsHighlightGranularity as React.Dispatch<
        React.SetStateAction<string>
      >,
      ttsSkipInlineAnnotations: setTtsSkipInlineAnnotations,
    });
    saveViewSettings(envConfig, bookKey, 'ttsHideTextAhead', false, false, false);
  };

  useEffect(() => {
    onRegisterReset(handleReset);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (ttsMediaMetadata === (viewSettings.ttsMediaMetadata ?? 'sentence')) return;
    saveViewSettings(envConfig, bookKey, 'ttsMediaMetadata', ttsMediaMetadata, false, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ttsMediaMetadata]);

  useEffect(() => {
    if (ttsPlayerStyle === (viewSettings.ttsPlayerStyle ?? 'full')) return;
    saveViewSettings(envConfig, bookKey, 'ttsPlayerStyle', ttsPlayerStyle, false, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ttsPlayerStyle]);

  useEffect(() => {
    if (ttsHighlightGranularity === (viewSettings.ttsHighlightGranularity ?? 'word')) return;
    saveViewSettings(
      envConfig,
      bookKey,
      'ttsHighlightGranularity',
      ttsHighlightGranularity,
      false,
      false,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ttsHighlightGranularity]);

  useEffect(() => {
    if (ttsSkipInlineAnnotations === (viewSettings.ttsSkipInlineAnnotations ?? false)) return;
    saveViewSettings(
      envConfig,
      bookKey,
      'ttsSkipInlineAnnotations',
      ttsSkipInlineAnnotations,
      false,
      false,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ttsSkipInlineAnnotations]);

  const handleHideTextAheadChange = (next: boolean) => {
    saveViewSettings(envConfig, bookKey, 'ttsHideTextAhead', next, false, false);
  };

  // Every engine's voices, for the Voices page and to name the default here.
  useEffect(() => {
    let current = true;
    loadVoiceLibrary({
      appService,
      customServices: getEnabledCustomTTSServices,
      customAllowed: hasPremium,
      offline: isVoiceAppLocal() && getOSPlatform() === 'macos',
    }).then((library) => current && setVoiceLibrary(library));
    return () => {
      current = false;
    };
  }, [appService, hasPremium]);

  const refreshDefaultVoiceName = async () => {
    const chosen = TTSUtils.getDefaultVoice(voiceLang);
    if (!chosen) return setDefaultVoiceName(null);
    if (!voiceLibrary) return setDefaultVoiceName(chosen.voiceId);
    const voice = (await voiceLibrary.getVoices(voiceLang))
      .filter((group) => group.engine === chosen.engine)
      .flatMap((group) => group.voices)
      .find((v) => v.id === chosen.voiceId);
    setDefaultVoiceName(voice ? (voice.literalName ? voice.name : _(voice.name)) : chosen.voiceId);
  };

  useEffect(() => {
    void refreshDefaultVoiceName();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [voiceLibrary, voiceLang]);

  // Custom TTS services are premium: everyone else is routed to the plans page
  // (or sign-in) instead of the sub-page.
  const handleOpenCustomServices = () => {
    if (hasPremium) setShowCustomServices(true);
    else if (user) navigateToProfile(router);
    else navigateToLogin(router);
  };

  const handleTTSStyleChange = (style: TTSHighlightStyle) => {
    setTtsHighlightStyle(style);
    saveViewSettings(envConfig, bookKey, 'ttsHighlightOptions', {
      style,
      color: ttsHighlightColor,
    });
  };

  const handleTTSColorChange = (color: string) => {
    setTtsHighlightColor(color);
    saveViewSettings(envConfig, bookKey, 'ttsHighlightOptions', {
      style: ttsHighlightStyle,
      color,
    });
  };

  const handleCustomTtsColorsChange = (colors: string[]) => {
    setCustomTtsHighlightColors(colors);
    const { settings: current } = useSettingsStore.getState();
    // Account sync publishes when the settings reference changes.
    const next = {
      ...current,
      globalReadSettings: { ...current.globalReadSettings, customTtsHighlightColors: colors },
    };
    setSettings(next);
    void saveSettings(envConfig, next);
  };

  const handleMediaMetadataChange = (event: React.ChangeEvent<HTMLSelectElement>) => {
    setTtsMediaMetadata(event.target.value as TTSMediaMetadataMode);
  };

  const handlePlayerStyleChange = (event: React.ChangeEvent<HTMLSelectElement>) => {
    setTtsPlayerStyle(event.target.value as TTSPlayerStyle);
  };

  const handleTTSGranularityChange = (granularity: TTSHighlightGranularity) => {
    setTtsHighlightGranularity(granularity);
  };

  if (showVoices) {
    return (
      <div className='w-full'>
        <TTSVoicesPage
          library={voiceLibrary}
          lang={voiceLang}
          bookKey={bookKey || null}
          onBack={() => {
            // The restored visit is over: the next one starts on every engine.
            setReturnTo(null);
            setShowVoices(false);
          }}
          onDefaultChange={refreshDefaultVoiceName}
          initialSection={returnTo ?? ''}
          onLeave={(section) => {
            returnToVoices = section;
          }}
          onConfigureService={
            hasPremium
              ? (serviceId) => {
                  setReturnTo(null);
                  setShowVoices(false);
                  setInitialCustomServiceId(serviceId);
                  setShowCustomServices(true);
                }
              : undefined
          }
        />
      </div>
    );
  }

  if (showCustomServices) {
    return (
      <div className='w-full'>
        <CustomTTSServices
          key={customVisit}
          initialServiceId={initialCustomServiceId}
          onBack={() => {
            setInitialCustomServiceId(null);
            setShowCustomServices(false);
          }}
        />
      </div>
    );
  }

  return (
    <div className='my-4 w-full space-y-6'>
      <BoxedList title={_('Voices')} cardClassName='overflow-hidden'>
        <NavigationRow
          title={_('Voice Library')}
          status={`${getVoiceLanguageName(voiceLang)} · ${defaultVoiceName ?? _('Automatic')}`}
          onClick={() => setShowVoices(true)}
          data-setting-id='settings.tts.voices'
        />
        <NavigationRow
          title={_('Custom TTS Services')}
          status={_('Use your own OpenAI-compatible speech service')}
          badge={hasPremium ? undefined : _('Premium')}
          onClick={handleOpenCustomServices}
          data-setting-id='settings.tts.customServices'
        />
      </BoxedList>

      <TTSHighlightStyleEditor
        granularity={ttsHighlightGranularity}
        style={ttsHighlightStyle}
        color={ttsHighlightColor}
        customColors={customTtsHighlightColors}
        onGranularityChange={handleTTSGranularityChange}
        onStyleChange={handleTTSStyleChange}
        onColorChange={handleTTSColorChange}
        onCustomColorsChange={handleCustomTtsColorsChange}
        hideTextAhead={ttsHideTextAhead}
        onHideTextAheadChange={handleHideTextAheadChange}
        data-setting-id='settings.tts.ttsHighlightStyle'
      />

      {showInlineReadings && (
        <BoxedList title={_('Speech')} data-setting-id='settings.tts.speech'>
          <SettingsSwitchRow
            label={_('Skip Parenthetical Readings')}
            description={_('Do not speak readings or Hanja glosses in parentheses after a word')}
            checked={ttsSkipInlineAnnotations}
            onChange={() => setTtsSkipInlineAnnotations(!ttsSkipInlineAnnotations)}
            data-setting-id='settings.tts.skipInlineAnnotations'
          />
        </BoxedList>
      )}

      <BoxedList title={_('Media Info')} data-setting-id='settings.tts.mediaMetadata'>
        <SettingsRow label={_('Player Style')} data-setting-id='settings.tts.playerStyle'>
          <SettingsSelect
            value={ttsPlayerStyle}
            onChange={handlePlayerStyleChange}
            ariaLabel={_('Player Style')}
            options={[
              { value: 'full', label: _('Full') },
              { value: 'minimal', label: _('Minimal') },
            ]}
          />
        </SettingsRow>
        <SettingsRow label={_('Update Frequency')}>
          <SettingsSelect
            value={ttsMediaMetadata}
            onChange={handleMediaMetadataChange}
            ariaLabel={_('Update Frequency')}
            options={[
              { value: 'sentence', label: _('Every Sentence') },
              { value: 'paragraph', label: _('Every Paragraph') },
              { value: 'chapter', label: _('Every Chapter') },
            ]}
          />
        </SettingsRow>
      </BoxedList>

      {showMacQuickRead && (
        <BoxedList title='随手朗读（macOS）' data-setting-id='settings.tts.quickRead'>
          <QuickReadVoiceSettings />
          <SettingsSwitchRow
            label='随手朗读音频缓存'
            description='可缓存的音频会加密保存在本机，最多保留 24 小时、占用 100 MB。剪贴板等受限来源只在内存中播放。关闭会尝试清空缓存。'
            checked={quickReadSettings.diskCacheEnabled}
            onChange={() => {
              const enabled = !quickReadSettings.diskCacheEnabled;
              updateQuickRead({ diskCacheEnabled: enabled });
              void quickReadAudioCache.configure(enabled);
            }}
          />
          <QuickReadCacheUsage />
          <SettingsRow label='外部跟读高亮颜色'>
            <SettingsSelect
              value={quickReadSettings.quickReadHighlightColor}
              onChange={({ target }) => {
                if (isQuickReadHighlightColor(target.value))
                  updateQuickRead({ quickReadHighlightColor: target.value });
              }}
              ariaLabel='外部跟读高亮颜色'
              options={Object.entries(QUICK_READ_HIGHLIGHT_COLORS).map(([value, { label }]) => ({
                value,
                label,
              }))}
            />
          </SettingsRow>
          <SettingsRow label='划词工具条'>
            <SettingsSelect
              value={quickReadSettings.selectionBubbleMode}
              onChange={(event) =>
                updateQuickRead({
                  selectionBubbleMode: event.target.value as SelectionBubbleMode,
                })
              }
              ariaLabel='划词工具条'
              options={[
                { value: 'all_apps', label: '所有支持的应用' },
                { value: 'off', label: '关闭' },
                { value: 'ai_apps_only', label: '仅在 AI 应用内显示' },
              ]}
            />
          </SettingsRow>
          <SettingsRow
            label='工具条按钮'
            className='flex-col items-start! gap-0 py-2 [&>div:last-child]:max-w-full'
          >
            <div className='w-full'>
              <div className='flex flex-wrap items-center gap-2 pt-2'>
                {SELECTION_BUBBLE_ACTION_KEYS.map((key) => {
                  const enabled = selectionBubbleActions.includes(key);
                  const isLastEnabled = enabled && selectionBubbleActions.length <= 1;
                  return (
                    <button
                      key={key}
                      type='button'
                      aria-pressed={enabled}
                      disabled={isLastEnabled}
                      title={isLastEnabled ? '至少保留 1 个按钮' : undefined}
                      className={
                        enabled
                          ? 'btn btn-xs btn-primary'
                          : 'btn btn-xs btn-ghost border-base-content/20 text-base-content/60 border'
                      }
                      onClick={() => {
                        if (isLastEnabled) return;
                        const next = enabled
                          ? selectionBubbleActions.filter((action) => action !== key)
                          : SELECTION_BUBBLE_ACTION_KEYS.filter(
                              (action) => action === key || selectionBubbleActions.includes(action),
                            );
                        updateQuickRead({ selectionBubbleActions: next });
                      }}
                    >
                      {enabled && <span aria-hidden='true'>✓</span>}
                      {selectionBubbleActionLabels[key]}
                    </button>
                  );
                })}
                {selectionBubbleActions.length < SELECTION_BUBBLE_ACTION_KEYS.length && (
                  <button
                    type='button'
                    className='btn btn-xs btn-ghost'
                    onClick={() =>
                      updateQuickRead({
                        selectionBubbleActions: [...DEFAULT_SELECTION_BUBBLE_ACTIONS],
                      })
                    }
                  >
                    恢复全部
                  </button>
                )}
              </div>
              <p className='text-base-content/60 mt-1.5 text-xs'>
                点击切换划词工具条上显示的按钮（至少保留 1 项）；右侧「…」始终保留。
              </p>
            </div>
          </SettingsRow>
          {quickReadSettings.disabledBubbleBundleIds.map((id) => (
            <SettingsRow key={id} label={id}>
              <button
                className='btn btn-sm'
                onClick={() =>
                  updateQuickRead({
                    disabledBubbleBundleIds: quickReadSettings.disabledBubbleBundleIds.filter(
                      (item) => item !== id,
                    ),
                  })
                }
              >
                重新启用
              </button>
            </SettingsRow>
          ))}
          <SettingsRow
            label='Gemini 目标'
            className='flex-col items-start! gap-0 py-2 [&>div:last-child]:max-w-full'
          >
            <SettingsSelect
              ariaLabel='Gemini 目标'
              value={quickReadSettings.geminiTarget}
              onChange={(event) =>
                updateQuickRead({ geminiTarget: event.target.value as GeminiTarget })
              }
              options={[
                { value: 'auto', label: '自动（Gemini 迷你窗优先）' },
                { value: 'web_app', label: '网页版 App / 浏览器' },
                { value: 'native_app', label: 'Gemini 客户端迷你窗' },
              ]}
            />
          </SettingsRow>
          <p className='text-base-content/65 py-2 pe-4 text-sm'>
            点击解释、总结或「转 Gemini 深聊」会将所选内容交给 Gemini。翻译卡优先使用苹果离线翻译。
          </p>
          <SettingsSwitchRow
            label='自动发送给 Gemini'
            description='确认全文填入后自动发送。关闭后由你手动发送。'
            checked={quickReadSettings.geminiAutoSubmit}
            onChange={() =>
              updateQuickRead({ geminiAutoSubmit: !quickReadSettings.geminiAutoSubmit })
            }
          />
          {(['explain', 'translate', 'summarize'] as const).map((key) => {
            const label = {
              explain: '解释提示词',
              translate: '转 Gemini 深聊提示词',
              summarize: '总结提示词',
            }[key];
            const value = quickReadSettings.geminiPromptTemplates[key];
            const save = (text: string) =>
              updateQuickRead({
                geminiPromptTemplates: {
                  ...quickReadSettings.geminiPromptTemplates,
                  [key]: text,
                },
              });
            return (
              <SettingsRow key={key} label={label}>
                <div className='flex min-w-0 items-center gap-2'>
                  <textarea
                    key={value}
                    aria-label={label}
                    className='textarea w-full'
                    rows={2}
                    defaultValue={value}
                    onBlur={(event) => save(event.target.value)}
                  />
                  <button className='btn btn-sm' onClick={() => save(DEFAULT_GEMINI_PROMPTS[key])}>
                    恢复默认
                  </button>
                </div>
              </SettingsRow>
            );
          })}
          <SettingsSwitchRow
            label='自动跳过多行代码块'
            description='从这里开始读时跳过大段代码（保留行内短命令）'
            checked={quickReadSettings.skipCodeBlocks}
            onChange={() => updateQuickRead({ skipCodeBlocks: !quickReadSettings.skipCodeBlocks })}
          />
          <SettingsSwitchRow
            label='轻柔开始/结束提示音'
            description='无需盯着屏幕也能分辨开始和读完'
            checked={quickReadSettings.earconEnabled}
            onChange={() => updateQuickRead({ earconEnabled: !quickReadSettings.earconEnabled })}
          />
          <SettingsRow label='付费云端预加载'>
            <SettingsSelect
              value={quickReadSettings.cloudPrefetchMode}
              onChange={(event) => {
                const mode = event.target.value;
                if (mode === 'smart_tail' || mode === 'zero_prefetch' || mode === 'eager') {
                  updateQuickRead({ cloudPrefetchMode: mode });
                }
              }}
              ariaLabel='付费云端预加载'
              options={[
                { value: 'smart_tail', label: '临近结尾自动预加载（默认）' },
                { value: 'zero_prefetch', label: '极省零预取' },
                { value: 'eager', label: '始终提前预加载' },
              ]}
            />
          </SettingsRow>
          <SettingsRow label='云端长文本确认阈值'>
            <SettingsSelect
              value={String(quickReadSettings.cloudConfirmThreshold)}
              onChange={(event) =>
                updateQuickRead({ cloudConfirmThreshold: Number(event.target.value) })
              }
              ariaLabel='云端长文本确认阈值'
              options={[
                { value: '1000', label: '1,000 字' },
                { value: '2000', label: '2,000 字（推荐）' },
              ]}
            />
          </SettingsRow>
          <SettingsRow
            label={
              axTrusted === true
                ? '辅助功能权限：已开启'
                : axTrusted === false
                  ? '辅助功能权限：未开启'
                  : '辅助功能权限'
            }
          >
            <button
              type='button'
              className='btn btn-xs btn-outline'
              onClick={() => {
                void import('@tauri-apps/api/core').then(({ invoke }) =>
                  invoke('quick_read_open_ax_settings').catch(() => {}),
                );
              }}
            >
              前往系统设置
            </button>
          </SettingsRow>
          {hotkeyStatus.length > 0 && (
            <SettingsRow label='全局快捷键状态'>
              <span className='text-right text-xs text-base-content/70'>
                {hotkeyStatus
                  .map((h) => `${h.shortcut}${h.registered ? '' : '(冲突)'}`)
                  .join(' · ')}
              </span>
            </SettingsRow>
          )}
        </BoxedList>
      )}

      <BoxedList title={_('Audio Cache')} data-setting-id='settings.tts.audioCache'>
        <SettingsSwitchRow
          label={_('Cache Synthesized Audio')}
          description={_('Reuse generated speech across sessions without refetching')}
          checked={ttsCacheConfig.enabled}
          onChange={() =>
            updateTTSCacheConfig({ ...ttsCacheConfig, enabled: !ttsCacheConfig.enabled })
          }
          data-setting-id='settings.tts.audioCacheEnabled'
        />
        <SettingsRow label={_('Storage Limit')}>
          <SettingsSelect
            value={String(ttsCacheConfig.budgetMB)}
            onChange={(event) =>
              updateTTSCacheConfig({
                ...ttsCacheConfig,
                budgetMB: Number(event.target.value),
              })
            }
            ariaLabel={_('Storage Limit')}
            disabled={!ttsCacheConfig.enabled}
            options={[
              { value: '50', label: '50 MB' },
              { value: '100', label: '100 MB' },
              { value: '200', label: '200 MB' },
              { value: '500', label: '500 MB' },
              { value: '1024', label: '1 GB' },
            ]}
          />
        </SettingsRow>
      </BoxedList>
    </div>
  );
};

export default TTSPanel;
