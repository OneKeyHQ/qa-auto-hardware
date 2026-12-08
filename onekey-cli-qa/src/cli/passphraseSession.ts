import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import type { DeviceCopilot } from '../copilot/mcpArmCopilot';
import type { ConnectProtocol, DeviceInfo, TransportType } from '../types';

export interface PassphraseSessionOptions {
  cliBin: string;
  transport: TransportType;
  connectId?: string;
  deviceId?: string;
  protocol?: ConnectProtocol;
  copilot: DeviceCopilot;
  log?: (msg: string) => void;
  debug?: boolean;
}

export interface PassphraseOpenResult {
  ok: boolean;
  passphraseState?: string;
  error?: string;
  errorCode?: string | number;
  evicted?: boolean;
}

export interface SdkMethodResult<T = any> {
  ok: boolean;
  payload?: T;
  error?: string;
  errorCode?: string | number;
  passphraseRequested?: boolean;
  durationMs: number;
}

function resolveHdCliPackageJson(cliBin: string): string {
  const candidates: string[] = [];
  if (cliBin && (cliBin.endsWith('.js') || cliBin.endsWith('.cjs') || cliBin.endsWith('.mjs'))) {
    candidates.push(path.resolve(path.dirname(cliBin), '..', 'package.json'));
  }
  if (process.env.ONEKEY_SDK_DIR) {
    candidates.push(path.join(process.env.ONEKEY_SDK_DIR, 'packages', 'hd-cli', 'package.json'));
  }
  candidates.push(
    path.resolve(__dirname, '../../../..', 'hardware-js-sdk', 'packages', 'hd-cli', 'package.json'),
    path.resolve(process.cwd(), '..', 'hardware-js-sdk', 'packages', 'hd-cli', 'package.json'),
    path.resolve(process.cwd(), '..', '..', 'hardware-js-sdk', 'packages', 'hd-cli', 'package.json')
  );

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error(
    `无法定位 hardware-js-sdk/packages/hd-cli/package.json（已检索：${candidates.join(', ')}）`
  );
}

/**
 * Headless persistent Node-USB session backed by the exact same @onekeyfe/hd-common-connect-sdk
 * & @onekeyfe/hd-core that power onekey-hw CLI.
 *
 * Needed for Passphrase multi-session tests (4-variant datasets, Unicode special passphrases,
 * session-slot LRU capacity stress test, multi-hidden-wallet switching) because:
 *   1. Stock onekey-hw CLI disposes the SDK & clears session caches on process exit.
 *   2. Stock onekey-hw CLI refuses non-TTY host passphrase input for interactive terminal safety.
 */
export class HeadlessPassphraseSession {
  private readonly opts: PassphraseSessionOptions;
  private readonly log: (msg: string) => void;

  private sdk: any = null;
  private core: any = null;
  private uiListener: ((msg: any) => void) | null = null;

  public connectId = '';
  public deviceId = '';
  public protocol: ConnectProtocol = 'V2';
  public passphraseProtection: boolean | null = null;
  public attachToPinEnabled: boolean | null = null;

  private currentPassphrase = '';
  private allowPassphraseInput = true;
  private useAttachPinOnDevice = false;
  private lastExistsAttachPinUser: boolean | null = null;
  private passphraseRequestedInCall = false;
  private currentCallAbort: AbortController | null = null;

  constructor(opts: PassphraseSessionOptions) {
    this.opts = opts;
    this.log = opts.log ?? (msg => process.stderr.write(`${msg}\n`));
    if (opts.connectId) this.connectId = opts.connectId;
    if (opts.deviceId) this.deviceId = opts.deviceId;
    if (opts.protocol) this.protocol = opts.protocol;
  }

