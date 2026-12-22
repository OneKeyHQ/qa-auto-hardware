import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import type { OcrBox, OcrScanPayload } from '../copilot/mcpArmCopilot';
import type { CaseResult, SuiteContext, TestSuiteDefinition } from '../types';

interface FidoInfoResult {
  ok: boolean;
  device?: {
    vid: number;
    pid: number;
    vidHex: string;
    pidHex: string;
    product: string;
    serial: string;
    path: string;
  };
  versions?: string[];
  extensions?: string[];
  aaguid?: string;
  options?: Record<string, boolean>;
  maxMsgSize?: number;
  maxCredsInList?: number;
  errorCode?: number;
  errorHex?: string;
  errorName?: string;
  error?: string;
}

interface FidoRegisterResult {
  ok: boolean;
  rpId?: string;
  rpName?: string;
  userName?: string;
  displayName?: string;
  userIdHex?: string;
  resident?: boolean;
  fmt?: string;
  credId?: string;
  aaguid?: string;
  signCount?: number;
  flags?: number;
  elapsedMs?: number;
  timedOut?: boolean;
  errorCode?: number;
  errorHex?: string;
  errorName?: string;
  error?: string;
}

interface FidoAuthResult {
  ok: boolean;
  rpId?: string;
  credId?: string;
  userName?: string;
  displayName?: string;
  signCount?: number;
  flags?: number;
  numberOfCredentials?: number;
  signatureHex?: string;
  elapsedMs?: number;
  timedOut?: boolean;
  errorCode?: number;
  errorHex?: string;
  errorName?: string;
  error?: string;
}

interface StoredCredentialEntry {
  index?: number;
  rpId: string;
  userName: string;
  credId: string;
  signCount: number;
  fmt?: string;
  aaguid?: string;
  registeredAt: string;
  elapsedMs?: number;
  observedDeviceTotal?: number;
  source?: string;
}

interface CredentialLedger {
  deviceName: string;
  deviceType: string;
  serialNo: string;
  firmwareVersion: string;
  updatedAt: string;
  rpId: string;
  credentials: StoredCredentialEntry[];
}

