/**
 * Stripe Card Payment Edge Function
 *
 * The amount is never taken from the browser. Both actions work from an order
 * that already exists in the database:
 *
 * POST { order_id }                                          -> { client_secret, payment_intent_id }
 *   Creates a PaymentIntent for the order's stored total.
 * POST { action: 'confirm', order_id, payment_intent_id }    -> { status: 'paid', order_id }
 *   Checks with Stripe that the intent succeeded for this order and amount,
 *   then records the payment and marks the order paid.
 *
 * Secrets: STRIPE_SECRET_KEY, optional ALLOWED_ORIGINS.
 */

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { getCorsHeaders, jsonResponse } from '../_shared/cors.ts';
import { createOrderStore, type OrderForPayment, type OrderStore } from '../_shared/orders.ts';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAYMENT_INTENT_PATTERN = /^pi_[A-Za-z0-9]{8,64}$/;
const STRIPE_API = 'https://api.stripe.com/v1';

class PaymentError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

const toPence = (value: unknown): number => Math.round(Number(value) * 100);

async function loadCardOrder(store: OrderStore, orderId: unknown): Promise<OrderForPayment> {
  if (typeof orderId !== 'string' || !UUID_PATTERN.test(orderId)) {
    throw new PaymentError(400, 'Invalid order reference');
  }
  const order = await store.getOrder(orderId);
  if (!order) throw new PaymentError(404, 'Order not found');
  if (order.payment_method !== 'card' && order.payment_method !== 'stripe') {
    throw new PaymentError(400, 'This order is not set up for card payment');
  }
  return order;
}

async function createIntent(store: OrderStore, stripeKey: string, orderId: unknown) {
  const order = await loadCardOrder(store, orderId);
  if (order.status !== 'pending') {
    throw new PaymentError(409, 'This order is not awaiting payment');
  }

  const response = await fetch(`${STRIPE_API}/payment_intents`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${stripeKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Idempotency-Key': `order-${order.id}`,
    },
    body: new URLSearchParams({
      amount: String(toPence(order.total)),
      currency: 'gbp',
      receipt_email: order.email,
      'metadata[order_id]': order.id,
    }),
  });

  const intent = await response.json();
  if (!response.ok) {
    console.error('Stripe intent creation failed', response.status, intent?.error?.code);
    throw new PaymentError(502, 'Failed to start card payment');
  }

  return { client_secret: intent.client_secret, payment_intent_id: intent.id };
}

async function confirmIntent(
  store: OrderStore,
  stripeKey: string,
  orderId: unknown,
  paymentIntentId: unknown,
) {
  const order = await loadCardOrder(store, orderId);
  if (typeof paymentIntentId !== 'string' || !PAYMENT_INTENT_PATTERN.test(paymentIntentId)) {
    throw new PaymentError(400, 'Invalid payment reference');
  }

  const response = await fetch(`${STRIPE_API}/payment_intents/${paymentIntentId}`, {
    headers: { Authorization: `Bearer ${stripeKey}` },
  });
  const intent = await response.json();
  if (!response.ok) {
    throw new PaymentError(400, 'Card payment not found');
  }

  if (intent.metadata?.order_id !== order.id) {
    throw new PaymentError(400, 'This card payment does not belong to this order');
  }
  if (intent.status !== 'succeeded') {
    throw new PaymentError(402, 'The card payment has not completed');
  }
  if (intent.currency !== 'gbp' || intent.amount_received !== toPence(order.total)) {
    console.error('Stripe amount mismatch', intent.id, intent.amount_received, order.total);
    throw new PaymentError(409, 'The amount charged does not match the order. Please contact us.');
  }

  const orderStatus = await store.recordPayment({
    orderId: order.id,
    paymentMethod: 'card',
    paymentId: intent.id,
    amount: (intent.amount_received / 100).toFixed(2),
    currency: 'GBP',
    status: 'completed',
    details: {
      payment_intent_id: intent.id,
      payment_method_id: typeof intent.payment_method === 'string' ? intent.payment_method : undefined,
    },
  });

  return { status: orderStatus === 'paid' ? 'paid' : 'pending', order_id: order.id };
}

serve(async (req) => {
  const corsHeaders = getCorsHeaders(req.headers.get('origin'));
  if (!corsHeaders) {
    return new Response(JSON.stringify({ error: 'Origin not allowed' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405, corsHeaders);
  }

  const stripeKey = Deno.env.get('STRIPE_SECRET_KEY');
  if (!stripeKey) {
    console.error('STRIPE_SECRET_KEY is not set');
    return jsonResponse({ error: 'Payment processing unavailable' }, 503, corsHeaders);
  }

  try {
    const body = await req.json();
    const store = createOrderStore();
    const result = body?.action === 'confirm'
      ? await confirmIntent(store, stripeKey, body.order_id, body.payment_intent_id)
      : await createIntent(store, stripeKey, body?.order_id);
    return jsonResponse(result, 200, corsHeaders);
  } catch (error) {
    if (error instanceof PaymentError) {
      return jsonResponse({ error: error.message }, error.status, corsHeaders);
    }
    console.error('Card payment error:', error instanceof Error ? error.message : error);
    return jsonResponse({ error: 'Payment processing failed' }, 500, corsHeaders);
  }
});
