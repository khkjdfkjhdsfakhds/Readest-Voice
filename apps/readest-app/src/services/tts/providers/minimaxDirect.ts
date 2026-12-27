import { getAIFetch } from '@/services/ai/utils/httpFetch';
import type { CustomTTSService } from '@/types/customTTS';
import { TTSVoiceFatalError } from '../localVoicePrivacy';

export interface MiniMaxListedVoice {
  name: string;
  lang: 'zh-CN' | 'zh-HK';
  label: string;
  gender?: 'female' | 'male';
  version: string;
}

export type DirectMiniMaxVoicesResult =
  | { status: 'ok'; voices: MiniMaxListedVoice[] }
  | { status: 'missing_key'; voices: [] }
  | { status: 'invalid_key'; voices: [] }
  | { status: 'offline'; voices: [] };

const MINIMAX_AUTH_STATUS_CODES = new Set([1004, 2049]);
const RE_HAS_CJK = /[\u4e00-\u9fff]/;
const RE_CANTONESE = /粤语|广东话/i;
const RE_FOREIGN_PREFIX =
  /^(?:English|Japanese|Korean|Spanish|Portuguese|French|German|Russian|Italian|Arabic|Turkish|Indonesian|Vietnamese|Thai|Dutch|Polish|Ukrainian|Czech|Greek|Finnish|Romanian|Hindi|Tamil|Malay|Swedish|Norwegian|Danish|Hungarian|Hebrew|Persian)(?:[_\s-]|$)/i;
const RE_MANDARIN_PREFIX =
  /^(?:Chinese\s*\(Mandarin\)|Mandarin_|male-qn-|female-|presenter_|audiobook_|clever_|cute_|lovely_|bingjiao_|junlang_|chunzhen_|lengdan_|badao_|tianxin_|qiaopi_|wumei_|diadia_|danya_|shangwu_|xiaoyi_|yujie_|qingse_)/i;

const RE_FEMALE_ZH =
  /(?:女声|女性|少女|御姐|姐姐|学姐|学妹|闺蜜|大婶|空姐|小姐|阿姨|奶奶|姑娘|女孩|女童|甜心|萌妹|淑女|女士|女主持|主播女|女)/;
const RE_MALE_ZH =
  /(?:男声|男性|青年|大叔|少年|男孩|男童|先生|学长|学弟|弟弟|男友|少爷|大爷|小哥|竹马|爷爷|绅士|帅哥|小伙|老翁|男主持|主播男|男)/;

const FEMALE_EN_TOKENS = new Set([
  'female',
  'woman',
  'women',
  'girl',
  'lady',
  'queen',
  'princess',
  'sister',
  'miss',
  'antie',
  'auntie',
  'bestie',
  'shaonv',
  'yujie',
  'tianmei',
  'chengshu',
  'xuemei',
  'xuejie',
  'mengmei',
  'xiaoling',
  'f',
]);

const MALE_EN_TOKENS = new Set([
  'male',
  'man',
  'boy',
  'gentleman',
  'king',
  'prince',
  'uncle',
  'brother',
  'qingse',
  'jingying',
  'badao',
  'didi',
  'xuedi',
  'nanyou',
  'xiongzhang',
  'shaoye',
  'm',
]);

const MINIMAX_RECOMMENDED_VOICE_ID = 'Chinese (Mandarin)_Wise_Women';

export const isHttpsBaseUrl = (baseUrl: string | null | undefined): boolean => {
  if (!baseUrl) return false;
  try {
    return new URL(baseUrl).protocol === 'https:';
  } catch {
    return false;
  }
};

export const assertDirectMiniMaxHttps = (baseUrl: string): void => {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new TTSVoiceFatalError(
      'service_error',
      'Direct MiniMax API requires a valid HTTPS base URL',
      { localOnly: false },
    );
  }
  if (parsed.protocol !== 'https:') {
    throw new TTSVoiceFatalError('service_error', 'Direct MiniMax API requires HTTPS (https://)', {
      localOnly: false,
    });
  }
};

export const minimaxVoicesEndpoint = (baseUrl: string): string =>
  `${new URL(baseUrl).origin}/v1/get_voice`;

export const minimaxSpeechEndpoint = (baseUrl: string): string =>
  `${new URL(baseUrl).origin}/v1/t2a_v2`;

