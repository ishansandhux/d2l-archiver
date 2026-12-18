import { ZipBuilder } from './zip.js';
import { D2LClient, AuthError, archiveCourses } from './d2l-api.js';

let currentAbort = null;
let isRunning = false;

export function isArchiveRunning() {
  return isRunning;
}

export function cancelArchiveJob() {
  currentAbort?.abort();
}

export async function runArchiveJob(courses, options, onStatus, onDownloadBlob) {
  if (isRunning) {
    throw new Error('Archive already in progress');
  }

  isRunning = true;
  currentAbort = new AbortController();
  const client = new D2LClient();

  onStatus({
    running: true,
    percent: 1,
    message: 'Starting archive in background...',
    error: null,
    authError: null,
  });

  try {
    const zip = new ZipBuilder();
    const { blob } = await archiveCourses({
      client,
      zip,
      courses,
      options,
      signal: currentAbort.signal,
      onProgress: ({ message, percent }) => {
        onStatus({
          running: true,
          percent,
          message,
          error: null,
          authError: null,
        });
      },
    });

    const dateStr = new Date().toISOString().slice(0, 10);
    const filename = courses.length === 1
      ? `D2L-${courses[0].code || courses[0].id}-${dateStr}.zip`.replace(/[^a-zA-Z0-9._-]/g, '_')
      : `D2L-Archive-${dateStr}.zip`;

    const blobUrl = URL.createObjectURL(blob);
    await onDownloadBlob(blobUrl, filename);
    setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);

    onStatus({
      running: false,
      percent: 100,
      message: `Downloaded ${filename} (${(blob.size / 1048576).toFixed(1)} MB)`,
      error: null,
      authError: null,
    });
  } catch (err) {
    if (err instanceof AuthError) {
      onStatus({
        running: false,
        percent: 0,
        message: '',
        error: err.message,
        authError: err.message,
      });
    } else if (err?.message === 'Cancelled by user') {
      onStatus({
        running: false,
        percent: 0,
        message: 'Archive cancelled.',
        error: null,
        authError: null,
      });
    } else {
      onStatus({
        running: false,
        percent: 0,
        message: `Error: ${err?.message || err}`,
        error: err?.message || String(err),
        authError: null,
      });
    }
  } finally {
    isRunning = false;
    currentAbort = null;
  }
}
