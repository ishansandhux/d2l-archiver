import { D2LClient, AuthError, D2L_ORIGIN } from './d2l-api.js';

const app = document.getElementById('app');
const isPopup = document.body.classList.contains('popup');

const state = {
  termsAccepted: false,
  termsChecked: false,
  updateInfo: null,
  loading: true,
  authError: null,
  user: null,
  courses: [],
  selectedIds: new Set(),
  searchQuery: '',
  archiving: false,
  progressMsg: '',
  progressPct: 0,
  options: {
    includeAssignments: true,
    includeSubmissions: true,
    includeContent: true,
    includeAnnouncements: true,
    includeExternalLinks: true,
    figmaToken: '',
    maxFileSizeMb: 25,
  },
};

const client = new D2LClient();

async function loadSavedState() {
  try {
    const res = await chrome.storage.local.get(['termsAccepted', 'archiverOptions', 'archiveJob']);
    state.termsAccepted = Boolean(res?.termsAccepted);
    if (res?.archiverOptions) {
      state.options = { ...state.options, ...res.archiverOptions };
    }
    const job = res?.archiveJob;
    if (job) {
      const isRecent = Date.now() - (job.updatedAt || 0) < 5 * 60 * 1000;
      if (job.running || isRecent) {
        state.archiving = Boolean(job.running);
        state.progressPct = Number(job.percent || 0);
        state.progressMsg = job.message || '';
        if (job.authError) state.authError = job.authError;
      }
    }
  } catch {
    // Ignore storage errors
  }
}

async function saveOptions() {
  try {
    await chrome.storage.local.set({ archiverOptions: state.options });
  } catch {
    // Ignore
  }
}

async function getDomFallbackCourses() {
  try {
    const tabs = await chrome.tabs.query({ url: 'https://d2l.msu.edu/*' });
    if (!tabs.length) return [];
    const resp = await chrome.tabs.sendMessage(tabs[0].id, { type: 'SCRAPE_DOM_COURSES' });
    return resp?.ok && Array.isArray(resp.courses) ? resp.courses : [];
  } catch {
    return [];
  }
}

async function connectAndLoadCourses() {
  state.loading = true;
  state.authError = null;
  render();

  try {
    const who = await client.whoAmI();
    state.user = `${who.FirstName || ''} ${who.LastName || ''}`.trim() || who.UniqueName || 'Signed in';

    let apiCourses = [];
    try {
      apiCourses = await client.fetchCourses();
    } catch (err) {
      if (err instanceof AuthError) throw err;
    }

    const domCourses = await getDomFallbackCourses();
    const byId = new Map(apiCourses.map((c) => [c.id, c]));
    for (const dc of domCourses) {
      if (!byId.has(dc.id)) {
        byId.set(dc.id, { ...dc, isActive: true, pinned: false });
      }
    }

    state.courses = Array.from(byId.values());

    if (state.selectedIds.size === 0) {
      for (const c of state.courses) {
        if (c.isActive) state.selectedIds.add(c.id);
      }
      if (state.selectedIds.size === 0 && state.courses.length) {
        state.courses.forEach((c) => state.selectedIds.add(c.id));
      }
    }
  } catch (err) {
    state.authError = err instanceof AuthError
      ? err.message
      : `Could not connect to d2l.msu.edu: ${err.message || err}`;
  } finally {
    state.loading = false;
    render();
  }
}

function isNewerVersion(latest, current) {
  const a = String(latest || '').replace(/^v/i, '').split('.').map(Number);
  const b = String(current || '').replace(/^v/i, '').split('.').map(Number);
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const av = a[i] || 0;
    const bv = b[i] || 0;
    if (av > bv) return true;
    if (av < bv) return false;
  }
  return false;
}

