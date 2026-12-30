import { app, BrowserWindow, ipcMain, net } from 'electron';
import { spawn, type ChildProcess } from 'child_process';
import { randomUUID } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { QAAutoHardwareMcpServer } from './mcp';
import { runPaddleOcrEn, stopPaddleOcrEnDaemon, type PaddleOcrLayoutHint } from './paddleOcrEn';
import {
  setArmStateChangeListener,
  setStopSequenceListener,
  setFrameCaptureCallback,
  setMcpLogCallback,
  setPreOcrCaptureCallback,
  setMnemonicOcrCallback,
  setRendererSequenceExecutionCallback,
  setVerifyOcrCallback,
  setScreenScanCallback,
  setWaitScreenStableCallback,
  setCalibrationSyncCallback,
  getArmState,
  updateArmState,
  resetArmState,
  buildArmApiUrl,
  delay as armDelay,
  ARM_CONFIG,
  type ArmState,
  type MnemonicOcrResult,
  type MnemonicOcrRequest,
  type RendererSequenceExecutionResult,
  type VerifyOcrResult,
  type ScreenScanRequest,
  type ScreenScanResult,
} from './mcp/state';
import type { FrameStabilityOptions, FrameStabilityResult } from '../src/ocr/frameStability';
import { saveCaptureToDownloads } from './saveCapture';
import { resolveSequenceStepsByIdForDevice } from './mcp/sequenceSetResolver';

/**
 * Build output directory structure:
 * ├── dist-electron/
 * │   ├── main/main.js
 * │   └── preload/preload.js
 * └── dist/index.html
 */
process.env.DIST = path.join(__dirname, '../dist');
process.env.VITE_PUBLIC = app.isPackaged
  ? process.env.DIST
  : path.join(process.env.DIST, '../public');

let mainWindow: BrowserWindow | null = null;
let mcpServer: QAAutoHardwareMcpServer | null = null;

// Push arm state changes (from either MCP or UI connections) to the renderer
// so the web UI always reflects the real connection status.
setArmStateChangeListener((state) => {
  mainWindow?.webContents.send('arm-state-changed', state);
});

// Forward MCP stop-sequence signal to renderer so UI-driven sequence execution aborts promptly.
setStopSequenceListener((stopped) => {
  if (stopped) {
    mainWindow?.webContents.send('mcp-stop-sequence');
  }
});

interface PendingIpcEntry<T> {
  resolve: (value: T) => void;
  timeout: NodeJS.Timeout;
}

/** Pending IPC request maps keyed by requestId to prevent concurrent overwrite/crosstalk */
const pendingFrameRequests = new Map<string, PendingIpcEntry<string | null>>();
const pendingPreOcrRequests = new Map<string, PendingIpcEntry<string | null>>();
const pendingMnemonicOcrRequests = new Map<string, PendingIpcEntry<MnemonicOcrResult | null>>();
const pendingVerifyOcrRequests = new Map<string, PendingIpcEntry<VerifyOcrResult | null>>();
const pendingScreenScanRequests = new Map<string, PendingIpcEntry<ScreenScanResult | null>>();
const pendingWaitStableRequests = new Map<string, PendingIpcEntry<FrameStabilityResult | null>>();
const pendingRendererSequenceRequests = new Map<
  string,
  PendingIpcEntry<RendererSequenceExecutionResult | null>
>();

function resolvePendingIpc<T>(
  map: Map<string, PendingIpcEntry<T>>,
  value: T,
  requestId?: string
): void {
  const targetKey = requestId && map.has(requestId)
    ? requestId
    : (!requestId ? map.keys().next().value : undefined);
  if (!targetKey) return;
  const entry = map.get(targetKey);
  if (!entry) return;
  clearTimeout(entry.timeout);
  map.delete(targetKey);
  entry.resolve(value);
}

