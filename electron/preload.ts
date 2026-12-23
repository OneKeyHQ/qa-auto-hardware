import { contextBridge, ipcRenderer } from 'electron';

interface MnemonicOcrPayload {
  success: boolean;
  words: string[];
  confidence: number;
  expectedWordCount?: number;
  hasCompleteSequence?: boolean;
  bip39Valid?: boolean;
  reason?: string;
}

interface MnemonicOcrRequestPayload {
  requestId?: string;
  expectedWordCount?: number;
  mergeWithStored?: boolean;
  allowPartial?: boolean;
  requireBip39?: boolean;
  sceneConfig?: {
    roi: { x: number; y: number; width: number; height: number };
    scale?: number;
    useNearestNeighbor?: boolean;
  };
}

interface RendererSequenceExecutionRequestPayload {
  requestId?: string;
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

interface RendererSequenceExecutionResponsePayload {
  success: boolean;
  message: string;
  sequenceId: string;
  sequenceName?: string;
  deviceTestSetId?: string;
  stepsCompleted: number;
  totalSteps: number;
  mnemonicState?: {
    words: string[];
    shares?: string[][];
    shareCount?: number;
    threshold?: number;
    walletType?: 'bip39' | 'slip39';
    flowType?: 'create' | 'import';
  };
}

interface VerifyOcrPayload {
  success: boolean;
  wordIndex: number;
  optionIndex: number;
  correctWord: string;
  rawOptions: string[];
  matchedOptions: string[];
  mnemonicWords?: string[];
  numberRawText?: string;
  clickCoord?: { x: number; y: number };
  reason?: string;
}

interface ScreenScanRequestPayload {
  requestId?: string;
  deviceTestSetId?: 'pro' | 'pro2' | 'neo';
  waitStable?: boolean;
  minDelayMs?: number;
  maxWaitMs?: number;
}

interface WaitStableRequestPayload {
  requestId?: string;
  minDelayMs?: number;
  maxWaitMs?: number;
  pollIntervalMs?: number;
  diffThreshold?: number;
  requiredStableCount?: number;
  roiRatio?: { x: number; y: number; width: number; height: number };
}

interface PaddleOcrBoxPayload {
  text: string;
  confidence: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

type PaddleOcrLayoutHint =
  | 'mnemonic'
  | 'verify-options'
  | 'verify-number'
  | 'generic'
  | 'screen-scan';

interface PaddleOcrEnPayload {
  text: string;
  confidence: number;
  backend: string;
  elapsedMs: number;
  mode?: string;
  model?: string;
  boxes?: PaddleOcrBoxPayload[];
}

interface ResolvedSequenceStepPayload {
  label: string;
  x: number;
  y: number;
  depth: number;
  delayBefore?: number;
  delayAfter?: number;
  swipeTo?: { x: number; y: number };
  swipeSegments?: number;
  swipeSegmentDelay?: number;
  swipeHoldDelay?: number;
  moveOnly?: boolean;
  ocrCapture?: boolean | {
    expectedWordCount?: number;
    mergeWithStored?: boolean;
    allowPartial?: boolean;
    requireBip39?: boolean;
    sceneConfig?: {
      roi: { x: number; y: number; width: number; height: number };
      scale?: number;
      useNearestNeighbor?: boolean;
    };
    deviceTestSetId?: 'pro' | 'pro2' | 'neo';
  };
  ocrVerify?: {
    options: { x: number; y: number; depth: number }[];
    loop?: boolean;
  };
  verifyWord?: {
    word: string;
    wordIndex: number;
    keys: { x: number; y: number }[];
    backspace: { x: number; y: number };
  };
  waitForText?: string | string[];
  clickText?: string | string[];
  expectedAfterText?: string | string[];
  verifyScreenChanged?: boolean;
}

// Expose protected methods that allow the renderer process to use
// the ipcRenderer without exposing the entire object
contextBridge.exposeInMainWorld('electronAPI', {
  // App info
  getAppVersion: () => ipcRenderer.invoke('get-app-version'),
  getPlatform: () => ipcRenderer.invoke('get-platform'),

  // Receive messages from main process
  onMainProcessMessage: (callback: (message: string) => void) => {
    ipcRenderer.on('main-process-message', (_event, message) =>
      callback(message)
    );
  },

  // Example: Send message to main process
  sendMessage: (channel: string, data: unknown) => {
    // Whitelist channels
    const validChannels = ['toMain'];
    if (validChannels.includes(channel)) {
      ipcRenderer.send(channel, data);
    }
  },

  // HTTP request (bypasses CORS by going through main process)
  httpRequest: (url: string) => ipcRenderer.invoke('http-request', url),

  resolveSequenceSteps: (sequenceId: string, deviceTestSetId?: string) =>
    ipcRenderer.invoke('resolve-sequence-steps', sequenceId, deviceTestSetId) as Promise<ResolvedSequenceStepPayload[]>,

  tryRecoverArmConnection: (payload: { serverIP: string; comPort: string }) =>
    ipcRenderer.invoke('try-recover-arm-connection', payload) as Promise<{
      attempted: boolean;
      reason: string;
    }>,

  notifyRendererUnload: (state: {
    isConnected: boolean;
    resourceHandle: number;
    serverIP?: string;
    comPort: string;
    currentX?: number;
    currentY?: number;
    zDepth?: number;
  }) => ipcRenderer.send('renderer-unload-arm', state),

  // Sync arm connection state with MCP
  syncArmState: (state: {
    isConnected: boolean;
    resourceHandle: number;
    serverIP?: string;
    comPort: string;
    currentX?: number;
    currentY?: number;
    zDepth?: number;
  }) => ipcRenderer.invoke('sync-arm-state', state),

  // Listen for arm state pushed from main process (e.g. MCP-side connect/disconnect)
  onArmStateChanged: (callback: (state: {
    isConnected: boolean;
    resourceHandle: number;
    serverIP: string;
    comPort: string;
    currentX: number;
    currentY: number;
    zDepth: number;
  }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: Parameters<typeof callback>[0]) => callback(state);
    ipcRenderer.on('arm-state-changed', handler);
    return () => {
      ipcRenderer.removeListener('arm-state-changed', handler);
    };
  },

  // MCP Frame capture: Listen for capture requests from main process
  onCaptureFrameRequest: (callback: (payload?: { requestId?: string }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload?: { requestId?: string }) =>
      callback(payload);
    ipcRenderer.on('mcp-capture-frame-request', handler);
    // Return unsubscribe function
    return () => {
      ipcRenderer.removeListener('mcp-capture-frame-request', handler);
    };
  },

  // MCP Frame capture: Send captured frame back to main process
  sendCaptureFrameResponse: (frame: string | null, requestId?: string) => {
    ipcRenderer.send('mcp-capture-frame-response', frame, requestId);
  },

  // Pre-OCR image capture: Listen for request from main process
  onCapturePreOcrRequest: (callback: (payload?: { requestId?: string }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload?: { requestId?: string }) =>
      callback(payload);
    ipcRenderer.on('capture-pre-ocr-request', handler);
    return () => {
      ipcRenderer.removeListener('capture-pre-ocr-request', handler);
    };
  },

  // Pre-OCR image capture: Send pre-OCR image (data URL) back to main process
  sendCapturePreOcrResponse: (payload: string | null, requestId?: string) => {
    ipcRenderer.send('capture-pre-ocr-response', payload, requestId);
  },

  onMcpOcrRequest: (callback: (payload?: MnemonicOcrRequestPayload | null) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload?: MnemonicOcrRequestPayload | null) =>
      callback(payload);
    ipcRenderer.on('mcp-ocr-request', handler);
    return () => {
      ipcRenderer.removeListener('mcp-ocr-request', handler);
    };
  },

  sendMcpOcrResponse: (payload: MnemonicOcrPayload | null, requestId?: string) => {
    ipcRenderer.send('mcp-ocr-response', payload, requestId);
  },

  onMcpExecuteSequenceRequest: (
    callback: (payload: RendererSequenceExecutionRequestPayload) => void
  ) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      payload: RendererSequenceExecutionRequestPayload
    ) => callback(payload);
    ipcRenderer.on('mcp-execute-sequence-request', handler);
    return () => {
      ipcRenderer.removeListener('mcp-execute-sequence-request', handler);
    };
  },

