function fmtTime(ms) {
  if (!ms) return 'never';
  return new Date(ms).toLocaleString();
}

async function refresh() {
  const state = await chrome.runtime.sendMessage({ type: 'status' });
  const dot = document.getElementById('dot');
  const elState = document.getElementById('state');
  const elSrv = document.getElementById('srv');
  const elLast = document.getElementById('last');

  dot.classList.toggle('on', state.configured);
  elState.textContent = state.restoring
    ? 'Restoring…'
    : state.configured
      ? 'Active'
      : 'Not configured';
  elSrv.textContent = state.serverUrl || '—';
  elLast.textContent = `Last backup: ${fmtTime(state.lastSyncAt)}`;
  return state;
}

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
