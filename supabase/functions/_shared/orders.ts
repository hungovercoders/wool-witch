// Database access for payment functions, using the service role.
// Goes through woolwitch_api functions that only the service role may call.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

export interface OrderForPayment {
  id: string;
  email: string;
  full_name: string;
  address: { address?: string; city?: string; postcode?: string } | null;
  subtotal: number;
  delivery_total: number;
  total: number;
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

export interface OrderStore {
  getOrder(orderId: string): Promise<OrderForPayment | null>;
  recordPayment(payment: VerifiedPayment): Promise<string>;
}

export function createOrderStore(): OrderStore {
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error('Missing Supabase configuration');
  }

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    db: { schema: 'woolwitch_api' },
    auth: { persistSession: false, autoRefreshToken: false },
  });

  return {
    async getOrder(orderId) {
      const { data, error } = await supabase.rpc('get_order_for_payment', {
        p_order_id: orderId,
      });
      if (error) throw new Error(`Order lookup failed: ${error.message}`);
      return data && data.length > 0 ? (data[0] as OrderForPayment) : null;
    },

    async recordPayment(payment) {
      const { data, error } = await supabase.rpc('record_verified_payment', {
        p_order_id: payment.orderId,
        p_payment_method: payment.paymentMethod,
        p_payment_id: payment.paymentId,
        p_amount: payment.amount,
        p_currency: payment.currency,
        p_status: payment.status,
        p_details: payment.details,
      });
      if (error) throw new Error(`Recording payment failed: ${error.message}`);
      return data as string;
    },
  };
}
