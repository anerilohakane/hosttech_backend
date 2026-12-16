import mongoose, { Schema, Document } from 'mongoose';

export type ExpensePaymentStatus = 'Paid' | 'Pending' | 'Partially Paid';
export type ExpenseSection = 'staff_salary' | 'service_provider' | 'utility_bill' | 'other';

export interface ISalaryAdjustment {
  salaryType: 'Monthly' | 'Daily' | 'Custom';
  daysWorked?: number;
  ratePerUnit?: number;
  baseAmount: number;
  bonusAmount: number;
  advanceDeduction: number;
  otherDeductions: number;
  adjustmentReason?: string;
}

export interface IExpenseAttachment {
  originalFileName: string;
  filePath: string;
  cloudinaryUrl?: string;
  cloudinaryPublicId?: string;
  mimeType: string;
  fileSize: number;
  uploadedAt: Date;
  uploadedBy?: mongoose.Types.ObjectId;
}

export interface IExpense extends Document {
  organizationId?: mongoose.Types.ObjectId;
  ownerId: mongoose.Types.ObjectId;
  propertyId: mongoose.Types.ObjectId;
  categoryId: mongoose.Types.ObjectId;
  categoryNameSnapshot: string;
  expenseSection: ExpenseSection;
  title: string;
  description: string;
  amount: number;
  amountPaid: number;
  remainingAmount: number;
  paymentStatus: ExpensePaymentStatus;
  expenseDate: Date;
  dueDate?: Date;
  billDate?: Date;
  billingPeriod?: string;
  consumerAccountNumber?: string;
  isVariableAmount: boolean;
  vendorName: string;
  invoiceNumber: string;
  isTaxRecord: boolean;
  taxAmount: number;
  notes: string;
  attachment?: IExpenseAttachment;
  recurringExpenseId?: mongoose.Types.ObjectId;
  recurringPeriodKey?: string;
  staffProfileId?: mongoose.Types.ObjectId;
  serviceProviderId?: mongoose.Types.ObjectId;
  salaryMonth?: string;
  salaryAdjustment?: ISalaryAdjustment;
  requiresConfirmation: boolean;
  confirmedAt?: Date;
  confirmedBy?: mongoose.Types.ObjectId;
  isArchived: boolean;
  archivedAt?: Date;
  archivedBy?: mongoose.Types.ObjectId;
  createdBy: mongoose.Types.ObjectId;
  createdByName: string;
  updatedBy?: mongoose.Types.ObjectId;
  updatedByName?: string;
  createdAt: Date;
  updatedAt: Date;
}

const SalaryAdjustmentSchema = new Schema<ISalaryAdjustment>(
  {
    salaryType: { type: String, enum: ['Monthly', 'Daily', 'Custom'], default: 'Monthly' },
    daysWorked: { type: Number, min: 0 },
    ratePerUnit: { type: Number, min: 0 },
    baseAmount: { type: Number, required: true, min: 0 },
    bonusAmount: { type: Number, default: 0, min: 0 },
    advanceDeduction: { type: Number, default: 0, min: 0 },
    otherDeductions: { type: Number, default: 0, min: 0 },
    adjustmentReason: { type: String, default: '', trim: true, maxlength: 300 },
  },
  { _id: false }
);

const AttachmentSchema = new Schema<IExpenseAttachment>(
  {
    originalFileName: { type: String, required: true },
    filePath: { type: String, required: true },
    cloudinaryUrl: { type: String, default: '' },
    cloudinaryPublicId: { type: String, default: '' },
    mimeType: { type: String, required: true },
    fileSize: { type: Number, required: true },
    uploadedAt: { type: Date, default: Date.now },
    uploadedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { _id: false }
);

const ExpenseSchema = new Schema<IExpense>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', index: true },
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    propertyId: { type: Schema.Types.ObjectId, ref: 'PGProperty', required: true, index: true },
    categoryId: { type: Schema.Types.ObjectId, ref: 'ExpenseCategory', required: true, index: true },
    categoryNameSnapshot: { type: String, required: true, trim: true },
    expenseSection: {
      type: String,
      enum: ['staff_salary', 'service_provider', 'utility_bill', 'other'],
      default: 'other',
      index: true,
    },
    title: { type: String, required: true, trim: true, maxlength: 160 },
    description: { type: String, default: '', trim: true, maxlength: 1000 },
    amount: { type: Number, required: true, min: 0.01 },
    amountPaid: { type: Number, required: true, default: 0, min: 0 },
    remainingAmount: { type: Number, required: true, default: 0, min: 0 },
    paymentStatus: {
      type: String,
      enum: ['Paid', 'Pending', 'Partially Paid'],
      required: true,
      default: 'Pending',
      index: true,
    },
    expenseDate: { type: Date, required: true, index: true },
    dueDate: { type: Date, index: true },
    billDate: { type: Date },
    billingPeriod: { type: String, default: undefined, trim: true, maxlength: 40 },
    consumerAccountNumber: { type: String, default: '', trim: true, maxlength: 80 },
    isVariableAmount: { type: Boolean, default: false },
    vendorName: { type: String, required: true, trim: true, maxlength: 140 },
    invoiceNumber: { type: String, default: '', trim: true, maxlength: 80 },
    isTaxRecord: { type: Boolean, default: false, index: true },
    taxAmount: { type: Number, default: 0, min: 0 },
    notes: { type: String, default: '', trim: true, maxlength: 1000 },
    attachment: { type: AttachmentSchema, default: undefined },
    recurringExpenseId: { type: Schema.Types.ObjectId, ref: 'RecurringExpense', index: true },
    recurringPeriodKey: { type: String, default: undefined },
    staffProfileId: { type: Schema.Types.ObjectId, ref: 'PGStaffProfile', index: true },
    serviceProviderId: { type: Schema.Types.ObjectId, ref: 'ServiceProvider', index: true },
    salaryMonth: { type: String, default: undefined },
    salaryAdjustment: { type: SalaryAdjustmentSchema, default: undefined },
    requiresConfirmation: { type: Boolean, default: false },
    confirmedAt: { type: Date },
    confirmedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    isArchived: { type: Boolean, default: false, index: true },
    archivedAt: { type: Date },
    archivedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    createdByName: { type: String, required: true },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    updatedByName: { type: String, default: '' },
  },
  { timestamps: true }
);

ExpenseSchema.index({ ownerId: 1, propertyId: 1, expenseDate: -1 });
ExpenseSchema.index({ ownerId: 1, expenseSection: 1, expenseDate: -1 });
ExpenseSchema.index({ propertyId: 1, paymentStatus: 1, dueDate: 1 });
ExpenseSchema.index({ serviceProviderId: 1, expenseDate: -1 });
ExpenseSchema.index(
  { recurringExpenseId: 1, recurringPeriodKey: 1 },
  {
    unique: true,
    partialFilterExpression: {
      recurringExpenseId: { $type: 'objectId' },
      recurringPeriodKey: { $type: 'string' },
    },
  }
);
ExpenseSchema.index(
  { staffProfileId: 1, salaryMonth: 1 },
  {
    unique: true,
    partialFilterExpression: {
      staffProfileId: { $type: 'objectId' },
      salaryMonth: { $type: 'string' },
      isArchived: false,
    },
  }
);

if (
  process.env.NODE_ENV !== 'production' &&
  mongoose.models.Expense &&
  !mongoose.models.Expense.schema.path('expenseSection')
) {
  delete mongoose.models.Expense;
}

export const Expense =
  mongoose.models.Expense || mongoose.model<IExpense>('Expense', ExpenseSchema);
