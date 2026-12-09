import { SubscriptionPlan } from '@/models/SubscriptionPlan';

export const DEFAULT_SUBSCRIPTION_PLANS = [
  {
    planId: 'test',
    name: 'Test Plan (₹1)',
    priceMonthly: 1,
    priceYearly: 1,
    maxProperties: 1,
    maxRooms: 5,
    features: ['₹1 Live Gateway Testing Plan', 'Up to 5 Rooms', '1 Property', 'Full Onboarding & Renewal Flow'],
    trialDays: 14,
    isActive: true,
  },
  {
    planId: 'starter',
    name: 'Starter Plan',
    priceMonthly: 999,
    priceYearly: 9999,
    maxProperties: 1,
    maxRooms: 15,
    features: ['Up to 15 Rooms', '1 Property', 'Online Rent Tracking', 'Resident Mobile Portal', 'Basic Reports'],
    trialDays: 14,
    isActive: true,
  },
  {
    planId: 'growth',
    name: 'Growth Plan',
    priceMonthly: 1999,
    priceYearly: 19999,
    maxProperties: 3,
    maxRooms: 50,
    features: [
      'Up to 50 Rooms',
      'Up to 3 Properties',
      'Automated Rent Reminders',
      'KYC & Document Verification',
      'Complaint Ticket System',
      'Staff Role Management',
    ],
    trialDays: 14,
    isActive: true,
  },
  {
    planId: 'pro',
    name: 'Pro Enterprise',
    priceMonthly: 3499,
    priceYearly: 34999,
    maxProperties: 10,
    maxRooms: 200,
    features: [
      'Unlimited / Up to 200 Rooms',
      'Up to 10 Properties',
      'Custom Branding & Invoicing',
      'Advance Financial Analytics',
      'Priority HostTech Support',
      'Dedicated Account Manager',
    ],
    trialDays: 14,
    isActive: true,
  },
];

export async function resolveSubscriptionPlan(planId: string) {
  const cleanPlanId = (planId || 'starter').toLowerCase().trim();
  const dbPlan = await SubscriptionPlan.findOne({ planId: cleanPlanId, isActive: true });
  if (dbPlan) return dbPlan;

  const fallback = DEFAULT_SUBSCRIPTION_PLANS.find((p) => p.planId === cleanPlanId);
  return fallback || null;
}
