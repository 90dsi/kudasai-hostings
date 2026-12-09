import {
  api, state, loadSession, logout, toast, escapeHtml, qs, qsa,
  statusPill, runtimePill, typeIcon, typePill, fmtBytes, fmtDate, fmtDuration, timeAgo,
  openModal, confirmDialog, copyText, confetti, setBusy, icon,
} from './common.js';

/* ------------------------------ boot -------------------------------- */

const me = await loadSession();
if (!me) {
  window.location.href = '/?auth=login';
  throw new Error('redirecting');
}
state.me = me;

if (!me.admin) {
  document.body.innerHTML = `
    <div class="container" style="padding-top:14vh">
      <div class="card card-pad center" style="max-width:520px;margin:0 auto">
        <div class="e-ico" style="margin-bottom:12px">${icon('ban')}</div>
        <h1 style="font-size:24px">admins only</h1>
        <p class="muted mt-1" style="font-size:13px">You're signed in as @${escapeHtml(me.username)}. The admin panel is locked to the owner's account.</p>
        <div class="row" style="justify-content:center;margin-top:20px">
          <a class="btn btn-primary btn-sm" href="/dashboard.html">go to dashboard</a>
          <button class="btn btn-sm btn-ghost" id="leaveBtn">log out</button>
        </div>
      </div>
    </div>`;
  qs('#leaveBtn').addEventListener('click', () => logout('/'));
  throw new Error('not admin');
}

qs('#adminLogout').addEventListener('click', () => logout('/'));

const PANELS = {
  overview: { title: 'Overview', sub: 'the whole operation at a glance' },
  requests: { title: 'Requests', sub: 'approve or reject — first accept wins, everywhere' },
  bots: { title: 'All bots', sub: 'every submission, every runtime' },
  users: { title: 'Users', sub: 'customers, their bots and account details' },
  integrations: { title: 'Integrations', sub: 'Telegram, Discord & runtime settings' },
  activity: { title: 'Activity', sub: 'everything that happened, newest first' },
};

let activePanel = 'overview';
let botFilter = { status: 'all', q: '' };
let autoTimer = null;

const panelEl = (name) => qs(`#panel${name[0].toUpperCase()}${name.slice(1)}`);

function switchPanel(name) {
  activePanel = name;
  qsa('[data-panel]').forEach((b) => b.classList.toggle('active', b.dataset.panel === name));
  Object.keys(PANELS).forEach((key) => panelEl(key).classList.toggle('hidden', key !== name));
  qs('#panelTitle').textContent = PANELS[name].title;
  qs('#panelSub').textContent = PANELS[name].sub;
  loadPanel(name);
}

qsa('[data-panel]').forEach((btn) => {
  btn.addEventListener('click', () => switchPanel(btn.dataset.panel));
});
qs('#refreshBtn').addEventListener('click', () => loadPanel(activePanel));

function setPending(count) {
  const el = qs('#pendingCount');
  if (!el) return;
  el.textContent = count;
  el.hidden = !count;
}

function modalOpen() {
  return !!qs('.modal-backdrop');
}

async function loadPanel(name = activePanel) {
  const key = name[0].toUpperCase() + name.slice(1);
  const el = panelEl(name);
  try {
    if (name === 'overview') await renderOverview(el);
    else if (name === 'requests') await renderRequests(el);
    else if (name === 'bots') await renderBots(el);
    else if (name === 'users') await renderUsers(el);
    else if (name === 'integrations') await renderIntegrations(el);
    else if (name === 'activity') await renderActivity(el);
  } catch (ex) {
    if (ex.status === 401) return logout('/?auth=login');
    if (ex.status === 403) { toast('admin access lost', 'bad'); return; }
    el.innerHTML = `<div class="notice bad">${escapeHtml(ex.message)}</div>`;
  }
}

/* ---------------------------- helpers ------------------------------- */

function activityItem(event) {
  const icons = {
    submission: icon('inbox'), approve: icon('check-circle'), reject: icon('x'),
    deploy: icon('rocket'), deploy_failed: icon('alert'), runtime: icon('settings'),
    env: icon('key'), delete: icon('trash'), settings: icon('plug'), user: icon('users'),
  };
  const colors = {
    approve: 'var(--green)', reject: 'var(--red)', deploy: 'var(--cyan)',
    deploy_failed: 'var(--red)', submission: 'var(--violet)',
  };
  return `
    <div class="act-item">
      <div class="act-dot" style="background:${colors[event.type] || 'var(--violet)'}"></div>
      <div class="a-main">
        <p><span class="ai">${icons[event.type] || icon('sparkles')}</span>${escapeHtml(event.message || event.type)}</p>
        <small>${escapeHtml(event.actor || 'system')} · ${timeAgo(event.ts)}${event.botId ? ` · <span class="link cursor" data-open-bot="${escapeHtml(event.botId)}">${escapeHtml(event.botId)}</span>` : ''}</small>
      </div>
    </div>`;
}

function bindActivityLinks(root) {
  qsa('[data-open-bot]', root).forEach((el) => {
    el.addEventListener('click', () => openBotModal(el.dataset.openBot));
  });
}

/* ----------------------------- overview ----------------------------- */

