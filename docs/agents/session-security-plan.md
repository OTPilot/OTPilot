# Seguridad de las sesiones de `browser_login`: plan de implementación

Estado: **v2, para revisión; no implementado**. 2026-12-18.
Base: `5df6fbbe`, MCP `0.3.16` (SDK `@modelcontextprotocol/sdk` 1.32.1). La extensión prepara 2.1.20; el MCP sale aparte.
Revisado contra el código por dos revisores independientes, uno de Opus y otro de OpenAI; §9 resume qué se tomó de cada uno.

> **Actualización tras #263** (`feat/login-feedback`, mergeado): #263 guarda las sesiones en `~/.otpilot/sessions` (0700/0600, ACL verificadas en Windows, nunca en el cwd, rechaza symlinks). **#263 NO quita `switchToApp`** (se restauró; OTPilot elige la app autenticadora cuando la cuenta tiene TOTP, nunca SMS/email/push/recovery/passkey). El punto de Google 2FA de §6 **no queda sin efecto**: sigue vigente. El PR 1 parte de #263 y agrega cancelación, shutdown de stdin/señales, subdirectorio por agentId, nombre opaco, escritura atómica (staging+rename), `.gitignore`, TTL de 1 h, limpieza periódica, `disconnect` purga sesiones, y exportación por destino (sessionPolicy).

## 1. El problema, en una línea por causa

| # | Causa | Dónde |
|---|---|---|
| C1 | La sesión se guarda en `<cwd>/.otpilot/`: dentro del repo del agente. | `browser.ts:390-399` |
| C2 | La llamada se cancela y el login sigue igual. Cuando el cliente vence a los 60 s, el SDK envía `notifications/cancelled`, aborta `extra.signal` y descarta la respuesta. OTPilot nunca lee esa señal (`server.ts:304`), sigue y escribe un archivo cuya ruta nadie recibe. | SDK `protocol.js:8, 173-179, 397-420, 698-713`; `browser.ts:846` |
| C3 | Cerrar el cliente no cierra el servidor. `StdioServerTransport` solo escucha `data`/`error` de stdin, no `end`/`close`, así que los handlers pendientes nunca se abortan. | SDK `stdio.js:32-39` |
| C4 | Se exporta todo el `storageState`. Las cookies del proveedor se quitan solo si se usó el flujo SSO (`ssoUsed`). Con `accounts.google.com` agregado como sitio del login, `accountAt` trata a Google como la propia app y el filtro no corre: salen Google, el gateway de Cloudflare Access y la app. | `browser.ts:471-481, 837-846` |
| C5 | Un login que termina en un host que el login no cubre cuenta como éxito y se exporta. | `browser.ts:578-580` |
| C6 | No hay TTL ni limpieza: los archivos se acumulan. Las 79 sesiones de `~/src/counterpart/.otpilot` son eso. | `browser.ts:833-848` |
| C7 | El cierre del navegador deja de esperar a los 5 s sin confirmar que terminó. | `browser.ts:853-855` |

C2 y C4 se verificaron leyendo el código. Que el cliente del incidente usara el SDK se deduce de los 60 s, y que el ítem guardara las credenciales de Google se deduce de que el relleno funcionó en `accounts.google.com`: son hipótesis razonables, no se reprodujeron. No se abrió ninguna sesión real.

**`0600` no protege del problema**: git corre como el mismo usuario. Lo que protege es no escribir donde git mira, no exportar lo que no hace falta y no escribir para nadie.

## 2. Invariantes

1. Nunca se escribe una sesión bajo el cwd, ni como fallback.
2. Nada se escribe para una llamada cancelada o un cliente ido: se comprueba la señal **justo antes** de tomar el `storageState` y de publicar.
3. Se exportan solo las cookies y orígenes de los hosts que el login cubre y que se visitaron. Nunca de un proveedor de identidad, salvo que ese proveedor sea el sitio al que se entró (login directo a Google).
4. Sin un destino cubierto al final, no hay export.
5. Cada export vence (TTL) y se borra solo; hay forma de purgarlos.
6. Reintentar, consultar o cancelar no abre otra vez las credenciales ni cobra otro uso.
7. Ningún log, error ni actividad lleva cookies, tokens, rutas absolutas, URLs con query ni texto de la página.
8. Borrar el archivo no revoca la sesión en el sitio; la documentación y la UI lo dicen así.

## 3. PR 1: contención (parche rápido del MCP, prioridad máxima)

