import { AlertCircle, Clock, RefreshCw } from 'lucide-react';
import { cx } from './base';

/**
 * Honest Coursera sync freshness readout shared across member home, program
 * overview, and training workspace. Always reports real status — never implies
 * instant real-time sync when telemetry is stale or unverified.
 *
 * Uses --wa-* AA text-on-tint pairs and respects the >=13px metadata floor.
 */
export type CourseraSyncStatus = 'fresh' | 'stale' | 'unverified';

export interface SyncFreshnessLineProps {
  status: CourseraSyncStatus;
  /** Human-readable relative or formatted time from real sync telemetry (e.g. "2h ago"). */
  lastSyncedLabel?: string | null;
  /** Expected sync cadence shown in fresh state. */
  cadenceNote?: string;
  className?: string;
  testId?: string;
}

export function SyncFreshnessLine({
  status,
  lastSyncedLabel,
  cadenceNote = 'refreshes every 6h',
  className,
  testId,
}: SyncFreshnessLineProps) {
  if (status === 'fresh') {
    const label = lastSyncedLabel
      ? `Synced with Coursera ${lastSyncedLabel} · ${cadenceNote}`
      : `Coursera sync active · ${cadenceNote}`;
    return (
      <p
        data-testid={testId}
        data-sync-status="fresh"
        className={cx('wa-kit-meta', className)}
        style={{
          margin: 0,
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          lineHeight: 1.45,
          fontVariantNumeric: 'tabular-nums',
        }}
      >
        <RefreshCw size={14} aria-hidden="true" style={{ flexShrink: 0 }} />
        <span>{label}</span>
      </p>
    );
  }

  if (status === 'stale') {
    const label = lastSyncedLabel
      ? `Last synced with Coursera ${lastSyncedLabel} — recent completions may still be updating`
      : 'Coursera sync is behind schedule — recent completions may still be updating';
    return (
      <p
        data-testid={testId}
        data-sync-status="stale"
        role="status"
        className={cx(className)}
        style={{
          margin: 0,
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          padding: '4px 10px',
          borderRadius: 'var(--wa-radius-sm)',
          background: 'var(--wa-gold-soft)',
          color: 'var(--wa-gold-dark)',
          fontSize: 'var(--wa-type-meta)',
          fontWeight: 600,
          lineHeight: 1.4,
          fontVariantNumeric: 'tabular-nums',
        }}
      >
        <Clock size={14} aria-hidden="true" style={{ flexShrink: 0 }} />
        <span>{label}</span>
      </p>
    );
  }

  return (
    <p
      data-testid={testId}
      data-sync-status="unverified"
      role="status"
      className={cx(className)}
      style={{
        margin: 0,
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        padding: '4px 10px',
        borderRadius: 'var(--wa-radius-sm)',
        background: 'var(--wa-info-soft)',
        color: 'var(--wa-info-dark)',
        fontSize: 'var(--wa-type-meta)',
        fontWeight: 600,
        lineHeight: 1.4,
      }}
    >
      <AlertCircle size={14} aria-hidden="true" style={{ flexShrink: 0 }} />
      <span>Coursera sync check pending — finished courses can take a few hours to appear</span>
    </p>
  );
}