  public async connect(): Promise<{ connectId: string; deviceId: string; passphraseProtection: boolean | null }> {
    const pkgJson = resolveHdCliPackageJson(this.opts.cliBin);
    const req = createRequire(pkgJson);
    this.core = req('@onekeyfe/hd-core');
    const commonMod = req('@onekeyfe/hd-common-connect-sdk');
    this.sdk = commonMod.default || commonMod;

    await this.sdk.init({
      debug: Boolean(this.opts.debug),
      fetchConfig: true,
      env: this.opts.transport === 'ble' ? 'lowlevel' : 'node-usb',
    });

    if (typeof this.sdk.removeAllListeners === 'function') {
      this.sdk.removeAllListeners();
    }

    const { UI_EVENT, UI_REQUEST, UI_RESPONSE } = this.core;

    this.uiListener = (message: any) => {
      if (!message) return;

      if (message.type === UI_REQUEST.REQUEST_PIN) {
        const sig = this.currentCallAbort?.signal ?? new AbortController().signal;
        this.opts.copilot.handleCliPrompt(
          { type: 'pin', rawLine: '[sdk] Please enter PIN on your device screen...' },
          sig
        );
        this.sdk.uiResponse({
          type: UI_RESPONSE.RECEIVE_PIN,
          payload: '@@ONEKEY_INPUT_PIN_IN_DEVICE',
        });
        return;
      }

      if (message.type === UI_REQUEST.REQUEST_BUTTON) {
        const sig = this.currentCallAbort?.signal ?? new AbortController().signal;
        this.opts.copilot.handleCliPrompt(
          { type: 'button', rawLine: '[sdk] Please confirm the action on your device...' },
          sig
        );
        return;
      }

      if (message.type === UI_REQUEST.REQUEST_PASSPHRASE) {
        this.passphraseRequestedInCall = true;
        const correlation = message.payload?.responseCorrelation ?? {};
        if (typeof message.payload?.existsAttachPinUser === 'boolean') {
          this.lastExistsAttachPinUser = message.payload.existsAttachPinUser;
        }
        const allow = this.allowPassphraseInput;
        const useAttachPin = this.useAttachPinOnDevice;
        const value = allow && !useAttachPin ? this.currentPassphrase : '';
        const sig = this.currentCallAbort?.signal ?? new AbortController().signal;

        setTimeout(() => {
          this.sdk.uiResponse({
            type: UI_RESPONSE.RECEIVE_PASSPHRASE,
            payload: useAttachPin
              ? {
                  value: '',
                  passphraseOnDevice: false,
                  attachPinOnDevice: true,
                  save: false,
                }
              : {
                  value,
                  passphraseOnDevice: false,
                  save: false,
                },
            ...correlation,
          });
          // On Protocol V1/V2 (including Neo), host-entered passphrase requires on-device
          // confirmation even when no separate UI_REQUEST.REQUEST_BUTTON is emitted.
          if (allow && !useAttachPin && !sig.aborted) {
            this.opts.copilot.handleCliPrompt(
              { type: 'button', rawLine: '[sdk] Please confirm passphrase on your device...' },
              sig
            );
          }
        }, 120);
      }
    };

    this.sdk.on(UI_EVENT, this.uiListener);

    // Search & refresh features/state
    const searchRes = await this.sdk.searchDevices();
    if (!searchRes?.success || !Array.isArray(searchRes.payload) || searchRes.payload.length === 0) {
      throw new Error('Passphrase 会话初始化失败：未发现已连接的 OneKey 设备');
    }

    const devices = searchRes.payload as Array<Record<string, any>>;
    const dev =
      (this.connectId
        ? devices.find(
            d =>
              d.connectId === this.connectId ||
              d.serialNo === this.connectId ||
              d.name === this.connectId
          )
        : devices[0]) ?? devices[0];

    this.connectId = String(dev.connectId || dev.serialNo || this.connectId);
    this.deviceId = String(dev.deviceId || dev.features?.deviceId || dev.features?.device_id || this.deviceId);
    const proto = dev.connectProtocol ?? dev.features?.protocol ?? dev.state?.protocol;
    if (proto === 'V1' || proto === 'V2') {
      this.protocol = proto;
    }

    await this.refreshFeatures();
    return {
      connectId: this.connectId,
      deviceId: this.deviceId,
      passphraseProtection: this.passphraseProtection,
    };
  }

  public async refreshFeatures(): Promise<void> {
    const res = await this.runWithAbort(async () => {
      if (this.protocol === 'V2' && typeof this.sdk.getDeviceState === 'function') {
        const st = await this.sdk.getDeviceState(this.connectId, { scope: 'runtime' }).catch(() => null);
        if (st?.success && st.payload) {
          return st;
        }
      }
      return this.sdk.getFeatures(this.connectId);
    });

    if (res?.success && res.payload) {
      const p = res.payload;
      const did = p.deviceId || p.device_id || p.identity?.deviceId;
      if (did) this.deviceId = String(did);
      const pp =
        p.passphraseProtection ??
        p.passphrase_protection ??
        p.status?.passphraseProtection ??
        null;
      if (typeof pp === 'boolean') {
        this.passphraseProtection = pp;
      }
      const atp =
        p.attachToPinEnabled ??
        p.attach_to_pin_enabled ??
        p.status?.attachToPinEnabled ??
        null;
      if (typeof atp === 'boolean') {
        this.attachToPinEnabled = atp;
      }
      const unlocked = p.unlocked ?? p.status?.unlocked;
      if (unlocked === false && typeof this.sdk.deviceUnlock === 'function') {
        this.log('  [passphrase-session] 设备处于锁定态，自动解锁 PIN...');
        await this.runWithAbort(() => this.sdk.deviceUnlock(this.connectId, {}));
      }
    }
  }

