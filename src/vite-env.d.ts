/// <reference types="vite/client" />

interface McpLogPayload {
  type: 'request' | 'response' | 'error' | 'info';
  action: string;
  detail: string;
}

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
    // Sync arm connection state with MCP
    syncArmState: (state: {
      isConnected: boolean;
      resourceHandle: number;
      serverIP?: string;
      comPort: string;
      currentX?: number;
      currentY?: number;
      zDepth?: number;
    }) => Promise<void>;
    // Arm state pushed from main process (e.g. MCP-side connect/disconnect)
    onArmStateChanged: (callback: (state: {
      isConnected: boolean;
      resourceHandle: number;
      serverIP: string;
      comPort: string;
      currentX: number;
      currentY: number;
      zDepth: number;
    }) => void) => () => void;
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
    onMcpSetCalibration: (
      callback: (payload: { deviceTestSetId: 'pro' | 'pro2' | 'neo'; calibration: unknown | null }) => void
    ) => () => void;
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
