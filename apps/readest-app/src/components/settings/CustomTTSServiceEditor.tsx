import React, { useState } from 'react';
import { PiSpinner } from 'react-icons/pi';
import { useEnv } from '@/context/EnvContext';
import { useTranslation } from '@/hooks/useTranslation';
import { useCustomTTSStore } from '@/store/customTTSStore';
import {
  isElevenLabsService,
  isFishService,
  isMiMoService,
  OpenAICompatibleSpeechProvider,
  speechEndpoint,
} from '@/services/tts/providers/openaiCompatible';
import {
  clearAmbiguousBillingFailures,
  CLOUD_MINIMAX_HD_SERVICE_ID,
  CLOUD_MINIMAX_TURBO_SERVICE_ID,
  getCanonicalLocalOnlyBaseUrl,
  isDirectMiniMaxService,
  isSharedMiniMaxPresetId,
} from '@/services/tts/localVoicePrivacy';
import { isHttpsBaseUrl } from '@/services/tts/providers/minimaxDirect';
import { isVoiceAppLocal } from '@/utils/voiceApp';
import type { CustomTTSService } from '@/types/customTTS';
import {
  BoxedList,
  SettingLabel,
  SettingsRow,
  SettingsSelect,
  SettingsSwitchRow,
} from './primitives';
import SubPageHeader from './SubPageHeader';

const UPSTREAM_BASE_URL_PRESETS = [
  'https://api.openai.com/v1',
  'https://api.siliconflow.cn/v1',
  'http://127.0.0.1:8880/v1',
  'https://api.minimax.cn',
  'https://api.minimax.io',
];

const VOICE_BASE_URL_PRESETS = [
  'https://api.minimax.cn',
  'https://api.minimax.io',
  'https://api.openai.com/v1',
  'https://api.siliconflow.cn/v1',
  'http://127.0.0.1:8880/v1',
];

const UPSTREAM_MODEL_PRESETS = [
  'gpt-4o-mini-tts',
  'tts-1',
  'tts-1-hd',
  'kokoro',
  'speech-2.8-turbo',
  'speech-2.8-hd',
];

const VOICE_MODEL_PRESETS = [
  'speech-2.8-turbo',
  'speech-2.8-hd',
  'gpt-4o-mini-tts',
  'tts-1',
  'tts-1-hd',
  'kokoro',
];

type Draft = Omit<CustomTTSService, 'id' | 'addedAt' | 'updatedAt'>;

const Field: React.FC<{ id: string; label: string; children: React.ReactNode }> = ({
  id,
  label,
  children,
}) => (
  <div className='flex flex-col gap-2 py-3 pe-4'>
    <SettingLabel as='label' htmlFor={id}>
      {label}
    </SettingLabel>
    {children}
  </div>
);

interface CustomTTSServiceEditorProps {
  service?: CustomTTSService;
  onBack: () => void;
}

