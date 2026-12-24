// Shown once, after a new install (background.js openWelcome): where OTPilot is,
// how to pin it, and a button to open it. Everything here is local.

chrome.storage.local.get('theme', d => { if (d.theme) document.body.dataset.theme = d.theme; });

// The pin step is marked only when Chrome says the icon is on the toolbar; a
// browser that can't tell shows no mark.
async function checkPinned() {
  let pinned = false;
  try { pinned = (await chrome.action.getUserSettings()).isOnToolbar === true; } catch { /* no such API */ }
  for (const id of ['step-puzzle', 'step-pin']) document.getElementById(id).classList.toggle('done', pinned);
  const status = document.getElementById('pinned');
  const text = pinned ? '✓ OTPilot is pinned to your toolbar' : '';
  if (status.textContent !== text) status.textContent = text; // announced once
}
checkPinned();
setInterval(checkPinned, 1000);

document.getElementById('open').addEventListener('click', async () => {
  try {
    await chrome.action.openPopup();
  } catch {
    // No openPopup here (or Chrome refused): the popup in a window of its own.
    await chrome.windows.create({ url: chrome.runtime.getURL('popup.html?window=1'), type: 'popup', width: 620, height: 640, focused: true });
  }
});
