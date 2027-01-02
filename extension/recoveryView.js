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
  'turn-on-again': 'Your new master password is strong enough. Recovery isn’t on: turn it on again to use it.',
  'key-changed': 'The saved recovery copy is of your previous recovery key. Turn recovery on again to save one of this key.',
};

const rc = id => document.getElementById(id);
const rcShow = (id, on) => { rc(id).hidden = !on; };
const hasSync = plan => !plan || ['personal', 'team_lite', 'team_pro'].includes(plan);
const onDate = at => (at ? new Date(at).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' }) : '');
const otherCopy = status => `the copy saved from ${status.device_name} on ${onDate(status.set_at)}`;

// Runs what's waiting, quietly: the view says how it went.
const runRecovery = () => RecoveryCopy.run().catch(() => null);

// What a master password change left of the copy, as it really is; '' when it
// followed (or there's nothing to follow).
function recoveryAfterPasswordChange(v) {
  if (v.notice === 'weak-previous') return 'Recovery still uses your previous one.';
  if (v.notice === 'turn-on-again') return 'Turn recovery on again to use it.';
  if (v.notice === 'weak') return 'Recovery wasn’t turned on: it needs a stronger one.';
  if (v.notice === 'replaced') return 'The recovery copy changed meanwhile: check it below.';
  if (v.notice === 'key-changed') return 'The recovery copy is of your previous key: see below.';
  if (v.op === 'update') return 'The recovery copy isn’t updated yet: it still uses the previous one.';
  if (v.previous) return 'Recovery still uses your previous one.';
  return '';
}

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
  await warnPendingRemoval();
});

