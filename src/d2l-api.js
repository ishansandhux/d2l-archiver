// D2L Brightspace API & HTML fallback scraper for https://d2l.msu.edu

import {
  extractUrlsFromHtml,
  extractUrlsFromText,
  classifyExternalLink,
  downloadGoogleLinkAsPdf,
  exportFigmaAsPdfs,
} from './external-links.js';

export const D2L_ORIGIN = 'https://d2l.msu.edu';

export class AuthError extends Error {
  constructor(message = 'Not signed in to d2l.msu.edu') {
    super(message);
    this.name = 'AuthError';
  }
}

export function sanitizeFilename(name, fallback = 'untitled') {
  const cleaned = String(name || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\.+$/, '');
  return (cleaned || fallback).slice(0, 120);
}

export function htmlToMarkdown(html) {
  if (!html) return '';
  const doc = new DOMParser().parseFromString(html, 'text/html');

  function walk(node) {
    if (node.nodeType === Node.TEXT_NODE) {
      return node.textContent;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return '';

    const tag = node.tagName.toLowerCase();
    if (tag === 'script' || tag === 'style') return '';
    if (tag === 'br') return '\n';
    if (tag === 'hr') return '\n---\n';

    const children = Array.from(node.childNodes).map(walk).join('');

    switch (tag) {
      case 'h1': return `\n# ${children.trim()}\n\n`;
      case 'h2': return `\n## ${children.trim()}\n\n`;
      case 'h3': return `\n### ${children.trim()}\n\n`;
      case 'h4': return `\n#### ${children.trim()}\n\n`;
      case 'p': return `\n${children.trim()}\n\n`;
      case 'strong':
      case 'b': return `**${children.trim()}**`;
      case 'em':
      case 'i': return `*${children.trim()}*`;
      case 'code': return `\`${children}\``;
      case 'pre': return `\n\`\`\`\n${children.trim()}\n\`\`\`\n\n`;
      case 'a': {
        const href = node.getAttribute('href') || '';
        const text = children.trim() || href;
        if (!href) return text;
        const abs = href.startsWith('/') ? `${D2L_ORIGIN}${href}` : href;
        return `[${text}](${abs})`;
      }
      case 'li': return `- ${children.trim()}\n`;
      case 'ul':
      case 'ol': return `\n${children}\n`;
      case 'blockquote':
        return `\n${children.trim().split('\n').map((l) => `> ${l}`).join('\n')}\n\n`;
      default:
        return children;
    }
  }

  return walk(doc.body)
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export class D2LClient {
  constructor() {
    this.lpVersion = '1.43';
    this.leVersion = '1.67';
    this.versionsDetected = false;
  }

  async _fetch(pathOrUrl, options = {}) {
    const url = pathOrUrl.startsWith('http')
      ? pathOrUrl
      : `${D2L_ORIGIN}${pathOrUrl.startsWith('/') ? '' : '/'}${pathOrUrl}`;

    const res = await fetch(url, {
      credentials: 'include',
      redirect: 'follow',
      ...options,
    });

    // Detect SSO redirect (e.g. auth.msu.edu or login page)
    if (res.url && !res.url.startsWith(D2L_ORIGIN)) {
      throw new AuthError('Redirected to MSU login. Please sign in to d2l.msu.edu first.');
    }
    if (res.status === 401) {
      throw new AuthError('Session expired or not signed in to d2l.msu.edu.');
    }
    if (res.url && /\/d2l\/login/i.test(res.url)) {
      throw new AuthError('Please sign in to d2l.msu.edu first.');
    }

    return res;
  }

  async fetchJson(path) {
    const res = await this._fetch(path, {
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status} for ${path}`);
      err.status = res.status;
      throw err;
    }
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('json')) {
      throw new AuthError('Received HTML instead of JSON (likely not signed in).');
    }
    return res.json();
  }

  async fetchBytes(pathOrUrl, maxBytes = 25 * 1024 * 1024) {
    const res = await this._fetch(pathOrUrl);
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status} for ${pathOrUrl}`);
      err.status = res.status;
      throw err;
    }
    const contentLength = Number(res.headers.get('content-length') || 0);
    if (maxBytes && contentLength > maxBytes) {
      return { skipped: true, reason: `Exceeds size limit (${Math.round(contentLength / 1048576)} MB)`, size: contentLength };
    }
    const buf = await res.arrayBuffer();
    if (maxBytes && buf.byteLength > maxBytes) {
      return { skipped: true, reason: `Exceeds size limit (${Math.round(buf.byteLength / 1048576)} MB)`, size: buf.byteLength };
    }
    const ct = res.headers.get('content-type') || '';
    const disposition = res.headers.get('content-disposition') || '';
    return {
      skipped: false,
      bytes: new Uint8Array(buf),
      contentType: ct,
      disposition,
      finalUrl: res.url,
    };
  }

  async detectVersions() {
    if (this.versionsDetected) return;
    try {
      const versions = await this.fetchJson('/d2l/api/versions/');
      if (Array.isArray(versions)) {
        const lp = versions.find((v) => v.ProductCode === 'lp');
        const le = versions.find((v) => v.ProductCode === 'le');
        if (lp?.LatestVersion) this.lpVersion = lp.LatestVersion;
        if (le?.LatestVersion) this.leVersion = le.LatestVersion;
      }
      this.versionsDetected = true;
    } catch (err) {
      if (err instanceof AuthError) throw err;
      // Keep safe defaults
      this.versionsDetected = true;
    }
  }

  async whoAmI() {
    await this.detectVersions();
    return this.fetchJson(`/d2l/api/lp/${this.lpVersion}/users/whoami`);
  }

  async fetchCourses() {
    await this.detectVersions();
    const courses = [];
    let bookmark = '';
    let pages = 0;

    while (pages < 25) {
      pages++;
      const qs = bookmark ? `?bookmark=${encodeURIComponent(bookmark)}` : '';
      const data = await this.fetchJson(
        `/d2l/api/lp/${this.lpVersion}/enrollments/myenrollments/${qs}`
      );
      const items = data?.Items || [];
      for (const item of items) {
        const ou = item?.OrgUnit;
        if (!ou?.Id) continue;
        const typeCode = ou?.Type?.Code || '';
        if (typeCode && typeCode !== 'Course Offering') continue;
        courses.push({
          id: ou.Id,
          name: ou.Name || `Course ${ou.Id}`,
          code: ou.Code || '',
          isActive: item?.Access?.IsActive ?? true,
          pinned: item?.PinDate != null,
          startDate: item?.Access?.StartDate || null,
          endDate: item?.Access?.EndDate || null,
        });
      }
      if (!data?.PagingInfo?.HasMoreItems || !data?.PagingInfo?.Bookmark) {
        break;
      }
      bookmark = data.PagingInfo.Bookmark;
    }

    // Sort: pinned first, then active, then name
    courses.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    return courses;
  }

  async fetchAssignments(orgUnitId) {
    await this.detectVersions();
    try {
      const folders = await this.fetchJson(
        `/d2l/api/le/${this.leVersion}/${orgUnitId}/dropbox/folders/`
      );
      return Array.isArray(folders) ? folders : [];
    } catch (err) {
      if (err instanceof AuthError) throw err;
      // Fallback: HTML scrape of dropbox folders list
      return this._fetchAssignmentsHtmlFallback(orgUnitId);
    }
  }

  async _fetchAssignmentsHtmlFallback(orgUnitId) {
    try {
      const res = await this._fetch(
        `/d2l/lms/dropbox/user/folders_list.d2l?ou=${orgUnitId}`
      );
      if (!res.ok) return [];
      const html = await res.text();
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const links = doc.querySelectorAll('a[href*="folder_submit_files.d2l"], a[href*="db="]');
      const seen = new Set();
      const out = [];
      for (const a of links) {
        const href = a.getAttribute('href') || '';
        const m = href.match(/[?&]db=(\d+)/);
        if (!m) continue;
        const id = Number(m[1]);
        if (seen.has(id)) continue;
        seen.add(id);
        out.push({
          Id: id,
          Name: a.textContent.trim() || `Assignment ${id}`,
          CustomInstructions: { Html: '', Text: '' },
          Attachments: [],
          DueDate: null,
          _fromHtmlFallback: true,
        });
      }
      return out;
    } catch {
      return [];
    }
  }

  async fetchMySubmissions(orgUnitId, folderId) {
    try {
      const subs = await this.fetchJson(
        `/d2l/api/le/${this.leVersion}/${orgUnitId}/dropbox/folders/${folderId}/submissions/mysubmissions/`
      );
      return Array.isArray(subs) ? subs : [];
    } catch (err) {
      if (err instanceof AuthError) throw err;
      return [];
    }
  }

  async fetchContentToc(orgUnitId) {
    await this.detectVersions();
    try {
      return await this.fetchJson(
        `/d2l/api/le/${this.leVersion}/${orgUnitId}/content/toc?ignoreModuleDateRestrictions=true`
      );
    } catch (err) {
      if (err instanceof AuthError) throw err;
      return null;
    }
  }

  async fetchAnnouncements(orgUnitId) {
    await this.detectVersions();
    try {
      const news = await this.fetchJson(
        `/d2l/api/le/${this.leVersion}/${orgUnitId}/news/`
      );
      return Array.isArray(news) ? news : [];
    } catch (err) {
      if (err instanceof AuthError) throw err;
      return [];
    }
  }
}

export async function archiveCourses({
  client,
  zip,
  courses,
  options,
  onProgress,
  signal,
}) {
  const {
    includeAssignments = true,
    includeSubmissions = true,
    includeContent = true,
    includeAnnouncements = true,
    includeExternalLinks = true,
    figmaToken = '',
    maxFileSizeMb = 25,
  } = options;

  const maxBytes = maxFileSizeMb > 0 ? maxFileSizeMb * 1024 * 1024 : 0;

  const manifest = {
    generatedAt: new Date().toISOString(),
    source: D2L_ORIGIN,
    courses: [],
  };

  const log = (msg, pct) => onProgress?.({ message: msg, percent: pct });

  for (let cIdx = 0; cIdx < courses.length; cIdx++) {
    if (signal?.aborted) throw new Error('Cancelled by user');

    const course = courses[cIdx];
    const basePct = Math.round((cIdx / courses.length) * 100);
    const courseLabel = course.code
      ? `${course.code} - ${course.name}`
      : course.name;
    const courseDir = sanitizeFilename(courseLabel, `Course_${course.id}`);

    const courseRecord = {
      id: course.id,
      name: course.name,
      code: course.code,
      folder: courseDir,
      assignments: [],
      contentFilesCount: 0,
      announcementsCount: 0,
      externalPdfsCount: 0,
      skippedFiles: [],
    };

    const discoveredLinks = new Map();
    const recordLinks = (urls, source) => {
      if (!includeExternalLinks) return;
      for (const u of urls) {
        const info = classifyExternalLink(u);
        if (!info) continue;
        const key = `${info.kind}:${info.id}`;
        if (!discoveredLinks.has(key)) {
          discoveredLinks.set(key, { ...info, source });
        }
      }
    };

    log(`[${cIdx + 1}/${courses.length}] ${course.name}: fetching overview...`, basePct);

    // 1. Assignments & Submissions
    if (includeAssignments) {
      log(`[${cIdx + 1}/${courses.length}] ${course.name}: fetching assignments...`, basePct + 2);
      const folders = await client.fetchAssignments(course.id);

      for (let fIdx = 0; fIdx < folders.length; fIdx++) {
        if (signal?.aborted) throw new Error('Cancelled by user');
        const folder = folders[fIdx];
        const assignName = sanitizeFilename(folder.Name, `Assignment_${folder.Id}`);
        const assignDir = `${courseDir}/assignments/${assignName}`;

        const instrHtml = folder.CustomInstructions?.Html || '';
        const instrText = folder.CustomInstructions?.Text || '';
        const instrMd = instrHtml ? htmlToMarkdown(instrHtml) : instrText;
        recordLinks(extractUrlsFromHtml(instrHtml), `Assignment: ${folder.Name || assignName}`);
        recordLinks(extractUrlsFromText(instrText), `Assignment: ${folder.Name || assignName}`);

        const mdHeader = [
          `# ${folder.Name || assignName}`,
          '',
          `- **Course:** ${course.name}`,
          folder.DueDate ? `- **Due Date:** ${folder.DueDate}` : null,
          folder.Availability?.StartDate ? `- **Start Date:** ${folder.Availability.StartDate}` : null,
          folder.Availability?.EndDate ? `- **End Date:** ${folder.Availability.EndDate}` : null,
          folder.Assessment?.ScoreDenominator != null
            ? `- **Points:** ${folder.Assessment.ScoreDenominator}`
            : null,
          '',
          '## Instructions',
          '',
          instrMd || '_No instructions provided._',
        ]
          .filter((x) => x !== null)
          .join('\n');

        await zip.addFile(`${assignDir}/instructions.md`, mdHeader);
        if (instrHtml) {
          await zip.addFile(
            `${assignDir}/instructions.html`,
            `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(folder.Name || assignName)}</title></head><body><h1>${escapeHtml(folder.Name || assignName)}</h1>${instrHtml}</body></html>`
          );
        }
        await zip.addFile(`${assignDir}/metadata.json`, JSON.stringify(folder, null, 2));

        // Instructor attachments
        const attachmentPaths = [];
        for (const att of folder.Attachments || []) {
          if (signal?.aborted) throw new Error('Cancelled by user');
          const attName = sanitizeFilename(att.FileName, `attachment_${att.FileId}`);
          const attUrl = `/d2l/api/le/${client.leVersion}/${course.id}/dropbox/folders/${folder.Id}/attachments/${att.FileId}`;
          try {
            const dl = await client.fetchBytes(attUrl, maxBytes);
            if (dl.skipped) {
              courseRecord.skippedFiles.push({ path: `${assignDir}/attachments/${attName}`, reason: dl.reason });
            } else {
              const saved = await zip.addFile(`${assignDir}/attachments/${attName}`, dl.bytes);
              attachmentPaths.push(saved);
            }
          } catch {
            courseRecord.skippedFiles.push({ path: `${assignDir}/attachments/${attName}`, reason: 'Download failed' });
          }
        }

        // My submissions & feedback
        const submissionSummaries = [];
        if (includeSubmissions) {
          const subs = await client.fetchMySubmissions(course.id, folder.Id);
          for (let sIdx = 0; sIdx < subs.length; sIdx++) {
            const sub = subs[sIdx];
            const subFiles = [];
            for (const f of sub.Files || []) {
              if (signal?.aborted) throw new Error('Cancelled by user');
              const fname = sanitizeFilename(f.FileName, `submission_${f.FileId}`);
              const subUrl = `/d2l/api/le/${client.leVersion}/${course.id}/dropbox/folders/${folder.Id}/submissions/${sub.Id}/files/${f.FileId}`;
              try {
                const dl = await client.fetchBytes(subUrl, maxBytes);
                if (dl.skipped) {
                  courseRecord.skippedFiles.push({ path: `${assignDir}/my-submission/${fname}`, reason: dl.reason });
                } else {
                  const saved = await zip.addFile(`${assignDir}/my-submission/${fname}`, dl.bytes);
                  subFiles.push(saved);
                }
              } catch {
                courseRecord.skippedFiles.push({ path: `${assignDir}/my-submission/${fname}`, reason: 'Download failed' });
              }
            }
            submissionSummaries.push({
              id: sub.Id,
              submittedAt: sub.SubmissionDate || null,
              comment: sub.Comment?.Text || htmlToMarkdown(sub.Comment?.Html || ''),
              score: sub.Feedback?.Score ?? null,
              outOf: folder.Assessment?.ScoreDenominator ?? null,
              feedback: htmlToMarkdown(sub.Feedback?.Feedback?.Html || '') || sub.Feedback?.Feedback?.Text || '',
              files: subFiles,
            });
          }

          if (submissionSummaries.length > 0) {
            const fbLines = [`# My Submissions — ${folder.Name}`, ''];
            for (const s of submissionSummaries) {
              fbLines.push(`## Submission (${s.submittedAt || 'Unknown date'})`);
              if (s.score != null) fbLines.push(`- **Score:** ${s.score}${s.outOf != null ? ` / ${s.outOf}` : ''}`);
              if (s.comment) fbLines.push(`- **My Comment:** ${s.comment}`);
              if (s.feedback) fbLines.push(`\n### Instructor Feedback\n\n${s.feedback}`);
              if (s.files.length) fbLines.push(`\n### Files\n${s.files.map((p) => `- \`${p}\``).join('\n')}`);
              fbLines.push('');
            }
            await zip.addFile(`${assignDir}/my-submission/feedback.md`, fbLines.join('\n'));
          }
        }

        courseRecord.assignments.push({
          id: folder.Id,
          name: folder.Name || assignName,
          dueDate: folder.DueDate || null,
          points: folder.Assessment?.ScoreDenominator ?? null,
          folder: assignDir,
          attachments: attachmentPaths,
          submissions: submissionSummaries,
        });
      }
    }

    // 2. Course Content (Modules & Topics)
    if (includeContent) {
      log(`[${cIdx + 1}/${courses.length}] ${course.name}: fetching course content...`, basePct + 5);
      const toc = await client.fetchContentToc(course.id);
      if (toc?.Modules?.length) {
        const linksIndex = [];

        const walkModule = async (mod, parentPath) => {
          if (signal?.aborted) throw new Error('Cancelled by user');
          const modName = sanitizeFilename(mod.Title, `Module_${mod.ModuleId}`);
          const modPath = `${parentPath}/${modName}`;

          if (mod.Description?.Html || mod.Description?.Text) {
            const desc = htmlToMarkdown(mod.Description.Html || '') || mod.Description.Text;
            if (desc) {
              await zip.addFile(`${modPath}/_module-notes.md`, `# ${mod.Title}\n\n${desc}\n`);
            }
          }

          for (const topic of mod.Topics || []) {
            if (signal?.aborted) throw new Error('Cancelled by user');
            const title = sanitizeFilename(topic.Title, `Topic_${topic.TopicId}`);
            const url = topic.Url || '';

            if (topic.TypeIdentifier === 'Link' || (url.startsWith('http') && !url.startsWith(D2L_ORIGIN))) {
              linksIndex.push(`- **${mod.Title}** / [${topic.Title}](${url})`);
              recordLinks([url], `Module: ${mod.Title} / ${topic.Title}`);
              continue;
            }

            if (url) {
              try {
                const fileUrl = url.startsWith('http') ? url : `${D2L_ORIGIN}${url.startsWith('/') ? '' : '/'}${url}`;
                const dl = await client.fetchBytes(fileUrl, maxBytes);
                if (dl.skipped) {
                  courseRecord.skippedFiles.push({ path: `${modPath}/${title}`, reason: dl.reason });
                } else {
                  const ext = inferExtension(url, dl.disposition, dl.contentType);
                  const fileName = title.toLowerCase().endsWith(ext) || !ext ? title : `${title}${ext}`;
                  await zip.addFile(`${modPath}/${fileName}`, dl.bytes);
                  courseRecord.contentFilesCount++;
                  if (ext === '.html' || ext === '.htm' || (dl.contentType || '').includes('html')) {
                    const htmlText = new TextDecoder().decode(dl.bytes);
                    recordLinks(extractUrlsFromHtml(htmlText), `Content: ${mod.Title} / ${topic.Title}`);
                  }
                }
              } catch {
                courseRecord.skippedFiles.push({ path: `${modPath}/${title}`, reason: 'Download failed' });
              }
            }
          }

          for (const subMod of mod.Modules || []) {
            await walkModule(subMod, modPath);
          }
        };

        for (const mod of toc.Modules) {
          await walkModule(mod, `${courseDir}/content`);
        }

        if (linksIndex.length) {
          await zip.addFile(
            `${courseDir}/content/_external-links.md`,
            `# External Links — ${course.name}\n\n${linksIndex.join('\n')}\n`
          );
        }
      }
    }

    // 3. Announcements
    if (includeAnnouncements) {
      const news = await client.fetchAnnouncements(course.id);
      if (news.length) {
        courseRecord.announcementsCount = news.length;
        const lines = [`# Announcements — ${course.name}`, ''];
        for (const item of news) {
          lines.push(`## ${item.Title || 'Announcement'}`);
          if (item.StartDate) lines.push(`*Posted: ${item.StartDate}*`);
          lines.push('');
          lines.push(htmlToMarkdown(item.Body?.Html || '') || item.Body?.Text || '');
          lines.push('\n---\n');
          recordLinks(extractUrlsFromHtml(item.Body?.Html || ''), `Announcement: ${item.Title || 'Announcement'}`);
          recordLinks(extractUrlsFromText(item.Body?.Text || ''), `Announcement: ${item.Title || 'Announcement'}`);
        }
        await zip.addFile(`${courseDir}/announcements.md`, lines.join('\n'));
      }
    }

    // 4. External Google Drive / Docs / Slides / Sheets & Figma Links
    if (includeExternalLinks && discoveredLinks.size > 0) {
      const extEntries = Array.from(discoveredLinks.values());
      log(`[${cIdx + 1}/${courses.length}] ${course.name}: exporting ${extEntries.length} Drive/Figma links...`, basePct + 8);
      const reportLines = [`# External Google Drive & Figma Links — ${course.name}`, ''];

      for (const item of extEntries) {
        if (signal?.aborted) throw new Error('Cancelled by user');

        if (item.kind === 'figma') {
          try {
            const res = await exportFigmaAsPdfs(item, figmaToken, maxBytes);
            if (res.ok) {
              for (const f of res.files) {
                const saved = await zip.addFile(`${courseDir}/external-pdfs/figma/${f.filename}`, f.bytes);
                courseRecord.externalPdfsCount++;
                reportLines.push(`- **[Figma PDF]** [${item.name || item.id}](${item.url}) → \`${saved}\` *(from ${item.source})*`);
              }
            } else {
              reportLines.push(`- **[Figma]** [${item.name || item.id}](${item.url}) — *${res.reason}* *(from ${item.source})*`);
            }
          } catch (err) {
            reportLines.push(`- **[Figma]** [${item.name || item.id}](${item.url}) — *Error: ${err.message}* *(from ${item.source})*`);
          }
        } else {
          try {
            const res = await downloadGoogleLinkAsPdf(item, maxBytes);
            if (res.ok) {
              const saved = await zip.addFile(`${courseDir}/external-pdfs/${res.filename}`, res.bytes);
              courseRecord.externalPdfsCount++;
              reportLines.push(`- **[${item.kind}]** ${item.url} → \`${saved}\` *(from ${item.source})*`);
            } else {
              reportLines.push(`- **[${item.kind}]** ${item.url} — *${res.reason}* *(from ${item.source})*`);
            }
          } catch (err) {
            reportLines.push(`- **[${item.kind}]** ${item.url} — *Error: ${err.message}* *(from ${item.source})*`);
          }
        }
      }

      await zip.addFile(`${courseDir}/external-links.md`, reportLines.join('\n'));
    }

    if (courseRecord.skippedFiles.length) {
      const skippedMd = [
        `# Skipped Files — ${course.name}`,
        '',
        ...courseRecord.skippedFiles.map((s) => `- \`${s.path}\`: ${s.reason}`),
      ].join('\n');
      await zip.addFile(`${courseDir}/_skipped-files.md`, skippedMd);
    }

    manifest.courses.push(courseRecord);
    log(
      `[${cIdx + 1}/${courses.length}] Finished ${course.name}`,
      Math.round(((cIdx + 1) / courses.length) * 95)
    );
  }

  await zip.addFile('manifest.json', JSON.stringify(manifest, null, 2));
  await zip.addFile('index.html', buildOfflineIndexHtml(manifest));
  log('Compressing ZIP archive...', 98);

  const blob = zip.buildBlob();
  log('Archive ready!', 100);
  return { blob, manifest };
}

