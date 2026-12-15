import mongoose from 'mongoose';
import { connectDB } from '@/lib/db';
import { TokenPayload } from '@/lib/auth';
import {
  assertPropertyOwnership,
  resolveOwnerScope,
  resolveScopedPropertyIds,
  ScopeHttpError,
} from '@/lib/ownerScope';
import { logAudit } from '@/lib/audit';
import { createInAppNotification, notifyPropertyOwnersAndStaff } from '@/lib/notifications';
import { PGProperty } from '@/models/PGProperty';
import { ResidentProfile } from '@/models/ResidentProfile';
import { Room } from '@/models/Room';
import { Bed } from '@/models/Bed';
import { NightAttendanceSettings, AttendanceNotificationChannel } from '@/models/NightAttendanceSettings';
import { NightAttendanceSession } from '@/models/NightAttendanceSession';
import { NightAttendance, NightAttendanceStatus } from '@/models/NightAttendance';
import { AttendanceCorrectionRequest } from '@/models/AttendanceCorrectionRequest';
import { AttendanceNotificationLog } from '@/models/AttendanceNotificationLog';
import {
  assertAttendancePermission,
  DEFAULT_ATTENDANCE_TIMEZONE,
  extractValidEmergencyPhone,
  getZonedDateString,
  getZonedMinutesOfDay,
  isValidDateString,
  isValidHHmm,
  isValidObjectId,
  maskPhoneNumber,
  normalizeAttendanceTimezone,
  parseHHmmToMinutes,
} from '@/lib/attendanceUtils';
import {
  dispatchParentAttendanceNotification,
  retryNotificationLog,
} from '@/lib/attendanceMessaging';

const VALID_STATUSES: NightAttendanceStatus[] = [
  'Present',
  'Absent',
  'On Leave',
  'Late Return',
  'Not Marked',
];

async function getPrimaryPropertyForUser(user: TokenPayload, requestedPropertyId?: string) {
  const propertyIds = await resolveScopedPropertyIds(user, requestedPropertyId);
  if (!propertyIds || propertyIds.length === 0) {
    throw new ScopeHttpError('No PG property found for your account.', 404);
  }
  const targetId = requestedPropertyId
    ? propertyIds[0]
    : user.propertyId && propertyIds.some((id) => String(id) === String(user.propertyId))
    ? new mongoose.Types.ObjectId(user.propertyId)
    : propertyIds[0];

  const property = await PGProperty.findById(targetId);
  if (!property) {
    throw new ScopeHttpError('PG property not found.', 404);
  }
  return property;
}

export async function getOrCreateAttendanceSettings(user: TokenPayload, requestedPropertyId?: string) {
  await connectDB();
  assertAttendancePermission(user, 'view');
  const property = await getPrimaryPropertyForUser(user, requestedPropertyId);

  let settings = await NightAttendanceSettings.findOne({ propertyId: property._id });
  if (!settings) {
    settings = await NightAttendanceSettings.create({
      propertyId: property._id,
      organizationId: property.organizationId,
      ownerId: user.userId,
      enabled: true,
      openingTime: '21:00',
      deadlineTime: '22:30',
      timezone: DEFAULT_ATTENDANCE_TIMEZONE,
      reminderEnabled: false,
      reminderBeforeMinutes: 30,
      parentNotificationsEnabled: true,
      notificationChannel: 'SMS',
      autoFinalizeEnabled: false,
      updatedBy: user.userId,
    });
  }

  return { property, settings };
}

export async function saveAttendanceSettings(
  user: TokenPayload,
  body: {
    propertyId?: string;
    enabled?: boolean;
    openingTime?: string;
    deadlineTime?: string;
    timezone?: string;
    reminderEnabled?: boolean;
    reminderBeforeMinutes?: number;
    parentNotificationsEnabled?: boolean;
    notificationChannel?: AttendanceNotificationChannel;
    autoFinalizeEnabled?: boolean;
  }
) {
  await connectDB();
  assertAttendancePermission(user, 'settings');
  const property = await getPrimaryPropertyForUser(user, body.propertyId);

  const openingTime = body.openingTime?.trim() || '21:00';
  const deadlineTime = body.deadlineTime?.trim() || '22:30';
  if (!isValidHHmm(openingTime) || !isValidHHmm(deadlineTime)) {
    throw new ScopeHttpError('Opening time and deadline must be valid HH:mm 24-hour times.', 400);
  }

  const timezone = normalizeAttendanceTimezone(body.timezone);
  const channel: AttendanceNotificationChannel =
    body.notificationChannel && ['SMS', 'WHATSAPP', 'BOTH'].includes(body.notificationChannel)
      ? body.notificationChannel
      : 'SMS';

  const existing = await NightAttendanceSettings.findOne({ propertyId: property._id });
  const prevSnapshot = existing ? existing.toObject() : null;

  const settings = await NightAttendanceSettings.findOneAndUpdate(
    { propertyId: property._id },
    {
      $set: {
        propertyId: property._id,
        organizationId: property.organizationId,
        ownerId: existing?.ownerId || user.userId,
        enabled: body.enabled !== undefined ? Boolean(body.enabled) : existing?.enabled ?? true,
        openingTime,
        deadlineTime,
        timezone,
        reminderEnabled:
          body.reminderEnabled !== undefined
            ? Boolean(body.reminderEnabled)
            : existing?.reminderEnabled ?? false,
        reminderBeforeMinutes: Math.max(
          5,
          Math.min(180, Number(body.reminderBeforeMinutes || existing?.reminderBeforeMinutes || 30))
        ),
        parentNotificationsEnabled:
          body.parentNotificationsEnabled !== undefined
            ? Boolean(body.parentNotificationsEnabled)
            : existing?.parentNotificationsEnabled ?? true,
        notificationChannel: channel,
        autoFinalizeEnabled:
          body.autoFinalizeEnabled !== undefined
            ? Boolean(body.autoFinalizeEnabled)
            : existing?.autoFinalizeEnabled ?? false,
        updatedBy: user.userId,
      },
    },
    { upsert: true, new: true }
  );

  await logAudit({
    action: 'Night Attendance Settings Updated',
    module: 'NightAttendance',
    recordId: String(settings._id),
    adminId: user.userId,
    adminName: user.name,
    previousValues: prevSnapshot,
    newValues: settings.toObject(),
  });

  return { property, settings };
}

