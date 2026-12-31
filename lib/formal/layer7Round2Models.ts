/**
 * In-memory models of four Layer 7 round-2 invariants.
 *
 * These are models of the current check-then-act / batch-write code and of
 * the lock / unique-index / skip-bad-row versions in draft PR #3086
 * (`cursor/pressure-test-fixes-2dac`). They do not import Prisma, hit a
 * database, or change application behavior.
 *
 * Current code:
 *   app/api/apply/signup/route.ts          count seats, then stamp
 *   lib/partners/sponsorship.ts            isSeatCapReached
 *   lib/member/atRiskScoring.ts            persistAtRiskAlert findFirst then create
 *   app/api/cron/weekly-recap/route.ts     send, then set emailedAt
 *   lib/coursera/learningHoursSnapshot.server.ts  one INSERT of up to 200 rows
 */

export const LEARNING_HOURS_NUMERIC_8_2_MAX = 999_999.99;

export type SeatCapKind = 'check-then-act' | 'locked';

export type SeatCapState = {
  used: number;
  stamped: number;
  lockHolder: number | null;
  pc: Array<'count' | 'stamp' | 'unlock' | 'done'>;
  seen: number[];
};

export function initSeatCap(signups: number): SeatCapState {
  return {
    used: 0,
    stamped: 0,
    lockHolder: null,
    pc: Array.from({ length: signups }, () => 'count'),
    seen: Array.from({ length: signups }, () => 0),
  };
}

function seatCapDone(state: SeatCapState): boolean {
  return state.pc.every((step) => step === 'done');
}

/**
 * One atomic step of signup `actor`. Locked signups take a partner-row lock
 * before counting, matching `SELECT … FOR UPDATE` in #3086. Check-then-act
 * counts, then later stamps, matching current `signup/route.ts`.
 */
export function stepSeatCap(
  state: SeatCapState,
  actor: number,
  cap: number | null,
  kind: SeatCapKind,
): SeatCapState {
  const pc = state.pc[actor];
  if (pc === undefined || pc === 'done') return state;

  if (kind === 'locked') {
    if (pc === 'count') {
      if (state.lockHolder !== null) return state;
      return {
        ...state,
        lockHolder: actor,
        seen: state.seen.map((value, index) => (index === actor ? state.used : value)),
        pc: state.pc.map((step, index) => (index === actor ? 'stamp' : step)),
      };
    }
    if (pc === 'stamp') {
      if (state.lockHolder !== actor) return state;
      const capReached = cap !== null && state.used >= cap;
      const used = capReached ? state.used : state.used + 1;
      return {
        ...state,
        used,
        stamped: capReached ? state.stamped : state.stamped + 1,
        pc: state.pc.map((step, index) => (index === actor ? 'unlock' : step)),
      };
    }
    if (pc === 'unlock') {
      if (state.lockHolder !== actor) return state;
      return {
        ...state,
        lockHolder: null,
        pc: state.pc.map((step, index) => (index === actor ? 'done' : step)),
      };
    }
    return state;
  }

  if (pc === 'count') {
    return {
      ...state,
      seen: state.seen.map((value, index) => (index === actor ? state.used : value)),
      pc: state.pc.map((step, index) => (index === actor ? 'stamp' : step)),
    };
  }
  if (pc === 'stamp') {
    const capReached = cap !== null && state.seen[actor]! >= cap;
    return {
      ...state,
      used: capReached ? state.used : state.used + 1,
      stamped: capReached ? state.stamped : state.stamped + 1,
      pc: state.pc.map((step, index) => (index === actor ? 'done' : step)),
    };
  }
  return state;
}

export function runSeatCapSchedule(
  schedule: number[],
  signups: number,
  cap: number | null,
  kind: SeatCapKind,
): SeatCapState {
  let state = initSeatCap(signups);
  for (const actor of schedule) {
    if (actor < 0 || actor >= signups) continue;
    state = stepSeatCap(state, actor, cap, kind);
    if (seatCapDone(state)) break;
  }
  // Finish any actor the random schedule left mid-flight, in actor order,
  // so a short schedule still yields a terminal state.
  let guard = 0;
  while (!seatCapDone(state) && guard < signups * 8) {
    for (let actor = 0; actor < signups; actor += 1) {
      state = stepSeatCap(state, actor, cap, kind);
    }
    guard += 1;
  }
  return state;
}

export type AlertKind = 'check-then-act' | 'unique-index';

export type AlertState = {
  openCount: number;
  pc: Array<'find' | 'write' | 'done'>;
  saw: number[];
};

export function initAlerts(runs: number): AlertState {
  return {
    openCount: 0,
    pc: Array.from({ length: runs }, () => 'find'),
    saw: Array.from({ length: runs }, () => 0),
  };
}

export function stepAlert(state: AlertState, actor: number, kind: AlertKind): AlertState {
  const pc = state.pc[actor];
  if (pc === undefined || pc === 'done') return state;
  if (pc === 'find') {
    return {
      ...state,
      saw: state.saw.map((value, index) => (index === actor ? state.openCount : value)),
      pc: state.pc.map((step, index) => (index === actor ? 'write' : step)),
    };
  }
  if (kind === 'unique-index') {
    const openCount = state.openCount === 0 ? 1 : state.openCount;
    return {
      ...state,
      openCount,
      pc: state.pc.map((step, index) => (index === actor ? 'done' : step)),
    };
  }
  const openCount = state.saw[actor] === 0 ? state.openCount + 1 : state.openCount;
  return {
    ...state,
    openCount,
    pc: state.pc.map((step, index) => (index === actor ? 'done' : step)),
  };
}

