import { validateMnemonic } from '@scure/bip39';
import { wordlist as englishWordlist } from '@scure/bip39/wordlists/english';

import { SLIP39_WORDLIST, validateSlip39Share } from '../validators/slip39Deriver';

import type { CliPromptEvent } from '../cli/onekeyCli';
import type { ConfirmMode, DeviceModel } from '../types';

export interface OcrBox {
  text: string;
  confidence: number;
  x: number;
  y: number;
  w: number;
  h: number;
  center: { x: number; y: number };
  armCoord?: { x: number; y: number };
}

export interface OcrScanPayload {
  success: boolean;
  message?: string;
  text?: string;
  calibrated?: boolean;
  armConnected?: boolean;
  boxes?: OcrBox[];
  analysis?: {
    pageKind?: string;
    summary?: string;
  };
}

export interface DeviceCopilotOptions {
  mode: ConfirmMode;
  mcpUrl: string;
  pin: string;
  deviceModel: DeviceModel;
  armServerIp?: string;
  armPort?: string;
  viewPos?: { x: number; y: number };
  log?: (msg: string) => void;
}

const POSITIVE_CONFIRM_PATTERNS: RegExp[] = [
  /^(确认|批准|同意|签名|允许|继续|下一步|完成|好的|确定|我知道了|仍然继续|继续签名|确认签名|确认交易|批准交易|立即签名|盲签|信任|启用|开启|确认启用|禁用|停用|确认禁用|确认关闭|进入|访问|确认进入|确认访问|进入隐藏钱包|关闭)$/,
  /^(confirm|approve|sign|allow|continue|next|done|ok|accept|proceed|yes|sign anyway|confirm & sign|trust|enable|turn on|enter|access|disable|turn off)$/i,
  /(确认签名|批准交易|确认交易|点击确认|确认地址|下一步|确认并签名|仍然继续|允许盲签|继续签署|启用密码短语|禁用密码短语|关闭密码短语|访问隐藏钱包|进入隐藏钱包)/,
];

const WIPE_CONFIRM_PATTERNS: RegExp[] = [
  /^(擦除|重置|抹除|删除|重启|立即重启|重新启动|确认重置|确认擦除)$/,
  /^(wipe|reset|erase|reboot|restart)$/i,
];

const HOLD_OR_SLIDE_PATTERNS: RegExp[] = [
  /(长按|按住|滑动|上滑|右滑)/,
  /(hold to|slide to|swipe to|press and hold)/i,
];

const ENGLISH_WORD_SET = new Set<string>(englishWordlist);
const SLIP39_WORD_SET = new Set<string>(SLIP39_WORDLIST);

/** Live-calibrated Neo / Pro2 QWERTY mnemonic input keyboard coordinates (mm, bezel-clamped). */
const NEO_QWERTY_COORDS: Record<string, { x: number; y: number }> = {
  q: { x: 193, y: 78 }, w: { x: 196, y: 78 }, e: { x: 201, y: 78 }, r: { x: 205, y: 78 },
  t: { x: 210, y: 78 }, y: { x: 215, y: 78 }, u: { x: 219, y: 78 }, i: { x: 224, y: 78 },
  o: { x: 228, y: 78 }, p: { x: 231, y: 78 },
  a: { x: 194, y: 85 }, s: { x: 198, y: 85 }, d: { x: 203, y: 85 }, f: { x: 208, y: 85 },
  g: { x: 212, y: 85 }, h: { x: 217, y: 85 }, j: { x: 222, y: 85 }, k: { x: 226, y: 85 },
  l: { x: 230, y: 85 },
  z: { x: 198, y: 92 }, x: { x: 203, y: 92 }, c: { x: 208, y: 92 }, v: { x: 212, y: 92 },
  b: { x: 217, y: 92 }, n: { x: 221, y: 92 }, m: { x: 226, y: 92 },
};

/**
 * Computes the shortest unique prefix (min 3, max 4 chars) for a SLIP39/BIP39 word so the
 * device keyboard narrows down to a single unambiguous autocomplete suggestion.
 */
function shortestUniquePrefix(word: string, wordlist: readonly string[]): string {
  const lower = word.toLowerCase();
  for (let len = Math.min(3, lower.length); len <= Math.min(4, lower.length); len += 1) {
    const prefix = lower.slice(0, len);
    const matches = wordlist.filter(w => w.startsWith(prefix));
    if (matches.length === 1) return prefix;
  }
  return lower.slice(0, Math.min(4, lower.length));
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const dp: number[] = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const tmp = dp[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + cost);
      prev = tmp;
    }
  }
  return dp[b.length];
}

function matchWordFromList(
  raw: string,
  wordlist: readonly string[],
  wordSet: Set<string>
): string | null {
  const cleaned = raw
    .toLowerCase()
    .replace(/1/g, 'l')
    .replace(/0/g, 'o')
    .replace(/[^a-z]/g, '')
    .trim();
  if (cleaned.length < 3) return null;
  if (wordSet.has(cleaned)) return cleaned;
  // Exact 1-edit fallback for minor OCR confusions (e.g. l/i, o/c)
  let best: string | null = null;
  let bestDist = 2;
  for (const w of wordlist) {
    if (Math.abs(w.length - cleaned.length) > 1) continue;
    const d = levenshtein(cleaned, w);
    if (d < bestDist) {
      bestDist = d;
      best = w;
    } else if (d === bestDist && best !== null) {
      // Ambiguous tie at distance 1 -> reject rather than guess
      best = null;
      break;
    }
  }
  return bestDist === 1 ? best : null;
}

/**
 * Attempts single-word RS1024 checksum repair on a 20/33-word SLIP39 candidate list.
 * Since RS1024 has a 30-bit checksum (~1 in 1e9 false positive), any unique single-word
 * Levenshtein<=2 correction that passes RS1024 is mathematically guaranteed accurate.
 */
function repairSlip39ByChecksum(words: string[]): string[] | null {
  if (validateSlip39Share(words.join(' '))) return words;
  const solutions: string[][] = [];
  for (let i = 0; i < words.length; i += 1) {
    const orig = words[i];
    for (const cand of SLIP39_WORDLIST) {
      if (cand === orig || Math.abs(cand.length - orig.length) > 2) continue;
      if (levenshtein(orig, cand) > 2) continue;
      const trial = words.slice();
      trial[i] = cand;
      if (validateSlip39Share(trial.join(' '))) {
        solutions.push(trial);
        if (solutions.length > 1) return null;
      }
    }
  }
  return solutions.length === 1 ? solutions[0] : null;
}

