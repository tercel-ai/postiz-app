import type { OperationPlan } from '@prisma/client';

const DAY = 86_400_000;
const WEEK = 7 * DAY;

// Setup sends an exclusive midnight boundary. Storage, the LLM date range
// and the active-plan query use inclusive ends. Accept both wire formats.
// The analysis bootstrap uses a buffered time of day, not a picker week.
export function brandPlanWindow(start: Date, end: Date) {
  if (start.getTime() % DAY !== 0) return null;
  const exclusive = end.getTime() + (end.getTime() % DAY === DAY - 1 ? 1 : 0);
  const period = exclusive - start.getTime();
  if (period % WEEK || period < WEEK || period > 4 * WEEK) return null;
  return { period, exclusive, inclusive: new Date(exclusive - 1) };
}

export function renewalWindow(start: Date, end: Date, now: Date) {
  const window = brandPlanWindow(start, end);
  if (!window || now.getTime() < window.exclusive - DAY) return null;
  // After suspension the generator still requires a future start. Do not
  // backfill elapsed dates or enqueue a backlog of missed periods.
  const next = now.getTime() < window.exclusive
    ? window.exclusive
    : (Math.floor(now.getTime() / DAY) + 1) * DAY;
  return {
    startAt: new Date(next).toISOString(),
    endAt: new Date(next + window.period).toISOString(),
  };
}

export function matchesPlanWindow(
  plan: Pick<OperationPlan, 'startsAt' | 'endsAt' | 'platforms'>,
  start: Date, end: Date, platforms: string[]
) {
  const canonical = (value: Date) => brandPlanWindow(start, value)?.exclusive ?? value.getTime();
  return plan.startsAt.getTime() === start.getTime() &&
    canonical(plan.endsAt) === canonical(end) &&
    [...plan.platforms].sort().join('\0') === [...platforms].sort().join('\0');
}
