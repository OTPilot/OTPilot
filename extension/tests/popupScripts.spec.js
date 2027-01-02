import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// recoveryView.js loads before popup.js and listens at once.
test('a storage change before popup.js has run is ignored, not an error', () => {
  const stub = new Proxy(function () {}, { get: (_, key) => (key === Symbol.toPrimitive ? () => '' : stub), apply: () => stub });
  const listeners = [];
  const context = vm.createContext({
    document: stub, window: stub, RecoveryCopy: { PENDING: 'pending', OFF: 'off', OWNED: 'owned', NOTICE: 'notice' },
    chrome: { storage: { onChanged: { addListener: fn => listeners.push(fn) } } },
  });
  vm.runInContext(readFileSync(new URL('../recoveryView.js', import.meta.url), 'utf8'), context);
  expect(listeners.length).toBeGreaterThan(0);
  for (const listen of listeners) expect(() => listen({ pending: {} }, 'local')).not.toThrow();
});
