import mongoose, { Schema, Document } from 'mongoose';

export type NotificationDeliveryStatus = 'QUEUED' | 'SENT' | 'DELIVERED' | 'FAILED' | 'NOT_SENT';
export type AttendanceNotificationType = 'ABSENT_ALERT' | 'CORRECTION_ALERT';

export interface IAttendanceNotificationLog extends Document {
  attendanceId: mongoose.Types.ObjectId;
  sessionId?: mongoose.Types.ObjectId;
  tenantId: mongoose.Types.ObjectId;
  propertyId: mongoose.Types.ObjectId;
  organizationId?: mongoose.Types.ObjectId;
  attendanceDate: string;
  emergencyContact: string;
  channel: 'SMS' | 'WHATSAPP';
  message: string;
  provider?: string;
  providerMessageId?: string;
  deliveryStatus: NotificationDeliveryStatus;
  sentAt?: Date;
  failureReason?: string;
  retryCount: number;
  lastRetryAt?: Date;
  notificationType: AttendanceNotificationType;
  idempotencyKey: string;
  createdAt: Date;
  updatedAt: Date;
}

const AttendanceNotificationLogSchema = new Schema<IAttendanceNotificationLog>(
  {
    attendanceId: { type: Schema.Types.ObjectId, ref: 'NightAttendance', required: true, index: true },
    sessionId: { type: Schema.Types.ObjectId, ref: 'NightAttendanceSession' },
    tenantId: { type: Schema.Types.ObjectId, ref: 'ResidentProfile', required: true, index: true },
    propertyId: { type: Schema.Types.ObjectId, ref: 'PGProperty', required: true, index: true },
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', index: true },
    attendanceDate: { type: String, required: true },
    emergencyContact: { type: String, default: '', trim: true },
    channel: { type: String, enum: ['SMS', 'WHATSAPP'], required: true },
    message: { type: String, required: true },
    provider: { type: String, default: '' },
    providerMessageId: { type: String, default: '' },
    deliveryStatus: {
      type: String,
      enum: ['QUEUED', 'SENT', 'DELIVERED', 'FAILED', 'NOT_SENT'],
      default: 'QUEUED',
      index: true,
    },
    sentAt: { type: Date },
    failureReason: { type: String, default: '' },
    retryCount: { type: Number, default: 0 },
    lastRetryAt: { type: Date },
    notificationType: {
      type: String,
      enum: ['ABSENT_ALERT', 'CORRECTION_ALERT'],
      default: 'ABSENT_ALERT',
    },
    idempotencyKey: { type: String, required: true, unique: true },
  },
  { timestamps: true }
);

AttendanceNotificationLogSchema.index({ propertyId: 1, attendanceDate: -1 });
AttendanceNotificationLogSchema.index({ attendanceId: 1, notificationType: 1, channel: 1 });

if (process.env.NODE_ENV !== 'production') {
  if (mongoose.models.AttendanceNotificationLog) delete mongoose.models.AttendanceNotificationLog;
  if ((mongoose as any).modelSchemas?.AttendanceNotificationLog) {
    delete (mongoose as any).modelSchemas.AttendanceNotificationLog;
  }
}

export const AttendanceNotificationLog =
  mongoose.models.AttendanceNotificationLog ||
  mongoose.model<IAttendanceNotificationLog>('AttendanceNotificationLog', AttendanceNotificationLogSchema);
