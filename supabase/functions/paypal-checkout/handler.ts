// PayPal checkout logic.
//
// The browser never decides how much is charged or whether an order is paid:
//   create  - reads the order total from the database and creates the PayPal
//             order for exactly that amount, tagged with our order id.
//   capture - checks the PayPal order belongs to our order and matches its
//             total, captures it server-side, then records the result.
//
// This file has no imports so it can be unit tested outside Deno
// (see tests/paypalCheckout.spec.ts). index.ts wires it to the real services.

export interface OrderForPayment {
  id: string;
  email: string;
  full_name: string;
  address: { address?: string; city?: string; postcode?: string } | null;
  subtotal: number | string;
  delivery_total: number | string;
  total: number | string;
  status: string;
  payment_method: string;
}

export interface VerifiedPayment {
  orderId: string;
  paymentMethod: 'paypal' | 'card';
  paymentId: string;
  amount: string;
  currency: string;
  status: 'completed' | 'pending';
  details: Record<string, unknown>;
}

export interface CheckoutDeps {
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  paypal: { clientId: string; clientSecret: string; baseUrl: string };
  getOrder(orderId: string): Promise<OrderForPayment | null>;
  recordPayment(payment: VerifiedPayment): Promise<string>;
}

export interface CheckoutResult {
  status: number;
  body: Record<string, unknown>;
}

/** An error whose message is safe to show to the customer. */
export class CheckoutError extends Error {
  constructor(public readonly status: number, message: string, public readonly code?: string) {
    super(message);
  }
}

const CURRENCY = 'GBP';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAYPAL_ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/;

const toPence = (value: unknown): number => Math.round(Number(value) * 100);
const toAmount = (value: unknown): string => (toPence(value) / 100).toFixed(2);

// deno-lint-ignore no-explicit-any
type Json = any;

