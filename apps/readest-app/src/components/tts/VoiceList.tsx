import clsx from 'clsx';
import React, { useEffect, useState } from 'react';
import {
  MdCheck,
  MdFavorite,
  MdFavoriteBorder,
  MdPlayArrow,
  MdRefresh,
  MdStop,
} from 'react-icons/md';
import { PiSpinner } from 'react-icons/pi';
import { BoxedList, SettingLabel } from '@/components/settings/primitives';
import { useTranslation } from '@/hooks/useTranslation';
import type { VoicePreviewStatus } from '@/hooks/useVoicePreview';
import { CLOUD_MINIMAX_TURBO_SERVICE_ID } from '@/services/tts/localVoicePrivacy';
import { MEDIA_OVERLAY_VOICE_ID } from '@/services/tts/mediaOverlay';
import type { TTSVoice, TTSVoicesGroup } from '@/services/tts/types';
import { TTSUtils } from '@/services/tts/TTSUtils';
import { canPreviewEngine } from '@/services/tts/voicePreview';
import { getLanguageName } from '@/utils/lang';
import { getLocale } from '@/utils/misc';

type GenderFilter = 'all' | 'female' | 'male';

// "English (United States)" in the reader's UI language.
export const getVoiceLanguageName = (lang: string): string => {
  try {
    const names = new Intl.DisplayNames([getLocale()], {
      type: 'language',
      languageDisplay: 'standard',
    });
    return names.of(lang) ?? lang;
  } catch {
    return getLanguageName(lang);
  }
};

interface VoiceListProps {
  groups: TTSVoicesGroup[];
  // The voice in use (reader) or the language's default (Settings); a missing
  // engine matches the id in any group.
  selected: { engine?: string; voiceId: string } | null;
  onSelect: (group: TTSVoicesGroup, voice: TTSVoice) => void;
  // A voice the reader's plan lacks: tapping it leads here instead.
  onUpgrade: () => void;
  preview: {
    toggle: (group: TTSVoicesGroup, voice: TTSVoice) => void;
    statusOf: (group: TTSVoicesGroup, voice: TTSVoice) => VoicePreviewStatus | null;
  };
  // Only the voices whose name or language contains it, in any case; the
  // gender tab narrows them further.
  query?: string;
  // When true, restricts the list strictly to favorited voices (without
  // repeating them in an extra top Favorites section).
  favoritesOnly?: boolean;
  // Optional refresh handler surfaced inside offline empty service groups.
  onRefresh?: () => void;
  refreshing?: boolean;
  // Optional callback to jump straight into a custom service's API key editor.
  onConfigureService?: (serviceId: string) => void;
  // Optional explicit global default voice indicator + setter (Voice dashboard).
  defaultVoice?: { engine?: string; voiceId: string } | null;
  onSetDefault?: (group: TTSVoicesGroup, voice: TTSVoice) => void;
  // Optional callback fired immediately after toggling a favorite heart.
  onFavoritesChange?: (favorites: string[]) => void;
  // Compact row density so 9+ voice rows fit simultaneously in desktop picker.
  compact?: boolean;
}

// Every group names its engine, though the type leaves it optional.
const engineOf = (group: TTSVoicesGroup) => group.engine ?? group.id;
const favoriteKeyOf = (group: TTSVoicesGroup, voice: TTSVoice) =>
  TTSUtils.favoriteVoiceKey(engineOf(group), voice.id);

// The book's own recording. It leads the list (TTSController.getVoices) and
// has no heart: its id is the same in every narrated book.
const isNarration = (voice: TTSVoice) => voice.id === MEDIA_OVERLAY_VOICE_ID;

