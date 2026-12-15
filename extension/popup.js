function fmtTime(ms) {
  if (!ms) return 'never';
  return new Date(ms).toLocaleString();
}

function fmtIn(ms) {
  const s = Math.round((ms - Date.now()) / 1000);
  if (s <= 0) return 'due now';
  if (s < 60) return `in ${s}s`;
  return `in ${Math.floor(s / 60)}m ${s % 60}s`;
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
    ? 'Restoring…'
    : state.configured
      ? 'Active'
      : 'Not configured';
  elSrv.textContent = state.serverUrl || '—';
  elLast.textContent = `Last backup: ${fmtTime(state.lastSyncAt)}`;
  elNext.textContent = state.nextPollAt
    ? `Next check: ${new Date(state.nextPollAt).toLocaleTimeString()} (${fmtIn(state.nextPollAt)})`
    : 'Next check: not scheduled (reload the extension)';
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
  const elNext = document.getElementById('next');
  elNext.textContent = `Next check: ${new Date(lastState.nextPollAt).toLocaleTimeString()} (${fmtIn(lastState.nextPollAt)})`;
}, 1000);

async function run(button, msgType, busyLabel) {
  const result = document.getElementById('result');
  const original = button.textContent;
  button.disabled = true;
  button.textContent = busyLabel;
  result.textContent = '';
  result.className = '';
  try {
    const res = await chrome.runtime.sendMessage({ type: msgType });
    if (res && res.ok) {
      let detail = msgType === 'backup'
        ? (res.skipped ? 'Already up to date.' : 'Backup complete.')
        : `Restore complete (${res.ops ? `${res.ops.created} created, ${res.ops.updated} updated, ${res.ops.moved} moved, ${res.ops.removed} removed` : 'no changes'}).`;
      result.textContent = detail;
      result.className = 'ok';
    } else {
      const reason = res && res.reason === 'not-configured'
        ? 'Configure server URL and token first.'
        : (res && (res.error || res.reason)) || 'Failed.';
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

document.getElementById('backup').addEventListener('click', (e) => run(e.target, 'backup', 'Backing up…'));
document.getElementById('restore').addEventListener('click', (e) => run(e.target, 'restore', 'Restoring…'));
document.getElementById('opts').addEventListener('click', (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});

refresh();
