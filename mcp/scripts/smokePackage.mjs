// Packs the MCP, installs the tarball the way a user would, and checks that it
// runs: the bundled versions are the ones in use, the native keychain module
// loads on this platform (no entry is read), `status` starts and `serve` lists
// its tools, both without access to the computer's keychain.
//   node scripts/smokePackage.mjs [--old]     (after npm ci && npm run build)
// --old installs over a tree that already has old releases of the transitives.
// --tools <file> also writes the tools/list answer.
import { execSync, spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const work = mkdtempSync(join(tmpdir(), 'otpilot-smoke-'))
const project = join(work, 'project')
mkdirSync(project)
const run = (cmd, cwd) => execSync(cmd, { cwd, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' })
const check = (ok, what) => { if (!ok) throw new Error(what); console.log(`ok: ${what}`) }

run(`npm pack --ignore-scripts --loglevel=error --pack-destination "${work}"`, root)
const tarball = join(work, readdirSync(work).find(f => f.endsWith('.tgz')))
writeFileSync(join(project, 'package.json'), '{ "name": "smoke", "version": "1.0.0" }')
const flags = '--no-audit --no-fund'
if (process.argv.includes('--old')) run(`npm install ${flags} hono@4.13.13 @hono/node-server@2.1.5 body-parser@2.3.0 fast-uri@3.1.8 cross-spawn@7.0.6 zod@3.25.76`, project)
run(`npm install ${flags} "${tarball}"`, project)

const installed = join(project, 'node_modules', '@otpilot', 'mcp')
const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')).packages
const wrong = Object.entries(lock).filter(([path, p]) => p.inBundle && JSON.parse(readFileSync(join(installed, path, 'package.json'), 'utf8')).version !== p.version)
check(wrong.length === 0, `npm ${run('npm --version', project).trim()}: every bundled dependency is the locked release`)
const require = createRequire(join(installed, 'dist', 'cli.js'))
for (const id of ['@modelcontextprotocol/sdk/server/mcp.js', 'zod']) check(require.resolve(id).includes(join('@otpilot', 'mcp', 'node_modules')), `${id} resolves inside the package`)
const keyring = await import(pathToFileURL(require.resolve('@napi-rs/keyring')))
check(typeof (keyring.Entry ?? keyring.default?.Entry) === 'function', `@napi-rs/keyring loads on ${process.platform}-${process.arch}`)

// The real keychain is never touched: a launcher points the installed store at
// a temporary folder with the keychain off before loading the CLI, and ends the
// process (KEYCHAIN_ACCESS) if anything imports the keychain module all the same.
const KEYCHAIN_ACCESS = 97
const home = join(work, 'home')
const storeDir = join(home, 'store')
mkdirSync(storeDir, { recursive: true })
const launcher = join(work, 'launcher.mjs')
writeFileSync(launcher, `import * as nodeModule from 'node:module'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const trap = 'data:text/javascript,process.stderr.write("keychain access");process.exit(${KEYCHAIN_ACCESS})'
const resolve = (specifier, context, next) => specifier === '@napi-rs/keyring' ? { url: trap, shortCircuit: true } : next(specifier, context)
// Node 20 has only the off-thread hooks.
if (nodeModule.registerHooks) nodeModule.registerHooks({ resolve })
else nodeModule.register('data:text/javascript,' + encodeURIComponent('const trap = ' + JSON.stringify(trap) + '; export const resolve = ' + resolve))

const [dist, dir, keychain, ...args] = process.argv.slice(2)
const load = file => import(pathToFileURL(join(realpathSync(dist), file)))
const { storeConfig } = await load('store.js')
Object.assign(storeConfig, { dir, keychain: keychain === 'on' })
process.argv = [process.argv[0], join(dist, 'cli.js'), ...args]
await load('cli.js')
`)
const env = { ...process.env, HOME: home, USERPROFILE: home, OTPILOT_PROFILE: 'smoke-test' }
const launch = (command, keychain = 'off') => [launcher, join(installed, 'dist'), storeDir, keychain, command]
const status = keychain => spawnSync(process.execPath, launch('status', keychain), { env, encoding: 'utf8', timeout: 60_000 })
const off = status('off')
check(off.status === 1 && /No agent connected/.test(off.stderr), 'status starts, without the keychain')
// The guard does catch an access: with the keychain on, the store asks for it.
check(status('on').status === KEYCHAIN_ACCESS, 'a keychain access would have failed this check')
writeFileSync(join(storeDir, 'mcp-smoke-test.json'), JSON.stringify({ apiUrl: 'http://127.0.0.1:9', agentId: '00000000-0000-4000-8000-000000000000', name: 'smoke', token: 'otpa_smoke', publicKey: 'AA', privateJwk: {} }), { mode: 0o600 })
writeFileSync(join(storeDir, 'profile-smoke-test'), 'smoke')

const server = spawn(process.execPath, launch('serve'), { env, stdio: ['pipe', 'pipe', 'inherit'] })
const send = message => server.stdin.write(`${JSON.stringify(message)}\n`)
const tools = await new Promise((resolve, reject) => {
  let buffer = ''
  const timer = setTimeout(() => reject(new Error('serve did not answer')), 60_000)
  server.on('exit', code => reject(new Error(`serve exited (${code})`)))
  server.stdout.on('data', data => {
    buffer += data
    for (let end; (end = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(end + 1)) {
      const message = JSON.parse(buffer.slice(0, end))
      if (message.id === 1) { send({ jsonrpc: '2.0', method: 'notifications/initialized' }); send({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) }
      if (message.id === 2) { clearTimeout(timer); resolve(message.result) }
    }
  })
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } } })
})
server.removeAllListeners('exit')
server.kill()
check(tools.tools.length > 0, `serve lists ${tools.tools.length} tools`)
const out = process.argv.indexOf('--tools')
if (out > 0) writeFileSync(process.argv[out + 1], JSON.stringify(tools, null, 1))
console.log(`installed in ${project}`)
