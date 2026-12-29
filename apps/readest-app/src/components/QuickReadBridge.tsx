'use client';

import React, { useEffect, useRef, useState } from 'react';
import { Channel, invoke } from '@tauri-apps/api/core';
import { isTauriAppPlatform } from '@/services/environment';
import { isVoiceAppLocal } from '@/utils/voiceApp';
import { getOSPlatform } from '@/utils/misc';
import { useCustomTTSStore, getEnabledCustomTTSServices } from '@/store/customTTSStore';
import { useSettingsStore } from '@/store/settingsStore';
import { isCustomTTSAllowed } from '@/utils/access';
import { useAuth } from '@/context/AuthContext';
import { TTSUtils } from '@/services/tts/TTSUtils';
import { subscribeCustomTTSVoicesRefreshed } from '@/services/tts/localVoicePrivacy';
import {
  QuickReadVoiceCatalog,
  QuickReadVoiceError,
  type QuickReadVoiceSelection,
} from '@/services/tts/quickRead/QuickReadVoiceCatalog';
import { quickReadAudioCache } from '@/services/tts/quickRead/QuickReadAudioCache';
import { QuickReadController } from '@/services/tts/quickRead/QuickReadController';
import {
  type QuickReadRequestState,
  type QuickReadSnapshot,
  type QuickReadTriggerPayload,
  quickReadSourcePrivacy,
} from '@/services/tts/quickRead/types';
import { saveViewSettings } from '@/helpers/settings';
import { useEnv } from '@/context/EnvContext';
import {
  getQuickReadSettings,
  subscribeQuickReadSettings,
  updateQuickReadSettings,
  parseNativeSettingChange,
} from '@/services/tts/quickRead/settings';
import QuickReadDrawer from './QuickReadDrawer';

let sharedQuickReadController: QuickReadController | null = null;
export const getQuickReadController = (): QuickReadController | null => sharedQuickReadController;

export const quickReadVoiceCatalog = new QuickReadVoiceCatalog(getEnabledCustomTTSServices);

type SettingsDestination = 'quick_read' | 'custom_tts';

export const openQuickReadVoiceManagement = () =>
  invoke('quick_read_settings_navigation', { destination: 'custom_tts' });

export const refreshQuickReadLocalVoices = (serviceId: string) =>
  quickReadVoiceCatalog.refresh(serviceId, (id, url) =>
    invoke('quick_read_refresh_local_voices', { serviceId: id, url }),
  );

