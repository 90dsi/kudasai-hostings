import {
  api, state, loadSession, renderNav, toast, escapeHtml, qs, qsa,
  setBusy, fmtBytes, fmtDuration, copyText, icon,
} from './common.js';

/* ------------------------------ session ------------------------------ */

const authGate = qs('#authGate');
const submitForm = qs('#submitForm');
const submitSuccess = qs('#submitSuccess');
const signedInNote = qs('#signedInNote');

function paintAuth() {
  if (state.me) {
    authGate.classList.add('hidden');
    submitForm.classList.remove('hidden');
    submitSuccess.classList.add('hidden');
    signedInNote.classList.remove('hidden');
    signedInNote.innerHTML = `signed in as <b style="color:var(--text)">@${escapeHtml(state.me.username)}</b> · your request will appear in your dashboard`;
  } else {
    authGate.classList.remove('hidden');
    submitForm.classList.add('hidden');
    submitSuccess.classList.add('hidden');
  }
  renderNav(state.me);
  const footerAdmin = qs('#footerAdmin');
  if (footerAdmin) footerAdmin.classList.toggle('hidden', !state.me?.admin);
}

function setAuthTab(tab) {
  qsa('[data-auth-tab]').forEach((b) => b.classList.toggle('active', b.dataset.authTab === tab));
  qs('#loginForm').classList.toggle('hidden', tab !== 'login');
  qs('#registerForm').classList.toggle('hidden', tab !== 'register');
}

qsa('[data-auth-tab]').forEach((btn) => {
  btn.addEventListener('click', () => setAuthTab(btn.dataset.authTab));
});

qs('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = qs('#loginBtn');
  const err = qs('#loginError');
  err.textContent = '';
  setBusy(btn, true, 'logging in…');
  try {
    const data = await api('/api/auth/login', {
      method: 'POST',
      body: {
        identifier: qs('#loginId').value.trim(),
        password: qs('#loginPass').value,
      },
    });
    state.me = data.user;
    state.csrf = data.csrf;
    toast(`welcome back, @${data.user.username}`, 'good');
    paintAuth();
    qs('#submit').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (ex) {
    err.textContent = ex.message;
  } finally {
    setBusy(btn, false);
  }
});

qs('#registerForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = qs('#registerBtn');
  const err = qs('#registerError');
  err.textContent = '';
  setBusy(btn, true, 'creating…');
  try {
    const data = await api('/api/auth/register', {
      method: 'POST',
      body: {
        username: qs('#regUser').value.trim(),
        email: qs('#regEmail').value.trim(),
        password: qs('#regPass').value,
      },
    });
    state.me = data.user;
    state.csrf = data.csrf;
    toast('account created — welcome aboard', 'good');
    paintAuth();
    qs('#submit').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (ex) {
    err.textContent = ex.message;
  } finally {
    setBusy(btn, false);
  }
});

/* ------------------------------- upload ------------------------------ */

const dropzone = qs('#dropzone');
const fileInput = qs('#fileInput');
const dzFiles = qs('#dzFiles');
let selectedFiles = [];

function renderFiles() {
  dzFiles.innerHTML = selectedFiles.map((f, i) => `
    <div class="dz-file">
      <span class="truncate">${escapeHtml(f.name)}</span>
      <span style="display:flex;gap:10px;align-items:center">
        <span class="dim">${fmtBytes(f.size)}</span>
        <span class="x" data-remove="${i}" title="remove">${icon('x')}</span>
      </span>
    </div>`).join('');
  qsa('[data-remove]', dzFiles).forEach((el) => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      selectedFiles.splice(Number(el.dataset.remove), 1);
      renderFiles();
    });
  });
}

function addFiles(fileList) {
  for (const file of fileList) {
    if (file.size > 40 * 1024 * 1024) {
      toast(`${file.name} is larger than 40 MB`, 'bad');
      continue;
    }
    if (!selectedFiles.some((f) => f.name === file.name && f.size === file.size)) {
      selectedFiles.push(file);
    }
  }
  renderFiles();
}

dropzone.addEventListener('click', () => fileInput.click());
dropzone.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); }
});
fileInput.addEventListener('change', () => {
  addFiles(fileInput.files);
  fileInput.value = '';
});
['dragenter', 'dragover'].forEach((evt) => dropzone.addEventListener(evt, (e) => {
  e.preventDefault();
  dropzone.classList.add('dragover');
}));
['dragleave', 'drop'].forEach((evt) => dropzone.addEventListener(evt, (e) => {
  e.preventDefault();
  dropzone.classList.remove('dragover');
}));
dropzone.addEventListener('drop', (e) => {
  if (e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files);
});

/* ------------------------------- submit ------------------------------ */

