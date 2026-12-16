import mongoose, { Schema, Document } from 'mongoose';

export type ExpenseCategoryScope = 'general' | 'utility_bill' | 'service_provider' | 'salary';

export interface IExpenseCategory extends Document {
  organizationId?: mongoose.Types.ObjectId;
  ownerId: mongoose.Types.ObjectId;
  name: string;
  slug: string;
  description: string;
  categoryScope: ExpenseCategoryScope;
  isDefault: boolean;
  isActive: boolean;
  createdBy: mongoose.Types.ObjectId;
  updatedBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const ExpenseCategorySchema = new Schema<IExpenseCategory>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', index: true },
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    slug: { type: String, required: true, lowercase: true, trim: true },
    description: { type: String, default: '', trim: true, maxlength: 240 },
    categoryScope: {
      type: String,
      enum: ['general', 'utility_bill', 'service_provider', 'salary'],
      default: 'general',
      index: true,
    },
    isDefault: { type: Boolean, default: false },
    isActive: { type: Boolean, default: true, index: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

ExpenseCategorySchema.index({ ownerId: 1, slug: 1 }, { unique: true });

if (
  process.env.NODE_ENV !== 'production' &&
  mongoose.models.ExpenseCategory &&
  !mongoose.models.ExpenseCategory.schema.path('categoryScope')
) {
  delete mongoose.models.ExpenseCategory;
}

export const ExpenseCategory =
  mongoose.models.ExpenseCategory ||
  mongoose.model<IExpenseCategory>('ExpenseCategory', ExpenseCategorySchema);
