export interface CalendarDate {
  year: number;
  month: number; // 0-indexed (0 = Jan, 11 = Dec)
  day: number; // 1-31
}

export interface OccupancyCycle {
  cycleIndex: number; // 1-based (1 = first month of stay)
  rentMonth: string; // "YYYY-MM"
  cycleStartDate: Date;
  cycleEndDate: Date;
  reminderStartDate: Date;
  dueDate: Date;
}

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/**
 * Extract the IST calendar year/month/day from any Date or YYYY-MM-DD string.
 * Prevents off-by-one date shifts between UTC (Vercel) and IST (India).
 */
export function parseISTCalendarDate(input: Date | string): CalendarDate {
  if (typeof input === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.trim())) {
    const [y, m, d] = input.trim().split('-').map(Number);
    return { year: y, month: m - 1, day: d };
  }
  const dt = new Date(input);
  const ist = new Date(dt.getTime() + IST_OFFSET_MS);
  return {
    year: ist.getUTCFullYear(),
    month: ist.getUTCMonth(),
    day: ist.getUTCDate(),
  };
}

/**
 * Build a timezone-safe Date anchored at 12:00 UTC so the calendar day is identical
 * in UTC and IST (+05:30).
 */
export function makeCalendarDate(cal: CalendarDate): Date {
  return new Date(Date.UTC(cal.year, cal.month, cal.day, 12, 0, 0, 0));
}

export function formatYYYYMM(cal: CalendarDate): string {
  return `${cal.year}-${String(cal.month + 1).padStart(2, '0')}`;
}

export function compareCalendarDates(a: CalendarDate, b: CalendarDate): number {
  if (a.year !== b.year) return a.year - b.year;
  if (a.month !== b.month) return a.month - b.month;
  return a.day - b.day;
}

export function daysBetweenCalendarDates(from: CalendarDate, to: CalendarDate): number {
  const utcFrom = Date.UTC(from.year, from.month, from.day);
  const utcTo = Date.UTC(to.year, to.month, to.day);
  return Math.round((utcTo - utcFrom) / (1000 * 60 * 60 * 24));
}

/**
 * Add N calendar months while clamping to month end (e.g. Jan 31 + 1m -> Feb 28/29).
 */
export function addMonthsCalendar(base: CalendarDate, monthsToAdd: number): CalendarDate {
  const totalMonths = base.year * 12 + base.month + monthsToAdd;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = ((totalMonths % 12) + 12) % 12;
  const maxDaysInTarget = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  return {
    year: targetYear,
    month: targetMonth,
    day: Math.min(base.day, maxDaysInTarget),
  };
}

/**
 * Add or subtract exact calendar days.
 */
export function addDaysCalendar(base: CalendarDate, daysToAdd: number): CalendarDate {
  const dt = new Date(Date.UTC(base.year, base.month, base.day + daysToAdd, 12, 0, 0, 0));
  return {
    year: dt.getUTCFullYear(),
    month: dt.getUTCMonth(),
    day: dt.getUTCDate(),
  };
}

/**
 * Compute billing cycle for a tenant based on their occupancy (joining) date.
 * Example:
 *  - Tenant occupied bed/room on 1 Jan:
 *    - cycleIndex = 1 -> cycleStart = 1 Jan, cycleEnd = 1 Feb
 *    - reminderStartDate = cycleEnd - 3 days = 29 Jan (reminder hits 29 Jan onwards)
 *    - dueDate = cycleEnd + 1 day = 2 Feb (pay rent till 2 Feb)
 */
export function computeOccupancyCycle(joiningDateInput: Date | string, cycleIndex: number): OccupancyCycle {
  const joinCal = parseISTCalendarDate(joiningDateInput);
  const idx = Math.max(1, cycleIndex);

  const startCal = addMonthsCalendar(joinCal, idx - 1);
  const endCal = addMonthsCalendar(joinCal, idx);
  const reminderCal = addDaysCalendar(endCal, -3);
  const dueCal = addDaysCalendar(endCal, 1);

  return {
    cycleIndex: idx,
    rentMonth: formatYYYYMM(startCal),
    cycleStartDate: makeCalendarDate(startCal),
    cycleEndDate: makeCalendarDate(endCal),
    reminderStartDate: makeCalendarDate(reminderCal),
    dueDate: makeCalendarDate(dueCal),
  };
}

