/**
 * Daily timesheet rows from nightly Coursera learning-hours readings.
 *
 * The director's ask (Nov 21): each day on the student's timesheet shows the
 * Coursera time for that day rounded UP to the next whole hour (2 h 10 min
 * prints as 3), with a Lab line under it for hours the student adds.
 *
 * Pure: no Prisma, no clock. Daily minutes come from `dailyCourseraMinutes`
 * (the difference between consecutive nightly readings per course).
 *
 * Rules:
 *   - Known minutes are summed across courses for the day, then rounded up once.
 *   - A day with no reading, or only unknown course readings (a first reading,
 *     a total that went down), prints no Coursera hours: unknown is never 0.
 *   - A day with some known and some unknown courses prints the known sum and
 *     is marked incomplete.
 *   - Minutes that accrued across missed nights land on the next day with a
 *     reading and that day is marked as spanning a gap.
 */
import { dailyCourseraMinutes, type LearningHoursSnapshotPoint } from '@/lib/coursera/learningHoursDaily';
import { validDate } from './evidence';

export type TimesheetDay = {
  date: string;
  /** Exact known Coursera minutes for the day, or null when nothing is known. */
  courseraMinutes: number | null;
  /** courseraMinutes rounded up to the next whole hour; null when nothing is known. */
  courseraHours: number | null;
  /** Some course read that day could not be turned into minutes (first reading, total went down). */
  incomplete: boolean;
  /** The minutes include nights with no reading before this day. */
  spansGap: boolean;
  /** Hours the student added on the Lab line; null when none were entered. */
  labHours: number | null;
};

export const MAX_LAB_HOURS_PER_DAY = 24;

/** 0 stays 0; any part of an hour counts as a full hour. */
export function roundUpToHour(minutes: number): number {
  if (!Number.isFinite(minutes) || minutes < 0) throw new Error('INVALID_MINUTES');
  return Math.ceil(minutes / 60);
}

/**
 * One row per date in `dates`, in order. `points` should include the reading
 * from the day before the first date so the first day has a baseline.
 */
export function courseraTimesheetDays(
  dates: string[],
  points: LearningHoursSnapshotPoint[],
  lab: Array<{ date: string; hours: number }> = [],
): TimesheetDay[] {
  if (new Set(dates).size !== dates.length || dates.some((date) => !validDate(date))) {
    throw new Error('INVALID_COVERAGE');
  }
  const labByDate = new Map<string, number>();
  for (const entry of lab) {
    if (!validDate(entry.date) || !dates.includes(entry.date)) throw new Error('LAB_OUTSIDE_PERIOD');
    if (!Number.isFinite(entry.hours) || entry.hours < 0 || entry.hours > MAX_LAB_HOURS_PER_DAY) {
      throw new Error('INVALID_LAB_HOURS');
    }
    if (labByDate.has(entry.date)) throw new Error('DUPLICATE_LAB_DATE');
    labByDate.set(entry.date, entry.hours);
  }

  const byDate = new Map<string, { known: number; anyKnown: boolean; anyUnknown: boolean; gap: boolean }>();
  for (const row of dailyCourseraMinutes(points)) {
    const day = byDate.get(row.date) ?? { known: 0, anyKnown: false, anyUnknown: false, gap: false };
    if (row.status === 'known') {
      day.known += row.minutes;
      day.anyKnown = true;
      if (row.gapDays > 0) day.gap = true;
    } else {
      day.anyUnknown = true;
    }
    byDate.set(row.date, day);
  }

  return dates.map((date) => {
    const day = byDate.get(date);
    const minutes = day?.anyKnown ? day.known : null;
    return {
      date,
      courseraMinutes: minutes,
      courseraHours: minutes === null ? null : roundUpToHour(minutes),
      incomplete: Boolean(day?.anyUnknown),
      spansGap: Boolean(day?.gap),
      labHours: labByDate.get(date) ?? null,
    };
  });
}

/** The day before an ISO date, for the baseline reading. */
export function dayBefore(date: string): string {
  if (!validDate(date)) throw new Error('INVALID_DATE');
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}
