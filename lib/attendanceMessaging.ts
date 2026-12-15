import {
  AttendanceNotificationChannel,
} from '@/models/NightAttendanceSettings';
import {
  AttendanceNotificationLog,
  AttendanceNotificationType,
  IAttendanceNotificationLog,
} from '@/models/AttendanceNotificationLog';
import { NightAttendance, INightAttendance } from '@/models/NightAttendance';
import {
  extractValidEmergencyPhone,
  formatReadableDate,
} from '@/lib/attendanceUtils';

export interface SendMessageResult {
  success: boolean;
  provider: string;
  providerMessageId?: string;
  deliveryStatus: 'SENT' | 'DELIVERED' | 'FAILED' | 'NOT_SENT';
  failureReason?: string;
}

function resolveSmsProviderName(): string {
  const configured = (process.env.ATTENDANCE_SMS_PROVIDER || '').trim().toLowerCase();
  if (configured) return configured;
  if (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_SMS_FROM) {
    return 'twilio';
  }
  if (process.env.FAST2SMS_API_KEY) return 'fast2sms';
  if (process.env.MSG91_AUTH_KEY && process.env.MSG91_TEMPLATE_ID) return 'msg91';
  if (process.env.ATTENDANCE_SMS_WEBHOOK_URL) return 'webhook';
  return 'unconfigured';
}

function resolveWhatsappProviderName(): string {
  const configured = (process.env.ATTENDANCE_WHATSAPP_PROVIDER || '').trim().toLowerCase();
  if (configured) return configured;
  if (process.env.WHATSAPP_ACCESS_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID) return 'meta';
  if (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_WHATSAPP_FROM) {
    return 'twilio';
  }
  if (process.env.ATTENDANCE_WHATSAPP_WEBHOOK_URL) return 'webhook';
  return 'unconfigured';
}

function sanitizeProviderError(err: any): string {
  const raw = String(err?.message || err || 'Provider delivery failed');
  // Never leak tokens or auth headers into logs/responses
  return raw.slice(0, 240);
}

export function buildParentAbsenceMessage(params: {
  tenantName: string;
  pgName: string;
  attendanceDate: string;
}): string {
  const readableDate = formatReadableDate(params.attendanceDate);
  return [
    'Dear Parent/Guardian,',
    '',
    `This is to inform you that your ward ${params.tenantName} has been marked absent during tonight's attendance verification at ${params.pgName}, ${readableDate}.`,
    '',
    'For clarification, please contact the PG management.',
    '',
    'Regards,',
    `${params.pgName} Management.`,
  ].join('\n');
}

export function buildParentCorrectionMessage(params: {
  tenantName: string;
  pgName: string;
  attendanceDate: string;
  newStatus: string;
}): string {
  const readableDate = formatReadableDate(params.attendanceDate);
  return [
    'Dear Parent/Guardian,',
    '',
    `This is a correction update regarding your ward ${params.tenantName} at ${params.pgName} for ${readableDate}. Earlier attendance was marked as Absent, and has now been verified and updated to ${params.newStatus}.`,
    '',
    'For clarification, please contact the PG management.',
    '',
    'Regards,',
    `${params.pgName} Management.`,
  ].join('\n');
}