qs('#submitForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = qs('#submitError');
  errEl.textContent = '';
  const name = qs('#botName').value.trim();
  if (name.length < 2) {
    errEl.textContent = 'give your bot a name (2+ chars)';
    return;
  }
  if (!selectedFiles.length) {
    errEl.textContent = 'add at least one file — a zip is easiest';
    dropzone.scrollIntoView({ behavior: 'smooth', block: 'center' });
    return;
  }

  const btn = qs('#submitBtn');
  setBusy(btn, true, 'uploading…');
  try {
    const fd = new FormData();
    fd.append('name', name);
    fd.append('type', qs('input[name="type"]:checked')?.value || 'telegram');
    fd.append('description', qs('#botDesc').value.trim());
    fd.append('contact', qs('#botContact').value.trim());
    fd.append('requirementsText', qs('#reqText').value);
    fd.append('envText', qs('#envText').value);
    for (const file of selectedFiles) fd.append('files', file, file.name);

    const data = await api('/api/bots', { method: 'POST', body: fd });
    const bot = data.bot;
    submitForm.classList.add('hidden');
    submitSuccess.classList.remove('hidden');
    submitSuccess.innerHTML = `
      <div class="big-check">${icon('check')}</div>
      <h3>request received, <span class="grad">${escapeHtml(state.me?.username || 'friend')}</span></h3>
      <p>It's sitting in the review queue. You'll see it on your dashboard the second an admin approves — then we install and start it automatically.</p>
      <div class="id-chip"><span class="dim">request</span> <b class="mono">${escapeHtml(bot.id)}</b>
        <button class="btn btn-xs btn-ghost" id="copyBotId">copy</button>
      </div>
      <div class="row" style="justify-content:center;margin-top:22px;flex-wrap:wrap">
        <a class="btn btn-primary btn-sm" href="/dashboard.html?bot=${encodeURIComponent(bot.id)}">open dashboard ${icon('arrow-right')}</a>
        <button class="btn btn-ghost btn-sm" id="anotherBot">submit another</button>
      </div>
      <p class="tiny dim mt-2">Status: pending · type: ${escapeHtml(bot.type)} · entry: <span class="mono">${escapeHtml(bot.entry || '—')}</span></p>
    `;
    qs('#copyBotId').addEventListener('click', () => copyText(bot.id));
    qs('#anotherBot').addEventListener('click', () => {
      submitSuccess.classList.add('hidden');
      submitForm.classList.remove('hidden');
      submitForm.reset();
      selectedFiles = [];
      renderFiles();
      qs('#submit').scrollIntoView({ behavior: 'smooth' });
    });
    toast('request sent to the review queue', 'good');
  } catch (ex) {
    if (ex.status === 401) {
      paintAuth();
      toast('session expired — sign in again', 'bad');
    } else {
      errEl.textContent = ex.message;
    }
  } finally {
    setBusy(btn, false);
  }
});

/* ------------------------------ terminal ----------------------------- */

const TERMINAL = [
  ['dim', '$ kudasai submit sakura-chan.zip'],
  ['info', '+ files received · 14 files · 2.4 MB'],
  ['info', '+ requirements.txt detected · 7 packages'],
  ['warn', '~ waiting for admin approval…'],
  ['pink', '> telegram: approved by @temmo'],
  ['dim', '> discord: webhook notified'],
  ['dim', '$ python -m venv .venv'],
  ['dim', '$ pip install -r requirements.txt'],
  ['ok', '+ installed 7 packages in 12.4s'],
  ['dim', '$ python main.py'],
  ['ok', '+ sakura-chan is awake'],
];

function playTerminal() {
  const box = qs('#deployLog');
  if (!box) return;
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const paint = (n) => {
    box.innerHTML = TERMINAL.slice(0, n).map(([cls, text]) => `<div class="ln ${cls}">${escapeHtml(text)}</div>`).join('')
      + (n >= TERMINAL.length ? '<div class="ln"><span class="caret"></span></div>' : '');
  };
  if (reduce) { paint(TERMINAL.length); return; }
  let i = 0;
  paint(0);
  const tick = () => {
    i++;
    paint(i);
    if (i < TERMINAL.length) {
      setTimeout(tick, i === 1 ? 600 : 360 + Math.random() * 420);
    } else {
      setTimeout(() => {
        box.style.transition = 'opacity .5s';
        box.style.opacity = '0.25';
        setTimeout(() => {
          box.style.opacity = '1';
          i = 0;
          paint(0);
          setTimeout(tick, 500);
        }, 900);
      }, 5200);
    }
  };
  setTimeout(tick, 500);
}

/* ------------------------------- stats ------------------------------- */

async function loadStats() {
  try {
    const s = await api('/api/public/stats');
    qs('#statRunning').textContent = s.running;
    qs('#statApproved').textContent = s.approved;
    qs('#statUsers').textContent = s.users;
    qs('#stripSubmissions').textContent = s.submissions;
    qs('#stripRunning').textContent = s.running;
    qs('#stripUptime').textContent = s.uptime;
    const rails = Number(!!s.rails.telegram) + Number(!!s.rails.discord);
    qs('#stripRails').textContent = `${rails}/2`;
  } catch { /* server still booting */ }
}

/* -------------------------------- init ------------------------------- */

qs('#year').textContent = new Date().getFullYear();

const params = new URLSearchParams(window.location.search);
const me = await loadSession();
paintAuth();
if (!me && params.get('auth')) {
  setTimeout(() => qs('#submit').scrollIntoView({ behavior: 'smooth' }), 150);
} else if (window.location.hash === '#submit' && me) {
  setTimeout(() => qs('#submit').scrollIntoView({ behavior: 'smooth' }), 150);
}

playTerminal();
loadStats();
setInterval(loadStats, 30000);
