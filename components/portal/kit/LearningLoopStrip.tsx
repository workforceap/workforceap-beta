import Link from 'next/link';
import { ArrowRight, Check, Lock } from 'lucide-react';
import { cx } from './base';

/**
 * Calm 4-step hairline journey strip bridging:
 *   Course -> Skill Mission -> AI Tool -> Job Ready
 *
 * Reuses the .wa-kit-task-list / .wa-kit-task-row recipe (zero extra cards),
 * keeps tap targets >=44px, and uses .wa-kit-cta for link CTAs so dark-mode
 * anchor contrast stays AA.
 */
export type LearningLoopStepState = 'done' | 'current' | 'todo' | 'locked';

export interface LearningLoopStep {
  key: 'course' | 'mission' | 'ai-tool' | 'job-ready';
  label: string;
  detail: string;
  state: LearningLoopStepState;
  href?: string;
  ctaLabel?: string;
  onAction?: () => void;
  external?: boolean;
}

export interface LearningLoopStripProps {
  heading?: string;
  steps: readonly LearningLoopStep[];
  className?: string;
  testId?: string;
}

export function LearningLoopStrip({
  heading = 'Put this learning to work',
  steps,
  className,
  testId,
}: LearningLoopStripProps) {
  return (
    <section
      data-testid={testId}
      className={cx(className)}
      aria-label={heading}
      style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
    >
      <h3 style={{ margin: 0, fontSize: 'var(--wa-type-body)', fontWeight: 700, color: 'var(--wa-text)' }}>
        {heading}
      </h3>
      <ol
        className="wa-kit-task-list"
        style={{
          margin: 0,
          padding: 0,
          listStyle: 'none',
          borderTop: '1px solid var(--wa-border)',
          borderBottom: '1px solid var(--wa-border)',
        }}
      >
        {steps.map((step, index) => {
          const rowDataState = step.state === 'done' ? 'done' : step.state === 'current' ? 'current' : 'todo';
          const actionClass = step.state === 'current'
            ? 'wa-kit-cta wa-kit-focus'
            : 'wa-page-action wa-kit-focus';

          return (
            <li
              key={step.key}
              className="wa-kit-task-row"
              data-state={rowDataState}
              data-step-key={step.key}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 12,
                paddingBlock: 12,
                borderTop: index > 0 ? '1px solid var(--wa-border)' : undefined,
                minHeight: 44,
              }}
            >
              <span className="wa-kit-task-row__check" aria-hidden="true">
                {step.state === 'done' ? (
                  <Check size={14} />
                ) : step.state === 'locked' ? (
                  <Lock size={12} />
                ) : null}
              </span>
              <div className="wa-kit-task-row__body" style={{ minWidth: 0, flex: 1 }}>
                <p className="wa-kit-task-row__title" style={{ margin: 0 }}>
                  <span style={{ fontVariantNumeric: 'tabular-nums', color: 'var(--wa-muted)', marginRight: 6 }}>
                    {index + 1}.
                  </span>
                  {step.label}
                </p>
                <p
                  className="wa-kit-meta"
                  style={{ margin: '2px 0 0', lineHeight: 1.45, color: 'var(--wa-muted)' }}
                >
                  {step.detail}
                </p>
              </div>
              {step.onAction && step.ctaLabel ? (
                <button
                  type="button"
                  onClick={step.onAction}
                  className={actionClass}
                  style={{ minHeight: 44, flexShrink: 0 }}
                >
                  {step.ctaLabel} <ArrowRight size={14} aria-hidden="true" />
                </button>
              ) : step.href && step.ctaLabel ? (
                step.external ? (
                  <a
                    href={step.href}
                    target="_blank"
                    rel="noreferrer"
                    className={actionClass}
                    style={{ minHeight: 44, flexShrink: 0 }}
                  >
                    {step.ctaLabel} <ArrowRight size={14} aria-hidden="true" />
                  </a>
                ) : (
                  <Link
                    href={step.href}
                    className={actionClass}
                    style={{ minHeight: 44, flexShrink: 0 }}
                  >
                    {step.ctaLabel} <ArrowRight size={14} aria-hidden="true" />
                  </Link>
                )
              ) : step.state === 'locked' ? (
                <span className="wa-kit-chip wa-kit-chip--neutral" style={{ flexShrink: 0 }}>
                  Locked
                </span>
              ) : null}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
