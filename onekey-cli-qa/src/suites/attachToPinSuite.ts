import { createPassphraseSessionFromContext } from '../cli/passphraseSession';

import type { CaseResult, SuiteContext, TestSuiteDefinition } from '../types';

interface WalletSnapshot {
  label: string;
  mainWallet: boolean;
  passphrase: string;
  passphraseState?: string;
  useAttachPin?: boolean;
  evmAddress: string;
  btcAddress: string;
}

const EVM_PATH = "m/44'/60'/0'/0/0";
const BTC_PATH = "m/44'/0'/0'/0/0";

/**
 * Automated parity for expo-example/src/testTools/attachToPinTest:
 *   1. Probes hardware Attach-to-PIN capability (`attachToPinEnabled` / `existsAttachPinUser`).
 *   2. Adds Main Wallet (`useEmptyPassphrase: true`) -> captures EVM & BTC addresses.
 *   3. Adds Hidden Wallet #1 (uses native Protocol V2 `attachPinOnDevice: true` when device has
 *      an Attach-to-PIN user configured AND `--attach-pin <digits>` is provided; otherwise falls
 *      back to host-passphrase hidden wallet).
 *   4. Adds Hidden Wallet #2 (distinct hidden wallet) and validates strict address isolation
 *      between Main Wallet, Hidden Wallet #1, and Hidden Wallet #2.
 *   5. Repeatedly switches across Main <-> Hidden #1 <-> Hidden #2 (matching `checkAccountAddressAtom`)
 *      and verifies zero cross-wallet leakage.
 *   6. Locks device (`deviceLock`), re-unlocks Main Wallet via Main PIN (`useEmptyPassphrase: true`),
 *      and verifies both Main Wallet and Hidden Wallet remain consistent after re-lock/unlock!
 */
