import { describe, expect, it } from 'vitest';
import {
  normalizeQuickReadSettings,
  parseNativeSettingChange,
} from '@/services/tts/quickRead/settings';

describe('Quick Read settings', () => {
  it('enables supported apps by default and preserves historical opt-outs', () => {
    expect(normalizeQuickReadSettings(null)).toMatchObject({
      orbVisible: true,
      selectionBubbleMode: 'all_apps',
      geminiTarget: 'auto',
      geminiAutoSubmit: true,
    });
    for (const old of ['off', 'manual', 'ai_apps_only']) {
      expect(normalizeQuickReadSettings({ selectionBubbleMode: old }).selectionBubbleMode).toBe(
        old === 'manual' ? 'off' : old,
      );
    }
  });

  it('keeps valid prompt text, validates bundle lists, and uses independent defaults', () => {
    const settings = normalizeQuickReadSettings({
      disabledBubbleBundleIds: ['com.example.app', 'com.example.app', 7, 'bad id'],
      geminiPromptTemplates: { explain: '  custom\n', summarize: '   ' },
    });
    expect(settings.disabledBubbleBundleIds).toEqual(['com.example.app']);
    expect(settings.geminiPromptTemplates.explain).toBe('  custom\n');
    expect(settings.geminiPromptTemplates.summarize).toBe(
      normalizeQuickReadSettings(null).geminiPromptTemplates.summarize,
    );
    expect(settings.aiBundleIds).not.toBe(normalizeQuickReadSettings(null).aiBundleIds);
  });

  it('accepts only supported native patches', () => {
    expect(parseNativeSettingChange('orbVisible', 'false')).toEqual({ orbVisible: false });
    expect(parseNativeSettingChange('orbVisible', '0')).toBeNull();
    expect(parseNativeSettingChange('disabledBubbleBundleIds', '[]')).toEqual({
      disabledBubbleBundleIds: [],
    });
    expect(parseNativeSettingChange('disabledBubbleBundleIds', '{')).toBeNull();
    expect(parseNativeSettingChange('geminiAutoSubmit', 'true')).toBeNull();
  });
});
