import { createPassphraseSessionFromContext } from '../cli/passphraseSession';
import { resolveSlip39SharesFromConfig } from '../datasets/datasetLoader';
import {
  SLIP39_DERIVATION_SPECS,
  SLIP39_WORDLIST,
  parseSlip39Metadata,
  slip39SharesToSeed,
  validateSlip39Share,
} from '../validators/slip39Deriver';

import type { OcrBox, OcrScanPayload } from '../copilot/mcpArmCopilot';
import type { DeviceInfo, SuiteContext } from '../types';

export const DEFAULT_BACKUP_PASSPHRASE = 'onekey';

export interface WalletIdentityFingerprint {
  standard: {
    evm: string;
    btcTaproot: string;
    sol: string;
  };
  hidden: {
    passphrase: string;
    evm: string;
    btcTaproot: string;
    sol: string;
  };
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function resolveMcpDeviceTestSet(
  deviceType: DeviceInfo['deviceType']
): 'neo' | 'pro2' | 'pro' | null {
  if (deviceType === 'neo') return 'neo';
  if (deviceType === 'pro2') return 'pro2';
  if (deviceType === 'pro') return 'pro';
  return null;
}

export function compactText(scan: OcrScanPayload | null | undefined): string {
  return (scan?.text || '').replace(/\s+/g, ' ').trim();
}

export function findBox(
  scan: OcrScanPayload | null | undefined,
  pattern: RegExp,
  minY = 500,
  maxY = 1700
): OcrBox | undefined {
  return (scan?.boxes || [])
    .filter(b => b.armCoord && b.y >= minY && b.y <= maxY && pattern.test(b.text.trim()))
    .sort((a, b) => b.y - a.y)[0];
}

export function resolveNamedSlip39Shares(ctx: SuiteContext, keys: string[]): string[] {
  return resolveSlip39SharesFromConfig({
    slip39Keys: keys,
    mnemonicsFile: ctx.config.mnemonicsFile,
  });
}

/**
 * Computes deterministic Standard + Hidden (Passphrase) multi-chain identity from SLIP39 shares
 * using the local independent SLIP39 + BIP32/SLIP-0010 engine (no hardware required).
 */
export function deriveIdentityFromSlip39Shares(
  shares: string[],
  passphrase = DEFAULT_BACKUP_PASSPHRASE
): WalletIdentityFingerprint {
  const evmSpec = SLIP39_DERIVATION_SPECS.find(s => s.method === 'evmGetAddress')!;
  const btcTaprootSpec = SLIP39_DERIVATION_SPECS.find(
    s => s.method === 'btcGetAddress' && s.pathTemplate.includes("86'")
  )!;
  const solSpec = SLIP39_DERIVATION_SPECS.find(s => s.method === 'solGetAddress')!;

  const stdSeed = slip39SharesToSeed(shares, '');
  const hidSeed = slip39SharesToSeed(shares, passphrase);

  return {
    standard: {
      evm: evmSpec.derive(stdSeed, "m/44'/60'/0'/0/0"),
      btcTaproot: btcTaprootSpec.derive(stdSeed, "m/86'/0'/0'/0/0"),
      sol: solSpec.derive(stdSeed, "m/44'/501'/0'/0'"),
    },
    hidden: {
      passphrase,
      evm: evmSpec.derive(hidSeed, "m/44'/60'/0'/0/0"),
      btcTaproot: btcTaprootSpec.derive(hidSeed, "m/86'/0'/0'/0/0"),
      sol: solSpec.derive(hidSeed, "m/44'/501'/0'/0'"),
    },
  };
}

/**
 * Reads Standard + Passphrase hidden wallet addresses directly from the live hardware via USB SDK
 * while on the Home screen, and configures auto-lock delay to 0 (never) so long multi-share
 * UI operations never time out mid-flow.
 */
export async function collectDeviceIdentityFingerprint(
  ctx: SuiteContext,
  passphrase = DEFAULT_BACKUP_PASSPHRASE,
  disableAutoLock = true
): Promise<WalletIdentityFingerprint> {
  await ctx.copilot.ensureHomeScreen();
  const session = createPassphraseSessionFromContext(ctx);
  await session.connect();
  try {
    if (disableAutoLock) {
      const neverMs = ctx.device.protocol === 'V2' ? 0x10000000 : 0;
      await session
        .callDeviceMethod('deviceSettings', {
          autoLockDelayMs: neverMs,
          autoShutdownDelayMs: neverMs,
        })
        .catch(() => undefined);
    }

    let ppRes = await session.setPassphraseProtection(true);
    if (!ppRes.ok && /locked/i.test(ppRes.error || '')) {
      ctx.log('  [passphrase-session] 检测到设备已锁屏，正在自动解锁后重试开启 Passphrase...');
      await session.callDeviceMethod('deviceUnlock').catch(() => undefined);
      await ctx.copilot.ensureHomeScreen();
      ppRes = await session.setPassphraseProtection(true);
    }
    if (!ppRes.ok) {
      throw new Error(`开启 Passphrase 保护失败：${ppRes.error}`);
    }
    // Neo may remain on "← Passphrase" settings page after enabling Passphrase -> return cleanly to Home
    await ctx.copilot.ensureHomeScreen();

    // Standard wallet (empty passphrase)
    const stdState = await session.openPassphraseWallet('', { useEmptyPassphrase: true });
    if (!stdState.ok) {
      throw new Error(`打开标准钱包会话失败：${stdState.error}`);
    }
    const stdParams = {
      useEmptyPassphrase: true,
      ...(stdState.passphraseState ? { passphraseState: stdState.passphraseState } : {}),
    };
    const stdEvm = await session.callMethod<{ address: string }>('evmGetAddress', {
      path: "m/44'/60'/0'/0/0",
      showOnOneKey: false,
      ...stdParams,
    });
    const stdBtc = await session.callMethod<{ address: string }>('btcGetAddress', {
      path: "m/86'/0'/0'/0/0",
      coin: 'btc',
      showOnOneKey: false,
      ...stdParams,
    });
    const stdSol = await session.callMethod<{ address: string }>('solGetAddress', {
      path: "m/44'/501'/0'/0'",
      showOnOneKey: false,
      ...stdParams,
    });

    // Hidden wallet (Passphrase)
    const hidState = await session.openPassphraseWallet(passphrase, { useEmptyPassphrase: false });
    if (!hidState.ok) {
      throw new Error(`打开密语钱包会话失败：${hidState.error}`);
    }
    const hidParams = {
      useEmptyPassphrase: false,
      ...(hidState.passphraseState ? { passphraseState: hidState.passphraseState } : {}),
    };
    const hidEvm = await session.callMethod<{ address: string }>('evmGetAddress', {
      path: "m/44'/60'/0'/0/0",
      showOnOneKey: false,
      ...hidParams,
    });
    const hidBtc = await session.callMethod<{ address: string }>('btcGetAddress', {
      path: "m/86'/0'/0'/0/0",
      coin: 'btc',
      showOnOneKey: false,
      ...hidParams,
    });
    const hidSol = await session.callMethod<{ address: string }>('solGetAddress', {
      path: "m/44'/501'/0'/0'",
      showOnOneKey: false,
      ...hidParams,
    });

    if (!stdEvm.ok || !stdBtc.ok || !stdSol.ok || !hidEvm.ok || !hidBtc.ok || !hidSol.ok) {
      throw new Error(
        `读取设备多链身份失败：std(${stdEvm.error || 'ok'}/${stdBtc.error || 'ok'}/${
          stdSol.error || 'ok'
        }), hid(${hidEvm.error || 'ok'}/${hidBtc.error || 'ok'}/${hidSol.error || 'ok'})`
      );
    }

    return {
      standard: {
        evm: stdEvm.payload!.address,
        btcTaproot: stdBtc.payload!.address,
        sol: stdSol.payload!.address,
      },
      hidden: {
        passphrase,
        evm: hidEvm.payload!.address,
        btcTaproot: hidBtc.payload!.address,
        sol: hidSol.payload!.address,
      },
    };
  } finally {
    await session.dispose();
  }
}

export function compareFingerprints(
  actual: WalletIdentityFingerprint,
  expected: WalletIdentityFingerprint
): { ok: boolean; diffs: string[] } {
  const diffs: string[] = [];
  if (actual.standard.evm.toLowerCase() !== expected.standard.evm.toLowerCase()) {
    diffs.push(`标准 EVM 不一致（实际=${actual.standard.evm}，预期=${expected.standard.evm}）`);
  }
  if (actual.standard.btcTaproot !== expected.standard.btcTaproot) {
    diffs.push(
      `标准 BTC Taproot 不一致（实际=${actual.standard.btcTaproot}，预期=${expected.standard.btcTaproot}）`
    );
  }
  if (actual.standard.sol !== expected.standard.sol) {
    diffs.push(`标准 SOL 不一致（实际=${actual.standard.sol}，预期=${expected.standard.sol}）`);
  }
  if (actual.hidden.evm.toLowerCase() !== expected.hidden.evm.toLowerCase()) {
    diffs.push(`密语 EVM 不一致（实际=${actual.hidden.evm}，预期=${expected.hidden.evm}）`);
  }
  if (actual.hidden.btcTaproot !== expected.hidden.btcTaproot) {
    diffs.push(
      `密语 BTC Taproot 不一致（实际=${actual.hidden.btcTaproot}，预期=${expected.hidden.btcTaproot}）`
    );
  }
  if (actual.hidden.sol !== expected.hidden.sol) {
    diffs.push(`密语 SOL 不一致（实际=${actual.hidden.sol}，预期=${expected.hidden.sol}）`);
  }
  return { ok: diffs.length === 0, diffs };
}

/**
 * Validates newly captured SLIP39 backup shares thoroughly:
 *  - Exact share count & word count (20 or 33)
 *  - RS1024 checksum & OneKey SLIP39 Basic extendable metadata
 *  - Threshold-1 insufficient shares MUST fail recovery (e.g. 2 shares for 8/3)
 *  - Exact threshold shares (first T and last T when N > T) MUST derive identical Standard + Hidden addresses
 */
export function verifyGeneratedSlip39BackupSet(opts: {
  shares: string[];
  expectedShareCount: number;
  expectedThreshold: number;
  expectedWordCount: 20 | 33;
  baselineFingerprint: WalletIdentityFingerprint;
}): { ok: boolean; summary: string; errors: string[] } {
  const { shares, expectedShareCount, expectedThreshold, expectedWordCount, baselineFingerprint } =
    opts;
  const errors: string[] = [];

  if (shares.length !== expectedShareCount) {
    errors.push(`生成分片数不符：实际 ${shares.length} 份，预期 ${expectedShareCount} 份`);
  }

  const memberIndices = new Set<number>();
  const identifiers = new Set<number>();

  for (let i = 0; i < shares.length; i += 1) {
    const words = shares[i].trim().split(/\s+/);
    if (words.length !== expectedWordCount) {
      errors.push(`第 ${i + 1} 份词数不符：实际 ${words.length} 词，预期 ${expectedWordCount} 词`);
    }
    if (!validateSlip39Share(shares[i])) {
      errors.push(`第 ${i + 1} 份未通过 RS1024 校验`);
      continue;
    }
    const meta = parseSlip39Metadata(shares[i]);
    identifiers.add(meta.identifier);
    memberIndices.add(meta.memberIndex);
    if (meta.memberThreshold !== expectedThreshold) {
      errors.push(
        `第 ${i + 1} 份元数据阈值不符：实际 ${meta.memberThreshold}，预期 ${expectedThreshold}`
      );
    }
    if (!meta.isOnekeyCompatible) {
      errors.push(`第 ${i + 1} 份非 OneKey 兼容 SLIP39 Basic Extendable 格式`);
    }
  }

  if (identifiers.size > 1) {
    errors.push(`同一组备份出现多个不同 identifier：${[...identifiers].join(', ')}`);
  }
  if (memberIndices.size !== shares.length) {
    errors.push(`存在重复 memberIndex（去重后 ${memberIndices.size}/${shares.length}）`);
  }

  // Insufficient threshold recovery check (T - 1 shares MUST fail!)
  let insufficientRejected = true;
  if (expectedThreshold > 1 && shares.length >= expectedThreshold - 1) {
    const underShares = shares.slice(0, expectedThreshold - 1);
    try {
      slip39SharesToSeed(underShares, '');
      insufficientRejected = false;
      errors.push(
        `不足阈值（${expectedThreshold - 1}/${expectedThreshold} 份）竟然恢复出主密钥，违反 SLIP39 安全约束`
      );
    } catch {
      insufficientRejected = true;
    }
  }

  // Exact threshold recovery check (subset 1: first T shares; subset 2: last T shares when N > T)
  if (shares.length >= expectedThreshold) {
    const subsets: Array<{ label: string; list: string[] }> = [
      { label: `前 ${expectedThreshold} 份`, list: shares.slice(0, expectedThreshold) },
    ];
    if (shares.length > expectedThreshold) {
      subsets.push({
        label: `后 ${expectedThreshold} 份`,
        list: shares.slice(shares.length - expectedThreshold),
      });
    }
    for (const sub of subsets) {
      try {
        const derived = deriveIdentityFromSlip39Shares(sub.list, baselineFingerprint.hidden.passphrase);
        const cmp = compareFingerprints(derived, baselineFingerprint);
        if (!cmp.ok) {
          errors.push(`${sub.label}恢复身份不一致：${cmp.diffs.join('；')}`);
        }
      } catch (err) {
        errors.push(`${sub.label}足额恢复失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  const summary =
    errors.length === 0
      ? `${expectedShareCount} 份 × ${expectedWordCount} 词（阈值 ${expectedThreshold}）RS1024 校验通过；${
          expectedThreshold > 1
            ? `${expectedThreshold - 1} 份不足额已拒绝；`
            : ''
        }足额恢复标准/密语多链地址与原钱包 100% 一致 (EVM=${baselineFingerprint.standard.evm.slice(
          0,
          12
        )}..., Hidden=${baselineFingerprint.hidden.evm.slice(0, 12)}...)`
      : errors.join('；');

  return { ok: errors.length === 0 && insufficientRejected, summary, errors };
}

/**
 * Waits until USB probeDevice reports a matching device state (used after factory reset / import).
 */
export async function waitForDeviceState(
  ctx: SuiteContext,
  predicate: (dev: DeviceInfo) => boolean,
  label: string,
  timeoutMs = 70_000
): Promise<DeviceInfo | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (ctx.config.confirmMode === 'auto-arm') {
      await ctx.copilot
        .clickBoxByText(/^(重启|立即重启|重新启动|reboot|restart)$/i)
        .catch(() => false);
    }
    const dev = await ctx.cli.probeDevice({ timeoutMs: 20_000 }).catch(() => null);
    if (dev && predicate(dev)) {
      ctx.log(
        `  [probe] ${label} 就绪：${dev.name} (initialized=${dev.initialized}, unlocked=${dev.unlocked})`
      );
      return dev;
    }
    await sleep(1400);
  }
  return null;
}

/**
 * Probes the current initialized device's standard EVM address (m/44'/60'/0'/0/0) without
 * modifying device state, allowing multi-phase suites to schedule whichever wallet is already
 * loaded FIRST (avoiding an unnecessary wipe + re-import).
 */
export async function probeCurrentDeviceEvmAddress(ctx: SuiteContext): Promise<string | null> {
  try {
    await ctx.copilot.ensureHomeScreen();
    const session = createPassphraseSessionFromContext(ctx);
    await session.connect();
    try {
      const res = await session.callMethod<{ address: string }>('evmGetAddress', {
        path: "m/44'/60'/0'/0/0",
        showOnOneKey: false,
        useEmptyPassphrase: true,
      });
      return res.ok && res.payload?.address ? res.payload.address : null;
    } finally {
      await session.dispose();
    }
  } catch {
    return null;
  }
}

/**
 * Ensures the connected hardware holds the exact target SLIP39 wallet.
 * If already loaded (verified by USB EVM address match), skips wipe + re-import!
 */
export async function ensureSlip39WalletLoaded(
  ctx: SuiteContext,
  targetShares: string[],
  walletLabel: string,
  forceReset = false
): Promise<{ ok: boolean; reused: boolean; error?: string }> {
  const expectedEvm = deriveIdentityFromSlip39Shares(targetShares).standard.evm;

  await ctx.copilot.ensureHomeScreen();

  if (!forceReset) {
    try {
      const session = createPassphraseSessionFromContext(ctx);
      await session.connect();
      try {
        const res = await session.callMethod<{ address: string }>('evmGetAddress', {
          path: "m/44'/60'/0'/0/0",
          showOnOneKey: false,
          useEmptyPassphrase: true,
        });
        if (res.ok && res.payload?.address?.toLowerCase() === expectedEvm.toLowerCase()) {
          ctx.log(
            `  [wallet] 当前设备已加载目标钱包「${walletLabel}」(EVM=${res.payload.address})，跳过重置与重复导入`
          );
          return { ok: true, reused: true };
        }
      } finally {
        await session.dispose();
      }
    } catch {
      // Proceed to reset & import
    }
  }

  const deviceTestSetId = resolveMcpDeviceTestSet(ctx.device.deviceType);
  if (!deviceTestSetId) {
    return {
      ok: false,
      reused: false,
      error: `不支持在设备型号 ${ctx.device.deviceType} 上执行自动重置与导入`,
    };
  }

  const currentDev = (await ctx.cli.probeDevice({ timeoutMs: 20_000 }).catch(() => null)) ?? ctx.device;
  if (currentDev.initialized) {
    ctx.log(`  [wallet] 正在重置设备以导入「${walletLabel}」...`);
    await ctx.copilot.ensureHomeScreen();
    const resetRes = await ctx.copilot.executeSequence('reset-wallet', deviceTestSetId);
    await ctx.copilot.parkArm();
    if (!resetRes.success) {
      return { ok: false, reused: false, error: `重置设备失败：${resetRes.message}` };
    }
    await sleep(3000);
    const wiped = await waitForDeviceState(ctx, d => !d.initialized, '未初始化设备', 70_000);
    if (!wiped) {
      return { ok: false, reused: false, error: '重置设备后等待未初始化状态超时' };
    }
    await sleep(2500);
  }

  ctx.log(`  [wallet] 正在闭环 OCR 导入「${walletLabel}」（${targetShares.length} 份）...`);
  const importRes = await ctx.copilot.importSlip39ClosedLoopOcr(targetShares);
  await ctx.copilot.parkArm();
  if (!importRes.success) {
    return { ok: false, reused: false, error: `导入「${walletLabel}」失败：${importRes.message}` };
  }

  await ctx.copilot.ensureHomeScreen();
  const readyDev = await waitForDeviceState(ctx, d => d.initialized, walletLabel, 45_000);
  if (!readyDev) {
    return { ok: false, reused: false, error: `导入「${walletLabel}」后 USB 回查超时` };
  }

  // Update ctx.device connectId/deviceId if changed after reset
  ctx.device.deviceId = readyDev.deviceId;
  ctx.device.initialized = readyDev.initialized;
  ctx.device.unlocked = readyDev.unlocked;

  return { ok: true, reused: false };
}

/**
 * Navigates from Home screen -> left-swipe Neo tile panel -> 设置 -> 钱包.
 */
export async function openWalletMenuFromHome(ctx: SuiteContext): Promise<boolean> {
  const cur = await ctx.copilot.scanScreen(false);
  if (cur?.text && cur.text.includes('核对助记词') && cur.text.includes('钱包')) {
    return true;
  }

  await ctx.copilot.ensureHomeScreen();
  // Swipe left on Home to reveal Neo app tile panel (连接钱包 / NFT画廊 / 设置 / 备份)
  await ctx.copilot.swipeCalibrated(225, 85, 195, 85, 2);
  await sleep(900);

  const panelScan = await ctx.copilot.scanScreen(false);
  const setBtn = findBox(panelScan, /^(设置|Settings)$/i);
  await ctx.copilot.tapCalibrated(setBtn?.armCoord?.x ?? 199, setBtn?.armCoord?.y ?? 63, 950);

  const setScan = await ctx.copilot.scanScreen(false);
  const walletBtn = findBox(setScan, /^(钱包|Wallet)$/i);
  await ctx.copilot.tapCalibrated(walletBtn?.armCoord?.x ?? 202, walletBtn?.armCoord?.y ?? 59, 950);

  const walletScan = await ctx.copilot.scanScreen(false);
  return Boolean(walletScan?.text && /(核对助记词|创建多重备份|创建新备份|Passphrase)/.test(walletScan.text));
}

/**
 * Safely returns to the "钱包" settings page from any sub-page (check backup / create backup / abort modal).
 */
export async function returnToWalletMenu(ctx: SuiteContext): Promise<boolean> {
  for (let i = 0; i < 8; i += 1) {
    const scan = await ctx.copilot.scanScreen(false);
    const text = scan?.text || '';

    if (text.includes('核对助记词') && (text.includes('Passphrase') || text.includes('创建多重备份'))) {
      return true;
    }

    // Success / completion page -> tap 完成
    if (/(备份已验证|您的备份正确|您输入的助记词相符)/.test(text)) {
      const doneBtn = findBox(scan, /^(完成|好的|确定)$/, 1150);
      await ctx.copilot.tapCalibrated(doneBtn?.armCoord?.x ?? 212, Math.min(94, doneBtn?.armCoord?.y ?? 94), 950);
      continue;
    }

    // Abort confirmation modal -> tap 停止
    if (/(停止检查|停止创建|停止备份|现在停止|不会完成)/.test(text)) {
      const stopBtn = findBox(scan, /^(停止|确认停止|退出|放弃)$/, 1000);
      await ctx.copilot.tapCalibrated(stopBtn?.armCoord?.x ?? 222, Math.min(94, stopBtn?.armCoord?.y ?? 69), 950);
      continue;
    }

    // "创建额外备份？" -> tap 取消
    if (text.includes('创建额外备份')) {
      const cancelBtn = findBox(scan, /^取消$/, 1150);
      await ctx.copilot.tapCalibrated(cancelBtn?.armCoord?.x ?? 201, Math.min(94, cancelBtn?.armCoord?.y ?? 94), 950);
      continue;
    }

    // Error screens with 重试/重新开始 -> click top-left ← or retry then ←
    if (/(助记词错误|无效短语|请输入其他分片)/.test(text)) {
      const topX = findBox(scan, /^[X×←<]$/, 580, 820);
      if (topX?.armCoord) {
        await ctx.copilot.tapCalibrated(topX.armCoord.x, topX.armCoord.y, 900);
        continue;
      }
      const retryBtn = findBox(scan, /^(重试|重新开始)$/, 1150);
      if (retryBtn?.armCoord) {
        await ctx.copilot.tapCalibrated(retryBtn.armCoord.x, Math.min(94, retryBtn.armCoord.y), 900);
        continue;
      }
    }

    // PIN screen -> tap bottom-left X cancel (197, 95)
    if (ctx.copilot.isPinScreen(scan!)) {
      await ctx.copilot.tapCalibrated(197, 95, 900);
      continue;
    }

    // Top-left ← or top-right X
    const backOrClose = findBox(scan, /^[←<‹X×]$/, 580, 800);
    if (backOrClose?.armCoord) {
      await ctx.copilot.tapCalibrated(backOrClose.armCoord.x, backOrClose.armCoord.y, 900);
      continue;
    }

    // On Home or Settings -> navigate via openWalletMenuFromHome
    if (text.includes('安全密钥') || text.includes('收款') || text.includes('正品验证')) {
      return openWalletMenuFromHome(ctx);
    }

    await sleep(600);
  }
  return openWalletMenuFromHome(ctx);
}

/**
 * Produces a corrupted copy of a valid SLIP39 share by replacing a single target word (0-based)
 * with a different valid SLIP39 wordlist word, guaranteeing RS1024 checksum failure.
 */
export function corruptSlip39ShareAt(validShare: string, zeroBasedIndex: number): {
  corruptedWords: string[];
  originalWord: string;
  replacedWord: string;
} {
  const words = validShare.trim().toLowerCase().split(/\s+/);
  const originalWord = words[zeroBasedIndex];
  const candidate =
    SLIP39_WORDLIST.find(w => w !== originalWord && w !== 'academic' && w !== 'acid') || 'acid';
  const corruptedWords = words.slice();
  corruptedWords[zeroBasedIndex] = candidate;
  if (validateSlip39Share(corruptedWords.join(' '))) {
    corruptedWords[zeroBasedIndex] = candidate === 'acid' ? 'academic' : 'acid';
  }
  return {
    corruptedWords,
    originalWord,
    replacedWord: corruptedWords[zeroBasedIndex],
  };
}

/**
 * On the Neo "无效短语" error word-list screen, locates the 1-based word entry (scrolling if needed),
 * taps it to open the prefilled single-word edit keyboard, and replaces it with `correctWord`.
 */
export async function fixWordInInvalidShareList(
  ctx: SuiteContext,
  wordIndex1Based: number,
  badWord: string,
  correctWord: string
): Promise<{ ok: boolean; afterScan: OcrScanPayload | null; error?: string }> {
  const targetEntryRe = new RegExp(`(?:^|\\s)${wordIndex1Based}\\s*[.、:：]\\s*[a-zA-Z01]{2,}`, 'i');

  for (let scroll = 0; scroll < 5; scroll += 1) {
    const scan = await ctx.copilot.scanScreen(false);
    const boxes = scan?.boxes || [];
    const match = boxes.find(
      b => b.armCoord && b.y >= 620 && b.y <= 1465 && targetEntryRe.test(b.text.trim())
    );
    if (match?.armCoord) {
      // Handle 2-column merged OCR box (e.g. "3.academic 13.exhaust" or "10.advocate 20.academic")
      const isRightColumn = wordIndex1Based > 10 && wordIndex1Based <= 20;
      const isMerged = /\d+\.\s*[a-zA-Z]+\s+\d+\./.test(match.text.trim());
      const tapX = isMerged ? (isRightColumn ? 221 : 201) : match.armCoord.x;
      ctx.log(
        `  [slip39-fix] 在无效短语列表点击 #${wordIndex1Based} (${match.text.trim()}) @ (${tapX},${match.armCoord.y})，修正 "${badWord}" -> "${correctWord}"`
      );
      // Tap target word entry and verify we actually entered the single-word edit keyboard (retry if still on list)
      let editScan: OcrScanPayload | null = null;
      for (let tapTry = 0; tapTry < 3; tapTry += 1) {
        await ctx.copilot.tapCalibrated(tapX, Math.min(93, match.armCoord.y), 950);
        editScan = await ctx.copilot.scanScreen(false);
        const editText = editScan?.text || '';
        if (!/(无效短语|您可以编辑一个单词)/.test(editText)) {
          break;
        }
        ctx.log(`  [slip39-fix] 仍在无效短语列表，重试点击 #${wordIndex1Based} (attempt ${tapTry + 2})...`);
      }

      const fixRes = await ctx.copilot.enterSingleMnemonicWord(
        correctWord,
        'slip39',
        true,
        editScan ?? undefined
      );
      if (!fixRes.ok) {
        return { ok: false, afterScan: null, error: fixRes.error };
      }
      await sleep(1200);
      const afterScan = await ctx.copilot.scanScreen(false);
      return { ok: true, afterScan };
    }

    await ctx.copilot.swipeCalibrated(212, 82, 212, 48, 2);
    await sleep(850);
  }

  return {
    ok: false,
    afterScan: await ctx.copilot.scanScreen(false),
    error: `未在无效短语列表中找到第 ${wordIndex1Based} 个单词（${badWord}）`,
  };
}

/**
 * Tests Neo's abort confirmation modal at a given flow checkpoint:
 *  1) Tap back/close trigger -> verify abort modal appears
 *  2) Tap "继续" (dismiss abort) -> verify device stays inside the current flow
 *  3) Tap back/close trigger again -> tap "停止" -> verify device returns to "钱包" menu
 */
export async function verifyAbortModalContinueThenStop(
  ctx: SuiteContext,
  opts: {
    triggerTap: { x: number; y: number };
    stayScreenRegex: RegExp;
    nodeLabel: string;
  }
): Promise<{ ok: boolean; detail: string; error?: string }> {
  const { triggerTap, stayScreenRegex, nodeLabel } = opts;

  // Attempt 1: trigger abort -> tap "继续" -> assert still on current screen
  await ctx.copilot.tapCalibrated(triggerTap.x, triggerTap.y, 900);
  const modal1 = await ctx.copilot.scanScreen(false);
  const modal1Text = compactText(modal1);
  const keepBtn = findBox(modal1, /^(继续|取消|返回)$/, 950);
  const stopBtn1 = findBox(modal1, /^(停止|确认停止|退出|放弃)$/, 950);

  if (!keepBtn?.armCoord || !stopBtn1?.armCoord) {
    return {
      ok: false,
      detail: modal1Text,
      error: `${nodeLabel} 点击返回后未弹出包含「继续/停止」的终止确认弹窗（屏幕："${modal1Text}"）`,
    };
  }

  await ctx.copilot.tapCalibrated(keepBtn.armCoord.x, Math.min(94, keepBtn.armCoord.y), 900);
  const afterKeep = await ctx.copilot.scanScreen(false);
  const afterKeepText = compactText(afterKeep);
  if (!stayScreenRegex.test(afterKeepText)) {
    return {
      ok: false,
      detail: afterKeepText,
      error: `${nodeLabel} 选择「${keepBtn.text.trim()}」取消终止后未留在当前流程（屏幕："${afterKeepText}"）`,
    };
  }

  // Attempt 2: trigger abort again -> tap "停止" -> assert returned to 钱包 menu
  await ctx.copilot.tapCalibrated(triggerTap.x, triggerTap.y, 900);
  const modal2 = await ctx.copilot.scanScreen(false);
  const stopBtn2 = findBox(modal2, /^(停止|确认停止|退出|放弃)$/, 950);
  await ctx.copilot.tapCalibrated(
    stopBtn2?.armCoord?.x ?? 222,
    Math.min(94, stopBtn2?.armCoord?.y ?? 69),
    1000
  );
  const afterStop = await ctx.copilot.scanScreen(false);
  const afterStopText = compactText(afterStop);
  const backOnWallet = /(核对助记词|创建多重备份|创建新备份|钱包)/.test(afterStopText);
  if (!backOnWallet) {
    return {
      ok: false,
      detail: afterStopText,
      error: `${nodeLabel} 选择「停止」后未返回钱包页（屏幕："${afterStopText}"）`,
    };
  }

  return {
    ok: true,
    detail: `弹窗取消后留在当前流程，确认停止后返回钱包页（弹窗："${modal1Text.slice(0, 45)}"）`,
  };
}