async function renderOverview(el) {
  el.innerHTML = '<div class="card card-pad"><div class="sk" style="height:120px"></div></div>';
  const data = await api('/api/admin/overview');
  setPending(data.stats.pending);

  const pending = data.recentBots.filter((b) => b.status === 'pending');
  const tg = data.integrations.telegram;
  const dc = data.integrations.discord;
  const intRow = (label, icon, status, hint) => `
    <div class="row between" style="padding:9px 0;border-bottom:1px dashed var(--line)">
      <div class="row"><span class="int-ico">${icon}</span><b style="font-size:12.5px;font-weight:500">${label}</b></div>
      <span class="pill ${status === 'online' ? 'approved' : status === 'error' ? 'rejected' : 'stopped'}">${escapeHtml(status)}</span>
    </div>
    ${hint ? `<div class="tiny dim" style="margin:-4px 0 6px">${escapeHtml(hint)}</div>` : ''}`;

  el.innerHTML = `
    <div class="admin-stats">
      <div class="admin-stat"><b style="color:var(--amber)">${data.stats.pending}</b><small>pending</small></div>
      <div class="admin-stat"><b style="color:var(--green)">${data.stats.running}</b><small>running</small></div>
      <div class="admin-stat"><b>${data.stats.approved}</b><small>approved</small></div>
      <div class="admin-stat"><b>${data.stats.users}</b><small>users</small></div>
      <div class="admin-stat"><b style="color:${data.stats.failed ? 'var(--red)' : 'var(--muted)'}">${data.stats.failed}</b><small>failing</small></div>
    </div>

    <div class="admin-cols">
      <div class="flex-col" style="gap:16px">
        <div class="card card-pad">
          <div class="panel-title"><span class="pt-ico">${icon('inbox')}</span> pending queue <span class="mono-label">${data.stats.pending} waiting</span><span class="spacer"></span>
            <button class="btn btn-xs" data-goto-requests>view all <span>${icon('arrow-right')}</span></button>
          </div>
          ${pending.length ? `<div class="request-list">${pending.slice(0, 3).map((b) => `
            <div class="request-card">
              <div class="rc-top">
                <div style="min-width:0;flex:1">
                  <h3>${typeIcon(b.type)} ${escapeHtml(b.name)} ${typePill(b.type)}</h3>
                  <div class="rc-meta"><span>${escapeHtml(b.id)}</span><span>@${escapeHtml(b.ownerName || '?')}</span><span>${timeAgo(b.createdAt)}</span><span>${b.fileCount} files</span></div>
                </div>
              </div>
              ${b.description ? `<p class="rc-desc">${escapeHtml(b.description)}</p>` : ''}
              <div class="rc-foot">
                <button class="btn btn-xs btn-ghost" data-review="${b.id}">${icon('search')} review</button>
                <span class="spacer"></span>
                <button class="btn btn-xs btn-danger" data-reject="${b.id}">${icon('x')} reject</button>
                <button class="btn btn-xs btn-success" data-approve="${b.id}">${icon('check')} approve &amp; deploy</button>
              </div>
            </div>`).join('')}</div>` : `<div class="empty"><div class="e-ico">${icon('sparkles')}</div>queue is empty — lovely</div>`}
        </div>

        <div class="card card-pad">
          <div class="panel-title"><span class="pt-ico">${icon('activity')}</span> recent activity<span class="spacer"></span><button class="btn btn-xs btn-ghost" data-goto-activity>all activity <span>${icon('arrow-right')}</span></button></div>
          <div class="activity">
            ${data.recentEvents.length ? data.recentEvents.slice(0, 8).map(activityItem).join('') : '<div class="empty">nothing yet</div>'}
          </div>
        </div>
      </div>

      <div class="flex-col" style="gap:16px">
        <div class="card card-pad">
          <div class="panel-title"><span class="pt-ico">${icon('plug')}</span> approval rails<span class="spacer"></span><button class="btn btn-xs" data-goto-integrations>manage</button></div>
          ${intRow('Telegram bot', icon('telegram'), tg.state, tg.error || (tg.adminIds ? `${String(tg.adminIds).split(/[\s,]+/).filter(Boolean).length} admin DM(s)` : 'no admin user IDs yet'))}
          ${intRow('Discord', icon('discord'), dc.state, dc.error || (dc.webhookSet ? 'webhook ready' : 'add a webhook URL'))}
          <div class="notice mt-2" style="font-size:11.5px">
            <span class="ni">${icon('lock')}</span><div>The web panel and Telegram DM buttons both hit one atomic approval gate. First accept wins, everything else is locked.</div>
          </div>
        </div>

        <div class="card card-pad">
          <div class="panel-title"><span class="pt-ico">${icon('terminal')}</span> runtime</div>
          <div class="row between" style="padding:6px 0"><span class="tiny muted">Python</span>
            <span class="pill ${data.python.found ? 'approved' : 'rejected'}">${data.python.found ? `v${escapeHtml(data.python.version)}` : 'missing'}</span>
          </div>
          ${data.python.found ? `<div class="tiny dim mono truncate">${escapeHtml(data.python.path || '')}</div>` : `<div class="notice bad mt-1" style="font-size:11.5px">${escapeHtml(data.python.error || 'Python not found')}</div>`}
          <div class="divider"></div>
          <div class="row between" style="padding:6px 0"><span class="tiny muted">hosted files</span><b class="tiny">${escapeHtml(data.storage.human)}</b></div>
          <div class="row between" style="padding:6px 0"><span class="tiny muted">panel uptime</span><b class="tiny">${escapeHtml(data.uptime)}</b></div>
          <div class="row between" style="padding:6px 0"><span class="tiny muted">requests total</span><b class="tiny">${data.stats.total}</b></div>
        </div>

        <div class="card card-pad">
          <div class="panel-title"><span class="pt-ico">${icon('sparkles')}</span> vibe check</div>
          <p class="tiny muted" style="line-height:1.7">Approving a request immediately creates a venv, installs <span class="mono">requirements.txt</span> and starts the entry file. You can watch it happen in the bot's console.</p>
        </div>
      </div>
    </div>`;

  qsa('[data-approve]', el).forEach((b) => b.addEventListener('click', () => approveRequest(b.dataset.approve)));
  qsa('[data-reject]', el).forEach((b) => b.addEventListener('click', () => rejectRequest(b.dataset.reject)));
  qsa('[data-review]', el).forEach((b) => b.addEventListener('click', () => openBotModal(b.dataset.review)));
  qs('[data-goto-requests]', el)?.addEventListener('click', () => switchPanel('requests'));
  qs('[data-goto-activity]', el)?.addEventListener('click', () => switchPanel('activity'));
  qs('[data-goto-integrations]', el)?.addEventListener('click', () => switchPanel('integrations'));
  bindActivityLinks(el);
}

/* ----------------------------- requests ----------------------------- */

