import type { TranslationFunc } from '@/hooks/useTranslation';
import type { TTSVoice, TTSVoicesGroup } from '@/services/tts/types';

export type MiniPlayerVoiceStatus = 'switching' | 'audible' | 'selected' | 'empty';

export interface MiniPlayerVoiceDisplay {
  status: MiniPlayerVoiceStatus;
  label: string;
  title: string;
  ariaLabel: string;
  voiceId: string | null;
  voiceName: string | null;
  audibleName: string | null;
}

const formatVoiceItemName = (voice: TTSVoice, _: TranslationFunc): string =>
  voice.literalName ? voice.name : _(voice.name);

/**
 * Resolves a human-readable display name for `voiceId` from the loaded voice
 * catalog groups, falling back cleanly to the raw voice ID when offline or
 * before the catalog finishes loading.
 */
export const resolveVoiceDisplayName = (
  voiceId: string | null | undefined,
  voiceGroups: readonly TTSVoicesGroup[] | undefined,
  _: TranslationFunc,
): string | null => {
  const normalized = voiceId?.trim();
  if (!normalized) return null;
  if (voiceGroups) {
    for (const group of voiceGroups) {
      const match = group.voices.find((voice) => voice.id === normalized);
      if (match) return formatVoiceItemName(match, _);
    }
  }
  return normalized;
};

/**
 * Computes the mini-player voice switcher pill text, tooltip, and status from
 * the explicit three-state TTS voice model (`audibleVoice`, `pendingVoice`,
 * `selectedVoice`):
 * - Switching/loading (`pendingVoice` set): shows switching state naming the
 *   target voice (never masking loading as already audible).
 * - Steady playing (`audibleVoice` set, `pendingVoice` null): shows the truly
 *   audible voice display name.
 * - Paused (`audibleVoice` null, `pendingVoice` null): shows `selectedVoice`
 *   display name, or a clean fallback label if none is selected yet.
 */
export const resolveMiniPlayerVoiceDisplay = ({
  audibleVoice,
  pendingVoice,
  selectedVoice,
  voiceGroups,
  _,
}: {
  audibleVoice?: string | null;
  pendingVoice?: string | null;
  selectedVoice?: string | null;
  voiceGroups?: readonly TTSVoicesGroup[];
  _: TranslationFunc;
}): MiniPlayerVoiceDisplay => {
  const pendingName = resolveVoiceDisplayName(pendingVoice, voiceGroups, _);
  const audibleName = resolveVoiceDisplayName(audibleVoice, voiceGroups, _);
  const selectedName = resolveVoiceDisplayName(selectedVoice, voiceGroups, _);

  if (pendingName && pendingVoice) {
    const label = _('Switching to {{voice}}', { voice: pendingName });
    const title = audibleName && audibleName !== pendingName ? `${label} (${audibleName})` : label;
    return {
      status: 'switching',
      label,
      title,
      ariaLabel: `${_('Switch Voice')}: ${label}`,
      voiceId: pendingVoice,
      voiceName: pendingName,
      audibleName,
    };
  }

  if (audibleName && audibleVoice) {
    return {
      status: 'audible',
      label: audibleName,
      title: audibleName,
      ariaLabel: `${_('Switch Voice')}: ${audibleName}`,
      voiceId: audibleVoice,
      voiceName: audibleName,
      audibleName,
    };
  }

  if (selectedName && selectedVoice) {
    return {
      status: 'selected',
      label: selectedName,
      title: selectedName,
      ariaLabel: `${_('Switch Voice')}: ${selectedName}`,
      voiceId: selectedVoice,
      voiceName: selectedName,
      audibleName: null,
    };
  }

  const fallback = _('Select Voice');
  return {
    status: 'empty',
    label: fallback,
    title: fallback,
    ariaLabel: fallback,
    voiceId: null,
    voiceName: null,
    audibleName: null,
  };
};
