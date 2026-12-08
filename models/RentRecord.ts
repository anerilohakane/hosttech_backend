import mongoose, { Schema, Document } from 'mongoose';

export interface IRentRecord extends Document {
  residentId: mongoose.Types.ObjectId;
  propertyId: mongoose.Types.ObjectId;
  roomId: mongoose.Types.ObjectId;
  bedId?: mongoose.Types.ObjectId;
  rentMonth: string; // format YYYY-MM e.g. "2026-11"
  planType?: 'monthly' | 'quarterly' | 'yearly';
  planDurationMonths?: number; // 1, 6, or 12
  periodCoveredStart?: string; // e.g. "2026-11"
  periodCoveredEnd?: string; // e.g. "2027-04"
  planDiscountAmount?: number;
  rentAmount: number;
  electricityAmount?: number;
  electricityUnits?: number;
  electricityRate?: number;
  electricityBillUrl?: string; // Room light bill copy attachment
  electricityRoomTotal?: number; // Total room bill before split
  cycleStartDate?: Date;
  cycleEndDate?: Date;
  reminderStartDate?: Date;
  lastReminderSentAt?: Date;
  dueDate: Date;
  previousOutstanding: number;
  totalPayable: number;
  amountPaid: number;
  outstandingAmount: number;
  status: 'Upcoming' | 'Unpaid' | 'Partially Paid' | 'Verification Pending' | 'Paid' | 'Overdue' | 'Rejected';
  adjustmentAmount: number;
  adjustmentReason?: string;
  notes?: string;
  createdAt: Date;
  updatedAt: Date;
}

const RentRecordSchema = new Schema<IRentRecord>(
  {
    residentId: { type: Schema.Types.ObjectId, ref: 'ResidentProfile', required: true, index: true },
    propertyId: { type: Schema.Types.ObjectId, ref: 'PGProperty', required: true, index: true },
    roomId: { type: Schema.Types.ObjectId, ref: 'Room', required: true },
    bedId: { type: Schema.Types.ObjectId, ref: 'Bed' },
    rentMonth: { type: String, required: true, index: true },
    planType: { type: String, enum: ['monthly', 'quarterly', 'yearly'], default: 'monthly' },
    planDurationMonths: { type: Number, default: 1 },
    periodCoveredStart: { type: String },
    periodCoveredEnd: { type: String },
    planDiscountAmount: { type: Number, default: 0 },
    rentAmount: { type: Number, required: true },
    electricityAmount: { type: Number, default: 0 },
    electricityUnits: { type: Number, default: 0 },
    electricityRate: { type: Number, default: 10 },
    electricityBillUrl: { type: String, default: '' },
    electricityRoomTotal: { type: Number, default: 0 },
    cycleStartDate: { type: Date },
    cycleEndDate: { type: Date },
    reminderStartDate: { type: Date },
    lastReminderSentAt: { type: Date },
    dueDate: { type: Date, required: true },
    previousOutstanding: { type: Number, default: 0 },
    totalPayable: { type: Number, required: true },
    amountPaid: { type: Number, default: 0 },
    outstandingAmount: { type: Number, required: true },
    status: {
      type: String,
      enum: ['Upcoming', 'Unpaid', 'Partially Paid', 'Verification Pending', 'Paid', 'Overdue', 'Rejected'],
      default: 'Upcoming',
      index: true,
    },
    adjustmentAmount: { type: Number, default: 0 },
    adjustmentReason: { type: String, default: '' },
    notes: { type: String, default: '' },
  },
  { timestamps: true }
);

RentRecordSchema.index({ residentId: 1, rentMonth: 1 }, { unique: true });

if (process.env.NODE_ENV !== 'production') {
  if (mongoose.models.RentRecord) delete mongoose.models.RentRecord;
  if ((mongoose as any).modelSchemas?.RentRecord) delete (mongoose as any).modelSchemas.RentRecord;
}

export const RentRecord = mongoose.models.RentRecord || mongoose.model<IRentRecord>('RentRecord', RentRecordSchema);
