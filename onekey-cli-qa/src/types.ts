export type DeviceModel =
  | 'classic'
  | 'classic1s'
  | 'classicpure'
  | 'mini'
  | 'touch'
  | 'pro'
  | 'pro2'
  | 'neo'
  | 'unknown';

export type ConnectProtocol = 'V1' | 'V2';
export type TransportType = 'usb' | 'ble';
export type ConfirmMode = 'manual' | 'auto-arm';
export type CaseStatus = 'PASS' | 'FAIL' | 'SKIP';

export interface DeviceInfo {
  connectId: string;
  deviceId: string;
  deviceType: DeviceModel;
  protocol: ConnectProtocol;
  serialNo: string;
  name: string;
  firmwareVersion: string;
  bleVersion: string;
  bootloaderVersion: string;
  initialized: boolean;
  unlocked: boolean;
  passphraseProtection: boolean | null;
  safetyChecks: string | null;
  randomKeypad: boolean;
  raw?: Record<string, unknown>;
}

export interface CaseResult {
  id: string;
  suite: string;
  name: string;
  method: string;
  chain?: string;
  path?: string;
  status: CaseStatus;
  durationMs: number;
  expected?: string;
  actual?: string;
  reason?: string;
  command?: string;
  rawPayload?: unknown;
}

export interface SuiteResult {
  suite: string;
  title: string;
  description: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  counts: {
    total: number;
    passed: number;
    failed: number;
    skipped: number;
  };
  cases: CaseResult[];
}

export interface QaRunReport {
  runId: string;
  generatedAt: string;
  cliBin: string;
  transport: TransportType;
  confirmMode: ConfirmMode;
  dryRun: boolean;
  device: DeviceInfo;
  totals: {
    suites: number;
    total: number;
    passed: number;
    failed: number;
    skipped: number;
    durationMs: number;
  };
  suites: SuiteResult[];
}

export interface RunConfig {
  cliBin: string;
  transport: TransportType;
  connectId?: string;
  deviceId?: string;
  passphraseState?: string;
  useEmptyPassphrase: boolean;
  passphrase?: string;
  mnemonic?: string;
  mnemonicKey?: string;
  mnemonicsFile?: string;
  slip39Shares?: string[];
  slip39Keys?: string[];
  slip39ShareCount?: number;
  slip39Threshold?: number;
  slip39BackupShareCount?: number;
  slip39BackupThreshold?: number;
  dataset?: string;
  suites: string[];
  chains?: string[];
  methods?: string[];
  variants?: string[];
  passphraseVariants?: string[];
  keepPassphraseEnabled?: boolean;
  /** Verify dynamic Passphrase variants after creating a fresh BIP39/SLIP39 wallet. */
  verifyCreatePassphrase?: boolean;
  /** Optional Attach-to-PIN digits for native Protocol V2 attach-to-pin wallet testing. */
  attachPin?: string;
  /** Optional round count for InitDurationTest benchmark inside functional-stress (default: 5). */
  initDurationCount?: number;
  /** Optional interval ms between rounds in InitDurationTest (default: 300). */
  initDurationIntervalMs?: number;
  /** Allow destructive deviceWipe step inside LockDeviceTest (default: false). */
  allowWipeInFunctional?: boolean;
  /** FIDO2/Security Key: number of resident credentials to register in security-key suite (default: 50). */
  fidoCount?: number;
  /** FIDO2/Security Key: 1-based starting sequence index for generated usernames (default: 1). */
  fidoStartIndex?: number;
  /** FIDO2/Security Key: Relying Party ID (default: webauthn.io). */
  fidoRpId?: string;
  /** FIDO2/Security Key: username prefix for batch registration (default: qa_fido_). */
  fidoPrefix?: string;
  /** FIDO2/Security Key: verify CTAP2 getAssertion auth on sampled credentials after batch add (default: false). */
  fidoVerifyAuth?: boolean;
  /** FIDO2/Security Key: run cancel/reject negative registration test before batch add (default: false). */
  fidoIncludeNegative?: boolean;
  /** FIDO2/Security Key: after batch add completes, attempt one extra overflow registration (e.g. #61) and assert storage-full rejection (default: false). */
  fidoTestLimit?: boolean;
  /** FIDO2/Security Key: test detail view, delete-cancel, delete-confirm, deleted-cred auth failure, and re-adding to restore 60-key cap (default: false). */
  fidoTestDelete?: boolean;
  /** FIDO2/Security Key: test new-firmware precondition gates (rejected outside Security Key app on Home screen & while locked, then recovers after unlock + re-open) (default: false). */
  fidoTestGate?: boolean;
  /** FIDO2/Security Key: test full multi-page list pagination (forward to last page, reverse, boundary disabled checks, and mid-page detail return) (default: false). */
  fidoTestPagination?: boolean;
  /** FIDO2/Security Key: test special username boundaries (Chinese, Emoji, 128-char long, special symbols) with register + list/detail photos + auth (default: false). */
  fidoTestSpecialUsers?: boolean;
  /** FIDO2/Security Key: optional Python interpreter path with python-fido2 installed. */
  fidoPythonBin?: string;
  readonlyOnly: boolean;
  showOnDevice: boolean;
  includeLockTest: boolean;
  wordCount: 12 | 18 | 24;
  wipeBeforeCreate: boolean;
  skipPubkey?: boolean;
  reuseWallet?: boolean;
  maxPaths?: number;
  securityChecksDisabled: boolean;
  deviceOverride?: DeviceModel;
  protocolOverride?: ConnectProtocol;
  confirmMode: ConfirmMode;
  mcpUrl: string;
  armServerIp?: string;
  armPort?: string;
  pin: string;
  timeoutMs: number;
  dryRun: boolean;
  debug: boolean;
  reportDir: string;
  noReport: boolean;
}

export interface TestSuiteDefinition {
  id: string;
  title: string;
  description: string;
  category: 'core' | 'address' | 'pubkey' | 'signing' | 'security' | 'wallet' | 'functional';
  interactive: boolean;
  run: (ctx: SuiteContext) => Promise<CaseResult[]>;
}

export interface SuiteContext {
  config: RunConfig;
  device: DeviceInfo;
  cli: import('./cli/onekeyCli').OneKeyCliClient;
  copilot: import('./copilot/mcpArmCopilot').DeviceCopilot;
  log: (msg: string) => void;
}
