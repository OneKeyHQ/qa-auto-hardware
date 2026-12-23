#!/usr/bin/env node
/**
 * Real Google Chrome + Mechanical Arm E2E test for https://webauthn.io/
 * Drives real Chrome WebAuthn USB HID channel against OneKey Pro 2 / Neo,
 * paired with qa-auto-hardware MCP OCR + mechanical arm confirmation.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

function loadChromium() {
  const candidates = [
    process.env.PLAYWRIGHT_PATH || '',
    'playwright',
    'playwright-core',
    path.resolve(REPO_ROOT, '..', 'QA-AGENTS', 'node_modules', 'playwright'),
    path.resolve(REPO_ROOT, '..', 'QA-AGENTS', 'node_modules', 'playwright-core'),
  ].filter(Boolean);
  for (const modPath of candidates) {
    try {
      const mod = require(modPath);
      if (mod?.chromium) return mod.chromium;
    } catch {
      // 继续尝试下一个候选路径
    }
  }
  throw new Error('未找到 playwright/playwright-core，请先安装 playwright 或通过 PLAYWRIGHT_PATH 指定路径');
}

const chromium = loadChromium();

const MCP_URL = process.env.MCP_URL || 'http://localhost:3847/mcp';
const REPORT_DIR =
  process.env.REPORT_DIR || path.resolve(REPO_ROOT, 'onekey-cli-qa', 'reports');
const USERNAME = process.env.WEBAUTHN_USER || 'qa_chrome_e2e_01';
const TARGET_URL = 'https://webauthn.io/';
const TARGET_RP_ID = new URL(TARGET_URL).hostname;

const sleep = ms => new Promise(r => setTimeout(r, ms));

let sessionId = null;
let rpcId = 1;

async function initMcp() {
  const res = await fetch(MCP_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: rpcId++,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'webauthn-chrome-e2e', version: '1.0' },
      },
    }),
  });
  sessionId = res.headers.get('mcp-session-id');
  await res.text();
  await fetch(MCP_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });
}

async function callMcp(name, args = {}) {
  const res = await fetch(MCP_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: rpcId++,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  const text = await res.text();
  const dataLine = text.split('\n').find(l => l.startsWith('data: '));
  const env = JSON.parse(dataLine ? dataLine.slice(6) : text);
  if (name === 'capture-frame') {
    const img = (env?.result?.content || []).find(c => c?.type === 'image' && c?.data);
    return img ? Buffer.from(img.data, 'base64') : null;
  }
  const ct = env?.result?.content?.[0]?.text;
  try {
    return JSON.parse(ct);
  } catch {
    return { text: ct };
  }
}

async function saveCameraFrame(tag) {
  const buf = await callMcp('capture-frame', {});
  if (!buf) return null;
  fs.mkdirSync(REPORT_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const fp = path.join(REPORT_DIR, `fido-chrome-${tag}-${stamp}.jpg`);
  fs.writeFileSync(fp, buf);
  return fp;
}

async function waitAndConfirmOnDevice(kind, timeoutMs = 28_000) {
  const deadline = Date.now() + timeoutMs;
  let promptSeen = false;
  let promptOcr = '';
  let cameraFrame = null;
  let tapped = false;
  let lastTapAt = 0;

  while (Date.now() < deadline) {
    const scan = await callMcp('ocr-scan', { settle: false });
    const text = (scan?.text || '').replace(/\s+/g, ' ').trim();
    const boxes = scan?.boxes || [];

    const isAdd = text.includes('添加安全密钥');
    const isUse =
      text.includes('使用安全密钥') &&
      !text.includes('可添加或使用安全密钥') &&
      !text.includes('保持应用开启');
    const isLimit = /(已达安全密钥数量上限|数量限制)/.test(text);

    if (isLimit) {
      cameraFrame = cameraFrame || (await saveCameraFrame(`${kind}-limit`));
      return { ok: false, reason: 'LIMIT_MODAL', promptOcr: text, cameraFrame };
    }

    const matched = kind === 'register' ? isAdd : isUse || isAdd;
    if (matched) {
      if (!promptSeen) {
        promptSeen = true;
        promptOcr = text;
        cameraFrame = await saveCameraFrame(`${kind}-device`);
        console.log(`[arm] 识别到设备弹窗 (${kind})：${text}`);
      }
      if (!tapped || Date.now() - lastTapAt > 2800) {
        const confirmBtn = boxes
          .filter(b => b.armCoord && b.y >= 1150 && /^(确认|Confirm)$/i.test(b.text.trim()))
          .sort((a, b) => b.y - a.y)[0];
        const pt = confirmBtn?.armCoord
          ? {
              x: Math.min(231, Math.max(193, Math.round(confirmBtn.armCoord.x))),
              y: Math.min(92, Math.round(confirmBtn.armCoord.y)),
            }
          : { x: 223, y: 92 };
        tapped = true;
        lastTapAt = Date.now();
        console.log(`[arm] 点击「确认」@ (${pt.x},${pt.y})`);
        await callMcp('arm-batch-tap', {
          taps: [{ x: pt.x, y: pt.y, settleBeforeMs: 110, clickDelayMs: 100, delayAfterMs: 60 }],
          parkAfter: { x: 260, y: 0, delayAfterMs: 450 },
        });
      }
    } else if (tapped) {
      // Prompt dismissed after tap -> wait for loading to settle
      const ocrTokens = text.split(/\s+/);
      if (!/加载中/.test(text) && (ocrTokens.some((tok) => tok === TARGET_RP_ID) || text.includes('安全密钥'))) {
        return { ok: true, promptSeen, promptOcr, cameraFrame, afterOcr: text };
      }
    }
    await sleep(350);
  }
  return { ok: tapped, promptSeen, promptOcr, cameraFrame, reason: tapped ? 'SETTLE_TIMEOUT' : 'NO_PROMPT' };
}

async function waitDeviceListSettle(maxMs = 15_000) {
  const deadline = Date.now() + maxMs;
  let lastText = '';
  let sawLoading = false;
  let stable = 0;
  await sleep(500);
  while (Date.now() < deadline) {
    const scan = await callMcp('ocr-scan', { settle: false });
    lastText = (scan?.text || '').replace(/\s+/g, ' ').trim();
    if (/加载中/.test(lastText)) {
      sawLoading = true;
      stable = 0;
      await sleep(350);
      continue;
    }
    if (lastText.includes('安全密钥') && !lastText.includes('添加安全密钥')) {
      if (sawLoading) return lastText;
      stable += 1;
      if (stable >= 2) return lastText;
    }
    await sleep(350);
  }
  return lastText;
}

const startedAt = Date.now();
const report = {
  url: TARGET_URL,
  username: USERNAME,
  browser: 'Google Chrome (real channel)',
  steps: [],
};

await initMcp();
const initScan = await callMcp('ocr-scan', { settle: false });
console.log('[init] Pro 2 初始屏显：', (initScan?.text || '').replace(/\s+/g, ' '));

const browser = await chromium.launch({
  channel: 'chrome',
  headless: false,
  args: ['--disable-blink-features=AutomationControlled'],
});

try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();

  console.log(`[chrome] 正在打开 ${TARGET_URL} ...`);
  await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  await page.waitForTimeout(1500);

  // Inspect form controls on webauthn.io
  const controlsInfo = await page.evaluate(() => {
    const inputs = [...document.querySelectorAll('input, select, button')].map(el => ({
      tag: el.tagName,
      id: el.id,
      name: el.getAttribute('name'),
      type: el.getAttribute('type'),
      text: (el.textContent || '').trim().slice(0, 60),
      options:
        el.tagName === 'SELECT'
          ? [...el.querySelectorAll('option')].map(o => ({ value: o.value, text: o.textContent?.trim() }))
          : undefined,
    }));
    return { title: document.title, inputs };
  });
  console.log('[chrome] 页面标题:', controlsInfo.title);

  // Expand Advanced Settings if present
  const advToggle = page.locator('button:has-text("Advanced Settings"), summary:has-text("Advanced Settings"), [data-bs-target*="advanced"], a:has-text("Advanced Settings")').first();
  if (await advToggle.count()) {
    await advToggle.click().catch(() => {});
    await page.waitForTimeout(500);
  }

  // Bring Chrome window to foreground on macOS so WebAuthn navigator.credentials has focus
  await page.bringToFront();
  try {
    execFileSync('osascript', ['-e', 'tell application "Google Chrome" to activate'], {
      stdio: 'ignore',
    });
  } catch {
    // ignore if non-macOS
  }
  await page.waitForTimeout(500);

  // Configure Attachment = Cross-Platform, Discoverable Credential = required, and check "Security Key" hint
  const configApplied = await page.evaluate(() => {
    const applied = {};
    for (const sel of document.querySelectorAll('select')) {
      const idOrName = `${sel.id} ${sel.name}`.toLowerCase();
      const opts = [...sel.options];
      const crossOpt = opts.find(
        o => /cross/i.test(o.value) || /cross/i.test(o.textContent || '')
      );
      if (crossOpt) {
        sel.value = crossOpt.value;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        applied.attachment = crossOpt.value;
      }
      if (idOrName.includes('discoverable') || idOrName.includes('resident')) {
        const reqOpt = opts.find(o => o.value === 'required');
        if (reqOpt) {
          sel.value = 'required';
          sel.dispatchEvent(new Event('change', { bubbles: true }));
          applied.discoverable = 'required';
        }
      }
      if (idOrName.includes('verification') || idOrName.includes('uv')) {
        const prefOpt = opts.find(o => o.value === 'preferred');
        if (prefOpt) {
          sel.value = 'preferred';
          sel.dispatchEvent(new Event('change', { bubbles: true }));
          applied.userVerification = 'preferred';
        }
      }
    }
    // Check "Security Key" hint checkboxes (Registration & Authentication hints)
    const hintsChecked = [];
    for (const cb of document.querySelectorAll('input[type="checkbox"]')) {
      const labelText = (cb.closest('label')?.textContent || cb.nextSibling?.textContent || cb.id || cb.value || '').trim();
      if (/security.?key/i.test(labelText) || /security.?key/i.test(cb.value || '')) {
        if (!cb.checked) cb.click();
        hintsChecked.push(cb.id || cb.value || labelText);
      }
    }
    if (hintsChecked.length) applied.hintsChecked = hintsChecked;
    return applied;
  });
  console.log('[chrome] 高级设置已应用:', JSON.stringify(configApplied));

  // Re-ensure focus right before clicking Register
  await page.bringToFront();
  try {
    execFileSync('osascript', ['-e', 'tell application "Google Chrome" to activate'], {
      stdio: 'ignore',
    });
  } catch {}
  await page.waitForTimeout(300);

  // Fill username
  const userInput = page.locator('#input-email, input[name="username"], input[placeholder*="username" i], input[type="text"]').first();
  await userInput.click();
  await userInput.fill(USERNAME);
  const hasFocus = await page.evaluate(() => document.hasFocus());
  console.log('[chrome] document.hasFocus() =', hasFocus);
  await page.waitForTimeout(250);

  // Step 1: Register
  const tReg = Date.now();
  console.log(`[chrome] 点击 Register 注册 ${USERNAME} ...`);
  const armRegPromise = waitAndConfirmOnDevice('register', 28_000);
  const regBtn = page.locator('#register-button, button:has-text("Register")').first();
  await regBtn.click();

  const armReg = await armRegPromise;
  await page.waitForTimeout(1500);

  const regPageState = await page.evaluate(() => {
    const alerts = [...document.querySelectorAll('.alert, [role="alert"], .toast, .message, #messages, .popover')]
      .map(e => (e.textContent || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    const bodyText = (document.body.innerText || '').replace(/\s+/g, ' ').trim();
    return { url: location.href, alerts, bodySnippet: bodyText.slice(0, 400) };
  });

  const stampReg = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const regBrowserShot = path.join(REPORT_DIR, `fido-chrome-register-page-${stampReg}.png`);
  await page.screenshot({ path: regBrowserShot, fullPage: false });

  const regDeviceListOcr = await waitDeviceListSettle(15_000);
  const regSuccess =
    /success|now try to authenticate|registered/i.test(
      `${regPageState.alerts.join(' ')} ${regPageState.bodySnippet}`
    ) && armReg.ok;

  console.log('[chrome] 注册结果:', { regSuccess, alerts: regPageState.alerts, armReg });
  report.steps.push({
    name: 'Chrome 真实浏览器注册驻留安全密钥（webauthn.io）',
    passed: regSuccess,
    durationMs: Date.now() - tReg,
    configApplied,
    browserAlerts: regPageState.alerts,
    browserScreenshot: regBrowserShot,
    devicePromptOcr: armReg.promptOcr,
    deviceCameraFrame: armReg.cameraFrame,
    postRegisterDeviceOcr: regDeviceListOcr,
  });

  // Step 2: Authenticate (if registration succeeded)
  if (regSuccess) {
    const tAuth = Date.now();
    await page.waitForTimeout(1000);
    console.log(`[chrome] 点击 Authenticate 登录认证 ${USERNAME} ...`);
    const armAuthPromise = waitAndConfirmOnDevice('auth', 28_000);
    const authBtn = page.locator('#login-button, button:has-text("Authenticate")').first();
    await authBtn.click();

    const armAuth = await armAuthPromise;
    await page.waitForTimeout(2000);

    const authPageState = await page.evaluate(() => {
      const alerts = [...document.querySelectorAll('.alert, [role="alert"], .toast, .message, h1, h2, h3')]
        .map(e => (e.textContent || '').replace(/\s+/g, ' ').trim())
        .filter(Boolean);
      const bodyText = (document.body.innerText || '').replace(/\s+/g, ' ').trim();
      return { url: location.href, alerts, bodySnippet: bodyText.slice(0, 500) };
    });

    const stampAuth = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const authBrowserShot = path.join(REPORT_DIR, `fido-chrome-auth-page-${stampAuth}.png`);
    await page.screenshot({ path: authBrowserShot, fullPage: false });
    const finalDeviceFrame = await saveCameraFrame('final-list');

    const authSuccess =
      /you'?re logged in|success|authenticated|log out|dashboard/i.test(
        `${authPageState.alerts.join(' ')} ${authPageState.bodySnippet}`
      ) && armAuth.ok;

    console.log('[chrome] 登录认证结果:', { authSuccess, url: authPageState.url, alerts: authPageState.alerts.slice(0, 5), armAuth });
    report.steps.push({
      name: 'Chrome 真实浏览器登录认证（webauthn.io）',
      passed: authSuccess,
      durationMs: Date.now() - tAuth,
      finalUrl: authPageState.url,
      browserAlerts: authPageState.alerts.slice(0, 6),
      browserScreenshot: authBrowserShot,
      devicePromptOcr: armAuth.promptOcr,
      deviceCameraFrame: armAuth.cameraFrame,
      finalDeviceFrame,
    });
  }
} finally {
  await browser.close();
}

report.totalDurationMs = Date.now() - startedAt;
report.allPassed = report.steps.length === 2 && report.steps.every(s => s.passed);

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const jsonOut = path.join(REPORT_DIR, `${stamp}-pro2-webauthn-chrome-e2e.json`);
fs.writeFileSync(jsonOut, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
console.log('=== SUMMARY ===');
console.log(JSON.stringify({ allPassed: report.allPassed, jsonOut, steps: report.steps.map(s => ({ name: s.name, passed: s.passed, durationMs: s.durationMs, devicePromptOcr: s.devicePromptOcr, browserAlerts: s.browserAlerts })) }, null, 2));
if (!report.allPassed) process.exitCode = 1;
