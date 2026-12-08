import mongoose, { Schema, Document } from 'mongoose';

export interface IWebhookEventLog extends Document {
  eventId: string;
  eventType: string;
  razorpayOrderId?: string;
  razorpayPaymentId?: string;
  status: 'PROCESSING' | 'PROCESSED' | 'IGNORED' | 'FAILED';
  attempts: number;
  lastError?: string;
  processedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const WebhookEventLogSchema = new Schema<IWebhookEventLog>(
  {
    eventId: { type: String, required: true, unique: true, index: true },
    eventType: { type: String, required: true, index: true },
    razorpayOrderId: { type: String, index: true },
    razorpayPaymentId: { type: String, index: true },
    status: {
      type: String,
      enum: ['PROCESSING', 'PROCESSED', 'IGNORED', 'FAILED'],
      default: 'PROCESSING',
      index: true,
    },
    attempts: { type: Number, default: 1 },
    lastError: { type: String },
    processedAt: { type: Date },
  },
  { timestamps: true }
);

if (process.env.NODE_ENV !== 'production') {
  if (mongoose.models.WebhookEventLog) delete mongoose.models.WebhookEventLog;
  if ((mongoose as any).modelSchemas?.WebhookEventLog) {
    delete (mongoose as any).modelSchemas.WebhookEventLog;
  }
}

export const WebhookEventLog =
  mongoose.models.WebhookEventLog ||
  mongoose.model<IWebhookEventLog>('WebhookEventLog', WebhookEventLogSchema);
