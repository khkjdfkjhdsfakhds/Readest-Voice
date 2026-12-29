import { describe, expect, it, vi } from 'vitest';
import {
  MacSystemSpeechAdapter,
  readSystemSpeechWav,
} from '@/services/tts/quickRead/MacSystemSpeechAdapter';
import type { invoke } from '@tauri-apps/api/core';

const wav = (rate: number, channels = 1) => {
  const size = 2 * channels * 3;
  const output = new ArrayBuffer(44 + size);
  const data = new DataView(output);
  new Uint8Array(output).set(new TextEncoder().encode('RIFF    WAVEfmt '));
  data.setUint32(4, output.byteLength - 8, true);
  data.setUint32(16, 16, true);
  data.setUint16(20, 1, true);
  data.setUint16(22, channels, true);
  data.setUint32(24, rate, true);
  data.setUint32(28, rate * channels * 2, true);
  data.setUint16(32, channels * 2, true);
  data.setUint16(34, 16, true);
  data.setUint32(36, 0x64617461);
  data.setUint32(40, size, true);
  return output;
};

describe('macOS system speech adapter', () => {
  it.each([
    22050, 48000,
  ])('keeps the native WAV rate %i and channels through the bridge', async (rate) => {
    const packet = wav(rate, 2);
    const call = vi.fn(async () => packet);
    const adapter = new MacSystemSpeechAdapter(call as unknown as typeof invoke);
    expect(
      await adapter.synthesize(
        'qr-1',
        4,
        'com.apple.voice.id',
        '测试。',
        new AbortController().signal,
      ),
    ).toBe(packet);
    expect(readSystemSpeechWav(packet)).toEqual({ sampleRate: rate, channels: 2, frames: 3 });
    expect(call).toHaveBeenCalledWith('quick_read_synthesize_system_speech', {
      requestId: 'qr-1',
      stateSeq: 4,
      synthesisId: expect.any(String),
      voiceId: 'com.apple.voice.id',
      text: '测试。',
    });
  });

  it('drops a late successful buffer after cancel and uses a different id on voice switch', async () => {
    let release!: (audio: ArrayBuffer) => void;
    const call = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<ArrayBuffer>((resolve) => {
            release = resolve;
          }),
      )
      .mockResolvedValue(undefined)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(wav(48000));
    const adapter = new MacSystemSpeechAdapter(call as typeof invoke);
    const old = new AbortController();
    const first = adapter.synthesize('qr-1', 4, 'old', '测试。', old.signal);
    old.abort();
    release(wav(22050));
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    const current = await adapter.synthesize(
      'qr-1',
      4,
      'new',
      '测试。',
      new AbortController().signal,
    );
    expect(readSystemSpeechWav(current)?.sampleRate).toBe(48000);
    expect(call.mock.calls[1]?.[1].synthesisId).toBe(call.mock.calls[0]?.[1].synthesisId);
    expect(call.mock.calls[2]?.[1].synthesisId).not.toBe(call.mock.calls[0]?.[1].synthesisId);
  });

  it.each([
    ['system_voice_timeout', '超时'],
    ['system_voice_unavailable', '不可用'],
    ['system_voice_cancelled', '不可用'],
    ['bad_wav', '格式无法播放'],
  ])('reports %s with actionable Chinese feedback and allows retry', async (code, message) => {
    const call = vi.fn();
    if (code === 'bad_wav') call.mockResolvedValueOnce(new ArrayBuffer(0));
    else call.mockRejectedValueOnce(code);
    call.mockResolvedValueOnce(wav(22050));
    const adapter = new MacSystemSpeechAdapter(call as typeof invoke);
    const speak = () =>
      adapter.synthesize('qr-1', 4, 'com.apple.voice.id', '测试。', new AbortController().signal);
    await expect(speak()).rejects.toThrow(message);
    await expect(speak()).resolves.toBeInstanceOf(ArrayBuffer);
  });
});
