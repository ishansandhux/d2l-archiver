# D2L Course & Assignment Archiver (Unofficial)

[![GitHub Downloads](https://img.shields.io/github/downloads/ishansandhux/d2l-archiver/total?style=flat-square&color=18453b)](https://github.com/ishansandhux/d2l-archiver/releases)
[![Latest Release](https://img.shields.io/github/v/release/ishansandhux/d2l-archiver?style=flat-square&color=18453b)](https://github.com/ishansandhux/d2l-archiver/releases/latest)

An open-source, browser-only extension for **Chrome** and **Firefox** that lets you archive your D2L Brightspace (`d2l.msu.edu`) courses, assignment instructions, your submissions, instructor feedback, course content files, announcements, and linked Google Docs/Slides/Sheets/Drive PDFs into a single offline `.zip` with a searchable `index.html`.

> **Disclaimer:** This is an unofficial, student-made open-source project and is **not affiliated with or endorsed by Michigan State University**. It runs 100% locally in your browser using your own active session—no servers, no analytics, and no credentials are stored or transmitted. Please only archive your own coursework for personal use.

> [!NOTE]
> **AI Disclaimer:** This project was created with **Google Antigravity** using the **Gemini Hydrogen** model.

## Features

- **Background Archiving:** Keeps running even if you close or minimize the popup (shows `%` progress on the extension icon).
- **Assignments & Prompts:** Saves `instructions.md`, `instructions.html`, `metadata.json`, and instructor attachments.
- **My Submissions & Feedback:** Downloads your submitted files, scores, comments, and `feedback.md`.
- **Course Content & Files:** Walks course modules for PDFs, slides, docs, and external links.
- **Google Drive & Figma Link Crawler:** Finds Google Docs, Slides, Sheets, and Drive links across assignments/modules/announcements and exports them as PDFs into `external-pdfs/`. Catalogs Figma links (and optionally exports Figma pages as PDFs if you supply a personal Figma API token).
- **Offline Viewer:** Generates a searchable `index.html` inside the `.zip`.

---

## Installation

Download the latest **`d2l-archiver-chrome.zip`** or **`d2l-archiver-firefox.zip`** from the **Releases** page on GitHub (or build locally with `python3 scripts/build.py`).

### Chrome / Edge / Brave
1. Unzip `d2l-archiver-chrome.zip` (or clone this repo).
2. Open `chrome://extensions` and enable **Developer mode** (top right).
3. Click **Load unpacked** and select the unzipped folder.
4. Sign into `https://d2l.msu.edu/d2l/home` and click the extension icon.

### Firefox (121+)
- **Option A — Temporary Load (from zip/folder):**
  1. Unzip `d2l-archiver-firefox.zip`.
  2. Open `about:debugging#/runtime/this-firefox`.
  3. Click **Load Temporary Add-on...** and select `manifest.json` inside the unzipped folder.
- **Option B — Permanent Install (Firefox Add-ons / AMO):**
  If published to [addons.mozilla.org](https://addons.mozilla.org), students can install it in one click directly from the Firefox Add-ons listing (upload `dist/d2l-archiver-firefox.zip` to AMO Developer Hub to get a signed `.xpi`).

## Building Packages Locally

```bash
python3 scripts/build.py
```

Outputs `dist/d2l-archiver-chrome.zip` and `dist/d2l-archiver-firefox.zip`.
