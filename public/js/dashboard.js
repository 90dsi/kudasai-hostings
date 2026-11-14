import {
  api, state, loadSession, renderNav, logout, toast, escapeHtml, qs, qsa,
  statusPill, runtimePill, typeIcon, fmtBytes, fmtDate, fmtDuration,
  timeAgo, openModal, confirmDialog, copyText, setBusy, icon,
} from './common.js';

qs('#year').textContent = new Date().getFullYear();

const me = await loadSession();
if (!me) {
  window.location.href = '/?auth=login';
  throw new Error('redirecting');
}
state.me = me;
renderNav(me);
qs('#sideUser').innerHTML = `
  <div class="avatar">${escapeHtml(me.username[0] || '?')}</div>
  <div class="su-info"><b>@${escapeHtml(me.username)}</b><small>${escapeHtml(me.email || 'no email')}</small></div>`;
if (me.admin) qs('#adminLink').classList.remove('hidden');
qs('#logoutBtn').addEventListener('click', () => logout('/'));

const listEl = qs('#botList');
const detailEl = qs('#botDetail');

let bots = [];
let selectedId = null;
let activeTab = 'overview';
let logFollow = true;
let pollTimer = null;
let consoleTimer = null;
let uptimeTimer = null;

/* ------------------------------- list -------------------------------- */

function renderList() {
  qs('#botCount').textContent = bots.length ? `${bots.length} total` : '';
  if (!bots.length) {
    listEl.innerHTML = `<div class="empty"><div class="e-ico">${icon('sparkles')}</div>no bots yet<br/><a class="link" href="/#submit">submit your first one <span>${icon('arrow-right')}</span></a></div>`;
    return;
  }
  listEl.innerHTML = bots.map((b) => {
    const st = b.runtime?.state;
    const dot = st === 'running' ? 'ok' : b.status === 'pending' ? 'warn' : b.status === 'rejected' ? 'bad' : st === 'failed' || st === 'crashed' ? 'bad' : 'idle';
    return `
      <div class="bot-item ${b.id === selectedId ? 'active' : ''}" data-bot="${escapeHtml(b.id)}">
        <div class="bi-top">
          <b><span class="sdot ${dot}"></span>${escapeHtml(b.name)}</b>
          ${statusPill(b.status)}
        </div>
        <small>${typeIcon(b.type)} ${escapeHtml(b.type)} · ${escapeHtml(b.id)}</small>
      </div>`;
  }).join('');

  qsa('[data-bot]', listEl).forEach((el) => {
    el.addEventListener('click', () => selectBot(el.dataset.bot));
  });
}

function selectBot(id) {
  if (selectedId === id) return;
  selectedId = id;
  activeTab = 'overview';
  const url = new URL(window.location.href);
  url.searchParams.set('bot', id);
  history.replaceState(null, '', url);
  renderList();
  renderDetail();
}

/* ------------------------------- detail ------------------------------ */

function currentBot() {
  return bots.find((b) => b.id === selectedId) || null;
}

function noticeFor(bot) {
  const st = bot.runtime?.state || 'not_installed';
  if (bot.status === 'pending') {
    return `<div class="notice warn"><span class="ni">${icon('clock')}</span><div><b>waiting for review.</b> An admin will look at your files and requirements. You'll see it flip to approved right here — then dependencies install automatically.</div></div>`;
  }
  if (bot.status === 'rejected') {
    return `<div class="notice bad"><span class="ni">${icon('x')}</span><div><b>request rejected.</b> ${escapeHtml(bot.rejectionReason || 'No reason provided.')}<br/>Fix things and submit again whenever you're ready.</div></div>`;
  }
  if (st === 'failed') {
    return `<div class="notice bad"><span class="ni">${icon('alert')}</span><div><b>deploy failed.</b> ${escapeHtml(bot.runtime?.message || '')}<br/>Check the Console tab, fix the files, then hit Reinstall.</div></div>`;
  }
  if (st === 'crashed') {
    return `<div class="notice bad"><span class="ni">${icon('alert')}</span><div><b>crashed.</b> ${escapeHtml(bot.runtime?.message || '')}<br/>The supervisor will retry up to the configured limit. Check the console for the stack trace.</div></div>`;
  }
  if (st === 'installing') {
    return `<div class="notice"><span class="ni"><span class="spinner"></span></span><div><b>installing dependencies…</b> pip/npm is doing its thing. The console shows live output; the bot starts by itself when it's done.</div></div>`;
  }
  if (st === 'running') {
    return `<div class="notice good"><span class="ni">${icon('check-circle')}</span><div><b>running.</b> ${escapeHtml(bot.runtime?.message || '')}</div></div>`;
  }
  if (st === 'stopped') {
    return `<div class="notice"><span class="ni">${icon('stop')}</span><div><b>stopped.</b> Hit Start when you want it back online.</div></div>`;
  }
  if (st === 'restarting') {
    return `<div class="notice warn"><span class="ni">${icon('refresh')}</span><div><b>restarting.</b> ${escapeHtml(bot.runtime?.message || '')}</div></div>`;
  }
  return `<div class="notice"><span class="ni">${icon('leaf')}</span><div><b>approved.</b> Waiting for the deploy to kick off.</div></div>`;
}