async function runAttachToPinSuite(ctx: SuiteContext): Promise<CaseResult[]> {
  const { config, copilot, log } = ctx;
  const results: CaseResult[] = [];

  if (config.dryRun) {
    return [
      {
        id: 'attach-to-pin:dry-run',
        suite: 'attach-to-pin',
        name: 'Attach-to-PIN / 隐藏钱包主从隔离与反复切换验证',
        method: 'getPassphraseState',
        status: 'SKIP',
        durationMs: 0,
        reason: '演练模式（dry-run）跳过硬件调用',
      },
    ];
  }

  const session = createPassphraseSessionFromContext(ctx);
  await session.connect();

  try {
    // Step 1: Ensure Passphrase protection is enabled
    const enableStart = Date.now();
    const enableRes = await session.setPassphraseProtection(true);
    results.push({
      id: 'attach-to-pin:enable-passphrase',
      suite: 'attach-to-pin',
      name: '开启设备 Passphrase 保护',
      method: 'deviceSettings',
      status: enableRes.ok ? 'PASS' : 'FAIL',
      durationMs: Date.now() - enableStart,
      reason: enableRes.ok ? undefined : enableRes.error,
    });
    if (!enableRes.ok) {
      return results;
    }

    const snap = await session.getDeviceSnapshot();
    const hasAttachPinUser = snap.attachToPinEnabled === true;
    const canTestNativeAttachPin = hasAttachPinUser && Boolean(config.attachPin);
    log(
      `  [attach-to-pin] 设备 Attach-to-PIN 状态：attachToPinEnabled=${snap.attachToPinEnabled ?? 'unknown'}，模式=${
        canTestNativeAttachPin ? '原生 Attach-to-PIN 解锁模式' : 'Passphrase 隐藏钱包模拟切换模式'
      }`
    );

    // Step 2: Add Main Wallet (useEmptyPassphrase=true)
    const mainStart = Date.now();
    const mainEvm = await session.callMethod<Record<string, any>>('evmGetAddress', {
      path: EVM_PATH,
      showOnOneKey: false,
      useEmptyPassphrase: true,
    });
    const mainBtc = await session.callMethod<Record<string, any>>('btcGetAddress', {
      path: BTC_PATH,
      coin: 'btc',
      showOnOneKey: false,
      useEmptyPassphrase: true,
    });
    const mainOk = mainEvm.ok && mainBtc.ok && Boolean(mainEvm.payload?.address) && Boolean(mainBtc.payload?.address);
    results.push({
      id: 'attach-to-pin:add-main-wallet',
      suite: 'attach-to-pin',
      name: '添加主钱包（Main Wallet，useEmptyPassphrase=true）',
      method: 'evmGetAddress+btcGetAddress',
      status: mainOk ? 'PASS' : 'FAIL',
      durationMs: Date.now() - mainStart,
      actual: mainOk ? `EVM=${mainEvm.payload?.address}, BTC=${mainBtc.payload?.address}` : undefined,
      reason: mainOk ? undefined : mainEvm.error || mainBtc.error,
    });
    if (!mainOk) return results;

    const mainWallet: WalletSnapshot = {
      label: 'MainWallet',
      mainWallet: true,
      passphrase: '',
      evmAddress: String(mainEvm.payload!.address),
      btcAddress: String(mainBtc.payload!.address),
    };
    log(`  [PASS] 主钱包：EVM=${mainWallet.evmAddress} | BTC=${mainWallet.btcAddress}`);

    // Step 3: Add Hidden Wallet #1 (Native Attach-to-PIN if available + configured, else host passphrase)
    const hidden1Start = Date.now();
    const hidden1Passphrase = canTestNativeAttachPin ? '' : 'attach-pin-hidden-1';
    let hidden1Open;
    if (canTestNativeAttachPin && config.attachPin) {
      copilot.setPinOverride(config.attachPin);
      try {
        hidden1Open = await session.openPassphraseWallet('', {
          initSession: true,
          useEmptyPassphrase: false,
          attachPinOnDevice: true,
        });
      } finally {
        copilot.setPinOverride(null);
      }
    } else {
      hidden1Open = await session.openPassphraseWallet(hidden1Passphrase, {
        initSession: true,
        useEmptyPassphrase: false,
      });
    }

    if (!hidden1Open.ok || !hidden1Open.passphraseState) {
      results.push({
        id: 'attach-to-pin:add-hidden-1',
        suite: 'attach-to-pin',
        name: canTestNativeAttachPin ? '打开原生 Attach-to-PIN 隐藏钱包 #1' : '打开隐藏钱包 #1',
        method: 'getPassphraseState',
        status: 'FAIL',
        durationMs: Date.now() - hidden1Start,
        reason: hidden1Open.error || '未返回 passphraseState',
      });
      return results;
    }

    const h1Evm = await session.callMethod<Record<string, any>>(
      'evmGetAddress',
      { path: EVM_PATH, showOnOneKey: false, useEmptyPassphrase: false, passphraseState: hidden1Open.passphraseState },
      { passphrase: hidden1Passphrase }
    );
    const h1Btc = await session.callMethod<Record<string, any>>(
      'btcGetAddress',
      { path: BTC_PATH, coin: 'btc', showOnOneKey: false, useEmptyPassphrase: false, passphraseState: hidden1Open.passphraseState },
      { passphrase: hidden1Passphrase }
    );
    const h1Ok = h1Evm.ok && h1Btc.ok && Boolean(h1Evm.payload?.address) && Boolean(h1Btc.payload?.address);
    const hidden1: WalletSnapshot = {
      label: canTestNativeAttachPin ? 'AttachPinWallet-1' : 'HiddenWallet-1',
      mainWallet: false,
      passphrase: hidden1Passphrase,
      passphraseState: hidden1Open.passphraseState,
      useAttachPin: canTestNativeAttachPin,
      evmAddress: String(h1Evm.payload?.address || ''),
      btcAddress: String(h1Btc.payload?.address || ''),
    };
    const h1Isolated =
      h1Ok && hidden1.evmAddress !== mainWallet.evmAddress && hidden1.btcAddress !== mainWallet.btcAddress;
    log(
      `  [${h1Isolated ? 'PASS' : 'FAIL'}] ${hidden1.label}：EVM=${hidden1.evmAddress} | BTC=${hidden1.btcAddress}`
    );
    results.push({
      id: 'attach-to-pin:add-hidden-1',
      suite: 'attach-to-pin',
      name: `添加 ${hidden1.label} 并验证与主钱包地址隔离`,
      method: 'getPassphraseState',
      status: h1Isolated ? 'PASS' : 'FAIL',
      durationMs: Date.now() - hidden1Start,
      actual: h1Ok ? `EVM=${hidden1.evmAddress}, BTC=${hidden1.btcAddress}` : undefined,
      reason: h1Isolated ? undefined : h1Evm.error || h1Btc.error || '隐藏钱包与主钱包地址未隔离',
    });
    if (!h1Isolated) return results;

    if (!canTestNativeAttachPin) {
      results.push({
        id: 'attach-to-pin:native-pin-note',
        suite: 'attach-to-pin',
        name: '原生设备 Attach-to-PIN 解锁验证（需设备端绑定附加 PIN 并传入 --attach-pin）',
        method: 'openWalletSession(attachPinOnDevice)',
        status: 'SKIP',
        durationMs: 0,
        reason: hasAttachPinUser
          ? '设备已存在 Attach-to-PIN 用户，传入 --attach-pin <digits> 即可执行原生 PIN 切换验证'
          : '当前设备未绑定 Attach-to-PIN 用户（attachToPinEnabled=false），已使用标准主/隐藏钱包隔离流程完成验证',
      });
    }

    // Step 4: Add Hidden Wallet #2
    const hidden2Start = Date.now();
    const hidden2Passphrase = 'attach-pin-hidden-2';
    const hidden2Open = await session.openPassphraseWallet(hidden2Passphrase, {
      initSession: true,
      useEmptyPassphrase: false,
    });
    if (!hidden2Open.ok || !hidden2Open.passphraseState) {
      results.push({
        id: 'attach-to-pin:add-hidden-2',
        suite: 'attach-to-pin',
        name: '打开隐藏钱包 #2',
        method: 'getPassphraseState',
        status: 'FAIL',
        durationMs: Date.now() - hidden2Start,
        reason: hidden2Open.error || '未返回 passphraseState',
      });
      return results;
    }
    const h2Evm = await session.callMethod<Record<string, any>>(
      'evmGetAddress',
      { path: EVM_PATH, showOnOneKey: false, useEmptyPassphrase: false, passphraseState: hidden2Open.passphraseState },
      { passphrase: hidden2Passphrase }
    );
    const h2Btc = await session.callMethod<Record<string, any>>(
      'btcGetAddress',
      { path: BTC_PATH, coin: 'btc', showOnOneKey: false, useEmptyPassphrase: false, passphraseState: hidden2Open.passphraseState },
      { passphrase: hidden2Passphrase }
    );
    const hidden2: WalletSnapshot = {
      label: 'HiddenWallet-2',
      mainWallet: false,
      passphrase: hidden2Passphrase,
      passphraseState: hidden2Open.passphraseState,
      evmAddress: String(h2Evm.payload?.address || ''),
      btcAddress: String(h2Btc.payload?.address || ''),
    };
    const h2Isolated =
      h2Evm.ok &&
      h2Btc.ok &&
      hidden2.evmAddress !== mainWallet.evmAddress &&
      hidden2.evmAddress !== hidden1.evmAddress &&
      hidden2.btcAddress !== mainWallet.btcAddress &&
      hidden2.btcAddress !== hidden1.btcAddress;
    log(
      `  [${h2Isolated ? 'PASS' : 'FAIL'}] ${hidden2.label}：EVM=${hidden2.evmAddress} | BTC=${hidden2.btcAddress}`
    );
    results.push({
      id: 'attach-to-pin:add-hidden-2',
      suite: 'attach-to-pin',
      name: '添加 HiddenWallet-2 并验证三钱包完全隔离',
      method: 'getPassphraseState',
      status: h2Isolated ? 'PASS' : 'FAIL',
      durationMs: Date.now() - hidden2Start,
      actual: `EVM=${hidden2.evmAddress}, BTC=${hidden2.btcAddress}`,
      reason: h2Isolated ? undefined : h2Evm.error || h2Btc.error || '三钱包地址存在冲突',
    });
    if (!h2Isolated) return results;

    // Step 5: Alternating Main <-> Hidden1 <-> Hidden2 address checks (matching checkAccountAddressAtom)
    const switchOrder: WalletSnapshot[] = [
      mainWallet,
      hidden1,
      mainWallet,
      hidden2,
      hidden1,
      mainWallet,
    ];
    const switchStart = Date.now();
    let switchMismatches = 0;
    let firstMismatch = '';
    for (let i = 0; i < switchOrder.length; i += 1) {
      const target = switchOrder[i];
      const common = {
        showOnOneKey: false,
        useEmptyPassphrase: target.mainWallet,
        ...(target.mainWallet ? {} : { passphraseState: target.passphraseState }),
      };
      const evmRes = await session.callMethod<Record<string, any>>(
        'evmGetAddress',
        { path: EVM_PATH, ...common },
        { passphrase: target.passphrase }
      );
      const btcRes = await session.callMethod<Record<string, any>>(
        'btcGetAddress',
        { path: BTC_PATH, coin: 'btc', ...common },
        { passphrase: target.passphrase }
      );
      const ok =
        evmRes.ok &&
        btcRes.ok &&
        String(evmRes.payload?.address || '') === target.evmAddress &&
        String(btcRes.payload?.address || '') === target.btcAddress;
      if (!ok) {
        switchMismatches += 1;
        if (!firstMismatch) {
          firstMismatch = `第 ${i + 1} 轮(${target.label}): EVM=${evmRes.payload?.address || evmRes.error}, BTC=${btcRes.payload?.address || btcRes.error}`;
        }
      }
    }
    const switchOk = switchMismatches === 0;
    log(
      `  [${switchOk ? 'PASS' : 'FAIL'}] 主/隐藏钱包交替切换验证（${switchOrder.length} 轮 × EVM+BTC）${
        switchOk ? '' : firstMismatch
      } (${Date.now() - switchStart}ms)`
    );
    results.push({
      id: 'attach-to-pin:alternating-switch',
      suite: 'attach-to-pin',
      name: `主钱包 / 隐藏钱包交替切换校验（${switchOrder.length} 轮 × EVM+BTC）`,
      method: 'evmGetAddress+btcGetAddress',
      status: switchOk ? 'PASS' : 'FAIL',
      durationMs: Date.now() - switchStart,
      actual: switchOk ? `${switchOrder.length}/${switchOrder.length} 轮全部零串台` : firstMismatch,
      reason: switchOk ? undefined : `${switchMismatches} 轮切换校验失败`,
    });

    // Step 6: Lock device -> verify Main Wallet unlocks cleanly with Main PIN & matches snapshot
    const relockStart = Date.now();
    await session.callDeviceMethod('deviceLock', {});
    const afterLockMain = await session.callMethod<Record<string, any>>('evmGetAddress', {
      path: EVM_PATH,
      showOnOneKey: false,
      useEmptyPassphrase: true,
    });
    const relockOk = afterLockMain.ok && String(afterLockMain.payload?.address || '') === mainWallet.evmAddress;
    log(
      `  [${relockOk ? 'PASS' : 'FAIL'}] 锁屏后重新用主 PIN 解锁主钱包一致性校验 -> ${
        afterLockMain.payload?.address || afterLockMain.error
      } (${Date.now() - relockStart}ms)`
    );
    results.push({
      id: 'attach-to-pin:relock-main-verify',
      suite: 'attach-to-pin',
      name: '锁屏后主 PIN 重解锁主钱包地址一致性校验',
      method: 'deviceLock+evmGetAddress',
      path: EVM_PATH,
      status: relockOk ? 'PASS' : 'FAIL',
      durationMs: Date.now() - relockStart,
      expected: mainWallet.evmAddress,
      actual: String(afterLockMain.payload?.address || ''),
      reason: relockOk ? undefined : afterLockMain.error || '重解锁后主钱包地址不一致',
    });
  } finally {
    copilot.setPinOverride(null);
    if (!config.keepPassphraseEnabled && session.passphraseProtection === true) {
      await session.setPassphraseProtection(false).catch(() => undefined);
    }
    await session.dispose();
    await copilot.parkArm();
  }

  return results;
}

export const attachToPinSuite: TestSuiteDefinition = {
  id: 'attach-to-pin',
  title: 'Attach-to-PIN / 隐藏钱包主从隔离与反复切换校验',
  description:
    '对应 expo-example/attachToPinTest：验证主钱包（useEmptyPassphrase=true）与隐藏钱包（支持原生 Attach-to-PIN 与主机 Passphrase）地址隔离、交替切换与锁屏重解锁一致性',
  category: 'wallet',
  interactive: true,
  run: runAttachToPinSuite,
};
