import mongoose, { Schema, Document } from 'mongoose';

export type NightAttendanceStatus = 'Present' | 'Absent' | 'On Leave' | 'Late Return' | 'Not Marked';
export type ParentNotificationStatus =
  | 'NOT_REQUIRED'
  | 'PENDING'
  | 'SENT'
  | 'FAILED'
  | 'SKIPPED_UNVERIFIED'
  | 'SKIPPED_NO_CONSENT'
  | 'SKIPPED_DISABLED'
  | 'CORRECTION_SENT';

export interface IAttendanceLeaveDetails {
  reason: string;
  startDate: string;
  expectedReturnDate: string;
  approvalStatus: 'Pending' | 'Approved' | 'Rejected';
  approvedBy?: mongoose.Types.ObjectId;
  approvedByName?: string;
  approvedAt?: Date;
}

export interface IAttendanceLateReturnDetails {
  returnedAt?: string;
  remarks?: string;
}

export interface IAttendanceCorrectionHistoryEntry {
  previousStatus: NightAttendanceStatus;
  newStatus: NightAttendanceStatus;
  changedBy: mongoose.Types.ObjectId;
  changedByName: string;
  reason?: string;
  changedAt: Date;
}

export interface INightAttendance extends Document {
  tenantId: mongoose.Types.ObjectId; // ResidentProfile ID
  userId?: mongoose.Types.ObjectId; // User ID (for fast tenant self-queries)
  propertyId: mongoose.Types.ObjectId;
  organizationId?: mongoose.Types.ObjectId;
  ownerId: mongoose.Types.ObjectId;
  roomId?: mongoose.Types.ObjectId;
  bedId?: mongoose.Types.ObjectId;
  sessionId?: mongoose.Types.ObjectId;
  attendanceDate: string; // YYYY-MM-DD in property's configured timezone
  status: NightAttendanceStatus;
  remarks?: string;
  leaveDetails?: IAttendanceLeaveDetails;
  lateReturnDetails?: IAttendanceLateReturnDetails;
  markedBy?: mongoose.Types.ObjectId;
  markedByName?: string;
  markedAt?: Date;
  finalized: boolean;
  finalizedBy?: mongoose.Types.ObjectId;
  finalizedByName?: string;
  finalizedAt?: Date;
  verificationMethod: 'PHYSICAL' | 'CORRECTION' | 'SYSTEM';
  parentNotificationStatus: ParentNotificationStatus;
  correctionHistory: IAttendanceCorrectionHistoryEntry[];
  createdAt: Date;
  updatedAt: Date;
}

const NightAttendanceSchema = new Schema<INightAttendance>(
  {
    tenantId: { type: Schema.Types.ObjectId, ref: 'ResidentProfile', required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', index: true },
    propertyId: { type: Schema.Types.ObjectId, ref: 'PGProperty', required: true, index: true },
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', index: true },
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    roomId: { type: Schema.Types.ObjectId, ref: 'Room' },
    bedId: { type: Schema.Types.ObjectId, ref: 'Bed' },
    sessionId: { type: Schema.Types.ObjectId, ref: 'NightAttendanceSession', index: true },
    attendanceDate: { type: String, required: true, trim: true },
    status: {
      type: String,
      enum: ['Present', 'Absent', 'On Leave', 'Late Return', 'Not Marked'],
      default: 'Not Marked',
    },
    remarks: { type: String, default: '', trim: true },
    leaveDetails: {
      reason: { type: String, default: '', trim: true },
      startDate: { type: String, default: '', trim: true },
      expectedReturnDate: { type: String, default: '', trim: true },
      approvalStatus: {
        type: String,
        enum: ['Pending', 'Approved', 'Rejected'],
        default: 'Approved',
      },
      approvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
      approvedByName: { type: String, default: '' },
      approvedAt: { type: Date },
    },
    lateReturnDetails: {
      returnedAt: { type: String, default: '', trim: true },
      remarks: { type: String, default: '', trim: true },
    },
    markedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    markedByName: { type: String, default: '' },
    markedAt: { type: Date },
    finalized: { type: Boolean, default: false },
    finalizedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    finalizedByName: { type: String, default: '' },
    finalizedAt: { type: Date },
    verificationMethod: {
      type: String,
      enum: ['PHYSICAL', 'CORRECTION', 'SYSTEM'],
      default: 'PHYSICAL',
    },
    parentNotificationStatus: {
      type: String,
      enum: [
        'NOT_REQUIRED',
        'PENDING',
        'SENT',
        'FAILED',
        'SKIPPED_UNVERIFIED',
        'SKIPPED_NO_CONSENT',
        'SKIPPED_DISABLED',
        'CORRECTION_SENT',
      ],
      default: 'NOT_REQUIRED',
    },
    correctionHistory: [
      {
        previousStatus: {
          type: String,
          enum: ['Present', 'Absent', 'On Leave', 'Late Return', 'Not Marked'],
        },
        newStatus: {
          type: String,
          enum: ['Present', 'Absent', 'On Leave', 'Late Return', 'Not Marked'],
        },
        changedBy: { type: Schema.Types.ObjectId, ref: 'User' },
        changedByName: { type: String, default: '' },
        reason: { type: String, default: '' },
        changedAt: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: true }
);

NightAttendanceSchema.index({ tenantId: 1, propertyId: 1, attendanceDate: 1 }, { unique: true });
NightAttendanceSchema.index({ propertyId: 1, attendanceDate: 1, status: 1 });
NightAttendanceSchema.index({ tenantId: 1, attendanceDate: -1 });
NightAttendanceSchema.index({ organizationId: 1, attendanceDate: -1 });

if (process.env.NODE_ENV !== 'production') {
  if (mongoose.models.NightAttendance) delete mongoose.models.NightAttendance;
  if ((mongoose as any).modelSchemas?.NightAttendance) {
    delete (mongoose as any).modelSchemas.NightAttendance;
  }
}

export const NightAttendance =
  mongoose.models.NightAttendance ||
  mongoose.model<INightAttendance>('NightAttendance', NightAttendanceSchema);
