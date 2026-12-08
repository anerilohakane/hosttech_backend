import { isValidUpiIdFormat, normalizeUpiId } from './upi';

export interface OnboardingBankDetails {
  accountName: string;
  bankName: string;
  accountNumber: string;
  ifscCode: string;
}

export interface NormalizedOnboardingBanking {
  bankDetails: OnboardingBankDetails;
  upiId: string;
}

const ACCOUNT_NUMBER_REGEX = /^[0-9]{9,18}$/;
const IFSC_CODE_REGEX = /^[A-Z]{4}0[A-Z0-9]{6}$/;

/**
 * Normalizes and validates PG owner bank account and optional UPI details
 * collected during PG onboarding or settings updates.
 */
export function normalizeAndValidateOnboardingBanking(
  input: {
    bankDetails?: Partial<OnboardingBankDetails>;
    accountName?: string;
    bankName?: string;
    accountNumber?: string;
    ifscCode?: string;
    upiId?: string;
  },
  options: { requireBankDetails?: boolean } = {}
): { ok: true; data: NormalizedOnboardingBanking; error?: string } | { ok: false; error: string; data?: NormalizedOnboardingBanking } {
  const accountName = String(input.bankDetails?.accountName ?? input.accountName ?? '').trim();
  const bankName = String(input.bankDetails?.bankName ?? input.bankName ?? '').trim();
  const accountNumber = String(input.bankDetails?.accountNumber ?? input.accountNumber ?? '')
    .replace(/[\s-]+/g, '')
    .trim();
  const ifscCode = String(input.bankDetails?.ifscCode ?? input.ifscCode ?? '')
    .replace(/\s+/g, '')
    .toUpperCase()
    .trim();
  const upiId = normalizeUpiId(input.upiId || '');

  const hasAnyBankField = Boolean(accountName || bankName || accountNumber || ifscCode);

  if (options.requireBankDetails || hasAnyBankField) {
    if (!accountName) {
      return { ok: false, error: 'Bank Account Holder Name is required.' };
    }
    if (!bankName) {
      return { ok: false, error: 'Bank Name is required.' };
    }
    if (!accountNumber || !ACCOUNT_NUMBER_REGEX.test(accountNumber)) {
      return { ok: false, error: 'Please enter a valid Bank Account Number (9 to 18 digits).' };
    }
    if (!ifscCode || !IFSC_CODE_REGEX.test(ifscCode)) {
      return { ok: false, error: 'Please enter a valid 11-character IFSC Code (e.g. HDFC0001234).' };
    }
  }

  if (upiId && !isValidUpiIdFormat(upiId)) {
    return {
      ok: false,
      error: 'Invalid UPI ID format. Expected format like username@bank (e.g. yourpg@okaxis).',
    };
  }

  return {
    ok: true,
    data: {
      bankDetails: {
        accountName,
        bankName,
        accountNumber,
        ifscCode,
      },
      upiId,
    },
  };
}
