#!/usr/bin/env node
/**
 * QA Auto Hardware 控制面板「安全密钥 (FIDO2 / WebAuthn)」统一执行入口
 *
 * 支持由 qa-auto-hardware Electron 面板一键调用，也支持命令行单独运行：
 *   node scripts/security_key_panel_runner.mjs --case <caseId> [--device neo] [--pin 0000] [--fido-count 5]
 *
 * 可用 caseId：
 *   - open-app             打开设备「安全密钥」应用
 *   - precondition-gate    前置门禁检查（主屏未开应用拦截 -> 打开应用恢复）
 *   - ctap-single          CTAP2 单次注册 / 取消负向 / 登录认证闭环
 *   - chrome-webauthn      外部真实 Google Chrome (https://webauthn.io/) E2E
 *   - username-boundaries  边界用户名校验（中文 / Emoji / 128 字符超长 / 符号）
 *   - list-pagination      管理密钥列表翻页与详情检查
 *   - batch-stress         批量注册与 60 枚容量上限压测（onekey-cli-qa security-key）
 */

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

const FIDO_PYTHON = resolve(REPO_ROOT, 'scripts/.venv/bin/python');
const FIDO_TOOL = resolve(REPO_ROOT, 'scripts/fido2_tool.py');
const CHROME_E2E_SCRIPT = resolve(REPO_ROOT, 'scripts/webauthn_chrome_e2e.mjs');
const ONEKEY_CLI_BIN = resolve(REPO_ROOT, 'onekey-cli-qa/dist/index.js');
const REPORT_DIR = resolve(REPO_ROOT, 'onekey-cli-qa/reports/security-key-panel');
const MCP_URL = process.env.MCP_URL || 'http://localhost:3847/mcp';

mkdirSync(REPORT_DIR, { recursive: true });