function flushAllPendingIpc(reason: string): void {
  const flush = <T,>(map: Map<string, PendingIpcEntry<T>>, fallback: T) => {
    for (const [, entry] of map) {
      clearTimeout(entry.timeout);
      entry.resolve(fallback);
    }
    map.clear();
  };
  flush(pendingFrameRequests, null);
  flush(pendingPreOcrRequests, null);
  flush(pendingMnemonicOcrRequests, null);
  flush(pendingVerifyOcrRequests, null);
  flush(pendingScreenScanRequests, null);
  flush(pendingWaitStableRequests, null);
  flush(pendingRendererSequenceRequests, {
    success: false,
    message: reason,
    sequenceId: '',
    stepsCompleted: 0,
    totalSteps: 0,
  });
}
let armDisconnectInFlight: Promise<void> | null = null;
let hasCompletedArmCleanupBeforeQuit = false;

/** Use bracket notation to avoid vite:define plugin transformation */
const VITE_DEV_SERVER_URL = process.env['VITE_DEV_SERVER_URL'];

const shouldUseSingleInstanceLock = !VITE_DEV_SERVER_URL;
const gotSingleInstanceLock = shouldUseSingleInstanceLock
  ? app.requestSingleInstanceLock()
  : true;

if (shouldUseSingleInstanceLock && !gotSingleInstanceLock) {
  app.quit();
}

interface RendererSequenceExecutionRequestPayload {
  requestId: string;
  sequenceId: string;
  deviceTestSetId?: string;
  armState: {
    isConnected: boolean;
    resourceHandle: number;
    serverIP: string;
    currentX?: number;
    currentY?: number;
    zDepth?: number;
  };
}

/**
 * Creates the main application window.
 * Configures window size, preload script, and content loading.
 * Shows window only after ready to prevent visual flash.
 * Sends timestamp message to renderer on load.
 */
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1000,
    minHeight: 700,
    icon: path.join(process.env.VITE_PUBLIC || '', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
    },
    titleBarStyle: 'hiddenInset',
    show: false,
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
  });

  mainWindow.webContents.on('did-finish-load', () => {
    mainWindow?.webContents.send(
      'main-process-message',
      new Date().toLocaleString()
    );
  });

  if (VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(VITE_DEV_SERVER_URL);
  } else {
    mainWindow.loadFile(path.join(process.env.DIST || '', 'index.html'));
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
    flushAllPendingIpc('Main window closed before renderer responded');
  });
}

const HTTP_REQUEST_RETRY_DELAYS_MS = [250, 600] as const;
const HTTP_REQUEST_TIMEOUT_MS = 15 * 1000;

