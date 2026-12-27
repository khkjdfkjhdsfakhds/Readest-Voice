import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { OpenAICompatibleSpeechProvider } from '@/services/tts/providers/openaiCompatible';
import { clearVoicePreviewCache, playVoicePreview } from '@/services/tts/voicePreview';
import { useSettingsStore } from '@/store/settingsStore';
import type { CustomTTSService } from '@/types/customTTS';
import type { SystemSettings } from '@/types/settings';

beforeEach(async () => {
  await clearVoicePreviewCache();
});

afterEach(async () => {
  await clearVoicePreviewCache();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test('previews a browser voice with the text it reads books with', async () => {
  const speak = vi.fn((utterance: SpeechSynthesisUtterance) =>
    utterance.onend?.({} as SpeechSynthesisEvent),
  );
  vi.stubGlobal(
    'SpeechSynthesisUtterance',
    class {
      constructor(public text: string) {}
    },
  );
  vi.stubGlobal('speechSynthesis', { getVoices: () => [], cancel: vi.fn(), speak });
  useSettingsStore.setState({
    settings: { globalViewSettings: { ttsRate: 1 } } as SystemSettings,
  });
  const preview = { engine: 'web-speech', voiceId: 'Ioana', lang: 'ro', text: 'dl. Pop' };
  await playVoicePreview(preview, new AbortController().signal);
  expect(speak.mock.calls[0]![0].text).toBe('domnul Pop');
});

test('caches custom TTS preview audio across repeated taps and keys cache by model/voice', async () => {
  useSettingsStore.setState({
    settings: { globalViewSettings: { ttsRate: 1 } } as SystemSettings,
  });

  vi.stubGlobal(
    'Audio',
    class {
      src = '';
      volume = 1;
      defaultPlaybackRate = 1;
      playbackRate = 1;
      onplaying: (() => void) | null = null;
      onended: (() => void) | null = null;
      onerror: (() => void) | null = null;
      pause = vi.fn();
      play = vi.fn(async () => {
        this.onplaying?.();
        this.onended?.();
      });
    },
  );
  vi.stubGlobal('URL', {
    createObjectURL: vi.fn(() => 'blob:preview'),
    revokeObjectURL: vi.fn(),
  });

  const synthSpy = vi
    .spyOn(OpenAICompatibleSpeechProvider.prototype, 'synthesize')
    .mockResolvedValue({
      audio: new Uint8Array([0x49, 0x44, 0x33, 0x04]).buffer,
      boundaries: [],
    });

  let activeModel = 'speech-2.8-turbo';
  const customServices = (): CustomTTSService[] => [
    {
      id: 'cloud-minimax-turbo',
      name: '云端 · MiniMax 2.8 Turbo (省额度)',
      baseUrl: 'https://api.minimax.cn',
      apiKey: 'test-key',
      model: activeModel,
      responseFormat: 'mp3',
      addedAt: 1,
      updatedAt: 1,
    },
  ];

  // First tap synthesizes once; second tap with same voice + text hits cache.
  await playVoicePreview(
    {
      engine: 'custom-tts',
      voiceId: 'cloud-minimax-turbo:female-shaonv',
      lang: 'zh-CN',
      text: '你好！这就是这个声音的效果。',
    },
    new AbortController().signal,
    { customServices },
  );
  await playVoicePreview(
    {
      engine: 'custom-tts',
      voiceId: 'cloud-minimax-turbo:female-shaonv',
      lang: 'zh-CN',
      text: '你好！这就是这个声音的效果。',
    },
    new AbortController().signal,
    { customServices },
  );
  expect(synthSpy).toHaveBeenCalledTimes(1);

  // Switching model misses cache cleanly.
  activeModel = 'speech-2.8-hd';
  await playVoicePreview(
    {
      engine: 'custom-tts',
      voiceId: 'cloud-minimax-turbo:female-shaonv',
      lang: 'zh-CN',
      text: '你好！这就是这个声音的效果。',
    },
    new AbortController().signal,
    { customServices },
  );
  expect(synthSpy).toHaveBeenCalledTimes(2);

  // Switching back to a different voice also synthesizes fresh once, then caches.
  activeModel = 'speech-2.8-turbo';
  await playVoicePreview(
    {
      engine: 'custom-tts',
      voiceId: 'cloud-minimax-turbo:male-qn-qingse',
      lang: 'zh-CN',
      text: '你好！这就是这个声音的效果。',
    },
    new AbortController().signal,
    { customServices },
  );
  await playVoicePreview(
    {
      engine: 'custom-tts',
      voiceId: 'cloud-minimax-turbo:male-qn-qingse',
      lang: 'zh-CN',
      text: '你好！这就是这个声音的效果。',
    },
    new AbortController().signal,
    { customServices },
  );
  expect(synthSpy).toHaveBeenCalledTimes(3);
});