async function renderRequests(el) {
  el.innerHTML = '<div class="card card-pad"><div class="sk" style="height:100px"></div></div>';
  const data = await api('/api/admin/bots?status=pending');
  setPending(data.bots.length);

  el.innerHTML = `
    <div class="row between wrap" style="gap:12px">
      <div>
        <div class="panel-title" style="margin:0">incoming requests <span class="mono-label">${data.bots.length}</span></div>
        <p class="tiny dim" style="margin-top:4px">Approve to install dependencies and start the bot. This uses the same lock as the Telegram approval.</p>
      </div>
      <button class="btn btn-sm" id="refreshReq">${icon('refresh')} refresh queue</button>
    </div>
    ${data.bots.length ? `<div class="request-list">${data.bots.map((b) => `
      <div class="request-card">
        <div class="rc-top">
          <div style="min-width:0;flex:1">
            <h3>${typeIcon(b.type)} ${escapeHtml(b.name)} ${typePill(b.type)} ${statusPill(b.status)}</h3>
            <div class="rc-meta">
              <span>${escapeHtml(b.id)}</span>
              <span>@${escapeHtml(b.ownerName || '?')}</span>
              ${b.contact ? `<span>${escapeHtml(b.contact)}</span>` : ''}
              <span>${timeAgo(b.createdAt)}</span>
            </div>
          </div>
          <div class="row" style="gap:6px">
            <button class="btn btn-xs btn-ghost" data-review="${b.id}">${icon('search')} review details</button>
          </div>
        </div>
        ${b.description ? `<p class="rc-desc">${escapeHtml(b.description)}</p>` : '<p class="rc-desc dim">no description provided</p>'}
        <div class="rc-foot">
          <span class="rc-tag">${b.fileCount} files · ${fmtBytes(b.totalBytes)}</span>
          <span class="rc-tag">${b.requirementsText ? `${b.requirementsText.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('#')).length} req lines` : 'no requirements'}</span>
          <span class="rc-tag">entry ${escapeHtml(b.entry || 'not detected')}</span>
          <span class="rc-tag">${b.runtimeType}</span>
          <span class="spacer"></span>
          <button class="btn btn-sm btn-danger" data-reject="${b.id}">${icon('x')} reject</button>
          <button class="btn btn-sm btn-success" data-approve="${b.id}">${icon('check')} approve &amp; deploy</button>
        </div>
      </div>`).join('')}</div>`
      : `<div class="card card-pad"><div class="empty"><div class="e-ico">${icon('check-circle')}</div>no pending requests. everything is handled.</div></div>`}
  `;

  qs('#refreshReq')?.addEventListener('click', () => renderRequests(el));
  qsa('[data-approve]', el).forEach((b) => b.addEventListener('click', () => approveRequest(b.dataset.approve)));
  qsa('[data-reject]', el).forEach((b) => b.addEventListener('click', () => rejectRequest(b.dataset.reject)));
  qsa('[data-review]', el).forEach((b) => b.addEventListener('click', () => openBotModal(b.dataset.review)));
}

async function approveRequest(id) {
  let name = id;
  try {
    const peek = await api(`/api/admin/bots/${id}`);
    name = peek.bot.name;
  } catch { /* continue with id */ }
  const ok = await confirmDialog({
    title: `Approve ${name}?`,
    message: 'We will immediately install its requirements.txt and start the bot. This also locks the request in Telegram and on the web — it cannot be accepted twice.',
    confirmText: 'Approve & deploy',
  });
  if (!ok) return;
  try {
    const res = await api(`/api/admin/bots/${id}/approve`, { method: 'POST' });
    toast(res.message || 'approved — deploying', 'good');
    confetti();
    closeTopModal();
    await loadPanel(activePanel);
    const overview = await api('/api/admin/overview').catch(() => null);
    if (overview) setPending(overview.stats.pending);
  } catch (ex) {
    toast(ex.message, 'bad', 6000);
    await loadPanel(activePanel);
  }
}

function rejectRequest(id, knownName = '') {
  const modal = openModal({
    title: `Reject ${knownName || id}?`,
    body: `
      <p class="muted" style="font-size:13px;line-height:1.65">Tell the host why, so they can fix it and resubmit. This will also update the Telegram notification.</p>
      <div class="field mt-2">
        <label for="rejectReason">reason</label>
        <textarea id="rejectReason" rows="4" maxlength="500" placeholder="e.g. missing entry file, requirements.txt is broken…"></textarea>
      </div>`,
    footer: `<button class="btn btn-sm" data-cancel>cancel</button>
      <button class="btn btn-sm btn-danger" data-confirm>reject request</button>`,
  });
  qs('[data-cancel]', modal.root).addEventListener('click', () => modal.close());
  qs('[data-confirm]', modal.root).addEventListener('click', async (e) => {
    const reason = qs('#rejectReason', modal.root).value.trim() || 'No reason provided.';
    setBusy(e.currentTarget, true, 'rejecting…');
    try {
      await api(`/api/admin/bots/${id}/reject`, { method: 'POST', body: { reason } });
      modal.close();
      toast('request rejected', 'good');
      closeTopModal();
      await loadPanel(activePanel);
    } catch (ex) {
      setBusy(e.currentTarget, false);
      toast(ex.message, 'bad', 6000);
    }
  });
}

function closeTopModal() {
  const modals = qsa('.modal-backdrop');
  modals[modals.length - 1]?.remove();
}

/* ------------------------------- bots -------------------------------- */

async function renderBots(el) {
  const q = new URLSearchParams({ status: botFilter.status === 'all' ? '' : botFilter.status, q: botFilter.q });
  el.innerHTML = '<div class="card card-pad"><div class="sk" style="height:120px"></div></div>';
  const data = await api(`/api/admin/bots?${q.toString()}`);

  el.innerHTML = `
    <div class="filter-row">
      <div class="row" style="gap:6px">
        ${['all', 'pending', 'approved', 'rejected'].map((s) => `<button class="chip ${botFilter.status === s ? 'active' : ''}" data-filter="${s}">${s}</button>`).join('')}
      </div>
      <span class="spacer"></span>
      <input type="text" id="botSearch" placeholder="search name / owner / id…" value="${escapeHtml(botFilter.q)}" />
    </div>
    <div class="table-wrap">
      <table class="data">
        <thead><tr><th>bot</th><th>type</th><th>owner</th><th>request</th><th>runtime</th><th>files</th><th>created</th><th></th></tr></thead>
        <tbody>
          ${data.bots.length ? data.bots.map((b) => `
            <tr data-row="${b.id}">
              <td><div class="name">${typeIcon(b.type)} ${escapeHtml(b.name)}</div><div class="sub">${escapeHtml(b.id)}</div></td>
              <td>${typePill(b.type)}</td>
              <td><div class="name">@${escapeHtml(b.ownerName || '?')}</div><div class="sub">${escapeHtml(b.contact || '')}</div></td>
              <td>${statusPill(b.status)}</td>
              <td>${runtimePill(b.runtime?.state)}</td>
              <td><span class="tiny">${b.fileCount} · ${fmtBytes(b.totalBytes)}</span></td>
              <td><span class="tiny dim">${timeAgo(b.createdAt)}</span></td>
              <td>
                <div class="td-actions">
                  <button class="btn btn-xs" data-logs="${b.id}">${icon('file')} logs</button>
                  <button class="btn btn-xs" data-open="${b.id}">${icon('eye')} open</button>
                </div>
              </td>
            </tr>`).join('') : '<tr><td colspan="8"><div class="empty">no bots match</div></td></tr>'}
        </tbody>
      </table>
    </div>`;

  qsa('[data-filter]', el).forEach((b) => b.addEventListener('click', () => {
    botFilter.status = b.dataset.filter;
    renderBots(el);
  }));
  qs('#botSearch', el).addEventListener('input', (e) => {
    clearTimeout(window.__botSearchT);
    window.__botSearchT = setTimeout(() => {
      botFilter.q = e.target.value.trim();
      renderBots(el).then(() => {
        const input = qs('#botSearch', el);
        if (input) { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }
      });
    }, 350);
  });
  qsa('[data-row]', el).forEach((row) => row.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    openBotModal(row.dataset.row);
  }));
  qsa('[data-open]', el).forEach((b) => b.addEventListener('click', (e) => { e.stopPropagation(); openBotModal(b.dataset.open); }));
  qsa('[data-logs]', el).forEach((b) => b.addEventListener('click', (e) => { e.stopPropagation(); openLogsModal(b.dataset.logs); }));
}