export async function dispatchSmsNotification(
  toE164: string,
  digits10: string,
  message: string
): Promise<SendMessageResult> {
  const provider = resolveSmsProviderName();

  try {
    if (provider === 'twilio') {
      const sid = process.env.TWILIO_ACCOUNT_SID;
      const token = process.env.TWILIO_AUTH_TOKEN;
      const from = process.env.TWILIO_SMS_FROM;
      if (!sid || !token || !from) {
        return {
          success: false,
          provider: 'twilio',
          deliveryStatus: 'NOT_SENT',
          failureReason: 'Twilio SMS environment credentials are not configured.',
        };
      }
      const body = new URLSearchParams({ To: toE164, From: from, Body: message });
      const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: body.toString(),
      });
      const json: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        return {
          success: false,
          provider: 'twilio',
          deliveryStatus: 'FAILED',
          failureReason: json?.message || `Twilio HTTP ${res.status}`,
        };
      }
      return {
        success: true,
        provider: 'twilio',
        providerMessageId: json?.sid || '',
        deliveryStatus: 'SENT',
      };
    }

    if (provider === 'fast2sms') {
      const apiKey = process.env.FAST2SMS_API_KEY;
      if (!apiKey) {
        return {
          success: false,
          provider: 'fast2sms',
          deliveryStatus: 'NOT_SENT',
          failureReason: 'FAST2SMS_API_KEY is not configured.',
        };
      }
      const res = await fetch('https://www.fast2sms.com/dev/bulkV2', {
        method: 'POST',
        headers: {
          authorization: apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          route: process.env.FAST2SMS_ROUTE || 'q',
          message,
          language: 'english',
          flash: 0,
          numbers: digits10,
        }),
      });
      const json: any = await res.json().catch(() => ({}));
      if (!res.ok || json?.return === false) {
        return {
          success: false,
          provider: 'fast2sms',
          deliveryStatus: 'FAILED',
          failureReason: json?.message || `Fast2SMS HTTP ${res.status}`,
        };
      }
      return {
        success: true,
        provider: 'fast2sms',
        providerMessageId: String(json?.request_id || ''),
        deliveryStatus: 'SENT',
      };
    }

    if (provider === 'msg91') {
      const authKey = process.env.MSG91_AUTH_KEY;
      const templateId = process.env.MSG91_TEMPLATE_ID;
      if (!authKey || !templateId) {
        return {
          success: false,
          provider: 'msg91',
          deliveryStatus: 'NOT_SENT',
          failureReason: 'MSG91_AUTH_KEY and MSG91_TEMPLATE_ID are required.',
        };
      }
      const res = await fetch('https://control.msg91.com/api/v5/flow/', {
        method: 'POST',
        headers: {
          authkey: authKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          template_id: templateId,
          short_url: '0',
          recipients: [{ mobiles: `91${digits10}`, message }],
        }),
      });
      const json: any = await res.json().catch(() => ({}));
      if (!res.ok || json?.type === 'error') {
        return {
          success: false,
          provider: 'msg91',
          deliveryStatus: 'FAILED',
          failureReason: json?.message || `MSG91 HTTP ${res.status}`,
        };
      }
      return {
        success: true,
        provider: 'msg91',
        providerMessageId: String(json?.request_id || ''),
        deliveryStatus: 'SENT',
      };
    }

    if (provider === 'webhook') {
      const url = process.env.ATTENDANCE_SMS_WEBHOOK_URL;
      if (!url) {
        return {
          success: false,
          provider: 'webhook',
          deliveryStatus: 'NOT_SENT',
          failureReason: 'ATTENDANCE_SMS_WEBHOOK_URL is not configured.',
        };
      }
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (process.env.ATTENDANCE_SMS_WEBHOOK_SECRET) {
        headers['x-webhook-secret'] = process.env.ATTENDANCE_SMS_WEBHOOK_SECRET;
      }
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ channel: 'SMS', to: toE164, message }),
      });
      const json: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        return {
          success: false,
          provider: 'webhook',
          deliveryStatus: 'FAILED',
          failureReason: json?.error || json?.message || `Webhook HTTP ${res.status}`,
        };
      }
      return {
        success: true,
        provider: 'webhook',
        providerMessageId: String(json?.messageId || json?.id || ''),
        deliveryStatus: 'SENT',
      };
    }

    return {
      success: false,
      provider: 'unconfigured',
      deliveryStatus: 'NOT_SENT',
      failureReason:
        'No SMS provider credentials configured in backend environment variables (TWILIO_* / FAST2SMS_API_KEY / MSG91_* / ATTENDANCE_SMS_WEBHOOK_URL).',
    };
  } catch (err: any) {
    return {
      success: false,
      provider,
      deliveryStatus: 'FAILED',
      failureReason: sanitizeProviderError(err),
    };
  }
}

