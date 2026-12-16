import mongoose, { Schema, Document } from 'mongoose';
import type { ExpensePaymentMethod } from './ExpensePayment';
import type { ExpenseSection } from './Expense';

export type RecurringFrequency = 'Daily' | 'Weekly' | 'Monthly' | 'Yearly' | 'Custom';
export type RecurringStatus = 'Active' | 'Paused' | 'Stopped';
export type RecurringCreationMode = 'Pending' | 'RequireConfirmation';

export interface IRecurringExpense extends Document {
  organizationId?: mongoose.Types.ObjectId;
  ownerId: mongoose.Types.ObjectId;
  propertyId: mongoose.Types.ObjectId;
  categoryId: mongoose.Types.ObjectId;
  categoryNameSnapshot: string;
  targetType: ExpenseSection;
  staffProfileId?: mongoose.Types.ObjectId;
  serviceProviderId?: mongoose.Types.ObjectId;
  title: string;
  description: string;
  amount: number;
  isVariableAmount: boolean;
  autoGenerateExpense: boolean;
  vendorName: string;
  frequency: RecurringFrequency;
  customIntervalDays?: number;
  dueDay?: number;
  startDate: Date;
  endDate?: Date;
  nextRunDate: Date;
  dueDaysAfterGeneration: number;
  reminderDaysBefore: number;
  defaultPaymentMethod: ExpensePaymentMethod;
  creationMode: RecurringCreationMode;
  status: RecurringStatus;
  lastGeneratedAt?: Date;
  lastGeneratedPeriodKey: string;
  notes: string;
  createdBy: mongoose.Types.ObjectId;
  createdByName: string;
  updatedBy?: mongoose.Types.ObjectId;
  updatedByName?: string;
  createdAt: Date;
  updatedAt: Date;
}

const RecurringExpenseSchema = new Schema<IRecurringExpense>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', index: true },
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    propertyId: { type: Schema.Types.ObjectId, ref: 'PGProperty', required: true, index: true },
    categoryId: { type: Schema.Types.ObjectId, ref: 'ExpenseCategory', required: true },
    categoryNameSnapshot: { type: String, required: true, trim: true },
    targetType: {
      type: String,
      enum: ['staff_salary', 'service_provider', 'utility_bill', 'other'],
      default: 'other',
      index: true,
    },
    staffProfileId: { type: Schema.Types.ObjectId, ref: 'PGStaffProfile', index: true },
    serviceProviderId: { type: Schema.Types.ObjectId, ref: 'ServiceProvider', index: true },
    title: { type: String, required: true, trim: true, maxlength: 160 },
    description: { type: String, default: '', trim: true, maxlength: 1000 },
    amount: { type: Number, required: true, min: 0 },
    isVariableAmount: { type: Boolean, default: false },
    autoGenerateExpense: { type: Boolean, default: true },
    vendorName: { type: String, required: true, trim: true, maxlength: 140 },
    frequency: {
      type: String,
      enum: ['Daily', 'Weekly', 'Monthly', 'Yearly', 'Custom'],
      required: true,
    },
    customIntervalDays: { type: Number, min: 1, max: 365 },
    dueDay: { type: Number, min: 1, max: 31 },
    startDate: { type: Date, required: true },
    endDate: { type: Date },
    nextRunDate: { type: Date, required: true, index: true },
    dueDaysAfterGeneration: { type: Number, default: 7, min: 0, max: 90 },
    reminderDaysBefore: { type: Number, default: 3, min: 0, max: 30 },
    defaultPaymentMethod: {
      type: String,
      enum: ['Cash', 'UPI', 'Bank Transfer', 'Card', 'Other'],
      default: 'Bank Transfer',
    },
    creationMode: {
      type: String,
      enum: ['Pending', 'RequireConfirmation'],
      default: 'Pending',
    },
    status: {
      type: String,
      enum: ['Active', 'Paused', 'Stopped'],
      default: 'Active',
      index: true,
    },
    lastGeneratedAt: { type: Date },
    lastGeneratedPeriodKey: { type: String, default: '' },
    notes: { type: String, default: '', trim: true, maxlength: 1000 },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    createdByName: { type: String, required: true },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    updatedByName: { type: String, default: '' },
  },
  { timestamps: true }
);

RecurringExpenseSchema.index({ ownerId: 1, propertyId: 1, status: 1, nextRunDate: 1 });

if (
  process.env.NODE_ENV !== 'production' &&
  mongoose.models.RecurringExpense &&
  !mongoose.models.RecurringExpense.schema.path('targetType')
) {
  delete mongoose.models.RecurringExpense;
}

export const RecurringExpense =
  mongoose.models.RecurringExpense ||
  mongoose.model<IRecurringExpense>('RecurringExpense', RecurringExpenseSchema);