/* --------------------------- bot detail ------------------------------ */

async function openFileModal(botId, filePath) {
  const modal = openModal({ title: filePath, wide: true });
  modal.body.innerHTML = '<div class="empty">loading file…</div>';
  const href = `/api/bots/${encodeURIComponent(botId)}/download-file?path=${encodeURIComponent(filePath)}`;
  try {
    const data = await api(`/api/bots/${encodeURIComponent(botId)}/file?path=${encodeURIComponent(filePath)}`);
    modal.body.innerHTML = `
      <div class="row between mb-2">
        <span class="tiny dim mono">${escapeHtml(filePath)} · ${fmtBytes(data.size)}${data.binary ? ' · binary' : ''}</span>
        <a class="btn btn-xs" href="${href}" download>${icon('download')} download file</a>
      </div>
      ${data.binary
        ? '<div class="empty">This looks like a binary file. Download it to inspect it locally.</div>'
        : `<pre class="code-view">${escapeHtml(data.content || '')}</pre>`}`;
  } catch (ex) {
    modal.body.innerHTML = `
      <div class="notice bad">${escapeHtml(ex.message)}</div>
      <div class="row mt-2"><a class="btn btn-sm" href="${href}" download>${icon('download')} download anyway</a></div>`;
  }
}

async function openBotModal(id) {
  const modal = openModal({ title: 'loading bot…', body: '<div class="empty">fetching details…</div>', wide: true });
  let data;
  try {
    data = await api(`/api/admin/bots/${id}`);
  } catch (ex) {
    modal.body.innerHTML = `<div class="notice bad">${escapeHtml(ex.message)}</div>`;
    return;
  }
  const b = data.bot;
  const s = data.stats;
  qs('h3', modal.root).textContent = `${b.name} · ${b.id}`;

  const reqLines = (b.requirementsText || '').trim();
  const running = b.runtime?.state === 'running';
  const scan = b.scan || null;
  const scanFindings = scan?.findings || [];
  const scanBlocked = !!scan?.blocked;
  const fileRows = (b.files || []).map((f) => `
    <div class="file-row" style="cursor:default">
      <span class="fi">${icon(f.dir ? 'folder' : 'file')}</span>
      <span class="truncate">${escapeHtml(f.path)}</span>
      <span class="fs">${f.dir ? 'dir' : fmtBytes(f.size)}</span>
      ${f.dir ? '' : `<span class="file-actions">
        <button class="btn btn-xs btn-ghost" data-file-view="${escapeHtml(f.path)}">${icon('eye')} view</button>
        <a class="btn btn-xs btn-ghost" href="/api/bots/${encodeURIComponent(b.id)}/download-file?path=${encodeURIComponent(f.path)}" download>${icon('download')}</a>
      </span>`}
    </div>`).join('');

  modal.body.innerHTML = `
    <div class="row between wrap mb-2" style="gap:10px">
      <div class="row" style="gap:6px;flex-wrap:wrap">${typePill(b.type)} ${statusPill(b.status)} ${runtimePill(b.runtime?.state)}</div>
      <div class="row" style="gap:6px">
        <button class="btn btn-xs" id="mCopyId">${icon('copy')} copy id</button>
        ${b.status === 'pending' ? `<button class="btn btn-xs btn-danger" id="mReject">${icon('x')} reject</button><button class="btn btn-xs btn-success" id="mApprove">${icon('check')} approve &amp; deploy</button>` : ''}
      </div>
    </div>

    <div class="info-grid" style="grid-template-columns:repeat(3,1fr)">
      <div class="info-cell"><small>owner</small><b>@${escapeHtml(b.ownerName || '?')}</b></div>
      <div class="info-cell"><small>contact</small><b>${escapeHtml(b.contact || '—')}</b></div>
      <div class="info-cell"><small>submitted</small><b>${fmtDate(b.createdAt)}</b></div>
      <div class="info-cell"><small>entry</small><b class="mono">${escapeHtml(b.entry || '—')}</b></div>
      <div class="info-cell"><small>runtime</small><b>${b.runtimeType}</b></div>
      <div class="info-cell"><small>pid / uptime</small><b class="mono">${s.pid || '—'} · ${s.uptimeMs ? fmtDuration(s.uptimeMs) : '—'}</b></div>
      <div class="info-cell"><small>files</small><b>${b.fileCount} · ${fmtBytes(b.totalBytes)}</b></div>
      <div class="info-cell"><small>restarts</small><b>${b.runtime?.restarts || 0}</b></div>
      <div class="info-cell"><small>resolved by</small><b>${b.resolvedBy ? `${escapeHtml(b.resolvedBy)} (${escapeHtml(b.resolvedVia || 'web')})` : '—'}</b></div>
    </div>

    ${b.description ? `<p class="muted" style="font-size:13px;line-height:1.65">${escapeHtml(b.description)}</p>` : ''}
    ${b.rejectionReason ? `<div class="notice bad mt-2">${escapeHtml(b.rejectionReason)}</div>` : ''}
    ${b.runtime?.message ? `<div class="notice mt-2" style="font-size:11.5px"><span class="ni">${icon('settings')}</span><div>${escapeHtml(b.runtime.message)}</div></div>` : ''}

    <div class="mt-2">
      <div class="row between mb-1">
        <div class="mono-label">safety scan</div>
        <span class="pill ${scanBlocked ? 'rejected' : scanFindings.length ? 'pending' : 'approved'}">
          ${scanBlocked ? 'blocked' : scanFindings.length ? `${scanFindings.length} warning(s)` : 'clean'}
        </span>
      </div>
      ${scanFindings.length ? scanFindings.map((f) => `
        <div class="notice ${f.severity === 'block' ? 'bad' : ''}" style="font-size:11.5px;margin-top:6px">
          <span class="ni">${icon('alert')}</span>
          <div><b>${escapeHtml(f.title)}</b> · ${escapeHtml(f.file)}${f.line ? `:${f.line}` : ''}<br>${escapeHtml(f.why)}</div>
        </div>`).join('') : `<div class="notice" style="font-size:11.5px"><span class="ni">${icon('check')}</span><div>No credential checkers, miners, spam, scanners or tunnels found.</div></div>`}
    </div>

    <div class="row" style="gap:6px;flex-wrap:wrap;margin-top:16px">
      ${b.status === 'approved' ? `
        <button class="btn btn-xs btn-success" data-bot-act="start" ${running ? 'disabled' : ''}>${icon('play')} start</button>
        <button class="btn btn-xs" data-bot-act="stop" ${running ? '' : 'disabled'}>${icon('stop')} stop</button>
        <button class="btn btn-xs" data-bot-act="restart">${icon('refresh')} restart</button>
        <button class="btn btn-xs" data-bot-act="reinstall">${icon('rotate')} reinstall deps</button>` : ''}
      <button class="btn btn-xs" id="mLogs">${icon('file')} open console</button>
      <span class="spacer"></span>
      <button class="btn btn-xs btn-danger" id="mDelete">${icon('trash')} delete bot</button>
    </div>

    <div class="mt-2">
      <div class="row between mb-1"><div class="mono-label">requirements.txt</div><span class="tiny dim">${reqLines ? 'detected' : 'empty'}</span></div>
      <pre class="code-view" style="max-height:180px;margin:0">${escapeHtml(reqLines || '# nothing here')}</pre>
    </div>

    <div class="mt-2">
      <div class="row between mb-1"><div class="mono-label">environment keys</div><span class="tiny dim">${(b.envKeys || []).length} key(s)</span></div>
      <div class="row wrap" style="gap:6px">${(b.envKeys || []).length ? b.envKeys.map((k) => `<span class="rc-tag">${escapeHtml(k)}</span>`).join('') : '<span class="tiny dim">none</span>'}</div>
    </div>

    <details class="mt-2" open>
      <summary class="tiny muted cursor" style="padding:4px 0">files (${b.fileCount}) &amp; recent logs</summary>
      <div class="row between mt-1 mb-1">
        <div class="mono-label">uploaded files</div>
        <a class="btn btn-xs" href="/api/bots/${encodeURIComponent(b.id)}/download" download>${icon('download')} download all (.zip)</a>
      </div>
      <div class="file-list" style="max-height:300px">${fileRows || '<div class="empty">no files</div>'}</div>
      <div class="mono-label mt-2 mb-1">recent logs</div>
      <pre class="code-view" style="max-height:180px">${escapeHtml((data.logs || []).join('\n') || 'no logs yet')}</pre>
    </details>

    <div class="mt-2">
      <div class="mono-label mb-1">admin tweaks</div>
      <div class="integration-grid">
        <div class="field"><label>entry file</label><input id="mEntry" value="${escapeHtml(b.entry || '')}" /></div>
        <div class="field"><label>runtime</label>
          <select id="mRuntime"><option value="python" ${b.runtimeType === 'python' ? 'selected' : ''}>python</option><option value="node" ${b.runtimeType === 'node' ? 'selected' : ''}>node</option></select>
        </div>
        <div class="field full"><label>admin note</label><textarea id="mNote" rows="2" maxlength="2000">${escapeHtml(b.adminNote || '')}</textarea></div>
        <div class="field full">
          <label>extra allowed hosts (this bot)</label>
          <textarea id="mEgress" rows="2" placeholder="api.example.com">${escapeHtml((b.egressAllow || []).join('\n'))}</textarea>
          <span class="hint">one hostname per line. The egress guard only lets this bot reach known platforms plus these hosts.</span>
        </div>
      </div>
      <div class="form-actions"><span class="spacer"></span><button class="btn btn-sm" id="mSave">save tweaks</button></div>
    </div>`;

  qs('#mCopyId', modal.root).addEventListener('click', () => copyText(b.id));
  qsa('[data-file-view]', modal.root).forEach((btn) => btn.addEventListener('click', () => openFileModal(b.id, btn.dataset.fileView)));
  qs('#mLogs', modal.root).addEventListener('click', () => openLogsModal(b.id));
  qs('#mApprove', modal.root)?.addEventListener('click', () => approveRequest(b.id));
  qs('#mReject', modal.root)?.addEventListener('click', () => rejectRequest(b.id, b.name));
  qsa('[data-bot-act]', modal.root).forEach((btn) => btn.addEventListener('click', async () => {
    const action = btn.dataset.botAct;
    setBusy(btn, true, '…');
    try {
      await api(`/api/admin/bots/${b.id}/action`, { method: 'POST', body: { action } });
      toast(`${action} ok`, 'good');
      modal.close();
      openBotModal(b.id);
      loadPanel(activePanel);
    } catch (ex) {
      setBusy(btn, false);
      toast(ex.message, 'bad', 6000);
    }
  }));
  qs('#mDelete', modal.root).addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: `Delete ${b.name}?`,
      message: 'Stops the process and permanently removes the files, secrets and request.',
      confirmText: 'Delete forever',
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/admin/bots/${b.id}`, { method: 'DELETE' });
      modal.close();
      toast('bot deleted', 'good');
      loadPanel(activePanel);
    } catch (ex) {
      toast(ex.message, 'bad');
    }
  });
  qs('#mSave', modal.root).addEventListener('click', async (e) => {
    setBusy(e.currentTarget, true, 'saving…');
    try {
      await api(`/api/admin/bots/${b.id}`, {
        method: 'PATCH',
        body: {
          entry: qs('#mEntry', modal.root).value.trim(),
          runtimeType: qs('#mRuntime', modal.root).value,
          adminNote: qs('#mNote', modal.root).value,
          egressAllow: qs('#mEgress', modal.root).value,
        },
      });
      toast('saved — reinstall to apply runtime changes', 'good');
    } catch (ex) {
      toast(ex.message, 'bad');
    } finally {
      setBusy(e.currentTarget, false);
    }
  });
}

async function openLogsModal(id) {
  const modal = openModal({
    title: `console — ${id}`,
    body: `
      <div class="console-toolbar">
        <button class="btn btn-xs" id="lmRefresh">${icon('refresh')} refresh</button>
        <label class="switch"><input type="checkbox" id="lmFollow" checked /> follow</label>
        <span class="spacer"></span>
        <span class="tiny dim mono" id="lmMeta">—</span>
      </div>
      <div class="console" id="lmBox" style="height:430px"><div class="ln empty">loading…</div></div>`,
    wide: true,
  });
  let timer = null;

  const refresh = async () => {
    try {
      const data = await api(`/api/admin/bots/${id}`);
      const box = qs('#lmBox', modal.root);
      if (!box) return;
      const lines = data.logs || [];
      box.innerHTML = lines.length
        ? lines.map((line) => {
          const cls = / ! |Traceback|Error|error:|FAILED|failed/.test(line) ? 'err' : /— /.test(line) ? 'sys' : '';
          return `<div class="ln ${cls}">${escapeHtml(line)}</div>`;
        }).join('')
        : '<div class="ln empty">no logs yet</div>';
      const meta = qs('#lmMeta', modal.root);
      if (meta) meta.textContent = `${lines.length} lines · ${data.stats.logHuman} · ${data.stats.running ? `pid ${data.stats.pid}` : 'stopped'}`;
      if (qs('#lmFollow', modal.root)?.checked) box.scrollTop = box.scrollHeight;
    } catch { /* ignore */ }
  };
  qs('#lmRefresh', modal.root).addEventListener('click', refresh);
  refresh();
  timer = setInterval(() => {
    if (!document.body.contains(modal.root)) { clearInterval(timer); return; }
    refresh();
  }, 2500);
}

/* ------------------------------- users ------------------------------- */

function userMatches(u, q) {
  if (!q) return true;
  return [u.username, u.email, u.id].join(' ').toLowerCase().includes(q);
}

function userRow(u) {
  const initial = escapeHtml((u.username || u.email || '?').slice(0, 1));
  return `
    <tr>
      <td>
        <div class="person">
          <div class="avatar" style="width:34px;height:34px;font-size:13px">${initial}</div>
          <div class="who">
            <strong>@${escapeHtml(u.username)}</strong>
            <span>${escapeHtml(u.email || 'no email')}</span>
          </div>
        </div>
      </td>
      <td class="hide-sm"><span class="mono tiny dim">${escapeHtml(u.id)}</span></td>
      <td class="num">${u.bots}${u.pending ? `<span class="hint"> · ${u.pending} pending</span>` : ''}</td>
      <td class="num">${u.running ? `<span class="pill approved">${u.running} live</span>` : '<span class="tiny dim">—</span>'}</td>
      <td><span class="pill approved">active</span></td>
      <td class="hide-sm"><span class="tiny dim">${fmtDate(u.createdAt)}</span></td>
      <td style="white-space:nowrap"><button class="btn btn-xs" data-open-user="${escapeHtml(u.id)}">profile</button></td>
    </tr>`;
}

function openUserModal(u) {
  const modal = openModal({ title: `@${u.username}`, wide: true });
  const initial = escapeHtml((u.username || u.email || '?').slice(0, 1));
  const bots = u.botList || [];

  modal.body.innerHTML = `
    <div class="profile-head">
      <div class="avatar" style="width:52px;height:52px;font-size:19px">${initial}</div>
      <div class="who">
        <strong>@${escapeHtml(u.username)}</strong>
        <span>${escapeHtml(u.email || 'no email')}</span>
        <span class="mono">${escapeHtml(u.id)}</span>
      </div>
      <span class="spacer"></span>
      <span class="pill approved">active</span>
    </div>

    <div class="info-grid" style="grid-template-columns:repeat(4,1fr)">
      <div class="info-cell"><small>bots</small><b>${u.bots}</b></div>
      <div class="info-cell"><small>running</small><b>${u.running}</b></div>
      <div class="info-cell"><small>pending</small><b>${u.pending}</b></div>
      <div class="info-cell"><small>joined</small><b>${fmtDate(u.createdAt)}</b></div>
    </div>

    <div class="panel-title" style="margin:20px 0 10px"><span class="pt-ico">${icon('bot')}</span> hosted bots <span class="mono-label">${bots.length}</span></div>
    ${bots.length ? `<div class="user-bot-list">${bots.map((b) => `
      <button class="user-bot" data-profile-bot="${escapeHtml(b.id)}">
        <span class="ub-ico">${typeIcon(b.type)}</span>
        <span class="ub-main">
          <strong>${escapeHtml(b.name)}</strong>
          <small>${escapeHtml(b.id)} · ${timeAgo(b.createdAt)}</small>
        </span>
        <span class="row" style="gap:6px">${statusPill(b.status)}${runtimePill(b.runtimeState)}</span>
        <span class="ub-arrow">${icon('chevron-right')}</span>
      </button>`).join('')}</div>` : `<div class="empty"><div class="e-ico">${icon('bot')}</div>no bots submitted yet</div>`}
  `;

  qsa('[data-profile-bot]', modal.root).forEach((btn) => btn.addEventListener('click', () => {
    modal.close();
    openBotModal(btn.dataset.profileBot);
  }));
}

async function renderUsers(el) {
  const data = await api('/api/admin/users');
  const users = data.users;

  el.innerHTML = `
    <div class="card card-pad">
      <div class="toolbar">
        <label class="search">
          ${icon('search')}
          <input type="search" id="userSearch" placeholder="Search username, email or ID…" aria-label="Search customers" />
        </label>
        <select id="userFilter" aria-label="Filter customers">
          <option value="">All accounts</option>
          <option value="with-bots">With bots</option>
          <option value="pending">Pending requests</option>
          <option value="running">Running a bot</option>
        </select>
        <span class="spacer"></span>
        <span class="tiny dim" id="userCount"></span>
        <button class="btn btn-xs" id="exportUsers">${icon('download')} export csv</button>
      </div>
      <div class="table-wrap" style="border:none">
        <table class="data">
          <thead><tr><th>customer</th><th class="hide-sm">id</th><th class="num">bots</th><th class="num">running</th><th>status</th><th class="hide-sm">joined</th><th></th></tr></thead>
          <tbody id="usersBody"></tbody>
        </table>
      </div>
    </div>`;

  const body = qs('#usersBody', el);
  const countEl = qs('#userCount', el);
  const searchEl = qs('#userSearch', el);
  const filterEl = qs('#userFilter', el);

  const filtered = () => {
    const q = searchEl.value.trim().toLowerCase();
    const mode = filterEl.value;
    return users.filter((u) => {
      if (!userMatches(u, q)) return false;
      if (mode === 'with-bots') return u.bots > 0;
      if (mode === 'pending') return u.pending > 0;
      if (mode === 'running') return u.running > 0;
      return true;
    });
  };

  const paint = () => {
    const list = filtered();
    countEl.textContent = `${list.length} account${list.length === 1 ? '' : 's'}`;
    body.innerHTML = list.length
      ? list.map(userRow).join('')
      : '<tr><td colspan="7"><div class="empty"><div class="e-ico">' + icon('users') + '</div>no customers match those filters yet</div></td></tr>';
    qsa('[data-open-user]', body).forEach((btn) => {
      const user = users.find((u) => u.id === btn.dataset.openUser);
      if (user) btn.addEventListener('click', () => openUserModal(user));
    });
  };

  let timer;
  searchEl.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(paint, 150);
  });
  filterEl.addEventListener('change', paint);

  qs('#exportUsers', el).addEventListener('click', () => {
    const rows = filtered().map((u) => [
      u.username, u.email || '', u.id, u.bots, u.pending, u.approved, u.running,
      new Date(u.createdAt).toISOString(),
    ]);
    const head = ['username', 'email', 'id', 'bots', 'pending', 'approved', 'running', 'joined'];
    const csv = [head, ...rows]
      .map((row) => row.map((cell) => `"${String(cell).replaceAll('"', '""')}"`).join(','))
      .join('\r\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `customers-${new Date().toISOString().slice(0, 10)}.csv`;
    link.click();
    URL.revokeObjectURL(url);
    toast(`${rows.length} account${rows.length === 1 ? '' : 's'} exported`, 'good');
  });

  paint();
}