export async function dispatchWhatsappNotification(
  toE164: string,
  digits10: string,
  message: string
): Promise<SendMessageResult> {
  const provider = resolveWhatsappProviderName();

  try {
    if (provider === 'meta') {
      const accessToken = process.env.WHATSAPP_ACCESS_TOKEN;
      const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
      if (!accessToken || !phoneNumberId) {
        return {
          success: false,
          provider: 'meta',
          deliveryStatus: 'NOT_SENT',
          failureReason: 'WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID are not configured.',
        };
      }
      const recipientWa = `91${digits10}`;
      const res = await fetch(
        `https://graph.facebook.com/v20.0/${phoneNumberId}/messages`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            messaging_product: 'whatsapp',
            to: recipientWa,
            type: 'text',
            text: { body: message },
          }),
        }
      );
      const json: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        return {
          success: false,
          provider: 'meta',
          deliveryStatus: 'FAILED',
          failureReason: json?.error?.message || `WhatsApp Cloud API HTTP ${res.status}`,
        };
      }
      return {
        success: true,
        provider: 'meta',
        providerMessageId: String(json?.messages?.[0]?.id || ''),
        deliveryStatus: 'SENT',
      };
    }

    if (provider === 'twilio') {
      const sid = process.env.TWILIO_ACCOUNT_SID;
      const token = process.env.TWILIO_AUTH_TOKEN;
      const from = process.env.TWILIO_WHATSAPP_FROM;
      if (!sid || !token || !from) {
        return {
          success: false,
          provider: 'twilio',
          deliveryStatus: 'NOT_SENT',
          failureReason: 'Twilio WhatsApp environment credentials are not configured.',
        };
      }
      const toWa = toE164.startsWith('whatsapp:') ? toE164 : `whatsapp:${toE164}`;
      const fromWa = from.startsWith('whatsapp:') ? from : `whatsapp:${from}`;
      const body = new URLSearchParams({ To: toWa, From: fromWa, Body: message });
      const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: body.toString(),
      });
      const json: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        return {
          success: false,
          provider: 'twilio',
          deliveryStatus: 'FAILED',
          failureReason: json?.message || `Twilio WhatsApp HTTP ${res.status}`,
        };
      }
      return {
        success: true,
        provider: 'twilio',
        providerMessageId: String(json?.sid || ''),
        deliveryStatus: 'SENT',
      };
    }

    if (provider === 'webhook') {
      const url = process.env.ATTENDANCE_WHATSAPP_WEBHOOK_URL;
      if (!url) {
        return {
          success: false,
          provider: 'webhook',
          deliveryStatus: 'NOT_SENT',
          failureReason: 'ATTENDANCE_WHATSAPP_WEBHOOK_URL is not configured.',
        };
      }
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (process.env.ATTENDANCE_WHATSAPP_WEBHOOK_SECRET) {
        headers['x-webhook-secret'] = process.env.ATTENDANCE_WHATSAPP_WEBHOOK_SECRET;
      }
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ channel: 'WHATSAPP', to: toE164, message }),
      });
      const json: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        return {
          success: false,
          provider: 'webhook',
          deliveryStatus: 'FAILED',
          failureReason: json?.error || json?.message || `Webhook HTTP ${res.status}`,
        };
      }
      return {
        success: true,
        provider: 'webhook',
        providerMessageId: String(json?.messageId || json?.id || ''),
        deliveryStatus: 'SENT',
      };
    }

    return {
      success: false,
      provider: 'unconfigured',
      deliveryStatus: 'NOT_SENT',
      failureReason:
        'No WhatsApp provider credentials configured in backend environment variables (WHATSAPP_ACCESS_TOKEN / TWILIO_WHATSAPP_FROM / ATTENDANCE_WHATSAPP_WEBHOOK_URL).',
    };
  } catch (err: any) {
    return {
      success: false,
      provider,
      deliveryStatus: 'FAILED',
      failureReason: sanitizeProviderError(err),
    };
  }
}

