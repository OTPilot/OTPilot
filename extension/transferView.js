'use strict';

// The popup's side of "Set up another computer" (keyTransfer.js): the code on
// the computer that works (#sv-transfer) and typing it on the new one
// (#sv-restore). Loaded before popup.js, like recoveryView.js, whose restore
// helpers it uses.

// ── The computer that works ────────────────────────────────────────────────

let _transferEnded = '';   // why the last code is over
let _transferMaking = false;
let _transferState = null; // the server's answer, for the code on screen
let _transferUntil = 0;    // when the code on screen ends
let _transferTimer = null;
let _transferTicks = 0;
let _transferDraw = 0;

const transferOpen = () => rc('sync-panel').style.display !== 'none' && !rc('sv-transfer').classList.contains('hidden');

// Nothing of a code left on screen (a lock, leaving the view).
function forgetTransferView() {
  clearInterval(_transferTimer);
  _transferTimer = null;
  _transferState = null;
  _transferEnded = '';
  _transferUntil = 0;
  rc('transfer-code-value').textContent = '';
  rc('btn-transfer-copy').textContent = 'Copy';
  rc('transfer-password').value = '';
  rc('transfer-err').textContent = '';
}

async function renderTransfer() {
  const draw = ++_transferDraw;
  const state = await KeyTransfer.current();
  // Never written into a view that isn't on screen.
  if (draw !== _transferDraw || !transferOpen()) return;
  // Its time ran out, whoever removed it first.
  if (!state && _transferUntil && Date.now() >= _transferUntil) _transferEnded = 'That code no longer works.';
  _transferUntil = state?.expiresAt ?? 0;
  const code = !_transferEnded && state;
  rcShow('transfer-form', !code && !_transferMaking && !_transferEnded);
  rcShow('transfer-wait', !code && _transferMaking);
  rcShow('transfer-code', !!code);
  rcShow('transfer-ended', !!_transferEnded);
  rc('transfer-ended').textContent = _transferEnded;
  rcShow('btn-transfer-new', !!code || !!_transferEnded);
  rcShow('btn-transfer-cancel', !!code || _transferMaking);
  rc('transfer-code-value').textContent = code ? KeyTransfer.format(state.code) : '';
  if (!code) return;
  rcShow('transfer-unread', !!state.unread);
  const left = Math.max(0, Math.ceil((state.expiresAt - Date.now()) / 1000));
  rc('transfer-expires').textContent = `Expires in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
  rc('transfer-state').textContent = _transferState?.state === 'downloaded'
    ? `A computer is using it${_transferState.by ? `: ${_transferState.by}` : ''}. If this isn't you, it can open your vault with the code: ` +
      "change your important passwords now. Cancelling or disconnecting doesn't undo it." : '';
  rcShow('transfer-state', _transferState?.state === 'downloaded');
  if (!_transferTimer) {
    _transferTicks = 0;
    _transferTimer = setInterval(tickTransfer, 1000);
  }
}

async function endTransfer(why) {
  _transferEnded = why;
  _transferState = null;
  await KeyTransfer.cancel();
  await renderTransfer();
}

// The server is asked only while this is on screen.
async function tickTransfer() {
  if (!transferOpen()) { clearInterval(_transferTimer); _transferTimer = null; return; }
  if (await KeyTransfer.expire()) return endTransfer('That code no longer works.');
  const state = await KeyTransfer.current();
  if (!state) {
    // Cancelled or locked elsewhere.
    clearInterval(_transferTimer);
    _transferTimer = null;
    return renderTransfer();
  }
  if (++_transferTicks % 3 === 0 && !document.hidden) {
    const answer = await KeyTransfer.status(state);
    // Another code meanwhile, or none: not this answer's.
    if ((await KeyTransfer.current())?.id !== state.id) return;
    if (answer?.state === 'done') {
      await KeyTransfer.finished(state.id);
      return endTransfer('Your other computer is set up.');
    }
    if (answer?.state === 'gone') return endTransfer('That code no longer works.');
    if (answer) _transferState = answer;
  }
  await renderTransfer();
}

async function showTransfer() {
  syncShowView('sv-transfer');
  await renderTransfer();
}

rc('btn-setup-other').addEventListener('click', showTransfer);