function inferExtension(url, disposition, contentType) {
  const dispMatch = disposition.match(/filename\*?=(?:UTF-8'')?"?([^";\n]+)"?/i);
  if (dispMatch) {
    const extMatch = dispMatch[1].match(/(\.[a-zA-Z0-9]{1,8})$/);
    if (extMatch) return extMatch[1];
  }
  const cleanUrl = url.split('?')[0].split('#')[0];
  const urlExt = cleanUrl.match(/(\.[a-zA-Z0-9]{1,8})$/);
  if (urlExt) return urlExt[1];

  const ct = (contentType || '').toLowerCase();
  if (ct.includes('pdf')) return '.pdf';
  if (ct.includes('html')) return '.html';
  if (ct.includes('plain')) return '.txt';
  if (ct.includes('wordprocessingml')) return '.docx';
  if (ct.includes('presentationml')) return '.pptx';
  if (ct.includes('spreadsheetml')) return '.xlsx';
  if (ct.includes('png')) return '.png';
  if (ct.includes('jpeg')) return '.jpg';
  return '';
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildOfflineIndexHtml(manifest) {
  const safeJson = JSON.stringify(manifest).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>MSU D2L Archive — ${escapeHtml(manifest.generatedAt.slice(0, 10))}</title>
  <style>
    :root { --msu: #18453b; --msu-light: #e8f1ee; --bg: #f6f8f7; --card: #fff; --text: #1a202c; --muted: #64748b; --border: #e2e8f0; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); }
    header { background: var(--msu); color: #fff; padding: 20px 28px; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 12px; }
    header h1 { margin: 0; font-size: 20px; }
    header .meta { font-size: 13px; opacity: 0.85; }
    main { max-width: 1080px; margin: 24px auto; padding: 0 20px 48px; }
    .search { width: 100%; padding: 11px 14px; border: 1px solid var(--border); border-radius: 8px; font-size: 15px; margin-bottom: 20px; background: #fff; }
    .course { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 18px 20px; margin-bottom: 18px; }
    .course-head { display: flex; justify-content: space-between; align-items: baseline; flex-wrap: wrap; gap: 8px; border-bottom: 1px solid var(--border); padding-bottom: 10px; margin-bottom: 12px; }
    .course-head h2 { margin: 0; font-size: 17px; color: var(--msu); }
    .pill { font-size: 12px; background: var(--msu-light); color: var(--msu); padding: 3px 9px; border-radius: 999px; font-weight: 600; }
    table { width: 100%; border-collapse: collapse; font-size: 14px; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); }
    th { color: var(--muted); font-weight: 600; font-size: 12px; text-transform: uppercase; letter-spacing: 0.03em; }
    a { color: var(--msu); text-decoration: none; font-weight: 500; }
    a:hover { text-decoration: underline; }
    .empty { color: var(--muted); font-style: italic; font-size: 14px; }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>MSU D2L Course & Assignment Archive</h1>
      <div class="meta">Exported ${escapeHtml(manifest.generatedAt)}</div>
    </div>
  </header>
  <main>
    <input id="q" class="search" type="search" placeholder="Filter courses or assignments..." />
    <div id="root"></div>
  </main>
  <script>
    const DATA = ${safeJson};
    const root = document.getElementById('root');
    const qInput = document.getElementById('q');

    function esc(s) {
      return String(s || '').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
    }

    function render(filter = '') {
      const q = filter.trim().toLowerCase();
      root.innerHTML = '';
      for (const c of DATA.courses) {
        const courseMatch = !q || c.name.toLowerCase().includes(q) || (c.code || '').toLowerCase().includes(q);
        const assigns = (c.assignments || []).filter(a => courseMatch || a.name.toLowerCase().includes(q));
        if (!courseMatch && assigns.length === 0) continue;

        const el = document.createElement('section');
        el.className = 'course';
        el.innerHTML = \`
          <div class="course-head">
            <h2>\${esc(c.name)} \${c.code ? '<small style="color:#64748b;font-weight:400">(' + esc(c.code) + ')</small>' : ''}</h2>
            <div>
              <span class="pill">\${c.assignments.length} assignments</span>
              <span class="pill">\${c.contentFilesCount} content files</span>
            </div>
          </div>
          \${assigns.length ? \`
            <table>
              <thead><tr><th>Assignment</th><th>Due Date</th><th>Points / Score</th><th>Files</th></tr></thead>
              <tbody>
                \${assigns.map(a => {
                  const lastSub = a.submissions?.[a.submissions.length - 1];
                  const scoreStr = lastSub?.score != null ? \`\${lastSub.score} / \${a.points ?? '?'}\` : (a.points != null ? \`— / \${a.points}\` : '—');
                  return \`<tr>
                    <td><strong>\${esc(a.name)}</strong></td>
                    <td>\${a.dueDate ? esc(a.dueDate.slice(0, 10)) : '—'}</td>
                    <td>\${esc(scoreStr)}</td>
                    <td>
                      <a href="\${encodeURI(a.folder + '/instructions.md')}">instructions.md</a>
                      \${a.submissions?.length ? ' · <a href="' + encodeURI(a.folder + '/my-submission/feedback.md') + '">my submission</a>' : ''}
                    </td>
                  </tr>\`;
                }).join('')}
              </tbody>
            </table>
          \` : '<p class="empty">No assignments archived for this course.</p>'}
        \`;
        root.appendChild(el);
      }
    }

    qInput.addEventListener('input', () => render(qInput.value));
    render();
  </script>
</body>
</html>`;
}
