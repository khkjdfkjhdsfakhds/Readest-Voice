'use client';

import React, { useEffect, useRef, useState } from 'react';
import { isTauriAppPlatform } from '@/services/environment';
import { isVoiceAppLocal } from '@/utils/voiceApp';
import { getOSPlatform } from '@/utils/misc';
import { useCustomTTSStore, getEnabledCustomTTSServices } from '@/store/customTTSStore';
import { useSettingsStore } from '@/store/settingsStore';
import { isCustomTTSAllowed } from '@/utils/access';
import { useAuth } from '@/context/AuthContext';
import { TTSUtils } from '@/services/tts/TTSUtils';
import { describeCustomServiceBadge } from '@/services/tts/voicePolicy';
import { isLocalOnlyCustomService, parseCustomVoiceId } from '@/services/tts/localVoicePrivacy';
import { OpenAICompatibleSpeechProvider } from '@/services/tts/providers/openaiCompatible';
import { QuickReadController } from '@/services/tts/quickRead/QuickReadController';
import {
  DEFAULT_QUICK_READ_SETTINGS,
  type QuickReadSettings,
  type QuickReadSnapshot,
  type QuickReadTriggerPayload,
  type QuickReadVoiceOption,
  type SelectionBubbleMode,
} from '@/services/tts/quickRead/types';
import { saveViewSettings } from '@/helpers/settings';
import { useEnv } from '@/context/EnvContext';
import QuickReadDrawer from './QuickReadDrawer';

const QUICK_READ_SETTINGS_KEY = 'readestVoiceQuickReadSettings';

