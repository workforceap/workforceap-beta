export type DraftRowInput = { date: string; minutes: string; code: '' | 'W' | 'CR' | 'A' };
export type DraftRowPayload = { date: string; code: 'W' | 'CR' | 'A' } | { date: string; minutes: number };

/**
 * Maps form rows to the request rows. A blank or non-numeric minutes field is an error:
 * it must never become 0 hours (unknown is not zero).
 */
export function buildDraftRows(rows: DraftRowInput[]): DraftRowPayload[] {
  return rows.map((r, i) => {
    if (r.code) return { date: r.date, code: r.code };
    const raw = r.minutes.trim();
    if (!/^\d+$/.test(raw)) throw new Error(`Row ${i + 1}: enter whole minutes or choose a code. A blank is not 0.`);
    return { date: r.date, minutes: Number(raw) };
  });
}

export type LabRowInput = { date: string; lab: string };
export type LabRowPayload = { date: string; hours: number };

/**
 * Lab line for the student timesheet. A blank Lab field means no Lab hours that day and is
 * left out; anything else must be hours in quarter-hour steps from 0 to 24.
 */
export function buildLabRows(rows: LabRowInput[]): LabRowPayload[] {
  const out: LabRowPayload[] = [];
  rows.forEach((r, i) => {
    const raw = r.lab.trim();
    if (!raw) return;
    if (!/^\d+(\.\d{1,2})?$/.test(raw)) throw new Error(`Row ${i + 1}: enter Lab hours as a number, like 1 or 1.5.`);
    const hours = Number(raw);
    if (hours > 24 || !Number.isInteger(hours * 4)) throw new Error(`Row ${i + 1}: Lab hours go in quarter hours, from 0 to 24.`);
    out.push({ date: r.date, hours });
  });
  return out;
}