function actionButtons(bot) {
  if (bot.status !== 'approved') {
    return `<button class="btn btn-sm btn-danger" data-action="delete">delete</button>`;
  }
  const running = bot.runtime?.state === 'running';
  return `
    ${running
      ? `<button class="btn btn-sm" data-action="stop">${icon('stop')} stop</button>`
      : `<button class="btn btn-sm btn-success" data-action="start">${icon('play')} start</button>`}
    <button class="btn btn-sm" data-action="restart" ${running ? '' : 'disabled'}>${icon('refresh')} restart</button>
    <button class="btn btn-sm btn-ghost" data-action="reinstall">${icon('rotate')} reinstall</button>
    <button class="btn btn-sm btn-danger btn-icon" data-action="delete" title="delete bot" aria-label="delete bot">${icon('trash')}</button>`;
}

function renderDetail() {
  const bot = currentBot();
  if (!bot) {
    detailEl.innerHTML = `
      <div class="card detail-empty">
        <div class="de-ico">${icon('leaf')}</div>
        <h3>nothing selected</h3>
        <p>Pick a bot from the left, or submit your first one.</p>
        <a class="btn btn-primary btn-sm" href="/#submit">submit a bot ${icon('arrow-right')}</a>
      </div>`;
    return;
  }

  detailEl.innerHTML = `
    <div class="card">
      <div class="detail-head">
        <div class="dh-info">
          <h2>
            ${typeIcon(bot.type)} ${escapeHtml(bot.name)}
            <span id="headPills">${statusPill(bot.status)} ${runtimePill(bot.runtime?.state)}</span>
          </h2>
          <div class="dh-sub">
            <span>${escapeHtml(bot.id)}</span>
            <span>${escapeHtml(bot.type)} bot</span>
            <span>submitted ${timeAgo(bot.createdAt)}</span>
            <span class="cursor" id="copyId" title="copy id">copy id ${icon('copy')}</span>
          </div>
        </div>
        <div class="dh-actions">
          ${actionButtons(bot)}
        </div>
      </div>
      <div class="tabs">
        ${['overview', 'console', 'env', 'files'].map((tab) => `
          <button data-tab="${tab}" class="${activeTab === tab ? 'active' : ''}">
            ${icon(tab === 'overview' ? 'grid' : tab === 'console' ? 'terminal' : tab === 'env' ? 'key' : 'folder')}
            ${tab === 'env' ? '.env' : tab}
          </button>`).join('')}
      </div>
      <div class="tab-panel" id="tabContent"></div>
    </div>`;

  qs('#copyId')?.addEventListener('click', () => copyText(bot.id));
  qsa('[data-tab]', detailEl).forEach((btn) => {
    btn.addEventListener('click', () => {
      activeTab = btn.dataset.tab;
      qsa('[data-tab]', detailEl).forEach((b) => b.classList.toggle('active', b === btn));
      renderTab();
    });
  });
  qsa('[data-action]', detailEl).forEach((btn) => {
    btn.addEventListener('click', () => doAction(btn.dataset.action));
  });

  renderTab();
  updateUptime();
}

