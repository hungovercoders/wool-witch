/**
 * PayPal Checkout Edge Function
 *
 * POST { action: 'create',  order_id }                  -> { paypal_order_id }
 * POST { action: 'capture', order_id, paypal_order_id } -> { status: 'paid' | 'pending', order_id }
 *
 * Secrets:
 *   PAYPAL_CLIENT_ID      - same PayPal app as the site's VITE_PAYPAL_CLIENT_ID
 *   PAYPAL_CLIENT_SECRET  - that app's secret (never exposed to the browser)
 *   PAYPAL_ENV            - 'live' (default) or 'sandbox'
 *   ALLOWED_ORIGINS       - optional, comma-separated site origins
 */

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { getCorsHeaders, jsonResponse } from '../_shared/cors.ts';
import { createOrderStore } from '../_shared/orders.ts';
import { handleCheckoutAction } from './handler.ts';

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

  const clientId = Deno.env.get('PAYPAL_CLIENT_ID');
  const clientSecret = Deno.env.get('PAYPAL_CLIENT_SECRET');
  if (!clientId || !clientSecret) {
    console.error('PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET are not set');
    return jsonResponse({ error: 'PayPal payments are not available right now.' }, 503, corsHeaders);
  }

  const baseUrl = Deno.env.get('PAYPAL_ENV') === 'sandbox'
    ? 'https://api-m.sandbox.paypal.com'
    : 'https://api-m.paypal.com';

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: 'Invalid request' }, 400, corsHeaders);
  }

  try {
    const store = createOrderStore();
    const result = await handleCheckoutAction(
      {
        fetch: (input, init) => fetch(input, init),
        paypal: { clientId, clientSecret, baseUrl },
        getOrder: store.getOrder,
        recordPayment: store.recordPayment,
      },
      body,
    );
    return jsonResponse(result.body, result.status, corsHeaders);
  } catch (error) {
    console.error('PayPal checkout setup error:', error instanceof Error ? error.message : error);
    return jsonResponse({ error: 'Payment could not be processed. Please try again.' }, 500, corsHeaders);
  }
});