const CustomTTSServiceEditor: React.FC<CustomTTSServiceEditorProps> = ({ service, onBack }) => {
  const _ = useTranslation();
  const { envConfig } = useEnv();
  const baseUrlPresets = isVoiceAppLocal() ? VOICE_BASE_URL_PRESETS : UPSTREAM_BASE_URL_PRESETS;
  const modelPresets = isVoiceAppLocal() ? VOICE_MODEL_PRESETS : UPSTREAM_MODEL_PRESETS;
  const lockedBaseUrl = getCanonicalLocalOnlyBaseUrl(service?.id);
  const [draft, setDraft] = useState<Draft>(() => {
    const initial: Draft = service ?? {
      name: '',
      baseUrl: baseUrlPresets[0]!,
      model: modelPresets[0]!,
    };
    return lockedBaseUrl ? { ...initial, baseUrl: lockedBaseUrl } : initial;
  });
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState('');
  const [voiceCount, setVoiceCount] = useState<number | null>(null);
  const [syncMiniMaxSibling, setSyncMiniMaxSibling] = useState(true);

  const hookStore = useCustomTTSStore as unknown as
    | ((
        selector: (s: { services: CustomTTSService[] }) => CustomTTSService[],
      ) => CustomTTSService[])
    | { getState?: () => { services?: CustomTTSService[] } };
  const allServices: CustomTTSService[] =
    (typeof hookStore === 'function'
      ? hookStore((s) => s.services)
      : hookStore.getState?.()?.services) ?? [];
  const siblingId =
    service?.id === CLOUD_MINIMAX_TURBO_SERVICE_ID
      ? CLOUD_MINIMAX_HD_SERVICE_ID
      : service?.id === CLOUD_MINIMAX_HD_SERVICE_ID
        ? CLOUD_MINIMAX_TURBO_SERVICE_ID
        : null;
  const siblingService = siblingId
    ? allServices.find((s) => s.id === siblingId && !s.deletedAt)
    : undefined;
  const hasInsecureDirectMiniMaxUrl =
    !lockedBaseUrl && isDirectMiniMaxService(draft) && !isHttpsBaseUrl(draft.baseUrl);
  const canSyncMiniMaxSibling =
    !!service &&
    isSharedMiniMaxPresetId(service.id) &&
    isDirectMiniMaxService(draft) &&
    isHttpsBaseUrl(draft.baseUrl) &&
    !!siblingService &&
    isDirectMiniMaxService(siblingService);

  const canSave =
    !!draft.name.trim() &&
    !!(lockedBaseUrl ?? draft.baseUrl.trim()) &&
    !!draft.model.trim() &&
    !hasInsecureDirectMiniMaxUrl;

  const update = (patch: Partial<Draft>) => {
    setDraft((d) => ({
      ...d,
      ...patch,
      ...(lockedBaseUrl ? { baseUrl: lockedBaseUrl } : {}),
    }));
    setError('');
    setVoiceCount(null);
  };

  const cleaned = (): Draft => ({
    ...draft,
    name: draft.name.trim(),
    baseUrl: lockedBaseUrl ?? draft.baseUrl.trim(),
    model: draft.model.trim(),
    instructions: draft.instructions?.trim() || undefined,
    // A cleared list stays '' rather than undefined, so it syncs.
    voices: draft.voices?.trim(),
  });

  // Lists the service's voices and speaks a short sample with the first one,
  // straight from this device.
  const handleTest = async () => {
    setTesting(true);
    setError('');
    setVoiceCount(null);
    const test: CustomTTSService = {
      ...cleaned(),
      id: service?.id ?? 'test',
      addedAt: 0,
      updatedAt: 0,
    };
    try {
      const provider = new OpenAICompatibleSpeechProvider(
        () => [test],
        async () => true,
      );
      const voices = await provider.getAllVoices();
      if (!voices.length) {
        throw new Error(_('No voices returned by service'));
      }
      const firstVoice = voices[0]!;
      const isZh = firstVoice.lang?.toLowerCase().startsWith('zh');
      const { audio } = await provider.synthesize(
        {
          lang: isZh ? firstVoice.lang : 'en',
          text: isZh
            ? _('你好，这是语音朗读试听效果。')
            : _('Hello! This is how this voice sounds.'),
          voice: firstVoice.id,
          pitch: 1,
        },
        new AbortController().signal,
      );
      setVoiceCount(voices.length);
      const isWav = new TextDecoder().decode(audio.slice(0, 4)) === 'RIFF';
      const url = URL.createObjectURL(
        new Blob([audio], { type: isWav ? 'audio/wav' : 'audio/mpeg' }),
      );
      const player = new Audio(url);
      player.onended = () => URL.revokeObjectURL(url);
      await player.play();
    } catch (err) {
      // The URL it tried, so a wrong base URL is easy to spot.
      const message = err instanceof Error ? err.message : String(err);
      setError(`${message}\n${speechEndpoint(test)}`);
    } finally {
      setTesting(false);
    }
  };

  const handleSave = () => {
    const next = cleaned();
    if (!lockedBaseUrl && isDirectMiniMaxService(next) && !isHttpsBaseUrl(next.baseUrl)) {
      setError(_('Direct MiniMax API requires HTTPS (https://)'));
      return;
    }
    const store = useCustomTTSStore.getState();
    if (service) {
      store.updateService(service.id, next);
      clearAmbiguousBillingFailures?.(service.id);
      if (canSyncMiniMaxSibling && syncMiniMaxSibling && siblingService) {
        store.updateService(siblingService.id, {
          apiKey: next.apiKey,
          baseUrl: next.baseUrl,
        });
        clearAmbiguousBillingFailures?.(siblingService.id);
      }
    } else {
      store.addService(next);
    }
    void store.saveCustomTTSServices(envConfig);
    onBack();
  };

  const handleDelete = () => {
    if (!service) return;
    const store = useCustomTTSStore.getState();
    store.removeService(service.id);
    void store.saveCustomTTSServices(envConfig);
    onBack();
  };

  const inputClass = 'input input-sm eink-bordered w-full';

  return (
    <div className='my-4 w-full space-y-6'>
      <SubPageHeader
        parentLabel={_('Custom TTS Services')}
        currentLabel={service ? service.name : _('Add TTS Service')}
        description={_(
          'Use your own API key with an OpenAI-compatible speech service. Requests go directly from this device to the service.',
        )}
        onBack={onBack}
      />

      <BoxedList>
        <Field id='tts-name' label={_('Name')}>
          <input
            id='tts-name'
            type='text'
            className={inputClass}
            value={draft.name}
            onChange={(e) => update({ name: e.target.value })}
            placeholder='OpenAI'
          />
        </Field>
        <Field id='tts-base-url' label={_('Base URL')}>
          <input
            id='tts-base-url'
            type='text'
            dir='ltr'
            className={`${inputClass} rtl:text-right`}
            value={lockedBaseUrl ?? draft.baseUrl}
            onChange={(e) => {
              if (!lockedBaseUrl) update({ baseUrl: e.target.value });
            }}
            readOnly={!!lockedBaseUrl}
            disabled={!!lockedBaseUrl}
            list={lockedBaseUrl ? undefined : 'custom-tts-base-urls'}
            placeholder={baseUrlPresets[0]}
          />
          {!lockedBaseUrl && (
            <datalist id='custom-tts-base-urls'>
              {baseUrlPresets.map((url) => (
                <option key={url} value={url} />
              ))}
            </datalist>
          )}
          {hasInsecureDirectMiniMaxUrl && (
            <p className='text-error text-xs'>
              {_('Direct MiniMax API requires HTTPS (https://)')}
            </p>
          )}
        </Field>
        <Field id='tts-api-key' label={_('API Key')}>
          <input
            id='tts-api-key'
            type='password'
            className={inputClass}
            value={draft.apiKey ?? ''}
            // A cleared key stays '' rather than undefined: it syncs, so
            // other devices drop it too.
            onChange={(e) => update({ apiKey: e.target.value })}
            placeholder={_('Optional for local servers')}
            autoComplete='off'
          />
        </Field>
        <Field id='tts-model' label={_('Model')}>
          <input
            id='tts-model'
            type='text'
            className={inputClass}
            value={draft.model}
            onChange={(e) => update({ model: e.target.value })}
            list='custom-tts-models'
            placeholder={modelPresets[0]}
          />
          <datalist id='custom-tts-models'>
            {modelPresets.map((model) => (
              <option key={model} value={model} />
            ))}
          </datalist>
        </Field>
        <Field id='tts-voices' label={_('Voices')}>
          <input
            id='tts-voices'
            type='text'
            className={inputClass}
            value={draft.voices ?? ''}
            onChange={(e) => update({ voices: e.target.value })}
            placeholder='Kore, Puck, Zephyr'
          />
        </Field>
        {!isFishService(draft) && !isElevenLabsService(draft) && !isDirectMiniMaxService(draft) && (
          <Field id='tts-instructions' label={_('Instructions')}>
            <textarea
              id='tts-instructions'
              className='textarea textarea-sm eink-bordered w-full'
              rows={3}
              value={draft.instructions ?? ''}
              onChange={(e) => update({ instructions: e.target.value })}
              placeholder={_('Optional, for models that accept a speaking style')}
            />
          </Field>
        )}
        {!isMiMoService(draft) && !isFishService(draft) && !isElevenLabsService(draft) && (
          <SettingsRow label={_('Format')}>
            <SettingsSelect
              value={draft.responseFormat ?? 'mp3'}
              onChange={(e) =>
                update({ responseFormat: e.target.value as CustomTTSService['responseFormat'] })
              }
              ariaLabel={_('Format')}
              options={[
                { value: 'mp3', label: 'MP3' },
                { value: 'wav', label: 'WAV' },
                { value: 'none', label: _('Default') },
              ]}
            />
          </SettingsRow>
        )}
        {canSyncMiniMaxSibling && (
          <SettingsSwitchRow
            label={_('Apply API key & URL to both MiniMax Turbo and HD')}
            checked={syncMiniMaxSibling}
            onChange={() => setSyncMiniMaxSibling((prev) => !prev)}
          />
        )}
        <SettingsSwitchRow
          label={_('Enabled')}
          checked={!draft.disabled}
          onChange={() => update({ disabled: !draft.disabled || undefined })}
        />
      </BoxedList>

      <div className='flex flex-col gap-3 px-4'>
        {error && <p className='text-error whitespace-pre-line break-words text-sm'>{error}</p>}
        {voiceCount !== null && (
          <p className='text-base-content/70 text-sm'>
            {_('{{count}} voices available', { count: voiceCount })}
          </p>
        )}
        <div className='flex justify-end gap-2'>
          <button
            type='button'
            className='btn btn-ghost btn-sm eink-bordered'
            onClick={handleTest}
            disabled={!canSave || testing}
          >
            {testing ? <PiSpinner className='size-4 animate-spin' /> : _('Test')}
          </button>
          <button
            type='button'
            className='btn btn-contrast btn-sm'
            onClick={handleSave}
            disabled={!canSave}
          >
            {_('Save')}
          </button>
        </div>
      </div>

      {service && (
        <BoxedList>
          <button
            type='button'
            className='text-error w-full py-3 text-start'
            onClick={handleDelete}
          >
            {_('Delete TTS Service')}
          </button>
        </BoxedList>
      )}
    </div>
  );
};

export default CustomTTSServiceEditor;