async function ensureSessionDoc(property: any, settings: any, attendanceDate: string, ownerUserId: string) {
  let session = await NightAttendanceSession.findOne({
    propertyId: property._id,
    attendanceDate,
  });

  const tz = normalizeAttendanceTimezone(settings?.timezone);
  const todayInTz = getZonedDateString(new Date(), tz);
  const nowMinutes = getZonedMinutesOfDay(new Date(), tz);
  const openMin = parseHHmmToMinutes(settings?.openingTime || '21:00', 21 * 60);
  const deadlineMin = parseHHmmToMinutes(settings?.deadlineTime || '22:30', 22 * 60 + 30);

  let isDeadlinePassed = false;
  if (attendanceDate < todayInTz) {
    isDeadlinePassed = true;
  } else if (attendanceDate === todayInTz) {
    if (deadlineMin >= openMin) {
      isDeadlinePassed = nowMinutes >= deadlineMin;
    } else {
      isDeadlinePassed = nowMinutes < openMin && nowMinutes >= deadlineMin;
    }
  }

  if (!session) {
    session = await NightAttendanceSession.create({
      propertyId: property._id,
      organizationId: property.organizationId,
      ownerId: settings?.ownerId || ownerUserId,
      attendanceDate,
      timezone: tz,
      openingTime: settings?.openingTime || '21:00',
      deadlineTime: settings?.deadlineTime || '22:30',
      openedAt: new Date(),
      deadlinePassed: isDeadlinePassed,
      deadlinePassedAt: isDeadlinePassed ? new Date() : undefined,
      finalized: false,
    });
  } else if (isDeadlinePassed && !session.deadlinePassed) {
    session.deadlinePassed = true;
    session.deadlinePassedAt = new Date();
    await session.save();
  }

  return session;
}

export async function getAttendanceSessionData(
  user: TokenPayload,
  params: {
    propertyId?: string;
    attendanceDate?: string;
    floor?: string;
    roomId?: string;
    status?: string;
  }
) {
  await connectDB();
  assertAttendancePermission(user, 'view');

  const { property, settings } = await getOrCreateAttendanceSettings(user, params.propertyId);
  const tz = normalizeAttendanceTimezone(settings.timezone);
  const attendanceDate =
    params.attendanceDate && isValidDateString(params.attendanceDate)
      ? params.attendanceDate.trim()
      : getZonedDateString(new Date(), tz);

  const session = await ensureSessionDoc(property, settings, attendanceDate, user.userId);

  const [activeTenants, existingRecords, rooms] = await Promise.all([
    ResidentProfile.find({
      propertyId: property._id,
      status: { $in: ['Active', 'Notice Period'] },
    })
      .populate('roomId', 'roomNumber floor roomType')
      .populate('bedId', 'bedNumber')
      .sort({ fullName: 1 })
      .lean(),
    NightAttendance.find({
      propertyId: property._id,
      attendanceDate,
    })
      .populate('roomId', 'roomNumber floor')
      .populate('bedId', 'bedNumber')
      .populate('tenantId', 'fullName phone profileImage emergencyContactName emergencyContactNumber emergencyContactVerified attendanceNotificationConsent status')
      .lean(),
    Room.find({ propertyId: property._id }).select('roomNumber floor').sort({ floor: 1, roomNumber: 1 }).lean(),
  ]);

  const recordByTenantId = new Map<string, any>();
  for (const rec of existingRecords) {
    const tid = rec.tenantId?._id ? String(rec.tenantId._id) : String(rec.tenantId);
    recordByTenantId.set(tid, rec);
  }

  // Merge active tenants + any historical marked records from vacated tenants on past dates
  const mergedRows: any[] = [];
  const seenTenantIds = new Set<string>();

  for (const tenant of activeTenants as any[]) {
    const tid = String(tenant._id);
    seenTenantIds.add(tid);
    const existing = recordByTenantId.get(tid);
    const phoneCheck = extractValidEmergencyPhone(tenant.emergencyContactNumber);

    mergedRows.push({
      attendanceId: existing?._id ? String(existing._id) : null,
      tenantId: tid,
      userId: tenant.userId ? String(tenant.userId) : null,
      fullName: tenant.fullName,
      phone: tenant.phone,
      profileImage: tenant.profileImage || '',
      tenantStatus: tenant.status,
      roomId: tenant.roomId?._id ? String(tenant.roomId._id) : String(tenant.roomId || ''),
      roomNumber: tenant.roomId?.roomNumber || '-',
      floor: tenant.roomId?.floor ?? null,
      bedId: tenant.bedId?._id ? String(tenant.bedId._id) : '',
      bedNumber: tenant.bedId?.bedNumber || '-',
      emergencyContactName: tenant.emergencyContactName || '',
      emergencyContactMasked: maskPhoneNumber(tenant.emergencyContactNumber),
      emergencyContactValid: phoneCheck.valid,
      emergencyContactVerified: Boolean(tenant.emergencyContactVerified),
      attendanceNotificationConsent: Boolean(tenant.attendanceNotificationConsent),
      status: (existing?.status || 'Not Marked') as NightAttendanceStatus,
      remarks: existing?.remarks || '',
      leaveDetails: existing?.leaveDetails || null,
      lateReturnDetails: existing?.lateReturnDetails || null,
      markedByName: existing?.markedByName || '',
      markedAt: existing?.markedAt || null,
      finalized: Boolean(existing?.finalized || session.finalized),
      finalizedByName: existing?.finalizedByName || session.finalizedByName || '',
      finalizedAt: existing?.finalizedAt || session.finalizedAt || null,
      parentNotificationStatus: existing?.parentNotificationStatus || 'NOT_REQUIRED',
      correctionHistory: existing?.correctionHistory || [],
    });
  }

  // Preserve historical entries if date already has records for former tenants
  for (const existing of existingRecords as any[]) {
    const tenantObj = existing.tenantId;
    const tid = tenantObj?._id ? String(tenantObj._id) : String(existing.tenantId);
    if (seenTenantIds.has(tid) || !tenantObj) continue;
    const phoneCheck = extractValidEmergencyPhone(tenantObj.emergencyContactNumber);
    mergedRows.push({
      attendanceId: String(existing._id),
      tenantId: tid,
      userId: existing.userId ? String(existing.userId) : null,
      fullName: tenantObj.fullName || 'Former Resident',
      phone: tenantObj.phone || '',
      profileImage: tenantObj.profileImage || '',
      tenantStatus: tenantObj.status || 'Vacated',
      roomId: existing.roomId?._id ? String(existing.roomId._id) : String(existing.roomId || ''),
      roomNumber: existing.roomId?.roomNumber || '-',
      floor: existing.roomId?.floor ?? null,
      bedId: existing.bedId?._id ? String(existing.bedId._id) : '',
      bedNumber: existing.bedId?.bedNumber || '-',
      emergencyContactName: tenantObj.emergencyContactName || '',
      emergencyContactMasked: maskPhoneNumber(tenantObj.emergencyContactNumber),
      emergencyContactValid: phoneCheck.valid,
      emergencyContactVerified: Boolean(tenantObj.emergencyContactVerified),
      attendanceNotificationConsent: Boolean(tenantObj.attendanceNotificationConsent),
      status: existing.status,
      remarks: existing.remarks || '',
      leaveDetails: existing.leaveDetails || null,
      lateReturnDetails: existing?.lateReturnDetails || null,
      markedByName: existing.markedByName || '',
      markedAt: existing.markedAt || null,
      finalized: Boolean(existing.finalized || session.finalized),
      finalizedByName: existing.finalizedByName || session.finalizedByName || '',
      finalizedAt: existing.finalizedAt || session.finalizedAt || null,
      parentNotificationStatus: existing.parentNotificationStatus || 'NOT_REQUIRED',
      correctionHistory: existing.correctionHistory || [],
    });
  }

  const summary = {
    totalActiveTenants: mergedRows.length,
    present: mergedRows.filter((r) => r.status === 'Present').length,
    absent: mergedRows.filter((r) => r.status === 'Absent').length,
    onLeave: mergedRows.filter((r) => r.status === 'On Leave').length,
    lateReturn: mergedRows.filter((r) => r.status === 'Late Return').length,
    notMarked: mergedRows.filter((r) => r.status === 'Not Marked').length,
  };

  let filtered = mergedRows;
  if (params.floor !== undefined && params.floor !== '' && params.floor !== 'all') {
    const fNum = Number(params.floor);
    filtered = filtered.filter((r) => Number(r.floor) === fNum);
  }
  if (params.roomId && params.roomId !== 'all') {
    filtered = filtered.filter((r) => r.roomId === params.roomId);
  }
  if (params.status && params.status !== 'all') {
    filtered = filtered.filter((r) => r.status === params.status);
  }

  const unverifiedAbsentWarnings = mergedRows
    .filter(
      (r) =>
        r.status === 'Absent' &&
        (!r.emergencyContactValid || !r.emergencyContactVerified || !r.attendanceNotificationConsent)
    )
    .map((r) => ({
      tenantId: r.tenantId,
      fullName: r.fullName,
      reason: !r.emergencyContactValid
        ? 'Missing/invalid emergency contact'
        : !r.emergencyContactVerified
        ? 'Emergency contact unverified'
        : 'Notification consent not recorded',
    }));

  const floors = Array.from(
    new Set(rooms.map((rm: any) => rm.floor).filter((f: any) => f !== undefined && f !== null))
  ).sort((a: any, b: any) => Number(a) - Number(b));

  return {
    property: {
      _id: String(property._id),
      name: property.name,
      city: property.city,
    },
    settings,
    session,
    attendanceDate,
    summary,
    unverifiedAbsentWarnings,
    filtersMeta: {
      floors,
      rooms: rooms.map((rm: any) => ({
        _id: String(rm._id),
        roomNumber: rm.roomNumber,
        floor: rm.floor,
      })),
    },
    records: filtered,
  };
}

