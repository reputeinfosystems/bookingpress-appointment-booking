/**
 * paypal-gateway.js — the PayPal gateway client.
 *
 * WHAT IT DOES
 * ------------
 * Owns the client side of the two PayPal options (server side:
 * `src/Vue3/Payments/Gateways/PayPalGateway.php`):
 *
 *   - **Smart Buttons** (`popup`): PayPal's SDK renders its OWN buttons in place
 *     of the host's action control. `createOrder` calls `payment-v3/prepare`
 *     (which stages, seals and creates the PayPal order in one round trip),
 *     the buyer approves in PayPal's window, and `onApprove` captures and then
 *     calls `payment-v3/confirm` to verify and finalise.
 *   - **Standard / redirect**: `payment-v3/prepare` returns an `_xclick` form
 *     POST, which is submitted to paypal.com. Settlement is by IPN.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * PayPal's client used to live INSIDE the Lite booking form — about 200 lines
 * across `SummaryStep.js`, plus a hardcoded `#paypal-button-container` and an
 * `isPayPalPopupSelected` branch in its template. Pro's Complete Payment page
 * carried its own copy. That is the N x M problem the payment layer removed
 * from PHP, still present in JavaScript, and in the worst possible place: in
 * CORE, where every context inherits it.
 *
 * Now the form names no gateway and this module names no page.
 *
 * IT IS THE SECOND IMPLEMENTATION OF THE HOST CONTRACT, AND IT BENT IT
 * --------------------------------------------------------------------
 * Stripe was the first, and the contract fitted it exactly — which proved
 * nothing, because the contract was written from it. PayPal is the gateway
 * that was supposed to find the gap, and it did: Smart Buttons REPLACE the
 * host's submit button rather than intercepting it, so `onBeforeSubmit` never
 * fires in popup mode and there was no way for a gateway to say so.
 *
 * `host.mountAction()` is the (optional) member added for it. See the note on
 * it in `host-registry.js` for why a `mode === 'popup'` check could not have
 * served instead — Razorpay and Paystack are also "popup" and want the exact
 * opposite behaviour.
 *
 * FORM_POST IS EXERCISED HERE FIRST
 * ---------------------------------
 * `PrepareResult` has always had four handshakes; until this module, three
 * were used. PayPal Standard is the first `form_post`, and the shape is
 * general: a server-built field map auto-submitted to a third-party endpoint,
 * which is how most older regional processors still work.
 *
 * DELIVERY
 * --------
 * Enqueued as a script module by Lite's `Assets.php`. Its only dependency is
 * the host registry — deliberately NOT any page's app, so the same file serves
 * every host. The PayPal JS SDK (`window.paypal`) is a classic script enqueued
 * server-side in popup mode, so it runs before this deferred module.
 */

import './host-registry.js';

