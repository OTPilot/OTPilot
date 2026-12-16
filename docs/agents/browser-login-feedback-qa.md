# QA de `browser_login`: progreso, intervención y privacidad

## Contrato y alcance

- El resultado de error del MCP conserva `content` de texto e `isError`; agrega `structuredContent` con `stage`, `reason`, `duration_ms`, `visible_state`, `suggestion`. Una señal ambigua conserva el motivo genérico; no se presupone que cualquier código sea de un autenticador. La duración cubre aprobación y navegador hasta el resultado, no el envío de Activity. En `notifications/progress` (solo con `progressToken`) hay un pulso cada 5 s y un aviso inmediato para los factores reconocidos en una ventana visible. No se inventa un porcentaje.
- Por defecto abre un navegador headless y termina al reconocer que hace falta una persona. Con `show_browser: true` y display hay una pausa acotada para intervención directa (35 s por llamada), nunca un segundo envío del mismo paso. No elige alternativas de verificación, no abre correo ni obtiene códigos o enlaces de email/SMS. En un bloqueo se puede usar el navegador propio. La aprobación especial existente de recuperación de npm solo se solicita con el opt-in explícito, sin cambios de alcance.
- La extensión reutiliza Activity y el aviso genérico del sondeo de agentes (normalmente hasta un minuto después de que se registra el intento; no es una notificación en tiempo real). **Review in OTPilot** abre Activity. Se agrupan avisos recientes por agente, login y motivo; no hay nuevos datos en la API ni cambios de tracking. Distinciones locales como email frente a SMS no viajan a Activity. El aviso en la página no incluye sitio, agente, motivo ni cuenta.
- Único destino del estado de sesión: directorio privado del usuario bajo su home, con archivo exclusivo. Si no puede verificar permisos, incluidos sistemas sin modos POSIX verificables, se niega a abrir el permiso. No mueve ni limpia sesiones antiguas. Un estado de sesión sigue siendo una credencial; no se copia al reporte.

## Prompt QA (copiar a un agente de pruebas)

> Usá solo fixtures locales con identidad ficticia. No uses cuentas reales, no abras el correo, no leas códigos, no aceptes consentimiento, no reintentes ni hagas clic en alternativas de verificación. En casos marcados como intervención humana, podés simular únicamente el cambio de pantalla vía fixture. No guardes ni adjuntes capturas. No reportes secretos, códigos, nombres reales, contenido de la página, URLs ni rutas de archivos, ni siquiera si un fixture los muestra. Para validar privacidad anotá solo sí/no de las comprobaciones.
>
> Ejecutá una vez cada caso de la tabla. Compará progreso con un cliente que envíe `progressToken` y otro que no lo envíe; el resultado de texto debe seguir funcionando. Comprobá cuándo aparece el aviso genérico, qué abre y que no se repite al actualizar Activity. Registrá cada corrida en una fila con: **alias | versión MCP/ext (o SHA) | etapa | resultado/reason | duración ms | progreso (cantidad y primer aviso ms) | aviso (sí/no y demora ms) | acción sugerida | privacidad (OK/NO, categoría sin contenido)**. Indicá `N/A` donde no aplique y `NO EJECUTADO` con el motivo cuando falte el entorno. Cerrá con los pendientes y diferencias frente a la corrida anterior.

| Alias | Fixture | Esperado |
|---|---|---|
| `LOCAL` | Dirección guardada `localhost` con puerto, sin esquema; señuelos submit, button y hidden | HTTP de loopback, solo se llena el input real, una sesión privada, sin archivo en el proyecto. HTTPS explícito no se degrada. HTTP público se rechaza sin llenar. |
| `WAIT` | Formulario con una sola respuesta demorada | Varios pulsos sin datos del sitio, un solo envío, sin pulsos tras terminar. |
| `MAIL` / `SMS` | Envío explícito de correo / texto, aun junto a una opción de app | Intervención, canal distinguido cuando hay evidencia, ningún código escrito, ningún pedido de acceso adicional, sin sesión falsa. El aviso de página es genérico; Activity dice completar personalmente. |
| `PASSKEY` | Paso dedicado de llave o passkey | Sin ejecutar la acción. Si hay una opción visible de app, se puede sugerir. |
| `CONSENT` | Página de consentimiento de proveedor, comparada con una página con botón genérico | No autoriza; solo evidencia corroborada se clasifica como `oauth_consent`. |
| `HUMAN` | Captcha antes o después del password | Headless termina sin abrir otra ventana; visible explícito emite progreso inmediato y espera acotada. |
| `GRANT` | El login habilita cada uso, luego uno sin el autenticador necesario | Aprobación antes de abrir. En el segundo, solo se sugiere o pide el permiso individual existente cuando el campo corresponde. |
| `PRIVATE` | Directorio inseguro/symlink y página con texto, query y título señuelo | Rechazo sin escribir y sin abrir permiso si falla el preflight. El diagnóstico no incluye ningún señuelo. En éxito, verificar permisos sin imprimir la ruta ni el estado de sesión. |
