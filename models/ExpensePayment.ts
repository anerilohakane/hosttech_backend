import mongoose, { Schema, Document } from 'mongoose';
import type { ExpenseSection } from './Expense';

export type ExpensePaymentMethod = 'Cash' | 'UPI' | 'Bank Transfer' | 'Card' | 'Other';
export type ExpensePaymentRecordStatus = 'PENDING' | 'CONFIRMED' | 'FAILED' | 'REVERSED';

export interface IExpensePaymentProof {
  originalFileName: string;
  filePath: string;
  cloudinaryUrl?: string;
  cloudinaryPublicId?: string;
  mimeType: string;
  fileSize: number;
  uploadedAt: Date;
}

export interface IExpensePaymentCorrection {
  previousAmount: number;
  newAmount: number;
  previousMethod: ExpensePaymentMethod;
  newMethod: ExpensePaymentMethod;
  previousReference: string;
  newReference: string;
  reason: string;
  correctedBy: mongoose.Types.ObjectId;
  correctedByName: string;
  correctedAt: Date;
}

export interface IExpensePayment extends Document {
  organizationId?: mongoose.Types.ObjectId;
  ownerId: mongoose.Types.ObjectId;
  propertyId: mongoose.Types.ObjectId;
  expenseId: mongoose.Types.ObjectId;
  staffProfileId?: mongoose.Types.ObjectId;
  serviceProviderId?: mongoose.Types.ObjectId;
  expenseSection?: ExpenseSection;
  amount: number;
  paymentMethod: ExpensePaymentMethod;
  paymentStatus: ExpensePaymentRecordStatus;
  paymentReference: string;
  upiTransactionRef?: string;
  upiUri?: string;
  payeeUpiIdSnapshot?: string;
  proofAttachment?: IExpensePaymentProof;
  confirmedBy?: mongoose.Types.ObjectId;
  confirmedByName?: string;
  confirmedAt?: Date;
  correctionHistory: IExpensePaymentCorrection[];
  paymentDate: Date;
  notes: string;
  idempotencyKey?: string;
  recordedBy: mongoose.Types.ObjectId;
  recordedByName: string;
  createdAt: Date;
  updatedAt: Date;
}

const ProofSchema = new Schema<IExpensePaymentProof>(
  {
    originalFileName: { type: String, required: true },
    filePath: { type: String, required: true },
    cloudinaryUrl: { type: String, default: '' },
    cloudinaryPublicId: { type: String, default: '' },
    mimeType: { type: String, required: true },
    fileSize: { type: Number, required: true },
    uploadedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const CorrectionSchema = new Schema<IExpensePaymentCorrection>(
  {
    previousAmount: { type: Number, required: true },
    newAmount: { type: Number, required: true },
    previousMethod: {
      type: String,
      enum: ['Cash', 'UPI', 'Bank Transfer', 'Card', 'Other'],
      required: true,
    },
    newMethod: {
      type: String,
      enum: ['Cash', 'UPI', 'Bank Transfer', 'Card', 'Other'],
      required: true,
    },
    previousReference: { type: String, default: '' },
    newReference: { type: String, default: '' },
    reason: { type: String, required: true, trim: true, maxlength: 400 },
    correctedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    correctedByName: { type: String, required: true },
    correctedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const ExpensePaymentSchema = new Schema<IExpensePayment>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', index: true },
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    propertyId: { type: Schema.Types.ObjectId, ref: 'PGProperty', required: true, index: true },
    expenseId: { type: Schema.Types.ObjectId, ref: 'Expense', required: true, index: true },
    staffProfileId: { type: Schema.Types.ObjectId, ref: 'PGStaffProfile', index: true },
    serviceProviderId: { type: Schema.Types.ObjectId, ref: 'ServiceProvider', index: true },
    expenseSection: {
      type: String,
      enum: ['staff_salary', 'service_provider', 'utility_bill', 'other'],
      default: 'other',
      index: true,
    },
    amount: { type: Number, required: true, min: 0.01 },
    paymentMethod: {
      type: String,
      enum: ['Cash', 'UPI', 'Bank Transfer', 'Card', 'Other'],
      default: 'Cash',
    },
    paymentStatus: {
      type: String,
      enum: ['PENDING', 'CONFIRMED', 'FAILED', 'REVERSED'],
      default: 'CONFIRMED',
      index: true,
    },
    paymentReference: { type: String, default: '', trim: true, maxlength: 140 },
    upiTransactionRef: { type: String, default: undefined, trim: true, maxlength: 64 },
    upiUri: { type: String, default: '', trim: true },
    payeeUpiIdSnapshot: { type: String, default: '', trim: true },
    proofAttachment: { type: ProofSchema, default: undefined },
    confirmedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    confirmedByName: { type: String, default: '' },
    confirmedAt: { type: Date },
    correctionHistory: { type: [CorrectionSchema], default: [] },
    paymentDate: { type: Date, required: true, default: Date.now },
    notes: { type: String, default: '', trim: true, maxlength: 500 },
    idempotencyKey: { type: String, default: undefined },
    recordedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    recordedByName: { type: String, required: true },
  },
  { timestamps: true }
);

ExpensePaymentSchema.index({ expenseId: 1, paymentDate: -1, createdAt: -1 });
ExpensePaymentSchema.index({ ownerId: 1, paymentDate: -1, paymentStatus: 1 });
ExpensePaymentSchema.index(
  { expenseId: 1, idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: 'string' } },
  }
);
ExpensePaymentSchema.index(
  { upiTransactionRef: 1 },
  {
    unique: true,
    partialFilterExpression: { upiTransactionRef: { $type: 'string' } },
  }
);

if (
  process.env.NODE_ENV !== 'production' &&
  mongoose.models.ExpensePayment &&
  !mongoose.models.ExpensePayment.schema.path('paymentStatus')
) {
  delete mongoose.models.ExpensePayment;
}

export const ExpensePayment =
  mongoose.models.ExpensePayment ||
  mongoose.model<IExpensePayment>('ExpensePayment', ExpensePaymentSchema);