function isRetryableNetError(message: string): boolean {
  const normalized = message.toLowerCase();
  return [
    'err_network_changed',
    'err_internet_disconnected',
    'err_network_io_suspended',
    'err_name_not_resolved',
    'err_address_unreachable',
    'socket hang up',
  ].some((pattern) => normalized.includes(pattern));
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatRequestTarget(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}${parsed.search}`;
  } catch {
    return url;
  }
}

async function performNetRequest(
  url: string,
  context = 'ui-http-request',
  timeoutMs = HTTP_REQUEST_TIMEOUT_MS
): Promise<{ status: number | undefined; data: string }> {
  let lastError: Error | null = null;
  const target = formatRequestTarget(url);

  for (let attempt = 0; attempt <= HTTP_REQUEST_RETRY_DELAYS_MS.length; attempt++) {
    const startedAt = Date.now();
    console.log(`[http-request][${context}] attempt=${attempt + 1} -> ${target}`);

    try {
      return await new Promise((resolve, reject) => {
        const request = net.request(url);
        let responseData = '';
        let settled = false;

        const finishResolve = (value: { status: number | undefined; data: string }) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        };

        const finishReject = (err: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        };

        const timer = setTimeout(() => {
          try {
            request.abort();
          } catch {
            // ignore abort errors
          }
          finishReject(new Error(`Request timed out after ${timeoutMs}ms (${target})`));
        }, timeoutMs);

        request.on('response', (response) => {
          response.on('data', (chunk) => {
            responseData += chunk.toString();
          });

          response.on('end', () => {
            console.log(
              `[http-request][${context}] success status=${response.statusCode ?? 'unknown'} elapsed=${Date.now() - startedAt}ms <- ${target}`
            );
            finishResolve({
              status: response.statusCode,
              data: responseData,
            });
          });

          response.on('error', (error: Error) => {
            finishReject(new Error(`Response error: ${error.message}`));
          });
        });

        request.on('error', (error) => {
          finishReject(new Error(`Request error: ${error.message}`));
        });

        request.end();
      });
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      console.warn(
        `[http-request][${context}] failure attempt=${attempt + 1} elapsed=${Date.now() - startedAt}ms: ${lastError.message}`
      );
      const shouldRetry = isRetryableNetError(lastError.message)
        && attempt < HTTP_REQUEST_RETRY_DELAYS_MS.length;
      if (!shouldRetry) {
        throw lastError;
      }

      const retryDelay = HTTP_REQUEST_RETRY_DELAYS_MS[attempt];
      console.warn(
        `[http-request] Transient network error on attempt ${attempt + 1}, retrying in ${retryDelay}ms: ${lastError.message}`
      );
      await delayMs(retryDelay);
    }
  }

  throw lastError ?? new Error('Unknown request error');
}

/**
 * Performs an HTTP request to the arm controller.
 * Used by MCP Server for arm control commands.
 */
async function httpRequest(url: string): Promise<string> {
  const response = await performNetRequest(url, 'mcp-http-request');
  return response.data;
}

async function disconnectArmController(reason: string): Promise<void> {
  if (armDisconnectInFlight) {
    return armDisconnectInFlight;
  }

  const state = getArmState();
  if (!state.isConnected || state.resourceHandle <= 0) {
    console.log(`[arm-cleanup] Skip cleanup after ${reason}: no active arm session`);
    resetArmState();
    return;
  }

  armDisconnectInFlight = (async () => {
    console.log(
      `[arm-cleanup] Start cleanup after ${reason}: server=${state.serverIP} com=${state.comPort} handle=${state.resourceHandle}`
    );
    try {
      const resetUrl = buildArmApiUrl({
        duankou: '0',
        hco: state.resourceHandle,
        daima: 'X0Y0Z0',
      });
      await performNetRequest(resetUrl, `arm-cleanup:${reason}:reset`);
      await armDelay(ARM_CONFIG.commandDelay);

      const closeUrl = buildArmApiUrl({
        duankou: '0',
        hco: state.resourceHandle,
        daima: '0',
      });
      await performNetRequest(closeUrl, `arm-cleanup:${reason}:close`);

      console.log(
        `[arm-cleanup] Released ${state.comPort} (handle ${state.resourceHandle}) after ${reason}`
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[arm-cleanup] Failed after ${reason}: ${message}`);
    } finally {
      resetArmState();
    }
  })().finally(() => {
    armDisconnectInFlight = null;
  });

  return armDisconnectInFlight;
}

async function tryRecoverArmConnection(
  serverIP: string,
  comPort: string
): Promise<{ attempted: boolean; reason: string }> {
  const state = getArmState();

  if (!state.isConnected || state.resourceHandle <= 0) {
    return {
      attempted: false,
      reason: 'no-active-session',
    };
  }

  if (state.serverIP !== serverIP || state.comPort !== comPort) {
    return {
      attempted: false,
      reason: 'session-mismatch',
    };
  }

  await disconnectArmController('connect recovery');
  return {
    attempted: true,
    reason: 'recovered-stale-session',
  };
}

/**
 * Captures a frame from the renderer process via IPC.
 * Sends request to renderer and waits for response.
 */
