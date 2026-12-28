'use strict';

// The popup's side of recovery with the master password (recoveryCopy.js):
// Settings → Master password, the recovery-key screen's checkbox, the Sync
// view's cards, and restoring with a saved copy. Loaded before popup.js, whose
// functions and state it uses only once something happens.

const RECOVERY_RISK = 'OTPilot keeps a copy of your vault key, encrypted with your master password. Your master password is never sent. ' +
  'Anyone who gets that copy, from a breach of our database or by getting into your account, can try passwords against it offline: ' +
  'a long password you use nowhere else lowers that risk, it doesn’t remove it. Recovering needs a plan with sync; the copy is kept if your plan ends. ' +
  'Turning it off deletes our copy, not one already downloaded.';

const RECOVERY_NOTICES = {
  replaced: 'Nothing was saved: the copy on your account changed meanwhile.',
  weak: 'Nothing was saved: your new master password isn’t strong enough.',
  'weak-previous': 'Your new master password isn’t strong enough for recovery: the saved copy still uses the previous one.',
  'intent-dropped': 'The recovery you asked for when installing didn’t carry over to the restored key. Turn it on again here.',
  'still-on': 'Another copy was saved meanwhile: recovery is still on.',
};

const rc = id => document.getElementById(id);
const rcShow = (id, on) => { rc(id).hidden = !on; };
const hasSync = plan => !plan || ['personal', 'team_lite', 'team_pro'].includes(plan);
const onDate = at => (at ? new Date(at).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' }) : '');
const otherCopy = status => `the copy saved from ${status.device_name} on ${onDate(status.set_at)}`;

// Runs what's waiting, quietly: the view says how it went.
const runRecovery = () => RecoveryCopy.run().catch(() => null);

// What Settings says about it. Never "on and fine" without a check.
function recoveryState(v) {
  const free = !hasSync(v.plan);
  if (v.op === 'off') return { text: 'Still on: it couldn’t be turned off yet.', warn: true, retry: true };
  if (v.pending?.op === 'activate') {
    const why = v.pending.why === 'inconsistent' ? 'Not saved: some of your synced data can’t be read with this browser’s key.'
      : v.pending.why === 'unchecked' ? 'Not saved yet: couldn’t check that your key opens your synced data.'
        : !v.pending.user ? 'Not on yet: it turns on when you enable sync.'
          : 'Not saved yet.';
    return { text: why, warn: !!v.pending.why, retry: !!v.pending.user, cancel: true };
  }
  if (v.remote === 'unknown') return { text: v.signedIn ? 'Couldn’t check your account.' : 'Off on this browser. Sign in to see your account.', retry: v.signedIn, on: !v.signedIn && 'Turn on' };
  if (v.remote === 'absent') {
    return free ? { text: 'Off. It needs a plan with sync.' } : { text: 'Off.', on: 'Turn on' };
  }
  const off = v.status.copy_id;
  if (free) return { text: `A recovery copy exists (saved from ${v.status.device_name}). Get a plan with sync to use it.`, off };
  if (!v.mine) {
    return { text: `A copy saved from ${v.status.device_name} on ${onDate(v.status.set_at)} exists. It uses that browser’s master password; this browser can’t check it.`, off, on: 'Use this browser’s instead' };
  }
  if (v.check === 'inconsistent') return { text: 'A copy is saved, but it may not work: some of your synced data can’t be read with this browser’s key.', warn: true, off, retry: true, on: 'Save a new one' };
  if (v.previous) return { text: 'The saved copy still uses your previous master password.', warn: true, off, retry: v.op === 'update', on: v.op !== 'update' && 'Update' };
  if (v.check !== 'verified') return { text: 'A copy is saved, but it hasn’t been checked against your synced data.', warn: true, off, retry: true };
  return { text: 'On. It uses this browser’s master password, and was checked against your synced data.', off };
}

let _rcView = null;
let _rcSeq = 0;
async function renderRecoverySection({ recheck = false } = {}) {
  const seq = ++_rcSeq;
  const view = await RecoveryCopy.view({ recheck });
  if (seq !== _rcSeq) return;
  _rcView = view;
  const s = recoveryState(view);
  rc('rc-state').textContent = s.text;
  rc('rc-state').classList.toggle('rc-warn', !!s.warn);
  rc('rc-notice').textContent = RECOVERY_NOTICES[view.notice] ?? '';
  rcShow('rc-notice', !!RECOVERY_NOTICES[view.notice]);
  rc('rc-on').textContent = s.on || 'Turn on';
  rcShow('rc-on', !!s.on && rc('rc-form').hidden);
  rcShow('rc-off', !!s.off);
  rcShow('rc-retry', !!s.retry);
  rcShow('rc-cancel', !!s.cancel);
  if (!s.on) closeRecoveryForm();
}

function closeRecoveryForm() {
  rcShow('rc-form', false);
  rc('rc-password').value = '';
  rc('rc-err').textContent = '';
}

rc('rc-on').addEventListener('click', () => {
  rc('rc-risk').textContent = RECOVERY_RISK + (_rcView?.remote === 'present' && !_rcView.mine
    ? ` This replaces ${otherCopy(_rcView.status)}: to recover you’ll need this browser’s master password.` : '');
  rcShow('rc-on', false); // the form's own button from here
  rcShow('rc-form', true);
  rc('rc-password').focus();
});

rc('rc-confirm').addEventListener('click', async () => {
  const password = rc('rc-password').value;
  if (!password) { rc('rc-err').textContent = 'Enter your master password.'; return; }
  const btn = rc('rc-confirm');
  setLockButtonState(btn, true);
  try {
    const answer = await RecoveryCopy.request(password, _rcView?.status ?? undefined);
    if (!answer.ok) {
      rc('rc-err').textContent = answer.weak ? `${answer.reason} Change your master password above, then turn this on.` : answer.reason;
      return;
    }
    closeRecoveryForm();
    await runRecovery();
    await renderRecoverySection({ recheck: true });
  } finally {
    setLockButtonState(btn, false);
  }
});
rc('rc-password').addEventListener('keydown', e => { if (e.key === 'Enter') rc('rc-confirm').click(); });

rc('rc-off').addEventListener('click', async () => {
  const copy = _rcView?.status?.copy_id;
  if (!copy) return;
  rc('rc-off').disabled = true;
  await RecoveryCopy.turnOff(copy).catch(() => null);
  rc('rc-off').disabled = false;
  await renderRecoverySection();
});
rc('rc-retry').addEventListener('click', async () => {
  rc('rc-retry').disabled = true;
  await runRecovery();
  await renderRecoverySection({ recheck: true });
  rc('rc-retry').disabled = false;
});
rc('rc-cancel').addEventListener('click', async () => {
  await RecoveryCopy.cancel();
  await renderRecoverySection();
});

rc('row-settings-password').addEventListener('click', () => {
  closeRecoveryForm();
  rc('rc-state').textContent = 'Checking…';
  for (const id of ['rc-on', 'rc-off', 'rc-retry', 'rc-cancel', 'rc-notice']) rcShow(id, false);
  renderRecoverySection({ recheck: true }).then(() => RecoveryCopy.seen());
});

// ── Recovery-key screen (after setup or upgrading) ─────────────────────────

async function renderKitOffer(offer) {
  rcShow('kit-recovery', false);
  rc('kit-recovery-check').checked = false;
  rc('kit-recovery-check').disabled = false;
  rcShow('kit-recovery-form', false);
  rc('kit-recovery-msg').textContent = '';
  if (!offer) return;
  const d = await chrome.storage.local.get([RecoveryCopy.PENDING, RecoveryCopy.OWNED, 'cloudSession', 'userPlan']);
  if (d[RecoveryCopy.PENDING] || d[RecoveryCopy.OWNED] || (d.cloudSession && !hasSync(d.userPlan))) return;
  rc('kit-recovery-risk').textContent = RECOVERY_RISK;
  rcShow('kit-recovery', true);
}

rc('kit-recovery-check').addEventListener('change', async e => {
  rc('kit-recovery-msg').textContent = '';
  rcShow('kit-recovery-form', e.target.checked);
  if (e.target.checked) rc('kit-recovery-password').focus();
  else { rc('kit-recovery-password').value = ''; await RecoveryCopy.cancel(); }
});

rc('kit-recovery-confirm').addEventListener('click', async () => {
  const msg = rc('kit-recovery-msg');
  const password = rc('kit-recovery-password').value;
  if (!password) { msg.textContent = 'Enter your master password.'; return; }
  const btn = rc('kit-recovery-confirm');
  setLockButtonState(btn, true);
  try {
    const shown = await RecoveryCopy.serverStatus().catch(() => null);
    const answer = await RecoveryCopy.request(password, shown ?? undefined);
    if (!answer.ok) {
      msg.textContent = answer.weak ? `${answer.reason} You can change your master password later in Settings and turn this on there.` : answer.reason;
      return;
    }
    rc('kit-recovery-password').value = '';
    rcShow('kit-recovery-form', false);
    const done = await runRecovery();
    // Saved: unticking here wouldn't delete it (Settings → Turn off does).
    rc('kit-recovery-check').disabled = done === 'done';
    const { [RecoveryCopy.PENDING]: pending } = await chrome.storage.local.get(RecoveryCopy.PENDING);
    msg.textContent = done === 'done' ? 'Recovery copy saved.'
      : !pending?.user ? 'Not on yet: it turns on when you enable sync.'
        : 'Not saved yet: see Settings → Master password.';
  } finally {
    setLockButtonState(btn, false);
  }
});
rc('kit-recovery-password').addEventListener('keydown', e => { if (e.key === 'Enter') rc('kit-recovery-confirm').click(); });

// ── Enabling sync (#sv-newkey) ─────────────────────────────────────────────

let _newKeyShown; // the server's status when the line was drawn
async function renderNewKeyRecovery() {
  const intent = await RecoveryCopy.intent();
  const session = await SupabaseAuth.getSession();
  if (!intent || !session) { rcShow('newkey-recovery', false); return; }
  _newKeyShown = (await RecoveryCopy.serverStatus().catch(() => null)) ?? undefined;
  // Ticked when first shown; a redraw keeps what the user chose.
  if (rc('newkey-recovery').hidden) rc('newkey-recovery-check').checked = true;
  rc('newkey-recovery-text').textContent = `Turn on master password recovery for ${session.user.email}` +
    (_newKeyShown?.exists ? ` (replaces ${otherCopy(_newKeyShown)})` : '');
  rcShow('newkey-recovery', true);
}

// What the click on "Enable sync" decided, taken before anything it starts.
async function newKeyRecoveryChoice() {
  if (rc('newkey-recovery').hidden) return null;
  return { intent: rc('newkey-recovery-check').checked ? await RecoveryCopy.intent() : null, shown: _newKeyShown };
}
async function applyRecoveryChoice(choice) {
  if (!choice) return;
  if (choice.intent) await RecoveryCopy.bind(choice.intent, choice.shown);
  else await RecoveryCopy.cancel();
}

// ── Sync view ──────────────────────────────────────────────────────────────

// Set after a restore or Start fresh: the card offers to save a copy.
const RECOVERY_OFFER = 'recoveryOffer';

async function renderSyncRecovery() {
  rcShow('sync-recovery', false);
  const { restoreUnreadable } = await chrome.storage.local.get('restoreUnreadable');
  rcShow('sync-unreadable', !!restoreUnreadable);
  if (restoreUnreadable) rc('sync-unreadable').textContent = unreadableText(restoreUnreadable);
  const [{ [RECOVERY_OFFER]: offer }, v] = [await chrome.storage.local.get(RECOVERY_OFFER), await RecoveryCopy.view()];
  const fine = v.mine && v.check === 'verified' && !v.previous;
  let text = '';
  if (v.op !== 'none' || (v.mine && !fine) || v.notice) text = RECOVERY_NOTICES[v.notice] ?? recoveryState(v).text;
  else if (offer === 'startfresh' && v.remote === 'present' && !fine) text = 'Start fresh finished. The saved recovery copy may no longer work: save a new one.';
  else if (offer === 'restore' && !v.mine) text = 'You can recover this vault with your master password, if you save a copy from this browser.';
  if (!text || (await CloudSync.startFreshPending())) return;
  rc('sync-recovery-text').textContent = text;
  rcShow('sync-recovery', true);
}

const unreadableText = count => `${count} item${count === 1 ? '' : 's'} on the server couldn’t be read with this key and ${count === 1 ? 'wasn’t' : 'weren’t'} restored.`;

rc('btn-sync-recovery').addEventListener('click', async () => {
  await chrome.storage.local.remove(RECOVERY_OFFER);
  showView('settings');
  rc('row-settings-password').click();
});

async function renderFreeRecovery() {
  rcShow('free-recovery', false);
  const v = await RecoveryCopy.view();
  if (v.remote !== 'present' && v.op !== 'off') return;
  rc('free-recovery-text').textContent = v.op === 'off' ? 'Master password recovery couldn’t be turned off yet.'
    : `A master password recovery copy exists (saved from ${v.status.device_name}). Get a plan with sync to use it again.`;
  rc('btn-free-recovery-off').dataset.copy = v.status?.copy_id ?? '';
  rcShow('free-recovery', true);
}
rc('btn-free-recovery-off').addEventListener('click', async e => {
  const { copy } = e.currentTarget.dataset;
  if (copy) await RecoveryCopy.turnOff(copy).catch(() => null);
  else await runRecovery();
  await renderFreeRecovery();
});

// ── Stop syncing ───────────────────────────────────────────────────────────

async function renderStopRecovery() {
  rcShow('stop-recovery', false);
  rc('stop-recovery-check').checked = false;
  rc('stop-recovery-err').textContent = '';
  const v = await RecoveryCopy.view();
  if (v.remote !== 'present') return;
  rc('stop-recovery').dataset.copy = v.status.copy_id;
  rcShow('stop-recovery', true);
}

// False when the copy was to be deleted and wasn't: nothing claims it was.
async function deleteCopyOnStop() {
  if (rc('stop-recovery').hidden || !rc('stop-recovery-check').checked) return true;
  const done = await RecoveryCopy.turnOff(rc('stop-recovery').dataset.copy).catch(() => null);
  const status = done === 'done' ? await RecoveryCopy.serverStatus().catch(() => null) : null;
  if (status && !status.exists) return true;
  rc('stop-recovery-err').textContent = 'Syncing stopped on this browser, but the recovery copy couldn’t be deleted: it’s still on your account. Try again, or uncheck the box to sign out and keep it.';
  return false;
}

// ── Restore with the saved copy (#sv-restore) ──────────────────────────────

// Downloaded once, kept in memory for another try at the password; gone on a
// lock or on leaving the view.
let _copy = null;
function forgetRecoveryCopy() {
  _copy = null;
  for (const id of ['restore-copy-password', 'restore-copy-local']) rc(id).value = '';
  rcShow('restore-copy-local', false);
  rc('restore-copy-err').textContent = '';
}

// Redrawn while the user types: what's on screen is only hidden once the
// server says there is no copy.
async function renderRestoreCopy() {
  const status = await RecoveryCopy.serverStatus().catch(() => null);
  if (!status?.exists) { rcShow('restore-copy', false); return; }
  rc('restore-copy-text').textContent = `Don't have the key? Use the master password you had on ${status.device_name} (saved ${onDate(status.set_at)}).`;
  rcShow('restore-copy', true);
}

rc('btn-restore-copy').addEventListener('click', async () => {
  const err = rc('restore-copy-err');
  const password = rc('restore-copy-password').value;
  const localShown = !rc('restore-copy-local').hidden;
  const local = localShown ? rc('restore-copy-local').value : password;
  err.textContent = '';
  if (_pendingRestore) { await finishRestore(); return; } // Try again: the key is in
  if (!password) { err.textContent = 'Enter that master password.'; return; }
  if (localShown && !local) { err.textContent = 'Enter this browser’s master password.'; return; }
  const btn = rc('btn-restore-copy');
  setLockButtonState(btn, true);
  try {
    const user = (await SupabaseAuth.getSession())?.user?.id;
    if (_copy?.user !== user) _copy = { user, ...(await RecoveryCopy.download()) };
    let raw;
    try { raw = await VaultCrypto.unwrapVaultKey(_copy.wrapped, password); }
    catch { err.textContent = 'Wrong master password for this copy.'; return; }
    const key = VaultCrypto.b64e(raw);
    raw.fill(0);
    // This browser's own password protects the key here: often the same one.
    if (!(await VaultKeys.unlock(local))) {
      err.textContent = localShown ? 'Incorrect master password for this browser.' : 'This browser has a different master password: enter it too.';
      rcShow('restore-copy-local', true);
      return;
    }
    await adoptRestoredKey(key, local, { errEl: err, fromCopy: true });
  } catch (e) {
    err.textContent = e.message;
  } finally {
    setLockButtonState(btn, false);
  }
});
for (const id of ['restore-copy-password', 'restore-copy-local']) {
  rc(id).addEventListener('keydown', e => { if (e.key === 'Enter') rc('btn-restore-copy').click(); });
}

// An open popup follows what the background (or another window) did.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || _popupLocked) return;
  if (![RecoveryCopy.PENDING, RecoveryCopy.OFF, RecoveryCopy.OWNED, RecoveryCopy.NOTICE].some(k => k in changes)) return;
  if (rc('settings-panel').style.display !== 'none' && rc('settings-password-view').style.display !== 'none') renderRecoverySection();
  if (rc('sync-panel').style.display !== 'none' && !rc('sv-active').classList.contains('hidden')) renderSyncRecovery();
});
