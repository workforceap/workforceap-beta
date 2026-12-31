
/** Server refuses a submission when one letter covers this many answers or more. */
export const STRAIGHT_LINE_MIN_SAME = 20;

export const STRAIGHT_LINE_MESSAGE =
  'Your answers are almost all the same letter. Please go back and read each question. Your counselor uses this preassessment for WIOA funding review.';

export const SECTION_SAME_ANSWER_WARNING =
  'All five answers in this section are the same letter. Please check each question, then press Next again to continue.';

/** Highest number of answers sharing one letter. */
export function mostRepeatedAnswerCount(answers: Record<number | string, string>): number {
  const counts = new Map<string, number>();
  for (const value of Object.values(answers)) counts.set(value, (counts.get(value) ?? 0) + 1);
  return Math.max(0, ...counts.values());
}

export function isStraightLined(answers: Record<number | string, string>): boolean {
  return mostRepeatedAnswerCount(answers) >= STRAIGHT_LINE_MIN_SAME;
}

/** True when every answer in a section (2+ questions) is the same letter. */
export function sectionAllSame(letters: readonly (string | undefined)[]): boolean {
  if (letters.length < 2 || letters.some((l) => !l)) return false;
  return letters.every((l) => l === letters[0]);
}