export const loadQuickReadSettings = (): QuickReadSettings => {
  try {
    const raw = localStorage.getItem(QUICK_READ_SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_QUICK_READ_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<QuickReadSettings>;
    return {
      ...DEFAULT_QUICK_READ_SETTINGS,
      ...parsed,
      aiBundleIds: Array.isArray(parsed.aiBundleIds)
        ? parsed.aiBundleIds
        : [...DEFAULT_QUICK_READ_SETTINGS.aiBundleIds],
    };
  } catch {
    return { ...DEFAULT_QUICK_READ_SETTINGS };
  }
};

export const saveQuickReadSettings = (next: QuickReadSettings): void => {
  try {
    localStorage.setItem(QUICK_READ_SETTINGS_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage errors.
  }
};

let sharedQuickReadController: QuickReadController | null = null;
export const getQuickReadController = (): QuickReadController | null => sharedQuickReadController;

const buildVoiceOptions = (
  extraLocalVoiceIds: Array<{ voiceId: string; label?: string }> = [],
): QuickReadVoiceOption[] => {
  const services = getEnabledCustomTTSServices();
  const globalDefault = TTSUtils.getGlobalDefaultVoice();
  const favs = TTSUtils.getFavoriteVoices?.() ?? [];
  const options: QuickReadVoiceOption[] = [];
  const seen = new Set<string>();

  const pushOption = (
    engine: string,
    voiceId: string,
    isDefault: boolean,
    isFavorite: boolean,
    displayName?: string,
  ) => {
    if (!voiceId || seen.has(voiceId)) return;
    seen.add(voiceId);
    const parsed = parseCustomVoiceId(voiceId);
    const service =
      engine === 'custom-tts' && parsed
        ? services.find((s) => s.id === parsed.serviceId)
        : undefined;
    const localOnly =
      engine === 'custom-tts' && service
        ? isLocalOnlyCustomService(service)
        : Boolean(globalDefault?.voiceId === voiceId && globalDefault?.localOnly);
    const badge =
      engine === 'custom-tts'
        ? describeCustomServiceBadge(service, parsed?.serviceId)
        : engine === 'edge-tts'
          ? 'Edge'
          : '系统';
    const shortName = displayName || (parsed?.voice ? parsed.voice : voiceId);
    options.push({
      id: voiceId,
      engine,
      label: `${badge} · ${shortName}`,
      localOnly,
      isDefault,
      isFavorite,
    });
  };

  if (globalDefault?.voiceId) {
    pushOption(globalDefault.engine, globalDefault.voiceId, true, false);
  }
  for (const favKey of favs) {
    const sep = favKey.indexOf(':');
    if (sep <= 0) continue;
    const engine = favKey.slice(0, sep);
    const voiceId = favKey.slice(sep + 1);
    if (voiceId) {
      pushOption(engine, voiceId, globalDefault?.voiceId === voiceId, true);
    }
  }
  for (const extra of extraLocalVoiceIds) {
    pushOption(
      'custom-tts',
      extra.voiceId,
      globalDefault?.voiceId === extra.voiceId,
      false,
      extra.label,
    );
  }
  return options;
};

/**
 * Global Quick-Read bridge mounted once inside Providers (Voice local macOS only).
 * Coordinates with the Rust `quick_read` module and Swift native NSPanel/StatusBar.
 */
const QuickReadBridge: React.FC = () => {
  const { envConfig, appService } = useEnv();
  const { token } = useAuth();
  const [isMainWindow, setIsMainWindow] = useState(false);
  const active =
    isVoiceAppLocal() && isTauriAppPlatform() && getOSPlatform() === 'macos' && isMainWindow;
  const [snapshot, setSnapshot] = useState<QuickReadSnapshot | null>(null);
  const controllerRef = useRef<QuickReadController | null>(null);
  const tokenRef = useRef(token);
  tokenRef.current = token;

  // Only the `main` window may host QuickReadBridge (never detached `reader-*` windows,
  // which would otherwise duplicate synthesis, overlap audio, and leak text across windows!).
  useEffect(() => {
    if (!isVoiceAppLocal() || !isTauriAppPlatform() || getOSPlatform() !== 'macos') return;
    let alive = true;
    void import('@tauri-apps/api/webviewWindow')
      .then(({ getCurrentWebviewWindow }) => {
        if (alive && getCurrentWebviewWindow().label === 'main') {
          setIsMainWindow(true);
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (!active) return;

    let cancelled = false;
    const unlisteners: Array<() => void> = [];
    let cachedLocalVoices: Array<{ voiceId: string; label?: string }> = [];
    let syncTimer: ReturnType<typeof setTimeout> | null = null;
    let controller: QuickReadController;
    let unsubController: (() => void) | undefined;
    let unsubPrefs: (() => void) | undefined;
    let unsubCustomStore: (() => void) | undefined;

    try {
      controller = new QuickReadController({
        getServices: () => getEnabledCustomTTSServices(),
        isCustomAllowed: () => isCustomTTSAllowed(tokenRef.current),
        onClaimOwnership: async () => {
          // Dynamically imported so `TTSSessionManager` (and its jieba-wasm stats
          // dependency) never executes during Next.js static prerendering of `/`.
          const { ttsSessionManager } = await import('@/services/tts/TTSSessionManager');
          await ttsSessionManager.stopActive('replaced');
          const { invoke } = await import('@tauri-apps/api/core');
          return invoke<number>('claim_playback_owner', { ownerId: 'quick-read' });
        },
        onReleaseOwnership: (generation) => {
          void import('@tauri-apps/api/core').then(({ invoke }) =>
            invoke('release_playback_owner', { ownerId: 'quick-read', generation }).catch(() => {}),
          );
        },
        onEarcon: (kind) => {
          void import('@tauri-apps/api/core').then(({ invoke }) =>
            invoke('quick_read_play_earcon', { kind }).catch(() => {}),
          );
        },
        onRequestNextReply: (nextReplyKey) => {
          void import('@tauri-apps/api/core').then(({ invoke }) =>
            invoke('quick_read_extract_next_reply', { nextReplyKey }).catch(() => {}),
          );
        },
        getRate: () => useSettingsStore.getState().settings?.globalViewSettings?.ttsRate ?? 1.0,
        setRatePersist: (rate) => {
          saveViewSettings(envConfig, '', 'ttsRate', rate, false, true);
        },
      });
    } catch (err) {
      console.warn('[quick_read] failed to initialize controller:', err);
      return;
    }

    controller.updateSettings(loadQuickReadSettings());
    controllerRef.current = controller;
    sharedQuickReadController = controller;

    const servicesLoadedPromise: Promise<void> = (async () => {
      try {
        if (appService && !useCustomTTSStore.getState().loaded) {
          const settings = await appService.loadSettings();
          if (!cancelled) {
            useSettingsStore.getState().setSettings(settings);
            const savedRate = settings?.globalViewSettings?.ttsRate;
            if (
              typeof savedRate === 'number' &&
              Number.isFinite(savedRate) &&
              controller.getSnapshot().status === 'idle'
            ) {
              void controller.setRate(savedRate);
            }
            await useCustomTTSStore.getState().loadCustomTTSServices(envConfig);
          }
        }
        // Discover local offline MLX voices ONLY (never probe billed cloud endpoints).
        const localOnlyServices = getEnabledCustomTTSServices().filter((s) =>
          isLocalOnlyCustomService(s),
        );
        if (localOnlyServices.length > 0 && !cancelled) {
          const localProvider = new OpenAICompatibleSpeechProvider(
            () => localOnlyServices,
            async () => true,
          );
          const listed = await localProvider.getAllVoices().catch(() => []);
          if (!cancelled) {
            cachedLocalVoices = listed.map((v) => ({
              voiceId: v.id,
              label: v.name || undefined,
            }));
          }
        }
      } catch {
        // Non-fatal: QuickReadController surfaces clear error if no service available.
      }
    })();

    const pushPanelState = () => {
      if (syncTimer) clearTimeout(syncTimer);
      syncTimer = setTimeout(() => {
        const panelState = controller.getPanelState();
        void import('@tauri-apps/api/core').then(({ invoke }) =>
          invoke('quick_read_sync_state', {
            stateJson: JSON.stringify(panelState),
          }).catch(() => {}),
        );
      }, 16);
    };

    unsubController = controller.subscribe((snap) => {
      setSnapshot(snap);
      pushPanelState();
    });

    const pushVoicesAndSettings = () => {
      const settings = controller.getSettings();
      const voices = buildVoiceOptions(cachedLocalVoices);
      void import('@tauri-apps/api/core').then(({ invoke }) => {
        void invoke('quick_read_sync_settings', {
          settingsJson: JSON.stringify(settings),
        }).catch(() => {});
        void invoke('quick_read_sync_voices', {
          voicesJson: JSON.stringify(voices),
        }).catch(() => {});
      });
    };

    unsubPrefs = TTSUtils.subscribePreferences?.(() => {
      pushVoicesAndSettings();
      pushPanelState();
    });
    unsubCustomStore = useCustomTTSStore.subscribe(() => {
      pushVoicesAndSettings();
    });

    void (async () => {
      const [{ listen }, { invoke }] = await Promise.all([
        import('@tauri-apps/api/event'),
        import('@tauri-apps/api/core'),
      ]);
      if (cancelled) return;

      const u1 = await listen<QuickReadTriggerPayload>('quick-read-trigger', (evt) => {
        void controller.handleTrigger(evt.payload);
      });
      const u2 = await listen<{ action: string; reason?: string }>('quick-read-control', (evt) => {
        const { action, reason } = evt.payload;
        switch (action) {
          case 'begin_extract':
            controller.beginExtracting();
            break;
          case 'toggle_pause':
            void controller.togglePause();
            break;
          case 'stop':
            void controller.stop();
            break;
          case 'prev_clause':
            void controller.prevClause();
            break;
          case 'next_clause':
            void controller.nextClause();
            break;
          case 'retry_clause':
            void controller.retryClause();
            break;
          case 'skip_clause':
            void controller.skipClause();
            break;
          case 'reread_reply':
            void controller.rereadReply();
            break;
          case 'continue_next_reply':
            controller.continueNextReply();
            break;
          case 'confirm_cloud':
            void controller.confirmCloud();
            break;
          case 'toggle_skip_code': {
            void controller.toggleSkipCodeBlocks().then(() => {
              saveQuickReadSettings(controller.getSettings());
              pushVoicesAndSettings();
            });
            break;
          }
          case 'open_drawer':
            void invoke('quick_read_open_main_window').catch(() => {});
            controller.setDrawerOpen(true);
            break;
          case 'dismiss_error':
            controller.dismissError();
            break;
          case 'auto_pause':
            void controller.handleAutoPause(reason);
            break;
          default:
            break;
        }
      });
      const u3 = await listen<{ voiceId: string; engine?: string }>(
        'quick-read-select-voice',
        (evt) => {
          void controller.selectVoice(evt.payload.voiceId, evt.payload.engine);
        },
      );
      const u4 = await listen<{ rate: number }>('quick-read-set-rate', (evt) => {
        void controller.setRate(evt.payload.rate);
      });
      const u5 = await listen<{ key: string; value: string }>(
        'quick-read-setting-changed',
        (evt) => {
          const { key, value } = evt.payload;
          const cur = controller.getSettings();
          let next: QuickReadSettings = cur;
          if (key === 'orbVisible') next = { ...cur, orbVisible: value === 'true' };
          if (key === 'selectionBubbleMode') {
            next = { ...cur, selectionBubbleMode: value as SelectionBubbleMode };
          }
          if (key === 'skipCodeBlocks') next = { ...cur, skipCodeBlocks: value === 'true' };
          if (key === 'earconEnabled') next = { ...cur, earconEnabled: value === 'true' };
          controller.updateSettings(next);
          saveQuickReadSettings(next);
        },
      );
      const u6 = await listen<{ winnerOwnerId: string }>('playback-yield', (evt) => {
        if (evt.payload.winnerOwnerId !== 'quick-read') {
          void controller.yieldToOtherOwner();
        } else {
          // Ensure any local book playback yields as well
          void import('@/services/tts/TTSSessionManager').then(({ ttsSessionManager }) =>
            ttsSessionManager.stopActive('replaced'),
          );
        }
      });

      unlisteners.push(u1, u2, u3, u4, u5, u6);
      await servicesLoadedPromise;
      if (cancelled) return;
      pushVoicesAndSettings();
      pushPanelState();
      // Signal Rust that JS listeners are mounted so any cold-start buffered triggers deliver now!
      await invoke('quick_read_ready').catch(() => {});
    })();

    return () => {
      cancelled = true;
      if (syncTimer) clearTimeout(syncTimer);
      unsubController?.();
      unsubPrefs?.();
      unsubCustomStore?.();
      for (const fn of unlisteners) fn();
      void controller.stop();
      if (sharedQuickReadController === controller) sharedQuickReadController = null;
    };
  }, [active, envConfig, appService]);

  if (!active || !snapshot || !controllerRef.current) return null;
  return <QuickReadDrawer controller={controllerRef.current} snapshot={snapshot} />;
};

export default QuickReadBridge;
