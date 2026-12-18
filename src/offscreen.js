import { runArchiveJob, cancelArchiveJob, isArchiveRunning } from './archive-runner.js';

function emitStatus(payload) {
  chrome.runtime.sendMessage({ type: 'ARCHIVE_STATUS', ...payload }).catch(() => {});
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'RUN_ARCHIVE') {
    if (isArchiveRunning()) {
      sendResponse({ ok: false, error: 'Archive already in progress' });
      return false;
    }
    runArchiveJob(
      message.courses,
      message.options,
      emitStatus,
      (blobUrl, filename) =>
        chrome.runtime.sendMessage({
          type: 'DOWNLOAD_BLOB_URL',
          url: blobUrl,
          filename,
        })
    );
    sendResponse({ ok: true });
    return false;
  }

  if (message?.type === 'CANCEL_ARCHIVE') {
    cancelArchiveJob();
    sendResponse({ ok: true });
    return false;
  }
});
