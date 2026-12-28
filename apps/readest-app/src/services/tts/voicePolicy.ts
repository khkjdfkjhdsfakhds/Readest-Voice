import type { CustomTTSService } from '@/types/customTTS';
import {
  CLOUD_MINIMAX_HD_SERVICE_ID,
  CLOUD_MINIMAX_TURBO_SERVICE_ID,
  isLocalOnlyCustomService,
  isLocalOnlyServiceId,
  isMiniMaxCustomService,
  LOCAL_QWEN3_SERVICE_ID,
  LOCAL_VOXCPM2_SERVICE_ID,
  parseCustomVoiceId,
  TTSVoiceFatalError,
} from './localVoicePrivacy';
import { CUSTOM_TTS_PROVIDER_ID } from './providers/openaiCompatible';
import { TTSUtils } from './TTSUtils';
import { MULTILINGUAL_LANG } from './types';

export interface ResolvedVoiceTarget {
  engine: string; // 'custom-tts' | 'edge-tts' | 'web-speech'
  voiceId: string;
  lang: string;
  serviceId?: string;
  label: string;
  localOnly: boolean;
  isMiniMax: boolean;
}

export const describeCustomServiceBadge = (
  service: Pick<CustomTTSService, 'id' | 'name' | 'baseUrl'> | null | undefined,
  serviceId?: string,
): string => {
  const id = service?.id ?? serviceId ?? '';
  if (id === LOCAL_VOXCPM2_SERVICE_ID) return 'VoxCPM2';
  if (id === LOCAL_QWEN3_SERVICE_ID) return 'Qwen3';
  if (id === CLOUD_MINIMAX_TURBO_SERVICE_ID) return 'MiniMax Turbo';
  if (id === CLOUD_MINIMAX_HD_SERVICE_ID) return 'MiniMax HD';
  if (service?.name) {
    return service.name.replace(/^(本机离线|云端)\s*·\s*/u, '').slice(0, 16);
  }
  return id || '自定义语音';
};

export const isTargetLocalOnly = (
  engine: string,
  voiceId: string,
  services: CustomTTSService[],
): boolean => {
  if (engine !== CUSTOM_TTS_PROVIDER_ID) return false;
  const parsed = parseCustomVoiceId(voiceId);
  if (!parsed) return false;
  const service = services.find((s) => s.id === parsed.serviceId && !s.deletedAt && !s.disabled);
  if (service) return isLocalOnlyCustomService(service);
  return (
    isLocalOnlyServiceId(parsed.serviceId, services) ||
    !!TTSUtils.isRememberedLocalOnlyService?.(parsed.serviceId)
  );
};

export const isTargetMiniMax = (
  engine: string,
  voiceId: string,
  services: CustomTTSService[],
): boolean => {
  if (engine !== CUSTOM_TTS_PROVIDER_ID) return false;
  const parsed = parseCustomVoiceId(voiceId);
  if (!parsed) return false;
  const service = services.find((s) => s.id === parsed.serviceId && !s.deletedAt && !s.disabled);
  if (service) return isMiniMaxCustomService(service);
  return (
    parsed.serviceId === CLOUD_MINIMAX_TURBO_SERVICE_ID ||
    parsed.serviceId === CLOUD_MINIMAX_HD_SERVICE_ID
  );
};

/**
 * Resolves the active voice target for Quick-Read using global defaults and
 * strict privacy metadata. Note: `127.0.0.1:18765/engines/minimax-*` is CLOUD,
 * never local-only.
 */
