import mongoose, { Schema, Document } from 'mongoose';

export type TenantUpiPaymentStatus = 'PENDING' | 'PAID' | 'FAILED' | 'CANCELLED' | 'EXPIRED';

export interface ITenantUpiPayment extends Document {
  tenantId: mongoose.Types.ObjectId;
  userId: mongoose.Types.ObjectId;
  ownerId: mongoose.Types.ObjectId;
  organizationId?: mongoose.Types.ObjectId;
  propertyId: mongoose.Types.ObjectId;
  bookingId: mongoose.Types.ObjectId; // References RentRecord
  rentPeriod: string;
  planType: 'monthly' | 'quarterly' | 'yearly';
  amount: number;
  currency: string;
  transactionReference: string;
  paymentMethod: 'UPI_INTENT';
  ownerUpiIdSnapshot: string;
  ownerUpiNameSnapshot: string;
  upiIntentUri: string;
  status: TenantUpiPaymentStatus;
  verificationProvider: string;
  acquirerReference?: string;
  failureReason?: string;
  verifiedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const TenantUpiPaymentSchema = new Schema<ITenantUpiPayment>(
  {
    tenantId: { type: Schema.Types.ObjectId, ref: 'ResidentProfile', required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', index: true },
    propertyId: { type: Schema.Types.ObjectId, ref: 'PGProperty', required: true, index: true },
    bookingId: { type: Schema.Types.ObjectId, ref: 'RentRecord', required: true, index: true },
    rentPeriod: { type: String, required: true, trim: true },
    planType: { type: String, enum: ['monthly', 'quarterly', 'yearly'], default: 'monthly' },
    amount: { type: Number, required: true, min: 1 },
    currency: { type: String, required: true, default: 'INR' },
    transactionReference: { type: String, required: true, unique: true, trim: true },
    paymentMethod: { type: String, enum: ['UPI_INTENT'], required: true, default: 'UPI_INTENT' },
    ownerUpiIdSnapshot: { type: String, required: true, trim: true, lowercase: true },
    ownerUpiNameSnapshot: { type: String, required: true, trim: true },
    upiIntentUri: { type: String, required: true },
    status: {
      type: String,
      enum: ['PENDING', 'PAID', 'FAILED', 'CANCELLED', 'EXPIRED'],
      required: true,
      default: 'PENDING',
      index: true,
    },
    verificationProvider: { type: String, default: 'UNINTEGRATED' },
    acquirerReference: { type: String, trim: true },
    failureReason: { type: String },
    verifiedAt: { type: Date },
  },
  { timestamps: true }
);

// Prevent duplicate PAID records for the same tenant, booking, and rent period
TenantUpiPaymentSchema.index(
  { tenantId: 1, bookingId: 1, rentPeriod: 1 },
  { unique: true, partialFilterExpression: { status: 'PAID' } }
);
TenantUpiPaymentSchema.index({ tenantId: 1, bookingId: 1, rentPeriod: 1, status: 1 });
TenantUpiPaymentSchema.index({ ownerId: 1, organizationId: 1, status: 1, createdAt: -1 });

if (process.env.NODE_ENV !== 'production') {
  if (mongoose.models.TenantUpiPayment) delete mongoose.models.TenantUpiPayment;
  if ((mongoose as any).modelSchemas?.TenantUpiPayment) {
    delete (mongoose as any).modelSchemas.TenantUpiPayment;
  }
}

export const TenantUpiPayment =
  mongoose.models.TenantUpiPayment ||
  mongoose.model<ITenantUpiPayment>('TenantUpiPayment', TenantUpiPaymentSchema);
