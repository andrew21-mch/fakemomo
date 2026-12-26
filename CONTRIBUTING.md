# Contributing

A simulator that behaves differently from the real gateway is worse than no simulator. So the most useful contribution is
a real sandbox response, and the main rule is: **never invent gateway behaviour**.

## Set up

```sh
git clone https://github.com/andrew21-mch/fakemomo.git
cd fakemomo
npm install
npm test
npm start -- --pawapay-callback http://localhost:3000/callback
```

There are no runtime dependencies. Please keep it that way.

## Report a difference

Open an issue with the request you sent, what the real sandbox answered and what fakemomo answered. **Remove tokens, keys
and real phone numbers first.**

To fix it yourself, save the real response in `samples/<gateway>/`, change the adapter and its test, and remove the
matching `UNVERIFIED` note from the code and the README. Real responses win over the public docs.

## Add a gateway

One gateway is one adapter. You should not need to change anything in `src/core`. If you do, open an issue first.

### 1. Collect the facts

Read the gateway's docs and, if you can, save real sandbox responses in `samples/<gateway>/`. You need the routes,
validation errors, response bodies, callback body, what counts as a delivered callback, and the retry schedule.

### 2. Write the adapter

Create `src/gateways/acme.ts`. This is a complete small one:

```ts
import { isObject, type GatewayAdapter } from '../adapter.js';
import type { Payment, State } from '../core/engine.js';

// The core only knows these five states. Use the gateway's own words here.
const STATUS: Record<State, string> = {
  accepted: 'NEW',
  processing: 'NEW',
  succeeded: 'PAID',
  failed: 'REFUSED',
  cancelled: 'REFUSED',
};

function describe(payment: Payment) {
  return {
    id: payment.id,
    amount: payment.amount,
    status: STATUS[payment.state],
    reason: payment.state === 'failed' ? payment.failureReason : undefined,
  };
}

export const acme: GatewayAdapter = {
  name: 'acme', // Also the URL prefix: /acme
  failureCodes: ['NO_MONEY', 'REFUSED_BY_PAYER'],
  defaultFailure: 'REFUSED_BY_PAYER',
  callback: {
    timeoutMs: 30_000, // UNVERIFIED
    retryDelaysMs: [60_000, 60_000], // Real waits. --retry-speed shortens them.
    isDelivered: (httpStatus) => httpStatus === 200,
  },
  status: (payment) => STATUS[payment.state],
  callbackBody: describe,

  async handle(req, engine) {
    const id = /^\/payments\/([^/]+)$/.exec(req.path)?.[1];
    if (req.method === 'GET' && id !== undefined) {
      const payment = engine.get('acme', id);
      return payment ? { status: 200, body: describe(payment) } : { status: 404, body: { error: 'NOT_FOUND' } };
    }
    if (req.method !== 'POST' || req.path !== '/payments') return undefined; // No such route.

    const { body } = req; // Undefined when the JSON is invalid.
    if (!isObject(body) || typeof body.id !== 'string' || typeof body.amount !== 'string' || typeof body.phone !== 'string') {
      return { status: 400, body: { error: 'INVALID' } };
    }
    if (engine.get('acme', body.id)) return { status: 409, body: { error: 'DUPLICATE' } };

    const payment = engine.create(acme, {
      id: body.id,
      amount: body.amount,
      currency: 'XAF',
      phone: body.phone, // Lets the test phone numbers choose the scenario.
      scenario: req.scenario, // From the x-fakemomo-scenario header.
      callbackUrl: undefined, // Set it if the request can carry a callback URL.
      data: {}, // Anything else you need later. The core never reads it.
    });
    const reply = { status: 202, body: describe(payment) }; // Before start(): early-callback settles the payment.
    await engine.start(payment);
    return reply;
  },
};
```

- Mark every guess with an `UNVERIFIED` comment.
- If the payer uses a web page, call `engine.create()` first and `engine.start()` when they press Pay. `tranzak.ts` does this.
- Only redirect to http(s) URLs, and use `escapeHtml` for all data in HTML.
- If callbacks are signed, add `callbackHeaders`. `stripe.ts` does this.
- If the gateway's client library cannot add `/acme` to its base URL, set `rootSegment`.
- Never log credentials.

### 3. Register it

- Add it to the list in `src/gateways/index.ts`.
- Add an `--acme-callback` option in `src/cli.ts`, next to the others: in the help text, in `parseArgs` and in `callbackUrls`.

### 4. Test it

Copy the structure of `test/mtn.test.ts`. Tests use real HTTP, with `startFakemomo` and `startReceiver`. Cover all seven
scenarios, every validation error, repeated IDs, retries and reset.

### 5. Document it

In the README, add the gateway to the first table with its API version and the date you checked it, to the "Use it with
your app" table, to the options table, and in its own section with an `UNVERIFIED` list.

## Pull requests

Keep them small, with tests, and run `npm test` first. By contributing you agree to the MIT licence.
