import clsx from 'clsx';
import React from 'react';
import { MdFavorite } from 'react-icons/md';
import { useTranslation } from '@/hooks/useTranslation';
import type { TTSVoicesGroup } from '@/services/tts/types';

export const FAVORITES_SECTION_KEY = '__favorites__';

/**
 * Stable section key per engine/service group: custom services share
 * `engine: 'custom-tts'` but carry distinct `group.id` values (e.g.
 * `custom-tts:local-voxcpm2`, `custom-tts:local-qwen3`,
 * `custom-tts:cloud-minimax-turbo`, `custom-tts:cloud-minimax-hd`), so every
 * service remains its own distinct filter tab and never collapses under
 * `custom-tts`.
 */
export const voiceGroupSectionKey = (group: TTSVoicesGroup): string =>
  `${group.engine}/${group.id}`;

export const resolveActiveVoiceSection = (
  section: string,
  groups: readonly TTSVoicesGroup[] | null | undefined,
): string => {
  if (section === FAVORITES_SECTION_KEY) return FAVORITES_SECTION_KEY;
  if (groups?.some((group) => voiceGroupSectionKey(group) === section)) {
    return section;
  }
  return '';
};

interface VoiceServiceTabsProps {
  groups: TTSVoicesGroup[];
  activeSection: string;
  onSelectSection: (section: string) => void;
  scrollable?: boolean;
  compact?: boolean;
}

const VoiceServiceTabs: React.FC<VoiceServiceTabsProps> = ({
  groups,
  activeSection,
  onSelectSection,
  scrollable = false,
  compact = false,
}) => {
  const _ = useTranslation();

  const tabs = [
    { key: '', label: _('All'), isFavorites: false },
    { key: FAVORITES_SECTION_KEY, label: _('Favorites'), isFavorites: true },
    ...groups.map((group) => ({
      key: voiceGroupSectionKey(group),
      label: group.literalName ? group.name : _(group.name),
      isFavorites: false,
    })),
  ];

  return (
    <div
      role='tablist'
      aria-label={_('Voice Services')}
      className={clsx(
        'flex w-full items-center [scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden',
        compact ? 'gap-1' : 'gap-1.5',
        scrollable ? 'shrink-0 flex-nowrap overflow-x-auto pb-0.5' : 'flex-wrap',
      )}
    >
      {tabs.map((tab) => {
        const selected = activeSection === tab.key;
        return (
          <button
            key={tab.key || '__all__'}
            type='button'
            role='tab'
            aria-selected={selected}
            data-section-key={tab.key}
            onClick={() => onSelectSection(tab.key)}
            className={clsx(
              'inline-flex max-w-full shrink-0 items-center gap-1 rounded-full text-xs font-medium whitespace-nowrap transition-colors',
              compact ? 'h-7 px-2.5' : 'h-8 px-3',
              'focus-visible:ring-base-content/15 focus-visible:outline-hidden focus-visible:ring-2',
              selected
                ? 'bg-base-content text-base-100 eink-inverted shadow-xs'
                : 'not-eink:bg-base-200 eink-bordered text-base-content/75 hover:bg-base-300 hover:text-base-content',
            )}
          >
            {tab.isFavorites && <MdFavorite className='h-3.5 w-3.5 shrink-0' aria-hidden='true' />}
            <span className='truncate'>{tab.label}</span>
          </button>
        );
      })}
    </div>
  );
};

export default VoiceServiceTabs;
