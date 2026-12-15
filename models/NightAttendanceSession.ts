import mongoose, { Schema, Document } from 'mongoose';

export interface INightAttendanceSession extends Document {
  propertyId: mongoose.Types.ObjectId;
  organizationId?: mongoose.Types.ObjectId;
  ownerId: mongoose.Types.ObjectId;
  attendanceDate: string; // YYYY-MM-DD in property timezone
  timezone: string;
  openingTime: string;
  deadlineTime: string;
  openedAt?: Date;
  reminderSentAt?: Date;
  deadlinePassed: boolean;
  deadlinePassedAt?: Date;
  finalized: boolean;
  finalizedBy?: mongoose.Types.ObjectId;
  finalizedByName?: string;
  finalizedAt?: Date;
  allowUnmarkedException: boolean;
  finalizationNotes?: string;
  createdAt: Date;
  updatedAt: Date;
}

const NightAttendanceSessionSchema = new Schema<INightAttendanceSession>(
  {
    propertyId: { type: Schema.Types.ObjectId, ref: 'PGProperty', required: true, index: true },
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', index: true },
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    attendanceDate: { type: String, required: true, trim: true },
    timezone: { type: String, default: 'Asia/Kolkata' },
    openingTime: { type: String, default: '21:00' },
    deadlineTime: { type: String, default: '22:30' },
    openedAt: { type: Date },
    reminderSentAt: { type: Date },
    deadlinePassed: { type: Boolean, default: false },
    deadlinePassedAt: { type: Date },
    finalized: { type: Boolean, default: false },
    finalizedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    finalizedByName: { type: String, default: '' },
    finalizedAt: { type: Date },
    allowUnmarkedException: { type: Boolean, default: false },
    finalizationNotes: { type: String, default: '' },
  },
  { timestamps: true }
);

NightAttendanceSessionSchema.index({ propertyId: 1, attendanceDate: 1 }, { unique: true });
NightAttendanceSessionSchema.index({ organizationId: 1, attendanceDate: -1 });

if (process.env.NODE_ENV !== 'production') {
  if (mongoose.models.NightAttendanceSession) delete mongoose.models.NightAttendanceSession;
  if ((mongoose as any).modelSchemas?.NightAttendanceSession) {
    delete (mongoose as any).modelSchemas.NightAttendanceSession;
  }
}

export const NightAttendanceSession =
  mongoose.models.NightAttendanceSession ||
  mongoose.model<INightAttendanceSession>('NightAttendanceSession', NightAttendanceSessionSchema);