export const detectMiniMaxChineseLocale = (
  voiceId: string,
  voiceName = '',
  description = '',
): 'zh-CN' | 'zh-HK' | null => {
  const vid = voiceId.trim();
  const vname = voiceName.trim();
  const desc = description.trim();

  if (
    vid.toLowerCase().startsWith('cantonese') ||
    RE_CANTONESE.test(vname) ||
    RE_CANTONESE.test(desc)
  ) {
    return 'zh-HK';
  }
  if (RE_FOREIGN_PREFIX.test(vid)) {
    return null;
  }
  if (RE_MANDARIN_PREFIX.test(vid) || RE_HAS_CJK.test(vname)) {
    return 'zh-CN';
  }
  return null;
};

export const inferMiniMaxVoiceGender = (
  voiceId: string,
  voiceName = '',
  extraText = '',
): 'female' | 'male' | undefined => {
  if (/[(（]\s*F\s*[)）]/i.test(voiceId)) return 'female';
  if (/[(（]\s*M\s*[)）]/i.test(voiceId)) return 'male';

  if (RE_FEMALE_ZH.test(voiceName)) return 'female';
  if (RE_MALE_ZH.test(voiceName)) return 'male';

  // Strip 'Mandarin' / 'Cantonese' before tokenizing so 'Mandarin' never matches 'man'.
  const stripped = voiceId.replace(/Chinese\s*\(Mandarin\)|Mandarin|Cantonese/gi, ' ');
  const tokens = stripped
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((t) => t.toLowerCase());
  if (tokens.some((t) => FEMALE_EN_TOKENS.has(t))) return 'female';
  if (tokens.some((t) => MALE_EN_TOKENS.has(t))) return 'male';

  if (extraText) {
    if (RE_FEMALE_ZH.test(extraText)) return 'female';
    if (RE_MALE_ZH.test(extraText)) return 'male';
  }
  return undefined;
};

export const isMiniMaxAuthError = (statusCode: unknown, statusMsg = ''): boolean => {
  if (typeof statusCode === 'number' && MINIMAX_AUTH_STATUS_CODES.has(statusCode)) {
    return true;
  }
  return /invalid api key|unauthorized|token expired|login fail|secret key/i.test(statusMsg);
};

// Lightweight non-cryptographic FNV-1a digest for catalog versioning (WebKit/node
// synchronous helper so cache keys don't require SubtleCrypto await).
const shortCatalogDigest = (payload: string): string => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < payload.length; i++) {
    hash ^= payload.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
};

export const parseMiniMaxVoiceCatalog = (
  body: unknown,
  modelName = 'speech-2.8-turbo',
): MiniMaxListedVoice[] => {
  if (!body || typeof body !== 'object') return [];
  const rec = body as Record<string, unknown>;
  const rawItems: Record<string, unknown>[] = [];
  for (const fieldName of ['system_voice', 'voice_cloning', 'voice_generation'] as const) {
    const val = rec[fieldName];
    if (Array.isArray(val)) {
      for (const entry of val) {
        if (entry && typeof entry === 'object') {
          rawItems.push(entry as Record<string, unknown>);
        }
      }
    }
  }

  const seen = new Set<string>();
  const parsed: Array<{
    vid: string;
    label: string;
    lang: 'zh-CN' | 'zh-HK';
    gender?: 'female' | 'male';
  }> = [];

  for (const item of rawItems) {
    const vid = typeof item['voice_id'] === 'string' ? item['voice_id'].trim() : '';
    if (!vid || seen.has(vid)) continue;
    const vname = typeof item['voice_name'] === 'string' ? item['voice_name'].trim() : '';
    const descRaw = item['description'];
    const desc = Array.isArray(descRaw)
      ? descRaw.filter(Boolean).map(String).join(' ')
      : typeof descRaw === 'string'
        ? descRaw
        : '';

    const locale = detectMiniMaxChineseLocale(vid, vname, desc);
    if (!locale) continue;
    seen.add(vid);
    let label = vname || vid;
    if (locale === 'zh-HK' && !label.includes('粤语')) {
      label = `${label} (粤语)`;
    }
    const gender = inferMiniMaxVoiceGender(vid, vname, desc);
    parsed.push({ vid, label, lang: locale, ...(gender ? { gender } : {}) });
  }

  // Sort Wise_Women first, then zh-CN, then zh-HK (preserving relative order within group).
  const rankOf = (item: (typeof parsed)[number]): number =>
    item.vid === MINIMAX_RECOMMENDED_VOICE_ID ? 0 : item.lang === 'zh-CN' ? 1 : 2;
  parsed.sort((a, b) => rankOf(a) - rankOf(b));

  const digest = shortCatalogDigest(JSON.stringify(parsed));
  const version = `${modelName}:${digest}`;

  return parsed.map((item) => ({
    name: item.vid,
    label: item.label,
    lang: item.lang,
    ...(item.gender ? { gender: item.gender } : {}),
    version,
  }));
};