async function captureFrameFromRenderer(): Promise<string | null> {
  if (!mainWindow || mainWindow.isDestroyed()) {
    console.warn('Cannot capture frame: mainWindow is null');
    return null;
  }

  const requestId = randomUUID();
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      pendingFrameRequests.delete(requestId);
      resolve(null);
    }, 5000);

    pendingFrameRequests.set(requestId, { resolve, timeout });
    mainWindow?.webContents.send('mcp-capture-frame-request', { requestId });
  });
}

/**
 * Requests the OCR-input image from the renderer (crop + scale).
 * Returns data URL or base64 of the image sent to the OCR library, or null.
 */
async function getPreOcrImageFromRenderer(): Promise<string | null> {
  if (!mainWindow || mainWindow.isDestroyed()) {
    console.warn('Cannot capture OCR-input image: mainWindow is null');
    return null;
  }

  const requestId = randomUUID();
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      pendingPreOcrRequests.delete(requestId);
      resolve(null);
    }, 5000);

    pendingPreOcrRequests.set(requestId, { resolve, timeout });
    mainWindow?.webContents.send('capture-pre-ocr-request', { requestId });
  });
}

async function runMnemonicOcrFromRenderer(
  request?: MnemonicOcrRequest
): Promise<MnemonicOcrResult | null> {
  if (!mainWindow || mainWindow.isDestroyed()) {
    console.warn('Cannot run mnemonic OCR: mainWindow is null');
    return null;
  }

  const requestId = randomUUID();
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      console.warn('Timed out waiting for mnemonic OCR response from renderer');
      pendingMnemonicOcrRequests.delete(requestId);
      resolve(null);
    }, 50000);

    pendingMnemonicOcrRequests.set(requestId, { resolve, timeout });
    mainWindow?.webContents.send('mcp-ocr-request', { ...(request || {}), requestId });
  });
}

async function runSequenceInRenderer(
  sequenceId: string,
  deviceTestSetId?: string
): Promise<RendererSequenceExecutionResult | null> {
  if (!mainWindow || mainWindow.isDestroyed()) {
    console.warn('Cannot run sequence in renderer: mainWindow is null');
    return null;
  }

  const requestId = randomUUID();
  const armState = getArmState();
  const payload: RendererSequenceExecutionRequestPayload = {
    requestId,
    sequenceId,
    deviceTestSetId,
    armState: {
      isConnected: armState.isConnected,
      resourceHandle: armState.resourceHandle,
      serverIP: armState.serverIP,
      currentX: armState.currentX,
      currentY: armState.currentY,
      zDepth: armState.zDepth,
    },
  };

  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      console.warn(`Timed out waiting for renderer sequence response: ${sequenceId}`);
      pendingRendererSequenceRequests.delete(requestId);
      // Signal renderer to stop and return an explicit failure result (NOT null),
      // so execute-sequence never falls back to re-running the sequence from step 1.
      mainWindow?.webContents.send('mcp-stop-sequence');
      resolve({
        success: false,
        message: `Sequence "${sequenceId}" timed out after 5 minutes in renderer`,
        sequenceId,
        stepsCompleted: 0,
        totalSteps: 0,
      });
    }, 5 * 60 * 1000);

    pendingRendererSequenceRequests.set(requestId, { resolve, timeout });
    mainWindow?.webContents.send('mcp-execute-sequence-request', payload);
  });
}

async function runVerifyOcrFromRenderer(): Promise<VerifyOcrResult | null> {
  if (!mainWindow || mainWindow.isDestroyed()) {
    console.warn('Cannot run verify OCR: mainWindow is null');
    return null;
  }

  const requestId = randomUUID();
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      console.warn('Timed out waiting for verify OCR response from renderer');
      pendingVerifyOcrRequests.delete(requestId);
      resolve(null);
    }, 50000);

    pendingVerifyOcrRequests.set(requestId, { resolve, timeout });
    mainWindow?.webContents.send('mcp-verify-ocr-request', { requestId });
  });
}

