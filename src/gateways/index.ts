import type { GatewayAdapter } from '../adapter.js';
import { mtn } from './mtn.js';
import { pawapay } from './pawapay.js';
import { createStripe } from './stripe.js';
import { createTranzak } from './tranzak.js';

export interface GatewaySettings {
  /** Sent as authKey in Tranzak webhooks. */
  tranzakAuthKey?: string | undefined;
  /** Signs Stripe webhooks. */
  stripeWebhookSecret?: string | undefined;
}

export function createGateways(settings: GatewaySettings = {}): GatewayAdapter[] {
  return [pawapay, createTranzak(settings.tranzakAuthKey), mtn, createStripe(settings.stripeWebhookSecret)];
}
