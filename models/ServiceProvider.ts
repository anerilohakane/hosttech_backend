import mongoose, { Schema, Document } from 'mongoose';

export type ProviderPaymentFrequency = 'One-time' | 'Weekly' | 'Monthly' | 'Yearly' | 'Custom';

export interface IServiceProvider extends Document {
  organizationId?: mongoose.Types.ObjectId;
  ownerId: mongoose.Types.ObjectId;
  propertyId: mongoose.Types.ObjectId;
  providerName: string;
  companyName: string;
  phone: string;
  email: string;
  serviceCategoryId?: mongoose.Types.ObjectId;
  serviceCategoryName: string;
  address: string;
  agreedAmount: number;
  paymentFrequency: ProviderPaymentFrequency;
  paymentDueDay?: number;
  upiId: string;
  bankDetails?: {
    accountName?: string;
    bankName?: string;
    accountNumberMasked?: string;
    accountNumberEncrypted?: string;
    ifscCode?: string;
  };
  documents: {
    title?: string;
    originalFileName: string;
    filePath: string;
    cloudinaryUrl?: string;
    mimeType: string;
    fileSize: number;
    uploadedAt: Date;
  }[];
  notes: string;
  isActive: boolean;
  createdBy: mongoose.Types.ObjectId;
  updatedBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const ServiceProviderSchema = new Schema<IServiceProvider>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', index: true },
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    propertyId: { type: Schema.Types.ObjectId, ref: 'PGProperty', required: true, index: true },
    providerName: { type: String, required: true, trim: true, maxlength: 140 },
    companyName: { type: String, default: '', trim: true, maxlength: 140 },
    phone: { type: String, required: true, trim: true, maxlength: 24 },
    email: { type: String, default: '', trim: true, lowercase: true, maxlength: 120 },
    serviceCategoryId: { type: Schema.Types.ObjectId, ref: 'ExpenseCategory' },
    serviceCategoryName: { type: String, required: true, trim: true, maxlength: 80 },
    address: { type: String, default: '', trim: true, maxlength: 300 },
    agreedAmount: { type: Number, default: 0, min: 0 },
    paymentFrequency: {
      type: String,
      enum: ['One-time', 'Weekly', 'Monthly', 'Yearly', 'Custom'],
      default: 'Monthly',
    },
    paymentDueDay: { type: Number, min: 1, max: 31 },
    upiId: { type: String, default: '', trim: true, lowercase: true, maxlength: 120 },
    bankDetails: {
      accountName: { type: String, default: '', trim: true },
      bankName: { type: String, default: '', trim: true },
      accountNumberMasked: { type: String, default: '' },
      accountNumberEncrypted: { type: String, default: '', select: false },
      ifscCode: { type: String, default: '', uppercase: true, trim: true },
    },
    documents: [
      {
        title: { type: String, default: '' },
        originalFileName: { type: String, required: true },
        filePath: { type: String, required: true },
        cloudinaryUrl: { type: String, default: '' },
        mimeType: { type: String, required: true },
        fileSize: { type: Number, required: true },
        uploadedAt: { type: Date, default: Date.now },
      },
    ],
    notes: { type: String, default: '', trim: true, maxlength: 600 },
    isActive: { type: Boolean, default: true, index: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

ServiceProviderSchema.index({ ownerId: 1, propertyId: 1, isActive: 1, serviceCategoryName: 1 });

export const ServiceProvider =
  mongoose.models.ServiceProvider ||
  mongoose.model<IServiceProvider>('ServiceProvider', ServiceProviderSchema);