async function checkForUpdates() {
  const REPO_API = 'https://api.github.com/repos/ishansandhux/d2l-archiver/releases/latest';
  const TWELVE_HOURS = 12 * 60 * 60 * 1000;
  try {
    const current = chrome.runtime.getManifest().version;
    const cached = (await chrome.storage.local.get('updateCheck'))?.updateCheck;
    let latestVersion = cached?.latestVersion;
    let releaseUrl = cached?.releaseUrl;

    if (!cached || Date.now() - (cached.checkedAt || 0) > TWELVE_HOURS) {
      const resp = await fetch(REPO_API, { headers: { Accept: 'application/vnd.github+json' } });
      if (!resp.ok) return;
      const data = await resp.json();
      latestVersion = String(data.tag_name || '').replace(/^v/i, '');
      releaseUrl = data.html_url || 'https://github.com/ishansandhux/d2l-archiver/releases/latest';
      await chrome.storage.local.set({
        updateCheck: { checkedAt: Date.now(), latestVersion, releaseUrl },
      });
    }

    if (latestVersion && isNewerVersion(latestVersion, current)) {
      state.updateInfo = { version: latestVersion, url: releaseUrl };
      render();
    }
  } catch {
    // Ignore network or API errors
  }
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getFilteredCourses() {
  const q = state.searchQuery.trim().toLowerCase();
  if (!q) return state.courses;
  return state.courses.filter(
    (c) =>
      c.name.toLowerCase().includes(q) ||
      (c.code || '').toLowerCase().includes(q) ||
      String(c.id).includes(q)
  );
}

async function startArchive() {
  const selected = state.courses.filter((c) => state.selectedIds.has(c.id));
  if (!selected.length || state.archiving) return;

  state.archiving = true;
  state.progressMsg = 'Starting archive in background...';
  state.progressPct = 1;
  render();

  const resp = await chrome.runtime.sendMessage({
    type: 'START_ARCHIVE',
    courses: selected,
    options: state.options,
  });

  if (resp && !resp.ok) {
    state.archiving = false;
    state.progressMsg = `Error: ${resp.error || 'Could not start background worker'}`;
    render();
  }
}

function updateProgressDom() {
  const fill = document.getElementById('progressFill');
  const text = document.getElementById('progressText');
  if (fill) fill.style.width = `${Math.min(100, Math.max(0, state.progressPct))}%`;
  if (text) text.textContent = state.progressMsg;
}

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type !== 'ARCHIVE_STATUS') return;
  const wasArchiving = state.archiving;
  state.archiving = Boolean(message.running);
  state.progressPct = Number(message.percent || 0);
  state.progressMsg = message.message || '';
  if (message.authError) state.authError = message.authError;

  if (wasArchiving !== state.archiving || message.authError) {
    render();
  } else {
    updateProgressDom();
  }
});