Objetivo: cerrar C1-C7 sin cambiar el contrato de `browser_login` (sigue devolviendo una ruta) ni el relleno.

### 3.1 Cancelación real (C2, C3, C7)
- Pasar `extra.signal` del handler (`server.ts:304`) a `ensureGrant`, `waitForAnswer`, `openGrants`, `Api.call` (combinado con su timeout: `AbortSignal.any`, Node ≥ 20.3; si el piso sigue siendo Node 20.0, combinar a mano) y `browserLogin`.
- En `browserLogin`: si se aborta, cerrar el navegador de inmediato (también si `launch` resuelve después del aborto) y comprobar `signal.aborted` antes de `context.storageState()` y otra vez antes de publicar. Un aborto **no** es `window_closed`, ni un `login_attempt` con motivo inventado, ni un evento de diagnóstico.
- `serve()` (`server.ts:414-417`): ante `process.stdin` `end`/`close`, SIGTERM o SIGINT, cerrar el servidor MCP, que aborta los handlers. Esperar el cierre de los navegadores con un tope y salir.
- `browser.close()`: si a los 5 s no terminó, matar el proceso del navegador (`browser.process()?.kill()` cuando existe) en vez de soltarlo.
- **No** se pone un plazo menor a 60 s: rompería `show_browser`, la aprobación en el teléfono y "pedir cada vez" (`wait.ms` 90 s, `HUMAN_MS` 120 s, `busyMs` 60 s). Se agrega solo un tope de seguridad de **10 min** desde la apertura de las credenciales, alineado con `REPLAY_MINUTES` (`agents.rs:63`).

