import type { GatewayAdapter } from '../adapter.js';
import { pawapay } from './pawapay.js';

export const gateways: readonly GatewayAdapter[] = [pawapay];
