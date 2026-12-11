# npm recovery codes

Save one code per **Recovery code** field on your own npm login. Existing notes are not migrated. `browser_login` does not use a recovery code by default. When you explicitly want recovery, the agent can pass `request_npm_recovery: true`. Only an explicit recovery field on `https://www.npmjs.com` after the password step can trigger a request. In **Agents → Requests**, pick one code and select **Allow once**. On other sites, recovery remains manual.

## Approval and uncertain outcomes

- The extension reads the current personal login from the unlocked vault, verifies the pinned agent key, and encrypts one code to that key. The envelope is bound to the request ID, login ID, and npm origin. Ordinary grants, temporary releases of those grants, and `run` never carry recovery fields.
- Approval atomically reserves the code and stores the ciphertext. Reservations are scoped to a user and login; a keyed tag deduplicates the same code in multiple fields without giving the server a plaintext code or unkeyed hash. Normal vault sync and master-password changes preserve the key. A replacement vault key or newly created login is not covered by the old reservation.
- The agent can collect the ciphertext once, for up to two minutes, while the login grant is unchanged. The request itself waits up to 90 seconds to be approved. The Free plan ties this step to the already-counted browser login; there's no extra use charge.
- The MCP submits only from the same challenge URL, using a same-origin POST form. It does not retry if the submission or result is uncertain. After approval, the code remains reserved even if the browser closed, the response was lost, or npm rejected it. Check npm before deleting or replacing codes in the vault.

Browser tests use synthetic npm pages and synthetic codes. A live acceptance test should use a disposable npm account and a freshly generated recovery code; never put a real code in a fixture or a log.
