import mongoose, { Schema, Document } from 'mongoose';

export type PendingRegistrationStatus = 'CREATED' | 'FAILED' | 'COMPLETED';

export interface IPendingPgRegistration extends Document {
  razorpayOrderId: string;
  razorpayPaymentId?: string;
  status: PendingRegistrationStatus;
  ownerName: string;
  email: string;
  phone: string;
  passwordHash: string;
  plainPasswordForEmail?: string;
  pgName: string;
  pgType: 'Coliving' | 'Gents' | 'Ladies';
  address: string;
  city: string;
  state: string;
  pincode: string;
  latitude?: number;
  longitude?: number;
  mapUrl?: string;
  floorsCount: number;
  roomsPerFloor: number;
  rent2Sharing: number;
  rent3Sharing: number;
  rent4Sharing: number;
  chargeElectricity: boolean;
  electricityRate: number;
  facilities: string[];
  bankDetails?: {
    accountName: string;
    bankName: string;
    accountNumber: string;
    ifscCode: string;
  };
  upiId?: string;
  planId: string;
  billingCycle: 'monthly' | 'yearly';
  amount: number;
  amountInPaise: number;
  createdOrganizationId?: mongoose.Types.ObjectId;
  createdUserId?: mongoose.Types.ObjectId;
  completedAt?: Date;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const PendingPgRegistrationSchema = new Schema<IPendingPgRegistration>(
  {
    razorpayOrderId: { type: String, required: true, unique: true, index: true },
    razorpayPaymentId: { type: String, trim: true },
    status: {
      type: String,
      enum: ['CREATED', 'FAILED', 'COMPLETED'],
      default: 'CREATED',
      index: true,
    },
    ownerName: { type: String, required: true, trim: true },
    email: { type: String, required: true, lowercase: true, trim: true, index: true },
    phone: { type: String, required: true, trim: true },
    passwordHash: { type: String, required: true },
    plainPasswordForEmail: { type: String },
    pgName: { type: String, required: true, trim: true },
    pgType: { type: String, enum: ['Coliving', 'Gents', 'Ladies'], default: 'Coliving' },
    address: { type: String, default: '' },
    city: { type: String, default: '' },
    state: { type: String, default: '' },
    pincode: { type: String, default: '' },
    latitude: { type: Number },
    longitude: { type: Number },
    mapUrl: { type: String, trim: true },
    floorsCount: { type: Number, default: 2 },
    roomsPerFloor: { type: Number, default: 7 },
    rent2Sharing: { type: Number, default: 8000 },
    rent3Sharing: { type: Number, default: 6500 },
    rent4Sharing: { type: Number, default: 5000 },
    chargeElectricity: { type: Boolean, default: false },
    electricityRate: { type: Number, default: 10 },
    facilities: [{ type: String }],
    bankDetails: {
      accountName: { type: String, trim: true, default: '' },
      bankName: { type: String, trim: true, default: '' },
      accountNumber: { type: String, trim: true, default: '' },
      ifscCode: { type: String, trim: true, uppercase: true, default: '' },
    },
    upiId: { type: String, trim: true, lowercase: true, default: '' },
    planId: { type: String, required: true, default: 'starter' },
    billingCycle: { type: String, enum: ['monthly', 'yearly'], required: true, default: 'monthly' },
    amount: { type: Number, required: true },
    amountInPaise: { type: Number, required: true },
    createdOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization' },
    createdUserId: { type: Schema.Types.ObjectId, ref: 'User' },
    completedAt: { type: Date },
    expiresAt: {
      type: Date,
      default: () => new Date(Date.now() + 24 * 60 * 60 * 1000),
      index: { expireAfterSeconds: 0 },
    },
  },
  { timestamps: true }
);

if (process.env.NODE_ENV !== 'production') {
  if (mongoose.models.PendingPgRegistration) delete mongoose.models.PendingPgRegistration;
  if ((mongoose as any).modelSchemas?.PendingPgRegistration) {
    delete (mongoose as any).modelSchemas.PendingPgRegistration;
  }
}

export const PendingPgRegistration =
  mongoose.models.PendingPgRegistration ||
  mongoose.model<IPendingPgRegistration>('PendingPgRegistration', PendingPgRegistrationSchema);