// Voices by engine, one boxed list each, filterable by gender, with the
// favorited ones repeated in a Favorites list above the engines. A row's round
// button previews the voice and its heart favorites it; the rest of the row
// picks it.
const VoiceList: React.FC<VoiceListProps> = ({
  groups,
  selected,
  onSelect,
  onUpgrade,
  preview,
  query = '',
  favoritesOnly = false,
  onRefresh,
  refreshing = false,
  onConfigureService,
  defaultVoice = null,
  onSetDefault,
  onFavoritesChange,
  compact = false,
}) => {
  const _ = useTranslation();
  const [gender, setGender] = useState<GenderFilter>('all');
  const [favorites, setFavorites] = useState(() => TTSUtils.getFavoriteVoices());
  // The Favorites list keeps the voices it opened with: a row coming or going
  // above the heart being tapped would move the rows under the finger. Hearts
  // still show each change at once, and the list catches up on the next open
  // (or when switching into the dedicated Favorites filter tab).
  const [listed, setListed] = useState(favorites);
  useEffect(() => {
    if (!favoritesOnly) return;
    const latest = TTSUtils.getFavoriteVoices();
    setFavorites(latest);
    setListed(latest);
  }, [favoritesOnly]);
  useEffect(() => {
    return TTSUtils.subscribePreferences?.(() => {
      const latest = TTSUtils.getFavoriteVoices();
      setFavorites(latest);
      if (favoritesOnly) setListed(latest);
    });
  }, [favoritesOnly]);
  // A name a user's own service gave is shown as is; built-in names are UI strings.
  const nameOf = (item: TTSVoice | TTSVoicesGroup) => (item.literalName ? item.name : _(item.name));
  const candidateGroups = favoritesOnly
    ? groups
        .map((group) => ({
          ...group,
          voices: group.voices.filter((voice) => listed.includes(favoriteKeyOf(group, voice))),
        }))
        .filter((group) => group.voices.length > 0)
    : groups;
  const hasGenders = candidateGroups.some((group) => group.voices.some((voice) => voice.gender));
  // The retained tab only applies while the shown voices actually include one
  // of that gender: groups without gender metadata, or an engine that only
  // has male voices, must not hide behind a Female tab left over from another
  // engine. Fall back to "all" for matching and the selected-tab state; the
  // choice itself is kept and comes back once such voices are shown again.
  const hasSelectedGender = candidateGroups.some((group) =>
    group.voices.some((voice) => voice.gender === gender),
  );
  const effectiveGender = gender === 'all' || hasSelectedGender ? gender : 'all';
  const needle = query.trim().toLowerCase();
  const matches = (voice: TTSVoice) =>
    (effectiveGender === 'all' || voice.gender === effectiveGender) &&
    (!needle ||
      `${nameOf(voice)} ${getVoiceLanguageName(voice.lang)}`.toLowerCase().includes(needle));
  const shown = candidateGroups
    .map((group) => ({ group, voices: group.voices.filter(matches) }))
    .filter(
      ({ group, voices }) =>
        voices.length > 0 ||
        ((group.offline || group.missingApiKey || group.invalidApiKey) &&
          !favoritesOnly &&
          !needle),
    );
  // With one engine picked, the groups are that engine's alone, and so are
  // its favorites. In dedicated Favorites-tab mode every shown row is already
  // a favorite, so omit the duplicate top Favorites box.
  const favoriteRows = favoritesOnly
    ? []
    : shown.flatMap(({ group, voices }) =>
        voices
          .filter((voice) => listed.includes(favoriteKeyOf(group, voice)))
          .map((voice) => ({ group, voice })),
      );
  const narration = shown.filter(({ voices }) => voices.some(isNarration));
  const engines = shown.filter(({ voices }) => !voices.some(isNarration));

  const genderLabel = (value: TTSVoice['gender'] | GenderFilter) =>
    value === 'female' ? _('Female') : value === 'male' ? _('Male') : _('All');

  const toggleFavorite = (group: TTSVoicesGroup, voice: TTSVoice) => {
    TTSUtils.toggleFavoriteVoice(engineOf(group), voice.id);
    const next = TTSUtils.getFavoriteVoices();
    setFavorites(next);
    onFavoritesChange?.(next);
  };

  const renderRow = (group: TTSVoicesGroup, voice: TTSVoice, section: string) => {
    const isSelected =
      !!selected &&
      selected.voiceId === voice.id &&
      (!selected.engine || selected.engine === group.engine);
    const isDefault =
      !!defaultVoice &&
      defaultVoice.voiceId === voice.id &&
      (!defaultVoice.engine || defaultVoice.engine === engineOf(group));
    // A voice the plan lacks stays tappable: it leads to the upgrade.
    const locked = !!voice.disabled && !!voice.tier;
    const status = preview.statusOf(group, voice);
    const canPreview = canPreviewEngine(group.engine) && (!voice.disabled || locked);
    const isFavorite = favorites.includes(favoriteKeyOf(group, voice));
    const previewIconClass = compact ? 'h-4 w-4' : 'h-5 w-5';
    const favoriteIconClass = compact ? 'h-4 w-4' : 'h-5 w-5';
    return (
      <div
        key={`${section}:${group.id}:${voice.id}`}
        className={clsx(
          'flex items-center',
          compact
            ? 'min-h-10 gap-1.5 py-0.5 pe-2 sm:min-h-9 sm:gap-2 sm:py-0 sm:pe-3'
            : 'min-h-14 gap-3 pe-4',
        )}
      >
        {canPreview && (
          <button
            type='button'
            aria-label={
              status ? _('Stop Preview') : _('Preview {{voice}}', { voice: nameOf(voice) })
            }
            title={status ? _('Stop Preview') : _('Preview')}
            aria-pressed={!!status}
            onClick={() => preview.toggle(group, voice)}
            className={clsx(
              'eink-bordered flex shrink-0 items-center justify-center rounded-full transition-colors duration-150',
              compact ? 'h-7 w-7' : 'h-10 w-10',
              'focus-visible:ring-base-content/15 focus-visible:outline-hidden focus-visible:ring-2',
              status
                ? 'bg-base-content text-base-100 eink-inverted'
                : 'not-eink:bg-base-200 hover:bg-base-300',
            )}
          >
            {status === 'loading' ? (
              <PiSpinner className={clsx(previewIconClass, 'animate-spin')} />
            ) : status === 'playing' ? (
              <MdStop className={previewIconClass} />
            ) : (
              <MdPlayArrow className={previewIconClass} />
            )}
          </button>
        )}
        <button
          type='button'
          disabled={voice.disabled && !locked}
          // The Favorites copy shows the check too, but only one row is current.
          aria-current={(isSelected && section !== 'favorites') || undefined}
          onClick={() => (locked ? onUpgrade() : onSelect(group, voice))}
          className={clsx(
            'flex min-w-0 flex-1 items-center self-stretch text-start disabled:cursor-not-allowed',
            compact ? 'gap-1.5 py-0.5' : 'gap-2 py-2',
          )}
        >
          <span className={clsx('flex min-w-0 flex-1 flex-col', compact ? 'gap-0.5' : 'gap-0.5')}>
            <SettingLabel
              className={clsx(
                'block min-w-0 truncate',
                compact && 'text-[13px] leading-tight',
                voice.disabled && 'text-base-content/60',
              )}
            >
              {nameOf(voice)}
            </SettingLabel>
            <span className='flex min-w-0 items-center gap-1'>
              <span
                className={clsx(
                  'text-base-content/65 min-w-0 truncate',
                  compact ? 'text-[11px] leading-tight' : 'text-[0.85em]',
                )}
              >
                {[
                  getVoiceLanguageName(voice.lang),
                  voice.variant === 'multilingual' && _('Multilingual'),
                  voice.variant === 'expressive' && _('Expressive'),
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
              {voice.gender && (
                <span className='badge badge-xs sm:badge-sm badge-ghost shrink-0'>
                  {genderLabel(voice.gender)}
                </span>
              )}
              {voice.tier && (
                <span className='badge badge-xs sm:badge-sm badge-ghost shrink-0'>
                  {voice.tier === 'pro' ? _('Pro') : _('Plus')}
                </span>
              )}
            </span>
          </span>
          <span
            className={clsx(
              'shrink-0 justify-center',
              isSelected ? 'flex w-5' : 'hidden sm:flex sm:w-5',
            )}
          >
            {isSelected && <MdCheck className='h-5 w-5' aria-hidden='true' />}
          </span>
        </button>
        {onSetDefault && !isNarration(voice) && (
          <button
            type='button'
            disabled={voice.disabled && !locked}
            aria-pressed={isDefault}
            aria-label={
              isDefault
                ? _('{{voice}} is Default', { voice: nameOf(voice) })
                : _('Set {{voice}} as Default', { voice: nameOf(voice) })
            }
            onClick={(e) => {
              e.stopPropagation();
              if (locked) onUpgrade();
              else onSetDefault(group, voice);
            }}
            className={clsx(
              'shrink-0 rounded-full font-medium whitespace-nowrap transition-colors',
              compact ? 'px-2 py-0.5 text-[11px]' : 'px-2.5 py-1 text-xs',
              'focus-visible:ring-base-content/15 focus-visible:outline-hidden focus-visible:ring-2',
              isDefault
                ? 'bg-base-content text-base-100 eink-inverted'
                : 'not-eink:bg-base-200 eink-bordered text-base-content/75 hover:bg-base-300 hover:text-base-content',
            )}
          >
            {isDefault ? _('Default Voice') : _('Set Default')}
          </button>
        )}
        {isNarration(voice) ? (
          // Keeps the check at the same place as in the rows with a heart.
          <span className={clsx('shrink-0', compact ? 'w-7' : 'w-10')} aria-hidden='true' />
        ) : (
          <button
            type='button'
            aria-label={
              isFavorite
                ? _('Remove {{voice}} from favorites', { voice: nameOf(voice) })
                : _('Add {{voice}} to favorites', { voice: nameOf(voice) })
            }
            title={isFavorite ? _('Remove from favorites') : _('Add to favorites')}
            onClick={() => toggleFavorite(group, voice)}
            className={clsx(
              'flex shrink-0 items-center justify-center rounded-full transition-colors duration-150',
              compact ? 'h-7 w-7' : 'h-10 w-10',
              'focus-visible:ring-base-content/15 focus-visible:outline-hidden focus-visible:ring-2',
              isFavorite ? 'text-base-content' : 'text-base-content/50 hover:text-base-content',
            )}
          >
            {isFavorite ? (
              <MdFavorite className={favoriteIconClass} aria-hidden='true' />
            ) : (
              <MdFavoriteBorder className={favoriteIconClass} aria-hidden='true' />
            )}
          </button>
        )}
      </div>
    );
  };

  const boxedCompactClass = compact ? '[&>h3]:mb-1 [&>h3]:text-[11px]' : undefined;
  const boxedCompactInnerClass = compact ? 'ps-2.5 sm:ps-3' : undefined;

  const renderGroup = ({ group, voices }: (typeof shown)[number]) => {
    const groupTitle = group.missingApiKey
      ? `${nameOf(group)} · ${_('API Key Required')}`
      : group.invalidApiKey
        ? `${nameOf(group)} · ${_('Invalid API Key')}`
        : group.offline
          ? `${nameOf(group)} · ${_('Offline')}`
          : nameOf(group);
    const needsApiKeyConfig = group.missingApiKey || group.invalidApiKey;

    return (
      <BoxedList
        key={group.id}
        title={groupTitle}
        className={boxedCompactClass}
        innerClassName={boxedCompactInnerClass}
      >
        {voices.length > 0 ? (
          voices.map((voice) => renderRow(group, voice, 'group'))
        ) : needsApiKeyConfig ? (
          <div
            className={clsx(
              'flex flex-wrap items-center justify-between gap-2',
              compact ? 'min-h-10 py-1.5 pe-2 sm:pe-3' : 'min-h-14 gap-3 py-2 pe-4',
            )}
          >
            <span className={clsx('text-base-content/75', compact ? 'text-xs' : 'text-sm')}>
              {group.invalidApiKey
                ? _('MiniMax API key is invalid or expired — update it in settings')
                : _('Add your MiniMax API key to load Chinese voices')}
            </span>
            {onConfigureService && (
              <button
                type='button'
                onClick={() =>
                  onConfigureService(group.customServiceId || CLOUD_MINIMAX_TURBO_SERVICE_ID)
                }
                className='btn btn-contrast btn-xs shrink-0'
              >
                {_('Configure API Key')}
              </button>
            )}
          </div>
        ) : (
          <div
            className={clsx(
              'flex flex-wrap items-center justify-between gap-2',
              compact ? 'min-h-10 py-1.5 pe-2 sm:pe-3' : 'min-h-14 gap-3 py-2 pe-4',
            )}
          >
            <span className={clsx('text-base-content/70', compact ? 'text-xs' : 'text-sm')}>
              {_('Service offline — start the local TTS hub and refresh')}
            </span>
            {onRefresh && (
              <button
                type='button'
                onClick={onRefresh}
                disabled={refreshing}
                className='btn btn-ghost btn-xs eink-bordered shrink-0 gap-1'
                aria-label={_('Refresh Voices')}
              >
                <MdRefresh className={clsx('h-3.5 w-3.5', refreshing && 'animate-spin')} />
                <span>{_('Refresh Voices')}</span>
              </button>
            )}
          </div>
        )}
      </BoxedList>
    );
  };

  const genderRadioGroup = (
    <div
      role='radiogroup'
      aria-label={_('Gender')}
      className='bg-base-200 eink-bordered inline-flex items-center self-start rounded-full p-0.5'
    >
      {(['all', 'female', 'male'] as const).map((value) => (
        <button
          key={value}
          type='button'
          role='radio'
          aria-checked={effectiveGender === value}
          onClick={() => setGender(value)}
          className={clsx(
            'flex items-center justify-center rounded-full font-medium transition-colors',
            compact ? 'h-7 px-3 text-xs' : 'h-9 px-4 text-[0.85em]',
            'focus-visible:ring-base-content/15 focus-visible:outline-hidden focus-visible:ring-2',
            effectiveGender === value
              ? 'bg-base-300 text-base-content eink-inverted shadow-xs'
              : 'text-base-content/60 hover:text-base-content',
          )}
        >
          {genderLabel(value)}
        </button>
      ))}
    </div>
  );

  return (
    <div className={clsx('flex w-full flex-col', compact ? 'gap-1.5' : 'gap-4')}>
      {hasGenders &&
        (compact ? (
          <div className='not-eink:bg-base-100/95 not-eink:backdrop-blur-xs eink:bg-base-100 sticky top-0 z-10 pt-0.5 pb-1'>
            {genderRadioGroup}
          </div>
        ) : (
          genderRadioGroup
        ))}
      {shown.length === 0 && (
        <p className='text-base-content/70 px-4 py-6 text-center'>
          {favoritesOnly && candidateGroups.length === 0
            ? _('No favorite voices')
            : effectiveGender === 'all' && !needle
              ? _('No voices available')
              : _('No voices match this filter')}
        </p>
      )}
      {narration.map(renderGroup)}
      {favoriteRows.length > 0 && (
        <BoxedList
          title={_('Favorites')}
          className={boxedCompactClass}
          innerClassName={boxedCompactInnerClass}
        >
          {favoriteRows.map(({ group, voice }) => renderRow(group, voice, 'favorites'))}
        </BoxedList>
      )}
      {engines.map(renderGroup)}
    </div>
  );
};

export default VoiceList;