rc('btn-transfer-create').addEventListener('click', async () => {
  const password = rc('transfer-password').value;
  const err = rc('transfer-err');
  if (!password) { err.textContent = 'Enter your master password.'; return; }
  if (_transferMaking) return;
  err.textContent = '';
  rc('transfer-password').value = '';
  _transferMaking = true;
  _transferState = null;
  await renderTransfer();
  try {
    await KeyTransfer.create(password);
  } catch (e) {
    if (e.message !== 'Cancelled.') err.textContent = e.message;
  } finally {
    _transferMaking = false;
    await renderTransfer();
  }
});
rc('transfer-password').addEventListener('keydown', e => { if (e.key === 'Enter') rc('btn-transfer-create').click(); });

// With its hyphens, as shown. It goes to the clipboard and nowhere else.
rc('btn-transfer-copy').addEventListener('click', async () => {
  const code = rc('transfer-code-value').textContent;
  const button = rc('btn-transfer-copy');
  if (!code) return;
  try { await clipboardWrite(code); }
  catch { rc('transfer-err').textContent = "Couldn't copy. Select the code and copy it."; return; }
  rc('transfer-err').textContent = '';
  button.textContent = 'Copied';
  setTimeout(() => { button.textContent = 'Copy'; }, 2000);
});

// Cancel, and "New code" (which asks for the master password again).
async function dropTransfer() {
  forgetTransferView();
  await KeyTransfer.cancel();
  await renderTransfer();
}
rc('btn-transfer-cancel').addEventListener('click', dropTransfer);
rc('btn-transfer-new').addEventListener('click', dropTransfer);
rc('btn-transfer-back').addEventListener('click', async () => {
  forgetTransferView();
  await renderSyncPanel({ stay: true });
});

// ── The new computer (#sv-restore) ─────────────────────────────────────────

// One way of restoring at a time.
let _restoreMode = 'code';
let _copyExists = false;
// Downloaded once and kept for another try at the code: { user, id, wrapped }.
let _transfer = null;

function showRestoreMode() {
  if (_restoreMode === 'copy' && !_copyExists) _restoreMode = 'code';
  // The key is in and only the download is left: nothing to choose.
  const retry = !!_pendingRestore;
  rcShow('restore-code', !retry && _restoreMode === 'code');
  rcShow('restore-key', !retry && _restoreMode === 'key');
  rcShow('restore-copy', !retry && _restoreMode === 'copy');
  rcShow('btn-restore-key', retry || _restoreMode === 'key');
  rcShow('btn-restore-use-code', !retry && _restoreMode !== 'code');
  rcShow('btn-restore-use-copy', !retry && _restoreMode !== 'copy' && _copyExists);
  rcShow('btn-restore-use-key', !retry && _restoreMode !== 'key');
  rc('restore-heading').textContent = { code: 'Set up from another computer', key: 'Enter recovery key', copy: 'Use your master password' }[_restoreMode];
}

for (const mode of ['code', 'copy', 'key']) {
  rc(`btn-restore-use-${mode}`).addEventListener('click', () => {
    forgetRecoveryCopy(); // whatever the other way had under way
    rc('sync-restore-err').textContent = '';
    _restoreMode = mode;
    showRestoreMode();
  });
}

// Called by forgetRecoveryCopy, with the rest of a restore under way.
function forgetTransferCode() {
  _transfer = null;
  _codeGen++;
  for (const id of ['restore-code-input', 'restore-code-password']) rc(id).value = '';
  rc('restore-code-err').textContent = '';
  rcShow('btn-restore-code-again', false);
}

const WRONG_CODE = "That code didn't work. Check it, or make a new one on the other computer.";

rc('btn-restore-code').addEventListener('click', async () => {
  const err = rc('restore-code-err');
  const code = KeyTransfer.normalize(rc('restore-code-input').value);
  const password = rc('restore-code-password').value;
  err.textContent = '';
  if (!code) { err.textContent = WRONG_CODE; return; }
  if (!password) { err.textContent = 'Enter this browser’s master password.'; return; }
  const btn = rc('btn-restore-code');
  setLockButtonState(btn, true);
  // Every await below may outlive what the user wanted: checked after each.
  let op;
  try {
    op = await newRestoreOp();
    if (_transfer?.user !== op.account?.user) {
      const got = await KeyTransfer.download(op.account);
      if (!(await restoreAlive(op))) return;
      _transfer = { user: op.account?.user, ...got };
    }
    const { id, wrapped } = _transfer;
    let raw;
    try { raw = await VaultCrypto.unwrapVaultKey(wrapped, await KeyTransfer.secretFor(code, op.account.user, id)); }
    catch {
      if (await restoreAlive(op)) {
        err.textContent = WRONG_CODE;
        rcShow('btn-restore-code-again', true);
      }
      return;
    }
    const key = VaultCrypto.b64e(raw);
    raw.fill(0);
    if (!(await restoreAlive(op))) return;
    const mine = await VaultKeys.verifyPassword(password);
    if (!(await restoreAlive(op))) return;
    if (!mine) { err.textContent = 'Incorrect master password for this browser.'; return; }
    await adoptRestoredKey(key, password, { errEl: err, fromCopy: true, op, transfer: id });
  } catch (e) {
    if (op?.gen === _restoreGen) err.textContent = e.message;
  } finally {
    setLockButtonState(btn, false);
  }
});
rc('btn-restore-code-again').addEventListener('click', () => {
  _transfer = null;
  rcShow('btn-restore-code-again', false);
  rc('btn-restore-code').click();
});
for (const id of ['restore-code-input', 'restore-code-password']) {
  rc(id).addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) rc('btn-restore-code').click(); });
}