// A removal still waiting survives a Cancel: said, so it isn't taken for undone.
async function warnPendingRemoval() {
  if ((await RecoveryCopy.inUse()) && (await RecoveryCopy.view()).op === 'off') {
    setStatus('The deletion of your recovery copy is still pending: it will be deleted.', false);
  }
}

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
    // Another browser's copy is only replaced where that's said: Settings.
    if (shown?.exists) {
      msg.textContent = `Your account already has ${otherCopy(shown)}. To replace it, use Settings → Master password.`;
      return;
    }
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
let _newKeyDrawing = Promise.resolve();
const NEW_KEY_WAIT_MS = 3000;
function renderNewKeyRecovery() {
  _newKeyShown = undefined;
  _newKeyDrawing = drawNewKeyRecovery().catch(() => {});
  return _newKeyDrawing;
}
async function drawNewKeyRecovery() {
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

// What the click on "Enable sync" decided. A quick one waits (a while) for the
// line to be drawn; if it never is, what was asked at install still stands, and
// without the server's answer it can't replace anyone's copy.
async function newKeyRecoveryChoice() {
  const unseen = rc('newkey-recovery').hidden;
  const unticked = !unseen && !rc('newkey-recovery-check').checked;
  await Promise.race([_newKeyDrawing, new Promise(r => setTimeout(r, NEW_KEY_WAIT_MS))]);
  const drawn = !rc('newkey-recovery').hidden;
  const wanted = drawn ? rc('newkey-recovery-check').checked : !unticked;
  const intent = await RecoveryCopy.intent();
  if (!intent) return null;
  const shown = _newKeyShown;
  // Clicked before the line said it replaces a copy: asked now.
  if (wanted && unseen && shown?.exists && !(await askConfirm({
    title: 'Replace the saved recovery copy?',
    text: `Master password recovery would replace ${otherCopy(shown)}: recovering would then need this browser’s master password.`,
    confirm: 'Replace it',
  }))) return { intent: null, shown: undefined };
  return { intent: wanted ? intent : null, shown };
}
async function applyRecoveryChoice(choice) {
  if (!choice) return;
  if (choice.intent) await RecoveryCopy.bind(choice.intent, choice.shown);
  else await RecoveryCopy.cancel();
}

// ── Sync view ──────────────────────────────────────────────────────────────

// Set after a restore or Start fresh: the card offers to save a copy.
const RECOVERY_OFFER = 'recoveryOffer';

// This browser's items not uploaded because the restore found the server's
// record unreadable and said it would stay. Draws the notice; returns how many.
async function renderHeld() {
  const { records, deletions } = await VaultSync.held();
  const n = records.length, gone = deletions.length;
  rcShow('sync-held', !!(n || gone));
  rc('sync-held-text').textContent = [
    n && `${itemCount(n)} on this browser ${n === 1 ? 'isn’t' : 'aren’t'} uploaded: the server’s copy couldn’t be read with your key, and is kept as it is. Uploading replaces that copy, which another device may still be able to read.`,
    gone && `${gone} ${gone === 1 ? 'deletion' : 'deletions'} made here ${gone === 1 ? 'isn’t' : 'aren’t'} applied to the server either: the copy there is kept.`,
  ].filter(Boolean).join(' ');
  rc('btn-sync-held').textContent = `Upload this browser’s version`;
  rcShow('btn-sync-held', !!n);
  return { n, gone };
}

// The Sync view's "it worked": never a bare "Synced" while something is held.
async function syncSetDone(state, text) {
  const { n, gone } = await renderHeld();
  const left = [n && `${itemCount(n)} from this browser not uploaded`, gone && `${gone} ${gone === 1 ? 'deletion' : 'deletions'} not applied`].filter(Boolean);
  syncSetStatus(left.length ? 'error' : state, [text, ...left].join(' · '));
}

rc('btn-sync-held').addEventListener('click', async () => {
  const n = (await VaultSync.held()).records.length;
  if (!n || !(await askConfirm({
    title: 'Replace the server’s copy?',
    text: `This replaces the server’s copy of ${itemCount(n)} with this browser’s version. Your key can’t read that copy, but another device may still be able to.`,
    confirm: 'Replace it',
  }))) return;
  rc('btn-sync-held').disabled = true;
  try {
    await VaultSync.release(await VaultKeys.getKey());
    await doSync();
  } catch (e) {
    setStatus(e.message, false);
  } finally {
    rc('btn-sync-held').disabled = false;
    await renderHeld();
  }
});

async function renderSyncRecovery() {
  await renderHeld();
  rcShow('sync-recovery', false);
  const omitted = await restoreOmissions();
  rcShow('sync-unreadable', !!omitted);
  rc('sync-unreadable').textContent = omitted;
  if (!(await RecoveryCopy.inUse()) && !(await chrome.storage.local.get(RECOVERY_OFFER))[RECOVERY_OFFER]) return;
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

const itemCount = n => `${n} item${n === 1 ? '' : 's'}`;

// What a restore left out, from what the syncs since actually pulled; ''
// when nothing (or there was no restore).
async function restoreOmissions() {
  const d = await chrome.storage.local.get(['restoreUnreadable', VaultSync.STATE]);
  if (!d.restoreUnreadable) return '';
  const n = Object.keys(d[VaultSync.STATE]?.unread ?? {}).length;
  return [
    n && `${itemCount(n)} on the server couldn’t be read with this key and ${n === 1 ? 'wasn’t' : 'weren’t'} restored.`,
    d.restoreUnreadable.keepBlob && 'The backup kept for OTPilot 1.x devices couldn’t be read; it was left as it is.',
  ].filter(Boolean).join(' ');
}

const PARTIAL_RESTORE_TITLE = 'Some of your synced data can’t be read';
async function confirmPartialRestore({ blob, items, unreadable, unreadableIds = [] }) {
  const read = items - unreadable;
  const here = Object.keys(await VaultStore.listRecords()).filter(id => unreadableIds.includes(id)).length;
  return askConfirm({
    title: PARTIAL_RESTORE_TITLE,
    text: [
      `${itemCount(read)} can be read with this key and ${unreadable} can’t.`,
      unreadable ? 'The ones that can’t stay on the server as they are.' : '',
      here ? `${here} of them ${here === 1 ? 'is' : 'are'} also on this browser: what’s here won’t be uploaded over ${here === 1 ? 'it' : 'them'}.` : '',
      blob === false ? 'The backup kept for OTPilot 1.x devices can’t be read either; it’s left as it is.' : '',
    ].filter(Boolean).join(' '),
    confirm: 'Restore what can be read',
    danger: false,
  });
}

rc('btn-sync-recovery').addEventListener('click', async () => {
  await chrome.storage.local.remove(RECOVERY_OFFER);
  showView('settings');
  rc('row-settings-password').click();
});

async function renderFreeRecovery() {
  rcShow('free-recovery', false);
  const { syncEnabled } = await chrome.storage.local.get('syncEnabled');
  if (!syncEnabled && !(await RecoveryCopy.inUse())) return;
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
  if (!(await RecoveryCopy.inUse())) return;
  const v = await RecoveryCopy.view();
  if (v.remote !== 'present') return;
  rc('stop-recovery').dataset.copy = v.status.copy_id;
  // Whose it is, for a confirmation after the session expired.
  rc('stop-recovery').dataset.user = (await SupabaseAuth.getSession())?.user?.id ?? '';
  rcShow('stop-recovery', true);
  if (v.op === 'off') rc('stop-recovery-err').textContent = 'A deletion you asked for is still waiting. Left unchecked, the copy is kept.';
}

// What "Yes, stop syncing" does about the copy. False: it stays on the
// confirmation, saying what is true; nothing claims a deletion that isn't.
async function settleCopyOnStop() {
  const note = rc('stop-recovery-err');
  if (rc('stop-recovery').hidden) return true;
  if (!rc('stop-recovery-check').checked) {
    // Kept: a deletion still waiting from an earlier try must not come later.
    // Said to be kept only if the server says it's there.
    const now = await RecoveryCopy.keep(rc('stop-recovery').dataset.user);
    if (now === 'present') return true;
    rcShow('stop-recovery', false);
    note.textContent = now === 'gone'
      ? 'The recovery copy had already been deleted: it isn’t on your account any more. Press again to sign out.'
      : 'Couldn’t check whether the recovery copy is still on your account; it may have been deleted already. Press again to sign out.';
    return false;
  }
  const done = await RecoveryCopy.turnOff(rc('stop-recovery').dataset.copy).catch(() => null);
  // Asked even when the answer was lost: it may have been deleted.
  const status = await RecoveryCopy.serverStatus().catch(() => null);
  if (status && !status.exists) {
    await RecoveryCopy.keep(rc('stop-recovery').dataset.user); // nothing left to delete
    return true;
  }
  note.textContent = status
    ? 'Syncing stopped on this browser, but the recovery copy couldn’t be deleted: it’s still on your account. Try again, or uncheck the box to sign out and keep it.'
    : 'Syncing stopped on this browser, but we couldn’t confirm the recovery copy was deleted. Try again, or uncheck the box to sign out and keep it if it’s still there.';
  return false;
}

// ── Restore with the saved copy (#sv-restore) ──────────────────────────────

// Downloaded once, kept in memory for another try at the password; gone on a
// lock or on leaving the view.
let _copy = null;
// Goes up whenever a restore under way (typed key or copy) is to be abandoned:
// the vault locking, leaving the view, another sign-in.
let _restoreGen = 0;
function forgetRecoveryCopy() {
  _restoreGen++;
  // A question it was waiting on is answered "Cancel".
  document.querySelector(`.ag-layer-own [aria-label="${PARTIAL_RESTORE_TITLE}"] [data-act=cancel]`)?.click();
  _copy = null;
  for (const id of ['restore-copy-password', 'restore-copy-local']) rc(id).value = '';
  rcShow('restore-copy-local', false);
  rc('restore-copy-err').textContent = '';
  forgetTransferCode();
}

async function restoreAccount() {
  const { cloudSession: s } = await chrome.storage.local.get('cloudSession');
  return s ? { user: s.user?.id, signInId: s.signInId } : null;
}
async function newRestoreOp() {
  const gen = _restoreGen;
  return { gen, account: await restoreAccount() };
}
// Still wanted: not abandoned, the same sign-in, and the vault still unlocked.
async function restoreAlive({ gen, account }) {
  const now = await restoreAccount();
  const key = await VaultKeys.getKey();
  return gen === _restoreGen && !!key && now?.user === account?.user && now?.signInId === account?.signInId;
}
chrome.storage.onChanged.addListener((changes, area) => {
  const c = changes.cloudSession;
  if (area === 'local' && c && (c.oldValue?.user?.id !== c.newValue?.user?.id || c.oldValue?.signInId !== c.newValue?.signInId)) {
    forgetRecoveryCopy();
    forgetTransferView();
  }
});

// Redrawn while the user types: what's on screen is only hidden once the
// server says there is no copy.
async function renderRestoreCopy() {
  const status = await RecoveryCopy.serverStatus().catch(() => null);
  _copyExists = !!status?.exists;
  if (_copyExists) {
    rc('restore-copy-text').textContent = `Use the master password you had on ${status.device_name} (saved ${onDate(status.set_at)}).`;
  }
  showRestoreMode();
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
  // Every await below may outlive what the user wanted: checked after each.
  let op;
  try {
    op = await newRestoreOp();
    if (_copy?.user !== op.account?.user) {
      const got = await RecoveryCopy.download();
      if (!(await restoreAlive(op))) return;
      _copy = { user: op.account?.user, ...got };
    }
    let raw;
    try { raw = await VaultCrypto.unwrapVaultKey(_copy.wrapped, password); }
    catch {
      if (await restoreAlive(op)) err.textContent = 'Wrong master password for this copy.';
      return;
    }
    const key = VaultCrypto.b64e(raw);
    raw.fill(0);
    if (!(await restoreAlive(op))) return;
    // This browser's own password protects the key here: often the same one.
    // Checked only: a late answer must never unlock a locked vault.
    const mine = await VaultKeys.verifyPassword(local);
    if (!(await restoreAlive(op))) return;
    if (!mine) {
      err.textContent = localShown ? 'Incorrect master password for this browser.' : 'This browser has a different master password: enter it too.';
      rcShow('restore-copy-local', true);
      return;
    }
    await adoptRestoredKey(key, local, { errEl: err, fromCopy: true, op });
  } catch (e) {
    if (op?.gen === _restoreGen) err.textContent = e.message;
  } finally {
    setLockButtonState(btn, false);
  }
});
for (const id of ['restore-copy-password', 'restore-copy-local']) {
  rc(id).addEventListener('keydown', e => { if (e.key === 'Enter') rc('btn-restore-copy').click(); });
}

// An open popup follows what the background (or another window) did.
chrome.storage.onChanged.addListener((changes, area) => {
  // (popup.js, loaded after this, declares it: before that there's nothing to redraw.)
  if (area !== 'local' || typeof _popupLocked === 'undefined' || _popupLocked) return;
  if (![RecoveryCopy.PENDING, RecoveryCopy.OFF, RecoveryCopy.OWNED, RecoveryCopy.NOTICE].some(k => k in changes)) return;
  if (rc('settings-panel').style.display !== 'none' && rc('settings-password-view').style.display !== 'none') renderRecoverySection();
  if (rc('sync-panel').style.display !== 'none' && !rc('sv-active').classList.contains('hidden')) renderSyncRecovery();
});
