/**
 * Error text that leaves the learning-hours feature (logs, error monitoring,
 * cron run records) must not carry a learner's email. Coursera error bodies
 * and database errors can echo one back.
 */
const EMAIL_IN_TEXT = /[^\s@<>"'(),;:]+@[^\s@<>"'(),;:]+/g;

export function redactEmails(text: string): string {
  return text.replace(EMAIL_IN_TEXT, '[email]');
}

/** Message of any thrown value, with anything email-shaped removed. */
export function safeErrorText(err: unknown): string {
  return redactEmails(err instanceof Error ? err.message : String(err));
}

/**
 * A copy of `err` that is safe to hand to error monitoring: same name, with the
 * message and stack redacted. `captureApiError` serializes the Error object, so
 * redacting only a log string is not enough.
 */
export function redactedError(err: unknown): Error {
  const out = new Error(safeErrorText(err));
  if (err instanceof Error) {
    out.name = err.name;
    if (err.stack) out.stack = redactEmails(err.stack);
  }
  return out;
}
