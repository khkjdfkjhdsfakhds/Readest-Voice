import { describe, expect, it } from 'vitest';
import {
  normalizeQuickReadSettings,
  parseNativeSettingChange,
} from '@/services/tts/quickRead/settings';
import { DEFAULT_SELECTION_BUBBLE_ACTIONS } from '@/services/tts/quickRead/types';

describe('Quick Read settings', () => {
  it('enables supported apps by default and preserves historical opt-outs', () => {
    expect(normalizeQuickReadSettings(null)).toMatchObject({
      selectionBubbleMode: 'all_apps',
      selectionBubbleActions: [
        'explain',
        'copy',
        'translate',
        'summarize',
        'selection',
        'from_here',
      ],
      geminiTarget: 'auto',
      geminiAutoSubmit: true,
    });
    for (const old of ['off', 'manual', 'ai_apps_only']) {
      expect(normalizeQuickReadSettings({ selectionBubbleMode: old }).selectionBubbleMode).toBe(
        old === 'manual' ? 'off' : old,
      );
    }
  });

  it('defaults to smart tail and accepts the three cloud modes', () => {
    expect(normalizeQuickReadSettings(null).cloudPrefetchMode).toBe('smart_tail');
    expect(normalizeQuickReadSettings({ cloudPrefetchMode: 'invalid' }).cloudPrefetchMode).toBe(
      'smart_tail',
    );
    for (const cloudPrefetchMode of ['smart_tail', 'zero_prefetch', 'eager']) {
      expect(normalizeQuickReadSettings({ cloudPrefetchMode }).cloudPrefetchMode).toBe(
        cloudPrefetchMode,
      );
      expect(parseNativeSettingChange('cloudPrefetchMode', cloudPrefetchMode)).toEqual({
        cloudPrefetchMode,
      });
    }
  });

  it('deduplicates and orders enabled selection bubble actions', () => {
    const settings = normalizeQuickReadSettings({
      selectionBubbleActions: ['selection', 'bad', 'explain', 'selection'],
    });
    expect(settings.selectionBubbleActions).toEqual(['explain', 'selection']);
  });

  it('uses independent defaults when no valid selection bubble actions are provided', () => {
    for (const selectionBubbleActions of [undefined, [], ['bad', 7], 'explain']) {
      const settings = normalizeQuickReadSettings({ selectionBubbleActions });
      expect(settings.selectionBubbleActions).toEqual(DEFAULT_SELECTION_BUBBLE_ACTIONS);
      expect(settings.selectionBubbleActions).not.toBe(DEFAULT_SELECTION_BUBBLE_ACTIONS);
      expect(settings.selectionBubbleActions).not.toBe(
        normalizeQuickReadSettings(null).selectionBubbleActions,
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
    expect(parseNativeSettingChange('orbVisible', 'false')).toBeNull();
    for (const orbVisible of [true, false, undefined, null, { malformed: true }]) {
      expect(normalizeQuickReadSettings({ orbVisible, earconEnabled: false })).not.toHaveProperty(
        'orbVisible',
      );
      expect(normalizeQuickReadSettings({ orbVisible, earconEnabled: false }).earconEnabled).toBe(
        false,
      );
    }
    expect(parseNativeSettingChange('orbVisible', '0')).toBeNull();
    expect(parseNativeSettingChange('disabledBubbleBundleIds', '[]')).toEqual({
      disabledBubbleBundleIds: [],
    });
    expect(parseNativeSettingChange('disabledBubbleBundleIds', '{')).toBeNull();
    expect(parseNativeSettingChange('geminiAutoSubmit', 'true')).toBeNull();
  });

  it('migrates both versions of built-in Gemini prompts to the short defaults', () => {
    const short = {
      explain: '解释这段文本：',
      translate: '结合原文和译文，进一步解释：',
      summarize: '总结以下内容：',
    };
    const v1 = {
      explain: '请用通俗易懂的中文解释下面这段内容：',
      translate:
        '请将下面这段内容翻译成自然流畅的中文（如果原文已是中文，则翻译成自然地道的英文）：',
      summarize: '请用简洁清晰的要点总结下面这段内容的核心意思：',
    };
    const v2 = {
      explain:
        '请直接用简体中文解释下面内容，不要寒暄或复述问题。先用一句大白话说明它是什么、解决什么问题，必要时举一个简短例子（尽量控制在 120 字内）。',
      translate:
        '请基于下面的原文和参考译文，直接用简体中文进一步解释（不要寒暄）。先给直接结论，再说明关键语境或容易忽略的细节。',
      summarize:
        '请直接用简体中文总结下面内容，不要寒暄或复述问题。第一句先给核心结论，下面列最多 3 条不重复的关键要点，保留重要数字、条件和否定含义；如果原文很短，只用一句话总结。',
    };
    for (const geminiPromptTemplates of [{}, v1, v2]) {
      expect(normalizeQuickReadSettings({ geminiPromptTemplates })).toMatchObject({
        geminiPromptTemplates: short,
        geminiAutoSubmit: true,
      });
    }

    const custom = {
      explain: '  请保留这个模板  ',
      translate: v2.translate + '\n',
      summarize: '请只列要点',
    };
    const saved = normalizeQuickReadSettings({
      geminiPromptTemplates: custom,
      geminiTarget: 'native_app',
      geminiAutoSubmit: false,
    });
    expect(saved.geminiPromptTemplates).toEqual(custom);
    expect(saved).toMatchObject({ geminiTarget: 'native_app', geminiAutoSubmit: false });
  });
});