export const resolveVoiceTarget = (
  services: CustomTTSService[],
  options?: { overrideVoiceId?: string; overrideEngine?: string; lang?: string },
): ResolvedVoiceTarget | null => {
  const lang = options?.lang || 'zh-CN';

  if (options?.overrideVoiceId) {
    const vid = options.overrideVoiceId;
    const engine =
      options.overrideEngine ||
      (parseCustomVoiceId(vid) &&
      services.some(
        (s) => s.id === parseCustomVoiceId(vid)?.serviceId && !s.deletedAt && !s.disabled,
      )
        ? CUSTOM_TTS_PROVIDER_ID
        : /^([a-z]{2}-[A-Z]{2}-.+Neural|edge:)/.test(vid)
          ? 'edge-tts'
          : CUSTOM_TTS_PROVIDER_ID);
    const parsed = parseCustomVoiceId(vid);
    const service =
      engine === CUSTOM_TTS_PROVIDER_ID && parsed
        ? services.find((s) => s.id === parsed.serviceId && !s.deletedAt && !s.disabled)
        : undefined;
    const localOnly = isTargetLocalOnly(engine, vid, services);
    const isMiniMax = isTargetMiniMax(engine, vid, services);
    const label =
      engine === CUSTOM_TTS_PROVIDER_ID
        ? describeCustomServiceBadge(service, parsed?.serviceId)
        : engine === 'edge-tts'
          ? 'Edge 语音'
          : '系统语音';
    return {
      engine,
      voiceId: vid.replace(/^edge:/, ''),
      lang,
      serviceId: parsed?.serviceId,
      label,
      localOnly,
      isMiniMax,
    };
  }

  const globalDefault = TTSUtils.getGlobalDefaultVoice();
  if (globalDefault?.voiceId && globalDefault.engine) {
    const parsed = parseCustomVoiceId(globalDefault.voiceId);
    const service =
      globalDefault.engine === CUSTOM_TTS_PROVIDER_ID && parsed
        ? services.find((s) => s.id === parsed.serviceId && !s.deletedAt && !s.disabled)
        : undefined;
    const localOnly =
      Boolean(globalDefault.localOnly) ||
      isTargetLocalOnly(globalDefault.engine, globalDefault.voiceId, services);
    const isMiniMax = isTargetMiniMax(globalDefault.engine, globalDefault.voiceId, services);
    const label =
      globalDefault.engine === CUSTOM_TTS_PROVIDER_ID
        ? describeCustomServiceBadge(service, parsed?.serviceId)
        : globalDefault.engine === 'edge-tts'
          ? 'Edge 语音'
          : '系统语音';
    return {
      engine: globalDefault.engine,
      voiceId: globalDefault.voiceId,
      lang: globalDefault.lang || lang || MULTILINGUAL_LANG,
      serviceId: parsed?.serviceId,
      label,
      localOnly,
      isMiniMax,
    };
  }

  // Fallback to preferred custom / client selection saved by user
  const prefClient =
    TTSUtils.getPreferredClient(lang) ?? TTSUtils.getPreferredClient(MULTILINGUAL_LANG);
  if (prefClient === CUSTOM_TTS_PROVIDER_ID) {
    const prefVoice =
      TTSUtils.getPreferredVoice(CUSTOM_TTS_PROVIDER_ID, lang) ??
      TTSUtils.getPreferredVoice(CUSTOM_TTS_PROVIDER_ID, MULTILINGUAL_LANG);
    if (prefVoice) {
      return resolveVoiceTarget(services, {
        overrideEngine: CUSTOM_TTS_PROVIDER_ID,
        overrideVoiceId: prefVoice,
        lang,
      });
    }
  }
  if (prefClient === 'edge-tts') {
    const prefEdge =
      TTSUtils.getPreferredVoice('edge-tts', lang) ??
      TTSUtils.getPreferredVoice('edge-tts', MULTILINGUAL_LANG) ??
      'zh-CN-XiaoxiaoNeural';
    return {
      engine: 'edge-tts',
      voiceId: prefEdge,
      lang,
      label: 'Edge 语音',
      localOnly: false,
      isMiniMax: false,
    };
  }

  // Safe default: if a local VoxCPM2 or Qwen3 service is enabled, pick it (never silently default to billed MiniMax).
  const localService =
    services.find((s) => !s.deletedAt && !s.disabled && s.id === LOCAL_VOXCPM2_SERVICE_ID) ??
    services.find((s) => !s.deletedAt && !s.disabled && s.id === LOCAL_QWEN3_SERVICE_ID);
  if (localService) {
    const saved =
      TTSUtils.getPreferredVoice(CUSTOM_TTS_PROVIDER_ID, lang) ??
      TTSUtils.getPreferredVoice(CUSTOM_TTS_PROVIDER_ID, MULTILINGUAL_LANG);
    const voiceId = saved && saved.startsWith(`${localService.id}:`) ? saved : '';
    return {
      engine: CUSTOM_TTS_PROVIDER_ID,
      voiceId,
      lang,
      serviceId: localService.id,
      label: describeCustomServiceBadge(localService),
      localOnly: true,
      isMiniMax: false,
    };
  }

  return null;
};

/**
 * Enforces fail-closed local privacy before any synthesis dispatch.
 * Throws `TTSVoiceFatalError` if a local-only target is disabled, misconfigured,
 * or redirected away from loopback.
 */
export const assertQuickReadPrivacy = (
  target: ResolvedVoiceTarget,
  services: CustomTTSService[],
): CustomTTSService | null => {
  if (target.engine !== CUSTOM_TTS_PROVIDER_ID) {
    if (target.localOnly) {
      throw new TTSVoiceFatalError('local_privacy_blocked', '已阻止本地离线音色回退到云端引擎。', {
        serviceId: target.serviceId,
        voiceId: target.voiceId,
        localOnly: true,
      });
    }
    return null;
  }

  const parsed = parseCustomVoiceId(target.voiceId);
  const serviceId = parsed?.serviceId ?? target.serviceId;
  const service = services.find((s) => s.id === serviceId && !s.deletedAt && !s.disabled) ?? null;

  if (!service) {
    if (target.localOnly) {
      throw new TTSVoiceFatalError(
        'local_service_disabled',
        '所选本地语音服务不可用或已禁用，已暂停朗读且不会发送至云端。',
        { serviceId, voiceId: target.voiceId, localOnly: true },
      );
    }
    throw new TTSVoiceFatalError('service_error', '所选云端语音服务已被停用或删除，已暂停朗读。', {
      serviceId,
      voiceId: target.voiceId,
      localOnly: false,
    });
  }

  if (target.localOnly && !isLocalOnlyCustomService(service)) {
    throw new TTSVoiceFatalError(
      'local_privacy_blocked',
      '所选本地离线服务地址已被修改为非本地地址，已拦截请求以保护隐私。',
      { serviceId: service.id, voiceId: target.voiceId, localOnly: true },
    );
  }

  return service;
};