export async function markSingleTenantAttendance(
  user: TokenPayload,
  body: {
    tenantId: string;
    propertyId?: string;
    attendanceDate?: string;
    status: NightAttendanceStatus;
    remarks?: string;
    isCorrection?: boolean;
    leaveDetails?: {
      reason?: string;
      startDate?: string;
      expectedReturnDate?: string;
      approvalStatus?: 'Pending' | 'Approved' | 'Rejected';
    };
    lateReturnDetails?: {
      returnedAt?: string;
      remarks?: string;
    };
  }
) {
  await connectDB();

  if (!isValidObjectId(body.tenantId)) {
    throw new ScopeHttpError('Invalid tenantId.', 400);
  }
  if (!VALID_STATUSES.includes(body.status)) {
    throw new ScopeHttpError('Invalid attendance status.', 400);
  }

  const tenant = await ResidentProfile.findById(body.tenantId);
  if (!tenant) {
    throw new ScopeHttpError('Tenant not found.', 404);
  }

  const propIdStr = body.propertyId || String(tenant.propertyId);
  if (!isValidObjectId(propIdStr) || String(tenant.propertyId) !== String(propIdStr)) {
    throw new ScopeHttpError('Tenant does not belong to the specified PG property.', 400);
  }

  await assertPropertyOwnership(user, propIdStr);

  const { property, settings } = await getOrCreateAttendanceSettings(user, propIdStr);
  const tz = normalizeAttendanceTimezone(settings.timezone);
  const attendanceDate =
    body.attendanceDate && isValidDateString(body.attendanceDate)
      ? body.attendanceDate.trim()
      : getZonedDateString(new Date(), tz);

  const session = await ensureSessionDoc(property, settings, attendanceDate, user.userId);

  if (session.finalized) {
    if (!body.isCorrection) {
      throw new ScopeHttpError(
        'This attendance session is finalized and locked. Use the authorized Correction workflow to modify.',
        409
      );
    }
    assertAttendancePermission(user, 'correct');
  } else {
    assertAttendancePermission(user, 'mark');
  }

  const existing = await NightAttendance.findOne({
    tenantId: tenant._id,
    propertyId: property._id,
    attendanceDate,
  });

  const previousStatus: NightAttendanceStatus = existing?.status || 'Not Marked';
  const now = new Date();

  let leavePayload: any = undefined;
  if (body.status === 'On Leave') {
    const leaveReason = (body.leaveDetails?.reason || body.remarks || '').trim();
    const startDate = body.leaveDetails?.startDate?.trim() || attendanceDate;
    const expectedReturnDate = body.leaveDetails?.expectedReturnDate?.trim() || '';
    if (!leaveReason) {
      throw new ScopeHttpError('Leave reason is required when marking On Leave.', 400);
    }
    if (!expectedReturnDate || !isValidDateString(expectedReturnDate)) {
      throw new ScopeHttpError('Valid expected return date (YYYY-MM-DD) is required for On Leave.', 400);
    }
    const approvalStatus = body.leaveDetails?.approvalStatus || 'Approved';
    leavePayload = {
      reason: leaveReason,
      startDate,
      expectedReturnDate,
      approvalStatus,
      approvedBy: approvalStatus === 'Approved' ? user.userId : undefined,
      approvedByName: approvalStatus === 'Approved' ? user.name : '',
      approvedAt: approvalStatus === 'Approved' ? now : undefined,
    };
  }

  let lateReturnPayload: any = undefined;
  if (body.status === 'Late Return') {
    const returnedAt = body.lateReturnDetails?.returnedAt?.trim();
    if (!returnedAt) {
      throw new ScopeHttpError('Return date/time is required when marking Late Return.', 400);
    }
    lateReturnPayload = {
      returnedAt,
      remarks: (body.lateReturnDetails?.remarks || body.remarks || '').trim(),
    };
  }

  const updateFields: any = {
    tenantId: tenant._id,
    userId: tenant.userId,
    propertyId: property._id,
    organizationId: property.organizationId,
    ownerId: settings.ownerId || user.userId,
    roomId: tenant.roomId,
    bedId: tenant.bedId,
    sessionId: session._id,
    attendanceDate,
    status: body.status,
    remarks: (body.remarks || '').trim(),
    markedBy: user.userId,
    markedByName: user.name,
    markedAt: now,
    verificationMethod: session.finalized ? 'CORRECTION' : 'PHYSICAL',
    finalized: Boolean(session.finalized),
    ...(leavePayload ? { leaveDetails: leavePayload } : { leaveDetails: undefined }),
    ...(lateReturnPayload ? { lateReturnDetails: lateReturnPayload } : { lateReturnDetails: undefined }),
  };

  const historyEntry =
    existing && existing.status !== body.status
      ? {
          previousStatus,
          newStatus: body.status,
          changedBy: user.userId,
          changedByName: user.name,
          reason: (body.remarks || '').trim() || (session.finalized ? 'Post-finalization correction' : 'Status updated'),
          changedAt: now,
        }
      : null;

  const updated = await NightAttendance.findOneAndUpdate(
    { tenantId: tenant._id, propertyId: property._id, attendanceDate },
    {
      $set: updateFields,
      ...(historyEntry ? { $push: { correctionHistory: historyEntry } } : {}),
    },
    { upsert: true, new: true }
  );

  await logAudit({
    action: session.finalized ? 'Night Attendance Corrected' : 'Night Attendance Marked',
    module: 'NightAttendance',
    recordId: String(updated._id),
    adminId: user.userId,
    adminName: user.name,
    previousValues: { status: previousStatus, remarks: existing?.remarks || '' },
    newValues: { status: body.status, remarks: updated.remarks, attendanceDate },
  });

  // Trigger parent notification ONLY if session is already finalized & corrected
  let notificationResult: any = null;
  if (session.finalized && updated) {
    if (previousStatus === 'Absent' && body.status !== 'Absent') {
      const priorAbsentSent = await AttendanceNotificationLog.findOne({
        attendanceId: updated._id,
        notificationType: 'ABSENT_ALERT',
        deliveryStatus: { $in: ['SENT', 'DELIVERED'] },
      });
      if (priorAbsentSent) {
        notificationResult = await dispatchParentAttendanceNotification({
          attendance: updated,
          tenant,
          pgName: property.name,
          channelConfig: settings.notificationChannel,
          parentNotificationsEnabled: settings.parentNotificationsEnabled,
          notificationType: 'CORRECTION_ALERT',
          newStatusForCorrection: body.status,
        });
      }
    } else if (body.status === 'Absent' && previousStatus !== 'Absent') {
      notificationResult = await dispatchParentAttendanceNotification({
        attendance: updated,
        tenant,
        pgName: property.name,
        channelConfig: settings.notificationChannel,
        parentNotificationsEnabled: settings.parentNotificationsEnabled,
        notificationType: 'ABSENT_ALERT',
      });
    }
  }

  return { record: updated, notificationResult };
}

