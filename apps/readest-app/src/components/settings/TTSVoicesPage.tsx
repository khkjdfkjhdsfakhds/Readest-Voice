import React, { useEffect, useMemo, useState } from 'react';
import { MdClose, MdRefresh, MdSearch } from 'react-icons/md';
import { PiSpinner } from 'react-icons/pi';
import { useAuth } from '@/context/AuthContext';
import { useAppRouter } from '@/hooks/useAppRouter';
import { useTranslation } from '@/hooks/useTranslation';
import { useVoicePreview } from '@/hooks/useVoicePreview';
import { getBookProgress } from '@/store/readerProgressStore';
import { getEnabledCustomTTSServices } from '@/store/customTTSStore';
import {
  isLocalVoicePrivacyLocked,
  resolveVoicePreviewText,
} from '@/services/tts/localVoicePrivacy';
import { asTTSController, ttsSessionManager } from '@/services/tts/TTSSessionManager';
import type { TTSVoice, TTSVoicesGroup } from '@/services/tts/types';
import { TTSUtils } from '@/services/tts/TTSUtils';
import type { VoiceLibrary } from '@/services/tts/voiceLibrary';
import { getPagePreviewText } from '@/services/tts/voicePreviewText';
import { navigateToLogin, navigateToProfile } from '@/utils/nav';
import { isVoiceAppLocal } from '@/utils/voiceApp';
import VoiceList, { getVoiceLanguageName } from '@/components/tts/VoiceList';
import VoiceServiceTabs, {
  FAVORITES_SECTION_KEY,
  resolveActiveVoiceSection,
  voiceGroupSectionKey,
} from '@/components/tts/VoiceServiceTabs';
import { BoxedList, SettingsRow, SettingsSelect } from './primitives';
import SubPageHeader from './SubPageHeader';

interface TTSVoicesPageProps {
  library: VoiceLibrary | null;
  // The language to start on: the open book's (then the only one offered), or
  // the reader's UI language.
  lang: string;
  // The open book, whose current page the previews read; null from the library.
  bookKey: string | null;
  onBack: () => void;
  onDefaultChange: () => void;
  // The engine to show at first ('' for all of them): the one on show before a
  // sign-in round trip.
  initialSection: string;
  // Runs just before the page leaves for sign-in or the plans page (a locked
  // voice, or a Readest Voice preview signed out), with the engine on show.
  onLeave: (section: string) => void;
  // Opens the Custom TTS Service editor directly when a BYOK service needs an API key.
  onConfigureService?: (serviceId: string) => void;
}

