import mongoose, { Schema, Document } from 'mongoose';

export interface IPaymentReceipt extends Document {
  receiptNumber: string;
  propertyId: mongoose.Types.ObjectId;
  residentId: mongoose.Types.ObjectId;
  rentRecordId: mongoose.Types.ObjectId;
  paymentSubmissionId?: mongoose.Types.ObjectId;
  rentMonth: string;
  planType?: 'monthly' | 'quarterly' | 'yearly';
  planDurationMonths?: number;
  periodCovered?: string;
  amount: number;
  paymentMethod: 'UPI' | 'Bank Transfer' | 'Cash' | 'Razorpay';
  paymentDate: Date;
  transactionReference?: string;
  razorpayOrderId?: string;
  razorpayPaymentId?: string;
  remainingBalance: number;
  receivedBy: mongoose.Types.ObjectId;
  notes?: string;
  createdAt: Date;
  updatedAt: Date;
}

const PaymentReceiptSchema = new Schema<IPaymentReceipt>(
  {
    receiptNumber: { type: String, required: true, unique: true, index: true },
    propertyId: { type: Schema.Types.ObjectId, ref: 'PGProperty', required: true },
    residentId: { type: Schema.Types.ObjectId, ref: 'ResidentProfile', required: true, index: true },
    rentRecordId: { type: Schema.Types.ObjectId, ref: 'RentRecord', required: true },
    paymentSubmissionId: { type: Schema.Types.ObjectId, ref: 'PaymentSubmission' },
    rentMonth: { type: String, required: true },
    planType: { type: String, enum: ['monthly', 'quarterly', 'yearly'], default: 'monthly' },
    planDurationMonths: { type: Number, default: 1 },
    periodCovered: { type: String },
    amount: { type: Number, required: true },
    paymentMethod: { type: String, enum: ['UPI', 'Bank Transfer', 'Cash', 'Razorpay'], default: 'UPI' },
    paymentDate: { type: Date, required: true },
    transactionReference: { type: String, default: '' },
    razorpayOrderId: { type: String, trim: true },
    razorpayPaymentId: { type: String, trim: true },
    remainingBalance: { type: Number, required: true },
    receivedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    notes: { type: String, default: '' },
  },
  { timestamps: true }
);

if (process.env.NODE_ENV !== 'production') {
  if (mongoose.models.PaymentReceipt) delete mongoose.models.PaymentReceipt;
  if ((mongoose as any).modelSchemas?.PaymentReceipt) delete (mongoose as any).modelSchemas.PaymentReceipt;
}

export const PaymentReceipt =
  mongoose.models.PaymentReceipt || mongoose.model<IPaymentReceipt>('PaymentReceipt', PaymentReceiptSchema);

