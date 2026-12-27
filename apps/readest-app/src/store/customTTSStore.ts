import { create } from 'zustand';
import type { EnvConfigType } from '@/services/environment';
import type { CustomTTSService } from '@/types/customTTS';
import { useSettingsStore } from './settingsStore';
import { getReplicaPersistEnv } from '@/services/sync/replicaPersist';
import { publishReplicaDelete, publishReplicaUpsert } from '@/services/sync/replicaPublish';
import { CUSTOM_TTS_KIND } from '@/services/sync/adapters/customTTS';
import {
  getCanonicalLocalOnlyBaseUrl,
  notifyCustomTTSVoicesRefreshed,
} from '@/services/tts/localVoicePrivacy';

type ServiceInput = Omit<CustomTTSService, 'id' | 'addedAt' | 'updatedAt'>;

const replace = (list: CustomTTSService[], service: CustomTTSService) =>
  list.some((s) => s.id === service.id)
    ? list.map((s) => (s.id === service.id ? service : s))
    : [...list, service];

const markDeleted = (list: CustomTTSService[], id: string) =>
  list.map((s) =>
    s.id === id ? { ...s, deletedAt: Math.max(Date.now(), (s.updatedAt ?? 0) + 1) } : s,
  );

const normalizedServiceOrigin = (baseUrl: string | undefined): string => {
  const trimmed = (baseUrl ?? '').trim();
  if (!trimmed) return '';
  try {
    return new URL(trimmed).origin.toLowerCase();
  } catch {
    return trimmed.toLowerCase();
  }
};

const persist = () => {
  const env = getReplicaPersistEnv();
  if (env) void useCustomTTSStore.getState().saveCustomTTSServices(env);
};

interface CustomTTSState {
  services: CustomTTSService[];
  loaded: boolean;

  addService(input: ServiceInput): CustomTTSService;
  updateService(id: string, patch: Partial<ServiceInput>): void;
  removeService(id: string): void;

  /** Replica pull: apply without republishing. */
  applyRemoteService(service: CustomTTSService): void;
  softDeleteService(id: string): void;

  loadCustomTTSServices(envConfig: EnvConfigType): Promise<void>;
  saveCustomTTSServices(envConfig: EnvConfigType): Promise<void>;
}

export const useCustomTTSStore = create<CustomTTSState>((set, get) => ({
  services: [],
  loaded: false,

  addService: (input) => {
    const now = Date.now();
    const service: CustomTTSService = {
      ...input,
      id: crypto.randomUUID(),
      addedAt: now,
      updatedAt: now,
      reincarnation: Math.random().toString(36).slice(2),
    };
    set((state) => ({ services: [...state.services, service] }));
    void publishReplicaUpsert(CUSTOM_TTS_KIND, service, service.id, service.reincarnation);
    return service;
  },

  updateService: (id, patch) => {
    const old = get().services.find((s) => s.id === id && !s.deletedAt);
    if (!old) return;
    const lockedBaseUrl = getCanonicalLocalOnlyBaseUrl(id);
    const service = {
      ...old,
      ...patch,
      ...(lockedBaseUrl ? { baseUrl: lockedBaseUrl } : {}),
      updatedAt: Math.max(Date.now(), (old.updatedAt ?? 0) + 1),
    };
    set((state) => ({ services: replace(state.services, service) }));
    void publishReplicaUpsert(CUSTOM_TTS_KIND, service, id, service.reincarnation);
  },

  removeService: (id) => {
    set((state) => ({ services: markDeleted(state.services, id) }));
    void publishReplicaDelete(CUSTOM_TTS_KIND, id);
  },

  applyRemoteService: (remote) => {
    const old = get().services.find((s) => s.id === remote.id);
    const prevDeletedAt =
      old?.deletedAt ?? useSettingsStore.getState().settings?.customTTSDeletedIds?.[remote.id] ?? 0;
    // A row pushed while the publisher's CryptoSession was locked carries no
    // apiKey; keep the local one instead of wiping it.
    const lockedBaseUrl = getCanonicalLocalOnlyBaseUrl(remote.id);
    const resolvedBaseUrl = lockedBaseUrl ?? remote.baseUrl;
    const baseUrlChanged =
      !!old && normalizedServiceOrigin(old.baseUrl) !== normalizedServiceOrigin(resolvedBaseUrl);
    const service: CustomTTSService = {
      ...remote,
      ...(lockedBaseUrl ? { baseUrl: lockedBaseUrl } : {}),
      apiKey: remote.apiKey ?? (baseUrlChanged ? undefined : old?.apiKey),
      lastSeenCipher: baseUrlChanged
        ? remote.lastSeenCipher
        : (remote.lastSeenCipher ?? old?.lastSeenCipher),
      updatedAt:
        prevDeletedAt > 0 ? Math.max(remote.updatedAt, prevDeletedAt + 1) : remote.updatedAt,
      deletedAt: undefined,
    };
    set((state) => ({ services: replace(state.services, service) }));
    persist();
  },

  softDeleteService: (id) => {
    if (!get().services.some((s) => s.id === id && !s.deletedAt)) return;
    set((state) => ({ services: markDeleted(state.services, id) }));
    persist();
  },

  loadCustomTTSServices: async () => {
    const { settings } = useSettingsStore.getState();
    set({ services: settings?.customTTSServices ?? [], loaded: true });
  },

  saveCustomTTSServices: async (envConfig) => {
    const { settings, setSettings, saveSettings } = useSettingsStore.getState();
    const all = get().services;
    // Tombstones stay in memory for the pull orchestrator and their timestamps
    // are recorded in `customTTSDeletedIds` so stale multi-window saves cannot
    // resurrect deleted presets.
    settings.customTTSServices = all.filter((s) => !s.deletedAt);
    const deleted = all.filter((s) => typeof s.deletedAt === 'number' && s.deletedAt > 0);
    if (deleted.length > 0 || settings.customTTSDeletedIds) {
      const nextDeleted: Record<string, number> = { ...(settings.customTTSDeletedIds ?? {}) };
      for (const s of deleted) {
        nextDeleted[s.id] = Math.max(nextDeleted[s.id] ?? 0, s.deletedAt!);
      }
      settings.customTTSDeletedIds = nextDeleted;
    }
    setSettings(settings);
    notifyCustomTTSVoicesRefreshed();
    await saveSettings(envConfig, settings);
  },
}));

/** Hydrates the store from settings once; later changes flow through the store. */
export const ensureCustomTTSServicesLoaded = (envConfig: EnvConfigType): void => {
  if (!useCustomTTSStore.getState().loaded) {
    void useCustomTTSStore.getState().loadCustomTTSServices(envConfig);
  }
};

/** Pull-side lookup that also checks persisted settings before the store hydrates. */
export const findCustomTTSService = (id: string): CustomTTSService | undefined =>
  useCustomTTSStore.getState().services.find((s) => s.id === id) ??
  useSettingsStore.getState().settings?.customTTSServices?.find((s) => s.id === id);

/** Services whose voices Read Aloud offers. */
export const getEnabledCustomTTSServices = (): CustomTTSService[] => {
  const { loaded, services } = useCustomTTSStore.getState();
  const list = loaded ? services : (useSettingsStore.getState().settings?.customTTSServices ?? []);
  return list.filter((s) => !s.deletedAt && !s.disabled);
};