function renderTab() {
  const bot = currentBot();
  if (!bot) return;
  const content = qs('#tabContent');
  if (!content) return;

  if (activeTab === 'overview') {
    content.innerHTML = overviewHtml(bot);
    return;
  }

  if (activeTab === 'console') {
    content.innerHTML = `
      <div class="console-toolbar">
        <button class="btn btn-xs" id="refreshLogs">${icon('refresh')} refresh</button>
        <label class="switch"><input type="checkbox" id="followLogs" ${logFollow ? 'checked' : ''}/> follow output</label>
        <span class="spacer"></span>
        <span class="tiny dim mono" id="logMeta">—</span>
      </div>
      <div class="console" id="consoleBox"><div class="ln empty">loading console…</div></div>
      <p class="tiny dim mt-1">Live tail · refreshes every 2.5s while this tab is open.</p>`;
    qs('#refreshLogs').addEventListener('click', () => refreshConsole(true));
    qs('#followLogs').addEventListener('change', (e) => { logFollow = e.target.checked; });
    refreshConsole(true);
    return;
  }

  if (activeTab === 'env') {
    content.innerHTML = `
      <div class="row between mb-2 wrap">
        <div>
          <div class="panel-title" style="margin:0"><span class="pt-ico">${icon('key')}</span> Environment &amp; secrets</div>
          <p class="tiny dim" style="margin-top:4px">KEY=VALUE per line. Saved to the bot's .env and injected on the next start.</p>
        </div>
        <button class="btn btn-primary btn-sm" id="saveEnv">save secrets</button>
      </div>
      <textarea class="code env-editor" id="envEditor" spellcheck="false" placeholder="BOT_TOKEN=..."></textarea>
      <div class="row between mt-1">
        <span class="tiny dim" id="envKeyCount"></span>
        <span class="tiny dim">currently ${bot.envKeys?.length || 0} key(s) loaded</span>
      </div>`;
    const editor = qs('#envEditor');
    editor.value = bot.envText || '';
    const countKeys = () => {
      const keys = editor.value.split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#') && /^[A-Za-z_][A-Za-z0-9_]*=/.test(l));
      qs('#envKeyCount').textContent = `${keys.length} key(s) in editor`;
    };
    editor.addEventListener('input', countKeys);
    countKeys();
    qs('#saveEnv').addEventListener('click', async (e) => {
      setBusy(e.currentTarget, true, 'saving…');
      try {
        await api(`/api/bots/${bot.id}/env`, { method: 'PATCH', body: { envText: editor.value } });
        bot.envText = editor.value;
        toast('secrets saved — restart the bot to apply', 'good');
      } catch (ex) {
        toast(ex.message, 'bad');
      } finally {
        setBusy(e.currentTarget, false);
      }
    });
    return;
  }

  if (activeTab === 'files') {
    const rows = (bot.files || []).map((f) => `
      <div class="file-row" ${f.dir ? 'style="opacity:.65;cursor:default"' : `data-file="${escapeHtml(f.path)}"`}>
        <span class="fi">${icon(f.dir ? 'folder' : 'file')}</span>
        <span class="truncate">${escapeHtml(f.path)}</span>
        <span class="fs">${f.dir ? 'dir' : fmtBytes(f.size)}</span>
      </div>`).join('');
    content.innerHTML = `
      <div class="row between mb-2 wrap">
        <div>
          <div class="panel-title" style="margin:0"><span class="pt-ico">${icon('folder')}</span> Uploaded files</div>
          <p class="tiny dim" style="margin-top:4px">${bot.fileCount} file(s) · ${fmtBytes(bot.totalBytes)} on disk</p>
        </div>
      </div>
      <div class="file-list">${rows || '<div class="empty">no files</div>'}</div>`;
    qsa('[data-file]', content).forEach((row) => {
      row.addEventListener('click', () => openFile(bot, row.dataset.file));
    });
  }
}