### 3.2 Almacén privado (C1, C6): `mcp/src/sessionStore.ts`
- Raíz: `~/.otpilot/sessions/<agentId>/` (en Windows, `%LOCALAPPDATA%\otpilot\sessions\<agentId>\`). La identidad es el `agentId`, no el perfil (el perfil es un alias reutilizable).
- `~/.otpilot/sessions/.gitignore` con `*`, para que `git add -A` lo ignore aunque `$HOME` sea un repo, también con un repo bare tipo dotfiles, que no deja `.git` en los padres.
- Directorios `0700` y archivos `0600`, **verificados también si ya existen** (hoy `mkdirSync` solo aplica el modo al crear). Se rechazan symlinks en la ruta propia. Si el directorio no es privado, error claro **antes** de abrir credenciales; nunca un fallback.
- Nombre opaco aleatorio, sin título ni id de cuenta. Escritura en `staging` + `rename`: una sola publicación atómica. El vencimiento va en el nombre o en el mtime, así que no hay un índice compartido que se corrompa.
- TTL **fijo de 1 h** (`SESSION_TTL_MS` en `sessionStore.ts`). Hacerlo configurable desde la configuración de agentes de OTPilot (no por env var) queda para el futuro. Limpieza al arrancar `serve`, cada 10 min mientras corre y antes de cada export. Borra vencidos y `staging` huérfanos sin leer su contenido.
- Revisión de `.git` en los ancestros: solo mejor esfuerzo. La defensa real es la ubicación + `.gitignore`.
- **Riesgo a validar por cliente antes de publicar:** algunos sandboxes de agentes (Codex, ciertos modos de Claude Code) quizá no puedan leer `~`. Si alguno no puede, se documenta y se le da una salida explícita, nunca el cwd.
- Windows: se confía en el ACL por defecto del perfil y en el `.gitignore`. No se promete aislamiento por `chmod`.

### 3.3 Exportación por destino (C4, C5): `mcp/src/sessionPolicy.ts` (función pura)
- Entrada: `storageState`, los hosts que el login cubre y que la página visitó (anotados en cada `framenavigated` cubierto), el host de inicio y `SSO_PROVIDERS`.
- `origins`: solo orígenes exactos de esos hosts.
- Cookies: solo las que hacen *domain-match* (RFC 6265) con alguno de esos hosts. Host-only, igual. Domain cookie: el host es ese dominio o un subdominio suyo, así que una `Domain=.example.com` de `app.example.com` se conserva, como hace el navegador. No hace falta PSL: Chromium ya rechaza cookies en sufijos públicos.
- Siempre fuera: cookies y orígenes de `SSO_PROVIDERS[*].cookies`, salvo que el host de inicio sea de ese proveedor.
- Sin ningún host cubierto visitado al final (C5): `needs_user` con motivo `export_refused` y el mensaje "terminó en <host>, que este login no cubre: agregalo al login si es de la app". No se escribe nada.
- Efecto esperado en el incidente: la cookie `CF_Authorization` de la app, host-only del host de la app, se conserva. La sesión del equipo en `*.cloudflareaccess.com` y la de Google caen sin regla especial. **Hipótesis: hay que confirmarla con un fixture.**
- Qué se rompe, a propósito: cookies de un dominio hermano (API) que el login no cubre, y logins que terminan en un dominio no guardado. Ambos casos devuelven un motivo accionable.
- El relleno **no cambia** en este PR. Quitarle al ítem las credenciales que el usuario guardó para `accounts.google.com` rompería su configuración: eso va al PR 3, con migración.

### 3.4 Higiene
- Respuesta de éxito: la ruta como dato, sin interpolarla en un fragmento de código.
- Textos actualizados: `server.ts:28` y `:338`, la descripción de la tool, `mcp/README.md`, `plugin/README.md`, `plugin/skills/otpilot/SKILL.md`, `docs/agents/plan.md`, `AGENTS.md` y `web/public/llms.txt`: "la sesión es una credencial; vence en 1 h; borrarla no cierra la sesión en el sitio".
- `OTPILOT_DEBUG`: no imprimir texto del DOM ni URLs con query (hoy imprime tipo/nombre/"filled"; revisar `browser.ts:796-797`).
- Release: versión en `package.json` + lock, `server.json`, `plugin.json`, `.mcp.json` y el README del plugin; tag `mcp-v0.3.17`. Publicar no detiene procesos viejos: hay que pedir que reinicien el agente.

### 3.5 Tests del PR 1
- **sessionStore** (sin Chrome): ruta fuera del cwd aunque el cwd sea escribible; `.gitignore` presente; permisos verificados en directorios preexistentes; symlink rechazado; publicación atómica (crash simulado entre staging y rename); TTL y limpieza de huérfanos con reloj falso.
- **sessionPolicy** (sin Chrome): matriz de cookies host-only, de dominio padre, de proveedor, de gateway, de otro puerto y de un hermano no cubierto; inicio en Google como destino directo; caso sin destino cubierto.
- **Cancelación:** `InMemoryTransport` con un cliente con timeout de 1 s → el servidor recibe la cancelación, el navegador se cierra y no hay archivo. Señal abortada justo antes de la exportación → ningún archivo. Hijo stdio real: cerrar stdin → el proceso sale y no deja Chrome.
- **Fixture del incidente:** ítem `[app, accounts.google.com]` sin `sso`, con un gateway intermedio sintético → en el export no queda ninguna cookie de Google ni del gateway, y **la sesión reimportada abre un recurso protegido de la app** (round-trip, no solo inspeccionar el JSON).
- Corregir `browser.test.ts:598-618` (hoy exige el cwd) y pasar los tests que escriben en `tmpdir()` al almacén inyectado.
- CI: `REQUIRE_BROWSER=1` hace fallar, en vez de saltar, los tests de navegador del job de seguridad.

## 4. PR 2: logins largos sin perder el resultado

El PR 1 hace que un login abandonado no deje nada. El PR 2 hace que uno largo (aprobación en el teléfono) **llegue** al agente.

### Contrato (híbrido, compatible)
```
browser_login(...)                 // igual que hoy
  → termina en ≤ 45 s: { status: signed_in, storage_state, expires_at }   (como hoy)
  → si no:             { status: pending, login_id, note: "call check_browser_login" }
check_browser_login(login_id)      // espera larga de hasta 45 s
  → pending | needs_user | failed | cancelled | expired
  → ready: exporta una sola vez y devuelve la ruta; repetirlo devuelve el mismo export
cancel_browser_login(login_id)
```
- **Regla central:** el trabajo se cancela solo si el cliente nunca recibió su `login_id`, es decir, si `browser_login` se cancela durante sus 45 s. Una vez devuelto `pending`, cancelar un `check` no lo mata.
- Se exporta solo dentro de un `check` (o de `browser_login`) con su señal viva. Si nadie consulta durante **90 s**, el trabajo vence, se cierra el navegador y no se exporta. Así se descarta el "escribir cuando termina".
- Un `ready` no consultado vence a los 2 min y su estado en memoria se descarta. Hay un máximo de 10 min desde la apertura; no se reabre nunca.
- Un login activo **por proceso MCP**: cada cliente lanza su propio proceso stdio; coordinar entre procesos no vale la pena ahora.
- Nada se persiste: si el proceso se reinicia, el `login_id` es desconocido.
- Con un cliente viejo, el agente recibe `pending` en texto con la instrucción de llamar a `check_browser_login`. El plugin fijado en 0.3.16 no cambia hasta actualizarse.
- Mover a la instancia del servidor los mapas globales `asked` (`server.ts:148`) y `waiting` (`grants.ts:182`). Cada trabajo corre en su propio `withSecrets`; `check` devuelve solo errores ya saneados.

### Permisos y usos
- Un `use_id` por trabajo: abrir app + proveedores sigue siendo un solo uso. `check`/`cancel` no cuentan. En Free el uso se cuenta al abrir, antes del navegador (`agents.rs:1325-1350`): cancelar después no lo devuelve, y se dice.
- Antes de exportar: `GET /agent/grants` (sin abrir copias). El grant de la app y el de cada proveedor usado siguen listados, con la misma `revision` que al abrir (la API ya la devuelve: `agents.rs:1183`; hoy `grants.ts` la descarta) y sin vencer. Si algo cambió: no se exporta y el motivo es `grant_changed`.
- npm recovery: si el trabajo se cancela después de aprobado el código, el código queda reservado (como hoy, `agents.rs:1463-1467`). Nunca se pide de nuevo dentro del mismo trabajo.

### Por qué no las *tasks* del SDK
Con `taskSupport: 'optional'` y un cliente que no envía `params.task`, el SDK espera dentro de la misma llamada (`mcp.js:160-163, 286-312`): es el mismo problema de los 60 s. Con `'required'`, esos clientes reciben MethodNotFound. Por eso `loginJobs.ts` queda independiente del transporte, para agregar luego un adaptador `registerToolTask` cuando los clientes las soporten.

### Tests del PR 2
Con reloj falso e `InMemoryTransport`:
- respuesta en ≤ 45 s;
- `pending` → `check` → ruta, y un segundo `check` devuelve el mismo export;
- trabajo sin consultar durante 90 s → navegador cerrado y cero archivos;
- `browser_login` cancelado antes de `pending` → trabajo cancelado;
- carreras: `cancel` contra `ready`, dos `check` a la vez, TTL contra `check`;
- grant revocado o con otra `revision` antes de exportar → sin archivo;
- un solo `open` por trabajo;
- límite de un login por proceso.

## 5. PR 3: motivos en la actividad (API + migración, pequeño)

- Nuevos motivos de `login_attempt`: `cancelled`, `expired`, `export_refused`, `grant_changed`, más el que ya falta, `recovery_code_required`, que hoy cae en `other`. Migración que actualiza `agent_use_reason` y el CHECK de `agent_usage_daily` (`0033:18-50`). Mapeo en `LOGIN_WHY` y textos en `agentsView.js`.
- Sin acciones nuevas ni tabla de eventos: un `action` nuevo haría fallar el CHECK del trigger y se perdería el insert entero.
- Orden de despliegue: primero la API (acepta y mapea), después el MCP que los envía.

## 6. PR 4: proveedores de identidad bien modelados

- Detectar en la extensión un login cuyas URLs incluyen un host de `SSO_PROVIDERS` junto con otro sitio. Avisar "este login mezcla la app con Google" y ofrecer migrar: credenciales de Google en su propio login, y la app con "Sign in with Google" (`scope.sso`).
- En el MCP: seguir también el redirect automático (Cloudflare Access → Google) al proveedor permitido, no solo el clic en "Sign in with". Fijar el rol de cada página por origen y validarlo antes de cada relleno o envío, no solo al principio del paso (`browser.ts:576-665`). Exigir volver a un host cubierto. Rechazar dominios parecidos (`accounts.google.com.evil.example`) y bucles.
- Después de la migración, el ítem de la app deja de rellenar en el proveedor. Un login que siga mezclando ambos recibe un error accionable, no un fallo genérico.
- Cualquier campo nuevo de `scope` que **restrinja** algo se versiona y se valida en la API antes de usarse: hoy `scopeKey` (`agents.js:76`) solo compara `kind`/`parts`/`sso`, y un cliente viejo lo ignoraría en silencio.
- Google 2FA: la selección de autenticador ya existe (`switchToApp`, `browser.ts:323-329`). Cambiar los 800 ms fijos por esperar a la lista de métodos, y agregar fixtures de "prompt en el teléfono primero" y "passkey primero". Nunca elegir SMS, email ni recovery.

## 7. Pospuesto (no cambia la exposición)

- Estado de publicación por grant en la UI. Hoy `syncCopies` devuelve un total y `refreshAgentCopies` traga el error (`popup.js:5529-5534`); vale la pena, pero en otro PR. La UI ya muestra qué agentes tienen cada login (`agentsView.js:1256+`).
- Eventos de sesión separados de los usos; un CLI `otpilot-mcp sessions list|purge`. Al principio la purga es "borrar `~/.otpilot/sessions/<agentId>`", documentado. `disconnect` también borra las sesiones de ese agente: es una línea y entra en el PR 1.
- ACL verificado en Windows, disco lleno, IndexedDB y un navegador gestionado por OTPilot sin exportar JSON (la evolución más segura a futuro).

## 8. Limpieza del pasado (fuera del código)

- La versión nueva no toca carpetas `.otpilot/` viejas por su cuenta. El README explica cómo encontrarlas (`find ~ -type d -name .otpilot -prune`) y que borrarlas no revoca nada. En el caso concreto, las 79 de `~/src/counterpart/.otpilot` se pueden borrar ya: su contenido sigue vigente mientras las sesiones no venzan en cada sitio.
- Validación pendiente: estos tests todavía no se corrieron. Hay que correrlos en un runner aislado, sin red externa y solo con sitios sintéticos locales, antes de cerrar cada PR.

## 9. De dónde salió cada cambio respecto de la v1

| Tema | Opus | OpenAI | Decisión |
|---|---|---|---|
| Causa de C2 | Llega la cancelación y se ignora; además, EOF de stdin | Igual, más cierre del navegador | Ambos: §3.1 |
| Plazo < 60 s en el PR 1 | No: rompe el teléfono y `show_browser` | Combinar con un deadline interno | Sin plazo corto; tope de 10 min |
| Relleno en IdP en el PR 1 | No: rompe al usuario; va al PR 3 | Sí, en el PR 1 | Export en el PR 1, relleno en el PR 4 con migración |
| Cookies | domain-match, sin PSL | Igual; además, round-trip | Ambos: §3.3 |
| `client_request_id` | Sobra con stdio | Obligatorio | Sobra: en stdio, perder la respuesta es perder el proceso |
| `collect` aparte | Unirlo a `check` | Punto de publicación explícito | `check` exporta: mismo punto, una tool menos |
| `browser_login` async | Tools propias | Nombre versionado o corte de compatibilidad | Híbrido: espera ≤ 45 s y después `pending` |
| Revalidar grants | Presencia/alcance/vencimiento | Usar la `revision` que ya existe | `revision`: ya viene en la API |
| Almacén | `.gitignore` adentro; sandboxes | Publicación atómica; identidad = `agentId` | Ambos |
| Actividad | Motivos nuevos + migración | Posponer | Motivos (PR 3, pequeño); eventos pospuestos |
| Tasks del SDK | No | No | No, por ahora |

Correcciones a la v1: el CHECK está en `agent_usage_daily`, no en `agent_uses`. "1 login por identidad" no se puede cumplir en memoria: pasa a ser por proceso. La v1 subestimaba la cancelación, que el SDK ya ofrece.

## 10. Decisiones recomendadas (pendientes de aprobación)

1. **TTL:** 1 h fijo. Hacerlo configurable (desde la configuración de agentes en OTPilot, no por variable de entorno) queda para el futuro. No hay `OTPILOT_SESSION_TTL`.
2. **`browser_login` híbrido:** espera hasta 45 s y después devuelve `pending`. Mismo contrato que hoy para la mayoría de los logins; la seguridad la dan la cancelación y no exportar sin un `check` vivo.
3. **Romper a propósito los logins que terminan en un host no cubierto:** se devuelve `export_refused` con el host que hay que agregar. Los subdominios de un sitio guardado ya están cubiertos.
4. **Proveedor mezclado en el login:** no se bloquea en el PR 1. Se dejan de exportar sus cookies y la respuesta avisa que conviene separar los logins. El PR 4 hace la migración guiada.
5. **Orden:**
   - PR 1 solo y cuanto antes (`mcp-v0.3.17`), incluido que `disconnect` borre las sesiones del agente y el README de limpieza.
   - Después, PR 3 (primero se despliega la API) y PR 2 en la misma release del MCP.
   - PR 4 aparte.

Próximo paso una vez aprobado: implementar el PR 1 con el flujo de features (worktree, implementación y revisión independiente).
