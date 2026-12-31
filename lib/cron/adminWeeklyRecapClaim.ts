/** Friday 4 PM CT admin recap: one send per Central-time Friday. */
export const ADMIN_WEEKLY_RECAP_JOB = 'cron_weekly_recap_email';

export function adminWeeklyRecapPeriodKey(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
  }).formatToParts(now);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  const weekday = get('weekday');
  const year = Number(get('year'));
  const month = Number(get('month'));
  const day = Number(get('day'));
  const utcNoon = Date.UTC(year, month - 1, day, 12);
  const weekdayIndex = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(weekday);
  const daysSinceFriday = weekdayIndex >= 5 ? weekdayIndex - 5 : weekdayIndex + 2;
  const friday = new Date(utcNoon - daysSinceFriday * 86_400_000);
  const yyyy = friday.getUTCFullYear();
  const mm = String(friday.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(friday.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}
