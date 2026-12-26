/** HTML for the local stand-in of pawaPay's Payment Page. It does not copy the real design. */
import { SCENARIOS } from '../core/scenarios.js';
import { escapeHtml as e, layout } from '../html.js';

export interface PayView {
  /** Fixed by the shop, or undefined when the customer chooses. */
  amount: string | undefined;
  phoneNumber: string | undefined;
  reason: string | undefined;
  currency: string;
  providers: string[];
  error?: string;
}

export function payPage(view: PayView): string {
  const phone =
    view.phoneNumber === undefined
      ? `<input id="phone" name="phoneNumber" type="tel" list="test" required placeholder="237670000001">
<datalist id="test">${SCENARIOS.map((name, i) => `<option value="23767000000${i + 1}">${name}</option>`).join('')}</datalist>`
      : `<output id="phone">${e(view.phoneNumber)}</output>`;
  const amount =
    view.amount === undefined
      ? `<input id="amount" name="amount" inputmode="numeric" required>`
      : `<output id="amount">${e(view.amount)}</output>`;
  return layout(
    'Test payment',
    `${view.reason === undefined ? '' : `<p>${e(view.reason)}</p>`}
${view.error === undefined ? '' : `<p role="alert">${e(view.error)}</p>`}
<form method="post">
<label for="amount">Amount (${e(view.currency)})</label>${amount}
<label for="provider">Network</label>
<select id="provider" name="provider">${view.providers.map((p) => `<option>${e(p)}</option>`).join('')}</select>
<label for="phone">Phone number</label>${phone}
<button>Pay</button>
</form>
<p><small>Numbers 237670000001 to 237670000007 run the seven test scenarios. To test an abandoned payment, close this page.</small></p>`,
  );
}