function render() {
  const headerHtml = `
    <header class="header">
      <div class="header-title">
        <h1>MSU D2L Archiver</h1>
        <div class="user-pill">${state.user ? `Signed in as ${escapeHtml(state.user)}` : 'd2l.msu.edu'}</div>
      </div>
      ${isPopup ? '<button id="openTabBtn" class="btn-ghost" title="Open in a full tab">Full Tab ↗</button>' : ''}
    </header>
  `;

  const updateBannerHtml = state.updateInfo ? `
    <div class="update-banner">
      <span>Update <strong>v${escapeHtml(state.updateInfo.version)}</strong> available</span>
      <button id="updateDownloadBtn" type="button">Download</button>
    </div>
  ` : '';

  if (!state.termsAccepted) {
    app.innerHTML = `
      ${headerHtml}
      <div class="content">
        <div class="card terms-box">
          <h2>Before You Continue</h2>
          <div class="terms-body">
            This extension was made for personal archival use only. By using this extension, you agree not to share course materials and not to upload work that is not your own to generative AI.
          </div>
          <label class="terms-check">
            <input type="checkbox" id="termsCheckbox" ${state.termsChecked ? 'checked' : ''} />
            <span>I have read and agree to these terms.</span>
          </label>
          <button id="agreeBtn" class="btn-primary" ${state.termsChecked ? '' : 'disabled'}>Agree &amp; Continue</button>
        </div>
      </div>
    `;
    bindHeaderEvents();
    const agreeBtn = document.getElementById('agreeBtn');
    document.getElementById('termsCheckbox')?.addEventListener('change', (e) => {
      state.termsChecked = e.target.checked;
      if (agreeBtn) agreeBtn.disabled = !state.termsChecked;
    });
    agreeBtn?.addEventListener('click', async () => {
      if (!state.termsChecked) return;
      state.termsAccepted = true;
      try {
        await chrome.storage.local.set({ termsAccepted: true });
      } catch {
        // Ignore storage errors
      }
      await connectAndLoadCourses();
    });
    return;
  }

  if (state.loading) {
    app.innerHTML = `
      ${headerHtml}
      <div class="content">
        <div class="card auth-box">
          <h2>Connecting to MSU D2L...</h2>
          <p>Checking your session at d2l.msu.edu and loading enrolled courses.</p>
        </div>
      </div>
    `;
    bindHeaderEvents();
    return;
  }

  if (state.authError) {
    app.innerHTML = `
      ${headerHtml}
      <div class="content">
        <div class="card auth-box">
          <h2>Sign in to D2L Required</h2>
          <p>${escapeHtml(state.authError)}</p>
          <div class="row" style="justify-content:center">
            <button id="loginBtn" class="btn-primary" style="width:auto">Open d2l.msu.edu</button>
            <button id="retryBtn" class="btn-danger">Retry</button>
          </div>
        </div>
      </div>
    `;
    bindHeaderEvents();
    document.getElementById('loginBtn')?.addEventListener('click', () => {
      chrome.tabs.create({ url: `${D2L_ORIGIN}/d2l/home` });
    });
    document.getElementById('retryBtn')?.addEventListener('click', connectAndLoadCourses);
    return;
  }

  const filtered = getFilteredCourses();
  const selectedCount = state.selectedIds.size;

  app.innerHTML = `
    ${headerHtml}
    <div class="content">
      ${updateBannerHtml}
      <div class="card">
        <div class="row-between" style="margin-bottom:8px">
          <strong>Courses (${selectedCount}/${state.courses.length} selected)</strong>
          <div class="quick-links">
            <button id="selAllBtn" class="link-btn" ${state.archiving ? 'disabled' : ''}>All</button>
            <button id="selActiveBtn" class="link-btn" ${state.archiving ? 'disabled' : ''}>Active</button>
            <button id="selNoneBtn" class="link-btn" ${state.archiving ? 'disabled' : ''}>Clear</button>
          </div>
        </div>
        <input id="searchInput" class="search-input" type="search" placeholder="Search courses..." value="${escapeHtml(state.searchQuery)}" ${state.archiving ? 'disabled' : ''} />
        <div class="course-list">
          ${filtered.length ? filtered.map((c) => `
            <label class="course-item">
              <input type="checkbox" class="course-cb" data-id="${c.id}" ${state.selectedIds.has(c.id) ? 'checked' : ''} ${state.archiving ? 'disabled' : ''} />
              <div class="course-info">
                <div class="course-name">${escapeHtml(c.name)}</div>
                <div class="course-meta">
                  ${c.code ? `<span>${escapeHtml(c.code)}</span>` : ''}
                  <span class="badge ${c.isActive ? 'badge-active' : 'badge-past'}">${c.isActive ? 'Active' : 'Past'}</span>
                </div>
              </div>
            </label>
          `).join('') : '<div style="padding:14px;color:#64748b;text-align:center">No matching courses found.</div>'}
        </div>
      </div>

      <div class="card">
        <div style="margin-bottom:8px"><strong>What to Archive</strong></div>
        <div class="options-grid">
          <label class="opt-label">
            <input type="checkbox" id="optAssignments" ${state.options.includeAssignments ? 'checked' : ''} ${state.archiving ? 'disabled' : ''} />
            Assignments &amp; Prompts
          </label>
          <label class="opt-label">
            <input type="checkbox" id="optSubmissions" ${state.options.includeSubmissions ? 'checked' : ''} ${state.archiving ? 'disabled' : ''} />
            My Submissions &amp; Feedback
          </label>
          <label class="opt-label">
            <input type="checkbox" id="optContent" ${state.options.includeContent ? 'checked' : ''} ${state.archiving ? 'disabled' : ''} />
            Course Content &amp; Files
          </label>
          <label class="opt-label">
            <input type="checkbox" id="optAnnouncements" ${state.options.includeAnnouncements ? 'checked' : ''} ${state.archiving ? 'disabled' : ''} />
            Announcements
          </label>
        </div>
        <div style="margin-top:8px">
          <label class="opt-label">
            <input type="checkbox" id="optExternalLinks" ${state.options.includeExternalLinks ? 'checked' : ''} ${state.archiving ? 'disabled' : ''} />
            Crawl Google Drive &amp; Figma links (auto-PDF)
          </label>
        </div>
        ${state.options.includeExternalLinks ? `
          <div style="margin-top:6px">
            <input id="optFigmaToken" class="search-input" type="password" style="font-size:11px;padding:5px 8px" placeholder="Optional Figma Personal Access Token (for Figma PDFs)" value="${escapeHtml(state.options.figmaToken)}" ${state.archiving ? 'disabled' : ''} />
          </div>
        ` : ''}
        <div class="row-between size-row">
          <span>Skip single files larger than:</span>
          <select id="optMaxSize" ${state.archiving ? 'disabled' : ''}>
            <option value="25" ${state.options.maxFileSizeMb === 25 ? 'selected' : ''}>25 MB</option>
            <option value="50" ${state.options.maxFileSizeMb === 50 ? 'selected' : ''}>50 MB</option>
            <option value="100" ${state.options.maxFileSizeMb === 100 ? 'selected' : ''}>100 MB</option>
            <option value="0" ${state.options.maxFileSizeMb === 0 ? 'selected' : ''}>No limit</option>
          </select>
        </div>
      </div>

      ${(state.archiving || state.progressMsg) ? `
        <div class="card progress-wrap">
          <div class="progress-bar-bg">
            <div id="progressFill" class="progress-bar-fill" style="width:${state.progressPct}%"></div>
          </div>
          <div id="progressText" class="status-text">${escapeHtml(state.progressMsg)}</div>
        </div>
      ` : ''}

      <div class="row">
        <button id="archiveBtn" class="btn-primary" ${state.archiving || selectedCount === 0 ? 'disabled' : ''}>
          ${state.archiving ? 'Archiving in background...' : `Download Archive ZIP (${selectedCount} ${selectedCount === 1 ? 'course' : 'courses'})`}
        </button>
        ${state.archiving ? '<button id="cancelBtn" class="btn-danger">Cancel</button>' : ''}
      </div>
    </div>
  `;

  bindHeaderEvents();

  const searchEl = document.getElementById('searchInput');
  searchEl?.addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    const pos = e.target.selectionStart;
    render();
    const nextSearch = document.getElementById('searchInput');
    if (nextSearch) {
      nextSearch.focus();
      nextSearch.setSelectionRange(pos, pos);
    }
  });

  document.getElementById('selAllBtn')?.addEventListener('click', () => {
    getFilteredCourses().forEach((c) => state.selectedIds.add(c.id));
    render();
  });
  document.getElementById('selActiveBtn')?.addEventListener('click', () => {
    state.selectedIds.clear();
    state.courses.filter((c) => c.isActive).forEach((c) => state.selectedIds.add(c.id));
    render();
  });
  document.getElementById('selNoneBtn')?.addEventListener('click', () => {
    state.selectedIds.clear();
    render();
  });

  document.querySelectorAll('.course-cb').forEach((cb) => {
    cb.addEventListener('change', (e) => {
      const id = Number(e.target.dataset.id);
      if (e.target.checked) state.selectedIds.add(id);
      else state.selectedIds.delete(id);
      render();
    });
  });

  const bindOpt = (id, key, rerender = false) => {
    document.getElementById(id)?.addEventListener('change', (e) => {
      state.options[key] = e.target.checked;
      saveOptions();
      if (rerender) render();
    });
  };
  bindOpt('optAssignments', 'includeAssignments');
  bindOpt('optSubmissions', 'includeSubmissions');
  bindOpt('optContent', 'includeContent');
  bindOpt('optAnnouncements', 'includeAnnouncements');
  bindOpt('optExternalLinks', 'includeExternalLinks', true);

  document.getElementById('optFigmaToken')?.addEventListener('input', (e) => {
    state.options.figmaToken = e.target.value;
    saveOptions();
  });

  document.getElementById('optMaxSize')?.addEventListener('change', (e) => {
    state.options.maxFileSizeMb = Number(e.target.value);
    saveOptions();
  });

  document.getElementById('archiveBtn')?.addEventListener('click', startArchive);
  document.getElementById('cancelBtn')?.addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'CANCEL_ARCHIVE' });
  });
}

function bindHeaderEvents() {
  document.getElementById('openTabBtn')?.addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'OPEN_ARCHIVER_TAB' });
    window.close();
  });
  document.getElementById('updateDownloadBtn')?.addEventListener('click', () => {
    if (state.updateInfo?.url) {
      chrome.tabs.create({ url: state.updateInfo.url });
    }
  });
}

(async () => {
  await loadSavedState();
  checkForUpdates();
  if (state.termsAccepted) {
    await connectAndLoadCourses();
  } else {
    render();
  }
})();
