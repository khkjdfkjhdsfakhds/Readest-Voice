import { EdgeSpeechTTS } from '@/libs/edgeTTS';
import type { CustomTTSService } from '@/types/customTTS';
import {
  CLOUD_MINIMAX_HD_SERVICE_ID,
  CLOUD_MINIMAX_TURBO_SERVICE_ID,
  digestQuickReadIdentity,
  isLocalOnlyCustomService,
  isMiniMaxCustomService,
  LOCAL_QWEN3_SERVICE_ID,
  LOCAL_VOXCPM2_SERVICE_ID,
  parseCustomVoiceId,
} from '../localVoicePrivacy';
import {
  CUSTOM_TTS_PROVIDER_ID,
  customVoiceId,
  getOfflineCustomVoiceList,
} from '../providers/openaiCompatible';
import { TTSUtils } from '../TTSUtils';
import {
  assertQuickReadPrivacy,
  resolveVoiceTarget,
  type ResolvedVoiceTarget,
} from '../voicePolicy';

export const MAC_SYSTEM_SPEECH = 'mac-system-speech';
export const UNVERSIONED_QUICK_READ_VOICE = 'unversioned-v1';
const SELECTION_KEY = 'readest-quick-read-selected-voice-v2';
const LOCAL_CATALOG_KEY = 'readest-quick-read-local-catalog-v2';
const STALE = '音色目录已变化，请重新打开菜单并选择音色。';
const localEngines: Readonly<Partial<Record<string, string>>> = {
  [LOCAL_VOXCPM2_SERVICE_ID]: 'voxcpm2',
  [LOCAL_QWEN3_SERVICE_ID]: 'qwen3',
};
const serviceGroups = [
  [LOCAL_VOXCPM2_SERVICE_ID, '本地 VoxCPM2'],
  [LOCAL_QWEN3_SERVICE_ID, '本地 Qwen3'],
  [CLOUD_MINIMAX_TURBO_SERVICE_ID, 'MiniMax Turbo'],
  [CLOUD_MINIMAX_HD_SERVICE_ID, 'MiniMax HD'],
] as const;

export interface QuickReadVoiceIdentity {
  engine: string;
  serviceId: string;
  modelId: string;
  voiceId: string;
}

export interface QuickReadVoiceSelection extends QuickReadVoiceIdentity {
  catalogRevision: string;
  voiceVersion: string;
}

interface SavedSelection extends QuickReadVoiceSelection {
  serviceRevision: string;
  label: string;
  lang: string;
}

interface CatalogVoice {
  id: string;
  name: string;
  lang: string;
  version?: string;
}

export interface QuickReadVoiceOption extends QuickReadVoiceSelection {
  label: string;
  lang: string;
  localOnly: boolean;
}

interface VoiceGroup {
  id: string;
  label: string;
  voices: QuickReadVoiceOption[];
  languages?: { label: string; voices: QuickReadVoiceOption[] }[];
  refreshServiceId?: string;
  refreshMessage?: string;
}

export interface QuickReadVoiceCatalogPayload {
  version: 2;
  catalogRevision: string;
  groups: VoiceGroup[];
  selected: QuickReadVoiceSelection | null;
  independent: boolean;
}

export interface FrozenQuickReadTarget extends ResolvedVoiceTarget, QuickReadVoiceSelection {
  serviceId: string;
  service?: Readonly<CustomTTSService>;
  configScopeHash: string;
  paidCloud: boolean;
}

export class QuickReadVoiceError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

type SelectionReadState =
  | { status: 'unset' }
  | { status: 'corrupted' }
  | { status: 'selected'; selection: SavedSelection };

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

const isValidSavedSelection = (value: unknown): value is SavedSelection => {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    isNonEmptyString(candidate['engine']) &&
    isNonEmptyString(candidate['serviceId']) &&
    isNonEmptyString(candidate['modelId']) &&
    isNonEmptyString(candidate['voiceId']) &&
    isNonEmptyString(candidate['voiceVersion']) &&
    isNonEmptyString(candidate['serviceRevision']) &&
    typeof candidate['label'] === 'string' &&
    typeof candidate['lang'] === 'string'
  );
};

