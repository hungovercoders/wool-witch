/**
 * Payment Service - talks to the payment Edge Functions
 *
 * Payments are created, captured and verified on the server. The browser only
 * passes order references; it never sets an amount or a payment status.
 */

import { supabase } from './supabase';

export type PaymentOutcome = 'paid' | 'pending';

/** Call a payment function and surface the customer-safe error it returns. */
async function invokePaymentFunction<T>(name: string, body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke(name, { body });

  if (error) {
    let message = 'Payment could not be processed. Please try again.';
    const response = (error as { context?: unknown }).context;
    if (response instanceof Response) {
      try {
        const payload = await response.json();
        if (payload && typeof payload.error === 'string') message = payload.error;
      } catch {
        // Keep the generic message
      }
    }
    throw new Error(message);
  }

  return data as T;
}

/** Ask the server to create a PayPal order for the stored total of our order. */
export async function createPayPalOrder(orderId: string): Promise<string> {
  const data = await invokePaymentFunction<{ paypal_order_id?: string }>('paypal-checkout', {
    action: 'create',
    order_id: orderId,
  });
  if (!data?.paypal_order_id) {
    throw new Error('PayPal could not start the payment. Please try again.');
  }
  return data.paypal_order_id;
}

/** Ask the server to capture an approved PayPal order and mark our order paid. */
export async function capturePayPalOrder(orderId: string, paypalOrderId: string): Promise<PaymentOutcome> {
  const data = await invokePaymentFunction<{ status?: PaymentOutcome }>('paypal-checkout', {
    action: 'capture',
    order_id: orderId,
    paypal_order_id: paypalOrderId,
  });
  return data?.status === 'paid' ? 'paid' : 'pending';
}
