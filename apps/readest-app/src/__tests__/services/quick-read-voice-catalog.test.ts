import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TTSUtils } from '@/services/tts/TTSUtils';
import { getVoiceLocalTTSPresets } from '@/services/tts/localVoicePrivacy';
import {
  MAC_SYSTEM_SPEECH,
  QuickReadVoiceCatalog,
  localVoiceCatalogUrl,
  voiceIdentityKey,
} from '@/services/tts/quickRead/QuickReadVoiceCatalog';

const presets = () => getVoiceLocalTTSPresets().map((service) => ({ ...service, voices: 'same' }));
const voice = (catalog: QuickReadVoiceCatalog, serviceId: string) =>
  catalog.getSnapshot().groups.find((group) => group.id === serviceId)!.voices[0]!;
const qwen = 'local-qwen3';
const vox = 'local-voxcpm2';

beforeEach(() => localStorage.clear());

describe('QuickReadVoiceCatalog', () => {
  it('groups offline choices and inherits ebook preferences only until an explicit choice', () => {
    const services = presets();
    const catalog = new QuickReadVoiceCatalog(() => services);
    catalog.setSystemVoices([{ id: 'same', name: 'Same', lang: 'zh-CN', version: 'macOS-test' }]);
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'local-voxcpm2:same', 'zh-CN');
    catalog.sync();
    expect(catalog.getSnapshot().groups.map((group) => group.label)).toEqual([
      '本地 VoxCPM2',
      '本地 Qwen3',
      'MiniMax Turbo',
      'MiniMax HD',
      'Edge',
      '系统语音',
    ]);
    expect(catalog.getSnapshot().groups[4]?.languages?.[0]?.label).toMatch(/^中文/);
    expect(catalog.resolve()?.serviceId).toBe(vox);
    const choice = voice(catalog, qwen);
    expect(choice.voiceId).toBe(voice(catalog, MAC_SYSTEM_SPEECH).voiceId);
    expect(voiceIdentityKey(choice)).not.toBe(voiceIdentityKey(voice(catalog, MAC_SYSTEM_SPEECH)));
    expect(catalog.select(choice)).toMatchObject({
      catalogRevision: choice.catalogRevision,
      voiceVersion: choice.voiceVersion,
    });
    expect(TTSUtils.getGlobalDefaultVoice()?.voiceId).toBe('local-voxcpm2:same');
    TTSUtils.setGlobalDefaultVoice('edge-tts', 'zh-CN-XiaoxiaoNeural', 'zh-CN');
    const restarted = new QuickReadVoiceCatalog(() => services);
    expect(restarted.resolve()).toMatchObject({
      serviceId: qwen,
      modelId: 'qwen3',
      voiceId: 'same',
      localOnly: true,
    });
    services[1]!.disabled = true;
    expect(() => restarted.resolve()).toThrow('随手朗读所选音色已不可用');
  });

  it('rejects old menu items after an edit, removal or revision-only refresh', async () => {
    const services = presets();
    const catalog = new QuickReadVoiceCatalog(() => services);
    catalog.sync();
    const before = voice(catalog, vox);
    services[0]!.apiKey = 'rotated-local-config';
    expect(() => catalog.select(before)).toThrow('音色目录已变化');
    const edited = voice(catalog, vox);
    await catalog.refresh(vox, async () => ({
      engine: 'voxcpm2',
      model: 'voxcpm2',
      voices: [{ id: 'same', name: '同一音色', lang: 'zh-CN', version: 'updated-reference' }],
    }));
    expect(() => catalog.select(edited)).toThrow('音色目录已变化');
    expect(() => catalog.select({ ...voice(catalog, vox), voiceVersion: 'old-reference' })).toThrow(
      '音色目录已变化',
    );
    expect(catalog.select(voice(catalog, vox)).voiceVersion).toBe('updated-reference');
    const removed = voice(catalog, qwen);
    services.splice(1, 1);
    expect(() => catalog.select(removed)).toThrow('音色目录已变化');
  });

  it('blocks a previously offline custom service after its address becomes remote', () => {
    const service = { ...presets()[0]!, id: 'custom-local' };
    const catalog = new QuickReadVoiceCatalog(() => [service]);
    TTSUtils.markLocalOnlyCustomService(service.id);
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'custom-local:same', 'zh-CN');
    expect(catalog.resolve()?.localOnly).toBe(true);
    service.baseUrl = 'https://tts.example.com/v1';
    expect(() => catalog.resolve()).toThrow('已拦截请求');
    expect(() => catalog.select(voice(catalog, service.id))).toThrow('已拦截请求');
    expect(catalog.getSnapshot().independent).toBe(false);
  });

  it('only refreshes exact enabled offline endpoints and keeps the last valid catalog on failure', async () => {
    const services = presets();
    const service = services[0]!;
    for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
      expect(
        localVoiceCatalogUrl({
          ...service,
          baseUrl: 'http://' + host + ':18765/engines/voxcpm2/v1/audio/speech',
        }),
      ).toBe('http://' + host + ':18765/engines/voxcpm2/v1/audio/voices?refresh=1');
    }
    for (const baseUrl of [
      'http://127.1:18765/engines/voxcpm2/v1',
      'http://localhost.invalid/engines/voxcpm2/v1',
      'http://localhost:65536/engines/voxcpm2/v1',
      'http://localhost:0/engines/voxcpm2/v1',
      'http://localhost/engines/minimax-hd/v1',
      'http://localhost/engines/qwen3/v1',
      'http://localhost/engines/x/../voxcpm2/v1',
      'http://localhost/engines/voxcpm2/v1?next=somewhere',
      'http://user@localhost/engines/voxcpm2/v1',
    ])
      expect(() => localVoiceCatalogUrl({ ...service, baseUrl })).toThrow();
    const catalog = new QuickReadVoiceCatalog(() => services);
    const request = vi.fn(async () => ({
      engine: 'voxcpm2',
      model: 'voxcpm2',
      voices: [{ id: 'added', name: '新音色', lang: 'zh-CN', version: 'hash1' }],
    }));
    await expect(catalog.refresh('cloud-minimax-turbo', request)).rejects.toThrow('只能刷新');
    expect(request).not.toHaveBeenCalled();
    const pending = catalog.refresh(vox, request);
    expect(catalog.refresh(vox, request)).toBe(pending);
    await expect(catalog.refresh(qwen, request)).rejects.toThrow('正在刷新');
    await pending;
    expect(request).toHaveBeenCalledTimes(1);
    const last = voice(catalog, vox);
    await expect(
      catalog.refresh(vox, async () => {
        throw new Error('redirect rejected');
      }),
    ).rejects.toThrow('刷新失败');
    expect(voice(catalog, vox)).toEqual(last);
    expect(catalog.getSnapshot().groups[0]?.refreshMessage).toContain('保留上次');
    await catalog.refresh(vox, async () => ({ engine: 'voxcpm2', model: 'voxcpm2', voices: [] }));
    expect(catalog.getSnapshot().groups[0]?.voices).toEqual([]);
    expect(catalog.getSnapshot().catalogRevision).not.toBe(last.catalogRevision);
    const restarted = new QuickReadVoiceCatalog(() => services);
    restarted.sync();
    expect(restarted.getSnapshot().groups[0]?.voices).toEqual([]);
  });

  it('R03/R04: corrupted or unreadable selection fails closed without cloud inheritance and sync reloads cross-window changes', () => {
    const services = presets();
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'cloud-minimax-turbo:same', 'zh-CN');
    localStorage.setItem('readest-quick-read-selected-voice-v2', '{corrupt-json');
    const corrupted = new QuickReadVoiceCatalog(() => services);
    corrupted.sync();
    expect(corrupted.getSnapshot().independent).toBe(true);
    expect(corrupted.getSnapshot().selected).toBeNull();
    expect(() => corrupted.resolve()).toThrow('随手朗读独立音色偏好无法读取或已损坏');

    // Unreadable storage getItem must also fail closed, not inherit cloud default.
    const spy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation((key: string) => {
      if (key === 'readest-quick-read-selected-voice-v2') throw new Error('storage IO error');
      return null;
    });
    try {
      const unreadable = new QuickReadVoiceCatalog(() => services);
      expect(() => unreadable.resolve()).toThrow('随手朗读独立音色偏好无法读取或已损坏');
    } finally {
      spy.mockRestore();
    }

    // R04: Cross-window localStorage change propagates via sync().
    localStorage.clear();
    const winA = new QuickReadVoiceCatalog(() => services);
    const winB = new QuickReadVoiceCatalog(() => services);
    winA.sync();
    winB.sync();
    winA.select(voice(winA, qwen));
    expect(winB.getSnapshot().independent).toBe(false);
    winB.sync();
    expect(winB.getSnapshot().independent).toBe(true);
    expect(winB.resolve()?.serviceId).toBe(qwen);
  });

  it('preserves freshly refreshed local catalog when localStorage quota write fails before sync(true)', async () => {
    localStorage.clear();
    const qwenService = presets().find((s) => s.id === qwen)!;
    const catalog = new QuickReadVoiceCatalog(() => [qwenService]);
    catalog.sync();
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation((key: string) => {
      if (key === 'readest-quick-read-local-catalog-v2') throw new Error('QuotaExceededError');
    });
    try {
      await catalog.refresh(qwen, async () => ({
        engine: 'qwen3',
        model: qwenService.model,
        voices: [{ id: 'serena', name: 'Serena · 温润女声', lang: 'zh-CN', version: 'v2' }],
      }));
    } finally {
      setItemSpy.mockRestore();
    }
    const qwenGroup = catalog.getSnapshot().groups.find((group) => group.id === qwen);
    expect(qwenGroup?.voices.map((v) => v.voiceId)).toEqual(['serena']);
    expect(qwenGroup?.voices[0]?.voiceVersion).toBe('v2');
  });
});
