import type Stripe from 'stripe';
import { User, Subscription, SubscriptionStatus, SubscriptionPlan, Notification, NotificationType } from '../models';
import { stripeService } from './stripeService';
import { emailService } from './emailService';
import { NotFoundError, BadRequestError } from '../middleware/errorHandler';
import logger from '../utils/logger';

/**
 * Member self-service cancellation, kept in step across Stripe and our DB:
 *  - Active plan billed in Stripe: Stripe stops renewing it (cancel_at_period_end).
 *    Our row stays ACTIVE with cancelledAt set, so the member keeps access and
 *    credits until renewalDate; Stripe's customer.subscription.deleted webhook
 *    then marks it CANCELLED. (The updated webhook keeps cancelledAt in sync.)
 *  - Past-due plan: cancelled in Stripe now, so the failed payment isn't retried.
 *  - Plan with no Stripe subscription (comped / granted): nothing is billed, so it ends now.
 * The VIP / Deal Access Pass is a one-time payment and has nothing to cancel.
 */

const fmt = (d: Date | null | undefined) =>
  d ? d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : null;

/** Newer Stripe API versions keep the period end on the subscription item. */
function periodEnd(sub: Stripe.Subscription): Date | null {
  const s: any = sub;
  const ts = s.current_period_end ?? s.items?.data?.[0]?.current_period_end ?? s.cancel_at;
  return typeof ts === 'number' ? new Date(ts * 1000) : null;
}

async function retrieve(subId: string): Promise<Stripe.Subscription | null> {
  const stripe = stripeService.getStripe();
  if (!stripe) throw new BadRequestError('Billing is temporarily unavailable. Please try again shortly.');
  try {
    return await stripe.subscriptions.retrieve(subId);
  } catch (err: any) {
    if (err?.code === 'resource_missing') return null;
    throw err;
  }
}

async function confirm(user: any, title: string, html: string, message: string) {
  await Notification.create({ userId: user.id, type: NotificationType.PAYMENT, title, message } as any)
    .catch((e: Error) => logger.warn('Cancel notification failed', { error: e.message }));
  emailService.sendEmail({ to: user.email, subject: `${title} - Domilea`, html })
    .catch((e: Error) => logger.warn('Cancel email failed', { error: e.message }));
}

export interface CancelResult {
  message: string;
  endsAt: string | null; // access continues until this date (null = ended now)
  subscription?: any;
}

export async function cancelMemberSubscription(userId: string): Promise<CancelResult> {
  const [user, subscription]: any[] = await Promise.all([
    User.findByPk(userId),
    Subscription.findOne({ where: { userId }, order: [['updatedAt', 'DESC']] }),
  ]);
  if (!user) throw new NotFoundError('User not found');
  if (!subscription || ![SubscriptionStatus.ACTIVE, SubscriptionStatus.PAST_DUE].includes(subscription.status)) {
    throw new NotFoundError('You have no active subscription to cancel.');
  }
  if (subscription.plan === SubscriptionPlan.VIP_ACCESS) {
    throw new BadRequestError('The VIP / Deal Access Pass is a one-time payment, so there is nothing to cancel.');
  }
  if (subscription.status === SubscriptionStatus.ACTIVE && subscription.cancelledAt) {
    throw new BadRequestError(
      `Your subscription is already cancelled. You keep access until ${fmt(subscription.renewalDate) || 'the end of your billing period'}.`
    );
  }

  const planName = String(subscription.plan).replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
  let endsAt: Date | null = null;

  const stripeSub = subscription.stripeSubId ? await retrieve(subscription.stripeSubId) : null;
  const liveInStripe = !!stripeSub && !['canceled', 'incomplete_expired'].includes(stripeSub.status);

  if (liveInStripe && subscription.status === SubscriptionStatus.ACTIVE && stripeSub!.status !== 'past_due' && stripeSub!.status !== 'unpaid') {
    if (!stripeSub!.cancel_at_period_end) {
      const ok = await stripeService.cancelSubscription(stripeSub!.id, false);
      if (!ok) throw new BadRequestError('We could not cancel your subscription right now. Please try again or contact info@domilea.com.');
    }
    endsAt = periodEnd(stripeSub!) || subscription.renewalDate || null;
    await subscription.update({ cancelledAt: new Date(), ...(endsAt ? { renewalDate: endsAt } : {}) });
  } else {
    // Past due, already gone from Stripe, or never billed through Stripe: end it now.
    if (liveInStripe) {
      const ok = await stripeService.cancelSubscription(stripeSub!.id, true);
      if (!ok) throw new BadRequestError('We could not cancel your subscription right now. Please try again or contact info@domilea.com.');
    }
    await subscription.update({ status: SubscriptionStatus.CANCELLED, cancelledAt: new Date() });
  }

  logger.info('Member cancelled subscription', {
    userId, plan: subscription.plan, stripeSubId: subscription.stripeSubId, endsAt: endsAt?.toISOString() || 'now',
  });

  const when = fmt(endsAt);
  const message = when
    ? `Your ${planName} plan is cancelled and won't renew. You keep your access and credits until ${when}.`
    : `Your ${planName} plan is cancelled. You won't be charged again.`;
  await confirm(user, 'Subscription Cancelled', `
    <h2>Your subscription is cancelled</h2>
    <p>Hi ${String(user.name || '').replace(/[<>&"]/g, '')},</p>
    <p>${message}</p>
    <p>You can subscribe again any time from the Subscription page in your account.</p>`, message);

  return { message, endsAt: endsAt ? endsAt.toISOString() : null, subscription };
}

