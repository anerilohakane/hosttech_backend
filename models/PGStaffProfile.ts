import mongoose, { Schema, Document } from 'mongoose';
import type { ExpensePaymentMethod } from './ExpensePayment';

export type StaffRoleTitle =
  | 'Housekeeper'
  | 'Cook'
  | 'Security Guard'
  | 'Warden'
  | 'Caretaker'
  | 'Cleaner'
  | 'Maintenance'
  | 'Manager'
  | 'Other';

export type SalaryType = 'Monthly' | 'Daily' | 'Custom';

export interface IStoredFileDoc {
  title?: string;
  originalFileName: string;
  filePath: string;
  cloudinaryUrl?: string;
  cloudinaryPublicId?: string;
  mimeType: string;
  fileSize: number;
  uploadedAt: Date;
}

export interface IPGStaffProfile extends Document {
  organizationId?: mongoose.Types.ObjectId;
  ownerId: mongoose.Types.ObjectId;
  propertyId: mongoose.Types.ObjectId;
  fullName: string;
  profilePhoto?: {
    url?: string;
    filePath?: string;
    cloudinaryPublicId?: string;
  };
  phone: string;
  email: string;
  address: string;
  roleTitle: string;
  joiningDate?: Date;
  salaryType: SalaryType;
  monthlySalary: number; // Preserved field = Salary Amount (or rate for Daily)
  salaryDueDay: number;
  defaultPaymentMethod: ExpensePaymentMethod;
  upiId: string;
  bankDetails?: {
    accountName?: string;
    bankName?: string;
    accountNumberMasked?: string;
    accountNumberEncrypted?: string;
    ifscCode?: string;
  };
  emergencyContact?: {
    name?: string;
    phone?: string;
    relation?: string;
  };
  documents: IStoredFileDoc[];
  notes: string;
  isActive: boolean;
  createdBy: mongoose.Types.ObjectId;
  updatedBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const StoredFileDocSchema = new Schema<IStoredFileDoc>(
  {
    title: { type: String, default: '' },
    originalFileName: { type: String, required: true },
    filePath: { type: String, required: true },
    cloudinaryUrl: { type: String, default: '' },
    cloudinaryPublicId: { type: String, default: '' },
    mimeType: { type: String, required: true },
    fileSize: { type: Number, required: true },
    uploadedAt: { type: Date, default: Date.now },
  },
  { _id: true }
);

const PGStaffProfileSchema = new Schema<IPGStaffProfile>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', index: true },
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    propertyId: { type: Schema.Types.ObjectId, ref: 'PGProperty', required: true, index: true },
    fullName: { type: String, required: true, trim: true, maxlength: 120 },
    profilePhoto: {
      url: { type: String, default: '' },
      filePath: { type: String, default: '' },
      cloudinaryPublicId: { type: String, default: '' },
    },
    phone: { type: String, default: '', trim: true, maxlength: 24 },
    email: { type: String, default: '', trim: true, lowercase: true, maxlength: 120 },
    address: { type: String, default: '', trim: true, maxlength: 300 },
    roleTitle: { type: String, default: 'Housekeeper', trim: true, maxlength: 60 },
    joiningDate: { type: Date },
    salaryType: { type: String, enum: ['Monthly', 'Daily', 'Custom'], default: 'Monthly' },
    monthlySalary: { type: Number, required: true, min: 0 },
    salaryDueDay: { type: Number, default: 5, min: 1, max: 31 },
    defaultPaymentMethod: {
      type: String,
      enum: ['Cash', 'UPI', 'Bank Transfer', 'Card', 'Other'],
      default: 'Cash',
    },
    upiId: { type: String, default: '', trim: true, lowercase: true, maxlength: 120 },
    bankDetails: {
      accountName: { type: String, default: '', trim: true },
      bankName: { type: String, default: '', trim: true },
      accountNumberMasked: { type: String, default: '' },
      accountNumberEncrypted: { type: String, default: '', select: false },
      ifscCode: { type: String, default: '', uppercase: true, trim: true },
    },
    emergencyContact: {
      name: { type: String, default: '', trim: true },
      phone: { type: String, default: '', trim: true },
      relation: { type: String, default: '', trim: true },
    },
    documents: { type: [StoredFileDocSchema], default: [] },
    notes: { type: String, default: '', trim: true, maxlength: 500 },
    isActive: { type: Boolean, default: true, index: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

PGStaffProfileSchema.index({ ownerId: 1, propertyId: 1, isActive: 1, fullName: 1 });

export const PGStaffProfile =
  mongoose.models.PGStaffProfile ||
  mongoose.model<IPGStaffProfile>('PGStaffProfile', PGStaffProfileSchema);