export function runAlertSchedule(schedule: number[], runs: number, kind: AlertKind): AlertState {
  let state = initAlerts(runs);
  for (const actor of schedule) {
    if (actor < 0 || actor >= runs) continue;
    state = stepAlert(state, actor, kind);
  }
  let guard = 0;
  while (state.pc.some((step) => step !== 'done') && guard < runs * 6) {
    for (let actor = 0; actor < runs; actor += 1) {
      state = stepAlert(state, actor, kind);
    }
    guard += 1;
  }
  return state;
}

export type RecapKind = 'send-then-mark' | 'claim-then-send';

export type RecapState = {
  emailed: boolean;
  sends: number;
  pc: Array<'select' | 'claim' | 'send' | 'mark' | 'done'>;
  selected: boolean[];
};

export function initRecap(runs: number, kind: RecapKind): RecapState {
  return {
    emailed: false,
    sends: 0,
    pc: Array.from({ length: runs }, () => 'select'),
    selected: Array.from({ length: runs }, () => false),
  };
}

export function stepRecap(state: RecapState, actor: number, kind: RecapKind): RecapState {
  const pc = state.pc[actor];
  if (pc === undefined || pc === 'done') return state;

  if (pc === 'select') {
    const eligible = !state.emailed;
    return {
      ...state,
      selected: state.selected.map((value, index) => (index === actor ? eligible : value)),
      pc: state.pc.map((step, index) => {
        if (index !== actor) return step;
        if (!eligible) return 'done';
        return kind === 'claim-then-send' ? 'claim' : 'send';
      }),
    };
  }

  if (kind === 'claim-then-send') {
    if (pc === 'claim') {
      if (state.emailed) {
        return {
          ...state,
          pc: state.pc.map((step, index) => (index === actor ? 'done' : step)),
        };
      }
      return {
        ...state,
        emailed: true,
        pc: state.pc.map((step, index) => (index === actor ? 'send' : step)),
      };
    }
    if (pc === 'send') {
      return {
        ...state,
        sends: state.sends + 1,
        pc: state.pc.map((step, index) => (index === actor ? 'done' : step)),
      };
    }
    return state;
  }

  if (pc === 'send') {
    return {
      ...state,
      sends: state.sends + 1,
      pc: state.pc.map((step, index) => (index === actor ? 'mark' : step)),
    };
  }
  if (pc === 'mark') {
    return {
      ...state,
      emailed: true,
      pc: state.pc.map((step, index) => (index === actor ? 'done' : step)),
    };
  }
  return state;
}

export function runRecapSchedule(schedule: number[], runs: number, kind: RecapKind): RecapState {
  let state = initRecap(runs, kind);
  for (const actor of schedule) {
    if (actor < 0 || actor >= runs) continue;
    state = stepRecap(state, actor, kind);
  }
  let guard = 0;
  while (state.pc.some((step) => step !== 'done') && guard < runs * 8) {
    for (let actor = 0; actor < runs; actor += 1) {
      state = stepRecap(state, actor, kind);
    }
    guard += 1;
  }
  return state;
}

/**
 * A retry of a run that sent but crashed before marking emailedAt. Current
 * cron leaves emailedAt null until after a successful send, so the retry
 * sends again. The #3086 claim happens before send, so the retry skips.
 */
export function recapRetryAfterCrash(kind: RecapKind): RecapState {
  if (kind === 'send-then-mark') {
    let state = initRecap(1, kind);
    state = stepRecap(state, 0, kind); // select
    state = stepRecap(state, 0, kind); // send, crash before mark
    const retry = initRecap(1, kind);
    let next = retry;
    next = stepRecap(next, 0, kind);
    next = stepRecap(next, 0, kind);
    next = stepRecap(next, 0, kind);
    return { ...next, sends: state.sends + next.sends };
  }
  let state = initRecap(1, kind);
  state = stepRecap(state, 0, kind); // select
  state = stepRecap(state, 0, kind); // claim
  state = stepRecap(state, 0, kind); // send, crash after claim
  const retry = {
    ...initRecap(1, kind),
    emailed: state.emailed,
    sends: state.sends,
  };
  let next = retry;
  next = stepRecap(next, 0, kind);
  return next;
}

export type HoursRow = {
  id: string;
  hours: number;
};

export type HoursWriteKind = 'batch-all-or-nothing' | 'skip-bad-row';

export function hoursFitNumeric82(hours: number): boolean {
  return Number.isFinite(hours) && hours >= 0 && hours <= LEARNING_HOURS_NUMERIC_8_2_MAX;
}

/**
 * Current writer: `learningHours.toFixed(2)::numeric(8,2)` inside one INSERT
 * of the batch. Postgres rejects the whole statement when one value does not
 * fit, so valid rows in that batch are not written.
 *
 * #3086 filters non-finite, negative, and out-of-range hours before the INSERT.
 */
export function writeHoursBatch(rows: HoursRow[], kind: HoursWriteKind): string[] {
  if (kind === 'skip-bad-row') {
    return rows.filter((row) => hoursFitNumeric82(row.hours)).map((row) => row.id);
  }
  if (rows.some((row) => !hoursFitNumeric82(row.hours))) return [];
  return rows.map((row) => row.id);
}

export function validHourIds(rows: HoursRow[]): string[] {
  return rows.filter((row) => hoursFitNumeric82(row.hours)).map((row) => row.id);
}