  /**
   * Queries current device runtime/features snapshot WITHOUT triggering auto-unlock,
   * suitable for asserting lock/unlock/passphrase state transitions in LockDeviceTest.
   */
  public async getDeviceSnapshot(): Promise<{
    ok: boolean;
    initialized?: boolean;
    unlocked?: boolean;
    pinProtection?: boolean;
    passphraseProtection?: boolean;
    bootloaderMode?: boolean;
    attachToPinEnabled?: boolean;
    raw?: Record<string, any>;
    error?: string;
  }> {
    const res: any = await this.runWithAbort(async () => {
      if (this.protocol === 'V2' && typeof this.sdk.getDeviceState === 'function') {
        const st = await this.sdk.getDeviceState(this.connectId, { scope: 'runtime' }).catch(() => null);
        if (st?.success && st.payload) return st;
      }
      return this.sdk.getFeatures(this.connectId);
    });

    if (!res?.success || !res.payload) {
      return {
        ok: false,
        error: res?.payload?.error || res?.error || '获取设备状态快照失败',
      };
    }

    const p = res.payload as Record<string, any>;
    const initialized = p.initialized ?? p.status?.initialized;
    const unlocked = p.unlocked ?? p.status?.unlocked;
    const pinProtection = p.pin_protection ?? p.pinProtection ?? p.status?.pinProtection;
    const passphraseProtection =
      p.passphraseProtection ?? p.passphrase_protection ?? p.status?.passphraseProtection;
    const bootloaderMode = p.bootloader_mode ?? p.bootloaderMode ?? p.status?.bootloaderMode;
    const attachToPinEnabled =
      p.attachToPinEnabled ?? p.attach_to_pin_enabled ?? p.status?.attachToPinEnabled;

    if (typeof passphraseProtection === 'boolean') {
      this.passphraseProtection = passphraseProtection;
    }
    if (typeof attachToPinEnabled === 'boolean') {
      this.attachToPinEnabled = attachToPinEnabled;
    }

    return {
      ok: true,
      initialized: typeof initialized === 'boolean' ? initialized : undefined,
      unlocked: typeof unlocked === 'boolean' ? unlocked : undefined,
      pinProtection: typeof pinProtection === 'boolean' ? pinProtection : undefined,
      passphraseProtection:
        typeof passphraseProtection === 'boolean' ? passphraseProtection : undefined,
      bootloaderMode: typeof bootloaderMode === 'boolean' ? bootloaderMode : undefined,
      attachToPinEnabled: typeof attachToPinEnabled === 'boolean' ? attachToPinEnabled : undefined,
      raw: p,
    };
  }

  /**
   * Invokes a device-level SDK method taking `(connectId, params)` such as `deviceLock`,
   * `deviceUnlock`, `testInitializeDeviceDuration`, `deviceSettings`, `deviceWipe`.
   */
  public async callDeviceMethod<T = any>(
    method: string,
    params: Record<string, unknown> = {}
  ): Promise<SdkMethodResult<T>> {
    const started = Date.now();
    const fn = this.sdk?.[method];
    if (typeof fn !== 'function') {
      return {
        ok: false,
        error: `SDK 未暴露设备方法 "${method}"`,
        durationMs: Date.now() - started,
      };
    }
    try {
      const res: any = await this.runWithAbort(() => fn.call(this.sdk, this.connectId, params));
      if (res?.success) {
        return {
          ok: true,
          payload: res.payload as T,
          durationMs: Date.now() - started,
        };
      }
      return {
        ok: false,
        error: res?.payload?.error || res?.error || `${method} 执行失败`,
        errorCode: res?.payload?.code,
        durationMs: Date.now() - started,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - started,
      };
    }
  }

  /**
   * Enables or disables Passphrase protection on the hardware device.
   * On Protocol V2 (Neo/Pro2), deviceSettings({ usePassphrase }) prompts on-device confirmation,
   * which DeviceCopilot handles automatically via OCR+Arm.
   */
  public async setPassphraseProtection(enabled: boolean): Promise<{ ok: boolean; error?: string }> {
    await this.refreshFeatures();
    if (this.passphraseProtection === enabled) {
      this.log(`  [passphrase-session] Passphrase 保护已处于 ${enabled ? '开启' : '关闭'} 状态，跳过切换`);
      return { ok: true };
    }

    this.log(`  [passphrase-session] 正在${enabled ? '开启' : '关闭'}设备 Passphrase 保护（usePassphrase=${enabled}）...`);
    const res: any = await this.runWithAbort(() =>
      this.sdk.deviceSettings(this.connectId, { usePassphrase: enabled })
    );
    if (res?.success) {
      this.passphraseProtection = enabled;
      return { ok: true };
    }
    return {
      ok: false,
      error: res?.payload?.error || res?.error || 'deviceSettings(usePassphrase) 调用失败',
    };
  }

