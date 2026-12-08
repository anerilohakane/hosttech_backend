import { connectDB } from '@/lib/db';
import { TokenPayload } from '@/lib/auth';
import { assertResidentOwnership } from '@/lib/ownerScope';
import { TenantUpiPayment } from '@/models/TenantUpiPayment';
import { RentRecord } from '@/models/RentRecord';
import { PaymentReceipt } from '@/models/PaymentReceipt';
import { PaymentSubmission } from '@/models/PaymentSubmission';
import { ResidentProfile } from '@/models/ResidentProfile';
import { AppSettings } from '@/models/AppSettings';
import { createInAppNotification } from '@/lib/notifications';
import { PaymentHttpError } from '@/services/razorpayPaymentService';

export interface UpiVerificationQuery {
  transactionReference: string;
  amount: number;
  ownerUpiId: string;
  createdAt: Date;
}

export interface UpiVerificationResult {
  providerName: string;
  verified: boolean;
  status: 'PENDING' | 'PAID' | 'FAILED';
  acquirerReference?: string;
  verifiedAt?: Date;
  failureReason?: string;
}

/**
 * Trusted bank/acquirer verification contract.
 * Replace or register a concrete acquiring-bank / PSP status API provider here
 * (e.g., ICICI / HDFC / Axis / Setu / NPCI Reconciliation API).
 */
export interface UpiAcquirerVerificationProvider {
  readonly providerName: string;
  verifyTransaction(query: UpiVerificationQuery): Promise<UpiVerificationResult>;
}

/**
 * Default provider when no bank/acquirer verification API is integrated.
 * Always keeps status PENDING — never trusts client callbacks or app return events.
 */
export class UnintegratedUpiVerificationProvider implements UpiAcquirerVerificationProvider {
  readonly providerName = 'UNINTEGRATED';

  async verifyTransaction(_query: UpiVerificationQuery): Promise<UpiVerificationResult> {
    return {
      providerName: this.providerName,
      verified: false,
      status: 'PENDING',
      failureReason:
        'Trusted bank/acquirer UPI verification API is not yet integrated. Payment remains PENDING.',
    };
  }
}

let activeProvider: UpiAcquirerVerificationProvider = new UnintegratedUpiVerificationProvider();

export function setUpiVerificationProvider(provider: UpiAcquirerVerificationProvider) {
  activeProvider = provider;
}

export function getUpiVerificationProvider(): UpiAcquirerVerificationProvider {
  return activeProvider;
}

/**
 * Verifies a PENDING TenantUpiPayment exclusively against the trusted backend verification provider.
 * Never marks PAID from frontend callbacks, app opening/closing, or screenshot uploads alone.
 */
export async function verifyTenantUpiPaymentStatus({
  user,
  transactionReference,
}: {
  user: TokenPayload;
  transactionReference: string;
}) {
  await connectDB();

  const payment = await TenantUpiPayment.findOne({ transactionReference: transactionReference.trim() });
  if (!payment) {
    throw new PaymentHttpError('UPI payment transaction not found.', 404);
  }

  await assertResidentOwnership(user, payment.tenantId);

  if (payment.status === 'PAID') {
    return {
      verified: true,
      verificationSupported: true,
      status: payment.status,
      providerName: payment.verificationProvider,
      verifiedAt: payment.verifiedAt,
      payment,
    };
  }

  const provider = getUpiVerificationProvider();
  const result = await provider.verifyTransaction({
    transactionReference: payment.transactionReference,
    amount: payment.amount,
    ownerUpiId: payment.ownerUpiIdSnapshot,
    createdAt: payment.createdAt,
  });

  if (result.verified && result.status === 'PAID') {
    const claimed = await TenantUpiPayment.findOneAndUpdate(
      { _id: payment._id, status: { $in: ['PENDING', 'FAILED'] } },
      {
        $set: {
          status: 'PAID',
          verificationProvider: result.providerName,
          acquirerReference: result.acquirerReference,
          verifiedAt: result.verifiedAt || new Date(),
        },
      },
      { new: true }
    );

    if (claimed) {
      const rentRecord = await RentRecord.findById(claimed.bookingId);
      if (rentRecord) {
        rentRecord.amountPaid = Number(rentRecord.amountPaid || 0) + Number(claimed.amount);
        rentRecord.outstandingAmount = Math.max(
          0,
          Number(rentRecord.totalPayable || 0) - rentRecord.amountPaid
        );
        rentRecord.status = rentRecord.outstandingAmount === 0 ? 'Paid' : 'Partially Paid';
        await rentRecord.save();

        const submission = await PaymentSubmission.create({
          residentId: claimed.tenantId,
          rentRecordId: rentRecord._id,
          rentMonth: rentRecord.rentMonth,
          planType: claimed.planType,
          periodCovered: claimed.rentPeriod,
          amount: claimed.amount,
          paymentMethod: 'UPI',
          paymentDate: claimed.verifiedAt || new Date(),
          transactionId: result.acquirerReference || claimed.transactionReference,
          remarks: `Verified UPI Intent (${result.providerName})`,
          status: 'Approved',
          verifiedBy: claimed.ownerId,
          verifiedAt: claimed.verifiedAt || new Date(),
        });

        const settings = await AppSettings.findOne(
          claimed.organizationId ? { organizationId: claimed.organizationId } : {}
        );
        const prefix = settings?.receiptPrefix || 'REC';
        const receiptNumber = `${prefix}-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;

        await PaymentReceipt.create({
          receiptNumber,
          propertyId: rentRecord.propertyId,
          residentId: claimed.tenantId,
          rentRecordId: rentRecord._id,
          paymentSubmissionId: submission._id,
          rentMonth: rentRecord.rentMonth,
          planType: claimed.planType,
          periodCovered: claimed.rentPeriod,
          amount: claimed.amount,
          paymentMethod: 'UPI',
          paymentDate: claimed.verifiedAt || new Date(),
          transactionReference: result.acquirerReference || claimed.transactionReference,
          remainingBalance: rentRecord.outstandingAmount,
          receivedBy: claimed.ownerId,
          notes: `UPI Intent Ref ${claimed.transactionReference}`,
        });

        const resident = await ResidentProfile.findById(claimed.tenantId);
        if (resident) {
          resident.lastPaymentDate = claimed.verifiedAt || new Date();
          resident.lastPaymentAmount = claimed.amount;
          await resident.save();

          await createInAppNotification({
            recipientId: resident.userId,
            title: 'UPI Payment Confirmed',
            message: `Your UPI payment of ₹${claimed.amount.toLocaleString('en-IN')} (${claimed.rentPeriod}) is verified. Receipt ${receiptNumber} issued.`,
            type: 'Payment',
            referenceId: claimed._id.toString(),
          });
        }
      }
      return {
        verified: true,
        verificationSupported: true,
        status: 'PAID',
        providerName: result.providerName,
        verifiedAt: claimed.verifiedAt,
        payment: claimed,
      };
    }
  } else if (result.status === 'FAILED') {
    await TenantUpiPayment.findOneAndUpdate(
      { _id: payment._id, status: 'PENDING' },
      {
        $set: {
          status: 'FAILED',
          verificationProvider: result.providerName,
          failureReason: result.failureReason || 'Bank reported UPI transaction failed.',
        },
      }
    );
  }

  return {
    verified: false,
    verificationSupported: provider.providerName !== 'UNINTEGRATED',
    status: 'PENDING',
    providerName: result.providerName,
    message:
      result.failureReason ||
      'Payment remains PENDING until confirmed by a trusted bank/acquirer verification service.',
    payment,
  };
}
