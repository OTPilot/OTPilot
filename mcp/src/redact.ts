// Scrubs the secrets a tool used from any text it returns to the agent — as
// typed, and the encodings a command could print them in.
/** encodeURIComponent, which throws on a lone UTF-16 surrogate: then the well-formed text's encoding. */
function uriEncoded(s: string): string {
  try { return encodeURIComponent(s) } catch { return encodeURIComponent(s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD')) }
}

export function variants(secret: string): string[] {
  if (secret.length < 4) return [secret].filter(Boolean)
  const buf = Buffer.from(secret, 'utf8')
  return [...new Set([
    secret,
    buf.toString('base64'),
    buf.toString('base64').replace(/=+$/, ''),
    buf.toString('base64url'),
    uriEncoded(secret),
    buf.toString('hex'),
    JSON.stringify(secret).slice(1, -1),
  ])].filter(v => v.length >= 4 || v === secret)
}

export function redact(text: string, secrets: string[]): string {
  const all = secrets.flatMap(variants).filter(Boolean).sort((a, b) => b.length - a.length)
  let out = text
  for (const v of all) out = out.split(v).join('[REDACTED]')
  return out
}