export async function bulkMarkTenantsAttendance(
  user: TokenPayload,
  body: {
    propertyId?: string;
    attendanceDate?: string;
    tenantIds: string[];
    status: 'Present' | 'Absent' | 'Not Marked';
    remarks?: string;
    confirmed?: boolean;
  }
) {
  await connectDB();
  assertAttendancePermission(user, 'mark');

  if (!body.confirmed) {
    throw new ScopeHttpError('Explicit confirmation is required before bulk attendance submission.', 400);
  }
  if (!Array.isArray(body.tenantIds) || body.tenantIds.length === 0) {
    throw new ScopeHttpError('Select at least one tenant for bulk attendance.', 400);
  }
  if (!['Present', 'Absent', 'Not Marked'].includes(body.status)) {
    throw new ScopeHttpError('Bulk marking supports Present, Absent, or Not Marked only.', 400);
  }

  for (const tid of body.tenantIds) {
    if (!isValidObjectId(tid)) {
      throw new ScopeHttpError(`Invalid tenantId in bulk request: ${tid}`, 400);
    }
  }

  const { property, settings } = await getOrCreateAttendanceSettings(user, body.propertyId);
  const tz = normalizeAttendanceTimezone(settings.timezone);
  const attendanceDate =
    body.attendanceDate && isValidDateString(body.attendanceDate)
      ? body.attendanceDate.trim()
      : getZonedDateString(new Date(), tz);

  const session = await ensureSessionDoc(property, settings, attendanceDate, user.userId);
  if (session.finalized) {
    throw new ScopeHttpError(
      'Attendance session is finalized and locked. Use individual authorized corrections instead.',
      409
    );
  }

  const validTenants = await ResidentProfile.find({
    _id: { $in: body.tenantIds },
    propertyId: property._id,
    status: { $in: ['Active', 'Notice Period'] },
  }).lean();

  if (validTenants.length === 0) {
    throw new ScopeHttpError('No matching active tenants found in this PG property.', 404);
  }

  const now = new Date();
  let updatedCount = 0;

  for (const tenant of validTenants as any[]) {
    const existing = await NightAttendance.findOne({
      tenantId: tenant._id,
      propertyId: property._id,
      attendanceDate,
    });
    const prevStatus = existing?.status || 'Not Marked';

    await NightAttendance.findOneAndUpdate(
      { tenantId: tenant._id, propertyId: property._id, attendanceDate },
      {
        $set: {
          tenantId: tenant._id,
          userId: tenant.userId,
          propertyId: property._id,
          organizationId: property.organizationId,
          ownerId: settings.ownerId || user.userId,
          roomId: tenant.roomId,
          bedId: tenant.bedId,
          sessionId: session._id,
          attendanceDate,
          status: body.status,
          remarks: (body.remarks || '').trim(),
          markedBy: user.userId,
          markedByName: user.name,
          markedAt: now,
          verificationMethod: 'PHYSICAL',
          finalized: false,
        },
        ...(existing && prevStatus !== body.status
          ? {
              $push: {
                correctionHistory: {
                  previousStatus: prevStatus,
                  newStatus: body.status,
                  changedBy: user.userId,
                  changedByName: user.name,
                  reason: (body.remarks || '').trim() || 'Bulk attendance update',
                  changedAt: now,
                },
              },
            }
          : {}),
      },
      { upsert: true }
    );
    updatedCount += 1;
  }

  await logAudit({
    action: `Bulk Night Attendance Marked (${body.status})`,
    module: 'NightAttendance',
    recordId: String(session._id),
    adminId: user.userId,
    adminName: user.name,
    newValues: { propertyId: String(property._id), attendanceDate, status: body.status, count: updatedCount },
  });

  return { updatedCount, attendanceDate, status: body.status };
}

