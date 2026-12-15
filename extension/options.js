const DEFAULTS = { serverUrl: '', token: '', device: '', gzip: true };
const i18n = (key, subs) => chrome.i18n.getMessage(key, subs) || key;

// Apply static labels and placeholders — __MSG_x__ substitution in HTML only
// works for packed extensions, so unpacked loads need explicit injection.
for (const el of document.querySelectorAll('[data-i18n]')) {
  const msg = chrome.i18n.getMessage(el.dataset.i18n);
  if (msg) el.textContent = msg;
}
document.title = i18n('pageTitle');
document.getElementById('serverUrl').placeholder = i18n('serverUrlPlaceholder');
document.getElementById('token').placeholder = i18n('tokenPlaceholder');
document.getElementById('device').placeholder = i18n('devicePlaceholder');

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
    show(i18n('invalidUrl'), 'err');
    return false;
  }
  if (!token) {
    show(i18n('tokenRequired'), 'err');
    return false;
  }
  await chrome.storage.local.set({
    serverUrl,
    token,
    device: document.getElementById('device').value.trim(),
    gzip: document.getElementById('gzip').checked,
  });
  show(i18n('saved'), 'ok');
  return true;
}

// ------------------------------------------------------------ first-sync flow

async function checkAndOffer() {
  const box = document.getElementById('firstSync');
  const info = document.getElementById('checkResult');
  box.hidden = true;
  show(i18n('checkingConnection'), 'ok');
  const res = await send({ type: 'check' });

  if (!res || !res.ok) {
    show(i18n('checkFailed', [res ? res.error : i18n('noResponse')]), 'err');
    return;
  }
  show(i18n('connectionOk'), 'ok');

  if (res.cloud === 'empty') {
    // Nothing in the cloud yet — the only sensible action is uploading local.
    show(i18n('cloudEmpty'), 'ok');
    const done = await send({ type: 'firstSync', mode: 'local' });
    if (done && done.ok !== false) {
      show(i18n('allSet'), 'ok');
    } else {
      show(i18n('uploadFailed', [done ? done.error || done.reason : i18n('noResponse')]), 'err');
    }
    return;
  }

  const when = res.uploadedAt ? new Date(res.uploadedAt).toLocaleString() : i18n('unknownTime');
  info.textContent = i18n('cloudInfo', [
    res.device || i18n('unknownDevice'),
    when,
    String(res.localCount),
  ]);
  box.hidden = false;
}

async function applyChoice() {
  const mode = document.querySelector('input[name="mode"]:checked').value;
  const warnings = {
    cloud: 'confirmUseCloud',
    local: 'confirmUseLocal',
  };
  if (warnings[mode] && !confirm(i18n(warnings[mode]))) return;

  const button = document.getElementById('apply');
  button.disabled = true;
  show(i18n('syncing'), 'ok');
  try {
    const res = await send({ type: 'firstSync', mode });
    if (res && res.ok !== false) {
      const ops = res.ops
        ? i18n('opsDetail', [
            String(res.ops.created),
            String(res.ops.updated),
            String(res.ops.moved),
            String(res.ops.removed),
          ])
        : '';
      show(i18n('doneWithOps', [ops]), 'ok');
      document.getElementById('firstSync').hidden = true;
    } else {
      show(i18n('failedWithReason', [res ? res.error || res.reason : i18n('noResponse')]), 'err');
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
