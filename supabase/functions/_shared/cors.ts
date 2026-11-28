// CORS for payment functions.
//
// Set ALLOWED_ORIGINS (comma-separated) to restrict browser callers to the
// site's own origins. When it is not set, any origin is allowed: these
// functions never trust the caller for amounts or payment status, so CORS is
// an extra layer here rather than the control that keeps payments honest.

const ALLOW_HEADERS = 'authorization, x-client-info, apikey, content-type';

export function getCorsHeaders(origin: string | null): Record<string, string> | null {
  const configured = (Deno.env.get('ALLOWED_ORIGINS') ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);

  const base = {
    'Access-Control-Allow-Headers': ALLOW_HEADERS,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
  };

  if (configured.length === 0) {
    return { ...base, 'Access-Control-Allow-Origin': '*' };
  }

  if (!origin || !configured.includes(origin)) {
    return null;
  }

  return { ...base, 'Access-Control-Allow-Origin': origin, Vary: 'Origin' };
}

export function jsonResponse(
  body: unknown,
  status: number,
  corsHeaders: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}