// Voices for one language, each previewable, one of them chosen as the voice
// that language is read with. The engine picker narrows the list to one
// section; the filter, to the voices whose name or language matches.
const TTSVoicesPage: React.FC<TTSVoicesPageProps> = ({
  library,
  lang: initialLang,
  bookKey,
  onBack,
  onDefaultChange,
  initialSection,
  onLeave,
  onConfigureService,
}) => {
  const _ = useTranslation();
  const router = useAppRouter();
  const { user } = useAuth();
  const [lang, setLang] = useState(initialLang);
  const [groups, setGroups] = useState<TTSVoicesGroup[] | null>(null);
  const [section, setSection] = useState(initialSection);
  const [query, setQuery] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const [defaultVoice, setDefaultVoice] = useState(() => TTSUtils.getDefaultVoice(initialLang));

  useEffect(() => {
    if (!library?.subscribe) return;
    return library.subscribe(() => {
      setRefreshTick((tick) => tick + 1);
    });
  }, [library]);

  useEffect(() => {
    if (!library) return;
    let current = true;
    setGroups(null);
    library.getVoices(lang).then((result) => current && setGroups(result));
    return () => {
      current = false;
    };
  }, [library, lang, refreshTick]);

  const handleRefreshVoices = async () => {
    if (!library?.refreshVoices || refreshing) return;
    preview.stop();
    setRefreshing(true);
    try {
      await library.refreshVoices(true);
      const updated = await library.getVoices(lang);
      setGroups(updated);
      onDefaultChange();
    } finally {
      setRefreshing(false);
    }
  };

  // The section picked while this language has it, else every engine.
  const useServiceTabs = isVoiceAppLocal();
  const activeSection = resolveActiveVoiceSection(section, groups);
  const isFavoritesSection = activeSection === FAVORITES_SECTION_KEY;
  const shownGroups =
    groups && activeSection && !isFavoritesSection
      ? groups.filter((group) => voiceGroupSectionKey(group) === activeSection)
      : groups;
  const sections = [
    { value: '', label: _('All') },
    ...(groups ?? []).map((group) => ({
      value: voiceGroupSectionKey(group),
      label: group.literalName ? group.name : _(group.name),
    })),
  ];

  // With a book open, the page being read, else a sample in the voice's
  // language; while a local-only privacy-locked service is active/default,
  // cloud previews default to the built-in safe sample sentence.
  const preview = useVoicePreview(
    (voice: TTSVoice, group: TTSVoicesGroup) => {
      const customServices = getEnabledCustomTTSServices();
      const activeController = asTTSController(ttsSessionManager.getActiveSession()?.controller);
      const localPrivacyLocked = isLocalVoicePrivacyLocked({
        activeControllerLocked: !!activeController?.isLocalOnlyLocked,
        defaultVoice,
        preferredServiceForLang: TTSUtils.getPreferredCustomService?.(lang),
        globalPreferredService: TTSUtils.getPreferredCustomService?.(),
        customServices,
        isRememberedLocalOnlyService: (id) => TTSUtils.isRememberedLocalOnlyService?.(id) ?? false,
      });
      const pageText = bookKey ? getPagePreviewText(getBookProgress(bookKey)?.range, lang) : null;
      return resolveVoicePreviewText({
        engine: group.engine,
        voice,
        bookLang: lang,
        pageText,
        localPrivacyLocked,
        customServices,
      });
    },
    () => onLeave(activeSection),
  );

  const languages = useMemo(
    () =>
      (library?.languages ?? [lang])
        .map((code) => ({ value: code, label: getVoiceLanguageName(code) }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    [library, lang],
  );

  const handleSelect = (group: TTSVoicesGroup, voice: TTSVoice) => {
    if (!group.engine) return;
    TTSUtils.setDefaultVoice(group.engine, lang, voice.id);
    setDefaultVoice({ engine: group.engine, voiceId: voice.id });
    onDefaultChange();
  };

  const handleUpgrade = () => {
    onLeave(activeSection);
    if (user) navigateToProfile(router);
    else navigateToLogin(router);
  };

  const handleLangChange = (event: React.ChangeEvent<HTMLSelectElement>) => {
    preview.stop();
    setLang(event.target.value);
    setDefaultVoice(TTSUtils.getDefaultVoice(event.target.value));
  };

  const handleSelectSection = (next: string) => {
    preview.stop();
    setSection(next);
  };

  const handleSectionChange = (event: React.ChangeEvent<HTMLSelectElement>) => {
    handleSelectSection(event.target.value);
  };

  return (
    <div className='my-4 w-full space-y-6'>
      <SubPageHeader
        parentLabel={_('TTS')}
        currentLabel={_('Voice Library')}
        description={
          bookKey
            ? _('Preview voices with the page you are reading and choose one for this language')
            : _('Preview voices and choose the one each language is read with')
        }
        onBack={onBack}
      />
      <BoxedList>
        {!useServiceTabs && (
          <SettingsRow label={_('Voice Engine')}>
            <SettingsSelect
              value={activeSection}
              onChange={handleSectionChange}
              ariaLabel={_('Voice Engine')}
              options={sections}
            />
          </SettingsRow>
        )}
        <SettingsRow label={_('Language')}>
          {bookKey ? (
            <span className='text-base-content/70 truncate'>{getVoiceLanguageName(lang)}</span>
          ) : (
            <SettingsSelect
              value={lang}
              onChange={handleLangChange}
              ariaLabel={_('Language')}
              options={languages}
            />
          )}
        </SettingsRow>
      </BoxedList>
      <div className='flex flex-col gap-4'>
        {useServiceTabs && groups && (
          <VoiceServiceTabs
            groups={groups}
            activeSection={activeSection}
            onSelectSection={handleSelectSection}
          />
        )}
        <div className='eink-bordered bg-base-100 focus-within:ring-base-content/15 eink:focus-within:ring-base-content flex h-9 w-full items-center rounded-lg focus-within:ring-2'>
          <MdSearch className='text-base-content/50 ms-3 h-4 w-4 shrink-0' />
          <input
            type='text'
            value={query}
            spellCheck={false}
            onChange={(event) => setQuery(event.target.value)}
            // Keep Esc and typed keys from reaching the Settings dialog's handlers.
            onKeyDown={(event) => event.stopPropagation()}
            placeholder={_('Filter voices')}
            aria-label={_('Filter voices')}
            className='settings-content min-w-0 flex-1 bg-transparent px-2 focus:outline-hidden'
          />
          {query && (
            <button
              type='button'
              onClick={() => setQuery('')}
              className='btn btn-ghost h-8 min-h-8 w-8 shrink-0 p-0'
              title={_('Clear')}
              aria-label={_('Clear')}
            >
              <MdClose className='text-base-content/60 h-4 w-4' />
            </button>
          )}
          {library?.refreshVoices && (
            <button
              type='button'
              onClick={() => void handleRefreshVoices()}
              disabled={refreshing}
              className='btn btn-ghost h-8 min-h-8 w-8 shrink-0 p-0'
              title={_('Refresh Voices')}
              aria-label={_('Refresh Voices')}
            >
              <MdRefresh
                className={`text-base-content/70 h-4 w-4${refreshing ? ' animate-spin' : ''}`}
              />
            </button>
          )}
        </div>
        {shownGroups ? (
          // Remounted per engine, so each one starts with every gender shown.
          <VoiceList
            key={activeSection}
            groups={shownGroups}
            query={query}
            favoritesOnly={isFavoritesSection}
            selected={defaultVoice}
            onSelect={handleSelect}
            onUpgrade={handleUpgrade}
            preview={preview}
            onRefresh={library?.refreshVoices ? () => void handleRefreshVoices() : undefined}
            refreshing={refreshing}
            onConfigureService={onConfigureService}
          />
        ) : (
          <div className='flex justify-center py-8' aria-busy='true'>
            <PiSpinner className='text-base-content/60 h-6 w-6 animate-spin' />
          </div>
        )}
      </div>
    </div>
  );
};

export default TTSVoicesPage;