async function getAccessToken(deps: CheckoutDeps): Promise<string> {
  const { clientId, clientSecret, baseUrl } = deps.paypal;
  const response = await deps.fetch(`${baseUrl}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${btoa(`${clientId}:${clientSecret}`)}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });
  if (!response.ok) {
    throw new Error(`PayPal authentication failed (${response.status})`);
  }
  const data: Json = await response.json();
  if (!data.access_token) throw new Error('PayPal authentication returned no token');
  return data.access_token;
}

async function loadOrder(deps: CheckoutDeps, orderId: unknown): Promise<OrderForPayment> {
  if (typeof orderId !== 'string' || !UUID_PATTERN.test(orderId)) {
    throw new CheckoutError(400, 'Invalid order reference');
  }
  const order = await deps.getOrder(orderId);
  if (!order) throw new CheckoutError(404, 'Order not found');
  if (order.payment_method !== 'paypal') {
    throw new CheckoutError(400, 'This order is not set up for PayPal payment');
  }
  return order;
}

export async function createPayPalOrder(deps: CheckoutDeps, orderId: unknown): Promise<CheckoutResult> {
  const order = await loadOrder(deps, orderId);
  if (order.status !== 'pending') {
    throw new CheckoutError(409, 'This order is not awaiting payment');
  }
  if (toPence(order.total) <= 0) {
    throw new CheckoutError(400, 'Invalid order total');
  }

  const token = await getAccessToken(deps);
  const response = await deps.fetch(`${deps.paypal.baseUrl}/v2/checkout/orders`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      intent: 'CAPTURE',
      purchase_units: [{
        custom_id: order.id,
        description: 'Wool Witch order',
        amount: {
          currency_code: CURRENCY,
          value: toAmount(order.total),
          breakdown: {
            item_total: { currency_code: CURRENCY, value: toAmount(order.subtotal) },
            shipping: { currency_code: CURRENCY, value: toAmount(order.delivery_total) },
          },
        },
        shipping: {
          name: { full_name: order.full_name },
          address: {
            address_line_1: order.address?.address ?? '',
            admin_area_2: order.address?.city ?? '',
            postal_code: order.address?.postcode ?? '',
            country_code: 'GB',
          },
        },
      }],
      application_context: {
        brand_name: 'Wool Witch',
        landing_page: 'BILLING',
        shipping_preference: 'SET_PROVIDED_ADDRESS',
        user_action: 'PAY_NOW',
      },
    }),
  });

  const data: Json = await response.json().catch(() => ({}));
  if (!response.ok || !data.id) {
    const issue = data?.details?.[0]?.issue;
    console.error('PayPal order creation failed', response.status, issue ?? data?.name);
    throw new CheckoutError(502, 'PayPal could not start the payment. Please check your details and try again.', issue);
  }

  return { status: 200, body: { paypal_order_id: data.id } };
}

export async function capturePayPalOrder(
  deps: CheckoutDeps,
  orderId: unknown,
  paypalOrderId: unknown,
): Promise<CheckoutResult> {
  const order = await loadOrder(deps, orderId);
  if (typeof paypalOrderId !== 'string' || !PAYPAL_ID_PATTERN.test(paypalOrderId)) {
    throw new CheckoutError(400, 'Invalid PayPal order reference');
  }

  const token = await getAccessToken(deps);
  const authHeaders = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const orderUrl = `${deps.paypal.baseUrl}/v2/checkout/orders/${paypalOrderId}`;

  // Read the PayPal order with our own credentials before taking any money
  const lookup = await deps.fetch(orderUrl, { method: 'GET', headers: authHeaders });
  if (!lookup.ok) {
    throw new CheckoutError(400, 'PayPal payment not found. Please start checkout again.');
  }
  let paypalOrder: Json = await lookup.json();
  const unit = paypalOrder.purchase_units?.[0];

  if (!unit || unit.custom_id !== order.id) {
    throw new CheckoutError(400, 'This PayPal payment does not belong to this order');
  }
  if (unit.amount?.currency_code !== CURRENCY || toPence(unit.amount?.value) !== toPence(order.total)) {
    throw new CheckoutError(400, 'The PayPal payment amount does not match the order total');
  }

  if (order.status !== 'pending') {
    // A repeat call after a successful capture is fine; anything else is not
    if (order.status === 'paid' && paypalOrder.status === 'COMPLETED') {
      return { status: 200, body: { status: 'paid', order_id: order.id } };
    }
    throw new CheckoutError(409, 'This order is not awaiting payment');
  }

  if (paypalOrder.status === 'APPROVED') {
    const captureResponse = await deps.fetch(`${orderUrl}/capture`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        Prefer: 'return=representation',
        'PayPal-Request-Id': `capture-${paypalOrderId}`,
      },
    });
    const captured: Json = await captureResponse.json().catch(() => ({}));
    if (!captureResponse.ok) {
      const issue = captured?.details?.[0]?.issue;
      console.error('PayPal capture failed', captureResponse.status, issue ?? captured?.name);
      if (issue === 'INSTRUMENT_DECLINED') {
        throw new CheckoutError(402, 'Your payment method was declined. Please try a different one.', issue);
      }
      throw new CheckoutError(502, 'PayPal could not complete the payment. You have not been charged.', issue);
    }
    paypalOrder = captured;
  } else if (paypalOrder.status !== 'COMPLETED') {
    throw new CheckoutError(400, 'The PayPal payment has not been approved');
  }

  const capture = paypalOrder.purchase_units?.[0]?.payments?.captures?.[0];
  if (!capture?.id) {
    throw new Error('PayPal returned no capture for a completed order');
  }
  if (capture.amount?.currency_code !== CURRENCY || toPence(capture.amount?.value) !== toPence(order.total)) {
    // Money moved but not the amount we asked for: needs a human
    console.error('PayPal capture amount mismatch', capture.id, capture.amount, order.total);
    throw new CheckoutError(409, 'The amount PayPal captured does not match the order. Please contact us before trying again.');
  }

  let paymentStatus: 'completed' | 'pending';
  if (capture.status === 'COMPLETED') {
    paymentStatus = 'completed';
  } else if (capture.status === 'PENDING') {
    paymentStatus = 'pending';
  } else {
    throw new CheckoutError(402, 'PayPal did not complete the payment. Please try again.');
  }

  const orderStatus = await deps.recordPayment({
    orderId: order.id,
    paymentMethod: 'paypal',
    paymentId: capture.id,
    amount: toAmount(capture.amount.value),
    currency: CURRENCY,
    status: paymentStatus,
    details: {
      paypal_order_id: paypalOrder.id ?? paypalOrderId,
      capture_id: capture.id,
      transaction_id: capture.id,
      capture_status: capture.status,
      payer_id: paypalOrder.payer?.payer_id,
      payer_email: paypalOrder.payer?.email_address,
      gross_amount: Number(toAmount(capture.amount.value)),
    },
  });

  return {
    status: 200,
    body: {
      status: paymentStatus === 'completed' && orderStatus === 'paid' ? 'paid' : 'pending',
      order_id: order.id,
    },
  };
}

export async function handleCheckoutAction(deps: CheckoutDeps, body: Json): Promise<CheckoutResult> {
  try {
    if (body?.action === 'create') {
      return await createPayPalOrder(deps, body.order_id);
    }
    if (body?.action === 'capture') {
      return await capturePayPalOrder(deps, body.order_id, body.paypal_order_id);
    }
    throw new CheckoutError(400, 'Unknown action');
  } catch (error) {
    if (error instanceof CheckoutError) {
      return { status: error.status, body: { error: error.message, code: error.code } };
    }
    console.error('PayPal checkout error:', error instanceof Error ? error.message : error);
    return { status: 500, body: { error: 'Payment could not be processed. Please try again.' } };
  }
}