/* --------------------------- integrations ---------------------------- */

async function renderIntegrations(el) {
  const [settingsData, overview] = await Promise.all([
    api('/api/admin/settings'),
    api('/api/admin/overview').catch(() => null),
  ]);
  const s = settingsData.settings;
  const ints = settingsData.integrations;
  const tg = ints.telegram;
  const dc = ints.discord;

  const statePill = (state) => `<span class="pill ${state === 'online' ? 'approved' : state === 'error' ? 'rejected' : state === 'disabled' ? 'stopped' : 'installing'}">${escapeHtml(state)}</span>`;

  el.innerHTML = `
    <div class="integration-card card">
      <div class="integration-head">
        <div class="ii">${icon('telegram')}</div>
        <div><h3>Telegram approvals</h3><small class="tiny dim">approve, reject and control bots from your DMs</small></div>
        <div class="spacer"></div>
        ${statePill(tg.state)}
        ${tg.me ? `<span class="pill no-dot">@${escapeHtml(tg.me.username || tg.me.name || '')}</span>` : ''}
      </div>

      <form id="tgForm">
        <div class="integration-grid">
          <div class="field">
            <label>bot token ${tg.tokenSet ? `<span class="dim">(saved ${escapeHtml(tg.tokenHint)})</span>` : ''}</label>
            <input type="password" name="token" placeholder="${tg.tokenSet ? 'leave empty to keep current' : '123456:ABC-DEF…'}" autocomplete="off" />
            <span class="hint">from @BotFather</span>
          </div>
          <div class="field">
            <label>admin user IDs</label>
            <input type="text" name="adminIds" value="${escapeHtml(s.telegram.adminIds || '')}" placeholder="111111,222222" />
            <span class="hint">send /id to the bot to get your numeric ID — DM it and every ID listed here</span>
          </div>
          <div class="field">
            <label>notifications</label>
            <label class="switch"><input type="checkbox" name="notifyNew" ${s.telegram.notifyNew ? 'checked' : ''} /> DM these admins on new requests</label>
          </div>
        </div>
        <div class="form-actions">
          <label class="switch"><input type="checkbox" name="enabled" ${s.telegram.enabled ? 'checked' : ''} /> enabled</label>
          <label class="switch"><input type="checkbox" name="clearToken" /> clear saved token</label>
          <span class="spacer"></span>
          <button class="btn btn-sm" type="button" data-test="telegram">${icon('flask')} send test</button>
          <button class="btn btn-sm btn-primary" type="submit">save telegram</button>
        </div>
        ${tg.error ? `<div class="notice bad mt-2" style="font-size:11.5px">${escapeHtml(tg.error)}</div>` : ''}
        <p class="tiny dim mt-2">Commands in DM: /pending · /approve · /reject · /logs · /status · /bots · /stats · /startbot · /stopbot · /restartbot · /id. Each admin must message the bot once before it can DM them.</p>
      </form>
    </div>

    <div class="integration-card card">
      <div class="integration-head">
        <div class="ii">${icon('discord')}</div>
        <div><h3>Discord notifications</h3><small class="tiny dim">webhook mirror of new requests and deploy results</small></div>
        <div class="spacer"></div>
        ${statePill(dc.state)}
      </div>

      <form id="dcForm">
        <div class="integration-grid">
          <div class="field full">
            <label>webhook URL ${dc.webhookSet ? `<span class="dim">(saved ${escapeHtml(dc.webhookHint)})</span>` : ''}</label>
            <input type="password" name="webhookUrl" placeholder="${dc.webhookSet ? 'leave empty to keep current' : 'https://discord.com/api/webhooks/…'}" autocomplete="off" />
            <span class="hint">channel settings → integrations → webhooks → copy URL. No bot or slash commands needed.</span>
          </div>
          <div class="field">
            <label>notifications</label>
            <label class="switch"><input type="checkbox" name="notifyNew" ${s.discord.notifyNew ? 'checked' : ''} /> post new requests to this channel</label>
          </div>
        </div>
        <div class="form-actions">
          <label class="switch"><input type="checkbox" name="enabled" ${s.discord.enabled ? 'checked' : ''} /> enabled</label>
          <label class="switch"><input type="checkbox" name="clearWebhook" /> clear webhook</label>
          <span class="spacer"></span>
          <button class="btn btn-sm" type="button" data-test="discord">${icon('flask')} send test</button>
          <button class="btn btn-sm btn-primary" type="submit">save discord</button>
        </div>
        ${dc.error ? `<div class="notice bad mt-2" style="font-size:11.5px">${escapeHtml(dc.error)}</div>` : ''}
        <p class="tiny dim mt-2">Discord is notification-only. Every request links back to the panel; approvals happen on the web or in Telegram, so the one-accept lock still holds.</p>
      </form>
    </div>

    <div class="integration-card card">
      <div class="integration-head">
        <div class="ii">${icon('terminal')}</div>
        <div><h3>Runtime &amp; site</h3><small class="tiny dim">python path, restarts, public URL</small></div>
        <div class="spacer"></div>
        ${overview ? `<span class="pill ${overview.python.found ? 'approved' : 'rejected'}">python ${overview.python.found ? escapeHtml(overview.python.version) : 'missing'}</span>` : ''}
      </div>
      <form id="rtForm">
        <div class="integration-grid">
          <div class="field">
            <label>python executable</label>
            <input type="text" name="pythonPath" value="${escapeHtml(s.runtime.pythonPath || '')}" placeholder="auto-detect (python / py / python3)" />
            <span class="hint">${overview?.python?.found ? `detected: ${escapeHtml(overview.python.path)}` : escapeHtml(overview?.python?.error || 'not detected')}</span>
          </div>
          <div class="field">
            <label>public URL</label>
            <input type="text" name="publicUrl" value="${escapeHtml(s.site.publicUrl || '')}" placeholder="https://bots.example.com" />
            <span class="hint">used for links inside Telegram / Discord messages</span>
          </div>
          <div class="field">
            <label>max auto-restarts</label>
            <input type="text" name="maxRestarts" value="${Number(s.runtime.maxRestarts) || 0}" />
          </div>
          <div class="field">
            <label>install timeout (minutes)</label>
            <input type="text" name="installTimeoutMin" value="${Number(s.runtime.installTimeoutMin) || 15}" />
          </div>
          <div class="field">
            <label>egress guard port</label>
            <input type="text" name="egressPort" value="${Number(s.runtime.egressPort) || 8791}" />
            <span class="hint">local proxy on 127.0.0.1 — not reachable from the internet</span>
          </div>
          <div class="field full">
            <label>extra allowed hosts (all bots)</label>
            <textarea name="egressAllow" rows="2" placeholder="api.example.com&#10;weather.service.dev">${escapeHtml((s.runtime.egressAllow || []).join('\n'))}</textarea>
            <span class="hint">blocked by default: unknown hosts, private IPs, LAN/localhost, SMTP and database ports, connection floods.</span>
          </div>
          <div class="field full">
            <label class="switch"><input type="checkbox" name="egressGuard" ${s.runtime.egressGuard !== false ? 'checked' : ''} /> egress guard — allow-list outbound traffic for Python bots</label>
          </div>
          <div class="field full">
            <label class="switch"><input type="checkbox" name="autoRestart" ${s.runtime.autoRestart ? 'checked' : ''} /> auto-restart crashed bots (with 5s backoff)</label>
          </div>
        </div>
        <div class="form-actions">
          <span class="spacer"></span>
          <button class="btn btn-sm btn-primary" type="submit">save runtime</button>
        </div>
      </form>
    </div>

    <div class="notice">
      <span class="ni">${icon('lock')}</span>
      <div><b>One request, one accept.</b> The web panel and Telegram buttons both call the same synchronous approval gate. Whichever channel resolves first flips the request out of <span class="mono">pending</span>; every other attempt gets “already approved/rejected”. No duplicate deploys, no race conditions, no drama.</div>
    </div>

    <div class="notice" style="font-size:11.5px">
      <span class="ni">${icon('bot')}</span>
      <div><b>Discord setup:</b> in your server open the target channel → Edit Channel → Integrations → Webhooks → New Webhook → Copy Webhook URL, paste it above and enable. Every notification carries an <span class="mono">Open admin panel</span> button.</div>
    </div>`;

  /* telegram save */
  const tgForm = qs('#tgForm', el);
  tgForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(tgForm);
    try {
      toast('saving telegram…', 'info');
      await api('/api/admin/settings', {
        method: 'PUT',
        body: {
          telegram: {
            enabled: fd.get('enabled') === 'on',
            token: fd.get('token') || '',
            adminIds: fd.get('adminIds') || '',
            notifyNew: fd.get('notifyNew') === 'on',
            clearToken: fd.get('clearToken') === 'on',
          },
        },
      });
      toast('telegram settings saved', 'good');
      renderIntegrations(el);
    } catch (ex) {
      toast(ex.message, 'bad');
    }
  });

  /* discord save */
  const dcForm = qs('#dcForm', el);
  dcForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(dcForm);
    try {
      toast('saving discord…', 'info');
      await api('/api/admin/settings', {
        method: 'PUT',
        body: {
          discord: {
            enabled: fd.get('enabled') === 'on',
            webhookUrl: fd.get('webhookUrl') || '',
            notifyNew: fd.get('notifyNew') === 'on',
            clearWebhook: fd.get('clearWebhook') === 'on',
          },
        },
      });
      toast('discord settings saved', 'good');
      renderIntegrations(el);
    } catch (ex) {
      toast(ex.message, 'bad');
    }
  });

  /* runtime save */
  const rtForm = qs('#rtForm', el);
  rtForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(rtForm);
    try {
      await api('/api/admin/settings', {
        method: 'PUT',
        body: {
          site: { publicUrl: fd.get('publicUrl') || '' },
          runtime: {
            pythonPath: fd.get('pythonPath') || '',
            maxRestarts: Number(fd.get('maxRestarts')) || 0,
            installTimeoutMin: Number(fd.get('installTimeoutMin')) || 15,
            autoRestart: fd.get('autoRestart') === 'on',
            egressGuard: fd.get('egressGuard') === 'on',
            egressPort: Number(fd.get('egressPort')) || 8791,
            egressAllow: String(fd.get('egressAllow') || ''),
          },
        },
      });
      toast('runtime settings saved', 'good');
      renderIntegrations(el);
    } catch (ex) {
      toast(ex.message, 'bad');
    }
  });

  /* tests */
  qsa('[data-test]', el).forEach((btn) => btn.addEventListener('click', async () => {
    setBusy(btn, true, 'testing…');
    try {
      const service = btn.dataset.test;
      const form = qs(service === 'telegram' ? '#tgForm' : '#dcForm', el);
      const fd = form ? new FormData(form) : null;
      let draft = {};
      if (service === 'telegram' && fd) {
        draft = { token: fd.get('token') || '', adminIds: fd.get('adminIds') || '' };
      } else if (service === 'discord' && fd) {
        draft = { webhookUrl: fd.get('webhookUrl') || '' };
      }
      const res = await api('/api/admin/integrations/test', { method: 'POST', body: { service, draft } });
      toast(res.message || 'test sent', 'good', 6000);
    } catch (ex) {
      toast(ex.message, 'bad', 7000);
    } finally {
      setBusy(btn, false);
    }
  }));
}

/* ------------------------------ activity ----------------------------- */

async function renderActivity(el) {
  const data = await api('/api/admin/events?limit=200');
  el.innerHTML = `
    <div class="card card-pad">
      <div class="panel-title"><span class="pt-ico">${icon('activity')}</span> activity log <span class="mono-label">${data.events.length} events</span></div>
      <div class="activity">
        ${data.events.length ? data.events.map(activityItem).join('') : '<div class="empty">nothing has happened yet</div>'}
      </div>
    </div>`;
  bindActivityLinks(el);
}

/* -------------------------------- init ------------------------------- */

setInterval(() => {
  if (modalOpen()) return;
  if (activePanel === 'overview' || activePanel === 'requests') loadPanel(activePanel);
  if (activePanel === 'activity') loadPanel('activity');
}, 12000);

setInterval(async () => {
  try {
    const data = await api('/api/admin/overview');
    setPending(data.stats.pending);
    const pill = qs('#livePill');
    if (pill) pill.textContent = `${data.stats.pending} pending · live`;
  } catch { /* ignore */ }
}, 20000);

switchPanel('overview');