const readSelectionState = (): SelectionReadState => {
  let raw: string | null;
  try {
    raw = localStorage.getItem(SELECTION_KEY);
  } catch {
    return { status: 'corrupted' };
  }
  if (raw === null) return { status: 'unset' };
  try {
    const parsed: unknown = JSON.parse(raw);
    return isValidSavedSelection(parsed)
      ? { status: 'selected', selection: parsed }
      : { status: 'corrupted' };
  } catch {
    return { status: 'corrupted' };
  }
};

const read = <T>(key: string, fallback: T): T => {
  try {
    return (JSON.parse(localStorage.getItem(key) ?? 'null') as T | null) ?? fallback;
  } catch {
    return fallback;
  }
};

export const voiceIdentityKey = ({ engine, serviceId, modelId, voiceId }: QuickReadVoiceIdentity) =>
  JSON.stringify([engine, serviceId, modelId, voiceId]);

const configScope = (service?: Readonly<CustomTTSService>): string =>
  digestQuickReadIdentity([
    service?.baseUrl,
    service?.apiKey,
    service?.model,
    service?.instructions,
    service?.responseFormat,
  ]);

const serviceRevision = (service?: Readonly<CustomTTSService>): string =>
  digestQuickReadIdentity([
    configScope(service),
    service?.name,
    service?.voices,
    service?.addedAt,
    service?.updatedAt,
    service?.reincarnation,
  ]);

export const localVoiceCatalogUrl = (service: CustomTTSService): string => {
  const engine = Object.hasOwn(localEngines, service.id) ? localEngines[service.id] : undefined;
  // Match the literal authority and path before URL parsing can normalize alternate IPs or paths.
  const source =
    /^(https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::[1-9][0-9]{0,4})?)(\/engines\/(?:voxcpm2|qwen3)\/v1)(?:\/audio\/(?:speech|voices))?\/?$/.exec(
      service.baseUrl,
    );
  if (
    !engine ||
    service.disabled ||
    service.deletedAt ||
    !source ||
    source[0] !== service.baseUrl ||
    source[2] !== `/engines/${engine}/v1` ||
    isMiniMaxCustomService(service)
  ) {
    throw new QuickReadVoiceError(
      'invalid_local_catalog',
      '只能刷新已启用的本机 VoxCPM2 或 Qwen3 音色。请检查服务地址。',
    );
  }
  try {
    return new URL(`${source[1]}${source[2]}/audio/voices?refresh=1`).href;
  } catch {
    throw new QuickReadVoiceError('invalid_local_catalog', '本地语音服务端口无效。');
  }
};

const edgeVoices: CatalogVoice[] = EdgeSpeechTTS.voices.map((voice) => ({
  id: voice.id,
  name: voice.name,
  lang: voice.lang,
  version: 'edge-neural-v1',
}));

const miniMaxVoices: CatalogVoice[] = [
  { id: 'female-shaonv', name: '少女音', lang: 'zh-CN' },
  { id: 'female-yujie', name: '御姐音', lang: 'zh-CN' },
  { id: 'male-qn-qingse', name: '青涩青年', lang: 'zh-CN' },
  { id: 'male-qn-jingying', name: '精英青年', lang: 'zh-CN' },
];

const inheritedVoiceId = (target: ResolvedVoiceTarget | null): string | undefined =>
  target?.engine === CUSTOM_TTS_PROVIDER_ID
    ? parseCustomVoiceId(target.voiceId)?.voice
    : target?.voiceId.replace(/^edge:/, '');

const languageLabel = (lang: string) => (lang.startsWith('zh') ? `中文（${lang}）` : lang);
const chineseFirst = (a: string, b: string) =>
  Number(b.startsWith('zh')) - Number(a.startsWith('zh')) || a.localeCompare(b);
const matches = (voice: QuickReadVoiceSelection, selected: QuickReadVoiceSelection) =>
  voiceIdentityKey(voice) === voiceIdentityKey(selected) &&
  voice.voiceVersion === selected.voiceVersion;

