const i18n = (key, subs) => chrome.i18n.getMessage(key, subs) || key;

// Apply static labels — __MSG_x__ substitution in HTML only works for packed
// extensions, so unpacked (developer) loads need explicit injection.
for (const el of document.querySelectorAll('[data-i18n]')) {
  const msg = chrome.i18n.getMessage(el.dataset.i18n);
  if (msg) el.textContent = msg;
}

function fmtTime(ms) {
  if (!ms) return i18n('never');
  return new Date(ms).toLocaleString();
}

function fmtIn(ms) {
  const s = Math.round((ms - Date.now()) / 1000);
  if (s <= 0) return i18n('dueNow');
  if (s < 60) return i18n('inSeconds', [String(s)]);
  return i18n('inMinutes', [String(Math.floor(s / 60)), String(s % 60)]);
}

function nextCheckText(at) {
  if (!at) return i18n('nextCheckUnscheduled');
  return i18n('nextCheck', [new Date(at).toLocaleTimeString(), fmtIn(at)]);
}

async function refresh() {
  const state = await chrome.runtime.sendMessage({ type: 'status' });
  const dot = document.getElementById('dot');
  const elState = document.getElementById('state');
  const elSrv = document.getElementById('srv');
  const elLast = document.getElementById('last');
  const elNext = document.getElementById('next');

  dot.classList.toggle('on', state.configured);
  elState.textContent = state.restoring
    ? i18n('stateRestoring')
    : state.configured
      ? i18n('stateActive')
      : i18n('stateNotConfigured');
  elSrv.textContent = state.serverUrl || '—';
  elLast.textContent = i18n('lastBackup', [fmtTime(state.lastSyncAt)]);
  elNext.textContent = nextCheckText(state.nextPollAt);
  const wipe = document.getElementById('wipe');
  if (state.wipeBlocked) {
    wipe.hidden = false;
    wipe.textContent = i18n('wipeBlocked', [
      String(state.wipeBlocked.lastNodeCount),
      String(state.wipeBlocked.count),
    ]);
  } else {
    wipe.hidden = true;
    wipe.textContent = '';
  }
  lastState = state;
  return state;
}

let lastState = null;
let refetching = false;
setInterval(() => {
  if (!lastState || !lastState.nextPollAt) return;
  if (lastState.nextPollAt - Date.now() <= 0) {
    // Due time passed — poll has fired and rescheduled; fetch the new time once.
    if (!refetching) {
      refetching = true;
      refresh().finally(() => { refetching = false; });
    }
    return;
  }
  document.getElementById('next').textContent = nextCheckText(lastState.nextPollAt);
}, 1000);

async function run(button, msgType, busyKey) {
  const result = document.getElementById('result');
  const original = button.textContent;
  button.disabled = true;
  button.textContent = i18n(busyKey);
  result.textContent = '';
  result.className = '';
  try {
    const res = await chrome.runtime.sendMessage({ type: msgType });
    if (res && res.ok) {
      const detail = msgType === 'backup'
        ? (res.skipped ? i18n('alreadyUpToDate') : i18n('backupComplete'))
        : i18n('restoreComplete', [
            String(res.ops ? res.ops.created : 0),
            String(res.ops ? res.ops.updated : 0),
            String(res.ops ? res.ops.moved : 0),
            String(res.ops ? res.ops.removed : 0),
          ]);
      result.textContent = detail;
      result.className = 'ok';
    } else {
      const reason = res && res.reason === 'not-configured'
        ? i18n('notConfiguredReason')
        : (res && (res.error || res.reason)) || i18n('actionFailed');
      result.textContent = reason;
      result.className = 'err';
    }
  } catch (e) {
    result.textContent = String(e);
    result.className = 'err';
  } finally {
    button.disabled = false;
    button.textContent = original;
    refresh();
  }
}

document.getElementById('backup').addEventListener('click', (e) => run(e.target, 'backup', 'backupBusy'));
document.getElementById('restore').addEventListener('click', (e) => run(e.target, 'restore', 'restoreBusy'));
document.getElementById('opts').addEventListener('click', (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});

// Silent health check on open: show a message only when something is wrong.
(async () => {
  const state = await refresh();
  if (!state.configured) return;
  const ping = await chrome.runtime.sendMessage({ type: 'ping' });
  if (ping && ping.ok === false) {
    const result = document.getElementById('result');
    result.textContent = i18n('pingFailed', [ping.error || ping.reason || i18n('actionFailed')]);
    result.className = 'err';
  }
})();
