// Crawler and PDF exporter for Google Drive/Docs/Slides/Sheets and Figma links

import { sanitizeFilename } from './d2l-api.js';

const URL_REGEX = /https?:\/\/[^\s"'<>()]+/gi;

export function extractUrlsFromText(text) {
  if (!text) return [];
  const matches = String(text).match(URL_REGEX) || [];
  return matches.map((u) => u.replace(/[.,;:!?]+$/, ''));
}

export function extractUrlsFromHtml(html) {
  if (!html) return [];
  const out = new Set(extractUrlsFromText(html));
  try {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    for (const el of doc.querySelectorAll('a[href], iframe[src]')) {
      const val = el.getAttribute('href') || el.getAttribute('src');
      if (val && /^https?:\/\//i.test(val)) {
        out.add(val);
      }
    }
  } catch {
    // Ignore parse errors
  }
  return Array.from(out);
}

export function classifyExternalLink(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }

  const host = url.hostname.toLowerCase();
  const path = url.pathname;

  // Google Docs
  if (host === 'docs.google.com') {
    const docMatch = path.match(/\/document\/d\/([a-zA-Z0-9_-]+)/);
    if (docMatch) {
      return {
        kind: 'google-doc',
        id: docMatch[1],
        url: rawUrl,
        exportUrl: `https://docs.google.com/document/d/${docMatch[1]}/export?format=pdf`,
        ext: '.pdf',
      };
    }
    const slideMatch = path.match(/\/presentation\/d\/([a-zA-Z0-9_-]+)/);
    if (slideMatch) {
      return {
        kind: 'google-slides',
        id: slideMatch[1],
        url: rawUrl,
        exportUrl: `https://docs.google.com/presentation/d/${slideMatch[1]}/export/pdf`,
        ext: '.pdf',
      };
    }
    const sheetMatch = path.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/);
    if (sheetMatch) {
      return {
        kind: 'google-sheet',
        id: sheetMatch[1],
        url: rawUrl,
        exportUrl: `https://docs.google.com/spreadsheets/d/${sheetMatch[1]}/export?format=pdf`,
        ext: '.pdf',
      };
    }
  }

  // Google Drive
  if (host === 'drive.google.com') {
    const folderMatch = path.match(/\/drive\/(?:u\/\d+\/)?folders\/([a-zA-Z0-9_-]+)/);
    if (folderMatch) {
      return {
        kind: 'google-drive-folder',
        id: folderMatch[1],
        url: rawUrl,
        exportUrl: null,
      };
    }
    const fileMatch = path.match(/\/file\/d\/([a-zA-Z0-9_-]+)/);
    const idParam = url.searchParams.get('id');
    const fileId = fileMatch?.[1] || idParam;
    if (fileId) {
      return {
        kind: 'google-drive-file',
        id: fileId,
        url: rawUrl,
        exportUrl: `https://drive.google.com/uc?export=download&id=${fileId}`,
        ext: '',
      };
    }
  }

  // Figma
  if (host === 'figma.com' || host === 'www.figma.com') {
    const figMatch = path.match(/\/(file|design|proto|slides|board)\/([a-zA-Z0-9]+)/);
    if (figMatch) {
      const slug = path.split('/')[3] || figMatch[2];
      return {
        kind: 'figma',
        subType: figMatch[1],
        id: figMatch[2],
        name: decodeURIComponent(slug).replace(/[-_]+/g, ' '),
        url: rawUrl,
      };
    }
  }

  return null;
}

function isPdfBytes(bytes) {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x25 && // %
    bytes[1] === 0x50 && // P
    bytes[2] === 0x44 && // D
    bytes[3] === 0x46    // F
  );
}

function parseFilenameFromDisposition(disposition) {
  if (!disposition) return '';
  const m = disposition.match(/filename\*?=(?:UTF-8'')?"?([^";\n]+)"?/i);
  return m ? decodeURIComponent(m[1]).trim() : '';
}

export async function downloadGoogleLinkAsPdf(item, maxBytes = 25 * 1024 * 1024) {
  if (!item.exportUrl) {
    return { ok: false, reason: 'Folder links cannot be exported as a single PDF' };
  }

  const res = await fetch(item.exportUrl, {
    credentials: 'include',
    redirect: 'follow',
  });

  if (!res.ok) {
    return { ok: false, reason: `HTTP ${res.status} (may require Google sign-in or permission)` };
  }

  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('text/html')) {
    return { ok: false, reason: 'Returned HTML login/preview page instead of file (check Google permissions)' };
  }

  const len = Number(res.headers.get('content-length') || 0);
  if (maxBytes && len > maxBytes) {
    return { ok: false, reason: `Exceeds size limit (${Math.round(len / 1048576)} MB)` };
  }

  const buf = await res.arrayBuffer();
  if (maxBytes && buf.byteLength > maxBytes) {
    return { ok: false, reason: `Exceeds size limit (${Math.round(buf.byteLength / 1048576)} MB)` };
  }

  const bytes = new Uint8Array(buf);
  const dispName = parseFilenameFromDisposition(res.headers.get('content-disposition'));

  let ext = item.ext || '';
  if (!ext) {
    if (isPdfBytes(bytes) || ct.includes('pdf')) ext = '.pdf';
    else if (dispName && dispName.includes('.')) ext = '';
    else if (ct.includes('png')) ext = '.png';
    else if (ct.includes('jpeg')) ext = '.jpg';
  }

  const baseName = dispName
    ? sanitizeFilename(dispName)
    : sanitizeFilename(`${item.kind}_${item.id}${ext}`);

  const filename = ext && !baseName.toLowerCase().endsWith(ext)
    ? `${baseName}${ext}`
    : baseName;

  return { ok: true, bytes, filename };
}

export async function exportFigmaAsPdfs(item, figmaToken, maxBytes = 25 * 1024 * 1024) {
  if (!figmaToken) {
    return {
      ok: false,
      reason: 'No Figma API token provided (link saved in external-links.md)',
    };
  }

  const headers = { 'X-Figma-Token': figmaToken.trim() };

  const fileRes = await fetch(`https://api.figma.com/v1/files/${item.id}?depth=1`, { headers });
  if (!fileRes.ok) {
    return { ok: false, reason: `Figma API HTTP ${fileRes.status}` };
  }
  const fileJson = await fileRes.json();
  const fileTitle = sanitizeFilename(fileJson.name || item.name || item.id);
  const pages = fileJson.document?.children || [];
  if (!pages.length) {
    return { ok: false, reason: 'No exportable pages found in Figma file' };
  }

  const ids = pages.map((p) => p.id).join(',');
  const imgRes = await fetch(
    `https://api.figma.com/v1/images/${item.id}?ids=${encodeURIComponent(ids)}&format=pdf`,
    { headers }
  );
  if (!imgRes.ok) {
    return { ok: false, reason: `Figma PDF render HTTP ${imgRes.status}` };
  }
  const imgJson = await imgRes.json();
  const images = imgJson.images || {};

  const files = [];
  for (const page of pages) {
    const pdfUrl = images[page.id];
    if (!pdfUrl) continue;
    const pdfRes = await fetch(pdfUrl);
    if (!pdfRes.ok) continue;
    const buf = await pdfRes.arrayBuffer();
    if (maxBytes && buf.byteLength > maxBytes) continue;
    const pageName = sanitizeFilename(page.name || page.id);
    files.push({
      filename: `${fileTitle} - ${pageName}.pdf`,
      bytes: new Uint8Array(buf),
    });
  }

  if (!files.length) {
    return { ok: false, reason: 'Figma returned no PDF URLs for pages' };
  }
  return { ok: true, files };
}