const isProtectedLocalService = (service: CustomTTSService) =>
  isLocalOnlyCustomService(service) || !!TTSUtils.isRememberedLocalOnlyService?.(service.id);

const freezeQuickReadTarget = (
  target: ResolvedVoiceTarget,
  service: CustomTTSService | undefined,
  catalogRevision: string,
  voiceVersion: string,
  modelId = service?.model || target.engine,
): FrozenQuickReadTarget =>
  Object.freeze({
    ...target,
    serviceId: service?.id ?? target.serviceId ?? target.engine,
    service: service && Object.freeze({ ...service, lastSeenCipher: undefined }),
    modelId,
    voiceVersion,
    catalogRevision,
    configScopeHash: configScope(service),
    paidCloud: target.engine === CUSTOM_TTS_PROVIDER_ID && !target.localOnly,
  });

interface RefreshRecord {
  serviceRevision: string;
  voices: CatalogVoice[];
}
type CatalogRequest = (serviceId: string, url: string) => Promise<unknown>;

export class QuickReadVoiceCatalog {
  #selectionState: SelectionReadState = readSelectionState();
  #local = read<Record<string, RefreshRecord>>(LOCAL_CATALOG_KEY, {});
  #unsavedLocal = new Map<string, RefreshRecord>();
  #unsavedLocalStorageRaw: string | null | undefined;
  #system: CatalogVoice[] = [];
  #messages = new Map<string, string>();
  #listeners = new Set<() => void>();
  #inFlight?: { serviceId: string; done: Promise<void> };
  #signature = '';
  #catalog: QuickReadVoiceCatalogPayload = {
    version: 2,
    catalogRevision: '',
    groups: [],
    selected: null,
    independent: false,
  };

  constructor(private readonly getServices: () => CustomTTSService[]) {}

  getSnapshot = () => this.#catalog;
  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  setSystemVoices(voices: CatalogVoice[]) {
    this.#system = voices;
    this.sync();
  }

  #services() {
    return this.getServices().filter((service) => !service.disabled && !service.deletedAt);
  }

  #entries() {
    return this.#catalog.groups.flatMap((group) => [
      ...group.voices,
      ...(group.languages ?? []).flatMap((language) => language.voices),
    ]);
  }

  #readRawLocalStorage(): string | null | undefined {
    try {
      return typeof localStorage === 'undefined' ? null : localStorage.getItem(LOCAL_CATALOG_KEY);
    } catch {
      return undefined;
    }
  }

  sync(forceRevision = false) {
    this.#selectionState = readSelectionState();
    const currentRaw = this.#readRawLocalStorage();
    if (
      this.#unsavedLocal.size > 0 &&
      currentRaw !== undefined &&
      currentRaw !== this.#unsavedLocalStorageRaw
    ) {
      this.#unsavedLocal.clear();
      this.#unsavedLocalStorageRaw = undefined;
    }
    this.#local = read<Record<string, RefreshRecord>>(LOCAL_CATALOG_KEY, {});
    for (const [id, record] of this.#unsavedLocal) {
      this.#local[id] = record;
    }
    const selectionState = this.#selectionState;
    const selection = selectionState.status === 'selected' ? selectionState.selection : null;
    const services = this.#services();
    const inherited = resolveVoiceTarget(services);
    const ebookVoiceId = inheritedVoiceId(inherited);
    const drafts: VoiceGroup[] = [];
    const add = (
      id: string,
      label: string,
      voices: CatalogVoice[],
      service?: CustomTTSService,
      byLanguage = false,
    ) => {
      const engine = service ? CUSTOM_TTS_PROVIDER_ID : id;
      const isLocal = id === MAC_SYSTEM_SPEECH || !!(service && isProtectedLocalService(service));
      const refreshId = service && Object.hasOwn(localEngines, id) ? id : undefined;
      const seen = new Set<string>();
      const options = voices.flatMap((voice): QuickReadVoiceOption[] => {
        if (!voice.id || seen.has(voice.id)) return [];
        seen.add(voice.id);
        return [
          {
            engine,
            serviceId: id,
            modelId: service?.model || id,
            voiceId: voice.id,
            voiceVersion: voice.version ?? UNVERSIONED_QUICK_READ_VOICE,
            catalogRevision: '',
            label: voice.name,
            lang: voice.lang,
            localOnly: isLocal,
          },
        ];
      });
      const entry: VoiceGroup = { id, label, voices: options, refreshServiceId: refreshId };
      if (byLanguage) {
        const langs = [...new Set(options.map((voice) => voice.lang))].sort(chineseFirst);
        entry.languages = langs.map((lang) => ({
          label: languageLabel(lang),
          voices: options.filter((voice) => voice.lang === lang),
        }));
        entry.voices = [];
      }
      drafts.push(entry);
    };
    const addService = (service: CustomTTSService, label: string) => {
      const dynamic = this.#local[service.id];
      const hasDynamic = dynamic?.serviceRevision === serviceRevision(service);
      const saved = getOfflineCustomVoiceList(service).map((voice) => ({
        id: parseCustomVoiceId(voice.id)!.voice,
        name: voice.name,
        lang: voice.lang,
        version: voice.version,
      }));
      const preset = isMiniMaxCustomService(service) ? miniMaxVoices : [];
      const voices = hasDynamic ? dynamic.voices : saved.length ? saved : [...preset];
      if (
        !hasDynamic &&
        inherited?.serviceId === service.id &&
        ebookVoiceId &&
        !voices.some((voice) => voice.id === ebookVoiceId)
      ) {
        voices.push({ id: ebookVoiceId, name: ebookVoiceId, lang: inherited.lang });
      }
      const savedSelection = selection;
      if (
        !hasDynamic &&
        savedSelection?.serviceId === service.id &&
        savedSelection.serviceRevision === serviceRevision(service) &&
        !voices.some((voice) => voice.id === savedSelection.voiceId)
      ) {
        voices.push({
          id: savedSelection.voiceId,
          name: savedSelection.label,
          lang: savedSelection.lang,
          version: savedSelection.voiceVersion,
        });
      }
      add(service.id, label, voices, service);
    };
    for (const [id, label] of serviceGroups) {
      const service = services.find((item) => item.id === id);
      if (service) addService(service, label);
    }
    add('edge-tts', 'Edge', edgeVoices, undefined, true);
    add(MAC_SYSTEM_SPEECH, '系统语音', this.#system);
    for (const service of services) {
      if (!serviceGroups.some(([id]) => id === service.id)) addService(service, service.name);
    }

    const signature = JSON.stringify([
      drafts,
      services.map((service) => [service.id, serviceRevision(service)]),
      selectionState.status,
      selection,
    ]);
    const revision =
      forceRevision || this.#signature !== signature
        ? crypto.randomUUID()
        : this.#catalog.catalogRevision;
    this.#signature = signature;
    const allVoices = drafts.flatMap((group) => [
      ...group.voices,
      ...(group.languages ?? []).flatMap((lang) => lang.voices),
    ]);
    for (const voice of allVoices) voice.catalogRevision = revision;
    for (const group of drafts) group.refreshMessage = this.#messages.get(group.id);
    const selected = selection
      ? allVoices.find(
          (voice) =>
            matches(voice, selection) &&
            serviceRevision(services.find((service) => service.id === voice.serviceId)) ===
              selection.serviceRevision,
        )
      : selectionState.status === 'corrupted'
        ? undefined
        : allVoices.find(
            (voice) =>
              ((voice.engine === inherited?.engine &&
                voice.serviceId ===
                  (inherited.engine === CUSTOM_TTS_PROVIDER_ID
                    ? inherited.serviceId
                    : inherited.engine)) ||
                (voice.engine === MAC_SYSTEM_SPEECH &&
                  ['web-speech', 'native-tts'].includes(inherited?.engine ?? ''))) &&
              voice.voiceId === ebookVoiceId,
          );
    const catalog: QuickReadVoiceCatalogPayload = {
      version: 2,
      catalogRevision: revision,
      groups: drafts,
      selected: selected ?? null,
      independent: selectionState.status !== 'unset',
    };
    if (JSON.stringify(catalog) === JSON.stringify(this.#catalog)) return;
    this.#catalog = catalog;
    for (const listener of this.#listeners) listener();
  }

  select(selection: QuickReadVoiceSelection): FrozenQuickReadTarget {
    this.sync();
    const voice = this.#entries().find((entry) => matches(entry, selection));
    if (!voice || selection.catalogRevision !== this.#catalog.catalogRevision) {
      throw new QuickReadVoiceError('stale_catalog', STALE);
    }
    const service = this.#services().find((entry) => entry.id === voice.serviceId);
    const target = this.#freeze(voice, service);
    const saved: SavedSelection = {
      engine: voice.engine,
      serviceId: voice.serviceId,
      modelId: voice.modelId,
      voiceId: voice.voiceId,
      catalogRevision: voice.catalogRevision,
      voiceVersion: voice.voiceVersion,
      serviceRevision: serviceRevision(service),
      label: voice.label,
      lang: voice.lang,
    };
    try {
      localStorage.setItem(SELECTION_KEY, JSON.stringify(saved));
    } catch {
      throw new QuickReadVoiceError(
        'save_voice_failed',
        '无法保存随手朗读音色，请检查应用的本地存储。',
      );
    }
    this.#selectionState = { status: 'selected', selection: saved };
    this.sync();
    return target;
  }

  resolve(): FrozenQuickReadTarget | null {
    this.sync();
    const services = this.#services();
    const selectionState = this.#selectionState;
    if (selectionState.status === 'corrupted') {
      throw new QuickReadVoiceError(
        'selected_voice_unavailable',
        '随手朗读独立音色偏好无法读取或已损坏，请重新选择音色。',
      );
    }
    const inherited = selectionState.status === 'selected' ? null : resolveVoiceTarget(services);
    const selected = this.#catalog.selected;
    if (inherited?.localOnly && inherited.engine === CUSTOM_TTS_PROVIDER_ID) {
      assertQuickReadPrivacy(inherited, services);
    }
    if (selected)
      return this.#freeze(
        selected,
        services.find((entry) => entry.id === selected.serviceId),
      );
    if (selectionState.status === 'selected') {
      throw new QuickReadVoiceError(
        'selected_voice_unavailable',
        '随手朗读所选音色已不可用或服务有变更。请检查服务、刷新本地音色，或重新选择。',
      );
    }
    if (!inherited?.voiceId) return null;
    const service = services.find((entry) => entry.id === inherited.serviceId);
    if (inherited.engine === CUSTOM_TTS_PROVIDER_ID) {
      const record = service && this.#local[service.id];
      if (
        record &&
        record.serviceRevision === serviceRevision(service) &&
        !record.voices.some((voice) => voice.id === inheritedVoiceId(inherited))
      ) {
        throw new QuickReadVoiceError(
          'selected_voice_unavailable',
          '电子书默认的本地音色已从目录移除，请重新选择音色。',
        );
      }
      assertQuickReadPrivacy(
        {
          ...inherited,
          localOnly: inherited.localOnly || !!(service && isProtectedLocalService(service)),
        },
        service ? [service] : [],
      );
      if (service && Object.hasOwn(localEngines, service.id)) localVoiceCatalogUrl(service);
    }
    if (inherited.engine === 'web-speech' || inherited.engine === 'native-tts') {
      const voice = this.#entries().find(
        (entry) => entry.engine === MAC_SYSTEM_SPEECH && entry.voiceId === inherited.voiceId,
      );
      if (voice) return this.#freeze(voice);
      throw new QuickReadVoiceError(
        'system_voice_unavailable',
        '电子书默认的系统音色不可用，请在随手朗读设置里选择已安装的系统语音。',
      );
    }
    return freezeQuickReadTarget(
      { ...inherited, voiceId: inheritedVoiceId(inherited) ?? inherited.voiceId },
      service,
      this.#catalog.catalogRevision,
      UNVERSIONED_QUICK_READ_VOICE,
    );
  }

  #freeze(voice: QuickReadVoiceSelection, service?: CustomTTSService): FrozenQuickReadTarget {
    const option = this.#entries().find((entry) => matches(entry, voice));
    const label =
      this.#catalog.groups.find((group) => group.id === voice.serviceId)?.label ?? voice.engine;
    const target: ResolvedVoiceTarget = {
      ...voice,
      label,
      lang: option?.lang || 'zh-CN',
      localOnly:
        voice.engine === MAC_SYSTEM_SPEECH || !!(service && isProtectedLocalService(service)),
      isMiniMax: !!(service && isMiniMaxCustomService(service)),
    };
    if (voice.engine === CUSTOM_TTS_PROVIDER_ID) {
      assertQuickReadPrivacy(
        { ...target, voiceId: customVoiceId(voice.serviceId, voice.voiceId) },
        service ? [service] : [],
      );
      if (service && Object.hasOwn(localEngines, service.id)) localVoiceCatalogUrl(service);
    }
    return freezeQuickReadTarget(
      target,
      service,
      voice.catalogRevision,
      voice.voiceVersion,
      voice.modelId,
    );
  }

  refresh(serviceId: string, request: CatalogRequest): Promise<void> {
    const service = this.#services().find((entry) => entry.id === serviceId);
    if (!service)
      return Promise.reject(
        new QuickReadVoiceError('invalid_local_catalog', '本地语音服务已停用或删除。'),
      );
    let url: string;
    try {
      url = localVoiceCatalogUrl(service);
    } catch (error) {
      return Promise.reject(error);
    }
    if (this.#inFlight) {
      return this.#inFlight.serviceId === serviceId
        ? this.#inFlight.done
        : Promise.reject(
            new QuickReadVoiceError('local_catalog_busy', '另一项本地音色正在刷新，请稍候。'),
          );
    }
    const revision = serviceRevision(service);
    const model = service.model;
    this.#messages.set(serviceId, '正在刷新本地音色…');
    const done = Promise.resolve().then(async () => {
      try {
        const body = (await request(serviceId, url)) as {
          engine?: unknown;
          model?: unknown;
          voices?: unknown;
        };
        if (
          body?.engine !== localEngines[serviceId] ||
          body.model !== model ||
          !Array.isArray(body.voices)
        ) {
          throw new Error('invalid_catalog');
        }
        const voices = body.voices.map((entry): CatalogVoice => {
          if (
            !entry ||
            typeof entry.id !== 'string' ||
            !entry.id.trim() ||
            typeof entry.name !== 'string' ||
            typeof entry.lang !== 'string' ||
            typeof entry.version !== 'string' ||
            !entry.version.trim()
          )
            throw new Error('invalid_voice');
          return { id: entry.id, name: entry.name, lang: entry.lang, version: entry.version };
        });
        if (new Set(voices.map((voice) => voice.id)).size !== voices.length)
          throw new Error('duplicate_voice');
        const current = this.#services().find((entry) => entry.id === serviceId);
        if (!current || revision !== serviceRevision(current)) throw new Error('service_changed');
        const record = { serviceRevision: revision, voices };
        this.#local[serviceId] = record;
        try {
          localStorage.setItem(LOCAL_CATALOG_KEY, JSON.stringify(this.#local));
          this.#unsavedLocal.delete(serviceId);
          this.#unsavedLocalStorageRaw = undefined;
        } catch {
          /* Keep the valid in-memory result. */
          this.#unsavedLocalStorageRaw = this.#readRawLocalStorage();
          this.#unsavedLocal.set(serviceId, record);
        }
        this.#messages.set(
          serviceId,
          voices.length ? '本地音色已刷新' : '已刷新，服务当前没有可用音色',
        );
        this.sync(true);
      } catch {
        this.#messages.set(serviceId, '刷新失败，已保留上次可用目录。请检查本地语音服务。');
        this.sync();
        throw new QuickReadVoiceError(
          'local_catalog_refresh_failed',
          this.#messages.get(serviceId)!,
        );
      } finally {
        this.#inFlight = undefined;
      }
    });
    this.#inFlight = { serviceId, done };
    this.sync();
    return done;
  }
}
