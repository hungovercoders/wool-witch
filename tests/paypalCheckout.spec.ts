import { test, expect } from '@playwright/test';
import {
  handleCheckoutAction,
  type CheckoutDeps,
  type OrderForPayment,
  type VerifiedPayment,
} from '../supabase/functions/paypal-checkout/handler';

/**
 * Unit tests for the PayPal checkout Edge Function logic.
 *
 * No browser or network: PayPal and the database are replaced with fakes so
 * the checks that keep payments honest can be exercised directly.
 */

const ORDER_ID = '11111111-2222-3333-4444-555555555555';
const OTHER_ORDER_ID = '99999999-2222-3333-4444-555555555555';
const PAYPAL_ORDER_ID = '5O190127TN364715T';

interface FakePayPalOrder {
  id: string;
  status: string;
  custom_id: string;
  value: string;
  currency: string;
  captureStatus?: string;
  capturedValue?: string;
}

function makeOrder(overrides: Partial<OrderForPayment> = {}): OrderForPayment {
  return {
    id: ORDER_ID,
    email: 'buyer@example.com',
    full_name: 'Test Buyer',
    address: { address: '1 Yarn Lane', city: 'Cardiff', postcode: 'CF10 1AA' },
    subtotal: 45,
    delivery_total: 3.5,
    total: 48.5,
    status: 'pending',
    payment_method: 'paypal',
    ...overrides,
  };
}