// ---------------- DataQ ($19.99 standalone CarrierPulse + DataQs) ----------------

export async function getDataqSubscription(userId: string) {
  const user: any = await User.findByPk(userId);
  if (!user?.carrierPulseStripeSubId) return { active: !!user?.carrierPulseAccess, billed: false, cancelAtPeriodEnd: false, endsAt: null };
  const sub = await retrieve(user.carrierPulseStripeSubId);
  const live = !!sub && !['canceled', 'incomplete_expired'].includes(sub.status);
  return {
    active: !!user.carrierPulseAccess,
    billed: live,
    cancelAtPeriodEnd: live ? !!sub!.cancel_at_period_end : false,
    endsAt: live ? periodEnd(sub!)?.toISOString() || null : null,
  };
}

export async function cancelDataqSubscription(userId: string): Promise<CancelResult> {
  const user: any = await User.findByPk(userId);
  if (!user?.carrierPulseStripeSubId) throw new NotFoundError('You have no DataQ subscription to cancel.');
  const sub = await retrieve(user.carrierPulseStripeSubId);
  if (!sub || ['canceled', 'incomplete_expired'].includes(sub.status)) {
    // Already gone in Stripe; the deleted webhook may have been missed.
    await user.update({ carrierPulseAccess: false, carrierPulseStripeSubId: null });
    return { message: 'Your DataQ subscription is cancelled.', endsAt: null };
  }
  const endsAt = periodEnd(sub);
  if (sub.cancel_at_period_end) {
    throw new BadRequestError(`DataQ is already cancelled. You keep access until ${fmt(endsAt) || 'the end of your billing period'}.`);
  }
  const pastDue = sub.status === 'past_due' || sub.status === 'unpaid';
  const ok = await stripeService.cancelSubscription(sub.id, pastDue);
  if (!ok) throw new BadRequestError('We could not cancel DataQ right now. Please try again or contact info@domilea.com.');
  if (pastDue) await user.update({ carrierPulseAccess: false, carrierPulseStripeSubId: null });

  logger.info('Member cancelled DataQ', { userId, stripeSubId: sub.id, endsAt: pastDue ? 'now' : endsAt?.toISOString() });
  const when = pastDue ? null : fmt(endsAt);
  const message = when
    ? `Your DataQ subscription is cancelled and won't renew. You keep access until ${when}.`
    : 'Your DataQ subscription is cancelled. You won\'t be charged again.';
  await confirm(user, 'DataQ Cancelled', `
    <h2>Your DataQ subscription is cancelled</h2>
    <p>Hi ${String(user.name || '').replace(/[<>&"]/g, '')},</p>
    <p>${message}</p>`, message);
  return { message, endsAt: when && endsAt ? endsAt.toISOString() : null };
}

// ---------------- Undo (keep my plan) ----------------
// Only a cancellation still waiting for its period end can be undone: Stripe
// simply resumes renewing it on the same card and date. A plan that already
// ended needs a new checkout.

export async function resumeMemberSubscription(userId: string): Promise<CancelResult> {
  const subscription: any = await Subscription.findOne({ where: { userId }, order: [['updatedAt', 'DESC']] });
  if (!subscription || subscription.status !== SubscriptionStatus.ACTIVE || !subscription.cancelledAt) {
    throw new BadRequestError('There is no cancelled plan to restore. To start a new plan, choose one below.');
  }
  const sub = subscription.stripeSubId ? await retrieve(subscription.stripeSubId) : null;
  if (!sub || !['active', 'trialing'].includes(sub.status)) {
    throw new BadRequestError('This plan has already ended, so it can\'t be restored. Choose a plan below to subscribe again.');
  }
  if (sub.cancel_at_period_end && !(await stripeService.reactivateSubscription(sub.id))) {
    throw new BadRequestError('We could not restore your plan right now. Please try again or contact info@domilea.com.');
  }
  const renews = periodEnd(sub) || subscription.renewalDate || null;
  await subscription.update({ cancelledAt: null, ...(renews ? { renewalDate: renews } : {}) });
  logger.info('Member restored subscription', { userId, plan: subscription.plan, stripeSubId: sub.id });

  const planName = String(subscription.plan).replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
  const message = `Your ${planName} plan is back on. It renews on ${fmt(renews) || 'your next billing date'}.`;
  await Notification.create({ userId, type: NotificationType.PAYMENT, title: 'Subscription Restored', message } as any)
    .catch((e: Error) => logger.warn('Resume notification failed', { error: e.message }));
  return { message, endsAt: null, subscription };
}

export async function resumeDataqSubscription(userId: string): Promise<CancelResult> {
  const user: any = await User.findByPk(userId);
  const sub = user?.carrierPulseStripeSubId ? await retrieve(user.carrierPulseStripeSubId) : null;
  if (!sub || !['active', 'trialing'].includes(sub.status) || !sub.cancel_at_period_end) {
    throw new BadRequestError('There is no cancelled DataQ subscription to restore.');
  }
  if (!(await stripeService.reactivateSubscription(sub.id))) {
    throw new BadRequestError('We could not restore DataQ right now. Please try again or contact info@domilea.com.');
  }
  logger.info('Member restored DataQ', { userId, stripeSubId: sub.id });
  const message = `DataQ is back on. It renews on ${fmt(periodEnd(sub)) || 'your next billing date'}.`;
  await Notification.create({ userId, type: NotificationType.PAYMENT, title: 'DataQ Restored', message } as any)
    .catch((e: Error) => logger.warn('Resume notification failed', { error: e.message }));
  return { message, endsAt: null };
}
