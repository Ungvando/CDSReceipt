"use strict";
// Starts Chromium with the extension loaded, for the real-browser tests.
// Returns null (the tests then skip) if playwright-core or a browser is missing.
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const http = require("node:http");

const ROOT = path.join(__dirname, "..");

// Branded Chrome no longer accepts --load-extension, so look for a Chromium
// installed by `npx playwright-core install chromium`.
function findChromium() {
  if (process.env.CHROMIUM) return process.env.CHROMIUM;
  const base = path.join(os.homedir(), "AppData", "Local", "ms-playwright");
  if (!fs.existsSync(base)) return null;
  for (const dir of fs.readdirSync(base).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse())
    for (const sub of ["chrome-win64", "chrome-win"]) {
      const exe = path.join(base, dir, sub, "chrome.exe");
      if (fs.existsSync(exe)) return exe;
    }
  return null;
}

async function launch() {
  let chromium;
  try { ({ chromium } = require("playwright-core")); } catch { return null; }
  const executablePath = findChromium();
  if (!executablePath) return null;
  const context = await chromium.launchPersistentContext("", {
    executablePath,
    headless: false, // --headless=new below: the old headless mode can't run extensions
    args: ["--headless=new", `--disable-extensions-except=${ROOT}`, `--load-extension=${ROOT}`],
  });
  const worker = context.serviceWorkers()[0] || (await context.waitForEvent("serviceworker", { timeout: 15000 }));
  const panelUrl = `chrome-extension://${new URL(worker.url()).host}/popup.html`;
  return { context, panelUrl };
}

// Serves HTML pages on localhost for the form-filling tests.
async function serve(pages) {
  const server = http.createServer((req, res) => {
    const html = pages[req.url];
    res.writeHead(html ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
    res.end(html || "");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

module.exports = { launch, serve, ROOT };
