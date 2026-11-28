-- Restrict product admin functions to admins and the service role
--
-- PROBLEM:
-- create_product / update_product only rejected callers that were logged in
-- and not admin ("auth.uid() IS NOT NULL AND NOT is_admin()"). An anonymous
-- visitor has auth.uid() = NULL, so they passed the check, and the
-- woolwitch_api default privileges grant EXECUTE on every function to anon.
-- Result: anyone holding the public anon key could create or edit products.
--
-- FIX:
-- 1. The functions now allow a caller only if it is the service role
--    (JWT role claim) or an authenticated admin.
-- 2. EXECUTE on all admin functions is revoked from PUBLIC and anon.
-- 3. Functions created from now on are opt-in: neither PUBLIC nor anon gets
--    EXECUTE by default, so each migration must grant access explicitly.

-- ========================================
-- HELPER: admin or service role
-- ========================================

CREATE OR REPLACE FUNCTION woolwitch.is_admin_or_service()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = woolwitch, auth, pg_catalog
AS $$
  SELECT COALESCE(auth.jwt() ->> 'role', '') = 'service_role'
      OR woolwitch.is_admin();
$$;

REVOKE ALL ON FUNCTION woolwitch.is_admin_or_service() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION woolwitch.is_admin_or_service() TO authenticated, anon, service_role;

COMMENT ON FUNCTION woolwitch.is_admin_or_service() IS
  'True for the service role (JWT role claim) or an authenticated admin. Anonymous callers are never allowed.';

-- ========================================
-- create_product
-- ========================================

CREATE OR REPLACE FUNCTION woolwitch_api.create_product(
  p_name text,
  p_description text,
  p_price numeric,
  p_image_url text,
  p_category text,
  p_stock_quantity integer DEFAULT 0,
  p_delivery_charge numeric DEFAULT 0,
  p_is_available boolean DEFAULT true,
  p_sort_order integer DEFAULT NULL,
  p_price_max numeric DEFAULT NULL,
  p_custom_properties jsonb DEFAULT NULL
)
RETURNS uuid
SECURITY DEFINER
SET search_path = woolwitch, woolwitch_api, public
LANGUAGE plpgsql
AS $$
DECLARE
  v_product_id uuid;
  v_sort_order integer;
BEGIN
  IF NOT woolwitch.is_admin_or_service() THEN
    RAISE EXCEPTION 'Only admins can create products';
  END IF;

  -- Calculate sort_order if not provided
  IF p_sort_order IS NULL THEN
    SELECT COALESCE(MAX(sort_order), 0) + 1 INTO v_sort_order
    FROM woolwitch.products;
  ELSE
    v_sort_order := p_sort_order;
  END IF;

  INSERT INTO woolwitch.products (
    name,
    description,
    price,
    image_url,
    category,
    stock_quantity,
    delivery_charge,
    is_available,
    sort_order,
    price_max,
    custom_properties
  ) VALUES (
    p_name,
    p_description,
    p_price,
    p_image_url,
    p_category,
    p_stock_quantity,
    p_delivery_charge,
    p_is_available,
    v_sort_order,
    p_price_max,
    p_custom_properties
  ) RETURNING id INTO v_product_id;

  RETURN v_product_id;
END;
$$;

-- ========================================
-- update_product
-- ========================================

CREATE OR REPLACE FUNCTION woolwitch_api.update_product(
  p_product_id uuid,
  p_name text,
  p_description text,
  p_price numeric,
  p_image_url text,
  p_category text,
  p_stock_quantity integer DEFAULT 0,
  p_delivery_charge numeric DEFAULT 0,
  p_is_available boolean DEFAULT true,
  p_sort_order integer DEFAULT NULL,
  p_price_max numeric DEFAULT NULL,
  p_custom_properties jsonb DEFAULT NULL
)
RETURNS void
SECURITY DEFINER
SET search_path = woolwitch, woolwitch_api, public
LANGUAGE plpgsql
AS $$
BEGIN
  IF NOT woolwitch.is_admin_or_service() THEN
    RAISE EXCEPTION 'Only admins can update products';
  END IF;

  UPDATE woolwitch.products
  SET
    name = p_name,
    description = p_description,
    price = p_price,
    image_url = p_image_url,
    category = p_category,
    stock_quantity = p_stock_quantity,
    delivery_charge = p_delivery_charge,
    is_available = p_is_available,
    sort_order = COALESCE(p_sort_order, sort_order),
    price_max = p_price_max,
    custom_properties = p_custom_properties
  WHERE id = p_product_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product not found';
  END IF;
END;
$$;

-- ========================================
-- PERMISSIONS: no anonymous access to admin functions
-- ========================================

-- Covers every overload of each admin function, so no stale signature is missed.
DO $$
DECLARE
  v_func regprocedure;
BEGIN
  FOR v_func IN
    SELECT p.oid::regprocedure
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'woolwitch_api'
      AND p.proname IN (
        'create_product',
        'update_product',
        'delete_product',
        'update_product_sort_orders',
        'update_order_status',
        'update_payment_status',
        'get_all_orders'
      )
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon', v_func);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated, service_role', v_func);
  END LOOP;
END;
$$;

-- Make function access opt-in for anything created after this migration.
-- PostgreSQL grants EXECUTE on every new function to PUBLIC (which includes
-- anon) unless that default is removed for the creating role; a per-schema
-- revoke cannot override it. Existing functions keep their current grants.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA woolwitch_api
  REVOKE EXECUTE ON FUNCTIONS FROM anon;

COMMENT ON FUNCTION woolwitch_api.create_product IS 'Create product (admin or service role only)';
COMMENT ON FUNCTION woolwitch_api.update_product IS 'Update product (admin or service role only)';