export async function finalizeAttendanceSession(
  user: TokenPayload,
  body: {
    propertyId?: string;
    attendanceDate?: string;
    allowUnmarkedException?: boolean;
    finalizationNotes?: string;
  }
) {
  await connectDB();
  assertAttendancePermission(user, 'finalize');

  const { property, settings } = await getOrCreateAttendanceSettings(user, body.propertyId);
  const tz = normalizeAttendanceTimezone(settings.timezone);
  const attendanceDate =
    body.attendanceDate && isValidDateString(body.attendanceDate)
      ? body.attendanceDate.trim()
      : getZonedDateString(new Date(), tz);

  const session = await ensureSessionDoc(property, settings, attendanceDate, user.userId);
  if (session.finalized) {
    throw new ScopeHttpError('Attendance for this PG and date has already been finalized.', 409);
  }

  const activeTenants = await ResidentProfile.find({
    propertyId: property._id,
    status: { $in: ['Active', 'Notice Period'] },
  }).lean();

  const existingRecords = await NightAttendance.find({
    propertyId: property._id,
    attendanceDate,
  });

  const recordByTenantId = new Map<string, any>();
  for (const r of existingRecords) {
    recordByTenantId.set(String(r.tenantId), r);
  }

  const unmarkedTenants: Array<{ tenantId: string; fullName: string }> = [];
  for (const t of activeTenants as any[]) {
    const rec = recordByTenantId.get(String(t._id));
    if (!rec || rec.status === 'Not Marked') {
      unmarkedTenants.push({ tenantId: String(t._id), fullName: t.fullName });
    }
  }

  if (unmarkedTenants.length > 0 && !body.allowUnmarkedException) {
    const err: any = new ScopeHttpError(
      `${unmarkedTenants.length} tenant(s) are still Not Marked. Mark all tenants before finalizing or confirm an authorized exception.`,
      400
    );
    err.unmarkedTenants = unmarkedTenants;
    throw err;
  }

  if (body.allowUnmarkedException && user.role !== 'admin' && !user.permissions?.includes('attendance:manage')) {
    throw new ScopeHttpError('Only the PG Owner or authorized attendance manager can finalize with unmarked tenants.', 403);
  }

  const now = new Date();

  // Persist explicit 'Not Marked' snapshot rows so unmarked tenants are NEVER auto-converted to Absent
  for (const unmarked of unmarkedTenants) {
    const tenant = (activeTenants as any[]).find((t) => String(t._id) === unmarked.tenantId);
    if (!tenant) continue;
    await NightAttendance.findOneAndUpdate(
      { tenantId: tenant._id, propertyId: property._id, attendanceDate },
      {
        $set: {
          tenantId: tenant._id,
          userId: tenant.userId,
          propertyId: property._id,
          organizationId: property.organizationId,
          ownerId: settings.ownerId || user.userId,
          roomId: tenant.roomId,
          bedId: tenant.bedId,
          sessionId: session._id,
          attendanceDate,
          status: 'Not Marked',
          finalized: true,
          finalizedBy: user.userId,
          finalizedByName: user.name,
          finalizedAt: now,
          parentNotificationStatus: 'NOT_REQUIRED',
        },
      },
      { upsert: true }
    );
  }

  // Lock all existing attendance rows for this session
  await NightAttendance.updateMany(
    { propertyId: property._id, attendanceDate },
    {
      $set: {
        sessionId: session._id,
        finalized: true,
        finalizedBy: user.userId,
        finalizedByName: user.name,
        finalizedAt: now,
      },
    }
  );

  session.finalized = true;
  session.finalizedBy = new mongoose.Types.ObjectId(user.userId);
  session.finalizedByName = user.name;
  session.finalizedAt = now;
  session.allowUnmarkedException = Boolean(body.allowUnmarkedException);
  session.finalizationNotes = (body.finalizationNotes || '').trim();
  await session.save();

  // Dispatch parent notifications ONLY for finalized Absent records
  const finalizedRecords = await NightAttendance.find({
    propertyId: property._id,
    attendanceDate,
    finalized: true,
  });

  const tenantById = new Map<string, any>();
  for (const t of activeTenants as any[]) {
    tenantById.set(String(t._id), t);
  }

  const notificationSummary = {
    absentCount: 0,
    sentCount: 0,
    failedCount: 0,
    skippedCount: 0,
    warnings: [] as string[],
  };

  for (const rec of finalizedRecords) {
    if (rec.status !== 'Absent') {
      if (rec.parentNotificationStatus === 'PENDING') {
        rec.parentNotificationStatus = 'NOT_REQUIRED';
        await rec.save();
      }
      continue;
    }

    notificationSummary.absentCount += 1;
    const tenant = tenantById.get(String(rec.tenantId)) || (await ResidentProfile.findById(rec.tenantId).lean());
    if (!tenant) continue;

    const notifRes = await dispatchParentAttendanceNotification({
      attendance: rec,
      tenant,
      pgName: property.name,
      channelConfig: settings.notificationChannel,
      parentNotificationsEnabled: settings.parentNotificationsEnabled,
      notificationType: 'ABSENT_ALERT',
    });

    if (notifRes.overallStatus === 'SENT') {
      notificationSummary.sentCount += 1;
    } else if (notifRes.overallStatus === 'FAILED') {
      notificationSummary.failedCount += 1;
    } else {
      notificationSummary.skippedCount += 1;
    }
    if (notifRes.warning) {
      notificationSummary.warnings.push(notifRes.warning);
    }
  }

  await logAudit({
    action: 'Night Attendance Session Finalized',
    module: 'NightAttendance',
    recordId: String(session._id),
    adminId: user.userId,
    adminName: user.name,
    newValues: {
      propertyId: String(property._id),
      attendanceDate,
      unmarkedCount: unmarkedTenants.length,
      notificationSummary,
    },
  });

  await notifyPropertyOwnersAndStaff({
    propertyId: property._id,
    organizationId: property.organizationId,
    title: `Night Attendance Finalized: ${property.name}`,
    message:
      notificationSummary.failedCount > 0 || notificationSummary.skippedCount > 0
        ? `Session for ${attendanceDate} finalized by ${user.name}. Absent: ${notificationSummary.absentCount}, Alerts Sent: ${notificationSummary.sentCount}, Failed: ${notificationSummary.failedCount}, Skipped: ${notificationSummary.skippedCount}.`
        : `Night attendance for ${attendanceDate} finalized by ${user.name}. Absent: ${notificationSummary.absentCount}, Alerts Sent: ${notificationSummary.sentCount}.`,
    type: 'System',
    referenceId: String(session._id),
    staffPermission: 'attendance',
  });

  return { session, notificationSummary };
}