async function runScreenScanFromRenderer(
  request?: ScreenScanRequest
): Promise<ScreenScanResult | null> {
  if (!mainWindow || mainWindow.isDestroyed()) {
    console.warn('Cannot run screen scan: mainWindow is null');
    return null;
  }

  const requestId = randomUUID();
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      console.warn('Timed out waiting for screen scan response from renderer');
      pendingScreenScanRequests.delete(requestId);
      resolve(null);
    }, 25000);

    pendingScreenScanRequests.set(requestId, { resolve, timeout });
    mainWindow?.webContents.send('mcp-screen-scan-request', { ...(request || {}), requestId });
  });
}

async function waitForScreenStableInRenderer(
  options?: FrameStabilityOptions
): Promise<FrameStabilityResult | null> {
  if (!mainWindow || mainWindow.isDestroyed()) {
    console.warn('Cannot wait for screen stability: mainWindow is null');
    return null;
  }

  const requestId = randomUUID();
  const timeoutMs = Math.max(5000, (options?.maxWaitMs ?? 2800) + 3000);
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      console.warn('Timed out waiting for frame stability response from renderer');
      pendingWaitStableRequests.delete(requestId);
      resolve(null);
    }, timeoutMs);

    pendingWaitStableRequests.set(requestId, { resolve, timeout });
    mainWindow?.webContents.send('mcp-wait-stable-request', { ...(options || {}), requestId });
  });
}

/**
 * Sends MCP log to renderer process.
 */
function sendMcpLogToRenderer(log: {
  type: 'request' | 'response' | 'error' | 'info';
  action: string;
  detail: string;
}): void {
  if (mainWindow) {
    mainWindow.webContents.send('mcp-log', log);
  }
}

/**
 * Initializes and starts the MCP Server.
 */
async function startMcpServer(): Promise<void> {
  // Set up frame capture callback
  setFrameCaptureCallback(captureFrameFromRenderer);
  setPreOcrCaptureCallback(getPreOcrImageFromRenderer);
  setMnemonicOcrCallback(runMnemonicOcrFromRenderer);
  setRendererSequenceExecutionCallback(runSequenceInRenderer);
  setVerifyOcrCallback(runVerifyOcrFromRenderer);
  setScreenScanCallback(runScreenScanFromRenderer);
  setWaitScreenStableCallback(waitForScreenStableInRenderer);
  setCalibrationSyncCallback(async (deviceTestSetId, calibration) => {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    mainWindow.webContents.send('mcp-set-calibration', { deviceTestSetId, calibration });
    return true;
  });

  // Set up MCP log callback to forward logs to renderer
  setMcpLogCallback(sendMcpLogToRenderer);

  // Create and start MCP server
  mcpServer = new QAAutoHardwareMcpServer(httpRequest);
  const port = await mcpServer.start();

  // Warm up the OCR daemon (both det + rec) in the background so the first real recognition
  // doesn't pay the model cold-start cost.
  void (async () => {
    const blankPng =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const startedAt = Date.now();
    try {
      await runPaddleOcrEn({ imageDataUrl: blankPng, layoutHint: 'screen-scan' });
      console.log(`[paddleOcrEn] det+rec warmup done in ${Date.now() - startedAt}ms`);
    } catch (err) {
      console.warn('[paddleOcrEn] warmup failed:', err instanceof Error ? err.message : err);
    }
  })();

  // Notify renderer when MCP server is ready
  if (mainWindow) {
    mainWindow.webContents.send('mcp-server-ready', { port });
  }
}

/**
 * App initialization.
 * Creates window when Electron is ready.
 * Starts MCP Server for Claude/Cursor integration.
 * On macOS, recreates window when dock icon is clicked with no windows open.
 */
if (shouldUseSingleInstanceLock && gotSingleInstanceLock) {
  app.on('second-instance', () => {
    if (!mainWindow) {
      return;
    }

    if (mainWindow.isMinimized()) {
      mainWindow.restore();
    }
    mainWindow.focus();
  });
}

