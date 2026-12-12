/**
 * Vercel Edge Function: GET /api/geo → { country: string | null }
 *
 * Returns the visitor's ISO 3166-1 alpha-2 country code from the
 * `x-vercel-ip-country` header that Vercel sets on every request.
 * The consent banner uses this to decide whether to show itself.
 *
 * No logs, no PII stored. The response is not cached so each user
 * gets their own country.
 */
export const config = { runtime: 'edge' }

export default function handler(request: Request) {
  const country = request.headers.get('x-vercel-ip-country') ?? null
  return new Response(JSON.stringify({ country }), {
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
  })
}
