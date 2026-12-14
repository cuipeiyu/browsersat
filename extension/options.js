const DEFAULTS = { serverUrl: '', token: '', device: '', gzip: true };

function send(msg) {
  return new Promise((resolve) => chrome.runtime.sendMessage(msg, resolve));
}

async function load() {
  const cfg = await chrome.storage.local.get(DEFAULTS);
  document.getElementById('serverUrl').value = cfg.serverUrl;
  document.getElementById('token').value = cfg.token;
  document.getElementById('device').value = cfg.device;
  document.getElementById('gzip').checked = cfg.gzip;
  const { initialSyncDone } = await chrome.storage.local.get({ initialSyncDone: false });
  if (cfg.serverUrl && cfg.token && !initialSyncDone) await checkAndOffer();
}

async function save() {
  const serverUrl = document.getElementById('serverUrl').value.trim();
  const token = document.getElementById('token').value.trim();
  if (!serverUrl.startsWith('http://') && !serverUrl.startsWith('https://')) {
    show('Server URL must start with http:// or https://', 'err');
    return false;
  }
  if (!token) {
    show('Token is required', 'err');
    return false;
  }
  await chrome.storage.local.set({
    serverUrl,
    token,
    device: document.getElementById('device').value.trim(),
    gzip: document.getElementById('gzip').checked,
  });
  show('Saved.', 'ok');
  return true;
}

// ------------------------------------------------------------ first-sync flow

async function checkAndOffer() {
  const box = document.getElementById('firstSync');
  const info = document.getElementById('checkResult');
  box.hidden = true;
  show('Checking connection…', 'ok');
  const res = await send({ type: 'check' });

  if (!res || !res.ok) {
    show(`Check failed: ${res ? res.error : 'no response from background'}`, 'err');
    return;
  }
  show('Connection OK.', 'ok');

  if (res.cloud === 'empty') {
    // Nothing in the cloud yet — the only sensible action is uploading local.
    show('Connection OK. The cloud is empty — uploading this browser\'s bookmarks…', 'ok');
    const done = await send({ type: 'firstSync', mode: 'local' });
    if (done && done.ok !== false) {
      show('All set — local bookmarks uploaded as the initial cloud copy. Sync is now active. You can close this page.', 'ok');
    } else {
      show(`Upload failed: ${done ? done.error || done.reason : 'no response'}`, 'err');
    }
    return;
  }

  const when = res.uploadedAt ? new Date(res.uploadedAt).toLocaleString() : 'unknown time';
  info.textContent =
    `Cloud: last uploaded by "${res.device || 'unknown device'}" at ${when}. ` +
    `This browser: ${res.localCount} bookmarks.`;
  box.hidden = false;
}

async function applyChoice() {
  const mode = document.querySelector('input[name="mode"]:checked').value;
  const warnings = {
    cloud: 'Use cloud: bookmarks that exist only in THIS browser will be DELETED. Continue?',
    local: 'Use this browser: the cloud snapshot will be REPLACED by this browser\'s bookmarks. Other devices will pull this on their next sync. Continue?',
  };
  if (warnings[mode] && !confirm(warnings[mode])) return;

  const button = document.getElementById('apply');
  button.disabled = true;
  show('Syncing…', 'ok');
  try {
    const res = await send({ type: 'firstSync', mode });
    if (res && res.ok !== false) {
      const ops = res.ops
        ? ` created ${res.ops.created}, updated ${res.ops.updated}, moved ${res.ops.moved}, removed ${res.ops.removed}`
        : '';
      show(`Done.${ops} Sync is now active. You can close this page.`, 'ok');
      document.getElementById('firstSync').hidden = true;
    } else {
      show(`Failed: ${res ? res.error || res.reason : 'no response'}`, 'err');
    }
  } finally {
    button.disabled = false;
  }
}

// Status messages persist until the next action replaces them — no auto-clear,
// so results (and errors) stay readable.
function show(text, cls) {
  const status = document.getElementById('status');
  status.textContent = text;
  status.className = cls;
}

document.getElementById('save').addEventListener('click', async () => {
  if (await save()) await checkAndOffer();
});
document.getElementById('apply').addEventListener('click', applyChoice);
load();
