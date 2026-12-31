export const FREE_TRIAL_MONTHS = 6;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function addMonths(date: Date, months: number): Date {
  const result = new Date(date);
  result.setMonth(result.getMonth() + months);
  return result;
}

export function addDays(date: Date, days: number): Date {
  const result = new Date(date);
  result.setDate(result.getDate() + days);
  return result;
}

export function getPausedDaysBetween(pausedAt: Date, resumedAt: Date): number {
  const diffMs = resumedAt.getTime() - pausedAt.getTime();
  if (diffMs <= 0) return 0;
  return Math.floor(diffMs / MS_PER_DAY);
}

export function getTrialEndsAt(signedUpAt: Date, pausedDays = 0): Date {
  const baseEnd = addMonths(signedUpAt, FREE_TRIAL_MONTHS);
  return pausedDays > 0 ? addDays(baseEnd, pausedDays) : baseEnd;
}

export function isWithinFreeTrial(
  signedUpAt: Date,
  now = new Date(),
  pausedDays = 0
): boolean {
  return now < getTrialEndsAt(signedUpAt, pausedDays);
}

export function formatTrialEndDate(date: Date): string {
  return date.toLocaleDateString("en-GB", {
    timeZone: "Europe/London",
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}