function extractIndexedMnemonicWords(
  boxes: OcrBox[],
  maxWordCount: number,
  wordlist: readonly string[] = englishWordlist,
  wordSet: Set<string> = ENGLISH_WORD_SET
): Map<number, string> {
  const found = new Map<number, string>();
  const bodyBoxes = boxes.filter(b => b.y >= 640 && b.y <= 1560);

  // Pass 1: Combined single or multi-column boxes like "1.often", "5.he1p", "3.academic 13.likely"
  const pairRe = /(\d{1,2})\s*[.、:：)\-\s]\s*([a-zA-Z01]{3,14})/g;
  for (const box of bodyBoxes) {
    for (const m of box.text.trim().matchAll(pairRe)) {
      const idx = parseInt(m[1], 10);
      if (idx < 1 || idx > maxWordCount) continue;
      const word = matchWordFromList(m[2], wordlist, wordSet);
      if (word) found.set(idx, word);
    }
  }

  // Pass 2: Separate index box ("1" or "1.") paired with nearest word box to its right on the same row
  const numBoxes = bodyBoxes.filter(b => /^\d{1,2}\.?$/.test(b.text.trim()));
  const wordBoxes = bodyBoxes.filter(b => /^[a-zA-Z01]{3,14}$/.test(b.text.trim()));
  for (const nb of numBoxes) {
    const idx = parseInt(nb.text.trim().replace(/\.$/, ''), 10);
    if (idx < 1 || idx > maxWordCount || found.has(idx)) continue;
    const candidates = wordBoxes
      .filter(
        wb =>
          Math.abs(wb.center.y - nb.center.y) <= 45 &&
          wb.x >= nb.x + nb.w - 15 &&
          wb.x - (nb.x + nb.w) <= 180
      )
      .sort((a, b) => a.x - b.x);
    if (candidates.length > 0) {
      const word = matchWordFromList(candidates[0].text, wordlist, wordSet);
      if (word) found.set(idx, word);
    }
  }

  return found;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export class DeviceCopilot {
  public readonly mode: ConfirmMode;
  private readonly mcpUrl: string;
  private readonly pin: string;
  private pinOverride: string | null = null;
  private readonly armServerIp?: string;
  private readonly armPort: string;
  private readonly viewPos: { x: number; y: number };
  private readonly log: (msg: string) => void;

  private sessionId: string | null = null;
  private rpcId = 1;
  private initialized = false;
  private busy: Promise<void> = Promise.resolve();
  private allowDestructiveConfirm = false;
  private activePinSignal: AbortSignal | null = null;
  private activeConfirmSignal: AbortSignal | null = null;
  private batchTapSupported: boolean | null = null;

  constructor(opts: DeviceCopilotOptions) {
    this.mode = opts.mode;
    this.mcpUrl = opts.mcpUrl;
    this.pin = opts.pin;
    this.armServerIp = opts.armServerIp;
    this.armPort = opts.armPort ?? 'COM5';
    this.viewPos = opts.viewPos ?? { x: 260, y: 0 };
    this.log = opts.log ?? (msg => process.stderr.write(`${msg}\n`));
  }

  public setAllowDestructiveConfirm(enabled: boolean): void {
    this.allowDestructiveConfirm = enabled;
  }

  /** Temporarily overrides the PIN typed by auto-arm (e.g. for Attach-to-PIN hidden wallet). */
  public setPinOverride(pin: string | null): void {
    this.pinOverride = pin;
  }

  public async checkReady(): Promise<{ ready: boolean; detail: string }> {
    if (this.mode === 'manual') {
      return { ready: true, detail: 'Manual confirmation mode (human operates device)' };
    }
    try {
      await this.ensureMcpInitialized();
      let scan = await this.ocrScan(false);
      if (!scan?.success) {
        return { ready: false, detail: `MCP reachable but ocr-scan failed: ${scan?.message || 'unknown'}` };
      }
      if (!scan.armConnected) {
        this.log(
          `  [auto-arm] Mechanical arm not connected — auto-connecting (${
            this.armServerIp ? `${this.armServerIp} / ` : ''
          }${this.armPort})...`
        );
        const conn = await this.callMcpTool('arm-connect', {
          ...(this.armServerIp ? { serverIP: this.armServerIp } : {}),
          comPort: this.armPort,
        });
        if (!conn?.success) {
          return {
            ready: false,
            detail: `MCP connected, but arm-connect(${this.armPort}) failed: ${conn?.message || 'unknown'}`,
          };
        }
        await this.parkArm();
        scan = await this.ocrScan(false);
      }
      if (!scan?.armConnected) {
        return { ready: false, detail: 'MCP connected, but mechanical arm is NOT connected' };
      }
      if (!scan.calibrated) {
        return { ready: false, detail: 'MCP connected, arm ready, but Homography is NOT calibrated' };
      }
      return {
        ready: true,
        detail: `MCP Auto-Arm ready (${this.mcpUrl}, port=${this.armPort}, calibrated=true, armConnected=true)`,
      };
    } catch (err) {
      return {
        ready: false,
        detail: `Failed to connect to MCP (${this.mcpUrl}): ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /** Resets cached MCP HTTP session state (call after MCP/Electron restart). */
  public resetMcpSession(): void {
    this.initialized = false;
    this.sessionId = null;
  }

  /**
   * Probes MCP + camera frame + mechanical arm health for unattended regression watchdogs.
   */
  public async probeCameraAndArm(): Promise<{
    mcpOk: boolean;
    armConnected: boolean;
    calibrated: boolean;
    boxCount: number;
    textSample: string;
    detail: string;
  }> {
    if (this.mode === 'manual') {
      return {
        mcpOk: true,
        armConnected: true,
        calibrated: true,
        boxCount: 1,
        textSample: '(manual)',
        detail: '手动模式，无需 MCP 摄像头巡检',
      };
    }
    try {
      await this.ensureMcpInitialized();
      const scan = await this.ocrScan(false);
      if (!scan?.success) {
        return {
          mcpOk: false,
          armConnected: false,
          calibrated: false,
          boxCount: 0,
          textSample: '',
          detail: `ocr-scan 失败：${scan?.message || 'unknown'}`,
        };
      }
      const boxes = scan.boxes ?? [];
      const textSample = (scan.text || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      return {
        mcpOk: true,
        armConnected: Boolean(scan.armConnected),
        calibrated: Boolean(scan.calibrated),
        boxCount: boxes.length,
        textSample,
        detail: `armConnected=${Boolean(scan.armConnected)}, calibrated=${Boolean(scan.calibrated)}, boxes=${boxes.length}, text="${textSample}"`,
      };
    } catch (err) {
      return {
        mcpOk: false,
        armConnected: false,
        calibrated: false,
        boxCount: 0,
        textSample: '',
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  public handleCliPrompt(event: CliPromptEvent, signal: AbortSignal): void {
    if (event.type === 'info') return;

    if (this.mode === 'manual') {
      if (event.type === 'pin') {
        this.log('  [device-action] 请在硬件设备上输入 PIN 解锁...');
      } else if (event.type === 'button') {
        this.log('  [device-action] 请在硬件设备上确认当前操作...');
      } else if (event.type === 'passphrase') {
        this.log('  [device-action] 请在硬件设备上输入 Passphrase...');
      }
      return;
    }

    if (event.type === 'pin') {
      if (this.activePinSignal === signal) return;
      this.activePinSignal = signal;
    } else if (event.type === 'button') {
      if (this.activeConfirmSignal === signal) return;
      this.activeConfirmSignal = signal;
    }

    // Serialize physical arm actions so concurrent stderr lines never fight over the arm
    this.busy = this.busy
      .then(async () => {
        if (signal.aborted) return;
        if (event.type === 'pin') {
          try {
            await this.autoEnterPin(signal);
          } finally {
            if (this.activePinSignal === signal) {
              this.activePinSignal = null;
            }
          }
        } else if (event.type === 'button') {
          try {
            await this.autoConfirmLoop(signal);
          } finally {
            if (this.activeConfirmSignal === signal) {
              this.activeConfirmSignal = null;
            }
          }
        }
      })
      .catch(err => {
        if (this.activePinSignal === signal) {
          this.activePinSignal = null;
        }
        if (this.activeConfirmSignal === signal) {
          this.activeConfirmSignal = null;
        }
        this.log(
          `  [auto-arm] Warning: ${err instanceof Error ? err.message : String(err)}`
        );
      });
  }

  public async waitIdle(): Promise<void> {
    await this.busy;
  }

  private async ensureMcpInitialized(): Promise<void> {
    if (this.initialized && this.sessionId) return;
    const res = await fetch(this.mcpUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: this.rpcId++,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'onekey-cli-qa', version: '1.0.0' },
        },
      }),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${this.mcpUrl}`);
    }
    this.sessionId = res.headers.get('mcp-session-id');
    await res.text();

    await fetch(this.mcpUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      }),
    });
    this.initialized = true;
  }

  private async callMcpTool(name: string, args: Record<string, unknown> = {}): Promise<any> {
    await this.ensureMcpInitialized();
    const res = await fetch(this.mcpUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: this.rpcId++,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    const text = await res.text();
    const dataLine = text.split('\n').find(line => line.startsWith('data: '));
    const envelope = JSON.parse(dataLine ? dataLine.slice(6) : text);
    const contentText = envelope?.result?.content?.[0]?.text;
    if (typeof contentText === 'string') {
      try {
        return JSON.parse(contentText);
      } catch {
        return { text: contentText };
      }
    }
    return envelope;
  }

  private async ocrScan(settle = false): Promise<OcrScanPayload | null> {
    const res = await this.callMcpTool('ocr-scan', { settle });
    return res as OcrScanPayload;
  }

  private async moveArm(x: number, y: number): Promise<void> {
    await this.callMcpTool('arm-move', { x: Math.round(x), y: Math.round(y), returnFrame: false });
  }

  private async clickAt(x: number, y: number, depth = 12): Promise<void> {
    await this.fastBatchTap([{ x, y, depth, settleBeforeMs: 110, clickDelayMs: 100, delayAfterMs: 80 }]);
  }

  private getNearParkPos(): { x: number; y: number } {
    // Camera is gantry-mounted: optical homography is calibrated at exact `this.viewPos` (260, 0),
    // so every OCR-preceding park MUST return to exact `this.viewPos`.
    return { x: this.viewPos.x, y: this.viewPos.y };
  }

  public async parkArm(): Promise<void> {
    if (this.mode !== 'auto-arm') return;
    await this.moveArm(this.viewPos.x, this.viewPos.y);
    // Allow physical arm & gantry camera to settle at viewPos before next OCR scan
    await sleep(320);
  }

  /**
   * Executes multiple taps (plus optional near-edge park) in a SINGLE MCP `arm-batch-tap` RPC call,
   * transparently falling back to legacy `arm-move` + `arm-click` if connected to an older MCP server.
   */
  public async fastBatchTap(
    taps: Array<{
      x: number;
      y: number;
      depth?: number;
      settleBeforeMs?: number;
      clickDelayMs?: number;
      delayAfterMs?: number;
    }>,
    parkAfter?: { x: number; y: number; delayAfterMs?: number }
  ): Promise<boolean> {
    if (this.mode !== 'auto-arm' || taps.length === 0) return true;

    if (this.batchTapSupported !== false) {
      const payload = {
        taps: taps.map(t => ({
          x: Math.round(t.x),
          y: Math.round(t.y),
          ...(t.depth !== undefined ? { depth: t.depth } : {}),
          ...(t.settleBeforeMs !== undefined ? { settleBeforeMs: t.settleBeforeMs } : {}),
          ...(t.clickDelayMs !== undefined ? { clickDelayMs: t.clickDelayMs } : {}),
          ...(t.delayAfterMs !== undefined ? { delayAfterMs: t.delayAfterMs } : {}),
        })),
        ...(parkAfter
          ? {
              parkAfter: {
                x: Math.round(parkAfter.x),
                y: Math.round(parkAfter.y),
                ...(parkAfter.delayAfterMs !== undefined
                  ? { delayAfterMs: parkAfter.delayAfterMs }
                  : {}),
              },
            }
          : {}),
      };
      try {
        const res = await this.callMcpTool('arm-batch-tap', payload);
        if (res?.success) {
          this.batchTapSupported = true;
          return true;
        }
        // Only disable batchTapSupported if tool doesn't exist on server
        const errMsg = String(res?.message || res?.error || '');
        if (/not found|unknown tool|unregistered/i.test(errMsg)) {
          this.batchTapSupported = false;
        } else {
          return false;
        }
      } catch {
        this.batchTapSupported = false;
      }
    }

    // Legacy fallback: sequential arm-move + arm-click
    let lastX = -999;
    let lastY = -999;
    try {
      for (const tap of taps) {
        const rx = Math.round(tap.x);
        const ry = Math.round(tap.y);
        if (rx !== lastX || ry !== lastY) {
          await this.moveArm(rx, ry);
          await sleep(tap.settleBeforeMs ?? 240);
          lastX = rx;
          lastY = ry;
        }
        await this.callMcpTool('arm-click', { depth: tap.depth ?? 12, returnFrame: false });
        if ((tap.delayAfterMs ?? 120) > 0) {
          await sleep(tap.delayAfterMs ?? 120);
        }
      }
    } finally {
      if (parkAfter) {
        await this.moveArm(parkAfter.x, parkAfter.y);
        await sleep(parkAfter.delayAfterMs ?? 240);
      }
    }
    return true;
  }

  public async scanScreen(settle = false): Promise<OcrScanPayload | null> {
    if (this.mode !== 'auto-arm') return null;
    return this.ocrScan(settle);
  }

  /**
   * Captures the raw live camera image frame from MCP `capture-frame` (used for QR decoding & visual evidence).
   */
  public async captureFrame(): Promise<{
    ok: boolean;
    buffer?: Buffer;
    mimeType?: string;
    error?: string;
  }> {
    if (this.mode !== 'auto-arm') {
      return { ok: false, error: '需要 auto-arm 模式才能调用 MCP capture-frame' };
    }
    try {
      await this.ensureMcpInitialized();
      const res = await fetch(this.mcpUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: this.rpcId++,
          method: 'tools/call',
          params: { name: 'capture-frame', arguments: {} },
        }),
      });
      const text = await res.text();
      const dataLine = text.split('\n').find(line => line.startsWith('data: '));
      const envelope = JSON.parse(dataLine ? dataLine.slice(6) : text);
      const items = Array.isArray(envelope?.result?.content) ? envelope.result.content : [];
      const imgItem = items.find((c: any) => c?.type === 'image' && typeof c?.data === 'string');
      if (!imgItem) {
        return { ok: false, error: 'MCP capture-frame 未返回图像数据' };
      }
      return {
        ok: true,
        buffer: Buffer.from(imgItem.data, 'base64'),
        mimeType: imgItem.mimeType || 'image/jpeg',
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Taps a single calibrated mechanical-arm coordinate, parks the arm clear of camera FOV, and waits for UI settle.
   */
  public async tapCalibrated(x: number, y: number, waitAfterParkMs = 450): Promise<void> {
    if (this.mode !== 'auto-arm') return;
    const park = this.getNearParkPos();
    await this.fastBatchTap(
      [{ x, y, settleBeforeMs: 110, clickDelayMs: 100, delayAfterMs: 60 }],
      { x: park.x, y: park.y, delayAfterMs: Math.max(180, Math.min(waitAfterParkMs, 420)) }
    );
    if (waitAfterParkMs > 420) {
      await sleep(waitAfterParkMs - 420);
    }
  }

  /**
   * Taps a sequence of calibrated coordinates without parking between taps (fast keypad typing),
   * then parks the arm clear of the camera FOV.
   */
  public async batchTapCalibrated(
    points: Array<{ x: number; y: number }>,
    tapDelayMs = 110,
    waitAfterParkMs = 550
  ): Promise<void> {
    if (this.mode !== 'auto-arm' || points.length === 0) return;
    const park = this.getNearParkPos();
    await this.fastBatchTap(
      points.map(pt => ({
        x: pt.x,
        y: pt.y,
        settleBeforeMs: 90,
        clickDelayMs: 95,
        delayAfterMs: tapDelayMs,
      })),
      { x: park.x, y: park.y, delayAfterMs: Math.max(200, Math.min(waitAfterParkMs, 450)) }
    );
    if (waitAfterParkMs > 450) {
      await sleep(waitAfterParkMs - 450);
    }
  }

  public async clearStoredMnemonic(): Promise<void> {
    if (this.mode !== 'auto-arm') return;
    await this.callMcpTool('mnemonic-store', { action: 'clear' });
  }

  public async getStoredMnemonic(): Promise<{
    success: boolean;
    words: string[];
    wordCount: number;
    message?: string;
  }> {
    const res = await this.callMcpTool('mnemonic-store', { action: 'get' });
    const words = Array.isArray(res?.words) ? (res.words as string[]) : [];
    return {
      success: Boolean(res?.success && words.length > 0),
      words,
      wordCount: words.length,
      message: res?.message,
    };
  }

  public async executeSequence(
    sequenceId: string,
    deviceTestSetId: 'pro' | 'pro2' | 'neo'
  ): Promise<{
    success: boolean;
    message: string;
    stepsCompleted?: number;
    totalSteps?: number;
  }> {
    this.log(`  [auto-arm] Executing MCP sequence "${sequenceId}" (deviceTestSetId=${deviceTestSetId})...`);
    const res = await this.callMcpTool('execute-sequence', {
      sequenceId,
      deviceTestSetId,
      returnFrame: false,
    });
    return {
      success: Boolean(res?.success),
      message: String(res?.message || 'Sequence finished'),
      stepsCompleted: typeof res?.stepsCompleted === 'number' ? res.stepsCompleted : undefined,
      totalSteps: typeof res?.totalSteps === 'number' ? res.totalSteps : undefined,
    };
  }

  public async clickBoxByText(pattern: RegExp): Promise<boolean> {
    if (this.mode !== 'auto-arm') return false;
    const scan = await this.ocrScan(false);
    if (!scan?.success || !scan.boxes) return false;
    const match = scan.boxes
      .filter(b => b.armCoord && b.y > 650 && pattern.test(b.text.trim()))
      .sort((a, b) => b.y - a.y)[0];
    if (!match?.armCoord) return false;
    try {
      await this.clickAt(match.armCoord.x, match.armCoord.y);
    } finally {
      await this.parkArm();
    }
    return true;
  }

  public async wakeScreen(): Promise<void> {
    if (this.mode !== 'auto-arm') return;
    try {
      await this.moveArm(213, 45);
      await sleep(500);
      await this.callMcpTool('arm-click', { depth: 12, returnFrame: false });
      await sleep(450);
      await this.callMcpTool('arm-click', { depth: 12, returnFrame: false });
      await sleep(200);
    } finally {
      await this.parkArm();
    }
    await sleep(900);
  }

  /**
   * Ensures the device is unlocked and settled on the Home screen (dismissing any
   * post-create-wallet PIN prompt or portfolio modal so subsequent USB CLI calls succeed cleanly).
   */
  public async ensureHomeScreen(maxSteps = 10): Promise<boolean> {
    if (this.mode !== 'auto-arm') return true;
    await this.parkArm();
    const dummySignal = new AbortController().signal;

    for (let step = 1; step <= maxSteps; step += 1) {
      let scan = await this.ocrScan(false);
      if (!scan?.success || !scan.boxes || scan.boxes.length === 0) {
        this.log(`  [auto-arm] ensureHome step ${step}: screen appears dark, waking...`);
        if (step === 3) {
          this.log(`  [auto-arm] Reconnecting arm (${this.armPort}) to recover from any stale serial handle...`);
          await this.callMcpTool('arm-disconnect', {}).catch(() => undefined);
          await sleep(400);
          await this.callMcpTool('arm-connect', { comPort: this.armPort }).catch(() => undefined);
          await sleep(400);
        }
        await this.wakeScreen();
        scan = await this.ocrScan(false);
      }
      if (!scan?.success || !scan.boxes) continue;

      const text = scan.text || '';

      // 1. On lock screen ("轻触解锁" / "点击解锁" / unlock button)
      // Guard against settings prose containing "解锁" (e.g. Passphrase page "使用不同的 PIN 码解锁隐藏的钱包")
      const looksLikeSubpageWithProse =
        text.includes('←') ||
        /(Passphrase|绑定到PIN|安全设置|通用设置|钱包|设置|选择网络|核对助记词|创建多重备份)/i.test(
          text
        );
      if (/解锁|unlock/i.test(text) && !this.isPinScreen(scan) && !looksLikeSubpageWithProse) {
        const unlockBtn = scan.boxes.find(b => b.armCoord && /解锁|unlock/i.test(b.text));
        const pt = unlockBtn?.armCoord ?? { x: 212, y: 95 };
        this.log(`  [auto-arm] ensureHome step ${step}: tapping unlock @ (${pt.x},${pt.y})`);
        try {
          await this.clickAt(pt.x, pt.y);
        } finally {
          await this.parkArm();
        }
        await sleep(600);
        continue;
      }

      // 2. On PIN entry screen (e.g., post-create "仅PIN" screen or lock PIN pad)
      if (this.isPinScreen(scan)) {
        this.log(`  [auto-arm] ensureHome step ${step}: PIN screen detected — clearing & entering PIN...`);
        const keypad = this.findKeypadCoords(scan);
        if (keypad) {
          // If backspace icon is present (not "X" cancel), clear any stray digits first
          const hasCancelX = scan.boxes.some(
            b => b.y > 1480 && b.x < 420 && /^[xX×]$/.test(b.text.trim())
          );
          if (!hasCancelX) {
            const minX = Math.min(...[...keypad.digits.values()].map(p => p.x));
            const bsY = keypad.confirm.y;
            try {
              await this.moveArm(minX, bsY);
              for (let i = 0; i < 6; i += 1) {
                await this.callMcpTool('arm-click', { depth: 12, returnFrame: false });
                await sleep(110);
              }
            } finally {
              await this.parkArm();
            }
            await sleep(250);
          }
          await this.autoEnterPin(dummySignal);
          await sleep(1000);
          continue;
        }
      }

      // 3. Portfolio / info overlay modal with top-right close "X"
      if (text.includes('投资组合') && text.includes('代币')) {
        const closeX = scan.boxes.find(
          b => b.armCoord && b.x > 650 && b.y < 800 && /^[xX×]$/.test(b.text.trim())
        );
        if (closeX?.armCoord) {
          this.log(`  [auto-arm] ensureHome step ${step}: closing portfolio overlay @ (${closeX.armCoord.x},${closeX.armCoord.y})`);
          try {
            await this.clickAt(closeX.armCoord.x, closeX.armCoord.y);
          } finally {
            await this.parkArm();
          }
          await sleep(700);
          continue;
        }
      }

      // 4. Already on clean Home screen
      if (
        text.includes('安全密钥') ||
        text.includes('收款') ||
        text.includes('同步您的资产组合') ||
        text.includes('Receive')
      ) {
        this.log(`  [auto-arm] ensureHome: Home screen confirmed.`);
        return true;
      }

      // 4.5 Neo app-tile panel (page 2 of Home: 连接钱包 / NFT画廊 / 设置 / 备份 / 提示) -> swipe right back to Home
      if (
        (text.includes('连接钱包') || text.includes('NFT')) &&
        (text.includes('设置') || text.includes('备份') || text.includes('提示'))
      ) {
        this.log(`  [auto-arm] ensureHome step ${step}: on Neo tile panel — swiping right back to Home...`);
        await this.swipeCalibrated(195, 85, 225, 85, 2);
        await sleep(800);
        continue;
      }

      // 4.6 Settings / Passphrase / Receive sub-pages -> navigate cleanly back to Home
      if (
        text.includes('选择网络') ||
        (text.includes('设置') && (text.includes('正品验证') || text.includes('关于设备'))) ||
        (text.includes('SeedCard') && text.includes('KeyTag'))
      ) {
        this.log(`  [auto-arm] ensureHome step ${step}: on top-level app sheet — swiping home indicator up...`);
        await this.swipeCalibrated(212, 97, 212, 58, 3);
        await sleep(800);
        continue;
      }
      if (text.includes('前往账户')) {
        const previewBox = scan.boxes.find(b => b.y >= 700 && b.y <= 960 && /^\d+$/.test(b.text.trim()));
        const taps = (previewBox ? previewBox.text.trim().length : 0) + 1;
        this.log(`  [auto-arm] ensureHome step ${step}: on 前往账户 — clearing & closing (${taps} taps @ 198,95)...`);
        await this.batchTapCalibrated(Array.from({ length: taps }, () => ({ x: 198, y: 95 })), 200, 700);
        continue;
      }
      const backArrowBox = scan.boxes.find(
        b => b.armCoord && b.y < 850 && b.x < 550 && /^[←<‹]$/.test(b.text.trim())
      );
      // 4.6.5 Mid-share QWERTY mnemonic input screen ("分片1·25/33") -> fast-unwind back arrow in one burst
      const midShareMatch = text.match(/分片\s*\d+\s*[·.\-]\s*(\d{1,2})\s*[\/1Il]\s*(?:20|33)/);
      if (midShareMatch) {
        const curWordNum = parseInt(midShareMatch[1], 10);
        const pt = backArrowBox?.armCoord ?? { x: 198, y: 30 };
        const tapsCount = Math.min(35, Math.max(1, curWordNum));
        this.log(
          `  [auto-arm] ensureHome step ${step}: mid-share QWERTY (W${curWordNum}) — fast-unwinding ${tapsCount} back taps @ (${pt.x},${pt.y})...`
        );
        await this.batchTapCalibrated(
          Array.from({ length: tapsCount }, () => ({ x: pt.x, y: pt.y })),
          110,
          750
        );
        continue;
      }

      const isSettingsSubpage =
        Boolean(backArrowBox) ||
        text.includes('←') ||
        /(Passphrase|绑定到PIN|安全设置|通用设置|关于本机|钱包设置|重置设备|选择账户|选择地址)/i.test(text);
      if (isSettingsSubpage) {
        const pt = backArrowBox?.armCoord ?? { x: 196, y: 31 };
        this.log(
          `  [auto-arm] ensureHome step ${step}: sub-page detected ("${text.replace(/\s+/g, ' ').slice(0, 45)}") — tapping back arrow @ (${pt.x},${pt.y})...`
        );
        try {
          await this.clickAt(pt.x, pt.y);
        } finally {
          await this.parkArm();
        }
        await sleep(800);
        continue;
      }

      // 4.8 Abort confirmation modal ("停止检查？ / 现在停止将无法完成...") -> tap 停止
      if (/(停止检查|停止创建|停止备份|现在停止|无法完成)/.test(text)) {
        const stopBtn = scan.boxes.find(
          b => b.armCoord && b.y >= 950 && /^(停止|确认停止|退出|放弃)$/.test(b.text.trim())
        );
        if (stopBtn?.armCoord) {
          this.log(
            `  [auto-arm] ensureHome step ${step}: abort modal detected — clicking "${stopBtn.text.trim()}" @ (${stopBtn.armCoord.x},${stopBtn.armCoord.y})`
          );
          try {
            await this.clickAt(stopBtn.armCoord.x, Math.min(94, stopBtn.armCoord.y));
          } finally {
            await this.parkArm();
          }
          await sleep(800);
          continue;
        }
      }

      // 5. Post-setup wizard button ("继续" / "完成" / "开始使用" / "暂不")
      const wizardBtn = scan.boxes
        .filter(
          b =>
            b.armCoord &&
            b.y > 1200 &&
            /^(继续|完成|开始使用|进入主页|暂不|跳过|确认|done|continue|finish)$/i.test(b.text.trim())
        )
        .sort((a, b) => b.y - a.y)[0];
      if (wizardBtn?.armCoord) {
        this.log(`  [auto-arm] ensureHome step ${step}: clicking "${wizardBtn.text.trim()}" @ (${wizardBtn.armCoord.x},${wizardBtn.armCoord.y})`);
        try {
          await this.clickAt(wizardBtn.armCoord.x, wizardBtn.armCoord.y);
        } finally {
          await this.parkArm();
        }
        await sleep(800);
        continue;
      }

      // 6. Lock screen with status bar/clock ("Neo" / "100%") but no Home icons -> tap unlock area (212, 92)
      if (text.includes('Neo') || text.includes('Pro') || text.includes('100%')) {
        this.log(
          `  [auto-arm] ensureHome step ${step}: lock/non-Home screen ("${text.replace(/\s+/g, ' ').slice(0, 45)}") — tapping unlock (212,92)...`
        );
        try {
          await this.clickAt(212, 92);
        } finally {
          await this.parkArm();
        }
        await sleep(1000);
        continue;
      }
      await sleep(500);
    }

    return true;
  }

  public async swipeCalibrated(
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    swipeSegments = 1
  ): Promise<void> {
    if (this.mode !== 'auto-arm') return;
    try {
      await this.callMcpTool('confirm-action', {
        action: 'slide',
        fromX,
        fromY,
        toX,
        toY,
        swipeSegments,
        returnFrame: false,
      });
    } finally {
      await this.parkArm();
    }
  }

  /**
   * 100% closed-loop OCR + Homography wallet creation flow for touchscreen OneKey devices (Neo/Pro2/Pro).
   * Eliminates fragile fixed-delay sequences by reading every screen state via PP-OCRv6, clicking calibrated
   * targets, capturing & BIP39-verifying all mnemonic words, passing the verification quiz, and settling on Home.
   */
  public async createWalletClosedLoopOcr(
    wordCount: 12 | 18 | 24 = 12,
    maxSteps = 45
  ): Promise<{ success: boolean; words: string[]; message: string }> {
    if (this.mode !== 'auto-arm') {
      return { success: false, words: [], message: 'Requires auto-arm mode' };
    }

    await this.parkArm();
    const capturedMap = new Map<number, string>();
    let capturedMnemonic: string[] = [];
    let quizPassed = false;
    let scrolledMnemonic = false;
    const dummySignal = new AbortController().signal;

    const findBtn = (boxes: OcrBox[], pattern: RegExp, minY = 640): OcrBox | undefined =>
      boxes
        .filter(b => b.armCoord && b.y >= minY && pattern.test(b.text.trim()))
        .sort((a, b) => b.y - a.y)[0];

    let lastTapSig = '';
    let repeatCount = 0;

    const tapBox = async (label: string, box: OcrBox, waitMs = 900) => {
      const sig = `${label}@${box.armCoord!.x},${box.armCoord!.y}`;
      if (sig === lastTapSig) {
        repeatCount += 1;
        if (repeatCount >= 5) {
          throw new Error(
            `Screen unchanged after ${repeatCount} taps on "${label}" — possible frozen camera stream or unresponsive button`
          );
        }
      } else {
        lastTapSig = sig;
        repeatCount = 0;
      }
      // Clamp bottom curved-bezel buttons (y >= 95) to capacitive touch center (94),
      // and auto-nudge upward by 2mm per repeated no-change tap for closed-loop recovery.
      const baseY = box.armCoord!.y >= 95 ? 94 : box.armCoord!.y;
      const targetY = Math.max(25, baseY - Math.min(repeatCount, 3) * 2);
      const targetX = box.armCoord!.x;
      this.log(
        `  [ocr-create] Clicking "${label}" (${box.text.trim()}) @ (${targetX},${targetY})${
          repeatCount > 0 ? ` [retry #${repeatCount}, nudged]` : ''
        }`
      );
      try {
        await this.clickAt(targetX, targetY);
      } finally {
        await this.parkArm();
      }
      await sleep(waitMs);
    };

    for (let step = 1; step <= maxSteps; step += 1) {
      let scan = await this.ocrScan(false);
      if (!scan?.success || !scan.boxes || scan.boxes.length === 0) {
        // Screen may be Hello animation or dimmed — tap center gently to wake/advance
        this.log(`  [ocr-create] Step ${step}: blank/welcome screen — tapping center (212,65)...`);
        try {
          await this.clickAt(212, 65);
        } finally {
          await this.parkArm();
        }
        await sleep(1400);
        continue;
      }

      const boxes = scan.boxes;
      const text = scan.text || '';
      const compact = text.replace(/\s+/g, ' ');

      // 0. Done! Home screen reached after mnemonic captured
      if (
        capturedMnemonic.length === wordCount &&
        (text.includes('安全密钥') || text.includes('收款') || text.includes('同步您的资产组合'))
      ) {
        this.log(`  [ocr-create] Step ${step}: Reached Home screen with verified ${wordCount}-word wallet!`);
        await this.callMcpTool('mnemonic-store', { action: 'store', words: capturedMnemonic });
        return {
          success: true,
          words: capturedMnemonic,
          message: `Created ${wordCount}-word wallet via closed-loop OCR in ${step} steps`,
        };
      }

      // 1. Portfolio modal (post-create finish) -> close X
      if (capturedMnemonic.length === wordCount && text.includes('投资组合') && text.includes('代币')) {
        const closeX = boxes.find(
          b => b.armCoord && b.x > 650 && b.y < 800 && /^[xX×]$/.test(b.text.trim())
        );
        if (closeX) {
          await tapBox('close-portfolio', closeX, 800);
          continue;
        }
      }

      // 2. Welcome / Hello screen
      if (/\bHello\b|欢迎|你好/i.test(text) && !text.includes('简体中文')) {
        this.log(`  [ocr-create] Step ${step}: Welcome screen ("${compact.slice(0, 50)}") — tapping center...`);
        try {
          await this.clickAt(212, 65);
        } finally {
          await this.parkArm();
        }
        await sleep(1500);
        continue;
      }

      // 3. Language selection -> 简体中文
      const zhBtn = findBtn(boxes, /^简体中文$/);
      if (zhBtn) {
        await tapBox('简体中文', zhBtn, 2500);
        continue;
      }

      // 4. Setup mode -> 手动设置
      const manualBtn = findBtn(boxes, /^手动设置$/);
      if (manualBtn) {
        await tapBox('手动设置', manualBtn, 1600);
        continue;
      }

      // 5. Device naming page or SeedCard optional backup page -> 暂不
      if (text.includes('命名') || text.includes('名称') || /SeedCard/i.test(text)) {
        const skipBtn = findBtn(boxes, /^(暂不|跳过)$/);
        if (skipBtn) {
          await tapBox(/SeedCard/i.test(text) ? '暂不-SeedCard' : '暂不命名', skipBtn, 1000);
          continue;
        }
      }

      // 6. PIN keypad screen (set PIN / confirm PIN / post-create unlock PIN)
      if (this.isPinScreen(scan)) {
        this.log(`  [ocr-create] Step ${step}: PIN keypad ("${compact.slice(0, 40)}") — entering PIN...`);
        await this.autoEnterPin(dummySignal);
        await sleep(1200);
        continue;
      }

      // 7. Backup verification mode selection ("仅 PIN" vs "助记词") after quiz
      if (capturedMnemonic.length === wordCount && /仅\s*PIN/i.test(text)) {
        const pinOnlyBtn = findBtn(boxes, /仅\s*PIN/i);
        if (pinOnlyBtn) {
          await tapBox('仅PIN', pinOnlyBtn, 1200);
          continue;
        }
      }

      // 8. Mnemonic verification quiz screen ("单词#N" / "选择第 N 个单词" / "Word #N")
      const quizMatch = compact.match(
        /(?:单词|word)\s*#?\s*(\d{1,2})|第\s*(\d{1,2})\s*个/i
      );
      if (quizMatch && capturedMnemonic.length < wordCount) {
        const stored = await this.getStoredMnemonic().catch(() => null);
        if (stored?.success && stored.wordCount === wordCount) {
          capturedMnemonic = stored.words;
          this.log(`  [ocr-create] Loaded ${wordCount} stored mnemonic words for quiz verification.`);
        }
      }
      if (quizMatch && capturedMnemonic.length === wordCount) {
        const wordIdx = parseInt(quizMatch[1] || quizMatch[2], 10);
        const expectedWord = capturedMnemonic[wordIdx - 1];
        if (expectedWord) {
          const optionBoxes = boxes.filter(
            b => b.armCoord && b.y >= 950 && /^[a-zA-Z01]{3,14}$/.test(b.text.trim())
          );
          const normOpt = (s: string) =>
            s.trim().toLowerCase().replace(/1/g, 'l').replace(/0/g, 'o');
          let targetBox = optionBoxes.find(b => normOpt(b.text) === expectedWord);
          if (!targetBox) {
            targetBox = optionBoxes.find(b => levenshtein(normOpt(b.text), expectedWord) <= 1);
          }
          if (targetBox) {
            this.log(
              `  [ocr-create] Step ${step}: Quiz word #${wordIdx} -> expected "${expectedWord}", tapping "${targetBox.text.trim()}" @ (${targetBox.armCoord!.x},${targetBox.armCoord!.y})`
            );
            await tapBox(`quiz-#${wordIdx}:${expectedWord}`, targetBox, 1100);
            quizPassed = true;
            continue;
          }
          this.log(
            `  [ocr-create] Step ${step}: Quiz word #${wordIdx} expected "${expectedWord}", options=[${optionBoxes
              .map(b => b.text.trim())
              .join(', ')}] — rescanning...`
          );
          await sleep(600);
          continue;
        }
      }

      // 9. Mnemonic display screen (detect numbered BIP39 words!)
      const extracted = extractIndexedMnemonicWords(boxes, wordCount);
      if (extracted.size >= 4 && capturedMnemonic.length < wordCount) {
        for (const [k, v] of extracted.entries()) {
          capturedMap.set(k, v);
        }
        this.log(
          `  [ocr-create] Step ${step}: Captured ${capturedMap.size}/${wordCount} mnemonic words so far`
        );

        if (capturedMap.size === wordCount) {
          const ordered = Array.from({ length: wordCount }, (_, i) => capturedMap.get(i + 1) || '');
          if (validateMnemonic(ordered.join(' '), englishWordlist)) {
            capturedMnemonic = ordered;
            this.log(
              `  [ocr-create] BIP39 checksum VALID (${wordCount} words): ${capturedMnemonic.join(' ')}`
            );
            await this.callMcpTool('mnemonic-store', { action: 'store', words: capturedMnemonic });
            // Click "继续" / "备份" / "下一步" button on mnemonic page (or scroll down if not visible yet)
            const contBtn = findBtn(boxes, /^(继续|备份|下一步|完成|已记下)$/, 1200);
            if (contBtn) {
              await tapBox('mnemonic-continue', contBtn, 1200);
            } else {
              this.log('  [ocr-create] Swiping up to reveal Continue button on mnemonic page...');
              await this.swipeCalibrated(212, 85, 212, 48, 1);
              await sleep(900);
            }
            continue;
          } else {
            this.log(
              `  [ocr-create] Captured ${wordCount} words but BIP39 checksum failed (${ordered.join(' ')}) — scrolling to top & rescanning...`
            );
            capturedMap.clear();
            scrolledMnemonic = false;
            await this.swipeCalibrated(213, 48, 213, 85, 1);
            await sleep(1100);
            continue;
          }
        } else {
          const missingIndices = Array.from({ length: wordCount }, (_, i) => i + 1).filter(
            idx => !capturedMap.has(idx)
          );
          const half = Math.ceil(wordCount / 2);
          const needTop = missingIndices.some(
            idx => idx <= 4 || (idx > half && idx <= half + 3)
          );
          const needBottom = missingIndices.some(
            idx => (idx >= half - 2 && idx <= half) || idx >= wordCount - 3
          );
          if (needTop && (!needBottom || scrolledMnemonic)) {
            this.log(
              `  [ocr-create] Missing top words [${missingIndices.join(',')}] — scrolling back to top...`
            );
            await this.swipeCalibrated(213, 48, 213, 85, 1);
            scrolledMnemonic = false;
          } else {
            this.log(
              `  [ocr-create] Scrolling mnemonic list (${capturedMap.size}/${wordCount}, missing=[${missingIndices.join(',')}])...`
            );
            await this.swipeCalibrated(213, 85, 213, 45, 1);
            scrolledMnemonic = true;
          }
          await sleep(1200);
          continue;
        }
      }

      // 10. Wallet creation entry ("创建" / "创建新钱包" or 18/24 word selection via top-right More icon)
      if (wordCount === 12) {
        const createBtn = findBtn(boxes, /^(创建|创建新钱包|创建钱包)$/, 1100);
        if (createBtn) {
          await tapBox('创建新钱包', createBtn, 1100);
          continue;
        }
      } else {
        const wordOptBtn = findBtn(boxes, new RegExp(`${wordCount}\\s*(个单词|位助记词|词|words)`, 'i'));
        if (wordOptBtn) {
          await tapBox(`${wordCount}词`, wordOptBtn, 1100);
          continue;
        }
        const moreBtn = findBtn(boxes, /^(更多|更多选项)$/);
        if (moreBtn && text.includes('创建')) {
          await tapBox('更多选项', moreBtn, 1000);
          continue;
        }
        // On Neo/Pro2 create/restore entry screen ("设置您的钱包"), "更多" is a top-right ••• icon at (229, 31)
        if (
          text.includes('设置您的钱包') ||
          (text.includes('创建') && (text.includes('恢复') || text.includes('导入')))
        ) {
          this.log(`  [ocr-create] Step ${step}: Create/Restore entry -> tapping top-right More icon (229,31)...`);
          try {
            await this.clickAt(229, 31);
          } finally {
            await this.parkArm();
          }
          await sleep(1100);
          continue;
        }
      }

      // 11. Verification error retry page ("重试")
      const retryBtn = findBtn(boxes, /^(重试|重新验证)$/);
      if (retryBtn) {
        await tapBox('重试', retryBtn, 1000);
        continue;
      }

      // 12. Backup / Verify / Continue / Start buttons across setup & backup screens
      const actionBtn = findBtn(
        boxes,
        /^(备份|开始备份|验证|开始核对|核对|继续|下一步|完成|开始使用|进入主页|跳过|暂不|确认)$/,
        1100
      );
      if (actionBtn) {
        await tapBox(actionBtn.text.trim(), actionBtn, 1100);
        continue;
      }

      // 13. Unlock screen if device dimmed & locked mid-flow
      if (/解锁|unlock/i.test(text)) {
        const unlockBtn = findBtn(boxes, /解锁|unlock/i);
        if (unlockBtn) {
          await tapBox('解锁', unlockBtn, 700);
          continue;
        }
      }

      this.log(`  [ocr-create] Step ${step}: waiting on screen ("${compact.slice(0, 75)}")...`);
      await sleep(800);
    }

    return {
      success: false,
      words: capturedMnemonic,
      message: `Closed-loop OCR create-wallet did not reach Home within ${maxSteps} steps (captured=${capturedMnemonic.length}/${wordCount}, quizPassed=${quizPassed})`,
    };
  }

  /**
   * Closed-loop OCR + Homography state machine for creating a new SLIP39 wallet on Neo/Pro2
   * (supports 1-of-1 single share and M-of-N multi-share), capturing every 20-word share with
   * official SLIP39 wordlist matching + RS1024 checksum validation, completing quiz verification,
   * and reaching the unlocked Home screen.
   */
  public async createSlip39ClosedLoopOcr(
    shareCount = 1,
    threshold = 1,
    maxSteps = 90 + shareCount * 50
  ): Promise<{ success: boolean; shares: string[]; message: string }> {
    await this.ensureMcpInitialized();
    await this.parkArm();

    const completedShares: string[] = [];
    const currentShareMap = new Map<number, string>();
    let activeShareWords: string[] = [];
    let quizPassedForShare = false;
    let scrolledShare = false;
    let selectedShareCount = shareCount === 1;
    let selectedThreshold = shareCount === 1;
    let scrolledThresholdPicker = false;
    const dummySignal = new AbortController().signal;

    const findBtn = (boxes: OcrBox[], pattern: RegExp, minY = 640): OcrBox | undefined =>
      boxes
        .filter(b => b.armCoord && b.y >= minY && pattern.test(b.text.trim()))
        .sort((a, b) => b.y - a.y)[0];

    let lastTapSig = '';
    let repeatCount = 0;

    const tapBox = async (label: string, box: OcrBox, waitMs = 950) => {
      const sig = `${label}@${box.armCoord!.x},${box.armCoord!.y}`;
      if (sig === lastTapSig) {
        repeatCount += 1;
        if (repeatCount >= 5) {
          throw new Error(
            `Screen unchanged after ${repeatCount} taps on "${label}" — possible frozen camera stream or unresponsive button`
          );
        }
      } else {
        lastTapSig = sig;
        repeatCount = 0;
      }
      const baseY = box.armCoord!.y >= 95 ? 94 : box.armCoord!.y;
      const targetY = Math.max(25, baseY - Math.min(repeatCount, 3) * 2);
      const targetX = box.armCoord!.x;
      this.log(
        `  [ocr-slip39] Clicking "${label}" (${box.text.trim()}) @ (${targetX},${targetY})${
          repeatCount > 0 ? ` [retry #${repeatCount}, nudged]` : ''
        }`
      );
      try {
        await this.clickAt(targetX, targetY);
      } finally {
        await this.parkArm();
      }
      await sleep(waitMs);
    };

    const commitActiveShareIfVerified = () => {
      if (activeShareWords.length === 20 && quizPassedForShare) {
        const shareStr = activeShareWords.join(' ');
        if (!completedShares.includes(shareStr)) {
          completedShares.push(shareStr);
          this.log(
            `  [ocr-slip39] Committed verified SLIP39 share ${completedShares.length}/${shareCount}: ${shareStr}`
          );
        }
        if (completedShares.length < shareCount) {
          activeShareWords = [];
          currentShareMap.clear();
          quizPassedForShare = false;
          scrolledShare = false;
        }
      }
    };

    for (let step = 1; step <= maxSteps; step += 1) {
      const scan = await this.ocrScan(false);
      if (!scan?.success || !scan.boxes || scan.boxes.length === 0) {
        this.log(`  [ocr-slip39] Step ${step}: blank/welcome screen — tapping center (212,65)...`);
        try {
          await this.clickAt(212, 65);
        } finally {
          await this.parkArm();
        }
        await sleep(1400);
        continue;
      }

      const boxes = scan.boxes;
      const text = scan.text || '';
      const compact = text.replace(/\s+/g, ' ');

      // 0. Done! Home screen reached after all SLIP39 shares captured & verified
      if (
        (completedShares.length === shareCount ||
          (completedShares.length === shareCount - 1 && activeShareWords.length === 20 && quizPassedForShare)) &&
        (text.includes('安全密钥') || text.includes('收款') || text.includes('同步您的资产组合'))
      ) {
        commitActiveShareIfVerified();
        this.log(
          `  [ocr-slip39] Step ${step}: Reached Home screen with ${completedShares.length}/${shareCount} verified SLIP39 share(s)!`
        );
        await this.callMcpTool('mnemonic-store', {
          action: 'store',
          words: completedShares[0].split(' '),
          shares: completedShares,
          walletType: 'slip39',
        }).catch(() => undefined);
        return {
          success: true,
          shares: completedShares,
          message: `已通过闭环 OCR 创建 ${threshold}-of-${shareCount} SLIP39 钱包（耗时 ${step} 步）`,
        };
      }

      // 1. Portfolio modal (post-create finish) -> close X
      if (completedShares.length === shareCount && text.includes('投资组合') && text.includes('代币')) {
        const closeX = boxes.find(
          b => b.armCoord && b.x > 650 && b.y < 800 && /^[xX×]$/.test(b.text.trim())
        );
        if (closeX) {
          await tapBox('close-portfolio', closeX, 800);
          continue;
        }
      }

      // 2. Welcome / Hello screen
      if (/\bHello\b|欢迎|你好/i.test(text) && !text.includes('简体中文')) {
        this.log(`  [ocr-slip39] Step ${step}: Welcome screen ("${compact.slice(0, 50)}") — tapping center...`);
        try {
          await this.clickAt(212, 65);
        } finally {
          await this.parkArm();
        }
        await sleep(1500);
        continue;
      }

      // 3. Language selection -> 简体中文
      const zhBtn = findBtn(boxes, /^简体中文$/);
      if (zhBtn) {
        await tapBox('简体中文', zhBtn, 2500);
        continue;
      }

      // 4. Setup mode -> 手动设置
      const manualBtn = findBtn(boxes, /^手动设置$/);
      if (manualBtn) {
        await tapBox('手动设置', manualBtn, 1600);
        continue;
      }

      // 5. Device naming / SeedCard optional backup -> 暂不
      if (text.includes('命名') || text.includes('名称') || /SeedCard/i.test(text)) {
        const skipBtn = findBtn(boxes, /^(暂不|跳过)$/);
        if (skipBtn) {
          await tapBox(/SeedCard/i.test(text) ? '暂不-SeedCard' : '暂不命名', skipBtn, 1000);
          continue;
        }
      }

      // 6. PIN keypad screen
      if (this.isPinScreen(scan)) {
        this.log(`  [ocr-slip39] Step ${step}: PIN keypad ("${compact.slice(0, 40)}") — entering PIN...`);
        await this.autoEnterPin(dummySignal);
        await sleep(1200);
        continue;
      }

      // 7. SLIP39 quiz verification screen ("单词#N" / "第 N 个" / "Word #N")
      const quizMatch = compact.match(/(?:单词|word)\s*#?\s*(\d{1,2})|第\s*(\d{1,2})\s*个/i);
      if (quizMatch && activeShareWords.length === 20) {
        const wordIdx = parseInt(quizMatch[1] || quizMatch[2], 10);
        const expectedWord = activeShareWords[wordIdx - 1];
        if (expectedWord) {
          const optionBoxes = boxes.filter(
            b => b.armCoord && b.y >= 950 && /^[a-zA-Z01]{3,14}$/.test(b.text.trim())
          );
          const normOpt = (s: string) =>
            s.trim().toLowerCase().replace(/1/g, 'l').replace(/0/g, 'o');
          let targetBox = optionBoxes.find(b => normOpt(b.text) === expectedWord);
          if (!targetBox) {
            targetBox = optionBoxes.find(b => levenshtein(normOpt(b.text), expectedWord) <= 1);
          }
          if (targetBox) {
            this.log(
              `  [ocr-slip39] Step ${step}: Quiz word #${wordIdx} -> expected "${expectedWord}", tapping "${targetBox.text.trim()}" @ (${targetBox.armCoord!.x},${targetBox.armCoord!.y})`
            );
            await tapBox(`quiz-#${wordIdx}:${expectedWord}`, targetBox, 1100);
            quizPassedForShare = true;
            continue;
          }
          this.log(
            `  [ocr-slip39] Step ${step}: Quiz word #${wordIdx} expected "${expectedWord}", options=[${optionBoxes
              .map(b => b.text.trim())
              .join(', ')}] — rescanning...`
          );
          await sleep(600);
          continue;
        }
      }

      // 8. SLIP39 20-word share display screen
      if (completedShares.length < shareCount && activeShareWords.length < 20) {
        const extracted = extractIndexedMnemonicWords(boxes, 20, SLIP39_WORDLIST, SLIP39_WORD_SET);
        if (extracted.size >= 4) {
          for (const [k, v] of extracted.entries()) {
            currentShareMap.set(k, v);
          }
          this.log(
            `  [ocr-slip39] Step ${step}: Share ${completedShares.length + 1}/${shareCount} captured ${currentShareMap.size}/20 words`
          );

          if (currentShareMap.size === 20) {
            const ordered = Array.from({ length: 20 }, (_, i) => currentShareMap.get(i + 1) || '');
            const repaired = repairSlip39ByChecksum(ordered);
            if (repaired) {
              const shareStr = repaired.join(' ');
              if (completedShares.includes(shareStr)) {
                // Still viewing previous share -> tap continue to advance
                const contBtn = findBtn(boxes, /^(继续|备份|下一步|完成|已记下)$/, 1200);
                if (contBtn) {
                  await tapBox('slip39-prev-continue', contBtn, 1200);
                } else {
                  await this.swipeCalibrated(213, 85, 213, 45, 1);
                  await sleep(900);
                }
                continue;
              }
              activeShareWords = repaired;
              this.log(
                `  [ocr-slip39] Share ${completedShares.length + 1}/${shareCount} RS1024 checksum VALID: ${shareStr}`
              );
              const contBtn = findBtn(boxes, /^(继续|备份|下一步|完成|已记下)$/, 1200);
              if (contBtn) {
                await tapBox('slip39-share-continue', contBtn, 1200);
              } else {
                this.log('  [ocr-slip39] Swiping up to reveal Continue button on SLIP39 share page...');
                await this.swipeCalibrated(213, 85, 213, 45, 1);
                await sleep(1000);
              }
              continue;
            } else {
              this.log(
                `  [ocr-slip39] Captured 20 words but RS1024 checksum failed (${ordered.join(' ')}) — scrolling back to top & rescanning...`
              );
              currentShareMap.clear();
              scrolledShare = false;
              await this.swipeCalibrated(213, 48, 213, 85, 1);
              await sleep(1100);
              continue;
            }
          } else {
            const missingIndices = Array.from({ length: 20 }, (_, i) => i + 1).filter(
              idx => !currentShareMap.has(idx)
            );
            const needTop = missingIndices.some(idx => idx <= 5 || (idx >= 11 && idx <= 13));
            const needBottom = missingIndices.some(idx => (idx >= 7 && idx <= 10) || idx >= 17);
            if (needTop && (!needBottom || scrolledShare)) {
              this.log(
                `  [ocr-slip39] Missing top words [${missingIndices.join(',')}] — scrolling back to top of share...`
              );
              await this.swipeCalibrated(213, 48, 213, 85, 1);
              scrolledShare = false;
            } else {
              this.log(
                `  [ocr-slip39] Scrolling SLIP39 20-word list (${currentShareMap.size}/20, missing=[${missingIndices.join(',')}])...`
              );
              await this.swipeCalibrated(213, 85, 213, 45, 1);
              scrolledShare = true;
            }
            await sleep(1200);
            continue;
          }
        }
      }

      // 9. SLIP39 entry navigation: Create/Restore -> More Options (229,31) -> Scroll -> Single/Multi SLIP39
      if (completedShares.length === 0 && activeShareWords.length === 0) {
        // 9a. Single vs Multi SLIP39 option comfortably visible inside screen (not clipped at bottom bezel)
        const slip39OptPattern =
          shareCount === 1
            ? /(单分片|单份|单组|Single)/i
            : /(多分片|多份|多组|Multi)/i;
        const slip39OptBtn = boxes
          .filter(
            b =>
              b.armCoord &&
              b.y >= 700 &&
              b.y <= 1450 &&
              slip39OptPattern.test(b.text.trim())
          )
          .sort((a, b) => a.y - b.y)[0];
        if (slip39OptBtn) {
          await tapBox(shareCount === 1 ? 'SLIP39单分片' : 'SLIP39多分片', slip39OptBtn, 1100);
          continue;
        }

        // 9b. Inside "助记词类型" menu showing BIP-39 / 18 / 24 options -> scroll up to center SLIP39 options
        if (
          text.includes('助记词类型') ||
          text.includes('传统备份') ||
          /18\s*(个单词|位|词)|24\s*(个单词|位|词)/.test(text)
        ) {
          this.log(`  [ocr-slip39] Step ${step}: Mnemonic Type menu — scrolling up to reveal SLIP39 options...`);
          await this.swipeCalibrated(210, 82, 210, 44, 3);
          await sleep(1200);
          continue;
        }

        // 9c. Create/Restore entry screen ("设置您的钱包") -> tap top-right ••• More icon (229, 31)
        if (
          text.includes('设置您的钱包') ||
          (text.includes('创建') && (text.includes('恢复') || text.includes('导入')))
        ) {
          this.log(`  [ocr-slip39] Step ${step}: Create/Restore entry — tapping top-right More icon (229,31)...`);
          try {
            await this.clickAt(229, 31);
          } finally {
            await this.parkArm();
          }
          await sleep(1100);
          continue;
        }

        // 9d. Multi-share configuration screen (select total shares & threshold, supporting 2..16 shares / 1..16 threshold)
        const hasSharePickerGrid =
          /(?:^|\s)(?:2|3|4|5|6|8|16)(?:\s|$)/.test(text) ||
          boxes.some(b => /^(2|3|4|5|6|8|16)$/.test(b.text.trim()));
        if (shareCount > 1 && hasSharePickerGrid && /(份额|份数|分片|阈值|恢复|Shamir|SLIP)/i.test(text)) {
          const calibratedShareCoords: Record<number, { x: number; y: number }> = {
            2: { x: 195, y: 48 },
            8: { x: 204, y: 57 },
            16: { x: 228, y: 64 },
          };
          if (!selectedShareCount) {
            const shareNumBox = boxes
              .filter(b => b.armCoord && b.y >= 650 && b.y <= 1250 && b.text.trim() === String(shareCount))
              .sort((a, b) => a.y - b.y)[0];
            if (shareNumBox) {
              await tapBox(`shares-${shareCount}`, shareNumBox, 900);
              selectedShareCount = true;
              continue;
            }
            // Fallback to calibrated Neo/Pro2 coordinates when PaddleOCR merges small number pills
            const calShare = calibratedShareCoords[shareCount];
            if (calShare && !text.includes('助记词类型')) {
              this.log(
                `  [ocr-slip39] Step ${step}: Multi-share config ("${compact.slice(0, 60)}") — tapping calibrated shares=${shareCount} @ (${calShare.x},${calShare.y})...`
              );
              try {
                await this.clickAt(calShare.x, calShare.y);
              } finally {
                await this.parkArm();
              }
              selectedShareCount = true;
              await sleep(900);
              continue;
            }
          }
          if (selectedShareCount && !selectedThreshold) {
            // For threshold >= 7 (e.g. 8-of-8), scroll the threshold grid upward first so lower rows become visible
            if (threshold >= 7 && !scrolledThresholdPicker) {
              this.log(
                `  [ocr-slip39] Step ${step}: Scrolling threshold picker upward to reveal threshold=${threshold}...`
              );
              await this.swipeCalibrated(204, 73, 204, 53, 5);
              scrolledThresholdPicker = true;
              await sleep(1200);
              continue;
            }

            const threshBox = boxes
              .filter(b => b.armCoord && b.y >= 1050 && b.text.trim() === String(threshold))
              .sort((a, b) => b.y - a.y)[0];
            if (threshBox) {
              await tapBox(`threshold-${threshold}`, threshBox, 900);
              selectedThreshold = true;
              continue;
            }
            const calibratedThreshCoords: Record<number, { x: number; y: number }> = {
              2: { x: 196, y: 83 },
              8: { x: 204, y: 80 },
            };
            const calThresh = calibratedThreshCoords[threshold];
            if (calThresh && !text.includes('助记词类型')) {
              this.log(
                `  [ocr-slip39] Step ${step}: Multi-share config — tapping calibrated threshold=${threshold} @ (${calThresh.x},${calThresh.y})...`
              );
              try {
                await this.clickAt(calThresh.x, calThresh.y);
              } finally {
                await this.parkArm();
              }
              selectedThreshold = true;
              await sleep(900);
              continue;
            }
          }
        }
      }

      // 10. Verification error retry page ("重试")
      const retryBtn = findBtn(boxes, /^(重试|重新验证)$/);
      if (retryBtn) {
        await tapBox('重试', retryBtn, 1000);
        continue;
      }

      // 11. General setup / backup / share-confirm / continue buttons
      const actionBtn = findBtn(
        boxes,
        /^(备份|开始备份|验证|开始核对|核对|继续|下一步|完成|开始使用|进入主页|跳过|暂不|确认|好的)$/,
        1100
      );
      if (actionBtn) {
        // If we already passed quiz for current share and are clicking Continue/Confirm/Next/Backup,
        // commit the verified share now so the next loop is ready for the next share or Home!
        if (activeShareWords.length === 20 && quizPassedForShare) {
          commitActiveShareIfVerified();
        }
        await tapBox(actionBtn.text.trim(), actionBtn, 1200);
        continue;
      }

      // 12. Unlock screen if device dimmed & locked mid-flow
      if (/解锁|unlock/i.test(text)) {
        const unlockBtn = findBtn(boxes, /解锁|unlock/i);
        if (unlockBtn) {
          await tapBox('解锁', unlockBtn, 700);
          continue;
        }
      }

      this.log(`  [ocr-slip39] Step ${step}: waiting on screen ("${compact.slice(0, 75)}")...`);
      await sleep(800);
    }

    return {
      success: false,
      shares: completedShares,
      message: `闭环 OCR 创建 SLIP39 钱包未能在 ${maxSteps} 步内到达主页（已采集 ${completedShares.length}/${shareCount} 份）`,
    };
  }

  /**
   * Closed-loop OCR + Homography state machine for importing an arbitrary SLIP39 wallet
   * (20-word or 33-word, 1-of-1 or M-of-N shares) on Neo/Pro2.
   * Navigates setup menus via OCR, selects word count (20 or 33), enters each word via
   * unique prefix + OCR autocomplete suggestion confirmation (with automatic backspace retry
   * on any typo), handles multi-share transitions, and waits until the unlocked Home screen.
   */
  public async importSlip39ClosedLoopOcr(
    shares: string[],
    maxNavSteps?: number
  ): Promise<{ success: boolean; sharesImported: number; message: string }> {
    const budget = maxNavSteps ?? Math.max(60, 45 + shares.length * 6);
    return this.importMnemonicSharesClosedLoopOcr(shares, 'slip39', budget);
  }

  public async importBip39ClosedLoopOcr(
    mnemonic: string,
    maxNavSteps = 60
  ): Promise<{ success: boolean; sharesImported: number; message: string }> {
    return this.importMnemonicSharesClosedLoopOcr([mnemonic], 'bip39', maxNavSteps);
  }

  /**
   * Unified closed-loop OCR + Homography state machine for importing BIP39 (12/18/24 words)
   * or SLIP39 (20/33 words, 1-of-1 or M-of-N shares) on Neo/Pro2.
   */
  private async importMnemonicSharesClosedLoopOcr(
    shares: string[],
    mode: 'bip39' | 'slip39',
    maxNavSteps = 60
  ): Promise<{ success: boolean; sharesImported: number; message: string }> {
    const minWords = mode === 'bip39' ? 12 : 20;
    const tag = mode === 'bip39' ? 'ocr-bip39-import' : 'ocr-slip39-import';
    const shareWordLists = shares
      .map(s => s.trim().toLowerCase().split(/\s+/).filter(Boolean))
      .filter(arr => arr.length >= minWords);
    if (shareWordLists.length === 0) {
      return {
        success: false,
        sharesImported: 0,
        message: `未提供有效的 ${mode.toUpperCase()} 助记词`,
      };
    }

    const wordCount = shareWordLists[0].length;
    await this.ensureMcpInitialized();
    await this.parkArm();

    const dummySignal = new AbortController().signal;
    const findBtn = (boxes: OcrBox[], pattern: RegExp, minY = 640): OcrBox | undefined =>
      boxes
        .filter(b => b.armCoord && b.y >= minY && pattern.test(b.text.trim()))
        .sort((a, b) => b.y - a.y)[0];

    let lastTapSig = '';
    let repeatCount = 0;

    const tapBox = async (label: string, box: OcrBox, waitMs = 950) => {
      const sig = `${label}@${box.armCoord!.x},${box.armCoord!.y}`;
      if (sig === lastTapSig) {
        repeatCount += 1;
        if (repeatCount >= 5) {
          throw new Error(
            `点击 "${label}" 连续 ${repeatCount} 次屏幕无变化，请检查摄像头或界面状态`
          );
        }
      } else {
        lastTapSig = sig;
        repeatCount = 0;
      }
      const baseY = box.armCoord!.y >= 95 ? 94 : box.armCoord!.y;
      const targetY = Math.max(25, baseY - Math.min(repeatCount, 3) * 2);
      const targetX = box.armCoord!.x;
      this.log(
        `  [${tag}] Clicking "${label}" (${box.text.trim()}) @ (${targetX},${targetY})${
          repeatCount > 0 ? ` [retry #${repeatCount}, nudged]` : ''
        }`
      );
      try {
        await this.clickAt(targetX, targetY);
      } finally {
        await this.parkArm();
      }
      await sleep(waitMs);
    };

    const isQwertyKeyboardScreen = (scan: OcrScanPayload): boolean => {
      const boxes = scan.boxes || [];
      const text = scan.text || '';
      if (/分片\s*\d+\s*[·.\-]\s*\d{1,2}\s*[\/1Il]\s*(?:20|33)/.test(text)) return true;
      if (
        /(?:^|\s)\d{1,2}\s*[\/]\s*(?:12|18|20|24|33)(?:\s|$)/.test(text) &&
        !text.includes('完成')
      ) {
        return true;
      }
      if (
        new RegExp(`(?:单词|第)\\s*#?\\s*\\d{1,2}\\s*(?:个|[\\/1Il]\\s*${wordCount})`).test(text) &&
        !text.includes('完成') &&
        !text.includes('选择')
      ) {
        return true;
      }
      const singleLetters = new Set(
        boxes
          .filter(b => b.y >= 1250 && /^[a-zA-Z]$/.test(b.text.trim()))
          .map(b => b.text.trim().toLowerCase())
      );
      if (singleLetters.size >= 8) return true;
      return /(?:单词|word)\s*#?\s*\d{1,2}|第\s*\d{1,2}\s*个/i.test(text) && singleLetters.size >= 3;
    };

    const enterSingleShareWords = async (
      shareIdx: number,
      words: string[]
    ): Promise<{ ok: boolean; error?: string }> => {
      const res = await this.enterMnemonicWordsBurst(
        words,
        mode,
        `导入分片 ${shareIdx + 1}/${shareWordLists.length}`
      );
      return { ok: res.ok, error: res.error };
    };

    // Main closed-loop navigation & share import driver
    let sharesCompleted = 0;
    let selectedWordCount = false;

    for (let step = 1; step <= maxNavSteps; step += 1) {
      const scan = await this.ocrScan(false);
      if (!scan?.success || !scan.boxes || scan.boxes.length === 0) {
        this.log(`  [ocr-slip39-import] Step ${step}: blank/welcome screen — tapping center (212,65)...`);
        try {
          await this.clickAt(212, 65);
        } finally {
          await this.parkArm();
        }
        await sleep(1400);
        continue;
      }

      const boxes = scan.boxes;
      const text = scan.text || '';
      const compact = text.replace(/\s+/g, ' ');

      // 0. Done! Home screen reached after all shares imported
      if (
        sharesCompleted >= shareWordLists.length &&
        (text.includes('安全密钥') || text.includes('收款') || text.includes('同步您的资产组合'))
      ) {
        this.log(
          `  [ocr-slip39-import] Step ${step}: Reached Home screen after importing ${sharesCompleted}/${shareWordLists.length} SLIP39 share(s)!`
        );
        return {
          success: true,
          sharesImported: sharesCompleted,
          message: `已通过闭环 OCR 成功导入 ${sharesCompleted} 份 × ${wordCount} 词 SLIP39 助记词并进入主页`,
        };
      }

      // 1. Portfolio modal (post-import finish) -> close X
      if (sharesCompleted >= shareWordLists.length && text.includes('投资组合') && text.includes('代币')) {
        const closeX = boxes.find(
          b => b.armCoord && b.x > 650 && b.y < 800 && /^[xX×]$/.test(b.text.trim())
        );
        if (closeX) {
          await tapBox('close-portfolio', closeX, 800);
          continue;
        }
      }

      // 2. Active QWERTY word input screen -> enter the next share!
      if (sharesCompleted < shareWordLists.length && isQwertyKeyboardScreen(scan)) {
        const shareRes = await enterSingleShareWords(sharesCompleted, shareWordLists[sharesCompleted]);
        if (!shareRes.ok) {
          return {
            success: false,
            sharesImported: sharesCompleted,
            message: shareRes.error || `导入第 ${sharesCompleted + 1} 份分片失败`,
          };
        }
        sharesCompleted += 1;
        this.log(
          `  [ocr-slip39-import] 已完成第 ${sharesCompleted}/${shareWordLists.length} 份 SLIP39 分片输入！`
        );
        await sleep(1500);
        continue;
      }

      // 3. Welcome / Hello screen
      if (/\bHello\b|欢迎|你好/i.test(text) && !text.includes('简体中文')) {
        this.log(`  [ocr-slip39-import] Step ${step}: Welcome screen — tapping center...`);
        try {
          await this.clickAt(212, 65);
        } finally {
          await this.parkArm();
        }
        await sleep(1500);
        continue;
      }

      // 4. Language selection -> 简体中文
      const zhBtn = findBtn(boxes, /^简体中文$/);
      if (zhBtn) {
        await tapBox('简体中文', zhBtn, 2500);
        continue;
      }

      // 5. Setup mode -> 手动设置
      const manualBtn = findBtn(boxes, /^手动设置$/);
      if (manualBtn) {
        await tapBox('手动设置', manualBtn, 1600);
        continue;
      }

      // 6. Device naming / SeedCard optional backup -> 暂不
      if (text.includes('命名') || text.includes('名称') || /SeedCard/i.test(text)) {
        const skipBtn = findBtn(boxes, /^(暂不|跳过)$/);
        if (skipBtn) {
          await tapBox(/SeedCard/i.test(text) ? '暂不-SeedCard' : '暂不命名', skipBtn, 1000);
          continue;
        }
      }

      // 7. PIN keypad screen
      if (this.isPinScreen(scan)) {
        this.log(`  [ocr-slip39-import] Step ${step}: PIN keypad — entering PIN...`);
        await this.autoEnterPin(dummySignal);
        await sleep(1200);
        continue;
      }

      // 8. Wallet entry ("设置您的钱包") -> click "恢复钱包" / "导入"
      if (
        text.includes('设置您的钱包') ||
        (text.includes('创建') && (text.includes('恢复') || text.includes('导入')))
      ) {
        const restoreBtn = findBtn(boxes, /^(恢复钱包|恢复|导入钱包|导入)$/, 1100);
        if (restoreBtn) {
          await tapBox('恢复钱包', restoreBtn, 1200);
          continue;
        }
      }

      // 9. Recovery method choice ("助记词" vs "Lite" / "KeyTag") -> click "助记词"
      if (
        !selectedWordCount &&
        (text.includes('恢复方式') || text.includes('选择恢复') || /OneKey\s*Lite/i.test(text))
      ) {
        const mnemBtn = findBtn(boxes, /^(助记词|标准助记词|使用助记词|恢复助记词)$/, 800);
        if (mnemBtn) {
          await tapBox('选择助记词', mnemBtn, 1100);
          continue;
        }
      }

      // 10. Word count picker (12 / 18 / 24 / 20 / 33) -> scroll to reveal 20/33 and select!
      if (!selectedWordCount && /(12\s*个|18\s*个|24\s*个|20\s*个|33\s*个|选择.*词|单词数)/.test(text)) {
        const targetPattern = new RegExp(`^${wordCount}\\s*(个单词|位|词)?$`, 'i');
        const targetBtn = boxes
          .filter(
            b =>
              b.armCoord &&
              b.y >= 700 &&
              b.y <= 1620 &&
              (targetPattern.test(b.text.trim()) || b.text.trim().startsWith(`${wordCount}个`))
          )
          .sort((a, b) => a.y - b.y)[0];
        if (targetBtn) {
          await tapBox(`选择${wordCount}词`, targetBtn, 1000);
          selectedWordCount = true;
          continue;
        }
        // 20 / 33 words are at the bottom of the picker -> scroll up
        this.log(`  [${tag}] Step ${step}: Word count picker — scrolling up to reveal ${wordCount} words...`);
        await this.swipeCalibrated(213, 85, 213, 55, 2);
        await sleep(1000);
        continue;
      }

      // 11. Inter-share / post-import Continue / Confirm / Done / Start buttons
      const actionBtn = findBtn(
        boxes,
        /^(继续|下一步|完成|开始使用|进入主页|跳过|暂不|确认|好的|开始输入|输入下一份|输入助记词|仅PIN|仅\s*PIN)$/,
        1050
      );
      if (actionBtn) {
        await tapBox(actionBtn.text.trim(), actionBtn, 1300);
        continue;
      }

      // 12. Unlock screen if device dimmed & locked mid-flow
      if (/解锁|unlock/i.test(text)) {
        const unlockBtn = findBtn(boxes, /解锁|unlock/i);
        if (unlockBtn) {
          await tapBox('解锁', unlockBtn, 700);
          continue;
        }
      }

      this.log(`  [ocr-slip39-import] Step ${step}: waiting on screen ("${compact.slice(0, 75)}")...`);
      await sleep(800);
    }

    return {
      success: false,
      sharesImported: sharesCompleted,
      message: `闭环 OCR 导入 SLIP39 钱包未能在 ${maxNavSteps} 步内完成（已导入 ${sharesCompleted}/${shareWordLists.length} 份）`,
    };
  }

  /**
   * Enters an explicit PIN once on the currently displayed PIN keypad (no automatic retries),
   * parks the arm, and returns the post-submission OCR scan (useful for wrong-PIN assertions
   * and single-shot PIN entry inside device-side menus).
   */
  public async enterPinOnce(pin: string, waitAfterMs = 900): Promise<OcrScanPayload | null> {
    await this.ensureMcpInitialized();
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const scan = await this.ocrScan(false);
      if (!scan?.success || !this.isPinScreen(scan)) {
        await sleep(350);
        continue;
      }
      const keypad = this.findKeypadCoords(scan);
      if (!keypad) {
        await sleep(350);
        continue;
      }
      const missingDigit = [...pin].find(d => !keypad.digits.has(d));
      if (missingDigit) {
        await sleep(350);
        continue;
      }
      const taps = [
        ...[...pin].map(ch => {
          const pt = keypad.digits.get(ch)!;
          return { x: pt.x, y: pt.y, settleBeforeMs: 80, clickDelayMs: 95, delayAfterMs: 85 };
        }),
        {
          x: keypad.confirm.x,
          y: Math.min(96, keypad.confirm.y),
          settleBeforeMs: 90,
          clickDelayMs: 100,
          delayAfterMs: 80,
        },
      ];
      const park = this.getNearParkPos();
      await this.fastBatchTap(taps, {
        x: park.x,
        y: park.y,
        delayAfterMs: Math.max(220, Math.min(waitAfterMs, 500)),
      });
      if (waitAfterMs > 500) {
        await sleep(waitAfterMs - 500);
      }
      return this.ocrScan(false);
    }
    return null;
  }

  /**
   * Types a single BIP39 or SLIP39 word on an already-open Neo/Pro2 QWERTY input screen
   * and confirms the OCR-matched autocomplete suggestion pill (full OCR-verified slow/self-heal path).
   */
  public async enterSingleMnemonicWord(
    word: string,
    mode: 'slip39' | 'bip39' = 'slip39',
    isLastWord = false,
    initialScan?: OcrScanPayload | null
  ): Promise<{ ok: boolean; error?: string }> {
    const activeWordlist = mode === 'bip39' ? englishWordlist : SLIP39_WORDLIST;
    const targetWord = word.trim().toLowerCase();
    const prefix = shortestUniquePrefix(targetWord, activeWordlist);
    const park = this.getNearParkPos();
    const normWord = (s: string) =>
      s.trim().toLowerCase().replace(/1/g, 'l').replace(/0/g, 'o').replace(/[^a-z]/g, '');

    const typeLettersFast = async (letters: string) => {
      const letterTaps = [...letters.toLowerCase()]
        .map(ch => NEO_QWERTY_COORDS[ch])
        .filter((pt): pt is { x: number; y: number } => Boolean(pt))
        .map((pt, i, arr) => ({
          x: pt.x,
          y: pt.y,
          settleBeforeMs: 75,
          clickDelayMs: 95,
          delayAfterMs: i === arr.length - 1 ? 160 : 70,
        }));
      if (letterTaps.length > 0) {
        await this.fastBatchTap(letterTaps, { x: park.x, y: park.y, delayAfterMs: 240 });
      }
    };

    const clearInputWithBackspace = async (count: number) => {
      const taps = Array.from({ length: count }, () => ({
        x: 231,
        y: 92,
        settleBeforeMs: 80,
        clickDelayMs: 95,
        delayAfterMs: 90,
      }));
      await this.fastBatchTap(taps, { x: park.x, y: park.y, delayAfterMs: 240 });
    };

    const readInputFieldPrefix = (boxes: OcrBox[]): string => {
      const fieldBox = boxes.find(
        b =>
          b.y >= 740 &&
          b.y <= 920 &&
          /^[a-zA-Z01|Il]{1,15}$/.test(b.text.trim()) &&
          !/^neo$/i.test(b.text.trim())
      );
      if (!fieldBox) return '';
      const raw = fieldBox.text.trim();
      if (/^[|1Il]$/.test(raw)) return '';
      const cleaned = raw.replace(/\|/g, '').toLowerCase();
      if (cleaned.length >= 2 && /[1li]$/.test(cleaned)) {
        const stripped = cleaned.slice(0, -1).replace(/1/g, 'l').replace(/0/g, 'o');
        const full = cleaned.replace(/1/g, 'l').replace(/0/g, 'o');
        if (targetWord.startsWith(stripped) && !targetWord.startsWith(full)) {
          return stripped;
        }
      }
      return cleaned.replace(/1/g, 'l').replace(/0/g, 'o').replace(/[^a-z]/g, '');
    };

    const findSuggestionBox = (sc: OcrScanPayload): OcrBox | undefined => {
      const candBoxes = (sc.boxes || []).filter(
        b => b.armCoord && b.y >= 1080 && b.y <= 1275 && /^[a-zA-Z01]{3,14}$/.test(b.text.trim())
      );
      const exact = candBoxes.find(b => normWord(b.text) === targetWord);
      if (exact) return exact;
      const multiBoxes = (sc.boxes || []).filter(
        b => b.armCoord && b.y >= 1080 && b.y <= 1275 && /\s/.test(b.text.trim())
      );
      for (const mb of multiBoxes) {
        const parts = mb.text.trim().split(/\s+/);
        const idx = parts.findIndex(p => normWord(p) === targetWord);
        if (idx >= 0) {
          const estX = idx === 0 ? 196 : Math.min(228, mb.armCoord!.x + idx * 14);
          return { ...mb, text: parts[idx], armCoord: { x: estX, y: mb.armCoord!.y } };
        }
      }
      return candBoxes.find(b => levenshtein(normWord(b.text), targetWord) <= 1);
    };

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const scan = attempt === 0 && initialScan?.success ? initialScan : await this.ocrScan(false);
      if (!scan?.success || !scan.boxes) {
        await sleep(400);
        continue;
      }

      let suggestion = findSuggestionBox(scan);
      if (!suggestion) {
        const currentTyped = readInputFieldPrefix(scan.boxes);
        if (currentTyped.length > 0 && !targetWord.startsWith(currentTyped)) {
          await clearInputWithBackspace(currentTyped.length + 2);
          continue;
        }

        const toType =
          currentTyped.length > 0 && prefix.startsWith(currentTyped)
            ? prefix.slice(currentTyped.length)
            : currentTyped.length >= prefix.length && targetWord.startsWith(currentTyped)
            ? targetWord.slice(currentTyped.length, currentTyped.length + 2)
            : prefix;

        await typeLettersFast(toType);

        const postScan = await this.ocrScan(false);
        if (!postScan?.success) continue;
        suggestion = findSuggestionBox(postScan);
        if (!suggestion) {
          const postTyped = readInputFieldPrefix(postScan.boxes || []);
          if (postTyped.length > 0 && !targetWord.startsWith(postTyped)) {
            await clearInputWithBackspace(postTyped.length + 2);
          }
          continue;
        }
      }

      await this.fastBatchTap(
        [
          {
            x: suggestion.armCoord!.x,
            y: suggestion.armCoord!.y,
            settleBeforeMs: 95,
            clickDelayMs: 100,
            delayAfterMs: isLastWord ? 600 : 120,
          },
        ],
        { x: park.x, y: park.y, delayAfterMs: isLastWord ? 700 : 220 }
      );
      return { ok: true };
    }

    return { ok: false, error: `单词 "${targetWord}" 输入超时` };
  }

  /**
   * High-speed Fast-Path burst word entry with periodic OCR checkpoint & automatic self-healing.
   *
   * Because every BIP39/SLIP39 word is uniquely identified by its 3–4 letter prefix, Neo displays
   * the unique candidate pill at a fixed calibrated coordinate (197, 69). Typing bursts of up to
   * 4 words in a single `arm-batch-tap` RPC without parking between words cuts per-word latency
   * from ~7.25s down to ~1.7–2.2s while preserving 100% OCR-verified self-healing on any missed tap.
   */
  public async enterMnemonicWordsBurst(
    words: string[],
    mode: 'slip39' | 'bip39' = 'slip39',
    label = '助记词'
  ): Promise<{ ok: boolean; stoppedEarly?: boolean; lastScan?: OcrScanPayload | null; error?: string }> {
    const wordCount = words.length;
    const activeWordlist = mode === 'bip39' ? englishWordlist : SLIP39_WORDLIST;
    const park = this.getNearParkPos();
    const BURST_SIZE = 4;
    const FIRST_CANDIDATE_PILL = { x: 197, y: 69 };

    this.log(`  [fast-input] 开始快路径输入「${label}」（共 ${wordCount} 词，burst=${BURST_SIZE}）...`);

    const isQwertyScreen = (scan: OcrScanPayload): boolean => {
      const boxes = scan.boxes || [];
      const text = scan.text || '';
      if (/分片\s*\d+\s*[·.\-]\s*\d{1,2}\s*[\/1Il]\s*(?:20|33)/.test(text)) return true;
      if (
        /(?:^|\s)\d{1,2}\s*[\/]\s*(?:12|18|20|24|33)(?:\s|$)/.test(text) &&
        !text.includes('完成')
      ) {
        return true;
      }
      if (
        new RegExp(`(?:单词|第)\\s*#?\\s*\\d{1,2}\\s*(?:个|[\\/1Il]\\s*${wordCount})`).test(text) &&
        !text.includes('完成') &&
        !text.includes('选择')
      ) {
        return true;
      }
      const singleLetters = new Set(
        boxes
          .filter(b => b.y >= 1250 && /^[a-zA-Z]$/.test(b.text.trim()))
          .map(b => b.text.trim().toLowerCase())
      );
      return singleLetters.size >= 8;
    };

    const TERMINAL_FEEDBACK_RE =
      /(请输入其他分片|助记词重复|助记词错误|属于另一个钱包|无效短语|分片已接受|您输入的助记词相符|备份已验证|您的备份正确)/;

    const parsePromptedWordIndex = (text: string): number | null => {
      const compact = text.replace(/\s+/g, ' ');
      const m =
        compact.match(
          new RegExp(`分片\\s*\\d+\\s*[·.\\-]\\s*(\\d{1,2})\\s*[\\/1Il]\\s*${wordCount}`)
        ) ||
        compact.match(new RegExp(`(\\d{1,2})\\s*\\/\\s*${wordCount}`)) ||
        compact.match(new RegExp(`(?:^|\\s)(\\d{1,2})[1Il]${wordCount}(?:\\s|$)`)) ||
        compact.match(/(?:单词|word)\s*#?\s*(\d{1,2})/i) ||
        compact.match(/第\s*(\d{1,2})\s*个/);
      if (!m) return null;
      const idx = parseInt(m[1], 10);
      return idx >= 1 && idx <= wordCount ? idx : null;
    };

    const hasPartialTypedInput = (boxes: OcrBox[]): boolean => {
      const fieldBox = boxes.find(
        b =>
          b.y >= 740 &&
          b.y <= 920 &&
          /^[a-zA-Z01|Il]{1,15}$/.test(b.text.trim()) &&
          !/^neo$/i.test(b.text.trim())
      );
      if (!fieldBox) return false;
      const raw = fieldBox.text.trim();
      return !/^[|1Il]$/.test(raw);
    };

    const buildWordFastTaps = (
      targetWord: string,
      isLastWordInShare: boolean
    ): Array<{
      x: number;
      y: number;
      settleBeforeMs: number;
      clickDelayMs: number;
      delayAfterMs: number;
    }> | null => {
      const lower = targetWord.trim().toLowerCase();
      const prefix = shortestUniquePrefix(lower, activeWordlist);
      const matches = activeWordlist.filter(w => w.startsWith(prefix));
      // Only fast-path when prefix uniquely identifies a single word (100% of SLIP39, ~98.5% of BIP39)
      if (matches.length !== 1 || matches[0] !== lower) return null;

      const taps: Array<{
        x: number;
        y: number;
        settleBeforeMs: number;
        clickDelayMs: number;
        delayAfterMs: number;
      }> = [];
      for (let i = 0; i < prefix.length; i += 1) {
        const pt = NEO_QWERTY_COORDS[prefix[i]];
        if (!pt) return null;
        taps.push({
          x: pt.x,
          y: pt.y,
          settleBeforeMs: 75,
          clickDelayMs: 95,
          delayAfterMs: i === prefix.length - 1 ? 210 : 75,
        });
      }
      taps.push({
        x: FIRST_CANDIDATE_PILL.x,
        y: FIRST_CANDIDATE_PILL.y,
        settleBeforeMs: 100,
        clickDelayMs: 100,
        delayAfterMs: isLastWordInShare ? 950 : 280,
      });
      return taps;
    };

    let expectedPos = 1;
    let stuckSteps = 0;
    let forceSlowNextWord = false;
    let cachedScan: OcrScanPayload | null = null;

    while (expectedPos <= wordCount) {
      if (stuckSteps > 12) {
        const lastScan = cachedScan || (await this.ocrScan(false));
        return { ok: false, lastScan, error: `${label} 第 ${expectedPos} 词连续异常超限` };
      }

      const scan = cachedScan ?? (await this.ocrScan(false));
      cachedScan = null;
      if (!scan?.success || !scan.boxes || scan.boxes.length === 0) {
        if (stuckSteps === 2) {
          await this.wakeScreen();
        }
        await sleep(400);
        stuckSteps += 1;
        continue;
      }

      if (!isQwertyScreen(scan)) {
        if (TERMINAL_FEEDBACK_RE.test(scan.text || '')) {
          this.log(
            `  [fast-input] ${label} 在第 ${expectedPos} 词处收到设备反馈页（"${(scan.text || '')
              .replace(/\s+/g, ' ')
              .slice(0, 50)}"），立即返回`
          );
          return { ok: true, stoppedEarly: expectedPos <= wordCount, lastScan: scan };
        }
        const contBtn = scan.boxes
          .filter(
            b =>
              b.armCoord &&
              b.y >= 1100 &&
              /^(继续|下一步|开始输入|输入助记词|确认)$/.test(b.text.trim())
          )
          .sort((a, b) => b.y - a.y)[0];
        if (contBtn?.armCoord) {
          await this.tapCalibrated(contBtn.armCoord.x, Math.min(94, contBtn.armCoord.y), 750);
          continue;
        }
        // Transient blurred / transition frame — wait briefly and re-scan instead of exiting early
        await sleep(450);
        stuckSteps += 1;
        continue;
      }

      const screenIdx = parsePromptedWordIndex(scan.text || '');
      if (screenIdx !== null && screenIdx !== expectedPos) {
        if (screenIdx < expectedPos) {
          this.log(
            `  [fast-input] 校验回退 W${expectedPos} -> W${screenIdx}，自动切换单字 OCR 自愈`
          );
          forceSlowNextWord = true;
        } else {
          this.log(`  [fast-input] 屏幕同步词序 ${expectedPos} -> ${screenIdx}`);
        }
        expectedPos = screenIdx;
      }

      // If input box has leftover letters or we rolled back from a burst, self-heal this 1 word via full OCR
      if (forceSlowNextWord || hasPartialTypedInput(scan.boxes)) {
        const targetWord = words[expectedPos - 1];
        this.log(`  [fast-input] [自愈] ${label} · W${expectedPos}/${wordCount} "${targetWord}"`);
        const res = await this.enterSingleMnemonicWord(
          targetWord,
          mode,
          expectedPos === wordCount,
          scan
        );
        forceSlowNextWord = false;
        if (!res.ok) {
          stuckSteps += 1;
          continue;
        }
        expectedPos += 1;
        stuckSteps = 0;
        continue;
      }

      // Build a fast-path burst of up to BURST_SIZE words (always breaking at W4 for SLIP39 duplicate detection & final word)
      const burstTaps: Array<{
        x: number;
        y: number;
        settleBeforeMs: number;
        clickDelayMs: number;
        delayAfterMs: number;
      }> = [];
      const burstWords: string[] = [];
      let pos = expectedPos;

      while (pos <= wordCount && burstWords.length < BURST_SIZE) {
        const wt = buildWordFastTaps(words[pos - 1], pos === wordCount);
        if (!wt) break;
        burstTaps.push(...wt);
        burstWords.push(words[pos - 1]);
        const hitDupCheckpoint = mode === 'slip39' && pos === 4;
        pos += 1;
        if (hitDupCheckpoint) break;
      }

      // Current word couldn't be fast-pathed (e.g., rare ambiguous 3-letter BIP39 word) -> slow OCR path
      if (burstWords.length === 0) {
        const targetWord = words[expectedPos - 1];
        this.log(`  [fast-input] [OCR] ${label} · W${expectedPos}/${wordCount} "${targetWord}"`);
        const res = await this.enterSingleMnemonicWord(
          targetWord,
          mode,
          expectedPos === wordCount,
          scan
        );
        if (!res.ok) {
          stuckSteps += 1;
          continue;
        }
        expectedPos += 1;
        stuckSteps = 0;
        continue;
      }

      const endPos = expectedPos + burstWords.length - 1;
      const isFinalBurst = endPos === wordCount;
      this.log(
        `  [fast-input] ${label} · W${expectedPos}..${endPos}/${wordCount} [${burstWords.join(', ')}]`
      );

      const tapOk = await this.fastBatchTap(burstTaps, {
        x: park.x,
        y: park.y,
        delayAfterMs: isFinalBurst ? 650 : 350,
      });
      if (!tapOk) {
        stuckSteps += 1;
        forceSlowNextWord = true;
        continue;
      }

      let postScan = await this.ocrScan(false);
      // If the immediate post-park frame was blurred / unreadable, re-scan once after 400ms
      const isCleanFeedback = Boolean(
        postScan?.success && TERMINAL_FEEDBACK_RE.test(postScan.text || '')
      );
      if (
        !postScan?.success ||
        (!isCleanFeedback &&
          ((!isQwertyScreen(postScan) && (postScan.text || '').trim().length < 6) ||
            (isQwertyScreen(postScan) && parsePromptedWordIndex(postScan.text || '') === null)))
      ) {
        await sleep(400);
        const retryScan = await this.ocrScan(false);
        if (retryScan?.success) postScan = retryScan;
      }

      if (isFinalBurst) {
        // Verify we actually left the QWERTY keyboard; if still on keyboard, self-heal from screenIdx!
        if (postScan?.success && isQwertyScreen(postScan) && !TERMINAL_FEEDBACK_RE.test(postScan.text || '')) {
          const postIdx = parsePromptedWordIndex(postScan.text || '');
          const recoverPos = postIdx ?? expectedPos;
          this.log(
            `  [fast-input] 末轮连打后仍停留在键盘 W${recoverPos}/${wordCount}，自动回退自愈...`
          );
          expectedPos = recoverPos;
          forceSlowNextWord = true;
          cachedScan = postScan;
          stuckSteps += 1;
          continue;
        }
        return { ok: true, lastScan: postScan };
      }

      // Immediate checkpoint verification: if a word in this burst missed, roll back right now!
      if (postScan?.success && isQwertyScreen(postScan)) {
        const postIdx = parsePromptedWordIndex(postScan.text || '');
        if (postIdx !== null && postIdx < endPos + 1) {
          this.log(
            `  [fast-input] 连打后校验回退 W${endPos + 1} -> W${postIdx}，立即切换单字 OCR 自愈`
          );
          expectedPos = postIdx;
          forceSlowNextWord = true;
          cachedScan = postScan;
          stuckSteps += 1;
          continue;
        }
      }

      expectedPos = endPos + 1;
      cachedScan = postScan;
      stuckSteps = 0;
    }

    const finalScan = cachedScan || (await this.ocrScan(false));
    return { ok: true, lastScan: finalScan };
  }

  /**
   * Enters a full 20-word or 33-word SLIP39 share on an already-active QWERTY input screen
   * (used by Check Backup & Create New Backup flows).
   */
  public async enterSlip39ShareWords(
    words: string[],
    label = 'SLIP39 份额'
  ): Promise<{ ok: boolean; stoppedEarly?: boolean; lastScan?: OcrScanPayload | null; error?: string }> {
    return this.enterMnemonicWordsBurst(words, 'slip39', label);
  }

  /**
   * Captures a single 20-word or 33-word SLIP39 share from the device backup display page
   * (with automatic scrolling & RS1024 checksum repair) and completes the random 3-word quiz.
   */
  public async captureAndVerifyNewSlip39Share(
    expectedWordCount: 20 | 33,
    shareIndexLabel: string,
    previousShares: string[] = [],
    maxSteps = 65
  ): Promise<{ ok: boolean; share?: string; error?: string }> {
    const wordMap = new Map<number, string>();
    let verifiedWords: string[] = [];
    let quizCount = 0;
    let scrollDirDown = true;

    const findBtn = (boxes: OcrBox[], pattern: RegExp, minY = 1050): OcrBox | undefined =>
      boxes
        .filter(b => b.armCoord && b.y >= minY && pattern.test(b.text.trim()))
        .sort((a, b) => b.y - a.y)[0];

    for (let step = 1; step <= maxSteps; step += 1) {
      const scan = await this.ocrScan(false);
      if (!scan?.success || !scan.boxes) {
        await sleep(600);
        continue;
      }
      const boxes = scan.boxes;
      const text = scan.text || '';
      const compact = text.replace(/\s+/g, ' ');

      // 1. Random 3-word quiz screen ("单词#N" / "第 N 个")
      const quizMatch = compact.match(/(?:单词|word)\s*#?\s*(\d{1,2})|第\s*(\d{1,2})\s*个/i);
      if (quizMatch && verifiedWords.length === expectedWordCount) {
        const wordIdx = parseInt(quizMatch[1] || quizMatch[2], 10);
        const expectedWord = verifiedWords[wordIdx - 1];
        if (expectedWord) {
          const optionBoxes = boxes.filter(
            b => b.armCoord && b.y >= 950 && /^[a-zA-Z01]{3,14}$/.test(b.text.trim())
          );
          const normOpt = (s: string) =>
            s.trim().toLowerCase().replace(/1/g, 'l').replace(/0/g, 'o');
          let targetBox = optionBoxes.find(b => normOpt(b.text) === expectedWord);
          if (!targetBox) {
            targetBox = optionBoxes.find(b => levenshtein(normOpt(b.text), expectedWord) <= 1);
          }
          if (targetBox?.armCoord) {
            quizCount += 1;
            this.log(
              `  [slip39-backup] ${shareIndexLabel} 随机核对 #${quizCount}（单词 #${wordIdx}="${expectedWord}"）-> 点击 "${targetBox.text.trim()}"`
            );
            await this.tapCalibrated(targetBox.armCoord.x, Math.min(94, targetBox.armCoord.y), 620);
            continue;
          }
        }
      }

      // 2. Share completed transition screen after passing quiz
      if (verifiedWords.length === expectedWordCount && quizCount > 0) {
        // Check if we've reached "已备份" / "创建成功" / "备份完成" / next share intro / Wallet menu
        if (
          /(备份完成|已创建|已完成|核对成功|继续备份下一份|下一份|钱包|核对助记词|创建多重备份)/.test(
            text
          )
        ) {
          const nextBtn = findBtn(
            boxes,
            /^(继续|下一步|完成|好的|开始备份|备份下一份|确认)$/,
            1150
          );
          if (nextBtn?.armCoord && !text.includes('核对助记词')) {
            await this.tapCalibrated(nextBtn.armCoord.x, Math.min(94, nextBtn.armCoord.y), 650);
          }
          return { ok: true, share: verifiedWords.join(' ') };
        }
        // Or next share's word display already appeared!
        const nextExtracted = extractIndexedMnemonicWords(
          boxes,
          expectedWordCount,
          SLIP39_WORDLIST,
          SLIP39_WORD_SET
        );
        if (nextExtracted.size >= 4) {
          const differs = [...nextExtracted.entries()].some(
            ([idx, w]) => verifiedWords[idx - 1] && verifiedWords[idx - 1] !== w
          );
          if (differs) {
            return { ok: true, share: verifiedWords.join(' ') };
          }
        }
        const contBtn = findBtn(boxes, /^(继续|下一步|完成|确认|好的)$/, 1150);
        if (contBtn?.armCoord) {
          await this.tapCalibrated(contBtn.armCoord.x, Math.min(94, contBtn.armCoord.y), 650);
          return { ok: true, share: verifiedWords.join(' ') };
        }
      }

      // 3. Word list display screen -> collect all expectedWordCount words
      if (verifiedWords.length < expectedWordCount) {
        const extracted = extractIndexedMnemonicWords(
          boxes,
          expectedWordCount,
          SLIP39_WORDLIST,
          SLIP39_WORD_SET
        );
        if (extracted.size >= 4) {
          for (const [k, v] of extracted.entries()) {
            wordMap.set(k, v);
          }
          this.log(
            `  [slip39-backup] ${shareIndexLabel} 已采集 ${wordMap.size}/${expectedWordCount} 词`
          );

          if (wordMap.size === expectedWordCount) {
            const ordered = Array.from(
              { length: expectedWordCount },
              (_, i) => wordMap.get(i + 1) || ''
            );
            const repaired = repairSlip39ByChecksum(ordered);
            if (repaired) {
              const shareStr = repaired.join(' ');
              if (previousShares.includes(shareStr)) {
                const contBtn = findBtn(boxes, /^(备份|继续|下一步|完成|验证|已记下)$/, 1150);
                if (contBtn?.armCoord) {
                  await this.tapCalibrated(contBtn.armCoord.x, Math.min(94, contBtn.armCoord.y), 650);
                } else {
                  await this.swipeCalibrated(213, 85, 213, 45, 2);
                  await sleep(550);
                }
                continue;
              }
              verifiedWords = repaired;
              this.log(
                `  [slip39-backup] ${shareIndexLabel} RS1024 校验通过 (${expectedWordCount} 词)`
              );
              const contBtn = findBtn(boxes, /^(备份|继续|下一步|完成|验证|已记下)$/, 1150);
              if (contBtn?.armCoord) {
                await this.tapCalibrated(contBtn.armCoord.x, Math.min(94, contBtn.armCoord.y), 650);
              } else {
                await this.swipeCalibrated(213, 85, 213, 45, 2);
                await sleep(600);
              }
              continue;
            } else {
              this.log(
                `  [slip39-backup] ${shareIndexLabel} 采集满 ${expectedWordCount} 词但 RS1024 校验未过，回到顶部重扫...`
              );
              wordMap.clear();
              scrollDirDown = true;
              await this.swipeCalibrated(213, 46, 213, 86, 2);
              await sleep(600);
              if (expectedWordCount === 33) {
                await this.swipeCalibrated(213, 46, 213, 86, 2);
                await sleep(600);
              }
              continue;
            }
          } else {
            const missing = Array.from({ length: expectedWordCount }, (_, i) => i + 1).filter(
              idx => !wordMap.has(idx)
            );
            const half = Math.ceil(expectedWordCount / 2);
            const toRow = (idx: number) => (idx <= half ? idx : idx - half);
            const visibleRows = [...extracted.keys()].map(toRow);
            const missingRows = missing.map(toRow);
            const minVisRow = Math.min(...visibleRows);
            const maxVisRow = Math.max(...visibleRows);
            const minMissRow = Math.min(...missingRows);
            const maxMissRow = Math.max(...missingRows);

            if (maxMissRow > maxVisRow && scrollDirDown) {
              await this.swipeCalibrated(213, 84, 213, 46, 2);
            } else if (minMissRow < minVisRow) {
              scrollDirDown = false;
              await this.swipeCalibrated(213, 46, 213, 84, 2);
            } else if (maxMissRow > maxVisRow) {
              scrollDirDown = true;
              await this.swipeCalibrated(213, 84, 213, 46, 2);
            } else {
              // Missing word is within visible row span (possibly near bezel) -> gentle nudge to recenter
              scrollDirDown = !scrollDirDown;
              await this.swipeCalibrated(
                213,
                scrollDirDown ? 74 : 56,
                213,
                scrollDirDown ? 56 : 74,
                2
              );
            }
            await sleep(650);
            continue;
          }
        }
      }

      // 4. Intermediate Continue / Start Backup / Verify / Retry buttons
      const actionBtn = findBtn(
        boxes,
        /^(继续|开始备份|备份|验证|开始核对|核对|下一步|重试|重新验证|完成|确认|好的)$/,
        1100
      );
      if (actionBtn?.armCoord) {
        await this.tapCalibrated(actionBtn.armCoord.x, Math.min(94, actionBtn.armCoord.y), 1100);
        continue;
      }

      await sleep(750);
    }

    return {
      ok: false,
      error: `${shareIndexLabel} 采集与核对超时（已采集 ${wordMap.size}/${expectedWordCount} 词，核对 ${quizCount} 词）`,
    };
  }

  public isPinScreen(scan: OcrScanPayload): boolean {
    // Only treat as an active PIN keypad when the numeric grid (0..9) is actually rendered.
    // Excludes PIN intro pages AND SLIP39 share/threshold grids (which start at 2 and mention 分片/份额/阈值).
    const text = scan.text || '';
    if (/份额|分片|阈值/.test(text)) return false;
    const digits = new Set(
      (scan.boxes || [])
        .filter(
          b =>
            b.y > 900 &&
            (!b.armCoord || (b.armCoord.x >= 188 && b.armCoord.x <= 236 && b.armCoord.y >= 52 && b.armCoord.y <= 98))
        )
        .map(b => b.text.trim())
        .filter(s => /^[0-9]$/.test(s))
    );
    if (digits.size >= 8 && (digits.has('0') || digits.has('1'))) return true;
    // Handle transient glare where PP-OCRv6 misses 2–4 digits (e.g. "输入PIN 1 2 4 5 8 9 0")
    if (
      /(输入\s*PIN|输入新\s*PIN|确认\s*PIN|输入当前\s*PIN|PIN\s*错误|Enter\s*PIN)/i.test(text) &&
      digits.size >= 3
    ) {
      return true;
    }
    return false;
  }

  private findKeypadCoords(scan: OcrScanPayload): {
    digits: Map<string, { x: number; y: number }>;
    confirm: { x: number; y: number };
  } | null {
    const boxes = scan.boxes || [];
    const digits = new Map<string, { x: number; y: number }>();

    const NEO_FIXED_PIN_COORDS: Record<string, { x: number; y: number }> = {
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

    // Filter to in-screen lower keypad region (exclude status bar and outer bezel noise boxes)
    for (const box of boxes) {
      const label = box.text.trim();
      if (
        /^[0-9]$/.test(label) &&
        box.armCoord &&
        box.y > 900 &&
        box.armCoord.x >= 188 &&
        box.armCoord.x <= 236 &&
        box.armCoord.y >= 52 &&
        box.armCoord.y <= 98
      ) {
        digits.set(label, { x: box.armCoord.x, y: box.armCoord.y });
      }
    }

    // Detect if the visible digits match the standard fixed 3x4 Neo keypad layout.
    // If so, safely fill any OCR-missed digits (e.g. 1/3/7 under glare) without breaking randomized keypads!
    if (digits.size >= 3) {
      let fixedMatches = 0;
      let fixedMismatches = 0;
      for (const [d, pt] of digits.entries()) {
        const ref = NEO_FIXED_PIN_COORDS[d];
        if (!ref) continue;
        if (Math.abs(pt.x - ref.x) <= 6 && Math.abs(pt.y - ref.y) <= 6) {
          fixedMatches += 1;
        } else {
          fixedMismatches += 1;
        }
      }
      if (fixedMatches >= 3 && fixedMismatches === 0) {
        for (const [d, ref] of Object.entries(NEO_FIXED_PIN_COORDS)) {
          if (!digits.has(d)) {
            digits.set(d, { ...ref });
          }
        }
        return {
          digits,
          confirm: { x: 227, y: 95 },
        };
      }
    }

    // Randomized keypad mode: require at least 8 OCR-recognized digits to infer grid cleanly
    if (digits.size < 8) return null;

    // Cluster X into 3 columns and Y into 4 rows to compute exact bottom-right confirm (✓) coordinate
    const xs = [...digits.values()].map(p => p.x).sort((a, b) => a - b);
    const ys = [...digits.values()].map(p => p.y).sort((a, b) => a - b);
    const minX = xs[0];
    const maxX = xs[xs.length - 1];
    const minY = ys[0];
    const maxY = ys[ys.length - 1];

    const colSpan = maxX - minX;
    const rowSpan = maxY - minY;
    if (colSpan < 16 || rowSpan < 16) return null;

    const estimatedConfirmY = Math.min(96, rowSpan >= 30 ? maxY : Math.round(minY + (rowSpan / 2) * 3));
    const estimatedConfirmX = Math.min(230, colSpan >= 22 ? maxX : Math.round(minX + colSpan * 2));

    return {
      digits,
      confirm: { x: estimatedConfirmX, y: estimatedConfirmY },
    };
  }

  /**
   * Automatically reads keypad via OCR (handles both fixed and random keypad layouts!)
   * and enters the configured PIN. Waits patiently while USB deviceUnlock renders the PIN pad.
   */
  public async autoEnterPin(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return false;
    this.log(`  [auto-arm] PIN requested — scanning keypad via OCR...`);

    let darkFrames = 0;

    for (let attempt = 0; attempt < 28; attempt += 1) {
      if (signal.aborted) return false;
      await sleep(attempt === 0 ? 700 : 600);
      if (signal.aborted) return false;

      const scan = await this.ocrScan(false);
      if (!scan?.success) continue;

      if (!scan.boxes || scan.boxes.length === 0) {
        darkFrames += 1;
        if (darkFrames === 3) {
          this.log('  [auto-arm] Screen dark during PIN wait — tapping to wake...');
          await this.wakeScreen();
        }
        continue;
      }
      darkFrames = 0;

      if (!this.isPinScreen(scan)) {
        // Keep waiting until the device renders the PIN keypad (or signal aborts if already unlocked)
        if (attempt === 4 || attempt === 10 || attempt === 18) {
          const preview = (scan.text || '').replace(/\s+/g, ' ').slice(0, 60);
          this.log(`  [auto-arm] Waiting for PIN keypad (attempt ${attempt + 1}, screen="${preview}")...`);
        }
        continue;
      }

      const keypad = this.findKeypadCoords(scan);
      if (!keypad) {
        this.log('  [auto-arm] Keypad digits not clearly recognized yet, retrying scan...');
        continue;
      }

      const activePin = this.pinOverride ?? this.pin;
      const missingDigit = [...activePin].find(d => !keypad.digits.has(d));
      if (missingDigit) {
        this.log(`  [auto-arm] Digit "${missingDigit}" not found in OCR boxes, retrying...`);
        continue;
      }

      this.log(
        `  [auto-arm] Entering ${activePin.length}-digit PIN via OCR-mapped coords (confirm@${keypad.confirm.x},${keypad.confirm.y})...`
      );
      if (signal.aborted) return false;
      const pinTaps = [
        ...[...activePin].map(ch => {
          const pt = keypad.digits.get(ch)!;
          return { x: pt.x, y: pt.y, settleBeforeMs: 80, clickDelayMs: 95, delayAfterMs: 85 };
        }),
        {
          x: keypad.confirm.x,
          y: Math.min(96, keypad.confirm.y),
          settleBeforeMs: 90,
          clickDelayMs: 100,
          delayAfterMs: 80,
        },
      ];
      const nearPark = this.getNearParkPos();
      await this.fastBatchTap(pinTaps, { x: nearPark.x, y: nearPark.y, delayAfterMs: 420 });
      if (signal.aborted) return true;
      const after = await this.ocrScan(false);
      if (after && !this.isPinScreen(after)) {
        this.log('  [auto-arm] Device unlocked successfully.');
        return true;
      }
    }
    return false;
  }

  /**
   * Closed-loop visual confirmation handler for signing / address verification prompts.
   * Handles multi-page transaction reviews, bottom action buttons, slide-to-confirm bars,
   * press-and-hold buttons, and scrollable detail pages until the CLI command finishes.
   */
  public async autoConfirmLoop(signal: AbortSignal, maxActions = 45): Promise<void> {
    this.log('  [auto-arm] Confirmation requested — starting OCR confirmation loop...');
    await sleep(450);

    let actionsTaken = 0;
    let noMatchStreak = 0;
    let darkStreak = 0;
    const deadline = Date.now() + 115_000;

    while (!signal.aborted && actionsTaken < maxActions && Date.now() < deadline) {
      const scan = await this.ocrScan(false);
      if (signal.aborted) return;
      if (!scan?.success || !scan.boxes) {
        await sleep(450);
        continue;
      }

      if (scan.boxes.length === 0) {
        darkStreak += 1;
        if (darkStreak === 4) {
          this.log('  [auto-arm] Screen dark during confirmation — waking...');
          await this.wakeScreen();
          darkStreak = 0;
        }
        await sleep(450);
        continue;
      }
      darkStreak = 0;

      if (this.isPinScreen(scan)) {
        noMatchStreak = 0;
        await this.autoEnterPin(signal);
        await sleep(400);
        continue;
      }

      const fullText = scan.text || '';
      const isHomeScreen =
        fullText.includes('安全密钥') ||
        fullText.includes('同步您的资产组合') ||
        (fullText.includes('收款') && !fullText.includes('签名') && !fullText.includes('交易'));
      if (isHomeScreen) {
        // Don't burn action budget while waiting for USB screen transition or CLI exit
        noMatchStreak = 0;
        await sleep(400);
        continue;
      }

      const allBoxes = scan.boxes.filter(b => b.armCoord && b.y > 680);
      // Prefer lower-screen action bar buttons (y >= 1180) so page headers like "确认交易" aren't mistaken for buttons
      const actionBoxes = allBoxes.filter(b => b.y >= 1180);

      // 1. Check for hold / slide confirmation bar FIRST (so "滑动确认" isn't merely clicked as "确认")
      const holdCandidate = actionBoxes
        .filter(b => HOLD_OR_SLIDE_PATTERNS.some(re => re.test(b.text.trim())))
        .sort((a, b) => b.y - a.y)[0];
      if (holdCandidate?.armCoord) {
        actionsTaken += 1;
        noMatchStreak = 0;
        const txt = holdCandidate.text.trim();
        const isUpSlide = /上滑/.test(txt);
        const isSlide = /(滑动|右滑|上滑|slide|swipe)/i.test(txt);
        const cx = Math.min(230, Math.max(194, holdCandidate.armCoord.x));
        const cy = Math.min(94, holdCandidate.armCoord.y);

        try {
          if (isUpSlide) {
            this.log(`  [auto-arm] Action ${actionsTaken}: swipe-up (212,92)->(212,50) "${txt}"`);
            await this.callMcpTool('confirm-action', {
              action: 'slide',
              fromX: 212,
              fromY: 92,
              toX: 212,
              toY: 50,
              swipeSegments: 1,
              returnFrame: false,
            });
          } else if (isSlide) {
            // Neo/Pro2 horizontal slider spans across the bottom pill track
            const fromX = 195;
            const toX = 228;
            this.log(`  [auto-arm] Action ${actionsTaken}: sliding (${fromX},${cy})->(${toX},${cy}) "${txt}"`);
            await this.callMcpTool('confirm-action', {
              action: 'slide',
              fromX,
              fromY: cy,
              toX,
              toY: cy,
              swipeSegments: 1,
              returnFrame: false,
            });
          } else {
            // Press-and-hold confirmation ("按住签名" / "长按确认" / "Hold to sign")
            this.log(`  [auto-arm] Action ${actionsTaken}: press-and-hold @ (${cx},${cy}) "${txt}"`);
            await this.callMcpTool('confirm-action', {
              action: 'slide',
              fromX: cx,
              fromY: cy,
              toX: cx,
              toY: cy,
              swipeSegments: 12,
              returnFrame: false,
            });
          }
        } finally {
          await this.parkArm();
        }
        await sleep(850);
        continue;
      }

      // 2. Check for explicit positive action button in bottom action region (fallback to mid-screen dialogs)
      const activePatterns = this.allowDestructiveConfirm
        ? [...POSITIVE_CONFIRM_PATTERNS, ...WIPE_CONFIRM_PATTERNS]
        : POSITIVE_CONFIRM_PATTERNS;
      const findPositive = (pool: OcrBox[]) =>
        pool
          .filter(b => activePatterns.some(re => re.test(b.text.trim())))
          .sort((a, b) => b.y - a.y)[0];

      const target = findPositive(actionBoxes) ?? findPositive(allBoxes.filter(b => b.y >= 1020));
      if (target?.armCoord) {
        actionsTaken += 1;
        noMatchStreak = 0;
        const tx = Math.min(230, Math.max(194, target.armCoord.x));
        const ty = Math.min(94, target.armCoord.y);
        this.log(
          `  [auto-arm] Action ${actionsTaken}: clicking "${target.text.trim()}" @ (${tx}, ${ty})`
        );
        try {
          await this.clickAt(tx, ty);
        } finally {
          await this.parkArm();
        }
        await sleep(750);
        continue;
      }

      // 3. No button matched on this frame — could be a scrollable detail page or animation
      noMatchStreak += 1;
      const preview = fullText.replace(/\s+/g, ' ').slice(0, 100);
      this.log(`  [auto-arm] Scanning screen (noMatch=${noMatchStreak}, "${preview}")...`);

      // After 2 consecutive unmatched non-empty signing frames, try scrolling down to reveal bottom action bar
      if (noMatchStreak >= 2 && allBoxes.length > 0 && !signal.aborted) {
        actionsTaken += 1;
        this.log(`  [auto-arm] Action ${actionsTaken}: scrolling down on detail screen (212,84)->(212,50)...`);
        try {
          await this.callMcpTool('confirm-action', {
            action: 'slide',
            fromX: 212,
            fromY: 84,
            toX: 212,
            toY: 50,
            swipeSegments: 1,
            returnFrame: false,
          });
        } finally {
          await this.parkArm();
        }
        noMatchStreak = 0;
        await sleep(700);
        continue;
      }

      await sleep(550);
    }
  }
}
