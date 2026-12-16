import mongoose, { Schema, Document } from 'mongoose';

export interface IExpenseSettings extends Document {
  organizationId?: mongoose.Types.ObjectId;
  ownerId: mongoose.Types.ObjectId;
  propertyId?: mongoose.Types.ObjectId; // null = owner default portfolio settings
  remindDaysBeforeSalary: number;
  remindDaysBeforeBill: number;
  notifyOnDueDate: boolean;
  notifyOnOverdue: boolean;
  notifyOnRecurring: boolean;
  sendMonthEndSummary: boolean;
  channels: {
    inApp: boolean;
    email: boolean;
    push: boolean;
  };
  updatedBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const ExpenseSettingsSchema = new Schema<IExpenseSettings>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', index: true },
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    propertyId: { type: Schema.Types.ObjectId, ref: 'PGProperty', default: null },
    remindDaysBeforeSalary: { type: Number, default: 2, min: 0, max: 15 },
    remindDaysBeforeBill: { type: Number, default: 3, min: 0, max: 15 },
    notifyOnDueDate: { type: Boolean, default: true },
    notifyOnOverdue: { type: Boolean, default: true },
    notifyOnRecurring: { type: Boolean, default: true },
    sendMonthEndSummary: { type: Boolean, default: true },
    channels: {
      inApp: { type: Boolean, default: true },
      email: { type: Boolean, default: false },
      push: { type: Boolean, default: false },
    },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

ExpenseSettingsSchema.index({ ownerId: 1, propertyId: 1 }, { unique: true });

export const ExpenseSettings =
  mongoose.models.ExpenseSettings ||
  mongoose.model<IExpenseSettings>('ExpenseSettings', ExpenseSettingsSchema);