  sendMcpExecuteSequenceResponse: (
    payload: RendererSequenceExecutionResponsePayload | null,
    requestId?: string
  ) => {
    ipcRenderer.send('mcp-execute-sequence-response', payload, requestId);
  },

  onMcpStopSequence: (callback: () => void) => {
    const handler = () => callback();
    ipcRenderer.on('mcp-stop-sequence', handler);
    return () => {
      ipcRenderer.removeListener('mcp-stop-sequence', handler);
    };
  },

  onMcpVerifyOcrRequest: (callback: (payload?: { requestId?: string }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload?: { requestId?: string }) =>
      callback(payload);
    ipcRenderer.on('mcp-verify-ocr-request', handler);
    return () => {
      ipcRenderer.removeListener('mcp-verify-ocr-request', handler);
    };
  },

  sendMcpVerifyOcrResponse: (payload: VerifyOcrPayload | null, requestId?: string) => {
    ipcRenderer.send('mcp-verify-ocr-response', payload, requestId);
  },

  onMcpScreenScanRequest: (callback: (payload?: ScreenScanRequestPayload) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload?: ScreenScanRequestPayload) =>
      callback(payload);
    ipcRenderer.on('mcp-screen-scan-request', handler);
    return () => {
      ipcRenderer.removeListener('mcp-screen-scan-request', handler);
    };
  },

  sendMcpScreenScanResponse: (payload: unknown, requestId?: string) => {
    ipcRenderer.send('mcp-screen-scan-response', payload, requestId);
  },

  onMcpWaitStableRequest: (callback: (payload?: WaitStableRequestPayload) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload?: WaitStableRequestPayload) =>
      callback(payload);
    ipcRenderer.on('mcp-wait-stable-request', handler);
    return () => {
      ipcRenderer.removeListener('mcp-wait-stable-request', handler);
    };
  },

  sendMcpWaitStableResponse: (payload: unknown, requestId?: string) => {
    ipcRenderer.send('mcp-wait-stable-response', payload, requestId);
  },

  onMcpSetCalibration: (
    callback: (payload: { deviceTestSetId: 'pro' | 'pro2' | 'neo'; calibration: unknown | null }) => void
  ) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      payload: { deviceTestSetId: 'pro' | 'pro2' | 'neo'; calibration: unknown | null }
    ) => callback(payload);
    ipcRenderer.on('mcp-set-calibration', handler);
    return () => {
      ipcRenderer.removeListener('mcp-set-calibration', handler);
    };
  },

  // MCP Server status notification
  onMcpServerReady: (callback: (info: { port: number }) => void) => {
    ipcRenderer.on('mcp-server-ready', (_event, info) => callback(info));
  },

  // Save capture (base64 or data URL) to Downloads folder
  saveCaptureToDownloads: (dataUrlOrBase64: string, hint: string) =>
    ipcRenderer.invoke('save-capture-to-downloads', {
      dataUrlOrBase64,
      hint,
    }),

  paddleOcrEnRecognize: (
    imageDataUrl: string,
    layoutHint?: PaddleOcrLayoutHint,
    expectedWordCount?: number,
    recVariantCount?: number,
    wordlistHint?: 'bip39' | 'slip39'
  ) =>
    ipcRenderer.invoke('paddleocr-en-recognize', {
      imageDataUrl,
      layoutHint,
      expectedWordCount,
      recVariantCount,
      wordlistHint,
    }) as Promise<PaddleOcrEnPayload>,

  // MCP Log: Receive log entries from main process
  onMcpLog: (
    callback: (log: {
      type: 'request' | 'response' | 'error' | 'info';
      action: string;
      detail: string;
    }) => void
  ) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      log: { type: 'request' | 'response' | 'error' | 'info'; action: string; detail: string }
    ) => callback(log);
    ipcRenderer.on('mcp-log', handler);
    return () => {
      ipcRenderer.removeListener('mcp-log', handler);
    };
  },

  // Security Key (FIDO2 / WebAuthn) panel actions
  runSecurityKeyCase: (payload: {
    caseId: string;
    device?: string;
    pin?: string;
    fidoCount?: number;
  }) =>
    ipcRenderer.invoke('run-security-key-case', payload) as Promise<{
      ok: boolean;
      exitCode: number;
      summary: string;
    }>,

  stopSecurityKeyCase: () =>
    ipcRenderer.invoke('stop-security-key-case') as Promise<{
      stopped: boolean;
      message: string;
    }>,
});

