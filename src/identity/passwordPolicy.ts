/**
 * The password policy shared by native authentication, the hosted self-service pages and the Graph
 * user writes: 8 to 256 characters, and at least 3 of the 4 character classes (lowercase,
 * uppercase, digit, symbol). Source: Microsoft Entra password policy,
 * https://learn.microsoft.com/en-us/entra/identity/authentication/concept-password-ban-bad-combined-policy
 */

export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 256;
export const PASSWORD_REQUIRED_CLASSES = 3;

export type PasswordPolicyReason = 'too_short' | 'too_long' | 'too_weak';

/**
 * The rule `password` breaks, or null. Length first (`password.length`), then character classes:
 * lowercase a-z, uppercase A-Z, digit 0-9, symbol = any other character; at least 3 of 4 required.
 */
export function checkPasswordPolicy(password: string): PasswordPolicyReason | null {
  if (password.length < PASSWORD_MIN_LENGTH) return 'too_short';
  if (password.length > PASSWORD_MAX_LENGTH) return 'too_long';
  const classes = [
    /[a-z]/.test(password),
    /[A-Z]/.test(password),
    /[0-9]/.test(password),
    /[^a-zA-Z0-9]/.test(password),
  ].filter(Boolean).length;
  return classes < PASSWORD_REQUIRED_CLASSES ? 'too_weak' : null;
}
