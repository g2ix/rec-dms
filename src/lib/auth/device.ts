/** Admin settings for trusted devices. */
export const DEVICE_SETTING = {
  /** Days a device stays trusted after a full check. */
  recheckDays: "security.deviceRecheckDays",
  /** ISO time: devices last checked before it need a full check again. */
  trustedAfter: "security.devicesTrustedAfter",
} as const;

/** About a quarter of a year. */
export const DEFAULT_DEVICE_RECHECK_DAYS = 90;

export const PIN_LENGTH = 6;
export const PIN_MAX_FAILURES = 5;

/** Why a PIN is refused, or null when it can be used. Easy guesses are refused. */
export function pinProblem(pin: string): string | null {
  if (!/^\d{6}$/.test(pin)) return "The PIN is 6 digits.";
  if (/^(\d)\1{5}$/.test(pin)) return "Choose a PIN that is not one digit repeated.";
  const digits = pin.split("").map(Number);
  const steps = digits.slice(1).map((digit, index) => digit - digits[index]!);
  if (steps.every((step) => step === 1) || steps.every((step) => step === -1)) return "Choose a PIN that is not a run such as 123456.";
  return null;
}
