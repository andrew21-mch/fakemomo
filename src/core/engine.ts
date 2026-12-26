import { after, post, safeUrl, type CallbackPolicy, type Delivery } from './delivery.js';
import { ScenarioPicker, type Scenario } from './scenarios.js';

/** Gateway-neutral states. Adapters turn these into gateway statuses. */
export type State = 'accepted' | 'processing' | 'succeeded' | 'failed' | 'cancelled';

/** What the core needs to know about a gateway. */
export interface GatewayRules {
  name: string;
  failureCodes: readonly string[];
  defaultFailure: string;
  callback: CallbackPolicy;
  callbackBody(payment: Payment): unknown;
  /** Extra headers for one callback attempt, such as a signature of the exact body. */
  callbackHeaders?(body: string): Record<string, string>;
}

export interface Payment {
  gateway: GatewayRules;
  id: string;
  amount: string;
  currency: string;
  scenario: Scenario;
  failureReason: string;
  state: State;
  createdAt: Date;
  settledAt?: Date;
  callbackUrl: string | undefined;
  /** Private to the adapter. The core never reads it. */
  data: Record<string, unknown>;
  deliveries: Delivery[];
}

export interface NewPayment {
  id: string;
  amount: string;
  currency: string;
  phone?: string | undefined;
  /** From the x-fakemomo-scenario header. */
  scenario?: Scenario | undefined;
  /** From the request. Wins over the CLI option. */
  callbackUrl?: string | undefined;
  data?: Record<string, unknown>;
}

export interface EngineOptions {
  settleMs: number;
  lateMs: number;
  /** 60 turns a 1 minute retry wait into 1 second. */
  retrySpeed: number;
  /** Callback URL per gateway name. */
  callbackUrls: Record<string, string | undefined>;
  /** Longest wait for an early callback before the API answers. */
  earlyWaitMs: number;
  /** Time between the two simultaneous callbacks and the third one. */
  duplicateGapMs: number;
  log(line: string): void;
}

export const DEFAULTS: EngineOptions = {
  settleMs: 2000,
  lateMs: 15000,
  retrySpeed: 60,
  callbackUrls: {},
  earlyWaitMs: 1000,
  duplicateGapMs: 1000,
  log: () => {},
};

export class Engine {
  readonly scenarios = new ScenarioPicker();
  readonly #options: EngineOptions;
  readonly #payments = new Map<string, Payment>();
  /** Aborted by reset(), which stops every timer and request in flight. */
  #run = new AbortController();

  constructor(options: Partial<EngineOptions> = {}) {
    this.#options = { ...DEFAULTS, ...options };
  }

  /** Replaced on every reset, so adapters can tie their own temporary data to it. */
  get run(): object {
    return this.#run;
  }

  get(gateway: string, id: string): Payment | undefined {
    return this.#payments.get(`${gateway}/${id}`);
  }