export async function dispatchParentAttendanceNotification(params: {
  attendance: INightAttendance;
  tenant: {
    _id: any;
    fullName: string;
    emergencyContactNumber?: string;
    emergencyContactVerified?: boolean;
    attendanceNotificationConsent?: boolean;
  };
  pgName: string;
  channelConfig: AttendanceNotificationChannel;
  parentNotificationsEnabled: boolean;
  notificationType: AttendanceNotificationType;
  newStatusForCorrection?: string;
}): Promise<{
  overallStatus: INightAttendance['parentNotificationStatus'];
  logs: IAttendanceNotificationLog[];
  warning?: string;
}> {
  const { attendance, tenant, pgName, channelConfig, parentNotificationsEnabled, notificationType } = params;

  if (!attendance.finalized) {
    return {
      overallStatus: 'NOT_REQUIRED',
      logs: [],
      warning: 'Notifications are never sent before attendance finalization.',
    };
  }

  if (notificationType === 'ABSENT_ALERT' && attendance.status !== 'Absent') {
    return {
      overallStatus: 'NOT_REQUIRED',
      logs: [],
    };
  }

  const channelsToSend: Array<'SMS' | 'WHATSAPP'> =
    channelConfig === 'BOTH'
      ? ['SMS', 'WHATSAPP']
      : [channelConfig === 'WHATSAPP' ? 'WHATSAPP' : 'SMS'];

  const message =
    notificationType === 'CORRECTION_ALERT'
      ? buildParentCorrectionMessage({
          tenantName: tenant.fullName,
          pgName,
          attendanceDate: attendance.attendanceDate,
          newStatus: params.newStatusForCorrection || attendance.status,
        })
      : buildParentAbsenceMessage({
          tenantName: tenant.fullName,
          pgName,
          attendanceDate: attendance.attendanceDate,
        });

  if (!parentNotificationsEnabled) {
    await NightAttendance.findByIdAndUpdate(attendance._id, {
      parentNotificationStatus: 'SKIPPED_DISABLED',
    });
    return {
      overallStatus: 'SKIPPED_DISABLED',
      logs: [],
      warning: 'Parent notifications are disabled for this PG.',
    };
  }

  const phoneCheck = extractValidEmergencyPhone(tenant.emergencyContactNumber);
  if (!phoneCheck.valid) {
    const log = await upsertNotSentLog({
      attendance,
      tenantId: tenant._id,
      emergencyContact: String(tenant.emergencyContactNumber || ''),
      channel: channelsToSend[0],
      message,
      notificationType,
      failureReason: phoneCheck.reason || 'Emergency contact number missing or invalid.',
    });
    await NightAttendance.findByIdAndUpdate(attendance._id, {
      parentNotificationStatus: 'SKIPPED_UNVERIFIED',
    });
    return {
      overallStatus: 'SKIPPED_UNVERIFIED',
      logs: log ? [log] : [],
      warning: `${tenant.fullName}: ${phoneCheck.reason}`,
    };
  }

  if (!tenant.emergencyContactVerified) {
    const log = await upsertNotSentLog({
      attendance,
      tenantId: tenant._id,
      emergencyContact: phoneCheck.e164,
      channel: channelsToSend[0],
      message,
      notificationType,
      failureReason: 'Emergency contact number is unverified.',
    });
    await NightAttendance.findByIdAndUpdate(attendance._id, {
      parentNotificationStatus: 'SKIPPED_UNVERIFIED',
    });
    return {
      overallStatus: 'SKIPPED_UNVERIFIED',
      logs: log ? [log] : [],
      warning: `${tenant.fullName}: Emergency contact is not yet verified; notification logged as not sent.`,
    };
  }

  if (!tenant.attendanceNotificationConsent) {
    const log = await upsertNotSentLog({
      attendance,
      tenantId: tenant._id,
      emergencyContact: phoneCheck.e164,
      channel: channelsToSend[0],
      message,
      notificationType,
      failureReason: 'Parent/guardian attendance notification consent has not been recorded.',
    });
    await NightAttendance.findByIdAndUpdate(attendance._id, {
      parentNotificationStatus: 'SKIPPED_NO_CONSENT',
    });
    return {
      overallStatus: 'SKIPPED_NO_CONSENT',
      logs: log ? [log] : [],
      warning: `${tenant.fullName}: Attendance notification consent not recorded; notification logged as not sent.`,
    };
  }

  const resultsLogs: IAttendanceNotificationLog[] = [];
  let anySent = false;
  let anyFailed = false;
  let failureMsg = '';

  for (const ch of channelsToSend) {
    const idempotencyKey = `${attendance._id}:${notificationType}:${ch}`;
    const existing = await AttendanceNotificationLog.findOne({ idempotencyKey });

    // Prevent duplicate messages for the same attendance event
    if (existing && (existing.deliveryStatus === 'SENT' || existing.deliveryStatus === 'DELIVERED')) {
      resultsLogs.push(existing);
      anySent = true;
      continue;
    }

    const sendRes =
      ch === 'WHATSAPP'
        ? await dispatchWhatsappNotification(phoneCheck.e164, phoneCheck.digits10, message)
        : await dispatchSmsNotification(phoneCheck.e164, phoneCheck.digits10, message);

    const nextStatus = sendRes.deliveryStatus;
    if (sendRes.success) {
      anySent = true;
    } else {
      anyFailed = true;
      failureMsg = sendRes.failureReason || 'Notification delivery failed.';
    }

    const savedLog = await AttendanceNotificationLog.findOneAndUpdate(
      { idempotencyKey },
      {
        $set: {
          attendanceId: attendance._id,
          sessionId: attendance.sessionId,
          tenantId: tenant._id,
          propertyId: attendance.propertyId,
          organizationId: attendance.organizationId,
          attendanceDate: attendance.attendanceDate,
          emergencyContact: phoneCheck.e164,
          channel: ch,
          message,
          provider: sendRes.provider,
          providerMessageId: sendRes.providerMessageId || '',
          deliveryStatus: nextStatus,
          sentAt: sendRes.success ? new Date() : undefined,
          failureReason: sendRes.failureReason || '',
          lastRetryAt: existing ? new Date() : undefined,
          notificationType,
          idempotencyKey,
        },
        ...(existing ? { $inc: { retryCount: 1 } } : {}),
      },
      { upsert: true, new: true }
    );

    if (savedLog) {
      resultsLogs.push(savedLog);
    }
  }

  const finalParentStatus: INightAttendance['parentNotificationStatus'] =
    notificationType === 'CORRECTION_ALERT'
      ? anySent
        ? 'CORRECTION_SENT'
        : 'FAILED'
      : anySent
      ? 'SENT'
      : 'FAILED';

  await NightAttendance.findByIdAndUpdate(attendance._id, {
    parentNotificationStatus: finalParentStatus,
  });

  return {
    overallStatus: finalParentStatus,
    logs: resultsLogs,
    warning: anyFailed && !anySent ? `${tenant.fullName}: ${failureMsg}` : undefined,
  };
}