function overviewHtml(bot) {
  const runtime = bot.runtime || {};
  const requirements = (bot.requirementsText || '').trim();
  return `
    ${noticeFor(bot)}
    <div class="info-grid">
      <div class="info-cell"><small>entry point</small><b class="mono">${escapeHtml(bot.entry || '—')}</b></div>
      <div class="info-cell"><small>runtime</small><b>${bot.runtimeType === 'node' ? 'Node.js' : 'Python 3'}</b></div>
      <div class="info-cell"><small>uptime</small><b data-uptime="${runtime.startedAt || ''}">—</b></div>
      <div class="info-cell"><small>restarts</small><b>${runtime.restarts || 0}</b></div>
      <div class="info-cell"><small>pid</small><b class="mono">${runtime.pid || '—'}</b></div>
      <div class="info-cell"><small>files</small><b>${bot.fileCount} · ${fmtBytes(bot.totalBytes)}</b></div>
      <div class="info-cell"><small>type</small><b>${escapeHtml(bot.type)}</b></div>
      <div class="info-cell"><small>submitted</small><b>${fmtDate(bot.createdAt)}</b></div>
      <div class="info-cell"><small>${bot.status === 'approved' ? 'approved by' : 'reviewed by'}</small><b>${bot.resolvedBy ? escapeHtml(bot.resolvedBy) : '—'}</b></div>
    </div>
    ${bot.approvedAt ? `<p class="tiny dim">approved ${fmtDate(bot.approvedAt)} via ${escapeHtml(bot.resolvedVia || 'web')}</p>` : ''}
    ${bot.description ? `<div class="card card-pad mt-2" style="box-shadow:none;background:rgba(255,255,255,.02)"><div class="mono-label mb-1">description</div><p style="font-size:13px;color:var(--muted)">${escapeHtml(bot.description)}</p></div>` : ''}
    <div class="mt-2">
      <div class="row between mb-1"><div class="mono-label">requirements.txt</div><span class="tiny dim">${requirements ? `${requirements.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('#')).length} line(s)` : 'empty'}</span></div>
      <pre class="code-view" style="max-height:220px;margin:0">${escapeHtml(requirements || '# no requirements.txt — nothing to install')}</pre>
    </div>
    <p class="tiny dim mt-2">contact: ${escapeHtml(bot.contact || '—')} · env keys: ${bot.envKeys?.length || 0}</p>`;
}

function updateUptime() {
  const bot = currentBot();
  if (!bot?.runtime?.startedAt || bot.runtime.state !== 'running') return;
  qsa('[data-uptime]').forEach((el) => {
    el.textContent = fmtDuration(Date.now() - bot.runtime.startedAt);
  });
}

/* ------------------------------- actions ----------------------------- */

