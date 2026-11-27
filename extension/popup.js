const DEFAULT_SETTINGS = {
  enabled: true,
  port: 17333,
  allowStorage: true,
  allowScreenshots: true,
  revealSecrets: false,
  allowActions: false,
  allowScripts: false,
  trustedInput: true,
};
const $ = (id) => document.getElementById(id);

// The Chrome Web Store build has no allowScripts checkbox.
const TOGGLES = ['enabled', 'allowStorage', 'allowScreenshots', 'revealSecrets', 'allowActions', 'allowScripts', 'trustedInput']
  .filter((id) => $(id));

async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...settings };
}

async function updateSettings(patch) {
  const settings = await getSettings();
  await chrome.storage.local.set({ settings: { ...settings, ...patch } });
}

function renderStatus(status, settings) {
  const card = $('status');
  const state = !settings.enabled ? 'disabled' : status?.state || 'connecting';
  card.dataset.state = state;
  const port = status?.port ?? settings.port;

  const titles = {
    connected: 'Connected',
    connecting: 'Connecting…',
    disconnected: 'Waiting for an agent',
    disabled: 'Bridge is off',
  };
  const details = {
    connected: `MCP server on 127.0.0.1:${port}. Agents can ${settings.allowActions ? 'inspect and control' : 'inspect'} your active tab.`,
    connecting: `Looking for the MCP server on port ${port}.`,
    disconnected: `${status?.lastError || 'Not connected.'} It starts when Claude Code or Cursor launches the server.`,
    disabled: 'Agents cannot read any tab. Turn it on with the switch.',
  };
  $('status-title').textContent = titles[state];
  $('status-detail').textContent = details[state];
  $('reconnect').hidden = state === 'connected' || state === 'disabled';
}

function renderActivity(activity = []) {
  const list = $('activity');
  list.replaceChildren(
    ...activity.map((item) => {
      const li = document.createElement('li');
      const time = document.createElement('time');
      time.textContent = new Date(item.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
      const tool = document.createElement('span');
      tool.className = item.act ? 'tool act' : 'tool';
      tool.textContent = item.tool;
      if (item.target) {
        const host = document.createElement('span');
        host.className = 'host';
        host.textContent = ` ${item.target}`;
        tool.append(host);
      }
      tool.title = item.error || `${item.tool} ${item.target ?? ''}`;
      const result = document.createElement('span');
      result.className = item.ok ? 'muted' : 'bad';
      result.textContent = item.ok ? `${item.ms}ms` : 'error';
      li.append(time, tool, result);
      return li;
    }),
  );
  $('activity-empty').hidden = activity.length > 0;
}

async function render() {
  const settings = await getSettings();
  const { status, activity } = await chrome.storage.session.get(['status', 'activity']);
  for (const key of TOGGLES) $(key).checked = Boolean(settings[key]);
  const control = settings.allowActions || settings.allowScripts;
  $('trustedInput-row').classList.toggle('disabled', !control);
  $('trustedInput').disabled = !control;
  $('control-warning').hidden = !control;
  if (document.activeElement !== $('port')) $('port').value = settings.port;
  renderStatus(status, settings);
  renderActivity(activity);
}

for (const key of TOGGLES) {
  $(key).addEventListener('change', (e) => updateSettings({ [key]: e.target.checked }));
}

$('save-port').addEventListener('click', async () => {
  const port = Number($('port').value);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    $('port').setCustomValidity('Use a port between 1024 and 65535');
    $('port').reportValidity();
    return;
  }
  $('port').setCustomValidity('');
  await updateSettings({ port });
});

$('reconnect').addEventListener('click', () => chrome.runtime.sendMessage({ type: 'reconnect' }));

$('clear-activity').addEventListener('click', () => chrome.storage.session.set({ activity: [] }));

for (const button of document.querySelectorAll('[data-copy]')) {
  button.addEventListener('click', async () => {
    await navigator.clipboard.writeText($(button.dataset.copy).textContent);
    const label = button.textContent;
    button.textContent = 'Copied';
    setTimeout(() => (button.textContent = label), 1200);
  });
}

$('ext-id').textContent = chrome.runtime.id;
chrome.storage.onChanged.addListener(render);
render();
