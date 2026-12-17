/**
 * Email delivery rules (ADR 0012). Account emails are transactional: they are
 * retried briefly so a password-reset link (valid 1 hour) still works when it
 * arrives, then given up on.
 */
export const EMAIL_KINDS = [
  'invitation',
  'added_to_organization',
  'password_reset',
  'password_changed',
  'alert',
  'test',
] as const;
export type EmailKind = (typeof EMAIL_KINDS)[number];

/** Delays after the 1st … 5th failed attempt: about 30 minutes in total. */
export const EMAIL_RETRY_DELAYS_SECONDS = [60, 120, 240, 480, 900] as const;
export const EMAIL_MAX_ATTEMPTS = EMAIL_RETRY_DELAYS_SECONDS.length + 1;

/** How long a password-reset link works. */
export const PASSWORD_RESET_TTL_SECONDS = 60 * 60;

/**
 * When to try a message again after `attemptsMade` failed attempts, or null
 * when it should be given up on.
 */
export function nextEmailAttemptAt(attemptsMade: number, failedAt: Date): Date | null {
  if (!Number.isInteger(attemptsMade) || attemptsMade < 1) {
    throw new RangeError('attemptsMade must be a positive integer');
  }
  const delay = EMAIL_RETRY_DELAYS_SECONDS[attemptsMade - 1];
  if (attemptsMade >= EMAIL_MAX_ATTEMPTS || delay === undefined) {
    return null;
  }
  return new Date(failedAt.getTime() + delay * 1000);
}

/**
 * SMTP replies in the 5xx range for a recipient are permanent: retrying the
 * same message cannot succeed. Connection errors and 4xx replies are retried.
 */
export function isPermanentSmtpFailure(responseCode: number | undefined): boolean {
  return responseCode !== undefined && responseCode >= 500 && responseCode < 600;
}