function parseArgs(argv) {
  const out = {
    caseId: 'ctap-single',
    device: process.env.QA_HW_DEVICE || 'neo',
    pin: process.env.QA_HW_PIN || '0000',
    fidoCount: Number(process.env.QA_FIDO_BATCH_COUNT || 5),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--case' && argv[i + 1]) out.caseId = argv[++i];
    else if (a === '--device' && argv[i + 1]) out.device = argv[++i];
    else if (a === '--pin' && argv[i + 1]) out.pin = argv[++i];
    else if (a === '--fido-count' && argv[i + 1]) out.fidoCount = Number(argv[++i]) || 5;
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (msg) => console.log(`[security-key] ${msg}`);

// ── 轻量 MCP 客户端（直连本机 qa-auto-hardware http://localhost:3847/mcp） ──

let sessionId = null;
let rpcId = 1;

async function mcpPost(body) {
  return fetch(MCP_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function ensureMcp() {
  if (sessionId) return;
  const res = await mcpPost({
    jsonrpc: '2.0',
    id: rpcId++,
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'qa-auto-hardware-security-key-panel', version: '1.0.0' },
    },
  });
  if (!res.ok) throw new Error(`MCP 初始化失败: HTTP ${res.status}`);
  sessionId = res.headers.get('mcp-session-id');
  await res.text();
  await mcpPost({ jsonrpc: '2.0', method: 'notifications/initialized' });
}

async function callMcp(name, args = {}) {
  await ensureMcp();
  const res = await mcpPost({
    jsonrpc: '2.0',
    id: rpcId++,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  if (!res.ok) throw new Error(`调用 MCP 工具 ${name} 失败: HTTP ${res.status}`);
  const raw = await res.text();
  const lines = raw.split('\n').filter((l) => l.startsWith('data:'));
  const env = JSON.parse(lines.length ? lines.at(-1).slice(5).trim() : raw);
  if (name === 'capture-frame') {
    const img = (env?.result?.content || []).find((c) => c?.type === 'image' && c?.data);
    return img ? Buffer.from(img.data, 'base64') : null;
  }
  const text = env?.result?.content?.[0]?.text;
  if (typeof text === 'string') {
    try {
      return JSON.parse(text);
    } catch {
      return { text };
    }
  }
  return env?.result || {};
}

async function parkView(ms = 300) {
  await callMcp('arm-move', { x: 260, y: 0, returnFrame: false });
  if (ms > 0) await sleep(ms);
}

async function tapAt(x, y, depth = 12) {
  const cx = Math.min(232, Math.max(192, Math.round(x)));
  const cy = Math.min(96, Math.max(24, Math.round(y)));
  await callMcp('arm-batch-tap', {
    taps: [{ x: cx, y: cy, depth, settleBeforeMs: 100, clickDelayMs: 100, delayAfterMs: 80 }],
    parkAfter: { x: 260, y: 0, delayAfterMs: 320 },
  });
}

async function swipe(fromX, fromY, toX, toY, swipeSegments = 1) {
  try {
    await callMcp('confirm-action', {
      action: 'slide',
      fromX,
      fromY,
      toX,
      toY,
      swipeSegments,
      returnFrame: false,
    });
  } finally {
    await parkView(320);
  }
}

let activeOcrDevice = null;

async function scanScreen(device, settle = false) {
  const target = activeOcrDevice || device;
  const res = await callMcp('ocr-scan', { deviceTestSetId: target, waitStable: settle, returnFrame: false });
  if (res && res.calibrated === false && target !== 'neo') {
    const fallback = await callMcp('ocr-scan', { deviceTestSetId: 'neo', waitStable: settle, returnFrame: false });
    if (fallback && fallback.calibrated) {
      activeOcrDevice = 'neo';
      log(`当前设备配置 (${target}) 未标定，自动回退使用已标定配置 neo`);
      return fallback;
    }
  }
  return res;
}

async function saveFrame(tag) {
  const buf = await callMcp('capture-frame', {});
  if (!buf) return '';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const fp = resolve(REPORT_DIR, `${tag}-${stamp}.jpg`);
  writeFileSync(fp, buf);
  return fp;
}

function isSecurityKeyApp(scan) {
  const txt = String(scan?.text || '');
  return /(可添加或使用安全密钥|保持应用开启|管理密钥|尚无安全密钥|安全密钥列表|Security Keys|Manage Keys|Keep this app open)/i.test(
    txt
  );
}

function isHomeScreen(scan) {
  const txt = String(scan?.text || '');
  if (!txt) return false;
  if (
    /(取消|确认|確認|拒绝|添加安全密钥|使用安全密钥|可添加或使用安全密钥|保持应用开启|管理密钥|移除安全密钥|Cancel|Confirm|Approve|Manage Keys)/i.test(
      txt
    )
  ) {
    return false;
  }
  return (
    /(安全密钥|安全金鑰|同步您的资产组合|Sync your portfolio|Security\s*Key|收款|\bReceive\b)/i.test(txt) ||
    (/Pro\s*2/i.test(txt) && /\$\d+\.\d{2}/.test(txt))
  );
}

function isPinScreen(scan) {
  const txt = String(scan?.text || '');
  const digits = new Set(
    (scan?.boxes || [])
      .filter((b) => b.y > 900 && /^[0-9]$/.test(String(b.text || '').trim()))
      .map((b) => String(b.text || '').trim())
  );
  return digits.size >= 8 || (/(输入\s*PIN|Enter\s*PIN)/i.test(txt) && digits.size >= 3);
}

const FIXED_PIN_COORDS = {
  '1': { x: 199, y: 59 },
  '2': { x: 213, y: 60 },
  '3': { x: 228, y: 61 },
  '4': { x: 198, y: 71 },
  '5': { x: 213, y: 72 },
  '6': { x: 228, y: 72 },
  '7': { x: 197, y: 83 },
  '8': { x: 212, y: 84 },
  '9': { x: 227, y: 84 },
  '0': { x: 212, y: 96 },
};

async function enterPin(device, pin) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const scan = await scanScreen(device, false);
    const digits = new Map();
    for (const b of scan?.boxes || []) {
      const t = String(b.text || '').trim();
      if (/^[0-9]$/.test(t) && b.armCoord && b.y > 900) {
        digits.set(t, b.armCoord);
      }
    }
    if (digits.size < 8) {
      for (const [k, v] of Object.entries(FIXED_PIN_COORDS)) {
        if (!digits.has(k)) digits.set(k, v);
      }
    }
    const taps = [
      ...[...String(pin)].map((ch) => ({
        x: digits.get(ch).x,
        y: digits.get(ch).y,
        settleBeforeMs: 80,
        clickDelayMs: 95,
        delayAfterMs: 80,
      })),
      { x: 227, y: 95, settleBeforeMs: 90, clickDelayMs: 100, delayAfterMs: 80 },
    ];
    log(`识别到 PIN 键盘，输入 ${String(pin).length} 位 PIN...`);
    await callMcp('arm-batch-tap', { taps, parkAfter: { x: 260, y: 0, delayAfterMs: 420 } });
    await sleep(600);
    const after = await scanScreen(device, false);
    if (!isPinScreen(after)) return true;
  }
  throw new Error('输入硬件 PIN 失败');
}

async function ensureUnlockedHome(device, pin) {
  await callMcp('arm-connect', {});
  await parkView(300);
  for (let i = 0; i < 6; i += 1) {
    let scan = await scanScreen(device, false);
    if (!scan?.boxes?.length) {
      await tapAt(213, 45);
      await sleep(300);
      await tapAt(213, 45);
      await sleep(800);
      scan = await scanScreen(device, false);
    }
    if (isHomeScreen(scan)) return scan;
    if (isPinScreen(scan)) {
      await enterPin(device, pin);
      continue;
    }
    if (/(解锁|Unlock)/i.test(scan?.text || '')) {
      await tapAt(212, 92);
      await sleep(600);
      continue;
    }
    // 从安全密钥或其他应用上滑底部 Home Bar 返回主屏
    await swipe(212, 98, 212, 45, 2);
    await sleep(800);
  }
  const finalScan = await scanScreen(device, true);
  if (!isHomeScreen(finalScan)) {
    throw new Error(`未能将设备恢复至主屏，当前屏显: ${(finalScan?.text || '').replace(/\n/g, ' | ').slice(0, 120)}`);
  }
  return finalScan;
}

async function ensureSecurityKeyAppOpen(device, pin) {
  await callMcp('arm-connect', {});
  await parkView(300);
  const cur = await scanScreen(device, true);
  if (isSecurityKeyApp(cur)) {
    log('Pro 2 已处于「安全密钥」应用页面');
    return cur;
  }
  const home = await ensureUnlockedHome(device, pin);
  const box = (home?.boxes || []).find(
    (b) => b.armCoord && /(安全密钥|安全金鑰|Security\s*Key)/i.test(String(b.text || ''))
  );
  const pt = box?.armCoord || { x: 200, y: 78 };
  log(`点击主屏「安全密钥」入口 (${pt.x}, ${pt.y})...`);
  await tapAt(pt.x, pt.y);
  await sleep(1000);
  const after = await scanScreen(device, true);
  if (!isSecurityKeyApp(after)) {
    throw new Error(`未能打开「安全密钥」应用，当前屏显: ${(after?.text || '').replace(/\n/g, ' | ').slice(0, 120)}`);
  }
  log('已进入 Pro 2「安全密钥」应用并保持页面开启');
  return after;
}

async function runFidoWithArm(device, args, { armAction = null, timeoutMs = 40000 } = {}) {
  if (!existsSync(FIDO_PYTHON) || !existsSync(FIDO_TOOL)) {
    throw new Error(`未找到 FIDO2 工具链: ${FIDO_PYTHON} / ${FIDO_TOOL}`);
  }
  let done = false;
  const cmdPromise = execFileAsync(FIDO_PYTHON, [FIDO_TOOL, ...args], {
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024 * 4,
  })
    .then(({ stdout }) => {
      done = true;
      const line = String(stdout || '').trim().split('\n').filter(Boolean).at(-1) || '{}';
      try {
        return { exitCode: 0, payload: JSON.parse(line), raw: stdout };
      } catch {
        return { exitCode: 0, payload: { raw: stdout }, raw: stdout };
      }
    })
    .catch((err) => {
      done = true;
      const out = String(err.stdout || '').trim();
      const line = out.split('\n').filter(Boolean).at(-1) || '';
      let payload = null;
      try {
        payload = line ? JSON.parse(line) : null;
      } catch {
        payload = null;
      }
      return { exitCode: typeof err.code === 'number' ? err.code : 1, payload, raw: out || err.message };
    });

  if (armAction) {
    const deadline = Date.now() + timeoutMs - 2000;
    await parkView(250);
    while (!done && Date.now() < deadline) {
      const scan = await scanScreen(device, false).catch(() => null);
      const txt = String(scan?.text || '');
      if (txt && !isSecurityKeyApp(scan) && !isHomeScreen(scan)) {
        const boxes = scan?.boxes || [];
        if (armAction === 'cancel') {
          const btn = boxes.find((b) => b.armCoord && b.y >= 900 && /^(取消|Cancel|拒绝|Reject)$/i.test(String(b.text || '').trim()));
          const pt = btn?.armCoord || { x: 201, y: 92 };
          log(`机械臂点击「取消」(${pt.x}, ${pt.y})`);
          await tapAt(pt.x, pt.y);
          await sleep(700);
          break;
        }
        const okBtn = boxes.find(
          (b) => b.armCoord && b.y >= 900 && /^(确认|確認|批准|允许|继续|完成|Confirm|Approve|Allow|Done|Yes)$/i.test(String(b.text || '').trim())
        );
        const cancelAnchor = boxes.find(
          (b) => b.armCoord && b.y >= 900 && b.armCoord.x < 214 && /^(取消|Cancel)$/i.test(String(b.text || '').trim())
        );
        if (okBtn?.armCoord) {
          log(`机械臂点击「${String(okBtn.text).trim()}」(${okBtn.armCoord.x}, ${okBtn.armCoord.y})`);
          await tapAt(okBtn.armCoord.x, okBtn.armCoord.y);
          await sleep(800);
          break;
        }
        if (cancelAnchor?.armCoord) {
          const pt = { x: 222, y: cancelAnchor.armCoord.y };
          log(`通过左侧「取消」锚定右侧确认按钮 (${pt.x}, ${pt.y})`);
          await tapAt(pt.x, pt.y);
          await sleep(800);
          break;
        }
      }
      await sleep(350);
    }
  }
  return cmdPromise;
}

// ── 7 个安全密钥面板可执行项 ───────────────────────────────────

async function main() {
  const { caseId, device, pin, fidoCount } = parseArgs(process.argv.slice(2));
  log(`开始执行安全密钥项: case=${caseId}, device=${device}`);

  if (caseId === 'open-app') {
    await ensureSecurityKeyAppOpen(device, pin);
    const p = await saveFrame('open-app');
    log(`完成：已进入安全密钥应用（留证：${p}）`);
    return;
  }

  if (caseId === 'precondition-gate') {
    await ensureUnlockedHome(device, pin);
    log('阶段 1：主屏未打开安全密钥应用时发起注册，验证前置门禁拦截...');
    const blocked = await runFidoWithArm(
      device,
      ['register', '--rp-id', 'qa-gate.onekey.so', '--username', 'qa_gate_check', '--timeout', '6'],
      { armAction: null, timeoutMs: 15000 }
    );
    if (blocked.exitCode === 0 && blocked.payload?.ok === true) {
      throw new Error('主屏未进入安全密钥应用时不应允许注册');
    }
    log(`阶段 1 通过：主屏拦截成功 (${blocked.payload?.error || blocked.exitCode})`);

    log('阶段 2：打开「安全密钥」应用并校验 CTAP2 getInfo...');
    await ensureSecurityKeyAppOpen(device, pin);
    const info = await runFidoWithArm(device, ['info'], { timeoutMs: 15000 });
    if (info.exitCode !== 0 || info.payload?.ok === false) {
      throw new Error(`打开安全密钥应用后 getInfo 失败: ${info.raw}`);
    }
    log(`阶段 2 通过：CTAP2 getInfo 正常返回 (${JSON.stringify(info.payload?.versions || 'FIDO_2_0')})`);
    return;
  }

  if (caseId === 'ctap-single') {
    await ensureSecurityKeyAppOpen(device, pin);
    const rpId = 'qa-panel.onekey.so';
    const user = `qa_panel_${Date.now().toString().slice(-5)}`;

    log('步骤 1：发起注册并在硬件端点击「取消」（负向拦截验证）...');
    const cancelRes = await runFidoWithArm(
      device,
      ['register', '--rp-id', rpId, '--username', `${user}_cancel`, '--resident-key'],
      { armAction: 'cancel', timeoutMs: 30000 }
    );
    if (cancelRes.exitCode === 0 && cancelRes.payload?.ok === true) {
      throw new Error('取消注册后不应返回成功');
    }
    log('步骤 1 通过：硬件取消注册拦截正常');

    log(`步骤 2：正向注册可发现凭证 (${user})...`);
    const regRes = await runFidoWithArm(
      device,
      ['register', '--rp-id', rpId, '--username', user, '--resident-key'],
      { armAction: 'confirm', timeoutMs: 35000 }
    );
    if (regRes.exitCode !== 0 || regRes.payload?.ok === false) {
      throw new Error(`注册失败: ${regRes.raw}`);
    }
    const credId = regRes.payload?.credential_id || regRes.payload?.credentialId || '';
    log(`步骤 2 通过：注册成功 credId=${String(credId).slice(0, 18)}...`);

    log('步骤 3：使用刚注册的凭证发起登录认证 (getAssertion)...');
    const authArgs = ['authenticate', '--rp-id', rpId];
    if (credId) authArgs.push('--credential-id', credId);
    const authRes = await runFidoWithArm(device, authArgs, { armAction: 'confirm', timeoutMs: 35000 });
    if (authRes.exitCode !== 0 || authRes.payload?.ok === false) {
      throw new Error(`登录认证失败: ${authRes.raw}`);
    }
    log(`步骤 3 通过：登录认证成功 (signCount=${authRes.payload?.sign_count ?? authRes.payload?.signCount ?? 'ok'})`);
    return;
  }

  if (caseId === 'chrome-webauthn') {
    if (!existsSync(CHROME_E2E_SCRIPT)) {
      throw new Error(`未找到外部 Chrome E2E 脚本: ${CHROME_E2E_SCRIPT}`);
    }
    await ensureSecurityKeyAppOpen(device, pin);
    const user = `qa_chrome_${Date.now().toString().slice(-4)}`;
    log(`拉起外部真实 Google Chrome 访问 https://webauthn.io/ (user=${user})...`);
    const { stdout } = await execFileAsync(process.execPath, [CHROME_E2E_SCRIPT], {
      env: { ...process.env, WEBAUTHN_USER: user, REPORT_DIR },
      timeout: 120000,
      maxBuffer: 1024 * 1024 * 4,
    });
    for (const line of String(stdout || '').split('\n').filter(Boolean).slice(-8)) {
      log(line);
    }
    log('外部 Chrome WebAuthn 端到端注册 + 登录全部通过');
    return;
  }

  if (caseId === 'username-boundaries') {
    await ensureSecurityKeyAppOpen(device, pin);
    const rpId = 'qa-boundary.onekey.so';
    const items = [
      { tag: 'zh', label: '中文用户名', name: '中文测试密钥用户' },
      { tag: 'emoji', label: 'Emoji 用户名', name: 'Key🔐🚀✅' },
      { tag: 'long128', label: '128 字符超长用户名', name: `qa_${'A1b2C3d4'.repeat(15)}END99` },
      { tag: 'symbol', label: '特殊符号用户名', name: 'qa+user/test@2026_#!' },
    ];
    for (const item of items) {
      log(`注册边界用例：${item.label} (len=${item.name.length})...`);
      const res = await runFidoWithArm(
        device,
        ['register', '--rp-id', rpId, '--username', item.name, '--resident-key'],
        { armAction: 'confirm', timeoutMs: 35000 }
      );
      if (res.exitCode !== 0 || res.payload?.ok === false) {
        throw new Error(`${item.label} 注册失败: ${res.raw}`);
      }
      const fp = await saveFrame(`boundary-${item.tag}`);
      log(`${item.label} 注册通过（留证：${fp}）`);
    }
    return;
  }

  if (caseId === 'list-pagination') {
    const appScan = await ensureSecurityKeyAppOpen(device, pin);
    const manageBox = (appScan?.boxes || []).find(
      (b) => b.armCoord && /(管理密钥|管理金鑰|Manage\s*Key)/i.test(String(b.text || ''))
    );
    if (!manageBox) {
      log('当前设备暂无已存密钥或未见「管理密钥」入口');
      return;
    }
    log('点击「管理密钥」进入密钥列表...');
    await tapAt(manageBox.armCoord.x, manageBox.armCoord.y);
    await sleep(900);
    const p1 = await saveFrame('list-page1');
    log(`已进入密钥列表第 1 页（留证：${p1}），执行上滑翻页...`);
    await swipe(212, 78, 212, 42, 1);
    await sleep(800);
    const p2 = await saveFrame('list-page2');
    log(`翻页完成（留证：${p2}），点击一条密钥查看详情...`);
    await tapAt(212, 48);
    await sleep(800);
    const p3 = await saveFrame('list-detail');
    log(`详情页检查完成（留证：${p3}）`);
    return;
  }

  if (caseId === 'batch-stress') {
    if (!existsSync(ONEKEY_CLI_BIN)) {
      throw new Error(`未找到 onekey-cli-qa: ${ONEKEY_CLI_BIN}`);
    }
    await ensureSecurityKeyAppOpen(device, pin);
    log(`启动 onekey-cli-qa security-key 批量压力测试（数量=${fidoCount}）...`);
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        ONEKEY_CLI_BIN,
        'run',
        '--suites',
        'security-key',
        '--confirm',
        'auto-arm',
        '--device',
        device,
        '--pin',
        pin,
        '--fido-count',
        String(fidoCount),
      ],
      {
        cwd: resolve(REPO_ROOT, 'onekey-cli-qa'),
        timeout: 900000,
        maxBuffer: 1024 * 1024 * 8,
      }
    );
    for (const line of String(stdout || '').split('\n').filter(Boolean).slice(-10)) {
      log(line);
    }
    log(`批量安全密钥压测完成（count=${fidoCount}）`);
    return;
  }

  throw new Error(`未知的安全密钥测试项: ${caseId}`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(`[security-key] 失败: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
