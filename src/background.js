// Background worker for D2L Course & Assignment Archiver
// Supports both Chrome (Service Worker + Offscreen Document) and Firefox (Event Page).

const OFFSCREEN_URL = 'src/offscreen.html';
const hasOffscreen = typeof chrome.offscreen !== 'undefined';

async function ensureOffscreen() {
  if (typeof chrome.runtime.getContexts === 'function') {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
    });
    if (contexts.length > 0) return;
  } else if (await chrome.offscreen.hasDocument?.()) {
    return;
  }

  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['DOM_PARSER', 'BLOBS'],
    justification: 'Run D2L course scraping and build ZIP archive in the background even when popup closes.',
  });
}

function updateBadge(status) {
  if (status.running) {
    chrome.action.setBadgeBackgroundColor({ color: '#18453B' });
    chrome.action.setBadgeText({ text: `${Math.min(99, Math.max(0, Math.round(status.percent)))}%` });
  } else if (status.percent === 100 && !status.error) {
    chrome.action.setBadgeBackgroundColor({ color: '#15803d' });
    chrome.action.setBadgeText({ text: '✓' });
  } else if (status.error || status.authError) {
    chrome.action.setBadgeBackgroundColor({ color: '#b91c1c' });
    chrome.action.setBadgeText({ text: '!' });
  } else {
    chrome.action.setBadgeText({ text: '' });
  }
}

function handleStatusUpdate(status) {
  const job = {
    running: Boolean(status.running),
    percent: Number(status.percent || 0),
    message: status.message || '',
    error: status.error || null,
    authError: status.authError || null,
    updatedAt: Date.now(),
  };
  chrome.storage.local.set({ archiveJob: job }).catch(() => {});
  updateBadge(job);
  chrome.runtime.sendMessage({ type: 'ARCHIVE_STATUS', ...job }).catch(() => {});
}

function downloadBlobUrl(url, filename) {
  return new Promise((resolve) => {
    chrome.downloads.download({ url, filename, saveAs: false }, (downloadId) => {
      resolve({ ok: Boolean(downloadId), downloadId });
    });
  });
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'OPEN_ARCHIVER_TAB') {
    const url = chrome.runtime.getURL('src/archiver.html');
    chrome.tabs.create({ url }, (tab) => {
      sendResponse({ ok: true, tabId: tab?.id });
    });
    return true;
  }

  if (message?.type === 'START_ARCHIVE') {
    (async () => {
      try {
        if (hasOffscreen) {
          await ensureOffscreen();
          handleStatusUpdate({
            running: true,
            percent: 1,
            message: 'Starting archive in background...',
          });
          const resp = await chrome.runtime.sendMessage({
            type: 'RUN_ARCHIVE',
            courses: message.courses,
            options: message.options,
          });
          sendResponse(resp || { ok: true });
        } else {
          // Firefox Event Page path: run directly in background page
          const runner = await import('./archive-runner.js');
          if (runner.isArchiveRunning()) {
            sendResponse({ ok: false, error: 'Archive already in progress' });
            return;
          }
          runner.runArchiveJob(
            message.courses,
            message.options,
            handleStatusUpdate,
            downloadBlobUrl
          );
          sendResponse({ ok: true });
        }
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }

  if (message?.type === 'CANCEL_ARCHIVE') {
    if (hasOffscreen) {
      chrome.runtime.sendMessage({ type: 'CANCEL_ARCHIVE' }).catch(() => {});
    } else {
      import('./archive-runner.js').then((runner) => runner.cancelArchiveJob()).catch(() => {});
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message?.type === 'ARCHIVE_STATUS') {
    handleStatusUpdate(message);
    return false;
  }

  if (message?.type === 'DOWNLOAD_BLOB_URL') {
    downloadBlobUrl(message.url, message.filename).then(sendResponse);
    return true;
  }
});
