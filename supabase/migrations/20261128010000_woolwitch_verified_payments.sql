-- Server-verified payments
--
-- PROBLEM:
-- Nothing tied a real payment to an order. The browser created and captured
-- the payment itself, then told the database it had paid. The amount charged
-- was whatever the browser asked for.
--
-- FIX:
-- Payment Edge Functions (running with the service role) now read the order
-- total from the database, create and capture the payment with the provider,
-- and only then record it here. These two functions are the only way an order
-- becomes 'paid' without an admin, and only the service role can call them.

-- ========================================
-- HELPER: service role only
-- ========================================

CREATE OR REPLACE FUNCTION woolwitch.is_service_role()
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = auth, pg_catalog
AS $$
  SELECT COALESCE(auth.jwt() ->> 'role', '') = 'service_role';
$$;

REVOKE ALL ON FUNCTION woolwitch.is_service_role() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION woolwitch.is_service_role() TO authenticated, anon, service_role;

-- ========================================
-- get_order_for_payment
-- ========================================

CREATE OR REPLACE FUNCTION woolwitch_api.get_order_for_payment(p_order_id uuid)
RETURNS TABLE (
  id uuid,
  email text,
  full_name text,
  address jsonb,
  subtotal numeric,
  delivery_total numeric,
  total numeric,
  status text,
  payment_method text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = woolwitch, woolwitch_api, auth, pg_catalog
AS $$
BEGIN
  IF NOT woolwitch.is_service_role() THEN
    RAISE EXCEPTION 'Service role required';
  END IF;

  RETURN QUERY
  SELECT o.id, o.email, o.full_name, o.address,
         o.subtotal, o.delivery_total, o.total,
         o.status, o.payment_method
  FROM woolwitch.orders o
  WHERE o.id = p_order_id;
END;
$$;

-- ========================================
-- record_verified_payment
-- ========================================

-- Records a payment the server has confirmed with the provider.
-- 'completed' marks a pending order as paid; 'pending' (provider is still
-- reviewing the payment) records the payment but leaves the order unpaid.
-- Safe to call twice for the same payment. Returns the resulting order status.
CREATE OR REPLACE FUNCTION woolwitch_api.record_verified_payment(
  p_order_id uuid,
  p_payment_method text,
  p_payment_id text,
  p_amount numeric,
  p_currency text,
  p_status text,
  p_details jsonb DEFAULT NULL
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = woolwitch, woolwitch_api, auth, pg_catalog
AS $$
DECLARE
  v_order_total numeric;
  v_order_status text;
  v_existing_id uuid;
  v_existing_status text;
BEGIN
  IF NOT woolwitch.is_service_role() THEN
    RAISE EXCEPTION 'Service role required';
  END IF;

  IF p_payment_method NOT IN ('paypal', 'card', 'stripe') THEN
    RAISE EXCEPTION 'Invalid payment method: %', p_payment_method;
  END IF;

  IF p_status NOT IN ('completed', 'pending') THEN
    RAISE EXCEPTION 'Invalid verified payment status: %', p_status;
  END IF;

  IF p_payment_id IS NULL OR length(p_payment_id) = 0 THEN
    RAISE EXCEPTION 'Payment id is required';
  END IF;

  -- One provider payment can only ever pay for one order
  PERFORM pg_advisory_xact_lock(hashtext('woolwitch_payment:' || p_payment_id));

  SELECT o.total, o.status INTO v_order_total, v_order_status
  FROM woolwitch.orders o
  WHERE o.id = p_order_id
  FOR UPDATE;

  IF v_order_total IS NULL THEN
    RAISE EXCEPTION 'Order not found';
  END IF;

  IF upper(COALESCE(p_currency, '')) <> 'GBP' THEN
    RAISE EXCEPTION 'Payment currency % does not match order currency GBP', p_currency;
  END IF;

  IF p_amount IS NULL OR p_amount <> v_order_total THEN
    RAISE EXCEPTION 'Payment amount % does not match order total %', p_amount, v_order_total;
  END IF;

  IF EXISTS (
    SELECT 1 FROM woolwitch.payments p
    WHERE p.payment_id = p_payment_id AND p.order_id <> p_order_id
  ) THEN
    RAISE EXCEPTION 'Payment % is already attached to another order', p_payment_id;
  END IF;

  SELECT p.id, p.status INTO v_existing_id, v_existing_status
  FROM woolwitch.payments p
  WHERE p.order_id = p_order_id AND p.payment_id = p_payment_id
  ORDER BY p.created_at
  LIMIT 1;

  IF v_existing_id IS NULL THEN
    INSERT INTO woolwitch.payments (
      order_id, payment_method, payment_id, status, amount, currency,
      paypal_details, stripe_details
    ) VALUES (
      p_order_id, p_payment_method, p_payment_id, p_status, v_order_total, 'GBP',
      CASE WHEN p_payment_method = 'paypal' THEN p_details END,
      CASE WHEN p_payment_method <> 'paypal' THEN p_details END
    );
  ELSIF v_existing_status <> 'completed' THEN
    -- Never downgrade a completed payment
    UPDATE woolwitch.payments
    SET status = p_status,
        paypal_details = CASE WHEN p_payment_method = 'paypal' THEN COALESCE(p_details, paypal_details) ELSE paypal_details END,
        stripe_details = CASE WHEN p_payment_method <> 'paypal' THEN COALESCE(p_details, stripe_details) ELSE stripe_details END,
        updated_at = now()
    WHERE id = v_existing_id;
  END IF;

  IF p_status = 'completed' AND v_order_status = 'pending' THEN
    UPDATE woolwitch.orders
    SET status = 'paid', updated_at = now()
    WHERE id = p_order_id;
    v_order_status := 'paid';
  END IF;

  INSERT INTO woolwitch.audit_log (event_type, table_name, record_id, event_data)
  VALUES (
    'payment_verified',
    'payments',
    p_order_id,
    jsonb_build_object(
      'payment_method', p_payment_method,
      'payment_id', p_payment_id,
      'amount', v_order_total,
      'payment_status', p_status,
      'order_status', v_order_status
    )
  );

  RETURN v_order_status;
END;
$$;

-- ========================================
-- PERMISSIONS: service role only
-- ========================================

REVOKE ALL ON FUNCTION woolwitch_api.get_order_for_payment(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION woolwitch_api.record_verified_payment(uuid, text, text, numeric, text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION woolwitch_api.get_order_for_payment(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION woolwitch_api.record_verified_payment(uuid, text, text, numeric, text, text, jsonb) TO service_role;

COMMENT ON FUNCTION woolwitch_api.get_order_for_payment IS 'Order totals for payment Edge Functions (service role only)';
COMMENT ON FUNCTION woolwitch_api.record_verified_payment IS 'Record a provider-verified payment and mark the order paid (service role only)';