app.whenReady().then(async () => {
  if (!gotSingleInstanceLock) {
    return;
  }

  createWindow();

  // Start MCP Server after window is created
  try {
    await startMcpServer();
  } catch (error) {
    console.error('Failed to start MCP Server:', error);
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

/** Quit when all windows are closed, except on macOS */
app.on('window-all-closed', () => {
  stopPaddleOcrEnDaemon();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

/** Clean up MCP Server before quitting */
app.on('before-quit', (event) => {
  if (shouldUseSingleInstanceLock && !gotSingleInstanceLock) {
    return;
  }

  if (hasCompletedArmCleanupBeforeQuit) {
    return;
  }

  const armState = getArmState();
  if (!armState.isConnected || armState.resourceHandle <= 0) {
    resetArmState();
    return;
  }

  event.preventDefault();
  void disconnectArmController('application quit').finally(() => {
    hasCompletedArmCleanupBeforeQuit = true;
    app.quit();
  });
});

/** Clean up MCP Server before quitting */
app.on('will-quit', () => {
  if (mcpServer) {
    mcpServer.stop();
    mcpServer = null;
  }
  stopPaddleOcrEnDaemon();
});

/** IPC handler: Returns app version */
ipcMain.handle('get-app-version', () => {
  return app.getVersion();
});

/** IPC handler: Returns current platform */
ipcMain.handle('get-platform', () => {
  return process.platform;
});

/**
 * IPC handler: Performs HTTP request from main process.
 * Bypasses CORS restrictions that would block renderer process requests.
 *
 * @param url - Target URL for the HTTP request
 * @returns Promise resolving to { status, data }
 */
ipcMain.handle('http-request', async (_event, url: string) => {
  return performNetRequest(url, 'renderer-http-request');
});

ipcMain.handle('resolve-sequence-steps', async (_event, sequenceId: string, deviceTestSetId?: string) => {
  return resolveSequenceStepsByIdForDevice(sequenceId, deviceTestSetId);
});

ipcMain.handle(
  'try-recover-arm-connection',
  async (_event, payload: { serverIP: string; comPort: string }) => {
    const result = await tryRecoverArmConnection(payload.serverIP, payload.comPort);
    console.log('[arm-recovery] result:', result, payload);
    return result;
  }
);

/**
 * IPC handler: Syncs arm connection state from UI to MCP state.
 * Called when UI connects/disconnects from arm controller.
 */
ipcMain.handle('sync-arm-state', async (_event, state: {
  isConnected: boolean;
  resourceHandle: number;
  serverIP?: string;
  comPort: string;
  currentX?: number;
  currentY?: number;
  zDepth?: number;
}) => {
  const nextState: Partial<ArmState> = {
    isConnected: state.isConnected,
    resourceHandle: state.resourceHandle,
    comPort: state.comPort,
  };

  if (typeof state.serverIP === 'string') {
    nextState.serverIP = state.serverIP;
  }
  if (typeof state.currentX === 'number') {
    nextState.currentX = state.currentX;
  }
  if (typeof state.currentY === 'number') {
    nextState.currentY = state.currentY;
  }
  if (typeof state.zDepth === 'number') {
    nextState.zDepth = state.zDepth;
  }

  updateArmState(nextState);
  console.log(`[sync-arm-state] Updated MCP armState:`, state);
});

ipcMain.on('renderer-unload-arm', (_event, state: {
  isConnected: boolean;
  resourceHandle: number;
  serverIP?: string;
  comPort: string;
  currentX?: number;
  currentY?: number;
  zDepth?: number;
}) => {
  const nextState: Partial<ArmState> = {
    isConnected: state.isConnected,
    resourceHandle: state.resourceHandle,
    comPort: state.comPort,
  };

  if (typeof state.serverIP === 'string') {
    nextState.serverIP = state.serverIP;
  }
  if (typeof state.currentX === 'number') {
    nextState.currentX = state.currentX;
  }
  if (typeof state.currentY === 'number') {
    nextState.currentY = state.currentY;
  }
  if (typeof state.zDepth === 'number') {
    nextState.zDepth = state.zDepth;
  }

  updateArmState(nextState);
  console.log('[renderer-unload-arm] Received renderer unload state:', nextState);
  void disconnectArmController('renderer unload');
});

ipcMain.handle(
  'save-capture-to-downloads',
  async (
    _event,
    { dataUrlOrBase64, hint }: { dataUrlOrBase64: string; hint: string }
  ) => saveCaptureToDownloads(dataUrlOrBase64, hint)
);

/**
 * IPC handler: Runs PP-OCRv6 OCR inference in the Python ONNX Runtime daemon.
 */
ipcMain.handle(
  'paddleocr-en-recognize',
  async (
    _event,
    payload: {
      imageDataUrl: string;
      layoutHint?: PaddleOcrLayoutHint;
      expectedWordCount?: number;
      recVariantCount?: number;
      wordlistHint?: 'bip39' | 'slip39';
    }
  ) => runPaddleOcrEn(payload)
);

/**
 * IPC listener: Receives captured frame from renderer process.
 * Called in response to 'mcp-capture-frame-request'.
 */
ipcMain.on('mcp-capture-frame-response', (_event, frame: string | null, requestId?: string) => {
  resolvePendingIpc(pendingFrameRequests, frame, requestId);
});

ipcMain.on('capture-pre-ocr-response', (_event, payload: string | null, requestId?: string) => {
  resolvePendingIpc(pendingPreOcrRequests, payload, requestId);
});

ipcMain.on('mcp-ocr-response', (_event, payload: MnemonicOcrResult | null, requestId?: string) => {
  resolvePendingIpc(pendingMnemonicOcrRequests, payload, requestId);
});

ipcMain.on(
  'mcp-execute-sequence-response',
  (_event, payload: RendererSequenceExecutionResult | null, requestId?: string) => {
    resolvePendingIpc(pendingRendererSequenceRequests, payload, requestId);
  }
);

ipcMain.on('mcp-verify-ocr-response', (_event, payload: VerifyOcrResult | null, requestId?: string) => {
  resolvePendingIpc(pendingVerifyOcrRequests, payload, requestId);
});

ipcMain.on('mcp-screen-scan-response', (_event, payload: ScreenScanResult | null, requestId?: string) => {
  resolvePendingIpc(pendingScreenScanRequests, payload, requestId);
});

ipcMain.on('mcp-wait-stable-response', (_event, payload: FrameStabilityResult | null, requestId?: string) => {
  resolvePendingIpc(pendingWaitStableRequests, payload, requestId);
});

let activeSecurityKeyChild: ChildProcess | null = null;

const ALLOWED_SECURITY_KEY_CASES = new Set([
  'open-app',
  'precondition-gate',
  'ctap-single',
  'chrome-webauthn',
  'username-boundaries',
  'list-pagination',
  'batch-stress',
]);

function resolveNodeExecutable(): string {
  const candidates: string[] = [];
  if (process.env.QA_NODE_BIN) candidates.push(process.env.QA_NODE_BIN);
  if (process.env.NVM_BIN) candidates.push(path.join(process.env.NVM_BIN, 'node'));

  const nvmVersionsDir = path.join(os.homedir(), '.nvm', 'versions', 'node');
  try {
    if (fs.existsSync(nvmVersionsDir)) {
      const versions = fs.readdirSync(nvmVersionsDir).sort().reverse();
      for (const ver of versions) {
        candidates.push(path.join(nvmVersionsDir, ver, 'bin', 'node'));
      }
    }
  } catch {
    // 忽略扫描失败，继续尝试系统默认路径
  }

  candidates.push('/opt/homebrew/bin/node', '/usr/local/bin/node');
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return 'node';
}

ipcMain.handle('stop-security-key-case', async () => {
  if (!activeSecurityKeyChild) {
    return { stopped: false, message: '当前没有运行中的安全密钥任务' };
  }
  try {
    activeSecurityKeyChild.kill('SIGTERM');
    activeSecurityKeyChild = null;
    sendMcpLogToRenderer({ type: 'info', action: 'security-key', detail: '已中止当前安全密钥测试任务' });
    return { stopped: true, message: '已发送中止信号' };
  } catch (err) {
    return { stopped: false, message: err instanceof Error ? err.message : String(err) };
  }
});

ipcMain.handle(
  'run-security-key-case',
  async (
    _event,
    payload: { caseId: string; device?: string; pin?: string; fidoCount?: number }
  ): Promise<{ ok: boolean; exitCode: number; summary: string }> => {
    if (activeSecurityKeyChild) {
      return { ok: false, exitCode: 1, summary: '已有安全密钥测试任务正在运行，请先等待完成或点击停止' };
    }
    const repoRoot = path.resolve(__dirname, '..');
    const runnerScript = path.join(repoRoot, 'scripts', 'security_key_panel_runner.mjs');
    if (!fs.existsSync(runnerScript)) {
      return { ok: false, exitCode: 1, summary: `未找到执行脚本: ${runnerScript}` };
    }

    if (!ALLOWED_SECURITY_KEY_CASES.has(payload.caseId)) {
      return { ok: false, exitCode: 1, summary: `不支持的安全密钥测试项: ${String(payload.caseId || '')}` };
    }
    const safeDevice = /^[a-z0-9_-]{1,24}$/i.test(payload.device || '') ? String(payload.device) : 'neo';
    const safePin = /^\d{1,16}$/.test(payload.pin || '') ? String(payload.pin) : '0000';

    const args = [
      runnerScript,
      '--case',
      payload.caseId,
      '--device',
      safeDevice,
      '--pin',
      safePin,
    ];
    if (payload.fidoCount && Number.isFinite(payload.fidoCount)) {
      const clampedCount = Math.min(100, Math.max(1, Math.round(payload.fidoCount)));
      args.push('--fido-count', String(clampedCount));
    }

    const nodeBin = resolveNodeExecutable();
    sendMcpLogToRenderer({
      type: 'request',
      action: `security-key:${payload.caseId}`,
      detail: `启动安全密钥测试项 (${payload.caseId}, device=${safeDevice})`,
    });

    return new Promise((resolvePromise) => {
      const child = spawn(nodeBin, args, {
        cwd: repoRoot,
        env: {
          ...process.env,
          PATH: `${path.dirname(nodeBin)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${process.env.PATH || ''}`,
        },
      });
      activeSecurityKeyChild = child;

      let lastLine = '';
      const pushLines = (chunk: Buffer, isErr: boolean) => {
        const text = chunk.toString('utf-8');
        for (const rawLine of text.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line) continue;
          lastLine = line;
          sendMcpLogToRenderer({
            type: isErr ? 'error' : 'info',
            action: `security-key:${payload.caseId}`,
            detail: line,
          });
        }
      };

      child.stdout?.on('data', (chunk: Buffer) => pushLines(chunk, false));
      child.stderr?.on('data', (chunk: Buffer) => pushLines(chunk, true));

      child.on('error', (err) => {
        activeSecurityKeyChild = null;
        const msg = err instanceof Error ? err.message : String(err);
        sendMcpLogToRenderer({ type: 'error', action: `security-key:${payload.caseId}`, detail: msg });
        resolvePromise({ ok: false, exitCode: 1, summary: msg });
      });

      child.on('close', (code) => {
        activeSecurityKeyChild = null;
        const exitCode = typeof code === 'number' ? code : 1;
        const ok = exitCode === 0;
        const summary = lastLine || (ok ? '执行通过' : `退出码 ${exitCode}`);
        sendMcpLogToRenderer({
          type: ok ? 'response' : 'error',
          action: `security-key:${payload.caseId}`,
          detail: ok ? `通过: ${summary}` : `失败 (${exitCode}): ${summary}`,
        });
        resolvePromise({ ok, exitCode, summary });
      });
    });
  }
);
