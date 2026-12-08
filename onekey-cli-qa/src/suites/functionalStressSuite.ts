import { createPassphraseSessionFromContext } from '../cli/passphraseSession';

import type { CaseResult, SuiteContext, TestSuiteDefinition } from '../types';

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Automated CLI/SDK parity for expo-example/src/testTools/functionalTesting:
 *   1. InitDurationTest (multi-round device initialization latency benchmark)
 *   2. LockDeviceTest (deviceLock -> verify locked -> auto-unlock via PIN -> verify unlocked/initialized ->
 *      deviceSettings usePassphrase=true -> verify ON -> deviceSettings usePassphrase=false -> verify OFF)
 *   3. Bootloader / Firmware status inspection (non-destructive check)
 */
async function runFunctionalStressSuite(ctx: SuiteContext): Promise<CaseResult[]> {
  const { config, device, copilot, log } = ctx;
  const results: CaseResult[] = [];
  const rounds = Math.max(1, config.initDurationCount ?? 5);
  const intervalMs = Math.max(0, config.initDurationIntervalMs ?? 300);

  if (config.dryRun) {
    return [
      {
        id: 'functional-stress:init-duration',
        suite: 'functional-stress',
        name: `初始化耗时压测（${rounds} 轮）`,
        method: 'testInitializeDeviceDuration',
        status: 'SKIP',
        durationMs: 0,
        reason: '演练模式（dry-run）跳过硬件调用',
      },
      {
        id: 'functional-stress:lock-cycle',
        suite: 'functional-stress',
        name: '锁屏 / PIN 自动解锁 / Passphrase 开关切换闭环（LockDeviceTest）',
        method: 'deviceLock',
        status: 'SKIP',
        durationMs: 0,
        reason: '演练模式（dry-run）跳过硬件调用',
      },
    ];
  }

  const session = createPassphraseSessionFromContext(ctx);
  await session.connect();

  try {
    // =========================================================================
    // Part 1: InitDurationTest (expo-example/functionalTesting/initDuration)
    // =========================================================================
    log(`  [Part 1] 执行设备初始化耗时压测（共 ${rounds} 轮，间隔 ${intervalMs}ms）...`);
    const latencies: number[] = [];
    let usedMethod = 'testInitializeDeviceDuration';
    let nativeUnsupported = false;

    for (let i = 0; i < rounds; i += 1) {
      if (i > 0 && intervalMs > 0) await sleep(intervalMs);
      const started = Date.now();
      let ok = false;
      let measuredMs = 0;
      let errMsg: string | undefined;

      if (!nativeUnsupported) {
        const res = await session.callDeviceMethod<number>('testInitializeDeviceDuration', {});
        if (res.ok && typeof res.payload === 'number') {
          ok = true;
          measuredMs = res.payload;
        } else if (res.errorCode === 415 || /not support/i.test(res.error || '')) {
          nativeUnsupported = true;
          usedMethod = device.protocol === 'V2' ? 'getDeviceState' : 'getFeatures';
          log(
            `  [提示] 设备未暴露 testInitializeDeviceDuration（${res.error}），自动切换为 ${usedMethod} 测量实际初始化耗时`
          );
        } else {
          errMsg = res.error;
        }
      }

      if (nativeUnsupported) {
        const snapStart = Date.now();
        const snap = await session.getDeviceSnapshot();
        measuredMs = Date.now() - snapStart;
        ok = snap.ok;
        errMsg = snap.error;
      }

      if (ok) latencies.push(measuredMs);
      log(
        `  [${ok ? 'PASS' : 'FAIL'}] InitDuration 第 ${i + 1}/${rounds} 轮（${usedMethod}）-> ${
          ok ? `${measuredMs}ms` : errMsg
        }`
      );
      results.push({
        id: `functional-stress:init-duration:${i + 1}`,
        suite: 'functional-stress',
        name: `初始化耗时压测 #${i + 1}/${rounds}（${usedMethod}）`,
        method: usedMethod,
        status: ok ? 'PASS' : 'FAIL',
        durationMs: Date.now() - started,
        actual: ok ? `${measuredMs}ms` : undefined,
        reason: ok ? undefined : errMsg,
      });
    }

    if (latencies.length > 0) {
      const minMs = Math.min(...latencies);
      const maxMs = Math.max(...latencies);
      const avgMs = Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length);
      log(`  [PASS] 初始化耗时统计：min=${minMs}ms, avg=${avgMs}ms, max=${maxMs}ms`);
      results.push({
        id: 'functional-stress:init-duration:summary',
        suite: 'functional-stress',
        name: `初始化耗时统计汇总（${latencies.length} 轮）`,
        method: usedMethod,
        status: 'PASS',
        durationMs: 0,
        actual: `min=${minMs}ms, avg=${avgMs}ms, max=${maxMs}ms`,
      });
    }

    // =========================================================================
    // Part 2: LockDeviceTest (expo-example/functionalTesting/lockDevice)
    // =========================================================================
    log('\n  [Part 2] 执行 LockDeviceTest 全流程（锁屏 → 解锁 → 开启 Passphrase → 关闭 Passphrase）...');

    // 2.1 Lock device
    const lockStart = Date.now();
    const lockRes = await session.callDeviceMethod('deviceLock', {});
    await sleep(600);
    const lockedSnap = await session.getDeviceSnapshot();
    const lockOk = lockRes.ok && lockedSnap.ok && lockedSnap.unlocked === false;
    log(
      `  [${lockOk ? 'PASS' : 'FAIL'}] 检测 Device Lock -> unlocked=${lockedSnap.unlocked} (${
        Date.now() - lockStart
      }ms)`
    );
    results.push({
      id: 'functional-stress:lock-device',
      suite: 'functional-stress',
      name: '检测 Device Lock（锁屏状态校验）',
      method: 'deviceLock',
      status: lockOk ? 'PASS' : 'FAIL',
      durationMs: Date.now() - lockStart,
      expected: 'unlocked=false',
      actual: `unlocked=${lockedSnap.unlocked}`,
      reason: lockOk ? undefined : lockRes.error || lockedSnap.error || '锁屏后设备仍为解锁态',
    });

    // 2.2 Trigger unlock via evmGetAddress (matching LockDeviceTest.tsx:129-139)
    const unlockStart = Date.now();
    const unlockRes = await session.callMethod<Record<string, any>>('evmGetAddress', {
      path: "m/44'/60'/0'/0/0",
      showOnOneKey: false,
      useEmptyPassphrase: true,
    });
    const unlockedSnap = await session.getDeviceSnapshot();
    const unlockOk =
      unlockRes.ok &&
      Boolean(unlockRes.payload?.address) &&
      unlockedSnap.ok &&
      unlockedSnap.unlocked === true &&
      unlockedSnap.initialized !== false &&
      unlockedSnap.bootloaderMode !== true;
    log(
      `  [${unlockOk ? 'PASS' : 'FAIL'}] 检测 Device Unlock -> unlocked=${unlockedSnap.unlocked}, addr=${
        unlockRes.payload?.address || '无'
      } (${Date.now() - unlockStart}ms)`
    );
    results.push({
      id: 'functional-stress:unlock-device',
      suite: 'functional-stress',
      name: '检测 Device Unlock（PIN 自动解锁与状态校验）',
      method: 'evmGetAddress',
      path: "m/44'/60'/0'/0/0",
      status: unlockOk ? 'PASS' : 'FAIL',
      durationMs: Date.now() - unlockStart,
      expected: 'unlocked=true, initialized=true, bootloaderMode=false',
      actual: `unlocked=${unlockedSnap.unlocked}, initialized=${unlockedSnap.initialized}, addr=${
        unlockRes.payload?.address || ''
      }`,
      reason: unlockOk ? undefined : unlockRes.error || unlockedSnap.error || '解锁后状态异常',
    });

    // 2.3 Enable Passphrase
    const enableStart = Date.now();
    const enableRes = await session.setPassphraseProtection(true);
    const enabledSnap = await session.getDeviceSnapshot();
    const enableOk = enableRes.ok && enabledSnap.ok && enabledSnap.passphraseProtection === true;
    log(
      `  [${enableOk ? 'PASS' : 'FAIL'}] 检测 Device Passphrase 打开 -> passphraseProtection=${
        enabledSnap.passphraseProtection
      } (${Date.now() - enableStart}ms)`
    );
    results.push({
      id: 'functional-stress:passphrase-open',
      suite: 'functional-stress',
      name: '检测 Device Passphrase 打开',
      method: 'deviceSettings',
      status: enableOk ? 'PASS' : 'FAIL',
      durationMs: Date.now() - enableStart,
      expected: 'passphraseProtection=true',
      actual: `passphraseProtection=${enabledSnap.passphraseProtection}`,
      reason: enableOk ? undefined : enableRes.error || 'Passphrase 未成功启用',
    });

    // 2.4 Disable Passphrase
    const disableStart = Date.now();
    const disableRes = await session.setPassphraseProtection(false);
    const disabledSnap = await session.getDeviceSnapshot();
    const disableOk = disableRes.ok && disabledSnap.ok && disabledSnap.passphraseProtection === false;
    log(
      `  [${disableOk ? 'PASS' : 'FAIL'}] 检测 Device Passphrase 关闭 -> passphraseProtection=${
        disabledSnap.passphraseProtection
      } (${Date.now() - disableStart}ms)`
    );
    results.push({
      id: 'functional-stress:passphrase-close',
      suite: 'functional-stress',
      name: '检测 Device Passphrase 关闭',
      method: 'deviceSettings',
      status: disableOk ? 'PASS' : 'FAIL',
      durationMs: Date.now() - disableStart,
      expected: 'passphraseProtection=false',
      actual: `passphraseProtection=${disabledSnap.passphraseProtection}`,
      reason: disableOk ? undefined : disableRes.error || 'Passphrase 未成功关闭',
    });

    // 2.5 Optional Bootloader/Init status assertion
    const infoSnap = await session.getDeviceSnapshot();
    const bootOk = infoSnap.ok && infoSnap.bootloaderMode !== true && infoSnap.initialized === true;
    results.push({
      id: 'functional-stress:init-device-info',
      suite: 'functional-stress',
      name: '检测 InitDevice / 非 Bootloader 运行状态',
      method: device.protocol === 'V2' ? 'getDeviceState' : 'getFeatures',
      status: bootOk ? 'PASS' : 'FAIL',
      durationMs: 0,
      expected: 'initialized=true, bootloaderMode=false',
      actual: `initialized=${infoSnap.initialized}, bootloaderMode=${infoSnap.bootloaderMode}, attachToPinEnabled=${infoSnap.attachToPinEnabled}`,
      reason: bootOk ? undefined : infoSnap.error || '设备运行态异常',
    });

    if (!config.allowWipeInFunctional) {
      results.push({
        id: 'functional-stress:wipe-optional',
        suite: 'functional-stress',
        name: '设备擦除（deviceWipe，默认安全跳过）',
        method: 'deviceWipe',
        status: 'SKIP',
        durationMs: 0,
        reason: '未传入 --allow-wipe-functional，保留当前钱包（安全跳过破坏性擦除）',
      });
    }
  } finally {
    if (!config.keepPassphraseEnabled && session.passphraseProtection === true) {
      await session.setPassphraseProtection(false).catch(() => undefined);
    }
    await session.dispose();
    await copilot.parkArm();
  }

  return results;
}

export const functionalStressSuite: TestSuiteDefinition = {
  id: 'functional-stress',
  title: '功能性压测（初始化耗时 + 锁屏/解锁/Passphrase 切换闭环）',
  description:
    '对应 expo-example/functionalTesting（InitDurationTest + LockDeviceTest + InitDeviceTest）：多轮初始化延迟压测、自动锁屏/PIN 解锁校验与 Passphrase 开关状态闭环',
  category: 'functional',
  interactive: true,
  run: runFunctionalStressSuite,
};