  /**
   * Opens a hidden (or standard empty) Passphrase wallet session and returns its passphraseState token.
   */
  public async openPassphraseWallet(
    passphrase: string,
    opts: { useEmptyPassphrase?: boolean; initSession?: boolean; attachPinOnDevice?: boolean } = {}
  ): Promise<PassphraseOpenResult> {
    this.currentPassphrase = passphrase;
    this.allowPassphraseInput = true;
    this.useAttachPinOnDevice = Boolean(opts.attachPinOnDevice);
    this.passphraseRequestedInCall = false;

    try {
      const res: any = await this.runWithAbort(() =>
        this.sdk.getPassphraseState(this.connectId, {
          initSession: opts.initSession ?? true,
          useEmptyPassphrase: Boolean(opts.useEmptyPassphrase),
        })
      );

      if (!res?.success) {
        return {
          ok: false,
          error: res?.payload?.error || res?.error || 'getPassphraseState 调用失败',
          errorCode: res?.payload?.code,
        };
      }

      const stateStr = typeof res.payload === 'string' ? res.payload : String(res.payload ?? '');
      return {
        ok: true,
        passphraseState: stateStr,
      };
    } finally {
      this.useAttachPinOnDevice = false;
    }
  }

  public getLastExistsAttachPinUser(): boolean | null {
    return this.lastExistsAttachPinUser;
  }

  /**
   * Calls any SDK chain method (e.g. evmGetAddress, btcGetAddress, polkadotGetAddress, cardanoGetAddress,
   * evmGetPublicKey, btcGetPublicKey, etc.) within the persistent session.
   *
   * Set `allowPassphraseInput: false` during LRU session eviction verification to detect whether
   * the device re-prompts for passphrase (meaning the slot was evicted).
   */
  public async callMethod<T = any>(
    method: string,
    params: Record<string, unknown>,
    opts: {
      passphrase?: string;
      allowPassphraseInput?: boolean;
    } = {}
  ): Promise<SdkMethodResult<T>> {
    const started = Date.now();
    if (opts.passphrase !== undefined) {
      this.currentPassphrase = opts.passphrase;
    }
    this.allowPassphraseInput = opts.allowPassphraseInput ?? true;
    this.passphraseRequestedInCall = false;

    const fn = this.sdk?.[method];
    if (typeof fn !== 'function') {
      return {
        ok: false,
        error: `SDK 未暴露方法 "${method}"`,
        durationMs: Date.now() - started,
      };
    }

    try {
      const res: any = await this.runWithAbort(() =>
        fn.call(this.sdk, this.connectId, this.deviceId, params)
      );
      if (res?.success) {
        return {
          ok: true,
          payload: res.payload as T,
          passphraseRequested: this.passphraseRequestedInCall,
          durationMs: Date.now() - started,
        };
      }
      return {
        ok: false,
        error: res?.payload?.error || res?.error || `${method} 执行失败`,
        errorCode: res?.payload?.code,
        passphraseRequested: this.passphraseRequestedInCall,
        durationMs: Date.now() - started,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        passphraseRequested: this.passphraseRequestedInCall,
        durationMs: Date.now() - started,
      };
    }
  }

  private async runWithAbort<T = any>(fn: () => Promise<T>): Promise<T> {
    const ac = new AbortController();
    this.currentCallAbort = ac;
    try {
      return await fn();
    } finally {
      ac.abort();
      if (this.currentCallAbort === ac) {
        this.currentCallAbort = null;
      }
      await this.opts.copilot.waitIdle();
    }
  }

  public async dispose(): Promise<void> {
    try {
      if (this.sdk && this.core && this.uiListener) {
        this.sdk.off(this.core.UI_EVENT, this.uiListener);
      }
      if (this.sdk && typeof this.sdk.dispose === 'function') {
        await Promise.resolve(this.sdk.dispose());
      }
    } catch {
      // ignore cleanup errors
    } finally {
      this.uiListener = null;
      this.sdk = null;
    }
  }
}

export function createPassphraseSessionFromContext(ctx: {
  config: { cliBin: string; transport: TransportType; debug: boolean };
  device: DeviceInfo;
  copilot: DeviceCopilot;
  log: (msg: string) => void;
}): HeadlessPassphraseSession {
  return new HeadlessPassphraseSession({
    cliBin: ctx.config.cliBin,
    transport: ctx.config.transport,
    connectId: ctx.device.connectId,
    deviceId: ctx.device.deviceId,
    protocol: ctx.device.protocol,
    copilot: ctx.copilot,
    log: ctx.log,
    debug: ctx.config.debug,
  });
}
