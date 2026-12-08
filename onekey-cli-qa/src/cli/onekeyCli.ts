import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { getDefaultProtocolForDevice, normalizeDeviceModel } from '../devices/compatibility';

import type { ConnectProtocol, DeviceInfo, TransportType } from '../types';

export interface CliPromptEvent {
  type: 'pin' | 'button' | 'passphrase' | 'info';
  rawLine: string;
}

export interface CliCallOptions {
  transport?: TransportType;
  connectId?: string;
  deviceId?: string;
  useEmptyPassphrase?: boolean;
  passphraseState?: string;
  debug?: boolean;
  timeoutMs?: number;
  onPrompt?: (event: CliPromptEvent, signal: AbortSignal) => void;
}

export interface CliExecutionResult<T = any> {
  ok: boolean;
  exitCode: number | null;
  command: string;
  durationMs: number;
  stdout: string;
  stderr: string;
  data?: T;
  error?: string;
  errorCode?: string | number;
}

export function resolveOneKeyCliBin(explicitBin?: string): string {
  if (explicitBin && explicitBin.trim()) {
    return explicitBin.trim();
  }
  if (process.env.ONEKEY_CLI_BIN && process.env.ONEKEY_CLI_BIN.trim()) {
    return process.env.ONEKEY_CLI_BIN.trim();
  }
  const candidates = [
    path.resolve(__dirname, '../../../..', 'hardware-js-sdk', 'packages', 'hd-cli', 'dist', 'cli.js'),
    path.resolve(process.cwd(), '..', 'hardware-js-sdk', 'packages', 'hd-cli', 'dist', 'cli.js'),
    path.resolve(process.cwd(), '..', '..', 'hardware-js-sdk', 'packages', 'hd-cli', 'dist', 'cli.js'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return 'onekey-hw';
}

function parseJsonFromStdout(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Fallback: locate outermost JSON object/array if any prefix log leaked to stdout
    const firstObj = trimmed.indexOf('{');
    const lastObj = trimmed.lastIndexOf('}');
    if (firstObj !== -1 && lastObj > firstObj) {
      try {
        return JSON.parse(trimmed.slice(firstObj, lastObj + 1));
      } catch {
        // ignore
      }
    }
    return undefined;
  }
}

function redactArgsForLog(args: string[]): string {
  return args
    .map(arg => {
      if (arg.length > 140) {
        return `${arg.slice(0, 120)}...(${arg.length} chars)`;
      }
      return arg.includes(' ') ? JSON.stringify(arg) : arg;
    })
    .join(' ');
}

export class OneKeyCliClient {
  public readonly cliBin: string;
  private defaults: Omit<CliCallOptions, 'onPrompt'>;
  private defaultPromptHandler?: (event: CliPromptEvent, signal: AbortSignal) => void;

  constructor(
    cliBin: string,
    defaults: Omit<CliCallOptions, 'onPrompt'> = {},
    defaultPromptHandler?: (event: CliPromptEvent, signal: AbortSignal) => void
  ) {
    this.cliBin = cliBin;
    this.defaults = defaults;
    this.defaultPromptHandler = defaultPromptHandler;
  }

  public setDefaultConnectTarget(connectId?: string, deviceId?: string): void {
    if (connectId) this.defaults.connectId = connectId;
    if (deviceId) this.defaults.deviceId = deviceId;
  }

  public setDefaultPromptHandler(
    handler?: (event: CliPromptEvent, signal: AbortSignal) => void
  ): void {
    this.defaultPromptHandler = handler;
  }

  public async exec<T = any>(
    subcommandArgs: string[],
    opts: CliCallOptions = {}
  ): Promise<CliExecutionResult<T>> {
    const merged: CliCallOptions = {
      ...this.defaults,
      ...opts,
    };

    const globalArgs: string[] = [];
    if (merged.transport) {
      globalArgs.push('--transport', merged.transport);
    }
    if (merged.connectId) {
      globalArgs.push('--connect-id', merged.connectId);
    }
    if (merged.deviceId) {
      globalArgs.push('--device-id', merged.deviceId);
    }
    if (merged.passphraseState) {
      globalArgs.push('--passphrase-state', merged.passphraseState);
    } else if (merged.useEmptyPassphrase) {
      globalArgs.push('--use-empty-passphrase');
    }
    if (merged.debug) {
      globalArgs.push('--debug');
    }

    const fullArgs = [...globalArgs, ...subcommandArgs];
    const isJsScript = this.cliBin.endsWith('.js') || this.cliBin.endsWith('.cjs') || this.cliBin.endsWith('.mjs');
    const spawnCmd = isJsScript ? process.execPath : this.cliBin;
    const spawnArgs = isJsScript ? [this.cliBin, ...fullArgs] : fullArgs;
    const displayCmd = `onekey-hw ${redactArgsForLog(fullArgs)}`;

    const startedAt = Date.now();
    const timeoutMs = merged.timeoutMs ?? 60_000;
    const abortController = new AbortController();
    const promptHandler = merged.onPrompt ?? this.defaultPromptHandler;

    return new Promise<CliExecutionResult<T>>(resolve => {
      const child = spawn(spawnCmd, spawnArgs, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: process.env,
      });

      let stdout = '';
      let stderr = '';
      let stderrBuffer = '';
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        abortController.abort();
        child.kill('SIGTERM');
        setTimeout(() => {
          if (!child.killed) child.kill('SIGKILL');
        }, 2000);
      }, timeoutMs);

      const handleStderrLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        if (merged.debug) {
          process.stderr.write(`  [cli-stderr] ${trimmed}\n`);
        }
        if (!promptHandler) return;

        if (
          trimmed.includes('Please enter PIN') ||
          trimmed.includes('Device is locked. Unlocking (PIN required)') ||
          trimmed.includes('Invalid PIN. Retry on your device')
        ) {
          promptHandler({ type: 'pin', rawLine: trimmed }, abortController.signal);
        } else if (
          trimmed.includes('Please confirm the action on your device') ||
          trimmed.includes('Please confirm the firmware update on your device')
        ) {
          promptHandler({ type: 'button', rawLine: trimmed }, abortController.signal);
        } else if (trimmed.includes('Please enter passphrase on your device')) {
          promptHandler({ type: 'passphrase', rawLine: trimmed }, abortController.signal);
        } else {
          promptHandler({ type: 'info', rawLine: trimmed }, abortController.signal);
        }
      };

      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });

      child.stderr.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        stderr += text;
        stderrBuffer += text;
        const lines = stderrBuffer.split(/\r?\n/);
        stderrBuffer = lines.pop() ?? '';
        for (const line of lines) {
          handleStderrLine(line);
        }
      });

      child.on('error', err => {
        clearTimeout(timer);
        abortController.abort();
        resolve({
          ok: false,
          exitCode: null,
          command: displayCmd,
          durationMs: Date.now() - startedAt,
          stdout,
          stderr,
          error: `Failed to spawn onekey-hw (${this.cliBin}): ${err.message}`,
          errorCode: 'SPAWN_ERROR',
        });
      });

      child.on('close', exitCode => {
        clearTimeout(timer);
        abortController.abort();
        if (stderrBuffer.trim()) {
          handleStderrLine(stderrBuffer);
        }
        const durationMs = Date.now() - startedAt;
        if (timedOut) {
          resolve({
            ok: false,
            exitCode,
            command: displayCmd,
            durationMs,
            stdout,
            stderr,
            error: `Command timed out after ${timeoutMs}ms`,
            errorCode: 'TIMEOUT',
          });
          return;
        }

        const parsed = parseJsonFromStdout(stdout) as Record<string, any> | undefined;
        const reportedSuccess =
          parsed && typeof parsed === 'object' && 'success' in parsed
            ? Boolean(parsed.success)
            : exitCode === 0;

        const errPayload = parsed?.payload;
        const errorText =
          !reportedSuccess
            ? (typeof errPayload?.error === 'string' && errPayload.error) ||
              (typeof parsed?.error === 'string' && parsed.error) ||
              stderr.trim() ||
              `Exit code ${exitCode}`
            : undefined;
        const errorCode = !reportedSuccess ? errPayload?.code ?? parsed?.code : undefined;

        resolve({
          ok: reportedSuccess && exitCode === 0,
          exitCode,
          command: displayCmd,
          durationMs,
          stdout,
          stderr,
          data: parsed as T,
          error: errorText,
          errorCode,
        });
      });
    });
  }

  public async search(opts?: CliCallOptions): Promise<CliExecutionResult> {
    return this.exec(['search'], {
      ...opts,
      useEmptyPassphrase: false,
      connectId: undefined,
      deviceId: undefined,
      passphraseState: undefined,
    });
  }

  public async probeDevice(opts?: CliCallOptions): Promise<DeviceInfo | null> {
    const res = await this.search(opts);
    if (!res.ok || !Array.isArray(res.data?.payload) || res.data.payload.length === 0) {
      return null;
    }
    const devices = res.data.payload as Array<Record<string, any>>;
    const preferredConnectId = opts?.connectId ?? this.defaults.connectId;
    const d =
      (preferredConnectId
        ? devices.find(
            item =>
              item.connectId === preferredConnectId ||
              item.serialNo === preferredConnectId ||
              item.name === preferredConnectId
          )
        : devices[0]) ?? devices[0];

    const deviceType = normalizeDeviceModel(
      d.deviceType ?? d.features?.deviceType ?? d.features?.onekey_device_type ?? d.state?.identity?.deviceType
    );
    const rawProto = d.connectProtocol ?? d.features?.protocol ?? d.state?.protocol;
    const protocol: ConnectProtocol =
      rawProto === 'V2' || rawProto === 'V1' ? rawProto : getDefaultProtocolForDevice(deviceType);

    const versions = d.state?.versions ?? {};
    const fwVersion =
      versions.firmware ??
      d.features?.firmwareVersion ??
      d.features?.onekey_firmware_version ??
      (Array.isArray(d.firmwareVersion) ? d.firmwareVersion.join('.') : '') ??
      'unknown';

    return {
      connectId: String(d.connectId || d.serialNo || ''),
      deviceId: String(d.deviceId || d.features?.deviceId || d.features?.device_id || ''),
      deviceType,
      protocol,
      serialNo: String(d.serialNo || d.features?.serialNo || d.features?.onekey_serial_no || ''),
      name: String(d.name || d.bleName || d.label || d.features?.bleName || deviceType),
      firmwareVersion: String(fwVersion),
      bleVersion: String(
        versions.ble ??
          d.features?.bleVersion ??
          d.features?.onekey_ble_version ??
          (Array.isArray(d.bleFirmwareVersion) ? d.bleFirmwareVersion.join('.') : '')
      ),
      bootloaderVersion: String(
        versions.bootloader ?? d.features?.bootloaderVersion ?? d.features?.onekey_boot_version ?? ''
      ),
      initialized: Boolean(d.state?.status?.initialized ?? d.features?.initialized ?? false),
      unlocked: Boolean(d.state?.status?.unlocked ?? d.features?.unlocked ?? false),
      passphraseProtection:
        d.state?.status?.passphraseProtection ?? d.features?.passphraseProtection ?? null,
      safetyChecks: d.state?.settings?.safetyChecks ?? d.features?.safetyChecks ?? null,
      randomKeypad: Boolean(d.state?.settings?.randomKeypad ?? d.features?.randomKeypad ?? false),
      raw: d,
    };
  }

  public getFeatures(opts?: CliCallOptions) {
    return this.exec(['get-features'], opts);
  }

  public getState(scope: 'runtime' | 'settings' | 'firmware', opts?: CliCallOptions) {
    return this.exec(['get-state', '--scope', scope], opts);
  }

  public getAddress(
    params: { chain: string; path?: string; showOnDevice?: boolean },
    opts?: CliCallOptions
  ) {
    const args = ['get-address', '--chain', params.chain];
    if (params.path) args.push('--path', params.path);
    args.push('--show-on-device', params.showOnDevice ? 'true' : 'false');
    return this.exec(args, opts);
  }

  public batchGetAddress(
    bundle: Array<{ chain: string; path?: string; showOnDevice?: boolean }>,
    opts?: CliCallOptions
  ) {
    return this.exec(['batch-get-address', '--bundle', JSON.stringify(bundle)], opts);
  }

  public getPublicKey(params: { chain: string; path?: string }, opts?: CliCallOptions) {
    const args = ['get-public-key', '--chain', params.chain];
    if (params.path) args.push('--path', params.path);
    return this.exec(args, opts);
  }

  public signMessage(
    params: { chain: string; message: string; path?: string },
    opts?: CliCallOptions
  ) {
    const args = ['sign-message', '--chain', params.chain, '--message', params.message];
    if (params.path) args.push('--path', params.path);
    return this.exec(args, opts);
  }

  public signTransaction(
    params: { chain: string; transaction: Record<string, unknown>; path?: string },
    opts?: CliCallOptions
  ) {
    const args = [
      'sign-transaction',
      '--chain',
      params.chain,
      '--tx',
      JSON.stringify(params.transaction),
    ];
    if (params.path) args.push('--path', params.path);
    return this.exec(args, opts);
  }

  public signTypedData(
    params: { data: Record<string, unknown>; path?: string; metamaskV4Compat?: boolean },
    opts?: CliCallOptions
  ) {
    const args = ['sign-typed-data', '--data', JSON.stringify(params.data)];
    if (params.path) args.push('--path', params.path);
    if (params.metamaskV4Compat === false) args.push('--no-metamask-v4-compat');
    return this.exec(args, opts);
  }

  public verifyMessage(
    params: { chain: string; address: string; message: string; signature: string },
    opts?: CliCallOptions
  ) {
    return this.exec(
      [
        'verify-message',
        '--chain',
        params.chain,
        '--address',
        params.address,
        '--message',
        params.message,
        '--signature',
        params.signature,
      ],
      opts
    );
  }

  public solSignOffchain(params: { messageHex: string; path?: string }, opts?: CliCallOptions) {
    const args = ['sol-sign-offchain', '--message-hex', params.messageHex];
    if (params.path) args.push('--path', params.path);
    return this.exec(args, opts);
  }

  public tonSignProof(
    params: { appdomain: string; expireAt: number; comment?: string; path?: string },
    opts?: CliCallOptions
  ) {
    const args = [
      'ton-sign-proof',
      '--appdomain',
      params.appdomain,
      '--expire-at',
      String(params.expireAt),
    ];
    if (params.comment) args.push('--comment', params.comment);
    if (params.path) args.push('--path', params.path);
    return this.exec(args, opts);
  }

  public confluxSignCip23(
    params: { domainHash: string; messageHash: string; path?: string },
    opts?: CliCallOptions
  ) {
    const args = [
      'conflux-sign-cip23',
      '--domain-hash',
      params.domainHash,
      '--message-hash',
      params.messageHash,
    ];
    if (params.path) args.push('--path', params.path);
    return this.exec(args, opts);
  }

  public nostrSignSchnorr(params: { hash: string; path?: string }, opts?: CliCallOptions) {
    const args = ['nostr-sign-schnorr', '--hash', params.hash];
    if (params.path) args.push('--path', params.path);
    return this.exec(args, opts);
  }

  public aptosSignIn(params: { payload: string; path?: string }, opts?: CliCallOptions) {
    const args = ['aptos-sign-in', '--payload', params.payload];
    if (params.path) args.push('--path', params.path);
    return this.exec(args, opts);
  }

  public evmSignEip712(
    params: { domainHash: string; messageHash: string; path?: string },
    opts?: CliCallOptions
  ) {
    const args = [
      'evm-sign-eip712',
      '--domain-hash',
      params.domainHash,
      '--message-hash',
      params.messageHash,
    ];
    if (params.path) args.push('--path', params.path);
    return this.exec(args, opts);
  }

  public deviceVerify(opts?: CliCallOptions) {
    return this.exec(['device-verify'], opts);
  }

  public firmwareCheck(opts?: CliCallOptions) {
    return this.exec(['firmware-check'], opts);
  }

  public firmwareCheckAll(opts?: CliCallOptions) {
    return this.exec(['firmware-check-all'], opts);
  }

  public bootloaderCheck(opts?: CliCallOptions) {
    return this.exec(['bootloader-check'], opts);
  }

  public passphraseState(opts?: CliCallOptions) {
    return this.exec(['passphrase-state'], opts);
  }

  public togglePassphrase(enable: boolean, opts?: CliCallOptions) {
    return this.exec(['toggle-passphrase', '--enable', enable ? 'true' : 'false'], opts);
  }

  public lock(opts?: CliCallOptions) {
    return this.exec(['lock'], opts);
  }

  public deviceWipe(opts?: CliCallOptions) {
    return this.exec(['device-wipe', '--yes'], {
      ...opts,
      useEmptyPassphrase: false,
      passphraseState: undefined,
    });
  }
}