// MCP Log entry type
interface McpLogPayload {
  type: 'request' | 'response' | 'error' | 'info';
  action: string;
  detail: string;
}

// Type definitions for the exposed API
declare global {
  interface Window {
    electronAPI: {
      getAppVersion: () => Promise<string>;
      getPlatform: () => Promise<string>;
      onMainProcessMessage: (callback: (message: string) => void) => void;
      sendMessage: (channel: string, data: unknown) => void;
      httpRequest: (url: string) => Promise<{ status: number; data: string }>;
      resolveSequenceSteps: (sequenceId: string, deviceTestSetId?: string) => Promise<ResolvedSequenceStepPayload[]>;
      tryRecoverArmConnection: (payload: {
        serverIP: string;
        comPort: string;
      }) => Promise<{
        attempted: boolean;
        reason: string;
      }>;
      notifyRendererUnload: (state: {
        isConnected: boolean;
        resourceHandle: number;
        serverIP?: string;
        comPort: string;
        currentX?: number;
        currentY?: number;
        zDepth?: number;
      }) => void;
      syncArmState: (state: {
        isConnected: boolean;
        resourceHandle: number;
        serverIP?: string;
        comPort: string;
        currentX?: number;
        currentY?: number;
        zDepth?: number;
      }) => Promise<void>;
      // MCP Frame capture
      onCaptureFrameRequest: (callback: (payload?: { requestId?: string }) => void) => () => void;
      sendCaptureFrameResponse: (frame: string | null, requestId?: string) => void;
      onCapturePreOcrRequest: (callback: (payload?: { requestId?: string }) => void) => () => void;
      sendCapturePreOcrResponse: (payload: string | null, requestId?: string) => void;
      onMcpOcrRequest: (callback: (payload?: MnemonicOcrRequestPayload | null) => void) => () => void;
      sendMcpOcrResponse: (payload: MnemonicOcrPayload | null, requestId?: string) => void;
      onMcpExecuteSequenceRequest: (
        callback: (payload: RendererSequenceExecutionRequestPayload) => void
      ) => () => void;
      sendMcpExecuteSequenceResponse: (
        payload: RendererSequenceExecutionResponsePayload | null,
        requestId?: string
      ) => void;
      onMcpStopSequence: (callback: () => void) => () => void;
      onMcpVerifyOcrRequest: (callback: (payload?: { requestId?: string }) => void) => () => void;
      sendMcpVerifyOcrResponse: (payload: VerifyOcrPayload | null, requestId?: string) => void;
      onMcpScreenScanRequest: (callback: (payload?: ScreenScanRequestPayload) => void) => () => void;
      sendMcpScreenScanResponse: (payload: unknown, requestId?: string) => void;
      onMcpWaitStableRequest: (callback: (payload?: WaitStableRequestPayload) => void) => () => void;
      sendMcpWaitStableResponse: (payload: unknown, requestId?: string) => void;
      saveCaptureToDownloads: (dataUrlOrBase64: string, hint: string) => Promise<string>;
      paddleOcrEnRecognize: (
        imageDataUrl: string,
        layoutHint?: PaddleOcrLayoutHint,
        expectedWordCount?: number,
        recVariantCount?: number,
        wordlistHint?: 'bip39' | 'slip39'
      ) => Promise<PaddleOcrEnPayload>;
      onMcpServerReady: (callback: (info: { port: number }) => void) => void;
      // MCP Logs
      onMcpLog: (callback: (log: McpLogPayload) => void) => () => void;
      // Security Key (FIDO2 / WebAuthn) panel actions
      runSecurityKeyCase: (payload: {
        caseId: string;
        device?: string;
        pin?: string;
        fidoCount?: number;
      }) => Promise<{ ok: boolean; exitCode: number; summary: string }>;
      stopSecurityKeyCase: () => Promise<{ stopped: boolean; message: string }>;
    };
  }
}