(function () {
  if (typeof window === 'undefined') return;

  var BPP = window.BookingPressPayments;
  if (!BPP || typeof BPP.eachHost !== 'function') {
    // eslint-disable-next-line no-console
    console.warn('[bp-v3][paypal] payment host registry unavailable — update BookingPress');
    return;
  }

  var GATEWAY_ID = 'paypal';

  // Per-HOST state, keyed `contextId:instanceId` — not by instance alone,
  // because one page may host more than one context.
  var stores = {};
  function store(host) {
    var key = host.contextId + ':' + host.instanceId;
    if (!stores[key]) {
      stores[key] = { node: null, wired: false, rendered: false, releaseAction: null, reference: '', token: '' };
    }
    return stores[key];
  }

  function config(host) {
    return host.gatewayConfig(GATEWAY_ID) || null;
  }

  function isSelected(host) {
    return String(host.selectedMethod()) === GATEWAY_ID;
  }

  /**
   * Popup mode means PayPal draws the action control. Redirect mode keeps the
   * host's own button and intercepts its submit, exactly like Stripe.
   */
  function isPopup(host) {
    var cfg = config(host);
    return !!cfg && 'popup' === String(cfg.mode);
  }

  /**
   * Whether there is anything to charge right now.
   *
   * `host.payableNow()` is the host's own resolution of the D25 number. NEVER
   * re-derive it here: every price-moving module — Staff, Service Extras,
   * Multiple Quantity, Coupon, Deposit, Tax, Tip — would have to be
   * reimplemented in this file to keep up.
   *
   * At zero, the gateway steps aside entirely (D26) so the host finalises the
   * free booking inline. Taking over would be WRONG rather than merely
   * awkward: prepare()'s zero short circuit finalises as PAID with
   * `paid_amount` 0, which is right for a 100% coupon but not for a 0 deposit.
   */
  function hasPayable(host) {
    return (Number(host.payableNow()) || 0) > 0;
  }

  // --- REST helper ---------------------------------------------------------

  /**
   * Codes that mean "the tokens baked into the page are stale", not "the
   * request is wrong". Each is rejected before anything is staged, so one
   * retry with fresh tokens cannot create a second booking.
   */
  var STALE_AUTH_CODES = ['rest_cookie_invalid_nonce', 'bp_v3_rest_invalid_nonce', 'bp_v3_invalid_form_nonce', 'bp_v3_invalid_instance'];

  async function paymentPost(host, route, body, retried) {
    var root = String(host.paymentRoot() || '').replace(/\/+$/, '');
    if (!root) {
      return { status: 0, ok: false, error: { message: 'Payment routes are unavailable. Please update BookingPress.' } };
    }
    var nonces = host.nonces() || {};
    var payload = Object.assign({}, body || {}, {
      bp_v3_nonce: nonces.formNonce,
      bp_v3_instance_token: nonces.instanceToken,
      instanceId: host.instanceId,
    });

    var res = await fetch(root + '/' + route, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-WP-Nonce': nonces.wpRestNonce },
      body: JSON.stringify(payload),
    });

    var json = null;
    try { json = await res.json(); } catch (e) { json = { ok: false, error: { message: 'Server returned non-JSON.' } }; }

    var failureCode = (json && (json.code || (json.error && json.error.code))) || '';
    if (!res.ok && !retried && STALE_AUTH_CODES.indexOf(failureCode) !== -1 && typeof host.refreshNonces === 'function') {
      if (await host.refreshNonces()) return paymentPost(host, route, body, true);
    }

    return { status: res.status, ok: !!(json && json.ok), data: json && json.data, error: json && json.error };
  }

  // --- FORM_POST -----------------------------------------------------------

  /**
   * Build and submit a form from the server's field map, handing the browser
   * to the gateway.
   *
   * The previous implementation had the SERVER render the whole `<form>` as
   * HTML and injected it with `innerHTML` — which silently does not execute
   * the trailing self-submitting `<script>`, so the form had to be located and
   * submitted by hand anyway. Building it from a field map is both safer (no
   * markup from the server is parsed) and gateway-agnostic: `form_post` is a
   * handshake every gateway can now use without shipping HTML.
   */
  function submitFormPost(action, fields) {
    if (typeof document === 'undefined' || !action) return false;

    var form = document.createElement('form');
    form.method = 'POST';
    form.action = String(action);
    form.style.display = 'none';

    var keys = Object.keys(fields || {});
    for (var i = 0; i < keys.length; i++) {
      var input = document.createElement('input');
      input.type = 'hidden';
      input.name = keys[i];
      // Always a string: a field map arriving with a number or null would
      // otherwise stringify to 'null' inside the POST body.
      input.value = fields[keys[i]] === null || fields[keys[i]] === undefined ? '' : String(fields[keys[i]]);
      form.appendChild(input);
    }

    document.body.appendChild(form);
    form.submit();
    return true;
  }

  // --- Redirect mode (host keeps its button, we intercept submit) ----------

  async function runRedirectPayment(host, payload) {
    // Yield once so the host's synchronous cancel branch has finished before
    // we take the UI over.
    await Promise.resolve();
    host.clearError();
    host.setBusy(true);

    var prep = await paymentPost(host, 'prepare', {
      context: host.contextId,
      gateway: GATEWAY_ID,
      payload: payload,
    });
    if (!prep.ok || !prep.data || !prep.data.prepare) {
      host.fail((prep.error && prep.error.message) || 'Could not start the payment.');
      return;
    }

    var kind = prep.data.prepare.kind || '';
    var data = prep.data.prepare.data || {};

    // Nothing left to pay — a 100% coupon, a full gift card, a free service.
    // The server already finalised; there is no PayPal round trip at all.
    if (kind === 'settled') {
      host.finish(prep.data.envelope || {});
      return;
    }

    if (kind === 'form_post') {
      if (!submitFormPost(data.action, data.fields)) {
        host.fail('Could not open PayPal. Please try again or contact the site owner.');
      }
      // Deliberately leaves the busy state ON: the browser is navigating away
      // and releasing it would flash an interactive form during the handoff.
      return;
    }

    // A gateway configured for redirect that answers anything else is a
    // server/client mismatch, not a payment failure. Say so plainly rather
    // than showing the customer a generic decline.
    if (kind === 'redirect' && data.url) {
      window.location.href = data.url;
      return;
    }

    host.fail('Unexpected payment response.');
  }

  var sdkPromise = null;

  function getSdkInstance(host) {
    if (sdkPromise) return sdkPromise;

    if (typeof window.paypal === 'undefined' || !window.paypal || typeof window.paypal.createInstance !== 'function') {
      return Promise.reject(new Error('PayPal v6 JS SDK not loaded'));
    }

    var cfg = config(host) || {};
    var clientToken = (cfg.client && cfg.client.client_token) || cfg.client_token || '';

    if (!clientToken) {
      return Promise.reject(new Error('PayPal Client Token missing in gateway config'));
    }

    sdkPromise = window.paypal.createInstance({
      clientToken: clientToken,
      components: ['paypal-payments'],
    });

    return sdkPromise;
  }

  async function renderV6Buttons(host, node) {
    var s = store(host);

    if (!node || !node.isConnected) return false;
    node.innerHTML = '';

    try {
      var sdkInstance = await getSdkInstance(host);

      var eligibility = await sdkInstance.findEligibleMethods();
      if (!eligibility || typeof eligibility.isEligible !== 'function' || !eligibility.isEligible('paypal')) {
        // eslint-disable-next-line no-console
        console.warn('[bp-v3][paypal] PayPal v6 not eligible, falling back');
        return false;
      }

      if (!node.isConnected) return false;

      async function createOrder() {
        host.clearError();
        s.handledError = false;

        if (typeof host.submitPayload !== 'function') {
          host.fail('This page cannot start a PayPal payment. Please update BookingPress.');
          s.handledError = true;
          throw new Error('Missing submitPayload');
        }

        var built = host.submitPayload() || {};
        if (built.cancelled) {
          if (!built.silent) host.fail('Submission was cancelled by an add-on.');
          s.handledError = true;
          throw new Error('Cancelled by add-on');
        }

        var prep = await paymentPost(host, 'prepare', {
          context: host.contextId,
          gateway: GATEWAY_ID,
          payload: built.payload || {},
        });

        if (!prep.ok || !prep.data || !prep.data.prepare) {
          host.fail((prep.error && prep.error.message) || 'Failed to create PayPal order');
          s.handledError = true;
          throw new Error('Prepare failed');
        }

        var kind = prep.data.prepare.kind || '';
        var data = prep.data.prepare.data || {};

        if (kind === 'settled') {
          host.finish(prep.data.envelope || {});
          s.handledError = true;
          throw new Error('Already settled');
        }

        if (kind !== 'client_action' || !data.order_id) {
          host.fail('Unexpected payment response.');
          s.handledError = true;
          throw new Error('Invalid order response');
        }

        s.reference = (prep.data.reference && prep.data.reference.reference) || '';
        s.token = prep.data.token || '';

        return { orderId: data.order_id };
      }

      var session = await sdkInstance.createPayPalOneTimePaymentSession({
        onApprove: async function (data) {
          host.setBusy(true);
          try {
            var orderId = (data && (data.orderId || data.orderID)) || '';
            var finalRes = await paymentPost(host, 'confirm', {
              context: host.contextId,
              gateway: GATEWAY_ID,
              reference: s.reference,
              token: s.token,
              gateway_payload: {
                bookingpress_payment_res: data,
                paypal_order_id: orderId,
              },
            });

            if (!finalRes.ok || !finalRes.data) {
              host.fail(
                (finalRes.error && finalRes.error.message)
                || 'Payment could not be confirmed. Please contact the site owner.'
              );
              return;
            }

            host.finish(finalRes.data);
          } catch (e) {
            host.fail((e && e.message) || 'Payment failed.');
          }
        },

        onCancel: function () {
          host.fail('PayPal payment was cancelled. You can retry below.');
        },

        onError: function (err) {
          // eslint-disable-next-line no-console
          console.warn('[bp-v3][paypal] SDK error', err);
          if (s.handledError) {
            s.handledError = false;
            return;
          }
          host.fail((err && err.message) || 'PayPal payment failed.');
        },
      });

      var btn = document.createElement('paypal-button');
      btn.setAttribute('type', 'pay');

      btn.addEventListener('click', async function () {
        try {
          await session.start({ presentationMode: 'auto' }, createOrder());
        } catch (err) {
          if (!s.handledError) {
            // eslint-disable-next-line no-console
            console.warn('[bp-v3][paypal] session.start error:', err);
          }
        }
      });

      node.appendChild(btn);
      s.rendered = true;
      return true;
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn('[bp-v3][paypal] v6 SDK render threw:', e);
      node.innerHTML = '';
      s.rendered = false;
      return false;
    }
  }

  /**
   * Render legacy PayPal JS SDK v5 Smart Buttons with client-side capture.
   */
  function renderV5Buttons(host, node) {
    var s = store(host);

    if (!node || !node.isConnected) return;
    if (typeof window.paypal === 'undefined' || !window.paypal || typeof window.paypal.Buttons !== 'function') {
      return;
    }

    node.innerHTML = '';

    var buttons;
    try {
      buttons = window.paypal.Buttons({
        style: {
          layout: 'vertical',
          color: 'gold',
          shape: 'pill',
          label: 'paypal',
        },

        createOrder: function () {
          host.clearError();
          s.handledError = false;

          if (typeof host.submitPayload !== 'function') {
            host.fail('This page cannot start a PayPal payment. Please update BookingPress.');
            s.handledError = true;
            return Promise.reject(new Error('Missing submitPayload'));
          }

          var built = host.submitPayload() || {};
          if (built.cancelled) {
            if (!built.silent) host.fail('Submission was cancelled by an add-on.');
            s.handledError = true;
            return Promise.reject(new Error('Cancelled by add-on'));
          }

          return paymentPost(host, 'prepare', {
            context: host.contextId,
            gateway: GATEWAY_ID,
            payload: built.payload || {},
          }).then(function (prep) {
            if (!prep.ok || !prep.data || !prep.data.prepare) {
              host.fail((prep.error && prep.error.message) || 'Failed to create PayPal order');
              s.handledError = true;
              return Promise.reject(new Error('Prepare failed'));
            }
            var kind = prep.data.prepare.kind || '';
            var data = prep.data.prepare.data || {};

            if (kind === 'settled') {
              host.finish(prep.data.envelope || {});
              s.handledError = true;
              return Promise.reject(new Error('Already settled'));
            }
            if (kind !== 'client_action' || !data.order_id) {
              host.fail('Unexpected payment response.');
              s.handledError = true;
              return Promise.reject(new Error('Invalid order response'));
            }

            s.reference = (prep.data.reference && prep.data.reference.reference) || '';
            s.token = prep.data.token || '';
            return data.order_id;
          });
        },

        onApprove: function (data, actions) {
          host.setBusy(true);
          return actions.order.capture().then(function (details) {
            return paymentPost(host, 'confirm', {
              context: host.contextId,
              gateway: GATEWAY_ID,
              reference: s.reference,
              token: s.token,
              gateway_payload: {
                bookingpress_payment_res: details,
                paypal_order_id: (details && details.id) || (data && data.orderID) || '',
              },
            });
          }).then(function (finalRes) {
            if (!finalRes.ok || !finalRes.data) {
              host.fail(
                (finalRes.error && finalRes.error.message)
                || 'Payment could not be confirmed. Please contact the site owner.'
              );
              return;
            }
            host.finish(finalRes.data);
          }).catch(function (e) {
            host.fail((e && e.message) || 'Payment failed.');
          });
        },

        onCancel: function () {
          host.fail('PayPal payment was cancelled. You can retry below.');
        },

        onError: function (err) {
          // eslint-disable-next-line no-console
          console.warn('[bp-v3][paypal] SDK error', err);
          if (s.handledError) {
            s.handledError = false;
            return;
          }
          host.fail((err && err.message) || 'PayPal payment failed.');
        },
      });
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn('[bp-v3][paypal] v5 SDK render threw:', e);
      return;
    }

    if (buttons && typeof buttons.isEligible === 'function' && !buttons.isEligible()) {
      return;
    }

    s.rendered = true;
    buttons.render(node).catch(function (err) {
      // eslint-disable-next-line no-console
      console.warn('[bp-v3][paypal] v5 button render rejected:', err);
      s.rendered = false;
    });
  }

  /**
   * Route to PayPal Web SDK v6 when enabled, or seamlessly fall back to v5.
   */
  async function renderButtons(host, node) {
    var cfg = config(host) || {};
    var sdkVersion = (cfg.client && cfg.client.sdk_version) || cfg.sdk_version || 'v5';

    if (sdkVersion === 'v6' && window.paypal && typeof window.paypal.createInstance === 'function') {
      var ok = await renderV6Buttons(host, node);
      if (ok) return;
    }

    renderV5Buttons(host, node);
  }
  
  /** Claim the host's action control and draw the Smart Buttons into it. */
/*   function takeAction(host) {
    var s = store(host);
    if (s.releaseAction) return; // already held

    if (typeof host.mountAction !== 'function') {
      console.warn('[bp-v3][paypal] host does not support mountAction — PayPal popup unavailable on this page');
      return;
    }

    s.releaseAction = host.mountAction(function (node) {
      s.node = node;
      s.rendered = false;
      renderButtons(host, node);
    });
  }
 */

  function takeAction(host) {
    var s = store(host);
    if (s.releaseAction || s.takingAction) return;

    if (typeof host.mountAction !== 'function') {
      console.warn('[bp-v3][paypal] host does not support mountAction — PayPal popup unavailable on this page');
      return;
    }

    var cfg = config(host) || {};
    var sdkVersion = (cfg.client && cfg.client.sdk_version) || cfg.sdk_version || 'v5';

    if (sdkVersion !== 'v6') {
      s.releaseAction = host.mountAction(function (node) {
        s.node = node;
        s.rendered = false;
        renderV5Buttons(host, node);
      });
      return;
    }

    var reqId = (s.actionReqId = (s.actionReqId || 0) + 1);
    s.takingAction = true;
    host.setBusy(true);

    getSdkInstance(host)
      .then(function (sdk) { return sdk.findEligibleMethods(); })
      .then(function (el) {
        if (!s.takingAction || reqId !== s.actionReqId) return;
        s.takingAction = false;
        host.setBusy(false);

        var okV6 = el && typeof el.isEligible === 'function' && el.isEligible('paypal');
        if (!okV6 && (!window.paypal || typeof window.paypal.Buttons !== 'function')) {
          host.fail('PayPal is currently unavailable. Please choose another payment method.');
          return;
        }

        s.releaseAction = host.mountAction(function (node) {
          s.node = node;
          s.rendered = false;
          if (okV6) {
            renderV6Buttons(host, node);
          } else {
            renderV5Buttons(host, node);
          }
        });
      })
      .catch(function () {
        if (!s.takingAction || reqId !== s.actionReqId) return;
        s.takingAction = false;
        host.setBusy(false);

        if (!window.paypal || typeof window.paypal.Buttons !== 'function') {
          host.fail('PayPal button could not be loaded. Please refresh or choose another payment method.');
          return;
        }

        s.releaseAction = host.mountAction(function (node) {
          s.node = node;
          s.rendered = false;
          renderV5Buttons(host, node);
        });
      });
  }
  /** Give the action control back to the host. */
  function releaseAction(host) {
    var s = store(host);
    if (s.node) {
      try { s.node.innerHTML = ''; } catch (e) { /* noop */ }
    }
    if (s.releaseAction) {
      try { s.releaseAction(); } catch (e) { /* noop */ }
      s.releaseAction = null;
    }
    s.node = null;
    s.rendered = false;
  }

  /**
   * Reconcile what PayPal should be showing right now.
   *
   * Called on every signal that could change the answer — selection, payable,
   * a re-render — because the three interact: popup mode at a payable of 0
   * must give the button back so the host can finalise the free booking, and
   * take it again if a coupon is removed.
   */
  function sync(host) {
    if (isSelected(host) && isPopup(host) && hasPayable(host)) {
      takeAction(host);
    } else {
      releaseAction(host);
    }
  }

  // --- Wire every host -----------------------------------------------------

  BPP.eachHost(function (host) {
    var s = store(host);
    if (s.wired) return;
    s.wired = true;

    host.onMethodChange(function () { sync(host); });

    host.watchPayable(function () {
      // In popup mode the amount lives on the server-created order, which is
      // made fresh inside `createOrder` on every click — so unlike Stripe's
      // element there is nothing to update in place. All that matters is
      // whether the buttons should be present at all.
      sync(host);
    });

    host.onBeforeSubmit(function (e) {
      if (!isSelected(host)) return;

      // Popup mode never reaches the host's submit: PayPal's own button
      // drives the flow. If we get here in popup mode the customer somehow
      // used the host's control, and taking over would stage a second entry.
      if (isPopup(host)) return;

      // Nothing to pay NOW — step aside and let the host finalise inline (D26).
      if (!hasPayable(host)) return;

      var payload = Object.assign({}, e.payload);

      // Silent: we are taking the submission over, not aborting it. A plain
      // cancel() would show "Submission was cancelled by an add-on" AND arm a
      // 3s timer that blanks the error.
      e.cancel({ silent: true });

      runRedirectPayment(host, payload).catch(function (err) {
        host.fail((err && err.message) || 'Payment failed.');
      });
    });

    // Initial reconcile — the host may already have PayPal selected when this
    // module loads (a restored form, or a single-gateway site that preselects).
    sync(host);
  });
})();

export {};