export async function selectQuickReadVoice(selection: QuickReadVoiceSelection): Promise<void> {
  if (!sharedQuickReadController) {
    throw new QuickReadVoiceError('voice_catalog_loading', '随手朗读正在启动，请稍后再选音色。');
  }
  await sharedQuickReadController.selectVoice(selection);
}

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
    let registeredMountEpoch: number | null = null;
    const preReadyTriggers: QuickReadTriggerPayload[] = [];
    const handledTriggers = new Set<string>();
    const ackedTriggers = new Set<string>();
    const retryWaiters = new Set<() => void>();
    const waitRetryDelay = (ms: number) =>
      new Promise<void>((resolve) => {
        let timer: ReturnType<typeof setTimeout> | null = null;
        const finish = () => {
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          retryWaiters.delete(finish);
          resolve();
        };
        retryWaiters.add(finish);
        timer = setTimeout(finish, ms);
      });
    const unlisteners: Array<() => void> = [];
    let controller: QuickReadController;
    let unsubController: (() => void) | undefined;
    let unsubPrefs: (() => void) | undefined;
    let unsubCustomStore: (() => void) | undefined;
    let unsubCatalog: (() => void) | undefined;

    try {
      controller = new QuickReadController({
        getServices: getEnabledCustomTTSServices,
        voiceCatalog: quickReadVoiceCatalog,
        diskCache: quickReadAudioCache,
        onHighlight: (update) => {
          if (!cancelled)
            void invoke('quick_read_sync_highlight', { update: JSON.stringify(update) }).catch(
              () => {},
            );
        },
        isCustomAllowed: () => isCustomTTSAllowed(tokenRef.current),
        nativeSpeech: {
          confirmCloud: (requestId, stateSeq, key) =>
            invoke('quick_read_confirm_cloud', { requestId, stateSeq, key }),
          getBillingState: (key) => invoke('quick_read_get_billing_state', { key }),
          setBillingState: (key, attemptId, state) =>
            invoke('quick_read_set_billing_state', { key, attemptId, state }),
          clearBillingState: (requestId, stateSeq, key) =>
            invoke('quick_read_clear_billing_state', { requestId, stateSeq, key }),
          dispatch: (gate, transport, onSubmitted) => {
            const submitted = new Channel<number>(onSubmitted);
            return invoke('quick_read_dispatch', { gate, transport, submitted });
          },
          cancel: ({ requestId, attemptId, key }, pendingOnly) => {
            void invoke('quick_read_cancel_dispatch', {
              requestId,
              attemptId,
              key,
              pendingOnly,
            }).catch(() => {});
          },
        },
        onClaimOwnership: async (requestId) => {
          const { invoke } = await import('@tauri-apps/api/core');
          return invoke<number | null>('quick_read_claim_playback', { requestId });
        },
        isRequestActive: async (requestId) => {
          const { invoke } = await import('@tauri-apps/api/core');
          const state = await invoke<QuickReadRequestState | null>('quick_read_request_state', {
            requestId,
          });
          return state?.lifecycle === 'active';
        },
        onStopRequest: async (requestId) => {
          await invoke('quick_read_request_state', { requestId, action: 'stop' }).catch(() => {});
        },
        onResumeRequest: async (requestId, stateSeq) => {
          const { invoke } = await import('@tauri-apps/api/core');
          return invoke<QuickReadRequestState | null>('quick_read_request_state', {
            requestId,
            stateSeq,
            action: 'resume',
          });
        },
        onPauseRequest: (requestId, stateSeq) =>
          invoke('quick_read_request_state', { requestId, stateSeq, action: 'pause' }),
        onReleaseOwnership: (generation) => {
          void import('@tauri-apps/api/core').then(({ invoke }) =>
            invoke('release_playback_owner', { ownerId: 'quick-read', generation }).catch(() => {}),
          );
        },
        onEarcon: (kind, requestId) => {
          void import('@tauri-apps/api/core').then(({ invoke }) =>
            invoke('quick_read_play_earcon', { kind, requestId }).catch(() => {}),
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
    } catch {
      console.warn('[quick_read] controller_initialization_failed');
      return;
    }

    controller.updateSettings(getQuickReadSettings());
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
              void controller.setRate(savedRate, false);
            }
            await useCustomTTSStore.getState().loadCustomTTSServices(envConfig);
          }
        }
      } catch {
        // Non-fatal: QuickReadController surfaces clear error if no service available.
      }
    })();

    let shownCacheIssue: string | undefined;
    const unsubscribeCache = quickReadAudioCache.subscribe(() => {
      const issue = quickReadAudioCache.getSnapshot().issue;
      if (issue === 'protection_failed' && shownCacheIssue !== issue) {
        void invoke('quick_read_voice_feedback', { code: 'cache_protection_failed' }).catch(
          () => {},
        );
      }
      shownCacheIssue = issue;
    });
    const cacheSweep = setInterval(() => void quickReadAudioCache.sweep(), 60_000);
    let panelSync = Promise.resolve();
    const pushPanelState = () => {
      // Preserve short-lived confirmations and errors in the order the controller emits them.
      const stateJson = JSON.stringify(controller.getPanelState());
      panelSync = panelSync
        .then(async () => {
          if (!cancelled) await invoke('quick_read_sync_state', { stateJson });
        })
        .catch(() => {});
    };

    unsubController = controller.subscribe((snap) => {
      setSnapshot(snap);
      pushPanelState();
    });

    let settingsSync = Promise.resolve();
    const pushSettings = () => {
      const settings = getQuickReadSettings();
      controller.updateSettings(settings);
      settingsSync = settingsSync
        .then(async () => {
          if (cancelled) return;
          const { invoke } = await import('@tauri-apps/api/core');
          await invoke('quick_read_sync_settings', { settingsJson: JSON.stringify(settings) });
        })
        .catch(() => {
          if (!cancelled) window.alert('无法同步随手朗读设置');
        });
      return settingsSync;
    };
    const unsubSettings = subscribeQuickReadSettings(pushSettings);
    let voiceSync = Promise.resolve();
    const pushCatalog = () => {
      const voicesJson = JSON.stringify(quickReadVoiceCatalog.getSnapshot());
      voiceSync = voiceSync
        .then(async () => {
          if (!cancelled) await invoke('quick_read_sync_voices', { voicesJson });
        })
        .catch(() => {});
    };
    unsubCatalog = quickReadVoiceCatalog.subscribe(pushCatalog);
    unsubPrefs = TTSUtils.subscribePreferences(() => quickReadVoiceCatalog.sync());
    const syncCatalog = () => quickReadVoiceCatalog.sync();
    unsubCustomStore = useCustomTTSStore.subscribe(syncCatalog);
    const unsubVoiceLists = subscribeCustomTTSVoicesRefreshed(syncCatalog);
    window.addEventListener('storage', syncCatalog);
    const unsubSettingsStore = useSettingsStore.subscribe(() => {
      if (!useCustomTTSStore.getState().loaded) quickReadVoiceCatalog.sync();
    });
    const systemVoices = invoke<string>('quick_read_system_voices')
      .then((json) => {
        const voices = JSON.parse(json);
        if (!cancelled && Array.isArray(voices)) quickReadVoiceCatalog.setSystemVoices(voices);
      })
      .catch(() => {});
    quickReadVoiceCatalog.sync();
    if (quickReadVoiceCatalog.getSnapshot().catalogRevision) pushCatalog();

    let navigation = Promise.resolve();
    const consumeNavigation = () => {
      navigation = navigation
        .then(async () => {
          if (cancelled) return;
          const destination = await invoke<SettingsDestination | null>(
            'quick_read_settings_navigation',
          );
          if (!destination || cancelled) return;
          controller.setDrawerOpen(false);
          useSettingsStore.setState({
            requestedPanel: 'TTS',
            requestedSubPage: destination === 'custom_tts' ? 'custom-tts' : 'quick-read',
            activeSettingsItemId: destination === 'quick_read' ? 'settings.tts.quickRead' : null,
            isSettingsDialogOpen: true,
          });
        })
        .catch(() => {});
    };

    void (async () => {
      const [{ listen }, { invoke }] = await Promise.all([
        import('@tauri-apps/api/event'),
        import('@tauri-apps/api/core'),
      ]);
      if (cancelled) return;

      const markUnready = () => {
        if (registeredMountEpoch !== null && registeredMountEpoch > 0) {
          void invoke('quick_read_ready', {
            mountEpoch: registeredMountEpoch,
            unready: true,
          }).catch(() => {});
        }
      };
      window.addEventListener('pagehide', markUnready);
      unlisteners.push(() => window.removeEventListener('pagehide', markUnready));

      const inFlightTriggers = new Set<string>();
      const ackTriggerWithRetry = async (requestId: string, epoch: number): Promise<boolean> => {
        const delays = [0, 50, 150, 400];
        for (const delay of delays) {
          if (delay > 0) await waitRetryDelay(delay);
          if (cancelled || registeredMountEpoch !== epoch || epoch <= 0) return false;
          try {
            const acked = await invoke<QuickReadRequestState | null>('quick_read_request_state', {
              requestId,
              action: 'ack',
              mountEpoch: epoch,
            });
            if (acked) {
              ackedTriggers.add(requestId);
              return true;
            }
            return false;
          } catch {
            // Transient IPC throw: keep retrying with bounded backoff.
          }
        }
        return false;
      };

      const deliverTriggerPayload = async (payload: QuickReadTriggerPayload) => {
        const epoch = registeredMountEpoch;
        if (
          epoch === null ||
          epoch <= 0 ||
          ackedTriggers.has(payload.requestId) ||
          inFlightTriggers.has(payload.requestId)
        ) {
          return;
        }
        inFlightTriggers.add(payload.requestId);
        try {
          await servicesLoadedPromise;
          if (cancelled) return;
          // If this mount already accepted playback for the request, only retry the native ACK
          // instead of re-executing controller playback or charging cloud synthesis again.
          if (handledTriggers.has(payload.requestId)) {
            await ackTriggerWithRetry(payload.requestId, epoch);
            return;
          }
          // Query native state before acking so an unmounted/cancelled bridge or IPC error
          // never discards unacked_payload.
          const state = await invoke<QuickReadRequestState | null>('quick_read_request_state', {
            requestId: payload.requestId,
          }).catch(() => null);
          if (cancelled || !state || state.lifecycle === 'cancelled') return;
          let accepted = false;
          const execution = controller.handleTrigger(
            {
              ...payload,
              ...state,
              ...quickReadSourcePrivacy(payload),
            },
            () => {
              accepted = true;
            },
          );
          if (cancelled || !accepted) {
            void execution.catch(() => {});
            return;
          }
          handledTriggers.add(payload.requestId);
          void ackTriggerWithRetry(payload.requestId, epoch);
          void execution.catch(() => {});
        } finally {
          inFlightTriggers.delete(payload.requestId);
        }
      };

      const u1 = await listen<QuickReadTriggerPayload>('quick-read-trigger', ({ payload }) => {
        if (registeredMountEpoch === null) {
          preReadyTriggers.push(payload);
          return;
        }
        void deliverTriggerPayload(payload);
      });
      const u2 = await listen<{ action: string; reason?: string; request?: QuickReadRequestState }>(
        'quick-read-control',
        (evt) => {
          const { action, reason, request } = evt.payload;
          const current = controller.getSnapshot();
          const navigation = action === 'open_drawer';
          const transition = ['begin_extract', 'stop', 'auto_pause'].includes(action);
          if (
            !navigation &&
            !transition &&
            (!request ||
              request.requestId !== current.requestId ||
              request.stateSeq !== current.stateSeq)
          )
            return;
          switch (action) {
            case 'begin_extract':
              if (request) controller.beginExtracting(request);
              break;
            case 'toggle_pause':
              void controller.togglePause();
              break;
            case 'stop':
              if (request) void controller.stop({ nativeState: request });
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
                updateQuickReadSettings({
                  skipCodeBlocks: controller.getSettings().skipCodeBlocks,
                });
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
              if (request) void controller.handleAutoPause(reason, request);
              break;
            default:
              break;
          }
        },
      );
      const u3 = await listen<QuickReadVoiceSelection>('quick-read-select-voice', ({ payload }) => {
        void servicesLoadedPromise
          .then(async () => {
            if (!cancelled) await selectQuickReadVoice(payload);
          })
          .catch((error) => {
            if (!cancelled)
              void invoke('quick_read_voice_feedback', {
                code:
                  error instanceof QuickReadVoiceError ? error.code : 'selected_voice_unavailable',
              }).catch(() => {});
          });
      });
      const u4 = await listen<{ rate: number }>('quick-read-set-rate', (evt) => {
        void controller.setRate(evt.payload.rate);
      });
      const u5 = await listen<{ key: string; value: string }>(
        'quick-read-setting-changed',
        (evt) => {
          const { key, value } = evt.payload;
          const patch = parseNativeSettingChange(key, value);
          if (patch) updateQuickReadSettings(patch);
        },
      );
      const u6 = await listen<{ winnerOwnerId: string; generation: number }>(
        'playback-yield',
        (evt) => {
          if (evt.payload.winnerOwnerId !== 'quick-read') {
            void controller.yieldToOtherOwner(evt.payload.generation);
          }
        },
      );

      const u7 = await listen('quick-read-settings-navigation', consumeNavigation);
      const u8 = await listen<string>('quick-read-refresh-voices', ({ payload }) => {
        void refreshQuickReadLocalVoices(payload).catch((error) => {
          if (!cancelled)
            void invoke('quick_read_voice_feedback', {
              code:
                error instanceof QuickReadVoiceError ? error.code : 'local_catalog_refresh_failed',
            }).catch(() => {});
        });
      });
      const handlers = [u1, u2, u3, u4, u5, u6, u7, u8];
      if (cancelled) {
        handlers.forEach((unlisten) => unlisten());
        return;
      }
      unlisteners.push(...handlers);
      await Promise.all([servicesLoadedPromise, systemVoices]);
      if (cancelled) return;
      quickReadVoiceCatalog.sync();
      pushPanelState();
      // Signal Rust that JS listeners are mounted and let Rust allocate the monotonic mountEpoch.
      await pushSettings();
      const readyDelays = [0, 50, 150, 400];
      let readyResponse: { mountEpoch: number; pending: QuickReadTriggerPayload[] } | null = null;
      for (const delay of readyDelays) {
        if (delay > 0) await waitRetryDelay(delay);
        if (cancelled) return;
        try {
          const ready = await invoke<
            { mountEpoch?: number; pending?: QuickReadTriggerPayload[] } | null | undefined
          >('quick_read_ready', {});
          const assignedEpoch =
            ready && typeof ready.mountEpoch === 'number' ? ready.mountEpoch : 0;
          if (cancelled) {
            if (assignedEpoch > 0) {
              void invoke('quick_read_ready', {
                mountEpoch: assignedEpoch,
                unready: true,
              }).catch(() => {});
            }
            return;
          }
          if (assignedEpoch > 0) {
            readyResponse = {
              mountEpoch: assignedEpoch,
              pending: Array.isArray(ready?.pending) ? ready.pending : [],
            };
            break;
          }
        } catch {
          // Retain preReadyTriggers and retry registration before dispatching any triggers.
        }
      }
      if (!readyResponse || cancelled) return;
      registeredMountEpoch = readyResponse.mountEpoch;
      for (const payload of [...readyResponse.pending, ...preReadyTriggers.splice(0)]) {
        void deliverTriggerPayload(payload);
      }
      consumeNavigation();
    })();

    return () => {
      cancelled = true;
      for (const finish of [...retryWaiters]) finish();
      if (registeredMountEpoch !== null && registeredMountEpoch > 0) {
        void import('@tauri-apps/api/core')
          .then(({ invoke }) =>
            invoke('quick_read_ready', { mountEpoch: registeredMountEpoch, unready: true }),
          )
          .catch(() => {});
      }
      unsubSettings();
      clearInterval(cacheSweep);
      unsubscribeCache();
      unsubController?.();
      unsubPrefs?.();
      unsubCustomStore?.();
      unsubVoiceLists();
      window.removeEventListener('storage', syncCatalog);
      unsubCatalog?.();
      unsubSettingsStore();
      for (const fn of unlisteners) fn();
      controller.dispose();
      if (sharedQuickReadController === controller) sharedQuickReadController = null;
    };
  }, [active, envConfig, appService]);

  if (!active || !snapshot || !controllerRef.current) return null;
  return <QuickReadDrawer controller={controllerRef.current} snapshot={snapshot} />;
};

export default QuickReadBridge;
