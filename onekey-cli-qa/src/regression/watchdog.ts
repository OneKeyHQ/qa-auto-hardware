import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import type { DeviceCopilot } from '../copilot/mcpArmCopilot';

export interface WatchdogOptions {
  mcpUrl: string;
  autoRestartMcp: boolean;
  electronAppDir?: string;
  log?: (msg: string) => void;
}

export interface WatchdogCheckResult {
  ok: boolean;
  restarted: boolean;
  detail: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function mcpHealthUrl(mcpUrl: string): string {
  try {
    const u = new URL(mcpUrl);
    u.pathname = '/health';
    u.search = '';
    return u.toString();
  } catch {
    return 'http://localhost:3847/health';
  }
}

async function pingMcpHealth(url: string, timeoutMs = 4000): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Unattended regression watchdog:
 *   1. Probes MCP health, mechanical arm connection, Homography calibration, and camera OCR frame liveness.
 *   2. Auto-reconnects the mechanical arm (COM5) if disconnected.
 *   3. Optionally restarts the qa-auto-hardware Electron/MCP host when the macOS webcam stream freezes
 *      or the MCP server becomes unresponsive during long overnight runs.
 */
export class RegressionWatchdog {
  private readonly opts: WatchdogOptions;
  private readonly log: (msg: string) => void;
  private readonly electronDir: string;
  private lastRestartAt = 0;

  constructor(opts: WatchdogOptions) {
    this.opts = opts;
    this.log = opts.log ?? (msg => console.log(msg));
    this.electronDir =
      opts.electronAppDir ?? path.resolve(__dirname, '../../..');
  }

  public async ensureHealthy(copilot: DeviceCopilot, scenarioLabel: string): Promise<WatchdogCheckResult> {
    if (copilot.mode === 'manual') {
      return { ok: true, restarted: false, detail: '手动确认模式，跳过 MCP 巡检' };
    }

    const probe1 = await copilot.probeCameraAndArm();
    if (probe1.mcpOk && probe1.armConnected && probe1.calibrated) {
      this.log(`  [watchdog] ${scenarioLabel} 前置巡检正常（${probe1.detail}）`);
      return { ok: true, restarted: false, detail: probe1.detail };
    }

    this.log(`  [watchdog] 检测到异常（${probe1.detail}），尝试重置 MCP 会话并自动重连机械臂...`);
    copilot.resetMcpSession();
    const ready = await copilot.checkReady();
    if (ready.ready) {
      const probe2 = await copilot.probeCameraAndArm();
      if (probe2.mcpOk && probe2.armConnected && probe2.calibrated) {
        this.log(`  [watchdog] 自动重连恢复成功（${probe2.detail}）`);
        return { ok: true, restarted: false, detail: probe2.detail };
      }
    }

    if (!this.opts.autoRestartMcp) {
      return {
        ok: false,
        restarted: false,
        detail: `MCP/机械臂巡检未就绪：${ready.detail}（可启用 --auto-restart-mcp 允许自动拉起 Electron 服务）`,
      };
    }

    const restarted = await this.restartElectronMcp(copilot);
    if (!restarted.ok) {
      return { ok: false, restarted: true, detail: restarted.detail };
    }
    return { ok: true, restarted: true, detail: restarted.detail };
  }

  /**
   * Attempts safe cleanup after a scenario failure (wait idle + park arm so camera stays unobstructed).
   */
  public async recoverAfterFailure(copilot: DeviceCopilot): Promise<void> {
    if (copilot.mode === 'manual') return;
    try {
      await copilot.waitIdle();
      await copilot.parkArm();
    } catch {
      // ignore cleanup failures
    }
  }

  private async restartElectronMcp(copilot: DeviceCopilot): Promise<{ ok: boolean; detail: string }> {
    const now = Date.now();
    if (now - this.lastRestartAt < 60_000) {
      return { ok: false, detail: '距离上次重启 Electron 不足 60 秒，跳过重复重启以避免抖动' };
    }
    this.lastRestartAt = now;

    const pkgPath = path.join(this.electronDir, 'package.json');
    if (!fs.existsSync(pkgPath)) {
      return { ok: false, detail: `未找到 qa-auto-hardware 目录：${this.electronDir}` };
    }

    this.log(`  [watchdog] 正在重启 qa-auto-hardware Electron MCP 服务（${this.electronDir}）...`);
    // Terminate stale electron/vite processes listening on MCP port if any
    await new Promise<void>(resolve => {
      const killer = spawn('sh', ['-c', 'lsof -ti :3847 | xargs -r kill -TERM 2>/dev/null || true'], {
        stdio: 'ignore',
      });
      killer.on('close', () => resolve());
      killer.on('error', () => resolve());
    });
    await sleep(2500);

    const child = spawn('yarn', ['electron:dev'], {
      cwd: this.electronDir,
      detached: true,
      stdio: 'ignore',
      env: process.env,
    });
    child.unref();

    const healthUrl = mcpHealthUrl(this.opts.mcpUrl);
    const deadline = Date.now() + 35_000;
    let healthy = false;
    while (Date.now() < deadline) {
      if (await pingMcpHealth(healthUrl, 3000)) {
        healthy = true;
        break;
      }
      await sleep(1500);
    }

    if (!healthy) {
      return { ok: false, detail: `重启 Electron 后 35 秒内 MCP 健康检查仍未就绪（${healthUrl}）` };
    }

    // Allow renderer webcam & OCR ONNX warmup to settle
    await sleep(4000);
    copilot.resetMcpSession();
    const ready = await copilot.checkReady();
    if (!ready.ready) {
      return { ok: false, detail: `Electron 已重启但机械臂/标定未就绪：${ready.detail}` };
    }

    this.log(`  [watchdog] Electron MCP 与机械臂已完成自愈重启：${ready.detail}`);
    return { ok: true, detail: ready.detail };
  }
}