export const buildDirectMiniMaxSpeechBody = (
  service: Pick<CustomTTSService, 'model' | 'responseFormat'>,
  voice: string,
  text: string,
) => ({
  model: service.model || 'speech-2.8-turbo',
  text,
  stream: false,
  voice_setting: {
    voice_id: voice,
    // Rate is always applied client-side via WebAudio time-stretch so cached
    // synthesis remains rate-independent across 0.5x-3.0x adjustments.
    speed: 1,
    vol: 1,
    pitch: 0,
  },
  audio_setting: {
    sample_rate: 32000,
    bitrate: 128000,
    format: service.responseFormat === 'wav' ? 'wav' : 'mp3',
    channel: 1,
  },
  output_format: 'hex',
});

export const decodeHexAudio = (hex: string): ArrayBuffer => {
  const cleaned = hex.trim();
  if (!cleaned || cleaned.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(cleaned)) {
    throw new Error('MiniMax returned invalid hex audio');
  }
  const bytes = new Uint8Array(cleaned.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
  }
  if (bytes.byteLength === 0) {
    throw new Error('MiniMax decoded empty audio bytes');
  }
  return bytes.buffer;
};

export const decodeDirectMiniMaxSpeechResponse = (
  body: unknown,
  service: Pick<CustomTTSService, 'id' | 'name'>,
  voiceId: string,
): ArrayBuffer => {
  if (!body || typeof body !== 'object') {
    throw new Error(`${service.name}: MiniMax returned invalid JSON payload`);
  }
  const rec = body as {
    base_resp?: { status_code?: unknown; status_msg?: unknown };
    data?: { audio?: unknown };
  };
  const statusCode = rec.base_resp?.status_code;
  const statusMsg = typeof rec.base_resp?.status_msg === 'string' ? rec.base_resp.status_msg : '';
  if (typeof statusCode === 'number' && statusCode !== 0) {
    if (isMiniMaxAuthError(statusCode, statusMsg)) {
      throw new TTSVoiceFatalError(
        'minimax_credentials_invalid',
        `${service.name}: MiniMax credentials rejected or expired (code ${statusCode}${statusMsg ? `: ${statusMsg}` : ''})`,
        { serviceId: service.id, voiceId, localOnly: false },
      );
    }
    throw new TTSVoiceFatalError(
      'service_error',
      `${service.name}: MiniMax API error ${statusCode}${statusMsg ? `: ${statusMsg}` : ''}`,
      { serviceId: service.id, voiceId, localOnly: false },
    );
  }
  const hexAudio = rec.data?.audio;
  if (typeof hexAudio !== 'string' || !hexAudio.trim()) {
    throw new Error(`${service.name}: MiniMax returned empty audio payload`);
  }
  return decodeHexAudio(hexAudio);
};

export const requestDirectMiniMaxVoices = async (
  service: Pick<CustomTTSService, 'id' | 'name' | 'baseUrl' | 'apiKey' | 'model'>,
  signal: AbortSignal,
): Promise<DirectMiniMaxVoicesResult> => {
  const apiKey = service.apiKey?.trim();
  if (!apiKey) {
    return { status: 'missing_key', voices: [] };
  }
  if (!isHttpsBaseUrl(service.baseUrl)) {
    return { status: 'offline', voices: [] };
  }
  try {
    const res = await getAIFetch()(minimaxVoicesEndpoint(service.baseUrl), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ voice_type: 'all' }),
      signal,
      ...({ redirect: 'error' as RequestRedirect, maxRedirections: 0 } as RequestInit),
    });
    if (res.status >= 300 && res.status < 400) {
      return { status: 'offline', voices: [] };
    }
    if (res.status === 401 || res.status === 403) {
      return { status: 'invalid_key', voices: [] };
    }
    if (!res.ok) {
      return { status: 'offline', voices: [] };
    }
    const body = (await res.json()) as {
      base_resp?: { status_code?: unknown; status_msg?: unknown };
    };
    const statusCode = body?.base_resp?.status_code;
    const statusMsg =
      typeof body?.base_resp?.status_msg === 'string' ? body.base_resp.status_msg : '';
    if (typeof statusCode === 'number' && statusCode !== 0) {
      if (isMiniMaxAuthError(statusCode, statusMsg)) {
        return { status: 'invalid_key', voices: [] };
      }
      return { status: 'offline', voices: [] };
    }
    return {
      status: 'ok',
      voices: parseMiniMaxVoiceCatalog(body, service.model || 'speech-2.8-turbo'),
    };
  } catch {
    return { status: 'offline', voices: [] };
  }
};
