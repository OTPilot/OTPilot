import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

/**
 * A local site: `/` is a sign-in form (the helpers' loginItem credentials),
 * signing in sets a session cookie and shows a signed-in page. `/wait` is a
 * sign-in whose answer never comes (`onWaiting` is called when it's asked).
 * `/slow` signs in like `/`, answering after 1.5 s.
 */
export function signInFixture(onWaiting?: () => void): Promise<{ base: string; server: Server }> {
  const page = (body: string) => `<!doctype html><html><head><title>Acme</title></head><body>${body}</body></html>`
  const form = (action: string) => `<form method="post" action="${action}"><input name="email" type="email" autocomplete="username"><input type="password" name="pw" autocomplete="current-password"><button>Sign in</button></form>`
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url || '/', 'http://x')
    let data = ''
    for await (const c of req) data += c
    const body = new URLSearchParams(data)
    const html = (b: string, headers: Record<string, string> = {}) => { res.writeHead(200, { 'content-type': 'text/html', ...headers }); res.end(page(b)) }
    if (url.pathname === '/') return html(form('/login'))
    if (url.pathname === '/login' && req.method === 'POST') return body.get('email') === 'ops@acme.io' && body.get('pw') === 'hunter2-secret'
      ? html('<h1>Dashboard</h1><a href="/logout">Sign out</a>', { 'set-cookie': 'session=signed-in; Path=/' })
      : html(form('/login'))
    if (url.pathname === '/slow') return html(form('/slow-login'))
    if (url.pathname === '/slow-login' && req.method === 'POST') {
      await new Promise(r => setTimeout(r, 1500))
      return body.get('email') === 'ops@acme.io' && body.get('pw') === 'hunter2-secret'
        ? html('<h1>Dashboard</h1><a href="/logout">Sign out</a>', { 'set-cookie': 'session=signed-in; Path=/' })
        : html(form('/slow-login'))
    }
    if (url.pathname === '/wait') return html(form('/wait-login'))
    if (url.pathname === '/wait-login') { onWaiting?.(); return } // never answered
    res.writeHead(404); res.end()
  })
  return new Promise((resolve, reject) => {
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => resolve({ base: `http://127.0.0.1:${(server.address() as { port: number }).port}/`, server }))
  })
}
