-- Order rate limiting and removal of the client-side payment record path
--
-- 1. Order rate limiting. check_order_rate_limit() existed but nothing called
--    it (its trigger was dropped when it was changed to return boolean), and
--    its only rule was a shared cap of 50 guest orders an hour, which one
--    visitor could use up to block guest checkout for everyone.
--    create_order now calls it, and the limits are per caller:
--      - guests:        10 orders per hour per IP address
--      - signed-in:     20 orders per hour per account
--      - all guests:   300 orders per hour (backstop if the IP is unknown)
--    Admins and the service role are not limited.
--
-- 2. create_payment is no longer callable from the browser. Payments are now
--    recorded only by record_verified_payment after the provider confirms
--    them, so nothing legitimate uses the old path, and it let anyone attach
--    made-up "pending" payment rows to guest orders.

-- ========================================
-- CALLER IP ADDRESS
-- ========================================

-- The address of the caller as reported by the API gateway. cf-connecting-ip
-- is set by the edge and cannot be supplied by the client; x-forwarded-for is
-- the fallback (local development).
CREATE OR REPLACE FUNCTION woolwitch.request_ip()
RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog
AS $$
DECLARE
  v_headers json;
  v_ip text;
BEGIN
  BEGIN
    v_headers := NULLIF(current_setting('request.headers', true), '')::json;
  EXCEPTION WHEN OTHERS THEN
    RETURN NULL;
  END;

  IF v_headers IS NULL THEN
    RETURN NULL;
  END IF;

  v_ip := NULLIF(btrim(v_headers ->> 'cf-connecting-ip'), '');
  IF v_ip IS NULL THEN
    v_ip := NULLIF(btrim(split_part(COALESCE(v_headers ->> 'x-forwarded-for', ''), ',', 1)), '');
  END IF;

  RETURN left(v_ip, 64);
END;
$$;

REVOKE ALL ON FUNCTION woolwitch.request_ip() FROM PUBLIC;

-- ========================================
-- RECORD THE CALLER IP WITH EACH ORDER
-- ========================================

CREATE OR REPLACE FUNCTION woolwitch.log_order_creation()
RETURNS trigger AS $$
BEGIN
  INSERT INTO woolwitch.audit_log (
    event_type,
    table_name,
    record_id,
    user_id,
    event_data,
    ip_address
  ) VALUES (
    'order_created',
    'orders',
    NEW.id,
    NEW.user_id,
    jsonb_build_object(
      'email', NEW.email,
      'total', NEW.total,
      'payment_method', NEW.payment_method,
      'is_anonymous', NEW.user_id IS NULL
    ),
    woolwitch.request_ip()
  );

  -- The address is only needed for the hourly rate limit; drop it after 30 days
  UPDATE woolwitch.audit_log
  SET ip_address = NULL
  WHERE event_type = 'order_created'
    AND ip_address IS NOT NULL
    AND created_at < (now() - interval '30 days');

  RETURN NEW;
END;
$$ LANGUAGE plpgsql
   SECURITY DEFINER
   SET search_path = woolwitch, pg_catalog;

CREATE INDEX IF NOT EXISTS idx_audit_log_order_ip
  ON woolwitch.audit_log (ip_address, created_at DESC)
  WHERE event_type = 'order_created';

-- ========================================
-- RATE LIMIT
-- ========================================

CREATE OR REPLACE FUNCTION woolwitch.check_order_rate_limit()
RETURNS boolean AS $$
DECLARE
  v_user_id uuid := auth.uid();
  v_ip text;
  v_count integer;
BEGIN
  IF woolwitch.is_admin_or_service() THEN
    RETURN true;
  END IF;

  IF v_user_id IS NOT NULL THEN
    SELECT COUNT(*) INTO v_count
    FROM woolwitch.orders
    WHERE user_id = v_user_id
      AND created_at > (now() - interval '1 hour');

    IF v_count >= 20 THEN
      RAISE EXCEPTION 'Too many orders in a short time. Please try again later.';
    END IF;

    RETURN true;
  END IF;

  v_ip := woolwitch.request_ip();
  IF v_ip IS NOT NULL THEN
    SELECT COUNT(*) INTO v_count
    FROM woolwitch.audit_log
    WHERE event_type = 'order_created'
      AND ip_address = v_ip
      AND user_id IS NULL
      AND created_at > (now() - interval '1 hour');

    IF v_count >= 10 THEN
      RAISE EXCEPTION 'Too many orders in a short time. Please try again later or sign in.';
    END IF;
  END IF;

  -- Backstop across all guests
  SELECT COUNT(*) INTO v_count
  FROM woolwitch.orders
  WHERE user_id IS NULL
    AND created_at > (now() - interval '1 hour');

  IF v_count >= 300 THEN
    RAISE EXCEPTION 'Rate limit exceeded. Please try again later or sign in.';
  END IF;

  RETURN true;
END;
$$ LANGUAGE plpgsql
   SECURITY DEFINER
   SET search_path = woolwitch, auth, pg_catalog;

-- ========================================
-- create_order: enforce the rate limit
-- ========================================
-- Unchanged from 20260112190029 apart from the rate limit call and the item
-- count check at the top.

