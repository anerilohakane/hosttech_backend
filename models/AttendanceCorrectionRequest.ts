import mongoose, { Schema, Document } from 'mongoose';
import { NightAttendanceStatus } from './NightAttendance';

export interface IAttendanceCorrectionRequest extends Document {
  tenantId: mongoose.Types.ObjectId;
  userId?: mongoose.Types.ObjectId;
  attendanceId: mongoose.Types.ObjectId;
  propertyId: mongoose.Types.ObjectId;
  organizationId?: mongoose.Types.ObjectId;
  attendanceDate: string;
  currentStatus: NightAttendanceStatus;
  requestedStatus: 'Present' | 'On Leave' | 'Late Return';
  reason: string;
  status: 'Pending' | 'Approved' | 'Rejected';
  reviewedBy?: mongoose.Types.ObjectId;
  reviewedByName?: string;
  reviewedAt?: Date;
  reviewRemarks?: string;
  createdAt: Date;
  updatedAt: Date;
}

const AttendanceCorrectionRequestSchema = new Schema<IAttendanceCorrectionRequest>(
  {
    tenantId: { type: Schema.Types.ObjectId, ref: 'ResidentProfile', required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', index: true },
    attendanceId: { type: Schema.Types.ObjectId, ref: 'NightAttendance', required: true, index: true },
    propertyId: { type: Schema.Types.ObjectId, ref: 'PGProperty', required: true, index: true },
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', index: true },
    attendanceDate: { type: String, required: true },
    currentStatus: {
      type: String,
      enum: ['Present', 'Absent', 'On Leave', 'Late Return', 'Not Marked'],
      required: true,
    },
    requestedStatus: {
      type: String,
      enum: ['Present', 'On Leave', 'Late Return'],
      required: true,
    },
    reason: { type: String, required: true, trim: true },
    status: { type: String, enum: ['Pending', 'Approved', 'Rejected'], default: 'Pending', index: true },
    reviewedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    reviewedByName: { type: String, default: '' },
    reviewedAt: { type: Date },
    reviewRemarks: { type: String, default: '', trim: true },
  },
  { timestamps: true }
);

AttendanceCorrectionRequestSchema.index({ propertyId: 1, status: 1, createdAt: -1 });
AttendanceCorrectionRequestSchema.index({ tenantId: 1, attendanceId: 1, status: 1 });

if (process.env.NODE_ENV !== 'production') {
  if (mongoose.models.AttendanceCorrectionRequest) delete mongoose.models.AttendanceCorrectionRequest;
  if ((mongoose as any).modelSchemas?.AttendanceCorrectionRequest) {
    delete (mongoose as any).modelSchemas.AttendanceCorrectionRequest;
  }
}

export const AttendanceCorrectionRequest =
  mongoose.models.AttendanceCorrectionRequest ||
  mongoose.model<IAttendanceCorrectionRequest>('AttendanceCorrectionRequest', AttendanceCorrectionRequestSchema);
