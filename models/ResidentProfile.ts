import mongoose, { Schema, Document } from 'mongoose';

export interface IResidentProfile extends Document {
  organizationId?: mongoose.Types.ObjectId; // Organization/PG tenant scope
  userId: mongoose.Types.ObjectId;
  fullName: string;
  email: string;
  phone: string;
  profileImage?: string;
  permanentAddress: string;
  gender?: 'Male' | 'Female' | 'Other';
  dateOfBirth?: Date;
  occupation: 'Student' | 'Working Professional' | 'Other';
  companyOrCollege?: string;
  emergencyContactName: string;
  emergencyContactNumber: string;
  emergencyContactVerified?: boolean;
  emergencyContactVerifiedAt?: Date;
  emergencyContactVerifiedBy?: mongoose.Types.ObjectId;
  attendanceNotificationConsent?: boolean;
  attendanceNotificationConsentAt?: Date;
  joiningDate: Date;
  propertyId: mongoose.Types.ObjectId;
  roomId: mongoose.Types.ObjectId;
  bedId?: mongoose.Types.ObjectId;
  occupancyType: 'Full Room' | 'Shared';
  monthlyRent: number;
  paymentPlan?: 'monthly' | 'quarterly' | 'yearly';
  paymentPlanDiscountPercent?: number; // Optional discount % configured
  lastPaymentDate?: Date;
  lastPaymentAmount?: number;
  paidUntilDate?: Date; // Tracks date coverage for quarterly/yearly
  rentDueDay: number;
  securityDeposit: number;
  securityDepositPaid: number;
  advancePayment: number;
  agreementStartDate?: Date;
  agreementEndDate?: Date;
  noticePeriodDays: number;
  status: 'Active' | 'Notice Period' | 'Vacated';
  noticeDate?: Date;
  vacatingDate?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const ResidentProfileSchema = new Schema<IResidentProfile>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', index: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    fullName: { type: String, required: true, trim: true },
    email: { type: String, required: true, lowercase: true, trim: true },
    phone: { type: String, required: true, trim: true },
    profileImage: { type: String, default: '' },
    permanentAddress: { type: String, required: true },
    gender: { type: String, enum: ['Male', 'Female', 'Other'] },
    dateOfBirth: { type: Date },
    occupation: { type: String, enum: ['Student', 'Working Professional', 'Other'], default: 'Working Professional' },
    companyOrCollege: { type: String, default: '' },
    emergencyContactName: { type: String, required: true },
    emergencyContactNumber: { type: String, required: true },
    emergencyContactVerified: { type: Boolean, default: false },
    emergencyContactVerifiedAt: { type: Date },
    emergencyContactVerifiedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    attendanceNotificationConsent: { type: Boolean, default: false },
    attendanceNotificationConsentAt: { type: Date },
    joiningDate: { type: Date, required: true, default: Date.now },
    propertyId: { type: Schema.Types.ObjectId, ref: 'PGProperty', required: true, index: true },
    roomId: { type: Schema.Types.ObjectId, ref: 'Room', required: true },
    bedId: { type: Schema.Types.ObjectId, ref: 'Bed' },
    occupancyType: { type: String, enum: ['Full Room', 'Shared'], default: 'Shared' },
    monthlyRent: { type: Number, required: true },
    paymentPlan: { type: String, enum: ['monthly', 'quarterly', 'yearly'], default: 'monthly' },
    paymentPlanDiscountPercent: { type: Number, default: 0 },
    lastPaymentDate: { type: Date },
    lastPaymentAmount: { type: Number, default: 0 },
    paidUntilDate: { type: Date },
    rentDueDay: { type: Number, default: 5 },
    securityDeposit: { type: Number, default: 0 },
    securityDepositPaid: { type: Number, default: 0 },
    advancePayment: { type: Number, default: 0 },
    agreementStartDate: { type: Date },
    agreementEndDate: { type: Date },
    noticePeriodDays: { type: Number, default: 30 },
    status: { type: String, enum: ['Active', 'Notice Period', 'Vacated'], default: 'Active' },
    noticeDate: { type: Date },
    vacatingDate: { type: Date },
  },
  { timestamps: true }
);

ResidentProfileSchema.index({ organizationId: 1 });
ResidentProfileSchema.index({ propertyId: 1 });
ResidentProfileSchema.index({ roomId: 1 });

if (process.env.NODE_ENV !== 'production') {
  if (mongoose.models.ResidentProfile) delete mongoose.models.ResidentProfile;
  if ((mongoose as any).modelSchemas?.ResidentProfile) delete (mongoose as any).modelSchemas.ResidentProfile;
}

export const ResidentProfile =
  mongoose.models.ResidentProfile || mongoose.model<IResidentProfile>('ResidentProfile', ResidentProfileSchema);