export async function retryNotificationLog(logId: string) {
  const log = await AttendanceNotificationLog.findById(logId);
  if (!log) {
    throw new Error('Notification log not found.');
  }
  if (log.deliveryStatus === 'SENT' || log.deliveryStatus === 'DELIVERED') {
    return log;
  }

  const phoneCheck = extractValidEmergencyPhone(log.emergencyContact);
  if (!phoneCheck.valid) {
    throw new Error(phoneCheck.reason || 'Cannot retry without a valid emergency contact number.');
  }

  const sendRes =
    log.channel === 'WHATSAPP'
      ? await dispatchWhatsappNotification(phoneCheck.e164, phoneCheck.digits10, log.message)
      : await dispatchSmsNotification(phoneCheck.e164, phoneCheck.digits10, log.message);

  log.provider = sendRes.provider;
  log.providerMessageId = sendRes.providerMessageId || log.providerMessageId;
  log.deliveryStatus = sendRes.deliveryStatus;
  log.failureReason = sendRes.failureReason || '';
  log.retryCount = (log.retryCount || 0) + 1;
  log.lastRetryAt = new Date();
  if (sendRes.success) {
    log.sentAt = new Date();
  }
  await log.save();

  if (sendRes.success && log.attendanceId) {
    await NightAttendance.findByIdAndUpdate(log.attendanceId, {
      parentNotificationStatus: log.notificationType === 'CORRECTION_ALERT' ? 'CORRECTION_SENT' : 'SENT',
    });
  }

  return log;
}

async function upsertNotSentLog(params: {
  attendance: INightAttendance;
  tenantId: any;
  emergencyContact: string;
  channel: 'SMS' | 'WHATSAPP';
  message: string;
  notificationType: AttendanceNotificationType;
  failureReason: string;
}) {
  const idempotencyKey = `${params.attendance._id}:${params.notificationType}:${params.channel}:NOT_SENT`;
  return AttendanceNotificationLog.findOneAndUpdate(
    { idempotencyKey },
    {
      $set: {
        attendanceId: params.attendance._id,
        sessionId: params.attendance.sessionId,
        tenantId: params.tenantId,
        propertyId: params.attendance.propertyId,
        organizationId: params.attendance.organizationId,
        attendanceDate: params.attendance.attendanceDate,
        emergencyContact: params.emergencyContact,
        channel: params.channel,
        message: params.message,
        provider: 'validation',
        deliveryStatus: 'NOT_SENT',
        failureReason: params.failureReason,
        notificationType: params.notificationType,
        idempotencyKey,
      },
    },
    { upsert: true, new: true }
  );
}
