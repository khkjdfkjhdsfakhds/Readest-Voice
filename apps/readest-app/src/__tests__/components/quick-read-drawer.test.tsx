// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import QuickReadDrawer from '@/components/QuickReadDrawer';
import type { QuickReadController } from '@/services/tts/quickRead/QuickReadController';
import {
  formatQuickReadRate,
  snapQuickReadRate,
  stepQuickReadRate,
} from '@/services/tts/quickRead/speed';
import type { QuickReadSnapshot } from '@/services/tts/quickRead/types';

function makeSnapshot(overrides: Partial<QuickReadSnapshot> = {}): QuickReadSnapshot {
  return {
    requestId: 'qr-drawer-1',
    stateSeq: 1,
    lifecycle: 'active',
    cloudPrefetchMode: 'smart_tail',
    paidCloud: true,
    estimatedSpokenChars: 5000,
    actualDispatchedChars: 12,
    cacheReusedChars: 0,
    pendingPrefetchChars: 0,
    modelUsage: [],
    status: 'playing',
    sourceLabel: 'Antigravity',
    engineBadge: 'MiniMax Turbo',
    voiceId: 'cloud-minimax-turbo:female-1',
    localOnly: false,
    currentClause: '第一句测试。',
    clauseIndex: 0,
    totalClauses: 1,
    rate: 1.0,
    skipCodeBlocks: true,
    hasNextReply: false,
    partialWarning: false,
    errorCode: null,
    errorMessage: null,
    canRetry: false,
    canSkip: false,
    canReadClipboard: false,
    clipboardCharEstimate: 0,
    clipboardAgeSec: null,
    selectionBubbleMode: 'all_apps',
    earconEnabled: true,
    clauses: [
      {
        index: 0,
        text: '第一句测试。',
        kind: 'paragraph',
        sourceSpans: [],
        anchor: { blockId: 'b1', offsetUtf16: 0 },
      },
    ],
    nextReplyKey: null,
    rawBlocks: [{ kind: 'paragraph', text: '第一句测试。' }],
    rawText: '第一句测试。',
    sourceKind: 'selection',
    sourceOrigin: 'ax_selection',
    allowDiskCache: true,
    mode: 'selection',
    drawerOpen: true,
    ...overrides,
  };
}

describe('QuickRead speed helpers & QuickReadDrawer', () => {
  afterEach(() => {
    cleanup();
  });

  it('snaps, steps, and formats rates cleanly over 0.05x..2.00x', () => {
    expect(snapQuickReadRate(0.01)).toBe(0.05);
    expect(snapQuickReadRate(0.074)).toBe(0.05);
    expect(snapQuickReadRate(0.076)).toBe(0.1);
    expect(snapQuickReadRate(1.126)).toBe(1.15);
    expect(snapQuickReadRate(2.5)).toBe(2.0);
    expect(snapQuickReadRate(Number.NaN)).toBe(1.0);

    expect(stepQuickReadRate(0.05, -1)).toBe(0.05);
    expect(stepQuickReadRate(0.05, 1)).toBe(0.1);
    expect(stepQuickReadRate(1.0, -1)).toBe(0.95);
    expect(stepQuickReadRate(1.0, 1)).toBe(1.05);
    expect(stepQuickReadRate(2.0, 1)).toBe(2.0);

    expect(formatQuickReadRate(0.05)).toBe('0.05×');
    expect(formatQuickReadRate(0.5)).toBe('0.5×');
    expect(formatQuickReadRate(1.0)).toBe('1.0×');
    expect(formatQuickReadRate(1.15)).toBe('1.15×');
    expect(formatQuickReadRate(2.0)).toBe('2.0×');
  });

  it('renders 0.05x-2.0x slider, fine-steps +/-, resets to 1.0x, and omits cloud confirm UI', () => {
    const setRate = vi.fn(async () => {});
    const controller = {
      setRate,
      setDrawerOpen: vi.fn(),
      toggleSkipCodeBlocks: vi.fn(async () => {}),
      jumpToClause: vi.fn(async () => {}),
      prevClause: vi.fn(async () => {}),
      nextClause: vi.fn(async () => {}),
      togglePause: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      retryClause: vi.fn(async () => {}),
      skipClause: vi.fn(async () => {}),
    } as unknown as QuickReadController;

    const { rerender } = render(
      <QuickReadDrawer controller={controller} snapshot={makeSnapshot({ rate: 1.0 })} />,
    );

    expect(screen.queryByText('继续云端朗读')).toBeNull();

    const slider = screen.getByLabelText('朗读语速') as HTMLInputElement;
    expect(slider.min).toBe('0.05');
    expect(slider.max).toBe('2');
    expect(slider.step).toBe('0.05');
    expect(slider.value).toBe('1');

    // Drag preview does not commit until pointer release.
    fireEvent.pointerDown(slider);
    fireEvent.change(slider, { target: { value: '0.25' } });
    expect(screen.getByLabelText('重置语速为 1.0×').textContent).toBe('0.25×');
    expect(setRate).not.toHaveBeenCalled();

    fireEvent.change(slider, { target: { value: '0.35' } });
    expect(screen.getByLabelText('重置语速为 1.0×').textContent).toBe('0.35×');
    expect(setRate).not.toHaveBeenCalled();

    fireEvent.pointerUp(slider);
    expect(setRate).toHaveBeenCalledTimes(1);
    expect(setRate).toHaveBeenLastCalledWith(0.35);

    // Fine step + / - and boundary clamping
    rerender(<QuickReadDrawer controller={controller} snapshot={makeSnapshot({ rate: 0.35 })} />);
    fireEvent.click(screen.getByLabelText('提高语速'));
    expect(setRate).toHaveBeenLastCalledWith(0.4);
    fireEvent.click(screen.getByLabelText('降低语速'));
    expect(setRate).toHaveBeenLastCalledWith(0.3);

    rerender(<QuickReadDrawer controller={controller} snapshot={makeSnapshot({ rate: 0.05 })} />);
    expect((screen.getByLabelText('降低语速') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByLabelText('重置语速为 1.0×').textContent).toBe('0.05×');

    fireEvent.click(screen.getByLabelText('重置语速为 1.0×'));
    expect(setRate).toHaveBeenLastCalledWith(1.0);
  });
});
