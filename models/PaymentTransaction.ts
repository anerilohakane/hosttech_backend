import mongoose, { Schema, Document } from 'mongoose';

export type PaymentTransactionStatus =
  | 'CREATED'
  | 'PENDING'
  | 'AUTHORIZED'
  | 'SUCCESS'
  | 'FAILED'
  | 'REFUNDED';

export type PaymentPurpose =
  | 'MONTHLY_RENT'
  | 'QUARTERLY_RENT'
  | 'YEARLY_RENT'
  | 'SECURITY_DEPOSIT'
  | 'RENT_AND_DEPOSIT'
  | 'SUBSCRIPTION'
  | 'OTHER';

export interface IPaymentTransaction extends Document {
  residentId?: mongoose.Types.ObjectId;
  userId?: mongoose.Types.ObjectId;
  organizationId?: mongoose.Types.ObjectId;
  pgOwnerId?: mongoose.Types.ObjectId;
  propertyId?: mongoose.Types.ObjectId;
  rentRecordId?: mongoose.Types.ObjectId;
  securityDepositId?: mongoose.Types.ObjectId;
  pendingRegistrationId?: mongoose.Types.ObjectId;
  razorpayOrderId: string;
  razorpayPaymentId?: string;
  razorpaySignature?: string;
  receiptNumberRef: string;
  amount: number; // INR Rupees
  amountInPaise: number;
  currency: string;
  paymentPurpose: PaymentPurpose;
  planType?: 'monthly' | 'quarterly' | 'yearly';
  planDurationMonths?: number;
  periodCovered?: string;
  description?: string;
  status: PaymentTransactionStatus;
  paymentMethod?: string;
  signatureVerified: boolean;
  signatureVerifiedAt?: Date;
  webhookProcessed: boolean;
  lastWebhookEvent?: string;
  lastWebhookAt?: Date;
  processedWebhookEventIds: string[];
  paymentReceiptId?: mongoose.Types.ObjectId;
  paymentSubmissionId?: mongoose.Types.ObjectId;
  paidAt?: Date;
  failedAt?: Date;
  refundedAt?: Date;
  refundId?: string;
  refundAmount?: number;
  failureCode?: string;
  failureReason?: string;
  settlementMetadata?: {
    mode: 'DIRECT_PLATFORM' | 'SPLIT_ROUTE_READY';
    pgOwnerId?: mongoose.Types.ObjectId;
    linkedAccountId?: string;
    transferStatus?: string;
  };
  gatewaySnapshot?: Record<string, any>;
  createdAt: Date;
  updatedAt: Date;
}

const PaymentTransactionSchema = new Schema<IPaymentTransaction>(
  {
    residentId: { type: Schema.Types.ObjectId, ref: 'ResidentProfile', index: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', index: true },
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', index: true },
    pgOwnerId: { type: Schema.Types.ObjectId, ref: 'User', index: true },
    propertyId: { type: Schema.Types.ObjectId, ref: 'PGProperty', index: true },
    rentRecordId: { type: Schema.Types.ObjectId, ref: 'RentRecord', index: true },
    securityDepositId: { type: Schema.Types.ObjectId, ref: 'SecurityDeposit' },
    pendingRegistrationId: { type: Schema.Types.ObjectId, ref: 'PendingPgRegistration' },
    razorpayOrderId: { type: String, required: true, unique: true, index: true },
    razorpayPaymentId: { type: String, unique: true, sparse: true },
    razorpaySignature: { type: String },
    receiptNumberRef: { type: String, required: true, unique: true },
    amount: { type: Number, required: true, min: 1 },
    amountInPaise: { type: Number, required: true, min: 100 },
    currency: { type: String, required: true, default: 'INR' },
    paymentPurpose: {
      type: String,
      enum: ['MONTHLY_RENT', 'QUARTERLY_RENT', 'YEARLY_RENT', 'SECURITY_DEPOSIT', 'RENT_AND_DEPOSIT', 'SUBSCRIPTION', 'OTHER'],
      required: true,
      default: 'MONTHLY_RENT',
    },
    planType: { type: String, enum: ['monthly', 'quarterly', 'yearly'], default: 'monthly' },
    planDurationMonths: { type: Number, default: 1 },
    periodCovered: { type: String },
    description: { type: String, default: '' },
    status: {
      type: String,
      enum: ['CREATED', 'PENDING', 'AUTHORIZED', 'SUCCESS', 'FAILED', 'REFUNDED'],
      required: true,
      default: 'CREATED',
      index: true,
    },
    paymentMethod: { type: String },
    signatureVerified: { type: Boolean, default: false },
    signatureVerifiedAt: { type: Date },
    webhookProcessed: { type: Boolean, default: false },
    lastWebhookEvent: { type: String },
    lastWebhookAt: { type: Date },
    processedWebhookEventIds: [{ type: String }],
    paymentReceiptId: { type: Schema.Types.ObjectId, ref: 'PaymentReceipt' },
    paymentSubmissionId: { type: Schema.Types.ObjectId, ref: 'PaymentSubmission' },
    paidAt: { type: Date },
    failedAt: { type: Date },
    refundedAt: { type: Date },
    refundId: { type: String },
    refundAmount: { type: Number },
    failureCode: { type: String },
    failureReason: { type: String },
    settlementMetadata: {
      mode: {
        type: String,
        enum: ['DIRECT_PLATFORM', 'SPLIT_ROUTE_READY'],
        default: 'DIRECT_PLATFORM',
      },
      pgOwnerId: { type: Schema.Types.ObjectId, ref: 'User' },
      linkedAccountId: { type: String },
      transferStatus: { type: String },
    },
    gatewaySnapshot: { type: Schema.Types.Mixed },
  },
  { timestamps: true }
);

PaymentTransactionSchema.index({ residentId: 1, createdAt: -1 });
PaymentTransactionSchema.index({ organizationId: 1, pgOwnerId: 1, status: 1, createdAt: -1 });
PaymentTransactionSchema.index({ rentRecordId: 1, status: 1 });
PaymentTransactionSchema.index({ processedWebhookEventIds: 1 });

if (process.env.NODE_ENV !== 'production') {
  if (mongoose.models.PaymentTransaction) delete mongoose.models.PaymentTransaction;
  if ((mongoose as any).modelSchemas?.PaymentTransaction) {
    delete (mongoose as any).modelSchemas.PaymentTransaction;
  }
}

export const PaymentTransaction =
  mongoose.models.PaymentTransaction ||
  mongoose.model<IPaymentTransaction>('PaymentTransaction', PaymentTransactionSchema);