export async function getOwnerAttendanceHistory(
  user: TokenPayload,
  params: {
    propertyId?: string;
    tenantId?: string;
    status?: string;
    month?: string;
    startDate?: string;
    endDate?: string;
    page?: number;
    limit?: number;
  }
) {
  await connectDB();
  assertAttendancePermission(user, 'reports');

  const propertyIds = await resolveScopedPropertyIds(user, params.propertyId);
  const query: any = {};
  if (propertyIds) {
    query.propertyId = { $in: propertyIds };
  }
  if (params.tenantId) {
    if (!isValidObjectId(params.tenantId)) {
      throw new ScopeHttpError('Invalid tenantId filter.', 400);
    }
    query.tenantId = params.tenantId;
  }
  if (params.status && params.status !== 'all') {
    query.status = params.status;
  }
  if (params.month && /^\d{4}-\d{2}$/.test(params.month)) {
    query.attendanceDate = { $regex: `^${params.month}` };
  } else if (params.startDate || params.endDate) {
    query.attendanceDate = {};
    if (params.startDate && isValidDateString(params.startDate)) query.attendanceDate.$gte = params.startDate;
    if (params.endDate && isValidDateString(params.endDate)) query.attendanceDate.$lte = params.endDate;
  }

  const page = Math.max(1, Number(params.page || 1));
  const limit = Math.min(100, Math.max(1, Number(params.limit || 25)));

  const [total, records] = await Promise.all([
    NightAttendance.countDocuments(query),
    NightAttendance.find(query)
      .populate('tenantId', 'fullName phone status')
      .populate('propertyId', 'name')
      .populate('roomId', 'roomNumber floor')
      .populate('bedId', 'bedNumber')
      .sort({ attendanceDate: -1, updatedAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
  ]);

  return {
    records,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
}

export async function getAttendanceReports(
  user: TokenPayload,
  params: {
    reportType?: string;
    propertyId?: string;
    date?: string;
    month?: string;
    tenantId?: string;
  }
) {
  await connectDB();
  assertAttendancePermission(user, 'reports');

  const propertyIds = await resolveScopedPropertyIds(user, params.propertyId);
  const reportType = params.reportType || 'daily';

  const baseMatch: any = {};
  if (propertyIds) baseMatch.propertyId = { $in: propertyIds };
  if (params.tenantId && isValidObjectId(params.tenantId)) baseMatch.tenantId = new mongoose.Types.ObjectId(params.tenantId);
  if (params.date && isValidDateString(params.date)) baseMatch.attendanceDate = params.date;
  else if (params.month && /^\d{4}-\d{2}$/.test(params.month)) {
    baseMatch.attendanceDate = { $regex: `^${params.month}` };
  }

  if (reportType === 'notifications') {
    const notifQuery: any = {};
    if (propertyIds) notifQuery.propertyId = { $in: propertyIds };
    if (params.date && isValidDateString(params.date)) notifQuery.attendanceDate = params.date;
    else if (params.month && /^\d{4}-\d{2}$/.test(params.month)) {
      notifQuery.attendanceDate = { $regex: `^${params.month}` };
    }

    const logs = await AttendanceNotificationLog.find(notifQuery)
      .populate('tenantId', 'fullName phone')
      .populate('propertyId', 'name')
      .sort({ createdAt: -1 })
      .limit(250)
      .lean();

    const safeLogs = logs.map((l: any) => ({
      ...l,
      emergencyContactMasked: maskPhoneNumber(l.emergencyContact),
    }));

    return { reportType, logs: safeLogs };
  }

  if (reportType === 'absent') baseMatch.status = 'Absent';
  if (reportType === 'leave') baseMatch.status = 'On Leave';
  if (reportType === 'late-return') baseMatch.status = 'Late Return';

  const records = await NightAttendance.find(baseMatch)
    .populate('tenantId', 'fullName phone status')
    .populate('propertyId', 'name')
    .populate('roomId', 'roomNumber floor')
    .populate('bedId', 'bedNumber')
    .sort({ attendanceDate: -1 })
    .limit(500)
    .lean();

  // Property-wise & Tenant-wise summary aggregations
  const propertyMap = new Map<string, any>();
  const tenantMap = new Map<string, any>();

  for (const r of records as any[]) {
    const pid = r.propertyId?._id ? String(r.propertyId._id) : String(r.propertyId);
    const pName = r.propertyId?.name || 'PG Property';
    if (!propertyMap.has(pid)) {
      propertyMap.set(pid, { propertyId: pid, propertyName: pName, total: 0, present: 0, absent: 0, onLeave: 0, lateReturn: 0, notMarked: 0 });
    }
    const pAgg = propertyMap.get(pid);
    pAgg.total += 1;
    if (r.status === 'Present') pAgg.present += 1;
    else if (r.status === 'Absent') pAgg.absent += 1;
    else if (r.status === 'On Leave') pAgg.onLeave += 1;
    else if (r.status === 'Late Return') pAgg.lateReturn += 1;
    else pAgg.notMarked += 1;

    const tid = r.tenantId?._id ? String(r.tenantId._id) : String(r.tenantId);
    const tName = r.tenantId?.fullName || 'Resident';
    if (!tenantMap.has(tid)) {
      tenantMap.set(tid, {
        tenantId: tid,
        tenantName: tName,
        propertyName: pName,
        roomNumber: r.roomId?.roomNumber || '-',
        total: 0,
        present: 0,
        absent: 0,
        onLeave: 0,
        lateReturn: 0,
        notMarked: 0,
      });
    }
    const tAgg = tenantMap.get(tid);
    tAgg.total += 1;
    if (r.status === 'Present') tAgg.present += 1;
    else if (r.status === 'Absent') tAgg.absent += 1;
    else if (r.status === 'On Leave') tAgg.onLeave += 1;
    else if (r.status === 'Late Return') tAgg.lateReturn += 1;
    else tAgg.notMarked += 1;
  }

  return {
    reportType,
    records,
    propertySummary: Array.from(propertyMap.values()),
    tenantSummary: Array.from(tenantMap.values()),
  };
}

export async function getTenantMyAttendanceData(
  user: TokenPayload,
  params: {
    month?: string;
    startDate?: string;
    endDate?: string;
    page?: number;
    limit?: number;
  }
) {
  await connectDB();

  let residentProfile = user.residentId
    ? await ResidentProfile.findById(user.residentId).populate('propertyId', 'name')
    : null;
  if (!residentProfile) {
    residentProfile = await ResidentProfile.findOne({ userId: user.userId }).populate('propertyId', 'name');
  }
  if (!residentProfile) {
    throw new ScopeHttpError('Resident profile not found for this account.', 404);
  }

  const baseFilter: any = { tenantId: residentProfile._id };
  const dateFilter: any = { ...baseFilter };

  if (params.month && /^\d{4}-\d{2}$/.test(params.month)) {
    dateFilter.attendanceDate = { $regex: `^${params.month}` };
  } else if (params.startDate || params.endDate) {
    dateFilter.attendanceDate = {};
    if (params.startDate && isValidDateString(params.startDate)) dateFilter.attendanceDate.$gte = params.startDate;
    if (params.endDate && isValidDateString(params.endDate)) dateFilter.attendanceDate.$lte = params.endDate;
  }

  const page = Math.max(1, Number(params.page || 1));
  const limit = Math.min(50, Math.max(1, Number(params.limit || 15)));

  const [allForSummary, total, records, correctionRequests] = await Promise.all([
    NightAttendance.find(dateFilter).select('status').lean(),
    NightAttendance.countDocuments(dateFilter),
    NightAttendance.find(dateFilter)
      .populate('propertyId', 'name')
      .select('attendanceDate status remarks leaveDetails lateReturnDetails finalized updatedAt markedAt propertyId')
      .sort({ attendanceDate: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    AttendanceCorrectionRequest.find({ tenantId: residentProfile._id })
      .sort({ createdAt: -1 })
      .limit(20)
      .lean(),
  ]);

  let totalPresentDays = 0;
  let totalAbsentDays = 0;
  let totalLeaveDays = 0;
  let totalLateReturnDays = 0;

  for (const item of allForSummary as any[]) {
    if (item.status === 'Present') totalPresentDays += 1;
    else if (item.status === 'Absent') totalAbsentDays += 1;
    else if (item.status === 'On Leave') totalLeaveDays += 1;
    else if (item.status === 'Late Return') totalLateReturnDays += 1;
  }

  const countedDays = totalPresentDays + totalAbsentDays + totalLateReturnDays;
  const attendancePercentage =
    countedDays > 0
      ? Math.round(((totalPresentDays + totalLateReturnDays) / countedDays) * 100)
      : 100;

  return {
    summary: {
      totalPresentDays,
      totalAbsentDays,
      totalLeaveDays,
      totalLateReturnDays,
      attendancePercentage,
      totalRecords: allForSummary.length,
    },
    records,
    correctionRequests,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
}

export async function createTenantCorrectionRequest(
  user: TokenPayload,
  body: {
    attendanceId: string;
    requestedStatus: 'Present' | 'On Leave' | 'Late Return';
    reason: string;
  }
) {
  await connectDB();
  if (user.role !== 'resident') {
    throw new ScopeHttpError('Only tenants can submit attendance correction requests.', 403);
  }
  if (!isValidObjectId(body.attendanceId)) {
    throw new ScopeHttpError('Invalid attendanceId.', 400);
  }
  if (!['Present', 'On Leave', 'Late Return'].includes(body.requestedStatus)) {
    throw new ScopeHttpError('Requested status must be Present, On Leave, or Late Return.', 400);
  }
  if (!body.reason || body.reason.trim().length < 5) {
    throw new ScopeHttpError('Please enter a clear reason (at least 5 characters).', 400);
  }

  const residentProfile = user.residentId
    ? await ResidentProfile.findById(user.residentId)
    : await ResidentProfile.findOne({ userId: user.userId });

  if (!residentProfile) {
    throw new ScopeHttpError('Resident profile not found.', 404);
  }

  const attendance = await NightAttendance.findById(body.attendanceId);
  if (!attendance) {
    throw new ScopeHttpError('Attendance record not found.', 404);
  }

  // Strict tenant isolation
  if (String(attendance.tenantId) !== String(residentProfile._id)) {
    throw new ScopeHttpError('Forbidden: You can only report your own attendance records.', 403);
  }

  const existingPending = await AttendanceCorrectionRequest.findOne({
    attendanceId: attendance._id,
    tenantId: residentProfile._id,
    status: 'Pending',
  });
  if (existingPending) {
    throw new ScopeHttpError('A correction request for this date is already pending review.', 409);
  }

  const requestDoc = await AttendanceCorrectionRequest.create({
    tenantId: residentProfile._id,
    userId: residentProfile.userId,
    attendanceId: attendance._id,
    propertyId: attendance.propertyId,
    organizationId: attendance.organizationId,
    attendanceDate: attendance.attendanceDate,
    currentStatus: attendance.status,
    requestedStatus: body.requestedStatus,
    reason: body.reason.trim(),
    status: 'Pending',
  });

  await logAudit({
    action: 'Attendance Correction Requested',
    module: 'NightAttendance',
    recordId: String(requestDoc._id),
    adminId: user.userId,
    adminName: residentProfile.fullName,
    newValues: {
      attendanceDate: attendance.attendanceDate,
      currentStatus: attendance.status,
      requestedStatus: body.requestedStatus,
    },
  });

  await notifyPropertyOwnersAndStaff({
    propertyId: attendance.propertyId,
    organizationId: attendance.organizationId,
    title: 'Attendance Correction Requested',
    message: `${residentProfile.fullName} requested changing ${attendance.attendanceDate} from ${attendance.status} to ${body.requestedStatus}. Reason: ${body.reason.trim()}`,
    type: 'System',
    referenceId: String(requestDoc._id),
    staffPermission: 'attendance:correct',
  });

  return requestDoc;
}

export async function listCorrectionRequests(
  user: TokenPayload,
  params: { propertyId?: string; status?: string }
) {
  await connectDB();

  if (user.role === 'resident') {
    const resProfile = user.residentId
      ? await ResidentProfile.findById(user.residentId)
      : await ResidentProfile.findOne({ userId: user.userId });
    if (!resProfile) return [];
    return AttendanceCorrectionRequest.find({ tenantId: resProfile._id })
      .populate('propertyId', 'name')
      .sort({ createdAt: -1 })
      .lean();
  }

  assertAttendancePermission(user, 'view');
  const propertyIds = await resolveScopedPropertyIds(user, params.propertyId);
  const query: any = {};
  if (propertyIds) query.propertyId = { $in: propertyIds };
  if (params.status && params.status !== 'all') query.status = params.status;

  return AttendanceCorrectionRequest.find(query)
    .populate('tenantId', 'fullName phone')
    .populate('propertyId', 'name')
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();
}

export async function reviewCorrectionRequest(
  user: TokenPayload,
  body: {
    requestId: string;
    action: 'approve' | 'reject';
    reviewRemarks?: string;
  }
) {
  await connectDB();
  assertAttendancePermission(user, 'correct');

  if (!isValidObjectId(body.requestId)) {
    throw new ScopeHttpError('Invalid requestId.', 400);
  }
  if (!['approve', 'reject'].includes(body.action)) {
    throw new ScopeHttpError('Action must be approve or reject.', 400);
  }

  const reqDoc = await AttendanceCorrectionRequest.findById(body.requestId);
  if (!reqDoc) {
    throw new ScopeHttpError('Correction request not found.', 404);
  }

  await assertPropertyOwnership(user, reqDoc.propertyId);
  if (reqDoc.status !== 'Pending') {
    throw new ScopeHttpError(`This correction request was already ${reqDoc.status.toLowerCase()}.`, 409);
  }

  reqDoc.status = body.action === 'approve' ? 'Approved' : 'Rejected';
  reqDoc.reviewedBy = new mongoose.Types.ObjectId(user.userId);
  reqDoc.reviewedByName = user.name;
  reqDoc.reviewedAt = new Date();
  reqDoc.reviewRemarks = (body.reviewRemarks || '').trim();
  await reqDoc.save();

  let updatedAttendance: any = null;
  let correctionNotification: any = null;

  if (body.action === 'approve') {
    const attendance = await NightAttendance.findById(reqDoc.attendanceId);
    if (attendance) {
      const prevStatus = attendance.status;
      attendance.status = reqDoc.requestedStatus;
      attendance.verificationMethod = 'CORRECTION';
      attendance.remarks = reqDoc.reviewRemarks || `Approved correction: ${reqDoc.reason}`;
      attendance.correctionHistory.push({
        previousStatus: prevStatus,
        newStatus: reqDoc.requestedStatus,
        changedBy: new mongoose.Types.ObjectId(user.userId),
        changedByName: user.name,
        reason: reqDoc.reason,
        changedAt: new Date(),
      });
      updatedAttendance = await attendance.save();

      if (attendance.finalized && prevStatus === 'Absent' && reqDoc.requestedStatus !== 'Absent') {
        const priorAbsentSent = await AttendanceNotificationLog.findOne({
          attendanceId: attendance._id,
          notificationType: 'ABSENT_ALERT',
          deliveryStatus: { $in: ['SENT', 'DELIVERED'] },
        });
        if (priorAbsentSent) {
          const [tenant, property, settings] = await Promise.all([
            ResidentProfile.findById(attendance.tenantId),
            PGProperty.findById(attendance.propertyId),
            NightAttendanceSettings.findOne({ propertyId: attendance.propertyId }),
          ]);
          if (tenant && property) {
            correctionNotification = await dispatchParentAttendanceNotification({
              attendance: updatedAttendance,
              tenant,
              pgName: property.name,
              channelConfig: settings?.notificationChannel || 'SMS',
              parentNotificationsEnabled: settings?.parentNotificationsEnabled ?? true,
              notificationType: 'CORRECTION_ALERT',
              newStatusForCorrection: reqDoc.requestedStatus,
            });
          }
        }
      }
    }
  }

  if (reqDoc.userId) {
    await createInAppNotification({
      recipientId: reqDoc.userId,
      title: `Attendance Correction ${reqDoc.status}`,
      message:
        reqDoc.status === 'Approved'
          ? `Your attendance for ${reqDoc.attendanceDate} was updated to ${reqDoc.requestedStatus}.`
          : `Your correction request for ${reqDoc.attendanceDate} was rejected.${reqDoc.reviewRemarks ? ` Reason: ${reqDoc.reviewRemarks}` : ''}`,
      type: 'System',
      referenceId: String(reqDoc.attendanceId),
    });
  }

  await logAudit({
    action: `Attendance Correction ${reqDoc.status}`,
    module: 'NightAttendance',
    recordId: String(reqDoc._id),
    adminId: user.userId,
    adminName: user.name,
    newValues: {
      attendanceDate: reqDoc.attendanceDate,
      requestedStatus: reqDoc.requestedStatus,
      reviewRemarks: reqDoc.reviewRemarks,
    },
  });

  return { request: reqDoc, attendance: updatedAttendance, correctionNotification };
}

export async function retryScopedNotificationLog(user: TokenPayload, logId: string) {
  await connectDB();
  assertAttendancePermission(user, 'finalize');
  if (!isValidObjectId(logId)) {
    throw new ScopeHttpError('Invalid notification log ID.', 400);
  }
  const existing = await AttendanceNotificationLog.findById(logId);
  if (!existing) {
    throw new ScopeHttpError('Notification log not found.', 404);
  }
  await assertPropertyOwnership(user, existing.propertyId);
  return retryNotificationLog(logId);
}

/**
 * Scheduled idempotent processing across all enabled PG properties.
 * Evaluates schedule in each property's configured timezone.
 * NEVER converts Not Marked -> Absent and NEVER sends unverified/unfinalized absence alerts.
 */
export async function processNightAttendanceScheduleRun() {
  await connectDB();
  const enabledSettings = await NightAttendanceSettings.find({ enabled: true });
  const now = new Date();

  const summary = {
    processedProperties: 0,
    sessionsOpened: 0,
    remindersSent: 0,
    deadlinesFlagged: 0,
  };

  for (const settings of enabledSettings) {
    const property = await PGProperty.findById(settings.propertyId);
    if (!property || !property.isActive) continue;
    summary.processedProperties += 1;

    const tz = normalizeAttendanceTimezone(settings.timezone);
    const attendanceDate = getZonedDateString(now, tz);
    const nowMin = getZonedMinutesOfDay(now, tz);
    const openMin = parseHHmmToMinutes(settings.openingTime || '21:00', 21 * 60);
    const deadlineMin = parseHHmmToMinutes(settings.deadlineTime || '22:30', 22 * 60 + 30);

    const isAfterOpening =
      deadlineMin >= openMin ? nowMin >= openMin : nowMin >= openMin || nowMin <= deadlineMin;
    if (!isAfterOpening) continue;

    let session = await NightAttendanceSession.findOne({
      propertyId: property._id,
      attendanceDate,
    });

    if (!session) {
      session = await NightAttendanceSession.create({
        propertyId: property._id,
        organizationId: property.organizationId,
        ownerId: settings.ownerId,
        attendanceDate,
        timezone: tz,
        openingTime: settings.openingTime,
        deadlineTime: settings.deadlineTime,
        openedAt: now,
        finalized: false,
      });
      summary.sessionsOpened += 1;
    }

    // Optional reminder before deadline (idempotent once per session)
    const reminderTargetMin = (deadlineMin - (settings.reminderBeforeMinutes || 30) + 1440) % 1440;
    const shouldSendReminder =
      settings.reminderEnabled &&
      !session.reminderSentAt &&
      !session.finalized &&
      nowMin >= reminderTargetMin &&
      nowMin < deadlineMin;

    if (shouldSendReminder) {
      if (settings.ownerId) {
        await createInAppNotification({
          recipientId: settings.ownerId,
          title: `Night Attendance Reminder: ${property.name}`,
          message: `Night attendance for ${attendanceDate} closes at ${settings.deadlineTime} (${tz}). Please verify and finalize attendance.`,
          type: 'System',
          referenceId: String(session._id),
        });
      }
      session.reminderSentAt = now;
      await session.save();
      summary.remindersSent += 1;
    }

    const isDeadlinePassed =
      deadlineMin >= openMin
        ? nowMin >= deadlineMin
        : nowMin < openMin && nowMin >= deadlineMin;

    if (isDeadlinePassed && !session.deadlinePassed) {
      session.deadlinePassed = true;
      session.deadlinePassedAt = now;
      await session.save();
      summary.deadlinesFlagged += 1;
    }
  }

  return summary;
}
