import { invoke } from '@tauri-apps/api/core';
import { QuickReadVoiceError } from './QuickReadVoiceCatalog';

// The native bridge returns a canonical PCM WAV, keeping the voice's own sample rate.
export function readSystemSpeechWav(data: ArrayBuffer) {
  const view = new DataView(data);
  if (
    view.byteLength < 44 ||
    view.getUint32(0) !== 0x52494646 ||
    view.getUint32(8) !== 0x57415645 ||
    view.getUint32(12) !== 0x666d7420 ||
    view.getUint32(16, true) !== 16 ||
    view.getUint16(20, true) !== 1 ||
    view.getUint16(34, true) !== 16 ||
    view.getUint32(36) !== 0x64617461
  )
    return null;
  const channels = view.getUint16(22, true);
  const sampleRate = view.getUint32(24, true);
  const size = view.getUint32(40, true);
  if (
    !channels ||
    !sampleRate ||
    !size ||
    size % (channels * 2) !== 0 ||
    view.getUint32(4, true) !== view.byteLength - 8 ||
    size !== view.byteLength - 44 ||
    view.getUint16(32, true) !== channels * 2 ||
    view.getUint32(28, true) !== sampleRate * channels * 2
  )
    return null;
  return { sampleRate, channels, frames: size / (channels * 2) };
}

export class MacSystemSpeechAdapter {
  constructor(private readonly call = invoke) {}

  async synthesize(
    requestId: string,
    stateSeq: number,
    voiceId: string,
    text: string,
    signal: AbortSignal,
  ) {
    const aborted = () => new DOMException('Aborted', 'AbortError');
    if (signal.aborted) throw aborted();
    const synthesisId = crypto.randomUUID();
    const cancel = () => {
      void this.call('quick_read_cancel_system_speech', { requestId, synthesisId }).catch(() => {});
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const data = await this.call<ArrayBuffer>('quick_read_synthesize_system_speech', {
        requestId,
        stateSeq,
        synthesisId,
        voiceId,
        text,
      });
      if (signal.aborted) throw aborted();
      if (!(data instanceof ArrayBuffer) || !readSystemSpeechWav(data)) throw 'system_voice_format';
      return data;
    } catch (error) {
      if (signal.aborted) throw aborted();
      const messages: Record<string, string> = {
        system_voice_timeout:
          '系统语音生成超时，可以重试这句。持续失败时，请在系统设置中检查该音色是否已下载。',
        system_voice_format: '系统音色返回的音频格式无法播放，请选择另一款已安装的系统音色。',
      };
      const code =
        error === 'system_voice_timeout' || error === 'system_voice_format'
          ? error
          : 'system_voice_unavailable';
      throw new QuickReadVoiceError(
        code,
        messages[code] ??
          '所选系统音色不可用。请在 macOS 系统设置中下载该音色，或选择另一款已安装的音色。',
      );
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }
}
