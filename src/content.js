// Content script injected on https://d2l.msu.edu/*
// Provides DOM/Shadow-DOM fallback for discovering courses when on /d2l/home.

function collectLinksDeep(root, out = []) {
  if (!root) return out;
  const links = root.querySelectorAll ? root.querySelectorAll('a[href]') : [];
  for (const a of links) {
    out.push({
      href: a.getAttribute('href') || '',
      text: (a.textContent || '').trim(),
    });
  }
  const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
  for (const el of all) {
    if (el.shadowRoot) {
      collectLinksDeep(el.shadowRoot, out);
    }
  }
  return out;
}

function extractCoursesFromDom() {
  const links = collectLinksDeep(document);
  const byId = new Map();

  for (const { href, text } of links) {
    const match = href.match(/\/d2l\/home\/(\d+)/);
    if (!match) continue;
    const id = Number(match[1]);
    if (!id || id === 6606) continue; // 6606 is typically the root org
    const cleanName = text.replace(/\s+/g, ' ').trim();
    if (!byId.has(id) && cleanName) {
      byId.set(id, {
        id,
        name: cleanName,
        code: '',
        source: 'dom',
      });
    }
  }

  return Array.from(byId.values());
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'SCRAPE_DOM_COURSES') {
    try {
      const courses = extractCoursesFromDom();
      sendResponse({ ok: true, courses });
    } catch (err) {
      sendResponse({ ok: false, error: String(err) });
    }
    return false;
  }
});
