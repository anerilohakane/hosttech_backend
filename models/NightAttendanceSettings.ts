import mongoose, { Schema, Document } from 'mongoose';

export type AttendanceNotificationChannel = 'SMS' | 'WHATSAPP' | 'BOTH';

export interface INightAttendanceSettings extends Document {
  propertyId: mongoose.Types.ObjectId;
  organizationId?: mongoose.Types.ObjectId;
  ownerId: mongoose.Types.ObjectId;
  enabled: boolean;
  openingTime: string; // HH:mm in 24h property timezone (e.g. "21:00")
  deadlineTime: string; // HH:mm in 24h property timezone (e.g. "22:30")
  timezone: string; // Default "Asia/Kolkata"
  reminderEnabled: boolean;
  reminderBeforeMinutes: number;
  parentNotificationsEnabled: boolean;
  notificationChannel: AttendanceNotificationChannel;
  autoFinalizeEnabled: boolean; // If true, requires pre-configured rule; never marks Not Marked as Absent
  updatedBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const NightAttendanceSettingsSchema = new Schema<INightAttendanceSettings>(
  {
    propertyId: { type: Schema.Types.ObjectId, ref: 'PGProperty', required: true, unique: true, index: true },
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', index: true },
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    enabled: { type: Boolean, default: true },
    openingTime: { type: String, default: '21:00', trim: true },
    deadlineTime: { type: String, default: '22:30', trim: true },
    timezone: { type: String, default: 'Asia/Kolkata', trim: true },
    reminderEnabled: { type: Boolean, default: false },
    reminderBeforeMinutes: { type: Number, default: 30, min: 5, max: 180 },
    parentNotificationsEnabled: { type: Boolean, default: true },
    notificationChannel: { type: String, enum: ['SMS', 'WHATSAPP', 'BOTH'], default: 'SMS' },
    autoFinalizeEnabled: { type: Boolean, default: false },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

NightAttendanceSettingsSchema.index({ ownerId: 1, propertyId: 1 });

if (process.env.NODE_ENV !== 'production') {
  if (mongoose.models.NightAttendanceSettings) delete mongoose.models.NightAttendanceSettings;
  if ((mongoose as any).modelSchemas?.NightAttendanceSettings) {
    delete (mongoose as any).modelSchemas.NightAttendanceSettings;
  }
}

export const NightAttendanceSettings =
  mongoose.models.NightAttendanceSettings ||
  mongoose.model<INightAttendanceSettings>('NightAttendanceSettings', NightAttendanceSettingsSchema);