async function doAction(action) {
  const bot = currentBot();
  if (!bot) return;

  if (action === 'delete') {
    const ok = await confirmDialog({
      title: `Delete ${bot.name}?`,
      message: 'This stops the bot and removes its files, secrets and request from Kudasai. It cannot be undone.',
      confirmText: 'Delete forever',
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/bots/${bot.id}`, { method: 'DELETE' });
      bots = bots.filter((b) => b.id !== bot.id);
      selectedId = bots[0]?.id || null;
      renderList();
      renderDetail();
      toast('bot deleted', 'good');
    } catch (ex) {
      toast(ex.message, 'bad');
    }
    return;
  }

  if (action === 'reinstall') {
    const ok = await confirmDialog({
      title: 'Reinstall dependencies?',
      message: 'We rebuild the virtualenv / node_modules and restart the bot. Existing logs are kept.',
      confirmText: 'Reinstall',
    });
    if (!ok) return;
  }

  try {
    toast(action === 'reinstall' ? 'reinstalling — watch the console' : `${action}ing…`, 'info');
    const data = await api(`/api/bots/${bot.id}/action`, { method: 'POST', body: { action } });
    replaceBot(data.bot);
    renderList();
    renderDetail();
    if (data.bot.runtime?.state === 'running') toast('bot is running', 'good');
    else if (['installing', 'queued'].includes(data.bot.runtime?.state)) toast('deploy started', 'good');
    else toast(`bot ${data.bot.runtime?.state || 'updated'}`, 'good');
  } catch (ex) {
    toast(ex.message, 'bad');
  }
}

function replaceBot(bot) {
  const idx = bots.findIndex((b) => b.id === bot.id);
  if (idx >= 0) bots[idx] = { ...bots[idx], ...bot };
  else bots.unshift(bot);
}

async function openFile(bot, filePath) {
  const modal = openModal({ title: filePath, body: '<div class="empty">loading…</div>', wide: true });
  try {
    const data = await api(`/api/bots/${bot.id}/file?path=${encodeURIComponent(filePath)}`);
    modal.body.innerHTML = data.binary
      ? `<div class="empty"><div class="e-ico">${icon('database')}</div>binary file · ${fmtBytes(data.size)}</div>`
      : `<pre class="code-view" style="margin:0">${escapeHtml(data.content || '(empty file)')}</pre>`;
  } catch (ex) {
    modal.body.innerHTML = `<div class="notice bad">${escapeHtml(ex.message)}</div>`;
  }
}

/* ------------------------------- console ----------------------------- */

async function refreshConsole(force = false) {
  const bot = currentBot();
  if (!bot) return;
  try {
    const data = await api(`/api/bots/${bot.id}/logs?lines=300`);
    const box = qs('#consoleBox');
    if (!box) return;
    const lines = data.lines || [];
    const meta = qs('#logMeta');
    if (meta) {
      const st = data.stats || {};
      meta.textContent = `${lines.length} lines · ${st.logHuman || '0 B'} · ${st.running ? `pid ${st.pid}` : 'stopped'}`;
    }
    if (!lines.length) {
      box.innerHTML = '<div class="ln empty">no output yet — the bot hasn\'t written anything. Try restarting it.</div>';
      return;
    }
    box.innerHTML = lines.map((line) => {
      const cls = / ! |Traceback|Error|error:|FAILED|failed/.test(line) ? 'err' : /— /.test(line) ? 'sys' : '';
      return `<div class="ln ${cls}">${escapeHtml(line)}</div>`;
    }).join('');
    if (logFollow || force) box.scrollTop = box.scrollHeight;
    replaceBot({ ...bot, runtime: data.runtime || bot.runtime, stats: data.stats });
    // keep the header runtime pill in sync without nuking the console
    const pillHost = qs('#headPills');
    if (pillHost) pillHost.innerHTML = `${statusPill(bot.status)} ${runtimePill(data.runtime?.state || bot.runtime?.state)}`;
  } catch { /* ignore */ }
}

/* -------------------------------- poll ------------------------------- */

async function loadBots() {
  try {
    const data = await api('/api/bots/mine');
    bots = data.bots || [];
    renderList();
    const preferred = new URLSearchParams(location.search).get('bot');
    const target = bots.find((b) => b.id === preferred)?.id || bots[0]?.id || null;
    if (target) {
      selectedId = target;
      renderList();
      renderDetail();
      startPolling();
    } else {
      renderDetail();
    }
  } catch (ex) {
    if (ex.status === 401) {
      window.location.href = '/?auth=login';
      return;
    }
    listEl.innerHTML = `<div class="empty">could not load bots<br/><span class="tiny">${escapeHtml(ex.message)}</span></div>`;
  }
}

function startPolling() {
  clearInterval(pollTimer);
  clearInterval(consoleTimer);
  clearInterval(uptimeTimer);
  pollTimer = setInterval(poll, 4500);
  uptimeTimer = setInterval(updateUptime, 1000);
}

async function poll() {
  const bot = currentBot();
  if (!bot) return;
  if (activeTab === 'console') refreshConsole();
  if (document.hidden) return;
  try {
    const data = await api(`/api/bots/${bot.id}`);
    const prev = currentBot();
    const stateChanged = prev?.runtime?.state !== data.bot.runtime?.state || prev?.status !== data.bot.status;
    replaceBot(data.bot);
    renderList();
    if (activeTab === 'env' || activeTab === 'files') {
      const pillHost = qs('#headPills');
      if (pillHost) pillHost.innerHTML = `${statusPill(data.bot.status)} ${runtimePill(data.bot.runtime?.state)}`;
      updateUptime();
      return;
    }
    if (stateChanged) {
      renderDetail();
    } else {
      const pillHost = qs('#headPills');
      if (pillHost) pillHost.innerHTML = `${statusPill(data.bot.status)} ${runtimePill(data.bot.runtime?.state)}`;
      updateUptime();
      if (activeTab === 'overview') {
        const content = qs('#tabContent');
        if (content) content.innerHTML = overviewHtml(data.bot);
      }
    }
  } catch (ex) {
    if (ex.status === 404) {
      bots = bots.filter((b) => b.id !== bot.id);
      selectedId = bots[0]?.id || null;
      renderList();
      renderDetail();
    }
  }
}

await loadBots();