/**
 * Find the cycle whose start falls in the given YYYY-MM (or falls back to matching index).
 */
export function getCycleForBillingMonth(joiningDateInput: Date | string, billingMonth: string): OccupancyCycle {
  const joinCal = parseISTCalendarDate(joiningDateInput);
  const [targetY, targetM1] = billingMonth.split('-').map(Number);
  const targetM = targetM1 - 1;

  const monthDiff = (targetY - joinCal.year) * 12 + (targetM - joinCal.month);
  const cycleIndex = Math.max(1, monthDiff + 1);
  return computeOccupancyCycle(joiningDateInput, cycleIndex);
}

/**
 * Determine which occupancy cycle is active as of `asOfDate`.
 * Example: Joined 27 Nov, today 1 Dec -> Cycle 1 (27 Nov - 27 Dec) is active.
 */
export function getActiveCycleAsOfDate(joiningDateInput: Date | string, asOfDate: Date = new Date()): OccupancyCycle {
  const joinCal = parseISTCalendarDate(joiningDateInput);
  const todayCal = parseISTCalendarDate(asOfDate);

  if (compareCalendarDates(todayCal, joinCal) < 0) {
    return computeOccupancyCycle(joiningDateInput, 1);
  }

  let cycleIndex = (todayCal.year - joinCal.year) * 12 + (todayCal.month - joinCal.month) + 1;
  if (cycleIndex < 1) cycleIndex = 1;

  let cycle = computeOccupancyCycle(joiningDateInput, cycleIndex);
  let cycleStartCal = parseISTCalendarDate(cycle.cycleStartDate);
  if (compareCalendarDates(todayCal, cycleStartCal) < 0 && cycleIndex > 1) {
    cycleIndex -= 1;
    cycle = computeOccupancyCycle(joiningDateInput, cycleIndex);
  }

  let cycleEndCal = parseISTCalendarDate(cycle.cycleEndDate);
  while (compareCalendarDates(todayCal, cycleEndCal) >= 0) {
    cycleIndex += 1;
    cycle = computeOccupancyCycle(joiningDateInput, cycleIndex);
    cycleEndCal = parseISTCalendarDate(cycle.cycleEndDate);
  }

  return cycle;
}

/**
 * Evaluate the live RentRecord status based on today's IST date vs reminderStartDate & dueDate.
 */
export function evaluateCycleRentStatus({
  asOfDate = new Date(),
  reminderStartDate,
  dueDate,
  amountPaid,
  totalPayable,
  currentStatus,
}: {
  asOfDate?: Date;
  reminderStartDate?: Date | string;
  dueDate: Date | string;
  amountPaid: number;
  totalPayable: number;
  currentStatus: string;
}): 'Upcoming' | 'Unpaid' | 'Partially Paid' | 'Verification Pending' | 'Paid' | 'Overdue' | 'Rejected' {
  if (currentStatus === 'Paid' || currentStatus === 'Verification Pending' || currentStatus === 'Rejected') {
    return currentStatus;
  }
  if (totalPayable > 0 && amountPaid >= totalPayable) {
    return 'Paid';
  }

  const todayCal = parseISTCalendarDate(asOfDate);
  const dueCal = parseISTCalendarDate(dueDate);
  const reminderCal = reminderStartDate
    ? parseISTCalendarDate(reminderStartDate)
    : addDaysCalendar(dueCal, -4);

  if (amountPaid > 0 && amountPaid < totalPayable) {
    return compareCalendarDates(todayCal, dueCal) > 0 ? 'Overdue' : 'Partially Paid';
  }

  if (compareCalendarDates(todayCal, reminderCal) < 0) {
    return 'Upcoming';
  }
  if (compareCalendarDates(todayCal, dueCal) > 0) {
    return 'Overdue';
  }
  return 'Unpaid';
}