// ── The code field: XXXX-XXXX-XXXX-XXXX as it's typed ──

// Every change goes through execCommand, over only what differs, so the
// browser's undo still works.
let _codeWriting = false;
// Goes up when the field is cleared: a composition's late formatting is dropped.
let _codeGen = 0;
function writeCode(value, caret) {
  const input = rc('restore-code-input');
  const old = input.value;
  // Not the field being typed in (a composition ended by moving away):
  // execCommand would write into whatever is, and selecting could take focus.
  if (document.activeElement !== input) { input.value = value; return; }
  if (old !== value) {
    let start = 0, end = 0;
    while (start < old.length && start < value.length && old[start] === value[start]) start++;
    while (end < old.length - start && end < value.length - start && old[old.length - 1 - end] === value[value.length - 1 - end]) end++;
    input.setSelectionRange(start, old.length - end);
    const middle = value.slice(start, value.length - end);
    _codeWriting = true;
    if (middle) document.execCommand('insertText', false, middle);
    else document.execCommand('delete');
    _codeWriting = false;
  }
  input.setSelectionRange(caret, caret);
}

// The code with `before` + `after` around the caret, shown with the caret kept
// between them.
function showCodeValue(before, after) {
  const typed = KeyTransfer.format(before).length;
  writeCode(KeyTransfer.format((before + after).slice(0, 16)), typed);
}

rc('restore-code-input').addEventListener('beforeinput', e => {
  // Undo and redo bring back what was already formatted; a composition can't
  // be stopped, and is formatted when it ends.
  if (_codeWriting || e.isComposing || e.inputType.startsWith('history') || e.inputType === 'insertCompositionText') return;
  const input = e.target;
  const { selectionStart: from, selectionEnd: to, value } = input;
  let before = KeyTransfer.clean(value.slice(0, from));
  let after = KeyTransfer.clean(value.slice(to));
  e.preventDefault();

  if (e.inputType.startsWith('delete')) {
    // Counted in code characters: a hyphen is never what gets deleted.
    if (from === to) {
      if (e.inputType === 'deleteContentBackward') before = before.slice(0, -1);
      else if (e.inputType === 'deleteContentForward') after = after.slice(1);
      else if (e.inputType === 'deleteWordBackward') before = before.slice(0, Math.floor((before.length - 1) / 4) * 4);
      else if (e.inputType.endsWith('Backward')) before = '';
      else after = '';
    }
    showCodeValue(before, after);
    return;
  }

  const text = e.data ?? e.dataTransfer?.getData('text/plain') ?? '';
  // A whole code, with whatever came around it, replaces the field.
  const whole = text.length >= 16 ? KeyTransfer.fromText(text) : null;
  let added = KeyTransfer.clean(text);
  if (whole) { before = whole; after = ''; added = whole; }
  else {
    // Too long to be part of one (two codes, say): nothing changes. A single
    // key past the 16th is just ignored.
    added = added.length > 16 ? '' : added.slice(0, 16 - before.length - after.length);
    if (!added) return;
    before += added;
  }
  showCodeValue(before, after);
  // Finished at the end: on to the password.
  if (!after && before.length === 16) rc('restore-code-password').focus();
});

rc('restore-code-input').addEventListener('compositionend', e => {
  const { value, selectionStart } = e.target;
  const all = KeyTransfer.clean(value).slice(0, 16);
  const before = KeyTransfer.clean(value.slice(0, selectionStart)).slice(0, 16);
  // After the browser has finished with the composition, unless cleared since.
  const gen = _codeGen;
  setTimeout(() => { if (gen === _codeGen) showCodeValue(before, all.slice(before.length)); }, 0);
});
