# fakemomo

A free local simulator of mobile money gateways. Test payments and callbacks offline and in CI, including the callbacks
that arrive late, twice, too early or never.

**Unofficial. Not affiliated with, or endorsed by, any gateway.** Free under the MIT licence, with no accounts and no
telemetry.

| Gateway | What is simulated | API version | Last checked |
| - | - | - | - |
| [pawaPay](#pawapay-details) | Deposits, directly and through the Payment Page | Merchant API v2 | 2026-12-26, against the public docs |
| [Tranzak](#tranzak-details) | Collections by mobile wallet charge and web redirect | `/xp021/v1` | 2026-12-26, against the public docs |
| [MTN MoMo](#mtn-momo-details) | Collections (request to pay) | `/collection/v1_0` | 2026-12-26, against the public docs and API schema |

No gateway has been compared with real sandbox responses yet. Each gateway section lists what is **UNVERIFIED**. If you
see a difference, [please report it](CONTRIBUTING.md).

## Quick start

You need Node 20 or newer, and three terminals.

1. Start fakemomo:

   ```sh
   npx fakemomo --pawapay-callback http://localhost:3000/callback
   ```

2. Start something that prints callbacks, in place of your app:

   ```sh
   node -e "require('http').createServer((q,r)=>{q.pipe(process.stdout);r.end()}).listen(3000)"
   ```

3. Create a payment:

   ```sh
   curl http://127.0.0.1:23710/pawapay/v2/deposits \
     -H 'Authorization: Bearer anything' \
     -d '{"depositId":"f4401bd2-1568-4140-bf2d-eb77d2b2b639","amount":"500","currency":"XAF",
          "payer":{"type":"MMO","accountDetails":{"phoneNumber":"237670000001","provider":"MTN_MOMO_CMR"}}}'
   ```

After 2 seconds the callback appears in the second terminal. Change the last digit of the phone number to try another
[scenario](#scenarios), and use a new `depositId` each time.

## Use it with your app

Change the gateway's base URL, and tell fakemomo where your callback route is. Any fake credentials are accepted.

| Gateway | Replace | With | Callbacks |
| - | - | - | - |
| pawaPay | `https://api.sandbox.pawapay.io` | `http://127.0.0.1:23710/pawapay` | `--pawapay-callback <url>` |
| Tranzak | `https://sandbox.dsapi.tranzak.me` | `http://127.0.0.1:23710/tranzak` | `callbackUrl` in the request, or `--tranzak-callback <url>` |
| MTN MoMo | `https://sandbox.momodeveloper.mtn.com` | `http://127.0.0.1:23710/mtn` | `X-Callback-Url` header, or `--mtn-callback <url>` |

### Laravel

`config/services.php`:

```php
'pawapay' => [
    'url' => env('PAWAPAY_URL', 'https://api.sandbox.pawapay.io'),
    'token' => env('PAWAPAY_TOKEN'),
],
```

`.env` on your computer:

```
PAWAPAY_URL=http://127.0.0.1:23710/pawapay
PAWAPAY_TOKEN=anything
```

`routes/api.php`, for an `orders` table with `amount`, `deposit_id` and `paid_at`:

```php
use App\Models\Order;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Route;
use Illuminate\Support\Str;

Route::post('/orders/{order}/pay', function (Request $request, Order $order) {
    // Save the ID first: the callback can arrive before the response.
    $order->forceFill(['deposit_id' => (string) Str::uuid()])->save();

    return Http::baseUrl(config('services.pawapay.url'))
        ->withToken(config('services.pawapay.token'))
        ->post('/v2/deposits', [
            'depositId' => $order->deposit_id,
            'amount' => (string) $order->amount,
            'currency' => 'XAF',
            'payer' => ['type' => 'MMO', 'accountDetails' => [
                'phoneNumber' => $request->input('phone'),
                'provider' => 'MTN_MOMO_CMR',
            ]],
        ])->json();
});

Route::post('/callbacks/pawapay', function (Request $request) {
    $order = Order::where('deposit_id', (string) $request->input('depositId'))->first();

    if ($order) {
        // Anyone can send a callback, so ask the gateway for the real status.
        $status = Http::baseUrl(config('services.pawapay.url'))
            ->withToken(config('services.pawapay.token'))
            ->get("/v2/deposits/{$order->deposit_id}")
            ->throw()->json('data.status');

        if ($status === 'COMPLETED') {
            // Only the first callback changes the order.
            Order::whereKey($order->id)->whereNull('paid_at')->update(['paid_at' => now()]);
        }
    }

    return response('ok');
});
```

Run `npx fakemomo --pawapay-callback http://127.0.0.1:8000/api/callbacks/pawapay`, start your app with
`php artisan serve`, and pay with the [test phones](#scenarios).

### Node

A test that proves a customer is credited once, even when the callback comes three times. Save it as `pay.test.mjs`:

```js
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { after, before, beforeEach, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

const FAKEMOMO = 'http://127.0.0.1:23710';
const json = { 'Content-Type': 'application/json', Authorization: 'Bearer anything' };
const credited = new Map(); // Your database.

// Your app's callback route.
const app = http.createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const { depositId, status, amount } = JSON.parse(body);
  if (status === 'COMPLETED' && !credited.has(depositId)) credited.set(depositId, Number(amount));
  res.end();
});

before(() => new Promise((resolve) => app.listen(3000, resolve)));
after(() => app.close());
beforeEach(() => fetch(`${FAKEMOMO}/_fakemomo/reset`, { method: 'POST', headers: json }));

test('three callbacks credit the customer once', async () => {
  const depositId = randomUUID();
  await fetch(`${FAKEMOMO}/pawapay/v2/deposits`, {
    method: 'POST',
    headers: { ...json, 'x-fakemomo-scenario': 'duplicate-callback' },
    body: JSON.stringify({
      depositId,
      amount: '500',
      currency: 'XAF',
      payer: { type: 'MMO', accountDetails: { phoneNumber: '237699999999', provider: 'MTN_MOMO_CMR' } },
    }),
  });
  await sleep(1500);

  const { payments } = await (await fetch(`${FAKEMOMO}/_fakemomo/payments`)).json();
  assert.equal(payments[0].deliveries.length, 3);
  assert.deepEqual([...credited], [[depositId, 500]]);
});
```

```sh
npx fakemomo --settle-ms 100 --pawapay-callback http://127.0.0.1:3000/callback
node --test pay.test.mjs
```

### GitHub Actions

```yaml
- name: Start fakemomo
  run: |
    npx --yes fakemomo --settle-ms 100 --pawapay-callback http://127.0.0.1:3000/callback &
    curl --silent --retry 30 --retry-delay 1 --retry-connrefused http://127.0.0.1:23710/_fakemomo/payments
- run: node --test pay.test.mjs
```

## Local page

Open http://127.0.0.1:23710 to see each payment and every callback attempt. You can resend a callback there and
choose the default scenario.

## Scenarios

| Test phone | Scenario | What happens |
| - | - | - |
| 237670000001 | `success` | Succeeds, one callback |
| 237670000002 | `failed` | Fails with a reason you can choose |
| 237670000003 | `late-callback` | Settles normally, the callback comes 15 seconds later |
| 237670000004 | `duplicate-callback` | Two callbacks at once, a third after 1 second |
| 237670000005 | `early-callback` | The callback is sent before the API response |
| 237670000006 | `no-callback` | Succeeds, no callback |
| 237670000007 | `stuck` | Stays pending forever |

The scenario is chosen in this order: the `x-fakemomo-scenario` request header, the test phone,
the one-time "next" scenario, then the default (`success`).

## Control API

POST requests need `Content-Type: application/json`.

| Route | Use |
| - | - |
| `GET /_fakemomo/payments` | All payments and every callback attempt |
| `POST /_fakemomo/scenario` | `{"default"?, "next"?, "failureReason"?}` |
| `POST /_fakemomo/payments/{gateway}/{id}/resend` | Send the callback again, once |
| `POST /_fakemomo/reset` | Forget payments and stop pending callbacks. Scenario settings are kept |

With `next`, `failureReason` applies once. Without it, the reason stays until you change it.

## Options

| Option | Default | |
| - | - | - |
| `--port` | 23710 | |
| `--host` | 127.0.0.1 | |
| `--settle-ms` | 2000 | Time until a payment settles |
| `--late-ms` | 15000 | Extra wait for `late-callback` |
| `--retry-speed` | 60 | Shortens retry waits: 1 minute becomes 1 second |
| `--pawapay-callback` | none | Where to send pawaPay callbacks |
| `--tranzak-callback` | none | Where to send Tranzak webhooks. A `callbackUrl` in the request wins |
| `--mtn-callback` | none | Where to send MTN callbacks. An `X-Callback-Url` header wins |
| `--tranzak-auth-key` | empty | The `authKey` to put in Tranzak webhooks |

## pawaPay details

Source: [public docs](https://docs.pawapay.io/v2).

- Providers: `MTN_MOMO_CMR` and `ORANGE_CMR`, in XAF, without decimals.
- Payment Page: `POST /v2/paymentpage` returns a `redirectUrl` to a small local page. As with the real one, the
  deposit is `NOT_FOUND` until the customer presses Pay, the page expires after 15 minutes without a callback, and
  the customer goes back to `returnUrl` with `depositId` added. A one-time "next" scenario is used when Pay is pressed.
- Callbacks: only HTTP 200 counts as delivered. 30 second timeout, up to 8 attempts, waiting 1, 1, 3, 5, 5, 5 and 5 minutes.
- Not simulated: Checkouts, `language` on the Payment Page (always English), signatures, the separate 10 second
  connection timeout, skipped attempts for slow receivers, and rejection of unknown fields (`UNSUPPORTED_PARAMETER`).
- pawaPay's own sandbox test numbers have no special effect here.

**UNVERIFIED** (a best guess until compared with the real sandbox):

- Amount limits of 1 to 1,000,000 XAF. Real limits depend on your account.
- `amount` comes back exactly as sent. One docs example sends `"100"` and gets back `"100.00"`, so compare amounts as numbers.
- The order of validation checks, and whether a rejected `depositId` can be reused.
- `INVALID_AMOUNT`, not `INVALID_PARAMETER`, for amounts such as `"100.00"`.
- The phone number rule: `237` and 9 digits.
- The message texts for `NO_AUTHENTICATION`, `INVALID_PROVIDER` and every failure except `PAYMENT_NOT_APPROVED`.
- The default `customerMessage` (`fakemomo`). The real one is your company name.
- No `providerTransactionId` on failed deposits.
- `DUPLICATE_IGNORED` has no `created` field. The docs' example shows one.
- Payment Page: a failed payment also returns the customer to `returnUrl`; `amountDetails` without `country` or
  `phoneNumber` is a `MISSING_PARAMETER`; countries other than `CMR` are an `INVALID_PARAMETER`; a `depositId` that
  was already paid still gets a page.
- Redirect responses to callbacks count as failures and are not followed.

## Tranzak details

Source: [public docs](https://docs.developer.tranzak.me).

- Routes: `/auth/token`, `/xp021/v1/request/create`, `/create-mobile-wallet-charge` and `/details`.
- `create` returns a `paymentAuthUrl` to a small local page with Pay and Cancel. There is no phone number in this flow, so
  choose the scenario with the header, "next" or the default.
- `mchTransactionRef` is required for mobile charges and must be unique, as documented.
- Only XAF. Not simulated: currency conversion, `/cancel`, `/void`, `/refresh-transaction-status`, `/history`, the
  `PAYER_REDIRECT_REQUIRED` and `CANCELLED/REFUNDED` statuses, and the token rate limit.
- Tranzak's own sandbox test numbers have no special effect here.

**UNVERIFIED:**

- Webhooks are sent once, wait up to 30 seconds, and count as delivered on any 2xx.
- Error texts, and code 5002 with HTTP 200 for invalid input, a repeated reference and an unknown `requestId`.
- HTTP 401 for a missing token (error code 401 is documented).
- A new mobile charge is `PAYMENT_IN_PROGRESS` at once.
- `amount` must be a JSON number, not a string.
- Fees are always 0, and `paymentMethod` is always `MTN Momo`.
- After a failed payment the payer also returns to `returnUrl`. Nothing is added to `returnUrl` or `cancelUrl`.
- `mchTransactionRef` is `null` when not sent, and `authKey` is empty when not set.

## MTN MoMo details

Source: [public docs and API schema](https://momodeveloper.mtn.com).

- Routes: `POST /v1_0/apiuser`, `POST /v1_0/apiuser/{id}/apikey`, `POST /collection/token/`,
  `POST /collection/v1_0/requesttopay` and `GET /collection/v1_0/requesttopay/{referenceId}`.
- As documented: with `X-Target-Environment: sandbox` the only currency is EUR. `X-Reference-Id` must be a version 4 UUID.
  Messages over 160 characters or with an apostrophe are refused. `X-Target-Environment` is required on the status check too.
- A 400 has no body, as in MTN's schema. fakemomo adds an `x-fakemomo-reason` header that says what was wrong.
- The callback has the same body as the status check, so it does **not** contain your reference ID. Put your own ID in
  `externalId` or in the callback URL.
- Not simulated: the rule that callback URLs use https and the host registered as `providerCallbackHost`, and matching the
  currency to the country outside the sandbox.
- MTN's own sandbox test numbers have no special effect here.

**UNVERIFIED:**

- `reason` as an object with `code` and `message`: MTN's schema says so.
- All `reason` messages except the ones for `PAYER_NOT_FOUND` and `INTERNAL_PROCESSING_ERROR`.
- `token_type` is `access_token` and `expires_in` is 3600.
- The bodies of 401 responses, and 400 for a missing `X-Target-Environment`.
- Callbacks wait up to 30 seconds and count as delivered on any 2xx. They are sent once, as documented.
- Callbacks use POST, as in the spec and MTN's callback page. Another MTN page says PUT, and MTN asks you to allow both.
- Which fields are required: `amount`, `currency` and `payer`.

## Security

fakemomo is for development and CI only. It listens on 127.0.0.1 by default and accepts any credentials, so do not put it
on a public address with `--host`. It never logs tokens or keys.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) to report a difference from a real gateway or to add a new one.

## Licence

[MIT](LICENSE)
