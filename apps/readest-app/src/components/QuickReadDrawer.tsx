'use client';

import React, { useEffect, useRef, useState } from 'react';
import { FiPause, FiPlay, FiSkipBack, FiSkipForward, FiSquare, FiX } from 'react-icons/fi';
import type { QuickReadController } from '@/services/tts/quickRead/QuickReadController';
import {
  QUICK_READ_SPEED_DEFAULT,
  QUICK_READ_SPEED_MAX,
  QUICK_READ_SPEED_MIN,
  QUICK_READ_SPEED_STEP,
  formatQuickReadRate,
  snapQuickReadRate,
  stepQuickReadRate,
} from '@/services/tts/quickRead/speed';
import type { QuickReadSnapshot } from '@/services/tts/quickRead/types';

interface QuickReadDrawerProps {
  controller: QuickReadController;
  snapshot: QuickReadSnapshot;
}

/**
 * Optional "展开全文" reading drawer rendered inside the main Readest Voice window.
 * Memory-only: never writes to the bookshelf, reading stats, or disk cache.
 */
const QuickReadDrawer: React.FC<QuickReadDrawerProps> = ({ controller, snapshot }) => {
  const [autoFollow, setAutoFollow] = useState(true);
  const [draftRate, setDraftRate] = useState<number | null>(null);
  const draggingRateRef = useRef(false);
  const draftRateRef = useRef<number | null>(null);

  useEffect(() => {
    if (!draggingRateRef.current) {
      draftRateRef.current = null;
      setDraftRate(null);
    }
  }, [snapshot.rate]);

  useEffect(() => {
    if (!snapshot.drawerOpen || !autoFollow) return;
    const el = document.getElementById(`qr-clause-${snapshot.clauseIndex}`);
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [snapshot.clauseIndex, snapshot.drawerOpen, autoFollow]);

  if (!snapshot.drawerOpen) return null;

  const isPlaying = snapshot.status === 'playing';
  const isFinished = snapshot.status === 'finished_reply';
  const canTogglePlayback = isPlaying || snapshot.status === 'paused' || isFinished;
  const displayedRate = draftRate ?? snapshot.rate;
  const sliderRate = snapQuickReadRate(displayedRate);
  const commitDraftRate = () => {
    if (!draggingRateRef.current) return;
    draggingRateRef.current = false;
    const next = draftRateRef.current;
    draftRateRef.current = null;
    setDraftRate(null);
    if (next !== null) void controller.setRate(next);
  };
  const badgeText = snapshot.localOnly
    ? `本地 · ${snapshot.engineBadge}`
    : `云端 · ${snapshot.engineBadge}`;

  return (
    <div
      className='fixed inset-0 z-[1200] flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm'
      role='dialog'
      aria-label='随手朗读全文'
      onClick={(e) => {
        if (e.target === e.currentTarget) controller.setDrawerOpen(false);
      }}
    >
      <div className='flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-base-content/15 bg-base-100 shadow-2xl'>
        <div className='flex items-center justify-between gap-3 border-b border-base-content/10 px-5 py-3.5'>
          <div className='flex min-w-0 items-center gap-2.5'>
            <span className='truncate text-base font-semibold'>随手朗读全文</span>
            <span
              className={`shrink-0 rounded-full px-2.5 py-0.5 text-xs font-medium ${
                snapshot.localOnly
                  ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                  : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
              }`}
            >
              {badgeText}
            </span>
            {snapshot.sourceLabel && (
              <span className='truncate text-xs text-base-content/60'>{snapshot.sourceLabel}</span>
            )}
          </div>
          <div className='flex items-center gap-2'>
            <button
              type='button'
              className={`rounded-lg px-2.5 py-1 text-xs font-medium transition ${
                snapshot.skipCodeBlocks
                  ? 'bg-base-content/10 text-base-content/80'
                  : 'bg-primary/15 text-primary'
              }`}
              onClick={() => void controller.toggleSkipCodeBlocks()}
            >
              {snapshot.skipCodeBlocks ? '已跳过代码块' : '朗读代码块'}
            </button>
            <button
              type='button'
              className='rounded-lg p-1.5 text-base-content/70 hover:bg-base-content/10'
              aria-label='收起全文'
              onClick={() => controller.setDrawerOpen(false)}
            >
              <FiX size={18} />
            </button>
          </div>
        </div>

        <div
          className='flex-1 space-y-2.5 overflow-y-auto px-6 py-5'
          onWheel={() => setAutoFollow(false)}
        >
          {snapshot.clauses.length === 0 ? (
            <p className='py-12 text-center text-sm text-base-content/50'>暂无正在朗读的内容</p>
          ) : (
            snapshot.clauses.map((clause) => {
              const active = clause.index === snapshot.clauseIndex;
              return (
                <button
                  key={clause.index}
                  id={`qr-clause-${clause.index}`}
                  type='button'
                  className={`block w-full rounded-xl px-4 py-2.5 text-left text-[18px] leading-relaxed transition ${
                    active
                      ? 'bg-primary/15 font-medium text-base-content ring-1 ring-primary/40'
                      : 'text-base-content/75 hover:bg-base-content/5'
                  } ${clause.isCodePlaceholder ? 'italic text-base-content/50' : ''}`}
                  onClick={() => {
                    setAutoFollow(true);
                    void controller.jumpToClause(clause.index);
                  }}
                >
                  {clause.text}
                </button>
              );
            })
          )}
        </div>

        {snapshot.errorMessage && (
          <div className='border-t border-amber-500/30 bg-amber-500/10 px-5 py-2 text-xs text-amber-800 dark:text-amber-200'>
            {snapshot.errorMessage}
          </div>
        )}

        {snapshot.status === 'error' && snapshot.canRetry && (
          <div className='border-b border-base-content/10 px-5 py-3 text-sm' role='alert'>
            <p>{snapshot.errorMessage}</p>
            <button
              type='button'
              className='btn btn-primary btn-sm mt-2'
              onClick={() => void controller.retryClause()}
            >
              {snapshot.errorCode === 'uncertain_billing' ||
              snapshot.errorCode === 'succeeded_but_decode_failed'
                ? '重新请求这句'
                : '重试'}
            </button>
            {snapshot.canSkip && (
              <button
                type='button'
                className='btn btn-ghost btn-sm mt-2'
                onClick={() => void controller.skipClause()}
              >
                跳过这句
              </button>
            )}
          </div>
        )}
        <div className='flex flex-wrap items-center justify-between gap-3 border-t border-base-content/10 px-5 py-3'>
          <div className='text-xs text-base-content/60'>
            {snapshot.totalClauses > 0
              ? `第 ${Math.min(snapshot.clauseIndex + 1, snapshot.totalClauses)} / ${snapshot.totalClauses} 句`
              : '就绪'}
          </div>
          <div className='flex items-center gap-2'>
            <button
              type='button'
              className='btn btn-sm btn-ghost btn-circle'
              aria-label='上一句'
              onClick={() => void controller.prevClause()}
              disabled={snapshot.clauseIndex <= 0}
            >
              <FiSkipBack size={16} />
            </button>
            <button
              type='button'
              className='btn btn-sm btn-primary gap-1.5 rounded-full px-5'
              onClick={() => void controller.togglePause()}
              disabled={!canTogglePlayback}
            >
              {isPlaying ? <FiPause size={15} /> : <FiPlay size={15} />}
              <span>{isPlaying ? '暂停' : isFinished ? '重新朗读' : '继续'}</span>
            </button>
            <button
              type='button'
              className='btn btn-sm btn-ghost btn-circle'
              aria-label='下一句'
              onClick={() => void controller.nextClause()}
              disabled={snapshot.clauseIndex + 1 >= snapshot.totalClauses}
            >
              <FiSkipForward size={16} />
            </button>
            <button
              type='button'
              className='btn btn-sm btn-ghost btn-circle text-error'
              aria-label='停止朗读'
              onClick={() => void controller.stop()}
            >
              <FiSquare size={15} />
            </button>
          </div>
          <div className='flex items-center gap-1.5'>
            <button
              type='button'
              className='btn btn-xs btn-ghost px-1.5 font-mono text-sm'
              aria-label='降低语速'
              title='减速 0.05×'
              disabled={sliderRate <= QUICK_READ_SPEED_MIN}
              onClick={() => {
                draggingRateRef.current = false;
                draftRateRef.current = null;
                setDraftRate(null);
                void controller.setRate(stepQuickReadRate(displayedRate, -1));
              }}
            >
              −
            </button>
            <input
              type='range'
              aria-label='朗读语速'
              min={QUICK_READ_SPEED_MIN}
              max={QUICK_READ_SPEED_MAX}
              step={QUICK_READ_SPEED_STEP}
              value={sliderRate}
              className='range range-primary range-xs w-28 sm:w-32'
              onPointerDown={() => {
                draggingRateRef.current = true;
              }}
              onMouseDown={() => {
                draggingRateRef.current = true;
              }}
              onChange={(e) => {
                const next = snapQuickReadRate(Number(e.target.value));
                if (draggingRateRef.current) {
                  draftRateRef.current = next;
                  setDraftRate(next);
                } else {
                  draftRateRef.current = null;
                  setDraftRate(null);
                  void controller.setRate(next);
                }
              }}
              onPointerUp={commitDraftRate}
              onPointerCancel={commitDraftRate}
              onMouseUp={commitDraftRate}
              onBlur={commitDraftRate}
            />
            <button
              type='button'
              className='btn btn-xs btn-ghost px-1.5 font-mono text-sm'
              aria-label='提高语速'
              title='加速 0.05×'
              disabled={sliderRate >= QUICK_READ_SPEED_MAX}
              onClick={() => {
                draggingRateRef.current = false;
                draftRateRef.current = null;
                setDraftRate(null);
                void controller.setRate(stepQuickReadRate(displayedRate, 1));
              }}
            >
              +
            </button>
            <button
              type='button'
              className={`min-w-[3.4rem] rounded-md px-2 py-1 text-center text-xs font-medium tabular-nums transition ${
                Math.abs(displayedRate - QUICK_READ_SPEED_DEFAULT) < 0.005
                  ? 'bg-base-content/5 text-base-content/75'
                  : 'bg-primary/15 text-primary hover:bg-primary/25'
              }`}
              aria-label='重置语速为 1.0×'
              title='点击重置为 1.0×'
              onClick={() => {
                draggingRateRef.current = false;
                draftRateRef.current = null;
                setDraftRate(null);
                void controller.setRate(QUICK_READ_SPEED_DEFAULT);
              }}
            >
              {formatQuickReadRate(displayedRate)}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default QuickReadDrawer;