interface SpawnedFidoHandle<T> {
  promise: Promise<{ exitCode: number | null; parsed: T | null; stdout: string; stderr: string }>;
  isSettled: () => boolean;
  kill: () => void;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function resolveFidoHelperPaths(customPythonBin?: string): { pythonBin: string; scriptPath: string } {
  const repoCandidates = [
    path.resolve(__dirname, '../../..'),
    path.resolve(process.cwd()),
    path.resolve(process.cwd(), '..'),
  ];
  let repoRoot = repoCandidates[0];
  for (const cand of repoCandidates) {
    if (fs.existsSync(path.join(cand, 'scripts', 'fido2_tool.py'))) {
      repoRoot = cand;
      break;
    }
  }
  const scriptPath = path.join(repoRoot, 'scripts', 'fido2_tool.py');
  const venvPython = path.join(repoRoot, 'scripts', '.venv', 'bin', 'python');
  const pythonBin = customPythonBin || (fs.existsSync(venvPython) ? venvPython : 'python3');
  return { pythonBin, scriptPath };
}

function spawnFidoTool<T>(
  pythonBin: string,
  scriptPath: string,
  args: string[]
): SpawnedFidoHandle<T> {
  let settled = false;
  const child = spawn(pythonBin, [scriptPath, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', chunk => {
    stdout += chunk.toString('utf8');
  });
  child.stderr?.on('data', chunk => {
    stderr += chunk.toString('utf8');
  });

  const promise = new Promise<{
    exitCode: number | null;
    parsed: T | null;
    stdout: string;
    stderr: string;
  }>(resolve => {
    child.on('error', err => {
      settled = true;
      resolve({
        exitCode: -1,
        parsed: null,
        stdout,
        stderr: `${stderr}\n${err.message}`.trim(),
      });
    });
    child.on('close', code => {
      settled = true;
      const lines = stdout
        .split(/\r?\n/)
        .map(l => l.trim())
        .filter(Boolean);
      let parsed: T | null = null;
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        try {
          parsed = JSON.parse(lines[i]) as T;
          break;
        } catch {
          // continue scanning backwards for JSON payload line
        }
      }
      resolve({ exitCode: code, parsed, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });

  return {
    promise,
    isSettled: () => settled,
    kill: () => {
      if (!settled) {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
    },
  };
}

function compactText(scan: OcrScanPayload | null): string {
  return (scan?.text || '').replace(/\s+/g, ' ').trim();
}

function looksLikePinScreen(scan: OcrScanPayload | null): boolean {
  if (!scan?.boxes || scan.boxes.length === 0) return false;
  const text = compactText(scan);
  if (/输入\s*PIN|请输入\s*PIN|Enter\s*PIN/i.test(text)) return true;
  const digitCount = scan.boxes.filter(
    b => b.y > 900 && /^[0-9]$/.test(b.text.trim())
  ).length;
  return digitCount >= 6;
}

function looksLikeLockScreen(scan: OcrScanPayload | null): boolean {
  if (!scan?.boxes || scan.boxes.length === 0) return false;
  const text = compactText(scan);
  if (looksLikePinScreen(scan)) return false;
  if (/轻触解锁|点击解锁|滑动解锁|Tap to unlock/i.test(text)) return true;
  if (
    /解锁|unlock/i.test(text) &&
    !text.includes('安全密钥') &&
    !text.includes('添加安全密钥') &&
    !text.includes('应用名称')
  ) {
    return true;
  }
  return false;
}

function looksLikeHomeScreen(scan: OcrScanPayload | null): boolean {
  const text = compactText(scan);
  if (!text) return false;
  return (
    (text.includes('收款') || text.includes('同步您的资产组合') || text.includes('Receive')) &&
    !text.includes('添加安全密钥') &&
    !text.includes('可添加或使用安全密钥')
  );
}

function looksLikeAddPrompt(scan: OcrScanPayload | null): boolean {
  const text = compactText(scan);
  if (!text) return false;
  if (text.includes('添加安全密钥') || text.includes('应用名称') || text.includes('账户名称')) {
    return true;
  }
  const boxes = scan?.boxes ?? [];
  const hasCancel = boxes.some(b => b.y >= 1150 && /^(取消|Cancel)$/i.test(b.text.trim()));
  const hasConfirm = boxes.some(b => b.y >= 1150 && /^(确认|Confirm)$/i.test(b.text.trim()));
  return hasCancel && hasConfirm;
}

function looksLikeAuthPrompt(scan: OcrScanPayload | null): boolean {
  const text = compactText(scan);
  if (!text) return false;
  if (
    text.includes('可添加或使用安全密钥') ||
    text.includes('使用安全密钥注册或登录时') ||
    text.includes('保持应用开启')
  ) {
    return false;
  }
  const boxes = scan?.boxes ?? [];
  const hasCancel = boxes.some(b => b.y >= 1150 && /^(取消|Cancel|拒绝)$/i.test(b.text.trim()));
  const hasConfirm = boxes.some(
    b => b.y >= 1150 && /^(确认|Confirm|允许|Allow|继续|登录|验证)$/i.test(b.text.trim())
  );
  if (hasCancel && hasConfirm) return true;
  if (
    /(验证安全密钥|安全密钥登录|身份验证|授权登录|登录到|应用名称|账户名称|确认登录|确认验证)/.test(
      text
    )
  ) {
    return true;
  }
  return false;
}

function looksLikeLoadingScreen(scan: OcrScanPayload | null): boolean {
  const text = compactText(scan);
  return /加载中|Loading/i.test(text);
}

function parseObservedTotalFromLoading(scan: OcrScanPayload | null): number | null {
  const text = compactText(scan);
  const m = text.match(/加载中[^0-9]*\d+\s*[/／]+\s*(\d+)/);
  if (!m) return null;
  const total = parseInt(m[1], 10);
  return Number.isFinite(total) && total > 0 && total <= 200 ? total : null;
}

function looksLikeSecurityKeyApp(scan: OcrScanPayload | null, rpId: string): boolean {
  const text = compactText(scan);
  if (!text) return false;
  if (looksLikeHomeScreen(scan) || looksLikePinScreen(scan) || looksLikeLockScreen(scan)) {
    return false;
  }
  if (looksLikeAddPrompt(scan)) return false;
  return (
    text.includes('可添加或使用安全密钥') ||
    text.includes('保持应用开启') ||
    text.includes('使用说明') ||
    text.includes('安全密钥未添加') ||
    text.includes('加载中') ||
    text.includes(rpId) ||
    text.includes('安全密钥')
  );
}

function findActionButton(
  scan: OcrScanPayload | null,
  pattern: RegExp,
  minY = 1120
): OcrBox | undefined {
  const boxes = scan?.boxes ?? [];
  return boxes
    .filter(b => b.armCoord && b.y >= minY && pattern.test(b.text.trim()))
    .sort((a, b) => b.y - a.y)[0];
}

function clampArmPoint(pt: { x: number; y: number }): { x: number; y: number } {
  return {
    x: Math.min(231, Math.max(193, Math.round(pt.x))),
    y: Math.min(92, Math.max(25, Math.round(pt.y))),
  };
}

function normalizeForOcrMatch(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[\s_\-·.,，。:：]/g, '')
    .replace(/[oO]/g, '0')
    .replace(/[lI|]/g, '1');
}

function ocrContainsUserName(ocrText: string, expectedUser: string): boolean {
  if (!ocrText) return false;
  if (ocrText.toLowerCase().includes(expectedUser.toLowerCase())) return true;
  const normOcr = normalizeForOcrMatch(ocrText);
  const normExp = normalizeForOcrMatch(expectedUser);
  if (normOcr.includes(normExp)) return true;
  // Also tolerate trailing 3-digit suffix + prefix match when long usernames wrap across lines
  const digitsMatch = expectedUser.match(/(\d{2,4})$/);
  if (digitsMatch && normOcr.includes(digitsMatch[1]) && normOcr.includes('f1d0')) {
    return true;
  }
  return false;
}

function loadLedger(ledgerPath: string, ctx: SuiteContext, rpId: string): CredentialLedger {
  if (fs.existsSync(ledgerPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as CredentialLedger;
      if (Array.isArray(parsed.credentials)) {
        return {
          ...parsed,
          deviceName: ctx.device.name,
          deviceType: ctx.device.deviceType,
          serialNo: ctx.device.serialNo || parsed.serialNo,
          firmwareVersion: ctx.device.firmwareVersion || parsed.firmwareVersion,
          rpId,
        };
      }
    } catch {
      // recreate clean ledger on corrupt file
    }
  }
  return {
    deviceName: ctx.device.name,
    deviceType: ctx.device.deviceType,
    serialNo: ctx.device.serialNo || ctx.device.connectId,
    firmwareVersion: ctx.device.firmwareVersion,
    updatedAt: new Date().toISOString(),
    rpId,
    credentials: [],
  };
}

function saveLedger(ledgerPath: string, ledger: CredentialLedger): void {
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  ledger.updatedAt = new Date().toISOString();
  const tmpPath = `${ledgerPath}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, ledgerPath);
}

function upsertLedgerEntry(ledger: CredentialLedger, entry: StoredCredentialEntry): void {
  const existingIdx = ledger.credentials.findIndex(
    c => c.rpId === entry.rpId && c.userName === entry.userName
  );
  if (existingIdx >= 0) {
    ledger.credentials[existingIdx] = entry;
  } else {
    ledger.credentials.push(entry);
  }
  ledger.credentials.sort((a, b) => (a.index ?? 99999) - (b.index ?? 99999));
}

async function waitForLoadingSettle(
  ctx: SuiteContext,
  rpId: string,
  maxWaitMs = 25_000,
  expectedMaxTotal?: number
): Promise<{ settled: boolean; observedTotal: number | null; lastText: string }> {
  if (ctx.config.confirmMode !== 'auto-arm') {
    await sleep(600);
    return { settled: true, observedTotal: null, lastText: '(manual)' };
  }

  const deadline = Date.now() + maxWaitMs;
  let observedTotal: number | null = null;
  let lastText = '';
  let sawLoading = false;
  let stableFrames = 0;

  // Give Pro 2 enough time after CTAP2 response to enter "加载中...X/N" reload state
  await sleep(550);

  while (Date.now() < deadline) {
    const scan = await ctx.copilot.scanScreen(false);
    lastText = compactText(scan);
    const parsedTotal = parseObservedTotalFromLoading(scan);
    if (
      parsedTotal !== null &&
      (expectedMaxTotal === undefined || parsedTotal <= expectedMaxTotal + 10)
    ) {
      observedTotal = parsedTotal;
    }
    if (looksLikeLoadingScreen(scan)) {
      sawLoading = true;
      stableFrames = 0;
      await sleep(350);
      continue;
    }
    // Require 2 consecutive non-loading frames if loading wasn't observed yet, avoiding transient pre-reload race
    if (!looksLikeAddPrompt(scan) && !looksLikeAuthPrompt(scan)) {
      if (sawLoading) {
        return { settled: true, observedTotal, lastText };
      }
      if (looksLikeSecurityKeyApp(scan, rpId) || lastText.length > 0) {
        stableFrames += 1;
        if (stableFrames >= 2) {
          return { settled: true, observedTotal, lastText };
        }
      }
    }
    await sleep(350);
  }
  return { settled: false, observedTotal, lastText };
}

/**
 * Ensures device is unlocked and inside the「安全密钥」application (new firmware requirement).
 */
async function ensureSecurityKeyAppOpen(
  ctx: SuiteContext,
  rpId: string,
  maxSteps = 12
): Promise<{ ready: boolean; detail: string; observedTotal: number | null }> {
  if (ctx.config.confirmMode !== 'auto-arm') {
    return {
      ready: true,
      detail: '手动确认模式：默认设备已解锁并处于「安全密钥」应用页面',
      observedTotal: null,
    };
  }

  let observedTotal: number | null = null;
  let lastText = '';

  for (let step = 1; step <= maxSteps; step += 1) {
    const scan = await ctx.copilot.scanScreen(false);
    const boxes = scan?.boxes ?? [];
    lastText = compactText(scan);

    if (!scan?.success || boxes.length === 0) {
      ctx.log(`  [安全密钥] 步骤 ${step}：屏幕无内容/息屏，正在双击唤醒...`);
      await ctx.copilot.wakeScreen();
      await sleep(450);
      continue;
    }

    // Stale add/auth confirmation dialog -> cancel cleanly first
    if (looksLikeAddPrompt(scan) || looksLikeAuthPrompt(scan)) {
      const cancelBtn = findActionButton(scan, /^(取消|Cancel|拒绝)$/i);
      const pt = cancelBtn?.armCoord ? clampArmPoint(cancelBtn.armCoord) : { x: 201, y: 94 };
      ctx.log(`  [安全密钥] 步骤 ${step}：检测到残留确认弹窗，点击取消 @ (${pt.x},${pt.y})`);
      await ctx.copilot.tapCalibrated(pt.x, pt.y, 450);
      continue;
    }

    // Lock screen
    if (looksLikeLockScreen(scan)) {
      const unlockBtn = boxes.find(b => b.armCoord && /解锁|unlock/i.test(b.text));
      const pt = unlockBtn?.armCoord ? clampArmPoint(unlockBtn.armCoord) : { x: 212, y: 92 };
      ctx.log(`  [安全密钥] 步骤 ${step}：检测到锁屏，点击解锁 @ (${pt.x},${pt.y})`);
      await ctx.copilot.tapCalibrated(pt.x, pt.y, 500);
      continue;
    }

    // PIN screen
    if (looksLikePinScreen(scan)) {
      ctx.log(`  [安全密钥] 步骤 ${step}：检测到 PIN 键盘，正在自动解锁...`);
      await ctx.copilot.autoEnterPin(new AbortController().signal);
      await sleep(700);
      continue;
    }

    // Loading list inside Security Key app
    if (looksLikeLoadingScreen(scan)) {
      const settle = await waitForLoadingSettle(ctx, rpId, 25_000);
      if (settle.observedTotal !== null) observedTotal = settle.observedTotal;
      lastText = settle.lastText;
      if (settle.settled) {
        return {
          ready: true,
          detail: `设备已处于「安全密钥」应用并完成加载（OCR="${lastText.slice(0, 70)}"）`,
          observedTotal,
        };
      }
      continue;
    }

    // On Home screen -> tap 「安全密钥」 icon/tile
    if (looksLikeHomeScreen(scan)) {
      const tile = boxes.find(b => b.armCoord && /安全密钥/.test(b.text.trim()));
      if (tile?.armCoord) {
        const pt = clampArmPoint(tile.armCoord);
        ctx.log(`  [安全密钥] 步骤 ${step}：当前在主屏，点击「安全密钥」应用入口 @ (${pt.x},${pt.y})`);
        await ctx.copilot.tapCalibrated(pt.x, pt.y, 650);
        continue;
      }
      // Swipe back if on tile page 2
      ctx.log(`  [安全密钥] 步骤 ${step}：主屏未见「安全密钥」入口，尝试右滑切回主屏...`);
      await ctx.copilot.swipeCalibrated(195, 85, 225, 85, 2);
      await sleep(500);
      continue;
    }

    // Already inside Security Key app!
    if (looksLikeSecurityKeyApp(scan, rpId)) {
      return {
        ready: true,
        detail: `已确认设备解锁并处于「安全密钥」应用内（OCR="${lastText.slice(0, 70)}"）`,
        observedTotal,
      };
    }

    // Unknown subpage with back arrow -> return to Home then enter Security Key
    const backBox = boxes.find(
      b => b.armCoord && b.y < 850 && b.x < 550 && /^[←<‹]$/.test(b.text.trim())
    );
    if (backBox?.armCoord) {
      const pt = clampArmPoint(backBox.armCoord);
      ctx.log(`  [安全密钥] 步骤 ${step}：处于其他子页面（"${lastText.slice(0, 40)}"），点击返回 @ (${pt.x},${pt.y})`);
      await ctx.copilot.tapCalibrated(pt.x, pt.y, 500);
      continue;
    }

    await sleep(400);
  }

  return {
    ready: false,
    detail: `在 ${maxSteps} 步内未能确认进入「安全密钥」应用（最后 OCR="${lastText.slice(0, 80)}"）`,
    observedTotal,
  };
}

interface InteractiveFidoFlowResult<T> {
  toolResult: { exitCode: number | null; parsed: T | null; stdout: string; stderr: string };
  promptSeen: boolean;
  promptOcrText: string;
  promptFramePath?: string;
  tapAttempts: number;
  postTapOcrText: string;
  observedTotal: number | null;
}

/**
 * Executes an interactive CTAP2 register or authenticate call paired with closed-loop OCR + mechanical arm tap.
 */
async function runInteractiveFidoAction<T>(opts: {
  ctx: SuiteContext;
  pythonBin: string;
  scriptPath: string;
  args: string[];
  rpId: string;
  actionType: 'register-confirm' | 'register-cancel' | 'auth-confirm';
  promptWaitTimeoutMs?: number;
  settleAfterMs?: number;
  expectedMaxTotal?: number;
  capturePromptFramePath?: string;
}): Promise<InteractiveFidoFlowResult<T>> {
  const {
    ctx,
    pythonBin,
    scriptPath,
    args,
    rpId,
    actionType,
    promptWaitTimeoutMs = 20_000,
    settleAfterMs = 25_000,
    expectedMaxTotal,
    capturePromptFramePath,
  } = opts;

  const handle = spawnFidoTool<T>(pythonBin, scriptPath, args);

  if (ctx.config.confirmMode !== 'auto-arm') {
    const label =
      actionType === 'register-cancel'
        ? '请在硬件设备上点击「取消」拒绝本次添加...'
        : '请在硬件设备上点击「确认」完成本次操作...';
    ctx.log(`  [手动模式] ${label}`);
    const toolResult = await handle.promise;
    return {
      toolResult,
      promptSeen: true,
      promptOcrText: '(manual)',
      tapAttempts: 0,
      postTapOcrText: '(manual)',
      observedTotal: null,
    };
  }

  const isCancel = actionType === 'register-cancel';
  const isAuth = actionType === 'auth-confirm';
  const buttonPattern = isCancel
    ? /^(取消|Cancel|拒绝)$/i
    : isAuth
      ? /^(确认|Confirm|允许|Allow|继续|登录)$/i
      : /^(确认|Confirm)$/i;
  const fallbackCoord = isCancel ? { x: 201, y: 92 } : { x: 223, y: 92 };

  let promptSeen = false;
  let promptOcrText = '';
  let promptFramePath: string | undefined;
  let tapAttempts = 0;
  let missingBtnFrames = 0;
  let lastTapAt = 0;
  const pollDeadline = Date.now() + promptWaitTimeoutMs;

  await sleep(320);

  while (!handle.isSettled() && Date.now() < pollDeadline) {
    const scan = await ctx.copilot.scanScreen(false);
    if (handle.isSettled()) break;

    const text = compactText(scan);
    if (!scan?.success || !scan.boxes || scan.boxes.length === 0) {
      await sleep(250);
      continue;
    }

    // If screen unexpectedly locked while waiting, unlock immediately
    if (looksLikePinScreen(scan)) {
      await ctx.copilot.autoEnterPin(new AbortController().signal);
      await sleep(400);
      continue;
    }
    if (looksLikeLockScreen(scan)) {
      await ctx.copilot.tapCalibrated(212, 92, 450);
      continue;
    }

    const promptMatched = isAuth
      ? looksLikeAuthPrompt(scan) || looksLikeAddPrompt(scan)
      : looksLikeAddPrompt(scan);

    if (promptMatched) {
      if (!promptSeen) {
        promptSeen = true;
        promptOcrText = text;
        if (capturePromptFramePath) {
          const frame = await ctx.copilot.captureFrame();
          if (frame.ok && frame.buffer) {
            fs.mkdirSync(path.dirname(capturePromptFramePath), { recursive: true });
            fs.writeFileSync(capturePromptFramePath, frame.buffer);
            promptFramePath = capturePromptFramePath;
          }
        }
      }

      // Avoid double-tapping too quickly while device is already processing the first tap
      if (tapAttempts > 0 && Date.now() - lastTapAt < 2600) {
        await sleep(250);
        continue;
      }

      const btn = findActionButton(scan, buttonPattern);
      let targetPt: { x: number; y: number } | null = null;
      if (btn?.armCoord) {
        targetPt = clampArmPoint(btn.armCoord);
      } else {
        missingBtnFrames += 1;
        if (missingBtnFrames >= 2) {
          targetPt = { ...fallbackCoord };
        }
      }

      if (targetPt && tapAttempts < 4) {
        // Gentle upward nudge on retries in case bottom bezel affected capacitive contact
        const nudgedY = Math.max(88, targetPt.y - Math.min(tapAttempts, 2) * 2);
        tapAttempts += 1;
        lastTapAt = Date.now();
        ctx.log(
          `  [机械臂] 点击「${isCancel ? '取消' : '确认'}」@ (${targetPt.x},${nudgedY})${
            tapAttempts > 1 ? `（第 ${tapAttempts} 次重试）` : ''
          }`
        );
        await ctx.copilot.tapCalibrated(targetPt.x, nudgedY, 240);
        continue;
      }
    }

    await sleep(240);
  }

  const toolResult = await handle.promise;

  // Capture immediate post-action screen & wait for "加载中...0/N" list reload to finish cleanly
  let postTapOcrText = '';
  let observedTotal: number | null = null;
  if (isCancel) {
    // Capture toast "安全密钥未添加" quickly before it fades
    const toastScan = await ctx.copilot.scanScreen(false);
    postTapOcrText = compactText(toastScan);
    await sleep(600);
  } else {
    const settle = await waitForLoadingSettle(ctx, rpId, settleAfterMs, expectedMaxTotal);
    postTapOcrText = settle.lastText;
    observedTotal = settle.observedTotal;
  }

  return {
    toolResult,
    promptSeen,
    promptOcrText,
    promptFramePath,
    tapAttempts,
    postTapOcrText,
    observedTotal,
  };
}

export const securityKeySuite: TestSuiteDefinition = {
  id: 'security-key',
  title: '安全密钥（FIDO2 / CTAP2）批量添加与核验',
  description:
    '通过 USB HID CTAP2 协议配合机械臂视觉闭环，验证 Pro 2 / Neo 在解锁并开启「安全密钥」应用状态下的驻留密钥批量注册、取消拒绝、抽样认证与列表落盘核验。',
  category: 'security',
  interactive: true,

  async run(ctx: SuiteContext): Promise<CaseResult[]> {
    const cases: CaseResult[] = [];
    const suiteId = 'security-key';
    const count = Math.max(0, ctx.config.fidoCount ?? 50);
    const startIndex = Math.max(1, ctx.config.fidoStartIndex ?? 1);
    const rpId = (ctx.config.fidoRpId || 'webauthn.io').trim();
    const prefix = ctx.config.fidoPrefix || 'qa_fido_';
    const includeNegative = Boolean(ctx.config.fidoIncludeNegative);
    const verifyAuth = Boolean(ctx.config.fidoVerifyAuth);
    const testLimit = Boolean(ctx.config.fidoTestLimit);
    const testDelete = Boolean(ctx.config.fidoTestDelete);
    const testGate = Boolean(ctx.config.fidoTestGate);
    const testPagination = Boolean(ctx.config.fidoTestPagination);
    const testSpecialUsers = Boolean(ctx.config.fidoTestSpecialUsers);
    const { pythonBin, scriptPath } = resolveFidoHelperPaths(ctx.config.fidoPythonBin);

    if (ctx.config.dryRun) {
      const endIndex = count > 0 ? startIndex + count - 1 : startIndex;
      const sampleUserStart = `${prefix}${String(startIndex).padStart(3, '0')}`;
      const sampleUserEnd = `${prefix}${String(endIndex).padStart(3, '0')}`;
      cases.push({
        id: `${suiteId}:dry-run`,
        suite: suiteId,
        name: `演练计划：安全密钥批量添加（${count} 个，RP=${rpId}）`,
        method: 'fido2MakeCredential',
        status: 'SKIP',
        durationMs: 0,
        reason: `演练模式（dry-run）：将探测 CTAP2 getInfo、检查设备「安全密钥」应用在场${
          includeNegative ? '、执行 1 次取消拒绝负向用例' : ''
        }、批量注册 ${count} 个驻留密钥（${sampleUserStart} ~ ${sampleUserEnd}）${
          testLimit ? '、执行超限边界测试（第 N+1 个拒绝拦截）' : ''
        }${testDelete ? '、执行详情/移除取消/移除确认/已删认证失败/删除后恢复注册测试' : ''}${
          testGate ? '、执行退出应用主屏与锁屏前置拦截及解锁恢复测试' : ''
        }${testPagination ? '、执行 60 条列表全量翻页与中间页详情返回测试' : ''}${
          testSpecialUsers ? '、执行中文/Emoji/128字符超长/特殊符号用户名边界测试' : ''
        }${verifyAuth ? '、抽样验证 getAssertion 认证' : ''}并核验最终列表。`,
      });
      return cases;
    }

    if (!fs.existsSync(scriptPath)) {
      cases.push({
        id: `${suiteId}:helper-missing`,
        suite: suiteId,
        name: 'FIDO2 USB HID 辅助脚本检查',
        method: 'fido2_tool.py',
        status: 'FAIL',
        durationMs: 0,
        reason: `未找到 FIDO2 协议工具脚本：${scriptPath}`,
      });
      return cases;
    }

    const safeSerial = (ctx.device.serialNo || ctx.device.connectId || 'unknown').replace(
      /[^a-zA-Z0-9_-]/g,
      '_'
    );
    const ledgerPath = path.join(ctx.config.reportDir, `fido-credentials-${safeSerial}.json`);
    const ledger = loadLedger(ledgerPath, ctx, rpId);

    // ------------------------------------------------------------------
    // Case 1: CTAP2 getInfo capability probe
    // ------------------------------------------------------------------
    {
      const t0 = Date.now();
      const infoHandle = spawnFidoTool<FidoInfoResult>(pythonBin, scriptPath, ['info']);
      const res = await infoHandle.promise;
      const parsed = res.parsed;
      const versions = parsed?.versions ?? [];
      const rkSupported = Boolean(parsed?.options?.rk);
      const ok = Boolean(parsed?.ok && versions.includes('FIDO_2_0') && rkSupported);

      cases.push({
        id: `${suiteId}:ctap2-info`,
        suite: suiteId,
        name: 'FIDO2 USB HID 能力探测（CTAP2 getInfo）',
        method: 'ctap2.getInfo',
        path: parsed?.device ? `${parsed.device.vidHex}:${parsed.device.pidHex}` : 'HID 0xF1D0',
        status: ok ? 'PASS' : 'FAIL',
        durationMs: Date.now() - t0,
        expected: 'FIDO_2_0 + rk=true',
        actual: parsed?.ok
          ? `product=${parsed.device?.product}, versions=[${versions.join(',')}], rk=${rkSupported}, uv=${Boolean(
              parsed.options?.uv
            )}, aaguid=${parsed.aaguid}`
          : parsed?.error || res.stderr || res.stdout || '无返回',
        reason: ok ? undefined : parsed?.error || 'CTAP2 能力探测失败或不支持驻留凭证 (rk)',
        rawPayload: parsed ?? undefined,
      });

      if (!ok) {
        ctx.log(`  [失败] CTAP2 能力探测失败，终止后续安全密钥测试。`);
        return cases;
      }
      ctx.log(
        `  [通过] CTAP2 getInfo：${parsed?.device?.product} (${parsed?.device?.serial})，协议=${versions.join('/')}，rk=true`
      );
    }

    // ------------------------------------------------------------------
    // Case 2: Verify device is unlocked & inside 「安全密钥」 app
    // ------------------------------------------------------------------
    let maxObservedTotal: number | null = null;
    {
      const t0 = Date.now();
      const appCheck = await ensureSecurityKeyAppOpen(ctx, rpId, 12);
      if (appCheck.observedTotal !== null) {
        maxObservedTotal = appCheck.observedTotal;
      }
      cases.push({
        id: `${suiteId}:app-ready`,
        suite: suiteId,
        name: '设备端「安全密钥」应用在场状态检查',
        method: 'ocr.ensureSecurityKeyApp',
        status: appCheck.ready ? 'PASS' : 'FAIL',
        durationMs: Date.now() - t0,
        expected: '设备已解锁并处于「安全密钥」应用内',
        actual: appCheck.detail,
        reason: appCheck.ready ? undefined : appCheck.detail,
      });

      if (!appCheck.ready) {
        ctx.log(`  [失败] ${appCheck.detail}`);
        return cases;
      }
      ctx.log(`  [通过] ${appCheck.detail}`);
    }

    // ------------------------------------------------------------------
    // Case 3 (Optional): Negative test — user taps 「取消」 during registration
    // ------------------------------------------------------------------
    if (includeNegative) {
      const t0 = Date.now();
      const cancelUser = `${prefix}cancel_check`;
      ctx.log(`\n  [负向用例] 测试在设备端点击「取消」拒绝添加驻留密钥 (${cancelUser})...`);
      const flow = await runInteractiveFidoAction<FidoRegisterResult>({
        ctx,
        pythonBin,
        scriptPath,
        args: ['register', '--rp-id', rpId, '--user-name', cancelUser, '--timeout', '25'],
        rpId,
        actionType: 'register-cancel',
      });
      const parsed = flow.toolResult.parsed;
      const rejectedCleanly = Boolean(
        parsed &&
          parsed.ok === false &&
          (parsed.errorCode === 0x27 ||
            parsed.errorName === 'OPERATION_DENIED' ||
            parsed.errorCode === 0x2d)
      );
      const toastSawNotAdded = /安全密钥未添加|未添加/.test(flow.postTapOcrText);
      const passed = rejectedCleanly && flow.promptSeen;

      cases.push({
        id: `${suiteId}:register-cancel`,
        suite: suiteId,
        name: '拒绝添加驻留密钥（点击取消返回错误且不写入）',
        method: 'ctap2.makeCredential(cancel)',
        path: `${rpId}/${cancelUser}`,
        status: passed ? 'PASS' : 'FAIL',
        durationMs: Date.now() - t0,
        expected: '设备返回 OPERATION_DENIED (0x27) 且提示未添加',
        actual: parsed
          ? `error=${parsed.errorName}(${parsed.errorHex || parsed.errorCode}), 弹窗=${
              flow.promptSeen ? '已识别' : '未识别'
            }, 取消后屏显="${flow.postTapOcrText.slice(0, 40)}"${
              toastSawNotAdded ? '（含未添加提示）' : ''
            }`
          : flow.toolResult.stderr || '无返回',
        reason: passed
          ? undefined
          : parsed?.ok
            ? '预期拒绝，但设备意外完成了注册'
            : `拒绝返回异常：${parsed?.error || flow.toolResult.stderr || '未知错误'}`,
        rawPayload: { parsed, promptOcr: flow.promptOcrText, postTapOcr: flow.postTapOcrText },
      });

      if (passed) {
        ctx.log(
          `  [通过] 取消拒绝测试通过：返回 ${parsed?.errorName}(${parsed?.errorHex})，屏显="${flow.postTapOcrText.slice(
            0,
            40
          )}"`
        );
      } else {
        ctx.log(`  [失败] 取消拒绝测试未达预期，尝试恢复应用页面后继续...`);
        await ensureSecurityKeyAppOpen(ctx, rpId, 6);
      }
    }

    // ------------------------------------------------------------------
    // Case 4..N: Batch resident credential registration
    // ------------------------------------------------------------------
    const registeredThisRun: StoredCredentialEntry[] = [];
    const latenciesMs: number[] = [];
    let consecutiveFailures = 0;
    let hitStorageFull = false;

    ctx.log(
      `\n  [批量添加] 开始批量添加 ${count} 个驻留安全密钥（RP=${rpId}，序号 #${startIndex} ~ #${
        startIndex + count - 1
      }）...`
    );

    for (let offset = 0; offset < count; offset += 1) {
      const seq = startIndex + offset;
      const padded = String(seq).padStart(3, '0');
      const userName = `${prefix}${padded}`;
      const t0 = Date.now();

      ctx.log(`  [${offset + 1}/${count}] 注册 #${padded} (${rpId} / ${userName})...`);

      let flow = await runInteractiveFidoAction<FidoRegisterResult>({
        ctx,
        pythonBin,
        scriptPath,
        args: ['register', '--rp-id', rpId, '--user-name', userName, '--timeout', '30'],
        rpId,
        actionType: 'register-confirm',
        promptWaitTimeoutMs: 22_000,
        settleAfterMs: 28_000,
        expectedMaxTotal: seq + 3,
      });

      // Transient recovery retry once (e.g., HID busy / screen briefly locked / missed tap)
      const firstErr = flow.toolResult.parsed;
      const isStorageFull =
        firstErr?.errorCode === 0x28 || firstErr?.errorName === 'KEY_STORE_FULL';
      if (!firstErr?.ok && !isStorageFull) {
        ctx.log(
          `  [重试] #${padded} 首次注册失败（${firstErr?.errorName || firstErr?.error || flow.toolResult.stderr}），检查应用在场状态并重试一次...`
        );
        await ensureSecurityKeyAppOpen(ctx, rpId, 8);
        await sleep(800);
        flow = await runInteractiveFidoAction<FidoRegisterResult>({
          ctx,
          pythonBin,
          scriptPath,
          args: ['register', '--rp-id', rpId, '--user-name', userName, '--timeout', '30'],
          rpId,
          actionType: 'register-confirm',
          promptWaitTimeoutMs: 22_000,
          settleAfterMs: 28_000,
          expectedMaxTotal: seq + 3,
        });
      }

      const parsed = flow.toolResult.parsed;
      const elapsedTotalMs = Date.now() - t0;
      if (flow.observedTotal !== null) {
        maxObservedTotal = Math.max(maxObservedTotal ?? 0, flow.observedTotal);
      }

      if (parsed?.ok && parsed.credId) {
        consecutiveFailures = 0;
        latenciesMs.push(elapsedTotalMs);
        const rpMatched = flow.promptOcrText.toLowerCase().includes(rpId.toLowerCase());
        const userMatched = ocrContainsUserName(flow.promptOcrText, userName);
        const entry: StoredCredentialEntry = {
          index: seq,
          rpId,
          userName,
          credId: parsed.credId,
          signCount: parsed.signCount ?? 0,
          fmt: parsed.fmt,
          aaguid: parsed.aaguid,
          registeredAt: new Date().toISOString(),
          elapsedMs: parsed.elapsedMs ?? elapsedTotalMs,
          observedDeviceTotal: flow.observedTotal ?? undefined,
          source: 'security-key-suite',
        };
        registeredThisRun.push(entry);
        upsertLedgerEntry(ledger, entry);
        saveLedger(ledgerPath, ledger);

        const obsTag = flow.observedTotal !== null ? `, 设备加载计数=${flow.observedTotal}` : '';
        const ocrTag =
          ctx.config.confirmMode === 'auto-arm'
            ? `, 屏显核对=${rpMatched && userMatched ? '一致' : '近似'}`
            : '';

        cases.push({
          id: `${suiteId}:register:${padded}`,
          suite: suiteId,
          name: `添加安全密钥 #${padded}（${userName}）`,
          method: 'ctap2.makeCredential(rk=true)',
          path: `${rpId}/${userName}`,
          status: 'PASS',
          durationMs: elapsedTotalMs,
          expected: '返回有效 credId 且设备完成保存',
          actual: `credId=${parsed.credId.slice(0, 16)}..., signCount=${parsed.signCount}, CTAP耗时=${parsed.elapsedMs}ms${obsTag}${ocrTag}`,
          rawPayload: {
            credId: parsed.credId,
            signCount: parsed.signCount,
            ctapElapsedMs: parsed.elapsedMs,
            observedDeviceTotal: flow.observedTotal,
            promptOcrText: flow.promptOcrText,
            tapAttempts: flow.tapAttempts,
          },
        });

        ctx.log(
          `    ✓ #${padded} 成功（总耗时 ${(elapsedTotalMs / 1000).toFixed(2)}s，CTAP ${parsed.elapsedMs}ms${obsTag}，已累计账本 ${ledger.credentials.length} 个）`
        );
      } else {
        consecutiveFailures += 1;
        const storageFullNow =
          parsed?.errorCode === 0x28 || parsed?.errorName === 'KEY_STORE_FULL';
        if (storageFullNow) hitStorageFull = true;

        const errDesc = parsed
          ? `${parsed.errorName || 'CTAP_ERROR'}(${parsed.errorHex || parsed.errorCode}): ${parsed.error || ''}`
          : flow.toolResult.stderr || flow.toolResult.stdout || '脚本无 JSON 输出';

        cases.push({
          id: `${suiteId}:register:${padded}`,
          suite: suiteId,
          name: `添加安全密钥 #${padded}（${userName}）`,
          method: 'ctap2.makeCredential(rk=true)',
          path: `${rpId}/${userName}`,
          status: 'FAIL',
          durationMs: elapsedTotalMs,
          expected: '返回有效 credId 且设备完成保存',
          actual: errDesc,
          reason: storageFullNow
            ? `设备安全密钥存储已满（${errDesc}）`
            : `注册失败（弹窗=${flow.promptSeen ? '已识别' : '未识别'}，点击=${flow.tapAttempts}次）：${errDesc}`,
          rawPayload: {
            parsed,
            promptOcrText: flow.promptOcrText,
            postTapOcrText: flow.postTapOcrText,
            tapAttempts: flow.tapAttempts,
          },
        });

        ctx.log(`    ✗ #${padded} 失败：${errDesc}`);

        if (hitStorageFull) {
          ctx.log(`  [中止] 设备已返回 KEY_STORE_FULL (0x28)，提前结束剩余批量添加。`);
          break;
        }
        if (consecutiveFailures >= 3) {
          ctx.log(`  [中止] 连续 3 次注册失败，为避免机械臂空转提前中止，请检查设备与连接状态。`);
          break;
        }
      }
    }

    // ------------------------------------------------------------------
    // Case (Optional): 60-key storage limit overflow test (e.g. #061 rejection)
    // ------------------------------------------------------------------
    if (testLimit && !hitStorageFull) {
      const overflowSeq = startIndex + count;
      const overflowPadded = String(overflowSeq).padStart(3, '0');
      const overflowUser = `${prefix}${overflowPadded}`;
      const t0 = Date.now();
      ctx.log(
        `\n  [上限边界] 发起超限注册 #${overflowPadded}（${rpId} / ${overflowUser}），验证 60 个上限拦截...`
      );

      const handle = spawnFidoTool<FidoRegisterResult>(pythonBin, scriptPath, [
        'register',
        '--rp-id',
        rpId,
        '--user-name',
        overflowUser,
        '--timeout',
        '20',
      ]);

      const limitPromptRe = /(已达到|数量限制|上限|已满|最多|存储已满|无法添加|管理.*密钥|limit|full)/i;
      let sawLimitUi = false;
      let limitUiOcr = '';
      let sawAddPrompt = false;
      let addPromptOcr = '';
      let tappedConfirmOnOverflow = false;
      let limitFramePath: string | undefined;

      const captureLimitFrame = async () => {
        if (limitFramePath || ctx.config.confirmMode !== 'auto-arm') return;
        const frame = await ctx.copilot.captureFrame();
        if (frame.ok && frame.buffer) {
          fs.mkdirSync(ctx.config.reportDir, { recursive: true });
          const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
          limitFramePath = path.join(
            ctx.config.reportDir,
            `fido-limit-${overflowPadded}-${safeSerial}-${stamp}.jpg`
          );
          fs.writeFileSync(limitFramePath, frame.buffer);
        }
      };

      if (ctx.config.confirmMode === 'auto-arm') {
        const pollDeadline = Date.now() + 18_000;
        let dismissedLimitModal = false;
        await sleep(320);
        while (!handle.isSettled() && Date.now() < pollDeadline) {
          const scan = await ctx.copilot.scanScreen(false);
          const text = compactText(scan);
          if (text && limitPromptRe.test(text)) {
            if (!sawLimitUi) {
              sawLimitUi = true;
              limitUiOcr = text;
              await captureLimitFrame();
              ctx.log(`  [上限边界] 捕获设备上限提示屏显："${text.slice(0, 90)}"`);
            }
            // Tap 「管理密钥」 / dismiss button so device returns CTAP2 error and jumps to management list
            const dismissBtn = findActionButton(
              scan,
              /^(管理密钥|管理安全密钥|管理FIDO密钥|管理|我知道了|关闭|好的|确定|确认|取消|OK|Close)$/i,
              900
            );
            if (dismissBtn?.armCoord && !dismissedLimitModal) {
              const pt = clampArmPoint(dismissBtn.armCoord);
              dismissedLimitModal = true;
              ctx.log(`  [上限边界] 点击弹窗按钮「${dismissBtn.text.trim()}」@ (${pt.x},${pt.y})`);
              await ctx.copilot.tapCalibrated(pt.x, pt.y, 450);
              continue;
            }
          }
          if (looksLikeAddPrompt(scan) && !sawLimitUi && !tappedConfirmOnOverflow) {
            sawAddPrompt = true;
            addPromptOcr = text;
            await captureLimitFrame();
            const confirmBtn = findActionButton(scan, /^(确认|Confirm)$/i);
            const pt = confirmBtn?.armCoord ? clampArmPoint(confirmBtn.armCoord) : { x: 223, y: 92 };
            tappedConfirmOnOverflow = true;
            ctx.log(
              `  [上限边界] 设备弹出添加确认框，点击「确认」@ (${pt.x},${pt.y}) 验证是否在确认后拦截...`
            );
            await ctx.copilot.tapCalibrated(pt.x, pt.y, 350);
          }
          await sleep(250);
        }
      }

      const res = await handle.promise;
      const parsed = res.parsed;

      // Capture immediate post-response screen (limit modal or toast may appear right after CTAP error)
      let postOcr = '';
      if (ctx.config.confirmMode === 'auto-arm') {
        for (let i = 0; i < 4; i += 1) {
          const scan = await ctx.copilot.scanScreen(false);
          const text = compactText(scan);
          postOcr = text;
          if (text && limitPromptRe.test(text)) {
            sawLimitUi = true;
            limitUiOcr = text;
            await captureLimitFrame();
            ctx.log(`  [上限边界] CTAP 返回后捕获上限提示屏显："${text.slice(0, 90)}"`);
            const dismissBtn = findActionButton(
              scan,
              /^(管理密钥|管理安全密钥|管理FIDO密钥|管理|我知道了|关闭|好的|确定|确认|取消|OK|Close)$/i,
              900
            );
            if (dismissBtn?.armCoord) {
              const pt = clampArmPoint(dismissBtn.armCoord);
              ctx.log(`  [上限边界] 退出上限提示，点击「${dismissBtn.text.trim()}」@ (${pt.x},${pt.y})`);
              await ctx.copilot.tapCalibrated(pt.x, pt.y, 500);
            }
            break;
          }
          await sleep(300);
        }
        await captureLimitFrame();
      }

      const settleAfterOverflow = await waitForLoadingSettle(ctx, rpId, 12_000, overflowSeq);
      const overflowAppearedInList = ocrContainsUserName(settleAfterOverflow.lastText, overflowUser);
      const isKeyStoreFull =
        parsed?.errorCode === 0x28 || parsed?.errorName === 'KEY_STORE_FULL';
      const rejectedCleanly = Boolean(
        parsed && parsed.ok === false && !parsed.timedOut && parsed.errorCode !== -1
      );
      const passed = rejectedCleanly && !overflowAppearedInList;

      cases.push({
        id: `${suiteId}:limit-overflow:${overflowPadded}`,
        suite: suiteId,
        name: `上限边界验证：第 ${overflowSeq} 个安全密钥超限拦截（${overflowUser}）`,
        method: 'ctap2.makeCredential(overflow)',
        path: `${rpId}/${overflowUser}`,
        status: passed ? 'PASS' : 'FAIL',
        durationMs: Date.now() - t0,
        expected: '返回 KEY_STORE_FULL (0x28) 等拒绝错误，且不新增第 61 条记录',
        actual: parsed?.ok
          ? `意外成功写入第 ${overflowSeq} 条！credId=${parsed.credId?.slice(0, 16)}...`
          : `error=${parsed?.errorName || 'UNKNOWN'}(${parsed?.errorHex || parsed?.errorCode})${
              isKeyStoreFull ? ' [精准 KEY_STORE_FULL]' : ''
            }, 上限屏显=${sawLimitUi ? `"${limitUiOcr.slice(0, 35)}"` : '未见弹窗'}, 确认框=${
              sawAddPrompt ? '出现' : '未出现(前置拦截)'
            }, 列表无超限项=${!overflowAppearedInList}`,
        reason: passed
          ? undefined
          : parsed?.ok
            ? `P0 缺陷：已达上限后仍允许写入第 ${overflowSeq} 个安全密钥`
            : `超限注册未按预期返回标准 CTAP 拒绝：${parsed?.error || res.stderr || '无返回'}`,
        rawPayload: {
          parsed,
          sawLimitUi,
          limitUiOcr,
          sawAddPrompt,
          addPromptOcr,
          tappedConfirmOnOverflow,
          postOcr,
          finalListOcr: settleAfterOverflow.lastText,
          limitFramePath,
        },
      });

      if (passed) {
        ctx.log(
          `  [通过] 上限边界拦截成功：${parsed?.errorName}(${parsed?.errorHex})，上限提示=${
            sawLimitUi ? limitUiOcr.slice(0, 50) : '无额外弹窗（直接协议拒绝）'
          }`
        );
      } else {
        ctx.log(`  [失败] 上限边界用例未通过，请查看报告详情与截图 ${limitFramePath || ''}`);
      }
    }

    // ------------------------------------------------------------------
    // Case (Optional): Detail view, delete-cancel, delete-confirm, deleted-cred auth failure, and re-add to cap
    // ------------------------------------------------------------------
    if (testDelete) {
      const saveSnap = async (tag: string): Promise<string | undefined> => {
        if (ctx.config.confirmMode !== 'auto-arm') return undefined;
        const frame = await ctx.copilot.captureFrame();
        if (!frame.ok || !frame.buffer) return undefined;
        fs.mkdirSync(ctx.config.reportDir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const fp = path.join(ctx.config.reportDir, `fido-${tag}-${safeSerial}-${stamp}.jpg`);
        fs.writeFileSync(fp, frame.buffer);
        return fp;
      };

      await ensureSecurityKeyAppOpen(ctx, rpId, 8);
      const listScan = await ctx.copilot.scanScreen(false);
      const listBoxes = listScan?.boxes ?? [];

      // Find top visible credential row (highest Y >= 820 matching prefix)
      const userBoxes = listBoxes
        .filter(b => b.armCoord && b.y >= 820 && b.y <= 1500 && b.text.toLowerCase().includes(prefix.toLowerCase()))
        .sort((a, b) => a.y - b.y);
      const targetBox = userBoxes[0];
      const targetUser = targetBox?.text.trim() || ledger.credentials[ledger.credentials.length - 1]?.userName || '';
      const targetEntry =
        ledger.credentials.find(c => c.rpId === rpId && c.userName === targetUser) ??
        ledger.credentials.find(c => c.userName === targetUser);

      // 1) Open detail page
      let detailReady = false;
      let detailOcr = '';
      {
        const t0 = Date.now();
        if (targetBox?.armCoord && ctx.config.confirmMode === 'auto-arm') {
          const pt = clampArmPoint(targetBox.armCoord);
          ctx.log(`\n  [删除测试] 1/5 点击列表首条凭证「${targetUser}」@ (${pt.x},${pt.y}) 进入详情页...`);
          await ctx.copilot.tapCalibrated(pt.x, pt.y, 550);
          for (let attempt = 0; attempt < 4; attempt += 1) {
            const scan = await ctx.copilot.scanScreen(false);
            detailOcr = compactText(scan);
            if (detailOcr.includes('移除') && (detailOcr.includes('应用名称') || detailOcr.includes('账户名称'))) {
              detailReady = true;
              break;
            }
            await sleep(350);
          }
        }
        const fieldsOk =
          detailReady &&
          detailOcr.toLowerCase().includes(rpId.toLowerCase()) &&
          ocrContainsUserName(detailOcr, targetUser);
        cases.push({
          id: `${suiteId}:delete:detail`,
          suite: suiteId,
          name: `凭证详情页字段核验（${targetUser || '未知'}）`,
          method: 'ui.credentialDetail',
          path: `${rpId}/${targetUser}`,
          status: fieldsOk ? 'PASS' : 'FAIL',
          durationMs: Date.now() - t0,
          expected: `显示应用名称(${rpId})、账户名称(${targetUser})与「移除」按钮`,
          actual: detailOcr ? `OCR="${detailOcr.slice(0, 75)}"` : '未进入详情页',
          reason: fieldsOk ? undefined : `详情页字段未匹配（OCR="${detailOcr.slice(0, 80)}"）`,
          rawPayload: { targetUser, detailOcr },
        });
      }

      // 2) Delete secondary confirmation -> Cancel (should NOT delete)
      if (detailReady) {
        const t0 = Date.now();
        ctx.log(`  [删除测试] 2/5 点击「移除」触发二次确认，并点击「取消」验证不删除...`);
        const dScan = await ctx.copilot.scanScreen(false);
        const rmBtn = findActionButton(dScan, /^移除$/, 1300);
        const rmPt = rmBtn?.armCoord ? clampArmPoint(rmBtn.armCoord) : { x: 212, y: 92 };
        await ctx.copilot.tapCalibrated(rmPt.x, rmPt.y, 550);

        let modalOcr = '';
        let modalSeen = false;
        let cancelPt: { x: number; y: number } = { x: 203, y: 68 };
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const mScan = await ctx.copilot.scanScreen(false);
          modalOcr = compactText(mScan);
          if (modalOcr.includes('移除安全密钥') || modalOcr.includes('永久移除')) {
            modalSeen = true;
            const cBtn = (mScan?.boxes ?? []).find(
              b => b.armCoord && b.y >= 1050 && b.y <= 1400 && /^取消$/.test(b.text.trim())
            );
            if (cBtn?.armCoord) cancelPt = clampArmPoint(cBtn.armCoord);
            break;
          }
          await sleep(350);
        }

        let modalFramePath: string | undefined;
        if (modalSeen) {
          modalFramePath = await saveSnap('delete-modal');
          ctx.log(`  [机械臂] 二次确认弹窗点击「取消」@ (${cancelPt.x},${cancelPt.y})`);
          await ctx.copilot.tapCalibrated(cancelPt.x, cancelPt.y, 550);
        }

        let afterCancelOcr = '';
        let returnedToDetail = false;
        for (let attempt = 0; attempt < 4; attempt += 1) {
          const aScan = await ctx.copilot.scanScreen(false);
          afterCancelOcr = compactText(aScan);
          if (
            !afterCancelOcr.includes('移除安全密钥') &&
            afterCancelOcr.includes('移除') &&
            ocrContainsUserName(afterCancelOcr, targetUser)
          ) {
            returnedToDetail = true;
            break;
          }
          await sleep(300);
        }

        const ok = modalSeen && returnedToDetail;
        cases.push({
          id: `${suiteId}:delete:cancel`,
          suite: suiteId,
          name: `移除二次确认 — 点击「取消」保留凭证（${targetUser}）`,
          method: 'ui.deleteCancel',
          path: `${rpId}/${targetUser}`,
          status: ok ? 'PASS' : 'FAIL',
          durationMs: Date.now() - t0,
          expected: '弹出「移除安全密钥？」二次确认，点击取消后返回详情页且记录保留',
          actual: `弹窗=${modalSeen ? '已弹出' : '未弹出'}, 返回详情=${returnedToDetail}, OCR="${afterCancelOcr.slice(
            0,
            45
          )}"`,
          reason: ok ? undefined : `取消移除校验失败（modal="${modalOcr.slice(0, 50)}", after="${afterCancelOcr.slice(0, 50)}"）`,
          rawPayload: { modalOcr, afterCancelOcr, modalFramePath },
        });
      }

      // 3) Delete secondary confirmation -> Confirm Delete (permanently remove)
      let deleteSucceeded = false;
      let deletedCredId = targetEntry?.credId || '';
      if (detailReady) {
        const t0 = Date.now();
        ctx.log(`  [删除测试] 3/5 再次点击「移除」并在二次确认弹窗点击「移除」执行删除...`);
        const dScan = await ctx.copilot.scanScreen(false);
        const rmBtn = findActionButton(dScan, /^移除$/, 1300);
        const rmPt = rmBtn?.armCoord ? clampArmPoint(rmBtn.armCoord) : { x: 212, y: 92 };
        await ctx.copilot.tapCalibrated(rmPt.x, rmPt.y, 550);

        let confirmRmPt: { x: number; y: number } = { x: 223, y: 68 };
        let modalSeen = false;
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const mScan = await ctx.copilot.scanScreen(false);
          const mText = compactText(mScan);
          if (mText.includes('移除安全密钥') || mText.includes('永久移除')) {
            modalSeen = true;
            const rBtn = (mScan?.boxes ?? []).find(
              b => b.armCoord && b.y >= 1050 && b.y <= 1400 && b.x >= 480 && /^(移除|确定|确认)$/.test(b.text.trim())
            );
            if (rBtn?.armCoord) confirmRmPt = clampArmPoint(rBtn.armCoord);
            break;
          }
          await sleep(350);
        }

        let toastText = '';
        let observedAfterDelete: number | null = null;
        let postDeleteListOcr = '';

        if (modalSeen) {
          ctx.log(`  [机械臂] 二次确认弹窗点击「移除」@ (${confirmRmPt.x},${confirmRmPt.y})`);
          await ctx.copilot.tapCalibrated(confirmRmPt.x, confirmRmPt.y, 550);

          const deadline = Date.now() + 24_000;
          let sawLoading = false;
          let stableRemovedFrames = 0;
          while (Date.now() < deadline) {
            const pScan = await ctx.copilot.scanScreen(false);
            const pText = compactText(pScan);
            if (/安全密钥已移除|已移除|移除成功/.test(pText) && !toastText) {
              toastText = pText;
            }
            const parsedN = parseObservedTotalFromLoading(pScan);
            if (parsedN !== null && parsedN <= 65) {
              observedAfterDelete = parsedN;
            }
            // Tap "完成" if firmware displays a completion button
            const doneBtn = findActionButton(pScan, /^(完成|好的|确定|Done)$/i, 1000);
            if (doneBtn?.armCoord) {
              const dPt = clampArmPoint(doneBtn.armCoord);
              ctx.log(`  [机械臂] 删除完成页点击「${doneBtn.text.trim()}」@ (${dPt.x},${dPt.y})`);
              await ctx.copilot.tapCalibrated(dPt.x, dPt.y, 450);
              continue;
            }
            if (looksLikeLoadingScreen(pScan)) {
              sawLoading = true;
              stableRemovedFrames = 0;
              await sleep(350);
              continue;
            }
            const onCleanList =
              pText.includes('安全密钥') &&
              !pText.includes('移除安全密钥') &&
              !pText.includes('账户名称') &&
              (pText.includes(rpId) || pText.includes('可添加或使用安全密钥'));
            if (onCleanList) {
              // Do not exit early on the transient pre-reload frame that still shows targetUser
              const stillHasTarget = ocrContainsUserName(pText, targetUser);
              if (sawLoading && !stillHasTarget) {
                postDeleteListOcr = pText;
                break;
              }
              if (!stillHasTarget) {
                stableRemovedFrames += 1;
                if (stableRemovedFrames >= 2) {
                  postDeleteListOcr = pText;
                  break;
                }
              }
            }
            await sleep(350);
          }
          if (!postDeleteListOcr) {
            const finalScan = await ctx.copilot.scanScreen(false);
            postDeleteListOcr = compactText(finalScan);
          }
        }

        const removedFromList = Boolean(
          postDeleteListOcr && !ocrContainsUserName(postDeleteListOcr, targetUser)
        );
        deleteSucceeded = modalSeen && removedFromList;
        if (deleteSucceeded) {
          ledger.credentials = ledger.credentials.filter(
            c => !(c.rpId === rpId && c.userName === targetUser)
          );
          saveLedger(ledgerPath, ledger);
        }

        cases.push({
          id: `${suiteId}:delete:confirm`,
          suite: suiteId,
          name: `移除二次确认 — 永久删除凭证（${targetUser}）`,
          method: 'ui.deleteConfirm',
          path: `${rpId}/${targetUser}`,
          status: deleteSucceeded ? 'PASS' : 'FAIL',
          durationMs: Date.now() - t0,
          expected: `成功移除 ${targetUser}，返回列表且不再显示该条目（总数 -1）`,
          actual: `列表已移除=${removedFromList}${
            observedAfterDelete !== null ? `, 设备加载计数=${observedAfterDelete}` : ''
          }${toastText ? `, 提示="${toastText.slice(0, 30)}"` : ''}, 当前列表="${postDeleteListOcr.slice(
            0,
            45
          )}"`,
          reason: deleteSucceeded ? undefined : `删除凭证校验失败（listOcr="${postDeleteListOcr.slice(0, 80)}"）`,
          rawPayload: { toastText, observedAfterDelete, postDeleteListOcr },
        });
      }

      // 4) Deleted credential authentication verification:
      //    4a) Discoverable / resident credential lookup (allow_list empty) MUST fail with NO_CREDENTIALS & no popup
      //    4b) Explicit allow_list with deleted wrapped credId (diagnostic check for stateless Trezor/OneKey credId behavior)
      if (deleteSucceeded) {
        // 4a: Discoverable (allow_list empty) for this RP
        {
          const t0 = Date.now();
          ctx.log(
            `  [删除测试] 4a/5 无 allow_list（驻留凭证发现模式）认证 ${rpId}，验证已删驻留凭证无法被发现...`
          );
          const discHandle = spawnFidoTool<FidoAuthResult>(pythonBin, scriptPath, [
            'authenticate',
            '--rp-id',
            rpId,
            '--timeout',
            '10',
          ]);
          let unexpectedPrompt = false;
          let seenOcr = '';
          if (ctx.config.confirmMode === 'auto-arm') {
            const checkDeadline = Date.now() + 7_000;
            await sleep(300);
            while (!discHandle.isSettled() && Date.now() < checkDeadline) {
              const scan = await ctx.copilot.scanScreen(false);
              seenOcr = compactText(scan);
              if (looksLikeAuthPrompt(scan)) {
                unexpectedPrompt = true;
                const cancelBtn = findActionButton(scan, /^(取消|Cancel)$/i);
                const cPt = cancelBtn?.armCoord
                  ? clampArmPoint(cancelBtn.armCoord)
                  : { x: 201, y: 92 };
                await ctx.copilot.tapCalibrated(cPt.x, cPt.y, 350);
                break;
              }
              await sleep(250);
            }
          }
          const discRes = await discHandle.promise;
          const dParsed = discRes.parsed;
          const isNoCreds =
            dParsed?.errorCode === 0x2e || dParsed?.errorName === 'NO_CREDENTIALS';
          const ok = Boolean(dParsed && dParsed.ok === false && !unexpectedPrompt);
          cases.push({
            id: `${suiteId}:delete:auth-discoverable-rejected`,
            suite: suiteId,
            name: `已移除驻留凭证发现模式认证应失败（${rpId} / 无 allow_list）`,
            method: 'ctap2.getAssertion(discoverable,deleted)',
            path: `${rpId}/${targetUser}`,
            status: ok ? 'PASS' : 'FAIL',
            durationMs: Date.now() - t0,
            expected: '设备不弹出确认页，直接返回 NO_CREDENTIALS (0x2E)',
            actual: dParsed?.ok
              ? `异常通过！signCount=${dParsed.signCount}`
              : `error=${dParsed?.errorName || 'UNKNOWN'}(${dParsed?.errorHex || dParsed?.errorCode})${
                  isNoCreds ? ' [精准 NO_CREDENTIALS]' : ''
                }, 未弹确认框=${!unexpectedPrompt}`,
            reason: ok
              ? undefined
              : unexpectedPrompt
                ? `该 RP 仍存在其他凭证或触发了认证弹窗（OCR="${seenOcr.slice(0, 50)}"）`
                : `驻留发现认证未返回预期错误：${dParsed?.error || discRes.stderr}`,
            rawPayload: { parsed: dParsed, unexpectedPrompt, seenOcr },
          });
        }

        // 4b: Explicit allow_list with deleted credId
        if (deletedCredId) {
          const t0 = Date.now();
          ctx.log(
            `  [删除测试] 4b/5 携带已移除 credId（allow_list）发起认证 ${targetUser}，验证封装 credId 是否仍被接受...`
          );
          const authHandle = spawnFidoTool<FidoAuthResult>(pythonBin, scriptPath, [
            'authenticate',
            '--rp-id',
            rpId,
            '--cred-id',
            deletedCredId,
            '--timeout',
            '10',
          ]);

          let promptAppeared = false;
          let seenOcr = '';
          if (ctx.config.confirmMode === 'auto-arm') {
            const checkDeadline = Date.now() + 7_000;
            await sleep(300);
            while (!authHandle.isSettled() && Date.now() < checkDeadline) {
              const scan = await ctx.copilot.scanScreen(false);
              seenOcr = compactText(scan);
              if (looksLikeAuthPrompt(scan)) {
                promptAppeared = true;
                // Cancel cleanly so we don't accidentally sign, while recording the prompt evidence!
                const cancelBtn = findActionButton(scan, /^(取消|Cancel)$/i);
                const cPt = cancelBtn?.armCoord
                  ? clampArmPoint(cancelBtn.armCoord)
                  : { x: 201, y: 92 };
                await ctx.copilot.tapCalibrated(cPt.x, cPt.y, 350);
                break;
              }
              await sleep(250);
            }
          }

          const authRes = await authHandle.promise;
          const parsed = authRes.parsed;
          const authRejected = Boolean(parsed && parsed.ok === false && !promptAppeared);
          cases.push({
            id: `${suiteId}:delete:auth-allowlist-rejected`,
            suite: suiteId,
            name: `已移除凭证携带 allow_list 认证校验（${targetUser}）`,
            method: 'ctap2.getAssertion(allow_list,deleted)',
            path: `${rpId}/${targetUser}`,
            status: authRejected ? 'PASS' : 'FAIL',
            durationMs: Date.now() - t0,
            expected: '设备不弹出确认页，CTAP2 返回 NO_CREDENTIALS (0x2E)',
            actual: promptAppeared
              ? `设备仍弹出「使用安全密钥」确认页（已点击取消，返回 ${parsed?.errorName || ''}(${
                  parsed?.errorHex || ''
                })，原因：无状态封装 credId 未校验驻留槽位）`
              : parsed?.ok
                ? `异常通过！signCount=${parsed.signCount}`
                : `error=${parsed?.errorName || 'UNKNOWN'}(${parsed?.errorHex || parsed?.errorCode}), 未弹确认框=true`,
            reason: authRejected
              ? undefined
              : promptAppeared
                ? '已从设备列表移除的驻留凭证，若网站请求携带原 allow_list(credId)，设备仍会解密并弹出确认页'
                : `认证未返回预期错误：${parsed?.error || authRes.stderr}`,
            rawPayload: { parsed, promptAppeared, seenOcr },
          });
        }
      }

      // 5) Re-register a new credential to recover back to 60/60 cap + verify auth + re-hit overflow
      if (deleteSucceeded) {
        const maxExistingIdx = ledger.credentials.reduce(
          (mx, c) => Math.max(mx, c.index ?? 0),
          60
        );
        const reAddIdx = maxExistingIdx + 1;
        const reAddPadded = String(reAddIdx).padStart(3, '0');
        const reAddUser = `${prefix}${reAddPadded}`;
        const t0 = Date.now();
        ctx.log(`  [删除测试] 5/5 满额删除 1 条后重新注册新密钥 ${reAddUser}，验证恢复写入并回到 60 上限...`);

        const reAddFlow = await runInteractiveFidoAction<FidoRegisterResult>({
          ctx,
          pythonBin,
          scriptPath,
          args: ['register', '--rp-id', rpId, '--user-name', reAddUser, '--timeout', '30'],
          rpId,
          actionType: 'register-confirm',
          promptWaitTimeoutMs: 22_000,
          settleAfterMs: 28_000,
          expectedMaxTotal: 65,
        });
        const reParsed = reAddFlow.toolResult.parsed;
        const reAddOk = Boolean(reParsed?.ok && reParsed.credId);

        if (reAddOk && reParsed?.credId) {
          const entry: StoredCredentialEntry = {
            index: reAddIdx,
            rpId,
            userName: reAddUser,
            credId: reParsed.credId,
            signCount: reParsed.signCount ?? 0,
            fmt: reParsed.fmt,
            aaguid: reParsed.aaguid,
            registeredAt: new Date().toISOString(),
            elapsedMs: reParsed.elapsedMs,
            observedDeviceTotal: reAddFlow.observedTotal ?? undefined,
            source: 'delete-recovery-test',
          };
          upsertLedgerEntry(ledger, entry);
          saveLedger(ledgerPath, ledger);
        }

        const appearedAtTop = ocrContainsUserName(reAddFlow.postTapOcrText, reAddUser);
        cases.push({
          id: `${suiteId}:delete:re-register`,
          suite: suiteId,
          name: `删除后恢复可注册至 60 上限（${reAddUser}）`,
          method: 'ctap2.makeCredential(post-delete)',
          path: `${rpId}/${reAddUser}`,
          status: reAddOk ? 'PASS' : 'FAIL',
          durationMs: Date.now() - t0,
          expected: '删除释放槽位后可再次注册成功，总数恢复 60 且列表可见新项',
          actual: reAddOk
            ? `credId=${reParsed?.credId?.slice(0, 16)}..., signCount=${reParsed?.signCount}${
                reAddFlow.observedTotal !== null ? `, 设备加载计数=${reAddFlow.observedTotal}` : ''
              }, 列表可见=${appearedAtTop}`
            : reParsed?.error || reAddFlow.toolResult.stderr || '注册失败',
          reason: reAddOk ? undefined : `删除后重新注册失败：${reParsed?.error || '未知错误'}`,
          rawPayload: {
            parsed: reParsed,
            observedTotal: reAddFlow.observedTotal,
            postTapOcrText: reAddFlow.postTapOcrText,
          },
        });

        // Verify the newly re-added 60th key authenticates cleanly
        if (reAddOk && reParsed?.credId) {
          const tAuth = Date.now();
          ctx.log(`  [删除测试] 附加校验：使用新写入的 ${reAddUser} 发起 CTAP2 getAssertion...`);
          const authFlow = await runInteractiveFidoAction<FidoAuthResult>({
            ctx,
            pythonBin,
            scriptPath,
            args: ['authenticate', '--rp-id', rpId, '--cred-id', reParsed.credId, '--timeout', '25'],
            rpId,
            actionType: 'auth-confirm',
            promptWaitTimeoutMs: 18_000,
            settleAfterMs: 15_000,
          });
          const aParsed = authFlow.toolResult.parsed;
          const aOk = Boolean(aParsed?.ok && aParsed.signatureHex);
          if (aOk && typeof aParsed?.signCount === 'number') {
            const le = ledger.credentials.find(c => c.userName === reAddUser);
            if (le) {
              le.signCount = aParsed.signCount;
              saveLedger(ledgerPath, ledger);
            }
          }
          cases.push({
            id: `${suiteId}:delete:re-register-auth`,
            suite: suiteId,
            name: `新恢复凭证登录认证验证（${reAddUser}）`,
            method: 'ctap2.getAssertion',
            path: `${rpId}/${reAddUser}`,
            status: aOk ? 'PASS' : 'FAIL',
            durationMs: Date.now() - tAuth,
            expected: '新写入的第 60 条凭证可正常认证签名',
            actual: aOk
              ? `signCount=${aParsed?.signCount}, sig=${aParsed?.signatureHex?.slice(0, 16)}..., CTAP耗时=${aParsed?.elapsedMs}ms`
              : aParsed?.error || '认证失败',
            reason: aOk ? undefined : `新恢复凭证认证失败：${aParsed?.error || '未知错误'}`,
            rawPayload: { parsed: aParsed, promptOcrText: authFlow.promptOcrText },
          });
        }
      }
    }

    // ------------------------------------------------------------------
    // Case (Optional): New-firmware precondition gate tests (Home screen outside app & locked device)
    // ------------------------------------------------------------------
    if (testGate) {
      const saveGateSnap = async (tag: string): Promise<string | undefined> => {
        if (ctx.config.confirmMode !== 'auto-arm') return undefined;
        const frame = await ctx.copilot.captureFrame();
        if (!frame.ok || !frame.buffer) return undefined;
        fs.mkdirSync(ctx.config.reportDir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const fp = path.join(ctx.config.reportDir, `fido-gate-${tag}-${safeSerial}-${stamp}.jpg`);
        fs.writeFileSync(fp, frame.buffer);
        return fp;
      };

      const runBlockedProbe = async (
        args: string[],
        label: string,
        snapTag: string
      ): Promise<{
        blocked: boolean;
        promptAppeared: boolean;
        parsed: FidoRegisterResult | FidoAuthResult | null;
        screenOcr: string;
        snapPath?: string;
        durationMs: number;
      }> => {
        const t0 = Date.now();
        ctx.log(`  [前置拦截] ${label}...`);
        const handle = spawnFidoTool<FidoRegisterResult | FidoAuthResult>(pythonBin, scriptPath, args);
        let promptAppeared = false;
        let screenOcr = '';
        let snapPath: string | undefined;

        if (ctx.config.confirmMode === 'auto-arm') {
          const deadline = Date.now() + 9_500;
          await sleep(450);
          while (!handle.isSettled() && Date.now() < deadline) {
            const scan = await ctx.copilot.scanScreen(false);
            screenOcr = compactText(scan);
            if (!snapPath) {
              snapPath = await saveGateSnap(snapTag);
            }
            if (looksLikeAddPrompt(scan) || looksLikeAuthPrompt(scan)) {
              promptAppeared = true;
              const cancelBtn = findActionButton(scan, /^(取消|Cancel)$/i);
              const cPt = cancelBtn?.armCoord ? clampArmPoint(cancelBtn.armCoord) : { x: 201, y: 92 };
              await ctx.copilot.tapCalibrated(cPt.x, cPt.y, 350);
              break;
            }
            await sleep(400);
          }
        }

        const res = await handle.promise;
        if (!snapPath) {
          snapPath = await saveGateSnap(snapTag);
        }
        const parsed = res.parsed;
        const blocked = Boolean((!parsed || parsed.ok === false) && !promptAppeared);
        return {
          blocked,
          promptAppeared,
          parsed,
          screenOcr,
          snapPath,
          durationMs: Date.now() - t0,
        };
      };

      const sampleCred = ledger.credentials[0];

      // Step A: Lock device via USB CLI and verify FIDO2 register + auth are blocked while locked
      let lockedOk = false;
      {
        const t0 = Date.now();
        ctx.log(`\n  [前置拦截] 阶段 A：通过 USB 下发 deviceLock 锁定设备...`);
        const lockRes = await ctx.cli.lock();
        await sleep(900);
        const lockScan = await ctx.copilot.scanScreen(false);
        const lockOcr = compactText(lockScan);
        lockedOk = Boolean(lockRes.ok);
        cases.push({
          id: `${suiteId}:gate:lock-device`,
          suite: suiteId,
          name: '锁定设备进入锁屏状态（deviceLock）',
          method: 'onekey-hw.lock',
          status: lockedOk ? 'PASS' : 'FAIL',
          durationMs: Date.now() - t0,
          expected: '设备成功锁屏',
          actual: lockedOk ? `已锁屏（OCR="${lockOcr.slice(0, 50)}"）` : lockRes.error || '锁屏失败',
          reason: lockedOk ? undefined : lockRes.error || '执行 deviceLock 失败',
        });
      }

      if (lockedOk) {
        const regLock = await runBlockedProbe(
          ['register', '--rp-id', rpId, '--user-name', `${prefix}gate_locked`, '--timeout', '10'],
          '锁屏状态 -> 发起 FIDO2 注册（预期拦截）',
          'locked-register'
        );
        cases.push({
          id: `${suiteId}:gate:locked-register`,
          suite: suiteId,
          name: '锁屏状态下注册被拦截',
          method: 'ctap2.makeCredential(locked)',
          path: `${rpId}/${prefix}gate_locked`,
          status: regLock.blocked ? 'PASS' : 'FAIL',
          durationMs: regLock.durationMs,
          expected: '锁屏时不弹出注册确认框且注册请求被拒绝/忽略',
          actual: `拦截=${regLock.blocked}, 弹窗=${regLock.promptAppeared}, error=${
            regLock.parsed?.errorName || 'NO_RESPONSE'
          }(${regLock.parsed?.errorHex || (regLock.parsed?.errorCode ?? '')}), 屏显="${regLock.screenOcr.slice(
            0,
            35
          )}"`,
          reason: regLock.blocked
            ? undefined
            : regLock.promptAppeared
              ? '锁屏状态仍弹出了注册确认框'
              : '锁屏状态意外完成了注册',
          rawPayload: regLock,
        });

        if (sampleCred?.credId) {
          const authLock = await runBlockedProbe(
            ['authenticate', '--rp-id', sampleCred.rpId, '--cred-id', sampleCred.credId, '--timeout', '10'],
            `锁屏状态 -> 发起 FIDO2 认证 ${sampleCred.userName}（预期拦截）`,
            'locked-auth'
          );
          cases.push({
            id: `${suiteId}:gate:locked-auth`,
            suite: suiteId,
            name: `锁屏状态下认证被拦截（${sampleCred.userName}）`,
            method: 'ctap2.getAssertion(locked)',
            path: `${sampleCred.rpId}/${sampleCred.userName}`,
            status: authLock.blocked ? 'PASS' : 'FAIL',
            durationMs: authLock.durationMs,
            expected: '锁屏时不弹出认证确认框且认证请求被拒绝/忽略',
            actual: `拦截=${authLock.blocked}, 弹窗=${authLock.promptAppeared}, error=${
              authLock.parsed?.errorName || 'NO_RESPONSE'
            }(${authLock.parsed?.errorHex || (authLock.parsed?.errorCode ?? '')}), 屏显="${authLock.screenOcr.slice(
              0,
              35
            )}"`,
            reason: authLock.blocked
              ? undefined
              : authLock.promptAppeared
                ? '锁屏状态仍弹出了认证确认框'
                : '锁屏状态意外完成了认证',
            rawPayload: authLock,
          });
        }
      }

      // Step B: Unlock device with PIN -> lands cleanly on Home screen (OUTSIDE 「安全密钥」 app!)
      let onHomeScreen = false;
      let homeOcr = '';
      {
        const t0 = Date.now();
        ctx.log(`\n  [前置拦截] 阶段 B：PIN 解锁停留在设备主屏（不打开「安全密钥」应用）...`);
        for (let step = 1; step <= 8; step += 1) {
          const scan = await ctx.copilot.scanScreen(false);
          homeOcr = compactText(scan);
          if (!scan?.success || !scan.boxes || scan.boxes.length === 0) {
            await ctx.copilot.wakeScreen();
            await sleep(450);
            continue;
          }
          if (looksLikeHomeScreen(scan)) {
            onHomeScreen = true;
            break;
          }
          if (looksLikeLockScreen(scan)) {
            const unlockBtn = scan.boxes.find(b => b.armCoord && /解锁|unlock/i.test(b.text));
            const pt = unlockBtn?.armCoord ? clampArmPoint(unlockBtn.armCoord) : { x: 212, y: 92 };
            await ctx.copilot.tapCalibrated(pt.x, pt.y, 500);
            continue;
          }
          if (looksLikePinScreen(scan)) {
            await ctx.copilot.autoEnterPin(new AbortController().signal);
            await sleep(800);
            continue;
          }
          await sleep(400);
        }
        cases.push({
          id: `${suiteId}:gate:unlock-to-home`,
          suite: suiteId,
          name: '解锁设备停留在主屏（未打开「安全密钥」应用）',
          method: 'ui.unlockToHome',
          status: onHomeScreen ? 'PASS' : 'FAIL',
          durationMs: Date.now() - t0,
          expected: '设备已解锁并停留在主屏（未进入安全密钥应用）',
          actual: homeOcr ? `OCR="${homeOcr.slice(0, 65)}"` : '未识别到主屏',
          reason: onHomeScreen ? undefined : `解锁后未停留在主屏（当前 OCR="${homeOcr.slice(0, 75)}"）`,
          rawPayload: { homeOcr },
        });
      }

      if (onHomeScreen) {
        const regHome = await runBlockedProbe(
          ['register', '--rp-id', rpId, '--user-name', `${prefix}gate_home`, '--timeout', '10'],
          '主屏已解锁但未打开安全密钥应用 -> 发起 FIDO2 注册（预期拦截）',
          'home-register'
        );
        cases.push({
          id: `${suiteId}:gate:home-register`,
          suite: suiteId,
          name: '已解锁但未打开「安全密钥」应用时注册被拦截（主屏态）',
          method: 'ctap2.makeCredential(outside-app)',
          path: `${rpId}/${prefix}gate_home`,
          status: regHome.blocked ? 'PASS' : 'FAIL',
          durationMs: regHome.durationMs,
          expected: '不弹出添加确认框且注册请求被拒绝/忽略',
          actual: `拦截=${regHome.blocked}, 弹窗=${regHome.promptAppeared}, error=${
            regHome.parsed?.errorName || 'NO_RESPONSE'
          }(${regHome.parsed?.errorHex || (regHome.parsed?.errorCode ?? '')}), 屏显="${regHome.screenOcr.slice(
            0,
            35
          )}"`,
          reason: regHome.blocked
            ? undefined
            : regHome.promptAppeared
              ? '未打开安全密钥应用时仍弹出了注册确认框'
              : '未打开安全密钥应用时意外注册成功',
          rawPayload: regHome,
        });

        if (sampleCred?.credId) {
          const authHome = await runBlockedProbe(
            ['authenticate', '--rp-id', sampleCred.rpId, '--cred-id', sampleCred.credId, '--timeout', '10'],
            `主屏已解锁但未打开安全密钥应用 -> 发起 FIDO2 认证 ${sampleCred.userName}（预期拦截）`,
            'home-auth'
          );
          cases.push({
            id: `${suiteId}:gate:home-auth`,
            suite: suiteId,
            name: `已解锁但未打开「安全密钥」应用时认证被拦截（主屏态，${sampleCred.userName}）`,
            method: 'ctap2.getAssertion(outside-app)',
            path: `${sampleCred.rpId}/${sampleCred.userName}`,
            status: authHome.blocked ? 'PASS' : 'FAIL',
            durationMs: authHome.durationMs,
            expected: '不弹出认证确认框且认证请求被拒绝/忽略',
            actual: `拦截=${authHome.blocked}, 弹窗=${authHome.promptAppeared}, error=${
              authHome.parsed?.errorName || 'NO_RESPONSE'
            }(${authHome.parsed?.errorHex || (authHome.parsed?.errorCode ?? '')}), 屏显="${authHome.screenOcr.slice(
              0,
              35
            )}"`,
            reason: authHome.blocked
              ? undefined
              : authHome.promptAppeared
                ? '未打开安全密钥应用时仍弹出了认证确认框'
                : '未打开安全密钥应用时意外认证成功',
            rawPayload: authHome,
          });
        }
      }

      // Step C: Recovery — open 「安全密钥」 app from Home screen, verify auth recovers cleanly
      {
        const t0 = Date.now();
        ctx.log(`\n  [前置拦截] 阶段 C：从主屏点击进入「安全密钥」应用，验证功能立即恢复...`);
        const recovered = await ensureSecurityKeyAppOpen(ctx, rpId, 16);
        let authRecoveredOk = false;
        let authDetail = recovered.detail;
        if (recovered.ready && sampleCred?.credId) {
          const authFlow = await runInteractiveFidoAction<FidoAuthResult>({
            ctx,
            pythonBin,
            scriptPath,
            args: ['authenticate', '--rp-id', sampleCred.rpId, '--cred-id', sampleCred.credId, '--timeout', '25'],
            rpId: sampleCred.rpId,
            actionType: 'auth-confirm',
            promptWaitTimeoutMs: 18_000,
            settleAfterMs: 15_000,
          });
          const aParsed = authFlow.toolResult.parsed;
          authRecoveredOk = Boolean(aParsed?.ok && aParsed.signatureHex);
          if (authRecoveredOk && typeof aParsed?.signCount === 'number') {
            sampleCred.signCount = aParsed.signCount;
            saveLedger(ledgerPath, ledger);
          }
          authDetail = authRecoveredOk
            ? `已打开应用，${sampleCred.userName} 认证恢复成功（signCount=${aParsed?.signCount}，CTAP=${aParsed?.elapsedMs}ms）`
            : `重入应用=${recovered.ready}，认证失败：${aParsed?.error || authFlow.toolResult.stderr}`;
        }
        cases.push({
          id: `${suiteId}:gate:recover`,
          suite: suiteId,
          name: `打开「安全密钥」应用后认证恢复正常（${sampleCred?.userName || '无'}）`,
          method: 'ctap2.getAssertion(recovered)',
          path: sampleCred ? `${sampleCred.rpId}/${sampleCred.userName}` : undefined,
          status: recovered.ready && authRecoveredOk ? 'PASS' : 'FAIL',
          durationMs: Date.now() - t0,
          expected: '从主屏打开安全密钥应用后，FIDO2 认证立即恢复正常',
          actual: authDetail,
          reason: recovered.ready && authRecoveredOk ? undefined : authDetail,
        });
      }
    }

    // ------------------------------------------------------------------
    // Case (Optional): Full multi-page list pagination + mid-page detail return check
    // ------------------------------------------------------------------
    if (testPagination) {
      await ensureSecurityKeyAppOpen(ctx, rpId, 10);

      const savePageSnap = async (tag: string): Promise<string | undefined> => {
        if (ctx.config.confirmMode !== 'auto-arm') return undefined;
        const frame = await ctx.copilot.captureFrame();
        if (!frame.ok || !frame.buffer) return undefined;
        fs.mkdirSync(ctx.config.reportDir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const fp = path.join(ctx.config.reportDir, `fido-page-${tag}-${safeSerial}-${stamp}.jpg`);
        fs.writeFileSync(fp, frame.buffer);
        return fp;
      };

      const scanListPage = async (): Promise<{ items: string[]; boxes: OcrBox[]; text: string }> => {
        let lastText = '';
        let lastBoxes: OcrBox[] = [];
        for (let tries = 0; tries < 4; tries += 1) {
          const scan = await ctx.copilot.scanScreen(false);
          lastText = compactText(scan);
          lastBoxes = scan?.boxes ?? [];
          if (
            lastText.includes('安全密钥') ||
            lastText.toLowerCase().includes(rpId.toLowerCase())
          ) {
            break;
          }
          await sleep(320);
        }
        const items = lastBoxes
          .filter(b => {
            if (b.y < 880 || b.y > 1480 || b.x < 305) return false;
            const t = b.text.trim();
            if (!t || t.length < 2) return false;
            if (t.toLowerCase().includes(rpId.toLowerCase())) return false;
            if (/^webauthn/i.test(t)) return false;
            if (/^[8•·|川]+$/.test(t)) return false;
            return true;
          })
          .sort((a, b) => a.y - b.y)
          .map(b => b.text.trim());
        return { items, boxes: lastBoxes, text: lastText };
      };

      const pageSig = (items: string[]) => items.join('|');

      // 1) Page 1 boundary check: left arrow ← must be disabled (no-op)
      const p1Init = await scanListPage();
      const page1Snap = await savePageSnap('p01');
      {
        const t0 = Date.now();
        ctx.log(
          `\n  [翻页测试] 1/4 首页左边界校验（第 1 页条目：[${p1Init.items.join(', ')}]），点击左侧禁用箭头 ← @ (201,92)...`
        );
        await ctx.copilot.tapCalibrated(201, 92, 520);
        const afterLeft = await scanListPage();
        const stayedOnPage1 =
          p1Init.items.length > 0 && pageSig(afterLeft.items) === pageSig(p1Init.items);
        cases.push({
          id: `${suiteId}:pagination:first-page-boundary`,
          suite: suiteId,
          name: '列表翻页 — 首页左侧「←」禁点边界校验',
          method: 'ui.paginationFirstBoundary',
          status: stayedOnPage1 ? 'PASS' : 'FAIL',
          durationMs: Date.now() - t0,
          expected: '首页点击左侧「←」页面保持不变',
          actual: `首页条目=[${p1Init.items.join(', ')}], 点←后不变=${stayedOnPage1}`,
          reason: stayedOnPage1
            ? undefined
            : `首页点击 ← 后条目变化：[${p1Init.items.join(',')}] -> [${afterLeft.items.join(',')}]`,
          rawPayload: { p1Items: p1Init.items, afterLeftItems: afterLeft.items, page1Snap },
        });
      }

      // 2) Walk forward through ALL pages via → @ (223, 92) until last page reached & → disabled
      const visitedPages: string[][] = [p1Init.items];
      let lastPageSnap: string | undefined;
      {
        const t0 = Date.now();
        ctx.log(`  [翻页测试] 2/4 连续点击「→」全量遍历所有分页直至末页...`);
        let reachedEndCleanly = false;
        let duplicateDetected = false;
        const seenItems = new Set<string>(p1Init.items);

        for (let step = 1; step <= 22; step += 1) {
          await ctx.copilot.tapCalibrated(223, 92, 520);
          const cur = await scanListPage();
          const prevItems = visitedPages[visitedPages.length - 1];
          if (cur.items.length > 0 && pageSig(cur.items) === pageSig(prevItems)) {
            // Right arrow produced identical page => confirmed we are at the last page and → is disabled!
            reachedEndCleanly = true;
            lastPageSnap = await savePageSnap(`p${String(visitedPages.length).padStart(2, '0')}-last`);
            ctx.log(
              `    ✓ 已到达末页（第 ${visitedPages.length} 页），再点「→」保持不变：[${cur.items.join(', ')}]`
            );
            break;
          }
          if (cur.items.length === 0) {
            ctx.log(`    ! 第 ${step + 1} 次翻页 OCR 为空，重试扫描...`);
            await sleep(400);
            const retry = await scanListPage();
            if (retry.items.length > 0 && pageSig(retry.items) !== pageSig(prevItems)) {
              for (const it of retry.items) {
                if (seenItems.has(it)) duplicateDetected = true;
                seenItems.add(it);
              }
              visitedPages.push(retry.items);
              ctx.log(`    第 ${visitedPages.length} 页：[${retry.items.join(', ')}]`);
              continue;
            }
            break;
          }
          for (const it of cur.items) {
            if (seenItems.has(it)) duplicateDetected = true;
            seenItems.add(it);
          }
          visitedPages.push(cur.items);
          ctx.log(`    第 ${visitedPages.length} 页：[${cur.items.join(', ')}]`);
        }

        const lastPageItems = visitedPages[visitedPages.length - 1] ?? [];
        const hasFirstCred = lastPageItems.some(i => /qa_fido_001/i.test(i));
        const ok = visitedPages.length >= 2 && reachedEndCleanly && !duplicateDetected;
        cases.push({
          id: `${suiteId}:pagination:forward-all`,
          suite: suiteId,
          name: `列表翻页 — 全量向后翻页遍历至末页（共 ${visitedPages.length} 页 / ${seenItems.size} 条）`,
          method: 'ui.paginationForwardAll',
          status: ok ? 'PASS' : 'FAIL',
          durationMs: Date.now() - t0,
          expected: '逐页翻完所有条目无重复无卡死，末页点击「→」保持不变',
          actual: `总页数=${visitedPages.length}, 独立条目=${seenItems.size}, 末页禁点=${reachedEndCleanly}, 含最早条目001=${hasFirstCred}, 末页=[${lastPageItems.join(
            ','
          )}]`,
          reason: ok
            ? undefined
            : !reachedEndCleanly
              ? `未在 22 次翻页内收敛到末页（已翻 ${visitedPages.length} 页）`
              : duplicateDetected
                ? '翻页过程中检测到跨页重复条目'
                : '页数不足 2 页',
          rawPayload: {
            totalPages: visitedPages.length,
            uniqueCount: seenItems.size,
            reachedEndCleanly,
            duplicateDetected,
            hasFirstCred,
            pages: visitedPages,
            lastPageSnap,
          },
        });
      }

      // 3) Reverse pagination check (← twice from last page)
      const totalPages = visitedPages.length;
      let currentPageIdx = totalPages - 1;
      if (totalPages >= 3) {
        const t0 = Date.now();
        ctx.log(`  [翻页测试] 3/4 从末页（第 ${totalPages} 页）反向点击「←」两页，验证回翻一致性...`);
        await ctx.copilot.tapCalibrated(201, 92, 520);
        const back1 = await scanListPage();
        currentPageIdx -= 1;
        await ctx.copilot.tapCalibrated(201, 92, 520);
        const back2 = await scanListPage();
        currentPageIdx -= 1;

        const match1 = pageSig(back1.items) === pageSig(visitedPages[totalPages - 2]);
        const match2 = pageSig(back2.items) === pageSig(visitedPages[totalPages - 3]);
        const ok = match1 && match2;
        cases.push({
          id: `${suiteId}:pagination:reverse`,
          suite: suiteId,
          name: `列表翻页 — 末页反向翻页校验（第 ${totalPages} → ${totalPages - 1} → ${totalPages - 2} 页）`,
          method: 'ui.paginationReverse',
          status: ok ? 'PASS' : 'FAIL',
          durationMs: Date.now() - t0,
          expected: '反向点击「←」准确回到前一页且条目完全一致',
          actual: `回退1页匹配=${match1} ([${back1.items.join(',')}]), 回退2页匹配=${match2} ([${back2.items.join(
            ','
          )}])`,
          reason: ok ? undefined : '反向翻页条目与正向遍历记录不一致',
          rawPayload: {
            expectedBack1: visitedPages[totalPages - 2],
            actualBack1: back1.items,
            expectedBack2: visitedPages[totalPages - 3],
            actualBack2: back2.items,
          },
        });
      }

      // 4) Mid-page detail view -> tap ← back -> check whether page position is preserved or reset to Page 1
      if (totalPages >= 3) {
        const t0 = Date.now();
        const midBefore = await scanListPage();
        const targetItem = midBefore.items[0] || '';
        const targetBox = midBefore.boxes.find(
          b => b.armCoord && b.y >= 880 && b.y <= 1480 && b.text.trim() === targetItem
        );
        ctx.log(
          `  [翻页测试] 4/4 在第 ${currentPageIdx + 1} 页点击「${targetItem}」进入详情页再返回，检验页码保持行为...`
        );
        let enteredDetail = false;
        let detailOcr = '';
        let afterReturnItems: string[] = [];

        if (targetBox?.armCoord) {
          const pt = clampArmPoint(targetBox.armCoord);
          await ctx.copilot.tapCalibrated(pt.x, pt.y, 550);
          for (let i = 0; i < 4; i += 1) {
            const dScan = await ctx.copilot.scanScreen(false);
            detailOcr = compactText(dScan);
            if (detailOcr.includes('移除') && (detailOcr.includes('应用名称') || detailOcr.includes('账户名称'))) {
              enteredDetail = true;
              const backBtn = (dScan?.boxes ?? []).find(
                b => b.armCoord && b.y < 850 && b.x < 550 && /^[←<‹]$/.test(b.text.trim())
              );
              const bPt = backBtn?.armCoord ? clampArmPoint(backBtn.armCoord) : { x: 197, y: 30 };
              await ctx.copilot.tapCalibrated(bPt.x, bPt.y, 550);
              break;
            }
            await sleep(300);
          }
          const afterRet = await scanListPage();
          afterReturnItems = afterRet.items;
        }

        const stayedMidPage =
          enteredDetail &&
          afterReturnItems.length > 0 &&
          pageSig(afterReturnItems) === pageSig(midBefore.items);
        const resetToPage1 =
          enteredDetail &&
          afterReturnItems.length > 0 &&
          pageSig(afterReturnItems) === pageSig(p1Init.items);

        cases.push({
          id: `${suiteId}:pagination:mid-page-detail-return`,
          suite: suiteId,
          name: `列表翻页 — 中间页（第 ${currentPageIdx + 1} 页）进详情后返回页码保持校验`,
          method: 'ui.midPageDetailReturn',
          path: targetItem,
          status: stayedMidPage ? 'PASS' : 'FAIL',
          durationMs: Date.now() - t0,
          expected: `从第 ${currentPageIdx + 1} 页进入「${targetItem}」详情并返回后，保持在第 ${
            currentPageIdx + 1
          } 页`,
          actual: stayedMidPage
            ? `保持在第 ${currentPageIdx + 1} 页（[${afterReturnItems.join(',')}]）`
            : resetToPage1
              ? `返回后重置回第 1 页（未保持原页码！当前=[${afterReturnItems.join(',')}]）`
              : `进入详情=${enteredDetail}, 返回后=[${afterReturnItems.join(',')}]`,
          reason: stayedMidPage
            ? undefined
            : resetToPage1
              ? `P1 体验差异：从第 ${currentPageIdx + 1} 页进入详情返回后重置回第 1 页，未保持原翻页位置`
              : `详情返回校验失败（enteredDetail=${enteredDetail}）`,
          rawPayload: {
            midPageNumber: currentPageIdx + 1,
            midBeforeItems: midBefore.items,
            detailOcr,
            afterReturnItems,
            stayedMidPage,
            resetToPage1,
          },
        });

        // Return cleanly to Page 1 if still on a non-first page
        if (!resetToPage1 && currentPageIdx > 0) {
          ctx.log(`  [翻页测试] 正在快速翻回第 1 页...`);
          const backTaps = Array.from({ length: currentPageIdx }, () => ({ x: 201, y: 92 }));
          await ctx.copilot.batchTapCalibrated(backTaps, 180, 550);
        }
      }
    }

    // ------------------------------------------------------------------
    // Case (Optional): Special username boundaries (Chinese, Emoji, 128-char long, special symbols)
    // ------------------------------------------------------------------
    if (testSpecialUsers) {
      await ensureSecurityKeyAppOpen(ctx, rpId, 10);

      const saveSpecialSnap = async (tag: string): Promise<string | undefined> => {
        if (ctx.config.confirmMode !== 'auto-arm') return undefined;
        const frame = await ctx.copilot.captureFrame();
        if (!frame.ok || !frame.buffer) return undefined;
        fs.mkdirSync(ctx.config.reportDir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const fp = path.join(ctx.config.reportDir, `fido-special-${tag}-${safeSerial}-${stamp}.jpg`);
        fs.writeFileSync(fp, frame.buffer);
        return fp;
      };

      const deleteTopCredential = async (): Promise<{ ok: boolean; deletedName: string; observedTotal: number | null }> => {
        const listScan = await ctx.copilot.scanScreen(false);
        const topItem = (listScan?.boxes ?? [])
          .filter(
            b =>
              b.armCoord &&
              b.y >= 880 &&
              b.y <= 1050 &&
              b.x >= 305 &&
              !b.text.toLowerCase().includes(rpId.toLowerCase())
          )
          .sort((a, b) => a.y - b.y)[0];
        const deletedName = topItem?.text.trim() || 'top_item';
        const tapPt = topItem?.armCoord ? clampArmPoint(topItem.armCoord) : { x: 207, y: 48 };
        await ctx.copilot.tapCalibrated(tapPt.x, tapPt.y, 550);

        let onDetail = false;
        for (let i = 0; i < 4; i += 1) {
          const dScan = await ctx.copilot.scanScreen(false);
          if (compactText(dScan).includes('移除')) {
            onDetail = true;
            const rmBtn = findActionButton(dScan, /^移除$/, 1300);
            const rmPt = rmBtn?.armCoord ? clampArmPoint(rmBtn.armCoord) : { x: 212, y: 92 };
            await ctx.copilot.tapCalibrated(rmPt.x, rmPt.y, 550);
            break;
          }
          await sleep(300);
        }
        if (!onDetail) return { ok: false, deletedName, observedTotal: null };

        let confirmed = false;
        for (let i = 0; i < 5; i += 1) {
          const mScan = await ctx.copilot.scanScreen(false);
          const mText = compactText(mScan);
          if (mText.includes('移除安全密钥') || mText.includes('永久移除')) {
            const rBtn = (mScan?.boxes ?? []).find(
              b =>
                b.armCoord &&
                b.y >= 1050 &&
                b.y <= 1400 &&
                b.x >= 480 &&
                /^(移除|确定|确认)$/.test(b.text.trim())
            );
            const cPt = rBtn?.armCoord ? clampArmPoint(rBtn.armCoord) : { x: 223, y: 68 };
            await ctx.copilot.tapCalibrated(cPt.x, cPt.y, 550);
            confirmed = true;
            break;
          }
          await sleep(300);
        }
        if (!confirmed) return { ok: false, deletedName, observedTotal: null };

        // Wait for reload after delete
        const deadline = Date.now() + 20_000;
        let sawLoading = false;
        let observedTotal: number | null = null;
        let stableFrames = 0;
        while (Date.now() < deadline) {
          const pScan = await ctx.copilot.scanScreen(false);
          const pText = compactText(pScan);
          const parsedN = parseObservedTotalFromLoading(pScan);
          if (parsedN !== null && parsedN <= 65) observedTotal = parsedN;
          if (looksLikeLoadingScreen(pScan)) {
            sawLoading = true;
            stableFrames = 0;
            await sleep(350);
            continue;
          }
          if (
            pText.includes('安全密钥') &&
            !pText.includes('移除安全密钥') &&
            !pText.includes('账户名称')
          ) {
            if (sawLoading) break;
            stableFrames += 1;
            if (stableFrames >= 2) break;
          }
          await sleep(350);
        }
        ledger.credentials = ledger.credentials.filter(
          c => !(c.rpId === rpId && c.userName === deletedName)
        );
        saveLedger(ledgerPath, ledger);
        return { ok: true, deletedName, observedTotal };
      };

      // Free 5 slots if ledger/device is near full (>=56) so all 4 special cases + potential 64-char fallback fit cleanly
      const slotsNeeded = 5;
      const tFree = Date.now();
      const freedNames: string[] = [];
      let lastObservedAfterFree: number | null = null;
      ctx.log(`\n  [特殊用户名测试] 预清理顶部 ${slotsNeeded} 条记录，为边界用例腾出存储槽位...`);
      for (let i = 0; i < slotsNeeded; i += 1) {
        const del = await deleteTopCredential();
        if (del.ok) {
          freedNames.push(del.deletedName);
          if (del.observedTotal !== null) lastObservedAfterFree = del.observedTotal;
          ctx.log(
            `    ✓ 已清理 [${i + 1}/${slotsNeeded}] ${del.deletedName}${
              del.observedTotal !== null ? `（剩余 ${del.observedTotal} 条）` : ''
            }`
          );
        } else {
          ctx.log(`    ! 清理第 ${i + 1} 条失败（${del.deletedName}），尝试恢复安全密钥列表页...`);
          await ensureSecurityKeyAppOpen(ctx, rpId, 6);
        }
      }
      cases.push({
        id: `${suiteId}:special:free-slots`,
        suite: suiteId,
        name: `前置槽位准备 — 清理 ${freedNames.length}/${slotsNeeded} 条记录`,
        method: 'ui.freeSlots',
        status: freedNames.length >= 4 ? 'PASS' : 'FAIL',
        durationMs: Date.now() - tFree,
        expected: `清理至少 4 个槽位以容纳特殊用户名用例`,
        actual: `已清理 ${freedNames.length} 条（[${freedNames.join(', ')}]）${
          lastObservedAfterFree !== null ? `，当前设备剩余=${lastObservedAfterFree}` : ''
        }`,
        reason: freedNames.length >= 4 ? undefined : `仅清理了 ${freedNames.length} 条，剩余槽位不足`,
      });

      const specialSpecs: Array<{
        key: string;
        label: string;
        userName: string;
        fallback64?: string;
      }> = [
        {
          key: 'zh-long',
          label: '中文长用户名（20汉字 / 60字节）',
          userName: '测试用户中文长字符串零一二三四五六七八九',
        },
        {
          key: 'emoji',
          label: 'Emoji 混合用户名（4字节 UTF-8）',
          userName: '😀🚀🔐emoji_01',
        },
        {
          key: 'long-128',
          label: '128 字符超长用户名（a×128）',
          userName: 'a'.repeat(128),
          fallback64: 'b'.repeat(64),
        },
        {
          key: 'symbols',
          label: '特殊符号 / HTML 敏感字符用户名',
          userName: `qa_sym_<>&"'@#+/`,
        },
      ];

      for (const spec of specialSpecs) {
        const runSingleSpecial = async (
          caseKey: string,
          caseLabel: string,
          targetUserName: string
        ): Promise<{ regOk: boolean; parsed: FidoRegisterResult | null }> => {
          const t0 = Date.now();
          const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
          const promptShotPath = path.join(
            ctx.config.reportDir,
            `fido-special-${caseKey}-prompt-${safeSerial}-${stamp}.jpg`
          );
          ctx.log(
            `\n  [特殊用户名] 注册 ${caseLabel}（len=${targetUserName.length} chars / ${Buffer.byteLength(
              targetUserName,
              'utf8'
            )} bytes）...`
          );

          const regFlow = await runInteractiveFidoAction<FidoRegisterResult>({
            ctx,
            pythonBin,
            scriptPath,
            args: ['register', '--rp-id', rpId, '--user-name', targetUserName, '--timeout', '30'],
            rpId,
            actionType: 'register-confirm',
            promptWaitTimeoutMs: 22_000,
            settleAfterMs: 28_000,
            expectedMaxTotal: 65,
            capturePromptFramePath: promptShotPath,
          });
          const parsed = regFlow.toolResult.parsed;
          const regOk = Boolean(parsed?.ok && parsed.credId);

          let listShotPath: string | undefined;
          let detailShotPath: string | undefined;
          let detailOcr = '';
          let authOk = false;
          let authParsed: FidoAuthResult | null = null;
          let authPromptShotPath: string | undefined;

          if (regOk && parsed?.credId) {
            listShotPath = await saveSpecialSnap(`${caseKey}-list`);

            // Record in ledger
            upsertLedgerEntry(ledger, {
              rpId,
              userName: targetUserName,
              credId: parsed.credId,
              signCount: parsed.signCount ?? 0,
              fmt: parsed.fmt,
              aaguid: parsed.aaguid,
              registeredAt: new Date().toISOString(),
              elapsedMs: parsed.elapsedMs,
              observedDeviceTotal: regFlow.observedTotal ?? undefined,
              source: `special-${caseKey}`,
            });
            saveLedger(ledgerPath, ledger);

            // Tap top row to open Detail Page & capture photo
            await ctx.copilot.tapCalibrated(207, 48, 550);
            for (let i = 0; i < 4; i += 1) {
              const dScan = await ctx.copilot.scanScreen(false);
              detailOcr = compactText(dScan);
              if (detailOcr.includes('移除') || detailOcr.includes('账户名称')) {
                detailShotPath = await saveSpecialSnap(`${caseKey}-detail`);
                const backBtn = (dScan?.boxes ?? []).find(
                  b => b.armCoord && b.y < 850 && b.x < 550 && /^[←<‹]$/.test(b.text.trim())
                );
                const bPt = backBtn?.armCoord ? clampArmPoint(backBtn.armCoord) : { x: 197, y: 30 };
                await ctx.copilot.tapCalibrated(bPt.x, bPt.y, 550);
                break;
              }
              await sleep(300);
            }

            // Verify CTAP2 getAssertion authentication works with this special username credential
            const authShotTarget = path.join(
              ctx.config.reportDir,
              `fido-special-${caseKey}-auth-${safeSerial}-${stamp}.jpg`
            );
            ctx.log(`  [特殊用户名] 认证核验 ${caseLabel}...`);
            const authFlow = await runInteractiveFidoAction<FidoAuthResult>({
              ctx,
              pythonBin,
              scriptPath,
              args: ['authenticate', '--rp-id', rpId, '--cred-id', parsed.credId, '--timeout', '25'],
              rpId,
              actionType: 'auth-confirm',
              promptWaitTimeoutMs: 18_000,
              settleAfterMs: 15_000,
              capturePromptFramePath: authShotTarget,
            });
            authParsed = authFlow.toolResult.parsed;
            authPromptShotPath = authFlow.promptFramePath;
            authOk = Boolean(authParsed?.ok && authParsed.signatureHex);
          }

          cases.push({
            id: `${suiteId}:special:${caseKey}`,
            suite: suiteId,
            name: `特殊用户名边界：${caseLabel}`,
            method: 'ctap2.makeCredential+detail+auth',
            path: `${rpId}/${targetUserName.slice(0, 24)}${targetUserName.length > 24 ? '…' : ''}`,
            status: regOk && authOk ? 'PASS' : 'FAIL',
            durationMs: Date.now() - t0,
            expected: '注册成功、弹窗/列表/详情正常渲染无崩溃、且可完成 CTAP2 登录认证',
            actual: regOk
              ? `注册通过(credId=${parsed?.credId?.slice(0, 12)}...), 认证=${
                  authOk ? `通过(signCount=${authParsed?.signCount})` : `失败(${authParsed?.errorName})`
                }, 列表OCR="${regFlow.postTapOcrText.slice(0, 40)}"`
              : `注册失败：${parsed?.errorName || 'ERROR'}(${parsed?.errorHex || (parsed?.errorCode ?? '')}) ${
                  parsed?.error || regFlow.toolResult.stderr
                }`,
            reason:
              regOk && authOk
                ? undefined
                : !regOk
                  ? `注册阶段失败（${parsed?.errorName || parsed?.error || '未知错误'}）`
                  : `注册成功但认证失败（${authParsed?.errorName || authParsed?.error || '未知错误'}）`,
            rawPayload: {
              userName: targetUserName,
              charLen: targetUserName.length,
              byteLen: Buffer.byteLength(targetUserName, 'utf8'),
              regParsed: parsed,
              promptOcrText: regFlow.promptOcrText,
              listOcrText: regFlow.postTapOcrText,
              detailOcr,
              authParsed,
              screenshots: {
                prompt: regFlow.promptFramePath,
                list: listShotPath,
                detail: detailShotPath,
                auth: authPromptShotPath,
              },
            },
          });

          return { regOk, parsed };
        };

        const primary = await runSingleSpecial(spec.key, spec.label, spec.userName);
        if (!primary.regOk && spec.fallback64) {
          ctx.log(`  [特殊用户名] 128 字符被拒绝，补充探测 64 字符上限边界（b×64）...`);
          await ensureSecurityKeyAppOpen(ctx, rpId, 6);
          await runSingleSpecial(`${spec.key}-64`, '64 字符上限对比（b×64）', spec.fallback64);
        }
      }
    }

    // ------------------------------------------------------------------
    // Case (Optional): Sampled CTAP2 getAssertion authentication verification
    // ------------------------------------------------------------------
    if (verifyAuth && ledger.credentials.length > 0) {
      const sampleTargets: StoredCredentialEntry[] = [];
      sampleTargets.push(ledger.credentials[0]);
      if (ledger.credentials.length > 1) {
        sampleTargets.push(ledger.credentials[ledger.credentials.length - 1]);
      }

      for (const target of sampleTargets) {
        const t0 = Date.now();
        ctx.log(`\n  [认证抽检] 使用已添加凭证 ${target.userName} 执行 CTAP2 getAssertion 验证...`);
        const authArgs = [
          'authenticate',
          '--rp-id',
          target.rpId,
          '--cred-id',
          target.credId,
          '--timeout',
          '25',
        ];
        let flow = await runInteractiveFidoAction<FidoAuthResult>({
          ctx,
          pythonBin,
          scriptPath,
          args: authArgs,
          rpId: target.rpId,
          actionType: 'auth-confirm',
          promptWaitTimeoutMs: 18_000,
          settleAfterMs: 15_000,
        });
        if (!flow.toolResult.parsed?.ok) {
          ctx.log(
            `  [重试] 认证抽检 ${target.userName} 首次失败（${
              flow.toolResult.parsed?.errorName || flow.toolResult.parsed?.error || flow.toolResult.stderr
            }），等待列表就绪后重试一次...`
          );
          await ensureSecurityKeyAppOpen(ctx, target.rpId, 6);
          await sleep(600);
          flow = await runInteractiveFidoAction<FidoAuthResult>({
            ctx,
            pythonBin,
            scriptPath,
            args: authArgs,
            rpId: target.rpId,
            actionType: 'auth-confirm',
            promptWaitTimeoutMs: 18_000,
            settleAfterMs: 15_000,
          });
        }
        const parsed = flow.toolResult.parsed;
        const prevSignCount = target.signCount;
        const counterOk =
          typeof parsed?.signCount === 'number' && parsed.signCount >= prevSignCount;
        const ok = Boolean(parsed?.ok && parsed.signatureHex && counterOk);

        if (ok && typeof parsed?.signCount === 'number') {
          target.signCount = parsed.signCount;
          saveLedger(ledgerPath, ledger);
        }

        cases.push({
          id: `${suiteId}:auth-sample:${target.userName}`,
          suite: suiteId,
          name: `抽样登录认证验证（${target.userName}）`,
          method: 'ctap2.getAssertion',
          path: `${target.rpId}/${target.userName}`,
          status: ok ? 'PASS' : 'FAIL',
          durationMs: Date.now() - t0,
          expected: `返回有效签名且 signCount >= ${prevSignCount}`,
          actual: parsed?.ok
            ? `signCount=${parsed.signCount}, sig=${parsed.signatureHex?.slice(0, 16)}..., CTAP耗时=${parsed.elapsedMs}ms`
            : parsed?.error || flow.toolResult.stderr || '无返回',
          reason: ok ? undefined : parsed?.error || '认证返回异常或计数器未递增',
          rawPayload: { parsed, promptOcrText: flow.promptOcrText },
        });
      }
    }

    // ------------------------------------------------------------------
    // Final Case: Post-batch state verification, latency stats & visual frame capture
    // ------------------------------------------------------------------
    {
      const t0 = Date.now();
      const settle = await waitForLoadingSettle(ctx, rpId, 25_000);
      if (settle.observedTotal !== null) {
        maxObservedTotal = Math.max(maxObservedTotal ?? 0, settle.observedTotal);
      }

      let framePath: string | undefined;
      if (ctx.config.confirmMode === 'auto-arm') {
        const frame = await ctx.copilot.captureFrame();
        if (frame.ok && frame.buffer) {
          fs.mkdirSync(ctx.config.reportDir, { recursive: true });
          const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
          framePath = path.join(ctx.config.reportDir, `fido-final-${safeSerial}-${stamp}.jpg`);
          fs.writeFileSync(framePath, frame.buffer);
        }
      }

      const avgMs =
        latenciesMs.length > 0
          ? Math.round(latenciesMs.reduce((a, b) => a + b, 0) / latenciesMs.length)
          : 0;
      const minMs = latenciesMs.length > 0 ? Math.min(...latenciesMs) : 0;
      const maxMs = latenciesMs.length > 0 ? Math.max(...latenciesMs) : 0;

      const allRegisteredOk = registeredThisRun.length === count;
      const finalScreenHealthy =
        ctx.config.confirmMode !== 'auto-arm' ||
        settle.lastText.includes(rpId) ||
        settle.lastText.includes('安全密钥');

      const summaryDetail = [
        `本轮成功 ${registeredThisRun.length}/${count}`,
        `账本总计 ${ledger.credentials.length}`,
        maxObservedTotal !== null ? `设备加载计数峰值 ${maxObservedTotal}` : null,
        latenciesMs.length > 0
          ? `单次耗时 平均${(avgMs / 1000).toFixed(2)}s（最快${(minMs / 1000).toFixed(2)}s / 最慢${(
              maxMs / 1000
            ).toFixed(2)}s）`
          : null,
        `凭证账本=${path.basename(ledgerPath)}`,
        framePath ? `实拍图=${path.basename(framePath)}` : null,
      ]
        .filter(Boolean)
        .join('；');

      cases.push({
        id: `${suiteId}:batch-summary`,
        suite: suiteId,
        name: `批量添加完成态与列表展示核验（目标 ${count} 个）`,
        method: 'fido2.batchVerify',
        path: ledgerPath,
        status: allRegisteredOk && finalScreenHealthy ? 'PASS' : 'FAIL',
        durationMs: Date.now() - t0,
        expected: `成功添加 ${count} 个且设备保持在「安全密钥」列表页`,
        actual: summaryDetail,
        reason:
          allRegisteredOk && finalScreenHealthy
            ? undefined
            : !allRegisteredOk
              ? `仅成功添加 ${registeredThisRun.length}/${count} 个`
              : `最终屏显未确认在安全密钥列表页（OCR="${settle.lastText.slice(0, 60)}"）`,
        rawPayload: {
          requestedCount: count,
          succeededCount: registeredThisRun.length,
          ledgerTotal: ledger.credentials.length,
          maxObservedTotal,
          avgLatencyMs: avgMs,
          minLatencyMs: minMs,
          maxLatencyMs: maxMs,
          ledgerPath,
          framePath,
          finalOcrText: settle.lastText,
        },
      });
    }

    return cases;
  },
};
