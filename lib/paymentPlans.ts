export interface PaymentPlanOption {
  planType: 'monthly' | 'quarterly' | 'yearly';
  durationMonths: number;
  monthlyRent: number;
  subtotal: number;
  discountPercent: number;
  discountAmount: number;
  electricityAmount: number;
  totalPayable: number;
  periodStart: string;
  periodEnd: string;
  label: string;
  isRecommended?: boolean;
}

// Utility to calculate period strings e.g. from "2026-11" for 6 months -> "2026-11" to "2027-04"
export function calculatePeriod(startMonthStr: string, durationMonths: number): { start: string; end: string } {
  const [yearStr, monthStr] = startMonthStr.split('-');
  const year = parseInt(yearStr, 10);
  const month = parseInt(monthStr, 10);

  let endMonth = month + durationMonths - 1;
  let endYear = year;
  while (endMonth > 12) {
    endMonth -= 12;
    endYear += 1;
  }

  const format = (y: number, m: number) => `${y}-${String(m).padStart(2, '0')}`;
  return {
    start: format(year, month),
    end: format(endYear, endMonth),
  };
}

export function computeResidentPlanCharges({
  monthlyRent,
  planType = 'monthly',
  appSettings,
  startMonth,
}: {
  monthlyRent: number;
  planType?: string;
  appSettings?: any;
  startMonth: string;
}) {
  const normalizedPlan: 'monthly' | 'quarterly' | 'yearly' =
    planType === 'yearly' ? 'yearly' : planType === 'quarterly' ? 'quarterly' : 'monthly';
  const durationMonths = normalizedPlan === 'yearly' ? 12 : normalizedPlan === 'quarterly' ? 6 : 1;
  const period = calculatePeriod(startMonth, durationMonths);

  const subtotal = (monthlyRent || 0) * durationMonths;
  const discountsAllowed = appSettings?.planDiscounts?.enablePlanDiscounts === true;
  const discountPercent = discountsAllowed
    ? (normalizedPlan === 'yearly'
        ? appSettings?.planDiscounts?.yearlyDiscountPercent || 0
        : normalizedPlan === 'quarterly'
        ? appSettings?.planDiscounts?.quarterlyDiscountPercent || 0
        : appSettings?.planDiscounts?.monthlyDiscountPercent || 0)
    : 0;
  const discountAmount = Math.round((subtotal * discountPercent) / 100);
  const netRentPayable = Math.max(0, subtotal - discountAmount);

  return {
    planType: normalizedPlan,
    durationMonths,
    subtotal,
    discountPercent,
    discountAmount,
    netRentPayable,
    periodStart: period.start,
    periodEnd: period.end,
  };
}
