import mongoose from 'mongoose';
import { NextResponse } from 'next/server';
import { TokenPayload } from '@/lib/auth';
import { ScopeHttpError } from '@/lib/ownerScope';

export const DEFAULT_ATTENDANCE_TIMEZONE = 'Asia/Kolkata';

export function isValidObjectId(id: unknown): id is string {
  return typeof id === 'string' && mongoose.Types.ObjectId.isValid(id);
}

export function normalizeAttendanceTimezone(tz?: string): string {
  const candidate = (tz || '').trim() || DEFAULT_ATTENDANCE_TIMEZONE;
  try {
    Intl.DateTimeFormat('en-US', { timeZone: candidate });
    return candidate;
  } catch {
    return DEFAULT_ATTENDANCE_TIMEZONE;
  }
}

/**
 * Computes YYYY-MM-DD in the property's configured timezone (never arbitrary server local time).
 */
export function getZonedDateString(date = new Date(), timezone = DEFAULT_ATTENDANCE_TIMEZONE): string {
  const tz = normalizeAttendanceTimezone(timezone);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);

  const year = parts.find((p) => p.type === 'year')?.value || '2026';
  const month = parts.find((p) => p.type === 'month')?.value || '01';
  const day = parts.find((p) => p.type === 'day')?.value || '01';
  return `${year}-${month}-${day}`;
}

export function getZonedMinutesOfDay(date = new Date(), timezone = DEFAULT_ATTENDANCE_TIMEZONE): number {
  const tz = normalizeAttendanceTimezone(timezone);
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);

  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? 0) % 24;
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
  return hour * 60 + minute;
}

export function isValidHHmm(value?: string): boolean {
  return typeof value === 'string' && /^([01]\d|2[0-3]):([0-5]\d)$/.test(value.trim());
}

export function parseHHmmToMinutes(value: string, fallback = 21 * 60): number {
  if (!isValidHHmm(value)) return fallback;
  const [h, m] = value.trim().split(':').map(Number);
  return h * 60 + m;
}

export function isValidDateString(value?: string): boolean {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim());
}

export function formatReadableDate(dateStr: string): string {
  if (!isValidDateString(dateStr)) return dateStr;
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12, 0, 0)).toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

/**
 * Extracts a clean 10-digit Indian mobile number from stored emergencyContactNumber
 * (handles cases like "9988776655", "+919988776655", or "Ramesh - 9988776655").
 */
export function extractValidEmergencyPhone(raw?: string): {
  valid: boolean;
  digits10: string;
  e164: string;
  reason?: string;
} {
  const rawStr = String(raw || '').trim();
  if (!rawStr) {
    return { valid: false, digits10: '', e164: '', reason: 'Emergency contact number is missing.' };
  }

  // Prefer explicit 10-digit Indian mobile match at end or embedded
  const indianMatch = rawStr.match(/(?:\+?91[\s-]?)?([6-9]\d{9})\b/);
  if (indianMatch?.[1]) {
    return {
      valid: true,
      digits10: indianMatch[1],
      e164: `+91${indianMatch[1]}`,
    };
  }

  const allDigits = rawStr.replace(/\D/g, '');
  if (allDigits.length === 10 && /^[6-9]/.test(allDigits)) {
    return { valid: true, digits10: allDigits, e164: `+91${allDigits}` };
  }
  if (allDigits.length === 12 && allDigits.startsWith('91') && /^[6-9]/.test(allDigits.slice(2))) {
    const d10 = allDigits.slice(2);
    return { valid: true, digits10: d10, e164: `+91${d10}` };
  }

  return {
    valid: false,
    digits10: '',
    e164: '',
    reason: 'Emergency contact number is invalid or not a 10-digit mobile number.',
  };
}

export function maskPhoneNumber(raw?: string): string {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length < 4) return 'Not available';
  return `******${digits.slice(-4)}`;
}

export type AttendancePermissionAction =
  | 'view'
  | 'mark'
  | 'finalize'
  | 'correct'
  | 'settings'
  | 'reports';

/**
 * Server-side role & permission verification for Owner vs Staff.
 * - admin (PG Owner): full attendance access across their owned properties.
 * - staff: requires granular permission ('attendance' or `attendance:${action}`).
 *   Note: changing schedule settings or correcting finalized records can be restricted
 *   unless explicitly granted in staff permissions.
 */
export function assertAttendancePermission(
  user: TokenPayload,
  action: AttendancePermissionAction
) {
  if (user.role === 'admin') {
    return;
  }
  if (user.role !== 'staff') {
    throw new ScopeHttpError('Forbidden: Owner or authorized Staff access required.', 403);
  }

  const perms = Array.isArray(user.permissions) ? user.permissions : [];
  const hasFull = perms.includes('attendance') || perms.includes('*');
  const hasAction = perms.includes(`attendance:${action}`);

  // Staff with general 'attendance' permission can view, mark, finalize (submit), and view reports.
  // Settings & post-finalization correction require either explicit 'attendance:settings'/'attendance:correct' or 'attendance:manage'.
  if (action === 'settings' || action === 'correct') {
    if (hasAction || perms.includes('attendance:manage')) {
      return;
    }
    throw new ScopeHttpError(
      `Forbidden: Staff account lacks 'attendance:${action}' permission.`,
      403
    );
  }

  if (hasFull || hasAction) {
    return;
  }

  throw new ScopeHttpError(
    `Forbidden: Staff account does not have permission to ${action} night attendance.`,
    403
  );
}

export function handleAttendanceRouteError(err: any) {
  if (err instanceof ScopeHttpError) {
    return NextResponse.json(
      {
        error: err.message,
        ...(err && typeof err === 'object' && 'unmarkedTenants' in err
          ? { unmarkedTenants: (err as any).unmarkedTenants }
          : {}),
      },
      { status: err.statusCode }
    );
  }
  return NextResponse.json(
    { error: err?.message || 'Unexpected attendance error.' },
    { status: 500 }
  );
}