  list(): Payment[] {
    return [...this.#payments.values()];
  }

  /** Stores a payment and picks its scenario. Call start() to run it. */
  create(gateway: GatewayRules, input: NewPayment): Payment {
    const key = `${gateway.name}/${input.id}`;
    if (this.#payments.has(key)) throw new Error(`payment ${key} already exists`);
    const choice = this.scenarios.pick(input.scenario, input.phone);
    const reason = choice.failureReason;
    const payment: Payment = {
      gateway,
      id: input.id,
      amount: input.amount,
      currency: input.currency,
      scenario: choice.scenario,
      failureReason: reason && gateway.failureCodes.includes(reason) ? reason : gateway.defaultFailure,
      state: 'accepted',
      createdAt: new Date(),
      callbackUrl: input.callbackUrl ?? this.#options.callbackUrls[gateway.name],
      data: input.data ?? {},
      deliveries: [],
    };
    this.#payments.set(key, payment);
    this.#log(payment, `created, scenario ${payment.scenario}`);
    return payment;
  }

  /** Runs the scenario. Await it before answering the API request. */
  async start(payment: Payment): Promise<void> {
    const { signal } = this.#run;
    const { settleMs, lateMs, earlyWaitMs, duplicateGapMs } = this.#options;

    if (payment.scenario === 'early-callback') {
      this.#settle(payment);
      const wait = new AbortController();
      await Promise.race([
        this.#send(payment, 'callback', signal),
        new Promise<void>((resolve) => after(earlyWaitMs, wait.signal, resolve)),
      ]);
      wait.abort();
      return;
    }

    after(settleMs / 2, signal, () => {
      if (payment.state === 'accepted') payment.state = 'processing';
    });
    if (payment.scenario === 'stuck') return;

    after(settleMs, signal, () => {
      if (!this.#settle(payment)) return;
      switch (payment.scenario) {
        case 'no-callback':
          return;
        case 'late-callback':
          after(lateMs, signal, () => void this.#send(payment, 'callback', signal));
          return;
        case 'duplicate-callback':
          void this.#send(payment, 'callback', signal);
          void this.#send(payment, 'duplicate', signal);
          after(duplicateGapMs, signal, () => void this.#send(payment, 'duplicate', signal));
          return;
        default:
          void this.#send(payment, 'callback', signal);
      }
    });
  }

  /** The payer cancelled: the payment ends and no callback is sent. */
  cancel(payment: Payment): boolean {
    if (!isPending(payment)) return false;
    payment.state = 'cancelled';
    payment.settledAt = new Date();
    this.#log(payment, 'cancelled');
    return true;
  }

  /** Sends the callback once more. Returns undefined if the payment is not final. */
  async resend(payment: Payment): Promise<Delivery | undefined> {
    if (payment.state !== 'succeeded' && payment.state !== 'failed') return undefined;
    return this.#attempt(payment, 'resend', 1, this.#run.signal);
  }

  /** Forgets all payments and stops all pending timers and requests. */
  reset(): void {
    this.#run.abort();
    this.#run = new AbortController();
    this.#payments.clear();
  }

  #settle(payment: Payment): boolean {
    if (!isPending(payment)) return false;
    payment.state = payment.scenario === 'failed' ? 'failed' : 'succeeded';
    payment.settledAt = new Date();
    this.#log(payment, payment.state);
    return true;
  }

  /** First attempt, then retries. Resolves after the first attempt. */
  async #send(payment: Payment, kind: 'callback' | 'duplicate', signal: AbortSignal, attempt = 1): Promise<void> {
    const delivery = await this.#attempt(payment, kind, attempt, signal);
    // Extra copies are sent once, so a failing receiver gets one retry series, not three.
    if (delivery.delivered || delivery.url === null || kind === 'duplicate') return;
    const wait = payment.gateway.callback.retryDelaysMs[attempt - 1];
    if (wait === undefined) return;
    after(wait / this.#options.retrySpeed, signal, () => void this.#send(payment, kind, signal, attempt + 1));
  }

  async #attempt(payment: Payment, kind: Delivery['kind'], attempt: number, signal: AbortSignal): Promise<Delivery> {
    const delivery: Delivery = { time: new Date().toISOString(), kind, attempt, url: null, delivered: false };
    if (payment.callbackUrl === undefined) {
      delivery.error = 'no callback URL configured';
    } else {
      delivery.url = safeUrl(payment.callbackUrl);
      const { callback } = payment.gateway;
      const body = JSON.stringify(payment.gateway.callbackBody(payment));
      const headers = payment.gateway.callbackHeaders?.(body);
      const result = await post(payment.callbackUrl, body, callback.timeoutMs, signal, headers);
      Object.assign(delivery, result);
      delivery.delivered = 'httpStatus' in result && callback.isDelivered(result.httpStatus);
    }
    if (signal.aborted) return delivery;
    payment.deliveries.push(delivery);
    const outcome = delivery.httpStatus === undefined ? delivery.error : `HTTP ${delivery.httpStatus}`;
    this.#log(payment, `${kind} attempt ${attempt} to ${delivery.url ?? 'nowhere'}: ${outcome}`);
    return delivery;
  }

  #log(payment: Payment, message: string): void {
    this.#options.log(`${payment.gateway.name} ${payment.id} ${message}`);
  }
}

function isPending(payment: Payment): boolean {
  return payment.state === 'accepted' || payment.state === 'processing';
}