function setup(order: OrderForPayment | null, paypalOrders: FakePayPalOrder[] = []) {
  const recorded: VerifiedPayment[] = [];
  const requests: { method: string; url: string; body?: unknown }[] = [];
  const store = new Map(paypalOrders.map((o) => [o.id, o]));
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  const represent = (o: FakePayPalOrder) => ({
    id: o.id,
    status: o.status,
    payer: { payer_id: 'PAYER123', email_address: 'buyer@example.com' },
    purchase_units: [{
      custom_id: o.custom_id,
      amount: { currency_code: o.currency, value: o.value },
      payments: o.status === 'COMPLETED'
        ? {
          captures: [{
            id: `CAP-${o.id}`,
            status: o.captureStatus ?? 'COMPLETED',
            amount: { currency_code: o.currency, value: o.capturedValue ?? o.value },
          }],
        }
        : undefined,
    }],
  });

  const deps: CheckoutDeps = {
    paypal: { clientId: 'id', clientSecret: 'secret', baseUrl: 'https://paypal.test' },
    getOrder: async (id) => (order && order.id === id ? order : null),
    recordPayment: async (payment) => {
      recorded.push(payment);
      return payment.status === 'completed' ? 'paid' : 'pending';
    },
    fetch: async (url, init) => {
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' && init.body.startsWith('{') ? JSON.parse(init.body) : undefined;
      requests.push({ method, url, body });
      const path = url.replace('https://paypal.test', '');

      if (path === '/v1/oauth2/token') return json(200, { access_token: 'token' });

      if (path === '/v2/checkout/orders' && method === 'POST') {
        const unit = body.purchase_units[0];
        const created: FakePayPalOrder = {
          id: PAYPAL_ORDER_ID,
          status: 'CREATED',
          custom_id: unit.custom_id,
          value: unit.amount.value,
          currency: unit.amount.currency_code,
        };
        store.set(created.id, created);
        return json(201, { id: created.id, status: 'CREATED' });
      }

      const match = path.match(/^\/v2\/checkout\/orders\/([^/]+)(\/capture)?$/);
      const found = match ? store.get(match[1]) : undefined;
      if (!match || !found) return json(404, { name: 'RESOURCE_NOT_FOUND' });
      if (match[2]) {
        if (found.status !== 'APPROVED') {
          return json(422, { name: 'UNPROCESSABLE_ENTITY', details: [{ issue: 'ORDER_NOT_APPROVED' }] });
        }
        found.status = 'COMPLETED';
      }
      return json(200, represent(found));
    },
  };

  return { deps, recorded, requests };
}

const approved = (overrides: Partial<FakePayPalOrder> = {}): FakePayPalOrder => ({
  id: PAYPAL_ORDER_ID,
  status: 'APPROVED',
  custom_id: ORDER_ID,
  value: '48.50',
  currency: 'GBP',
  ...overrides,
});

const capture = (deps: CheckoutDeps, orderId = ORDER_ID) =>
  handleCheckoutAction(deps, { action: 'capture', order_id: orderId, paypal_order_id: PAYPAL_ORDER_ID });

test.describe('PayPal checkout function', () => {
  test('create charges the stored order total, whatever the caller sends', async () => {
    const { deps, requests } = setup(makeOrder());
    const result = await handleCheckoutAction(deps, { action: 'create', order_id: ORDER_ID, amount: 0.01, total: 0.01 });

    expect(result.status).toBe(200);
    expect(result.body.paypal_order_id).toBe(PAYPAL_ORDER_ID);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const unit = (requests.find((r) => r.url.endsWith('/v2/checkout/orders'))!.body as any).purchase_units[0];
    expect(unit.amount.value).toBe('48.50');
    expect(unit.amount.currency_code).toBe('GBP');
    expect(unit.custom_id).toBe(ORDER_ID);
  });

  test('create refuses unknown, already paid and non-PayPal orders', async () => {
    expect((await handleCheckoutAction(setup(null).deps, { action: 'create', order_id: ORDER_ID })).status).toBe(404);
    expect((await handleCheckoutAction(setup(makeOrder({ status: 'paid' })).deps, { action: 'create', order_id: ORDER_ID })).status).toBe(409);
    expect((await handleCheckoutAction(setup(makeOrder({ payment_method: 'card' })).deps, { action: 'create', order_id: ORDER_ID })).status).toBe(400);
    expect((await handleCheckoutAction(setup(makeOrder()).deps, { action: 'create', order_id: 'not-a-uuid' })).status).toBe(400);
  });

  test('capture of an approved matching payment records it and reports paid', async () => {
    const { deps, recorded } = setup(makeOrder(), [approved()]);
    const result = await capture(deps);

    expect(result.status).toBe(200);
    expect(result.body.status).toBe('paid');
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      orderId: ORDER_ID,
      paymentMethod: 'paypal',
      paymentId: `CAP-${PAYPAL_ORDER_ID}`,
      amount: '48.50',
      currency: 'GBP',
      status: 'completed',
    });
  });

  test('capture refuses a PayPal payment for a smaller amount, before taking money', async () => {
    const { deps, recorded, requests } = setup(makeOrder(), [approved({ value: '0.30' })]);
    const result = await capture(deps);

    expect(result.status).toBe(400);
    expect(recorded).toHaveLength(0);
    expect(requests.some((r) => r.url.endsWith('/capture'))).toBe(false);
  });

  test('capture refuses a PayPal payment made for a different order', async () => {
    const { deps, recorded, requests } = setup(makeOrder(), [approved({ custom_id: OTHER_ORDER_ID })]);
    const result = await capture(deps);

    expect(result.status).toBe(400);
    expect(recorded).toHaveLength(0);
    expect(requests.some((r) => r.url.endsWith('/capture'))).toBe(false);
  });

  test('capture refuses the wrong currency, unapproved and unknown PayPal orders', async () => {
    for (const paypalOrder of [approved({ currency: 'USD' }), approved({ status: 'CREATED' })]) {
      const { deps, recorded } = setup(makeOrder(), [paypalOrder]);
      expect((await capture(deps)).status).toBe(400);
      expect(recorded).toHaveLength(0);
    }
    const { deps, recorded } = setup(makeOrder(), []);
    expect((await capture(deps)).status).toBe(400);
    expect(recorded).toHaveLength(0);
  });

  test('a payment PayPal is still reviewing is recorded as pending, not paid', async () => {
    const { deps, recorded } = setup(makeOrder(), [approved({ captureStatus: 'PENDING' })]);
    const result = await capture(deps);

    expect(result.status).toBe(200);
    expect(result.body.status).toBe('pending');
    expect(recorded[0].status).toBe('pending');
  });

  test('repeating capture after success does not capture or record again', async () => {
    const { deps, recorded, requests } = setup(makeOrder({ status: 'paid' }), [approved({ status: 'COMPLETED' })]);
    const result = await capture(deps);

    expect(result.status).toBe(200);
    expect(result.body.status).toBe('paid');
    expect(recorded).toHaveLength(0);
    expect(requests.some((r) => r.url.endsWith('/capture'))).toBe(false);
  });

  test('an already captured payment whose record was lost is recorded on retry', async () => {
    const { deps, recorded, requests } = setup(makeOrder(), [approved({ status: 'COMPLETED' })]);
    const result = await capture(deps);

    expect(result.body.status).toBe('paid');
    expect(recorded).toHaveLength(1);
    expect(requests.some((r) => r.url.endsWith('/capture'))).toBe(false);
  });

  test('unknown actions are rejected', async () => {
    const { deps } = setup(makeOrder());
    expect((await handleCheckoutAction(deps, { action: 'refund', order_id: ORDER_ID })).status).toBe(400);
  });
});
