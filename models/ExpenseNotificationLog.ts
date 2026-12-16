import mongoose, { Schema, Document } from 'mongoose';

export type ExpenseNotificationType =
  | 'SALARY_UPCOMING'
  | 'BILL_UPCOMING'
  | 'DUE_TODAY'
  | 'OVERDUE'
  | 'RECURRING_GENERATED'
  | 'VARIABLE_BILL_REMINDER'
  | 'PARTIAL_BALANCE'
  | 'MONTH_END_SUMMARY';

export interface IExpenseNotificationLog extends Document {
  organizationId?: mongoose.Types.ObjectId;
  ownerId: mongoose.Types.ObjectId;
  propertyId?: mongoose.Types.ObjectId;
  expenseId?: mongoose.Types.ObjectId;
  recurringExpenseId?: mongoose.Types.ObjectId;
  notificationType: ExpenseNotificationType;
  referenceKey: string;
  monthKey: string;
  title: string;
  message: string;
  channel: 'IN_APP' | 'EMAIL' | 'PUSH';
  sentAt: Date;
  createdAt: Date;
}

const ExpenseNotificationLogSchema = new Schema<IExpenseNotificationLog>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', index: true },
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    propertyId: { type: Schema.Types.ObjectId, ref: 'PGProperty', index: true },
    expenseId: { type: Schema.Types.ObjectId, ref: 'Expense' },
    recurringExpenseId: { type: Schema.Types.ObjectId, ref: 'RecurringExpense' },
    notificationType: {
      type: String,
      enum: [
        'SALARY_UPCOMING',
        'BILL_UPCOMING',
        'DUE_TODAY',
        'OVERDUE',
        'RECURRING_GENERATED',
        'VARIABLE_BILL_REMINDER',
        'PARTIAL_BALANCE',
        'MONTH_END_SUMMARY',
      ],
      required: true,
    },
    referenceKey: { type: String, required: true, unique: true },
    monthKey: { type: String, required: true, index: true },
    title: { type: String, required: true },
    message: { type: String, required: true },
    channel: { type: String, enum: ['IN_APP', 'EMAIL', 'PUSH'], default: 'IN_APP' },
    sentAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

export const ExpenseNotificationLog =
  mongoose.models.ExpenseNotificationLog ||
  mongoose.model<IExpenseNotificationLog>('ExpenseNotificationLog', ExpenseNotificationLogSchema);
