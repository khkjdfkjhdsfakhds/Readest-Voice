import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  openQuickReadVoiceManagement,
  quickReadVoiceCatalog,
  refreshQuickReadLocalVoices,
  selectQuickReadVoice,
} from '@/components/QuickReadBridge';
import { quickReadAudioCache } from '@/services/tts/quickRead/QuickReadAudioCache';
import {
  QuickReadVoiceError,
  type QuickReadVoiceSelection,
  voiceIdentityKey,
} from '@/services/tts/quickRead/QuickReadVoiceCatalog';
import { NavigationRow, SettingsRow } from './primitives';

const selectionKey = (voice: QuickReadVoiceSelection) =>
  JSON.stringify([voiceIdentityKey(voice), voice.catalogRevision, voice.voiceVersion]);

export default function QuickReadVoiceSettings() {
  const catalog = useSyncExternalStore(
    quickReadVoiceCatalog.subscribe,
    quickReadVoiceCatalog.getSnapshot,
  );
  const [feedback, setFeedback] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const groups = catalog.groups.flatMap((group) =>
    group.languages
      ? group.languages.map((language) => ({
          id: group.id + ':' + language.label,
          label: group.label + ' · ' + language.label,
          voices: language.voices,
        }))
      : [group],
  );
  const voices = groups.flatMap((group) => group.voices);
  const inherited =
    catalog.selected &&
    voices.find((voice) => selectionKey(voice) === selectionKey(catalog.selected!));

  const run = (action: Promise<unknown>) => {
    setFeedback('');
    return action.catch((error) =>
      setFeedback(
        error instanceof QuickReadVoiceError ? error.message : '无法打开语音模型设置，请重试。',
      ),
    );
  };

  return (
    <>
      <SettingsRow label='随手朗读音色'>
        <select
          aria-label='随手朗读音色'
          className='select select-sm max-w-full'
          value={catalog.independent && catalog.selected ? selectionKey(catalog.selected) : ''}
          onChange={(event) => {
            const voice = voices.find((item) => selectionKey(item) === event.target.value);
            if (voice) void run(selectQuickReadVoice(voice));
          }}
        >
          <option value='' disabled>
            {catalog.independent
              ? '所选音色不可用，请重新选择'
              : ['跟随电子书全局默认', inherited?.label].filter(Boolean).join(' · ')}
          </option>
          {groups
            .filter((group) => group.voices.length)
            .map((group) => (
              <optgroup key={group.id} label={group.label}>
                {group.voices.map((voice) => (
                  <option key={voiceIdentityKey(voice)} value={selectionKey(voice)}>
                    {voice.label}
                  </option>
                ))}
              </optgroup>
            ))}
        </select>
      </SettingsRow>
      {catalog.groups.map(
        (group) =>
          group.refreshServiceId && (
            <SettingsRow key={group.id} label={group.label} description={group.refreshMessage}>
              <button
                type='button'
                className='btn btn-sm'
                disabled={refreshing}
                onClick={() => {
                  setRefreshing(true);
                  void run(refreshQuickReadLocalVoices(group.refreshServiceId!)).finally(() =>
                    setRefreshing(false),
                  );
                }}
              >
                刷新本地音色
              </button>
            </SettingsRow>
          ),
      )}
      <NavigationRow
        title='添加 / 管理更多语音模型'
        onClick={() => void run(openQuickReadVoiceManagement())}
      />
      {feedback && (
        <p role='status' className='px-4 py-2 text-sm text-error'>
          {feedback}
        </p>
      )}
    </>
  );
}

export function QuickReadCacheUsage() {
  const status = useSyncExternalStore(
    quickReadAudioCache.subscribe,
    quickReadAudioCache.getSnapshot,
  );
  const [clearing, setClearing] = useState(false);
  useEffect(() => {
    void quickReadAudioCache.sweep();
  }, []);
  const usage =
    status.bytes == null || (status.issue === 'delete_failed' && status.bytes === 0)
      ? '暂时无法读取占用'
      : status.bytes > 0 && status.bytes < 10_000
        ? status.bytes + ' 字节'
        : (status.bytes / 1_000_000).toFixed(2) + ' MB';
  const feedback = {
    protection_failed: '无法验证本机加密或备份保护，当前仅在内存中播放。',
    delete_failed: '清空未完成，请再试一次。',
    storage_failed: '磁盘缓存暂不可用，朗读可继续。',
    cache_unavailable: '暂时无法访问磁盘缓存，朗读可继续。',
  };
  return (
    <SettingsRow label={'缓存占用 · ' + usage} description={status.issue && feedback[status.issue]}>
      <button
        type='button'
        className='btn btn-sm'
        disabled={clearing}
        onClick={() => {
          setClearing(true);
          void quickReadAudioCache.clear().finally(() => setClearing(false));
        }}
      >
        {clearing ? '正在清空…' : '立即清空'}
      </button>
    </SettingsRow>
  );
}
