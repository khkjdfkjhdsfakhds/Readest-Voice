// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock('@/services/ai/utils/httpFetch', () => ({ getAIFetch: () => fetchMock }));

const store = vi.hoisted(() => ({
  services: [] as CustomTTSService[],
  updateService: vi.fn(),
  addService: vi.fn(),
  saveCustomTTSServices: vi.fn(),
}));
vi.mock('@/store/customTTSStore', () => ({
  useCustomTTSStore: Object.assign(
    (selector?: (s: typeof store) => unknown) => (selector ? selector(store) : store),
    { getState: () => store },
  ),
}));
vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (s: string) => s,
}));
vi.mock('@/context/EnvContext', () => ({ useEnv: () => ({ envConfig: {} }) }));

import CustomTTSServiceEditor from '@/components/settings/CustomTTSServiceEditor';
import type { CustomTTSService } from '@/types/customTTS';

const service: CustomTTSService = {
  id: 's1',
  name: 'OpenAI',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: 'sk-old',
  model: 'tts-1',
  addedAt: 1,
  updatedAt: 1,
};

afterEach(cleanup);

describe('CustomTTSServiceEditor', () => {
  it('saves a cleared API key as empty, so other devices drop it too', () => {
    render(<CustomTTSServiceEditor service={service} onBack={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('API Key'), { target: { value: '' } });
    fireEvent.click(screen.getByText('Save'));
    expect(store.updateService).toHaveBeenCalledWith('s1', expect.objectContaining({ apiKey: '' }));
  });

  it('saves MP3 and cleared voices explicitly, so other devices change too', () => {
    render(
      <CustomTTSServiceEditor
        service={{ ...service, responseFormat: 'wav', voices: 'Kore' }}
        onBack={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText('Format'), { target: { value: 'mp3' } });
    fireEvent.change(screen.getByLabelText('Voices'), { target: { value: '' } });
    fireEvent.click(screen.getByText('Save'));
    expect(store.updateService).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ responseFormat: 'mp3', voices: '' }),
    );
  });

  it('offers no format for MiMo, which always answers in MP3', () => {
    const mimo = { ...service, baseUrl: 'https://api.xiaomimimo.com', model: 'mimo-v2.5-tts' };
    render(<CustomTTSServiceEditor service={mimo} onBack={vi.fn()} />);
    expect(screen.queryByLabelText('Format')).toBeNull();
  });

  it('offers no format or instructions for Fish Audio, which takes neither', () => {
    const fish = { ...service, baseUrl: 'https://api.fish.audio/compat/v1', model: 's2.1-pro' };
    render(<CustomTTSServiceEditor service={fish} onBack={vi.fn()} />);
    expect(screen.queryByLabelText('Format')).toBeNull();
    expect(screen.queryByLabelText('Instructions')).toBeNull();
  });

  it('offers no format or instructions for ElevenLabs, which takes neither', () => {
    const eleven = {
      ...service,
      baseUrl: 'https://api.elevenlabs.io/v1',
      model: 'eleven_multilingual_v2',
    };
    render(<CustomTTSServiceEditor service={eleven} onBack={vi.fn()} />);
    expect(screen.queryByLabelText('Format')).toBeNull();
    expect(screen.queryByLabelText('Instructions')).toBeNull();
  });

  it('names the URL it tried when the test fails', async () => {
    fetchMock.mockImplementation(async () => new Response('Not found', { status: 404 }));
    render(<CustomTTSServiceEditor service={service} onBack={vi.fn()} />);
    fireEvent.click(screen.getByText('Test'));
    expect((await screen.findByText(/HTTP 404/)).textContent).toContain(
      'https://api.openai.com/v1/audio/speech',
    );
  });

  it('names the MiMo chat completions URL when its test fails', async () => {
    fetchMock.mockImplementation(async () => new Response('Not found', { status: 404 }));
    const mimo = { ...service, baseUrl: 'https://api.xiaomimimo.com', model: 'mimo-v2.5-tts' };
    render(<CustomTTSServiceEditor service={mimo} onBack={vi.fn()} />);
    fireEvent.click(screen.getByText('Test'));
    expect((await screen.findByText(/HTTP 404/)).textContent).toContain(
      'https://api.xiaomimimo.com/v1/chat/completions',
    );
  });

  it('names the Fish Audio timestamped URL when its test fails', async () => {
    fetchMock.mockImplementation(async () => new Response('Not found', { status: 404 }));
    const fish = { ...service, baseUrl: 'https://api.fish.audio/compat/v1', model: 's2.1-pro' };
    render(<CustomTTSServiceEditor service={fish} onBack={vi.fn()} />);
    fireEvent.click(screen.getByText('Test'));
    expect((await screen.findByText(/HTTP 404/)).textContent).toContain(
      'https://api.fish.audio/v1/tts/stream/with-timestamp',
    );
  });

  it('names the ElevenLabs timestamped URL when its test fails', async () => {
    fetchMock.mockImplementation(async () => new Response('Not found', { status: 404 }));
    const eleven = {
      ...service,
      baseUrl: 'https://api.elevenlabs.io/v1',
      model: 'eleven_multilingual_v2',
    };
    render(<CustomTTSServiceEditor service={eleven} onBack={vi.fn()} />);
    fireEvent.click(screen.getByText('Test'));
    expect((await screen.findByText(/HTTP 404/)).textContent).toContain(
      'https://api.elevenlabs.io/v1/text-to-speech/{voice_id}/with-timestamps',
    );
  });

  it('hides Instructions and syncs API key & URL to sibling MiniMax HD/Turbo by default', () => {
    store.updateService.mockReset();
    store.saveCustomTTSServices.mockReset();
    const turbo: CustomTTSService = {
      id: 'cloud-minimax-turbo',
      name: '云端 · MiniMax 2.8 Turbo (省额度)',
      baseUrl: 'https://api.minimax.cn',
      apiKey: '',
      model: 'speech-2.8-turbo',
      responseFormat: 'mp3',
      addedAt: 1,
      updatedAt: 1,
    };
    const hd: CustomTTSService = {
      id: 'cloud-minimax-hd',
      name: '云端 · MiniMax 2.8 HD (高音质)',
      baseUrl: 'https://api.minimax.cn',
      apiKey: '',
      model: 'speech-2.8-hd',
      responseFormat: 'mp3',
      addedAt: 1,
      updatedAt: 1,
    };
    store.services = [turbo, hd];

    render(<CustomTTSServiceEditor service={turbo} onBack={vi.fn()} />);
    expect(screen.queryByLabelText('Instructions')).toBeNull();
    const syncToggle = screen.getByLabelText(
      'Apply API key & URL to both MiniMax Turbo and HD',
    ) as HTMLInputElement;
    expect(syncToggle.checked).toBe(true);

    fireEvent.change(screen.getByLabelText('Base URL'), {
      target: { value: 'https://api.minimax.io' },
    });
    fireEvent.change(screen.getByLabelText('API Key'), {
      target: { value: 'mm-shared-key' },
    });
    fireEvent.click(screen.getByText('Save'));

    expect(store.updateService).toHaveBeenCalledWith(
      'cloud-minimax-turbo',
      expect.objectContaining({ apiKey: 'mm-shared-key', baseUrl: 'https://api.minimax.io' }),
    );
    expect(store.updateService).toHaveBeenCalledWith('cloud-minimax-hd', {
      apiKey: 'mm-shared-key',
      baseUrl: 'https://api.minimax.io',
    });

    // Toggling off updates only the active service.
    store.updateService.mockReset();
    fireEvent.click(syncToggle);
    expect(syncToggle.checked).toBe(false);
    fireEvent.click(screen.getByText('Save'));
    expect(store.updateService).toHaveBeenCalledTimes(1);
    expect(store.updateService).toHaveBeenCalledWith(
      'cloud-minimax-turbo',
      expect.objectContaining({ apiKey: 'mm-shared-key' }),
    );
  });

  it('blocks saving/syncing plaintext http:// MiniMax URLs and keeps OpenAI defaults on upstream non-Voice builds', () => {
    store.updateService.mockReset();
    render(<CustomTTSServiceEditor onBack={vi.fn()} />);
    expect((screen.getByLabelText('Base URL') as HTMLInputElement).value).toBe(
      'https://api.openai.com/v1',
    );
    expect((screen.getByLabelText('Model') as HTMLInputElement).value).toBe('gpt-4o-mini-tts');
    cleanup();

    const turbo: CustomTTSService = {
      id: 'cloud-minimax-turbo',
      name: '云端 · MiniMax 2.8 Turbo (省额度)',
      baseUrl: 'https://api.minimax.cn',
      apiKey: 'mm-key',
      model: 'speech-2.8-turbo',
      responseFormat: 'mp3',
      addedAt: 1,
      updatedAt: 1,
    };
    const hd: CustomTTSService = {
      id: 'cloud-minimax-hd',
      name: '云端 · MiniMax 2.8 HD (高音质)',
      baseUrl: 'https://api.minimax.cn',
      apiKey: 'mm-key',
      model: 'speech-2.8-hd',
      responseFormat: 'mp3',
      addedAt: 1,
      updatedAt: 1,
    };
    store.services = [turbo, hd];

    render(<CustomTTSServiceEditor service={turbo} onBack={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Base URL'), {
      target: { value: 'http://api.minimax.cn' },
    });
    expect(screen.getByText('Direct MiniMax API requires HTTPS (https://)')).toBeTruthy();
    expect((screen.getByText('Save') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByLabelText('Apply API key & URL to both MiniMax Turbo and HD')).toBeNull();
    fireEvent.click(screen.getByText('Save'));
    expect(store.updateService).not.toHaveBeenCalled();
  });
});