CREATE OR REPLACE FUNCTION woolwitch_api.create_order(
  p_email text,
  p_full_name text,
  p_address jsonb,
  p_subtotal numeric,
  p_delivery_total numeric,
  p_total numeric,
  p_payment_method text,
  p_order_items jsonb
)
RETURNS uuid AS $$
DECLARE
  v_order_id uuid;
  v_user_id uuid;
  v_item jsonb;
  v_calculated_subtotal numeric := 0;
  v_calculated_delivery numeric := 0;
  v_product_price numeric;
  v_product_delivery numeric;
  v_product_available boolean;
BEGIN
  -- Refuse callers who are creating orders faster than a real customer would
  PERFORM woolwitch.check_order_rate_limit();

  IF jsonb_typeof(p_order_items) IS DISTINCT FROM 'array'
     OR jsonb_array_length(p_order_items) = 0
     OR jsonb_array_length(p_order_items) > 100 THEN
    RAISE EXCEPTION 'An order must contain between 1 and 100 items';
  END IF;

  -- Get current user ID (may be null for anonymous orders)
  v_user_id := auth.uid();
  
  -- Validate all products and calculate totals from database
  FOR v_item IN SELECT * FROM jsonb_array_elements(p_order_items)
  LOOP
    -- Get actual product price and delivery charge from database
    SELECT price, delivery_charge, is_available 
    INTO v_product_price, v_product_delivery, v_product_available
    FROM woolwitch.products
    WHERE id = (v_item->>'product_id')::uuid;
    
    -- Ensure product exists and is available
    IF v_product_price IS NULL THEN
      RAISE EXCEPTION 'Product % not found', v_item->>'product_id';
    END IF;
    
    IF NOT v_product_available THEN
      RAISE EXCEPTION 'Product % is not available', v_item->>'product_name';
    END IF;
    
    -- Calculate running totals using database prices
    v_calculated_subtotal := v_calculated_subtotal + (v_product_price * (v_item->>'quantity')::integer);
    v_calculated_delivery := v_calculated_delivery + (COALESCE(v_product_delivery, 0) * (v_item->>'quantity')::integer);
  END LOOP;
  
  -- Validate that submitted totals match calculated totals (within 0.01 for rounding)
  IF ABS(v_calculated_subtotal - p_subtotal) > 0.01 THEN
    RAISE EXCEPTION 'Submitted subtotal % does not match calculated subtotal %', p_subtotal, v_calculated_subtotal;
  END IF;
  
  IF ABS(v_calculated_delivery - p_delivery_total) > 0.01 THEN
    RAISE EXCEPTION 'Submitted delivery total % does not match calculated delivery total %', p_delivery_total, v_calculated_delivery;
  END IF;
  
  IF ABS((v_calculated_subtotal + v_calculated_delivery) - p_total) > 0.01 THEN
    RAISE EXCEPTION 'Submitted total % does not match calculated total %', p_total, (v_calculated_subtotal + v_calculated_delivery);
  END IF;
  
  -- Create order with validated totals
  INSERT INTO woolwitch.orders (
    user_id,
    email,
    full_name,
    address,
    subtotal,
    delivery_total,
    total,
    status,
    payment_method
  ) VALUES (
    v_user_id,
    p_email,
    p_full_name,
    p_address,
    v_calculated_subtotal,  -- Use calculated value
    v_calculated_delivery,  -- Use calculated value
    v_calculated_subtotal + v_calculated_delivery,  -- Use calculated value
    'pending',
    p_payment_method
  )
  RETURNING id INTO v_order_id;
  
  -- Create order items using validated database prices
  FOR v_item IN SELECT * FROM jsonb_array_elements(p_order_items)
  LOOP
    -- Get prices again for insert (ensures consistency)
    SELECT price, delivery_charge 
    INTO v_product_price, v_product_delivery
    FROM woolwitch.products
    WHERE id = (v_item->>'product_id')::uuid;
    
    INSERT INTO woolwitch.order_items (
      order_id,
      product_id,
      product_name,
      product_price,
      quantity,
      delivery_charge
    ) VALUES (
      v_order_id,
      (v_item->>'product_id')::uuid,
      v_item->>'product_name',
      v_product_price,  -- Use database price
      (v_item->>'quantity')::integer,
      COALESCE(v_product_delivery, 0)  -- Use database delivery charge
    );
  END LOOP;
  
  RETURN v_order_id;
END;
$$ LANGUAGE plpgsql 
   SECURITY DEFINER
   SET search_path = woolwitch, woolwitch_api, auth, pg_catalog;

-- ========================================
-- create_payment: server only
-- ========================================

REVOKE ALL ON FUNCTION woolwitch_api.create_payment(uuid, text, text, numeric, text, jsonb, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION woolwitch_api.create_payment(uuid, text, text, numeric, text, jsonb, jsonb)
  TO service_role;

COMMENT ON FUNCTION woolwitch.check_order_rate_limit() IS 'Per-IP (guests) and per-account order rate limit, called by create_order';
COMMENT ON FUNCTION woolwitch_api.create_order IS 'Creates order with rate limiting and server-side price validation against the product table';
COMMENT ON FUNCTION woolwitch_api.create_payment IS 'Legacy payment record insert (service role only); payments are recorded by record_verified_payment';
