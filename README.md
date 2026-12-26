# fakemomo

A free local simulator of mobile money gateways. Test payments and callbacks offline and in CI.

Unofficial, not affiliated with any gateway. MIT licence, no accounts, no telemetry.

**Status:** pawaPay deposits (Merchant API v2) work, directly and through the Payment Page. Tranzak and MTN MoMo are planned.

## Quick start

Needs Node 20 or newer. Not on npm yet, so run it from this folder:

```sh
npm install
npm run build
node dist/src/cli.js --pawapay-callback http://localhost:8000/your/callback/route
```

Once published, this will be `npx fakemomo --pawapay-callback ...`.

Create a payment. The callback arrives after about 2 seconds:

```sh
curl http://127.0.0.1:23710/pawapay/v2/deposits \
  -H 'Authorization: Bearer anything' -H 'Content-Type: application/json' \
  -d '{"depositId":"f4401bd2-1568-4140-bf2d-eb77d2b2b639","amount":"500","currency":"XAF",
       "payer":{"type":"MMO","accountDetails":{"phoneNumber":"237670000001","provider":"MTN_MOMO_CMR"}}}'
```

In your app, change the pawaPay base URL from `https://api.sandbox.pawapay.io` to
`http://127.0.0.1:23710/pawapay`. Any token is accepted.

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
| `POST /_fakemomo/payments/pawapay/{id}/resend` | Send the callback again, once |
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

## pawaPay details

Checked against the [public docs](https://docs.pawapay.io/v2) on 2026-12-26, not yet against real sandbox responses.

- Providers: `MTN_MOMO_CMR` and `ORANGE_CMR`, in XAF, without decimals.
- Payment Page: `POST /v2/paymentpage` returns a `redirectUrl` to a small local page. As with the real one, the
  deposit is `NOT_FOUND` until the customer presses Pay, the page expires after 15 minutes without a callback, and
  the customer goes back to `returnUrl` with `depositId` added. A one-time "next" scenario is used when Pay is pressed.
- Callbacks: only HTTP 200 counts as delivered. 30 second timeout, up to 8 attempts, waiting 1, 1, 3, 5, 5, 5 and 5 minutes.
- Not simulated: Checkouts, `language` on the Payment Page (always English), signatures, the separate 10 second connection timeout, skipped attempts for slow
  receivers, and rejection of unknown fields (`UNSUPPORTED_PARAMETER`).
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

## Tests

```sh
npm test
```
