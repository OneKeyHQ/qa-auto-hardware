import { validateMnemonic } from '@scure/bip39';
import { wordlist as englishWordlist } from '@scure/bip39/wordlists/english';

import { mnemonicAddressSuite } from './mnemonicAddressSuite';
import { runDynamicCreatePassphraseVerification } from './passphraseVariantsSuite';
import { pubkeySuite } from './pubkeySuite';

import type { CaseResult, DeviceInfo, SuiteContext, TestSuiteDefinition } from '../types';

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function resolveMcpDeviceTestSet(deviceType: DeviceInfo['deviceType']): 'neo' | 'pro2' | 'pro' | null {
  if (deviceType === 'neo') return 'neo';
  if (deviceType === 'pro2') return 'pro2';
  if (deviceType === 'pro') return 'pro';
  return null;
}

function getCreateSequenceId(wordCount: 12 | 18 | 24): string {
  if (wordCount === 18) return 'create-wallet-18';
  if (wordCount === 24) return 'create-wallet-24';
  return 'create-wallet';
}

async function waitForDeviceState(
  ctx: SuiteContext,
  predicate: (dev: DeviceInfo) => boolean,
  label: string,
  timeoutMs = 60_000
): Promise<DeviceInfo | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // Check if device screen shows a Reboot button while waiting for uninitialized state
    if (ctx.config.confirmMode === 'auto-arm') {
      await ctx.copilot.clickBoxByText(/^(重启|立即重启|重新启动|reboot|restart)$/i).catch(() => false);
    }
    const dev = await ctx.cli.probeDevice({ timeoutMs: 20_000 }).catch(() => null);
    if (dev && predicate(dev)) {
      ctx.log(`  [probe] ${label} ready: ${dev.name} (initialized=${dev.initialized}, unlocked=${dev.unlocked}, deviceId=${dev.deviceId || 'none'})`);
      return dev;
    }
    await sleep(2500);
  }
  return null;
}

async function runCreateWalletVerifySuite(ctx: SuiteContext): Promise<CaseResult[]> {
  const { config, device, cli, copilot, log } = ctx;
  const results: CaseResult[] = [];
  const wordCount = config.wordCount || 12;
  const sequenceId = getCreateSequenceId(wordCount);
  const deviceTestSetId = resolveMcpDeviceTestSet(device.deviceType);

  if (config.dryRun) {
    return [
      {
        id: 'create-wallet-verify:wipe',
        suite: 'create-wallet-verify',
        name: '重置 / 清除已有钱包（若已初始化）',
        method: 'deviceWipe',
        status: 'SKIP',
        durationMs: 0,
        reason: '演练模式（dry-run）跳过硬件调用',
        command: 'onekey-hw device-wipe --yes',
      },
      {
        id: 'create-wallet-verify:create',
        suite: 'create-wallet-verify',
        name: `创建新钱包（${wordCount} 词）并 OCR 采集助记词`,
        method: `mcp:execute-sequence:${sequenceId}`,
        status: 'SKIP',
        durationMs: 0,
        reason: '演练模式（dry-run）跳过硬件调用',
      },
      {
        id: 'create-wallet-verify:address-compare',
        suite: 'create-wallet-verify',
        name: '校验生成助记词与 SDK 及硬件多链地址一致性',
        method: 'batchGetAddress',
        status: 'SKIP',
        durationMs: 0,
        reason: '演练模式（dry-run）跳过硬件调用',
      },
    ];
  }

  if (config.confirmMode !== 'auto-arm' || !deviceTestSetId) {
    const reason =
      config.confirmMode !== 'auto-arm'
        ? 'create-wallet-verify 需使用 --confirm auto-arm（连接 qa-auto-hardware MCP OCR 与机械臂）'
        : `自动创建钱包流程目前支持 neo/pro2/pro（当前连接设备：${device.deviceType}）`;
    log(`  [SKIP] ${reason}`);
    return [
      {
        id: 'create-wallet-verify:prereq',
        suite: 'create-wallet-verify',
        name: '创建钱包自动化前置条件检查',
        method: 'createWalletVerify',
        status: 'SKIP',
        durationMs: 0,
        reason,
      },
    ];
  }

  // Ensure arm starts parked at unobstructed view position
  await copilot.parkArm();

  // =========================================================================
  // Phase 1: Wipe / Reset device if already initialized
  // =========================================================================
  let currentDevice: DeviceInfo = device;
  if (currentDevice.initialized && config.wipeBeforeCreate) {
    const wipeStart = Date.now();
    let wipeCmdLabel = 'onekey-hw device-wipe --yes';

    // On Neo / Pro2, on-device wipe requires ticking two checkboxes before sliding "滑动重置",
    // so routing directly through the calibrated MCP reset-wallet sequence (after ensuring Home)
    // is significantly faster and more deterministic than timing out on USB device-wipe.
    if (deviceTestSetId === 'neo' || deviceTestSetId === 'pro2') {
      wipeCmdLabel = `mcp:execute-sequence:reset-wallet (${deviceTestSetId})`;
      log(`  [Phase 1] Device is initialized — unlocking to Home & running MCP reset-wallet (${deviceTestSetId})...`);
      if (!currentDevice.unlocked) {
        log('  [Phase 1] Device locked/asleep — waking & auto-unlocking via USB get-address + OCR PIN...');
        await cli
          .getAddress({ chain: 'evm', path: "m/44'/60'/0'/0/0", showOnDevice: false })
          .catch(() => undefined);
        await copilot.waitIdle();
      }
      await copilot.ensureHomeScreen();
      const seqReset = await copilot.executeSequence('reset-wallet', deviceTestSetId);
      await copilot.parkArm();
      if (!seqReset.success) {
        results.push({
          id: 'create-wallet-verify:wipe',
          suite: 'create-wallet-verify',
          name: '重置 / 清除已有钱包',
          method: 'deviceWipe',
          status: 'FAIL',
          durationMs: Date.now() - wipeStart,
          reason: `MCP reset-wallet 执行失败：${seqReset.message}`,
          command: wipeCmdLabel,
        });
        return results;
      }
    } else {
      log(`  [Phase 1] Device is currently initialized — wiping device via onekey-hw device-wipe --yes...`);
      copilot.setAllowDestructiveConfirm(true);
      let wipeRes;
      try {
        wipeRes = await cli.deviceWipe({ timeoutMs: 90_000 });
        await copilot.waitIdle();
      } finally {
        copilot.setAllowDestructiveConfirm(false);
      }
      wipeCmdLabel = wipeRes.command;
      if (!wipeRes.ok) {
        log(`  [Phase 1] CLI device-wipe returned "${wipeRes.error}", trying MCP reset-wallet fallback...`);
        await copilot.ensureHomeScreen();
        const seqFallback = await copilot.executeSequence('reset-wallet', deviceTestSetId);
        await copilot.parkArm();
        if (!seqFallback.success) {
          results.push({
            id: 'create-wallet-verify:wipe',
            suite: 'create-wallet-verify',
            name: '重置 / 清除已有钱包',
            method: 'deviceWipe',
            status: 'FAIL',
            durationMs: Date.now() - wipeStart,
            reason: `CLI 重置失败（${wipeRes.error}），MCP 回退也失败（${seqFallback.message}）`,
            command: wipeCmdLabel,
          });
          return results;
        }
      }
    }

    // Wait for reboot & confirm uninitialized state over USB
    log('  [Phase 1] Waiting for device to reboot into uninitialized Hello screen...');
    await sleep(3000);
    const wipedDevice = await waitForDeviceState(
      ctx,
      dev => !dev.initialized,
      'Uninitialized device',
      60_000
    );

    if (!wipedDevice) {
      results.push({
        id: 'create-wallet-verify:wipe',
        suite: 'create-wallet-verify',
        name: '重置 / 清除已有钱包',
        method: 'deviceWipe',
        status: 'FAIL',
        durationMs: Date.now() - wipeStart,
        reason: '重置后等待设备上报 initialized=false 超时',
        command: wipeCmdLabel,
      });
      return results;
    }

    currentDevice = wipedDevice;
    // Wait briefly so the Hello animation settles cleanly before starting create-wallet sequence
    await sleep(2500);
    await copilot.parkArm();

    log(`  [PASS] Phase 1: Device wiped & rebooted to uninitialized state (${Date.now() - wipeStart}ms)`);
    results.push({
      id: 'create-wallet-verify:wipe',
      suite: 'create-wallet-verify',
      name: '重置 / 清除已有钱包',
      method: 'deviceWipe',
      status: 'PASS',
      durationMs: Date.now() - wipeStart,
      actual: `已重置为未初始化状态（${currentDevice.name}）`,
      command: wipeCmdLabel,
    });
  } else if (!currentDevice.initialized) {
    log('  [Phase 1] Device is already uninitialized — skipping wipe.');
    results.push({
      id: 'create-wallet-verify:wipe',
      suite: 'create-wallet-verify',
      name: '重置 / 清除已有钱包',
      method: 'deviceWipe',
      status: 'SKIP',
      durationMs: 0,
      reason: '设备已处于未初始化状态，跳过重置',
    });
  } else {
    log('  [Phase 1] --no-wipe specified while device is already initialized — cannot create wallet.');
    results.push({
      id: 'create-wallet-verify:wipe',
      suite: 'create-wallet-verify',
      name: '重置 / 清除已有钱包',
      method: 'deviceWipe',
      status: 'FAIL',
      durationMs: 0,
      reason: '设备已初始化且指定了 --no-wipe，无法直接创建新钱包',
    });
    return results;
  }

  // =========================================================================
  // Phase 2: Create New Wallet on Device via Closed-Loop OCR+Arm & Capture Mnemonic
  // =========================================================================
  const createStart = Date.now();
  log(`  [Phase 2] Creating new ${wordCount}-word wallet via closed-loop OCR+Homography...`);

  const ocrCreateRes = await copilot.createWalletClosedLoopOcr(wordCount);
  await copilot.parkArm();

  if (!ocrCreateRes.success) {
    log(`  [FAIL] Phase 2: Closed-loop OCR create-wallet failed: ${ocrCreateRes.message}`);
    results.push({
      id: 'create-wallet-verify:create',
      suite: 'create-wallet-verify',
      name: `创建新钱包（${wordCount} 词）`,
      method: `ocr:create-wallet-${wordCount}`,
      status: 'FAIL',
      durationMs: Date.now() - createStart,
      reason: ocrCreateRes.message,
    });
    return results;
  }

  const capturedMnemonic = ocrCreateRes.words.join(' ').trim();
  const bip39Valid = capturedMnemonic.length > 0 && validateMnemonic(capturedMnemonic, englishWordlist);
  const countMatches = ocrCreateRes.words.length === wordCount;

  if (!countMatches || !bip39Valid) {
    const errReason = !countMatches
      ? `预期采集 ${wordCount} 个助记词，实际仅采集到 ${ocrCreateRes.words.length} 个："${capturedMnemonic}"`
      : `采集的助记词未通过 BIP39 校验和验证："${capturedMnemonic}"`;
    log(`  [FAIL] Phase 2: ${errReason}`);
    results.push({
      id: 'create-wallet-verify:create',
      suite: 'create-wallet-verify',
      name: `创建新钱包（${wordCount} 词）并 OCR 采集助记词`,
      method: `ocr:create-wallet-${wordCount}`,
      status: 'FAIL',
      durationMs: Date.now() - createStart,
      actual: capturedMnemonic || undefined,
      reason: errReason,
    });
    return results;
  }

  log(
    `  [PASS] Phase 2: Created ${wordCount}-word wallet & verified BIP39 checksum (${Date.now() - createStart}ms)`
  );
  log(`  [mnemonic] Recorded words: ${capturedMnemonic}`);
  results.push({
    id: 'create-wallet-verify:create',
    suite: 'create-wallet-verify',
    name: `创建新钱包（${wordCount} 词）并 OCR 采集助记词`,
    method: `ocr:create-wallet-${wordCount}`,
    status: 'PASS',
    durationMs: Date.now() - createStart,
    expected: `有效的 ${wordCount} 词 BIP39 助记词`,
    actual: capturedMnemonic,
  });

  // =========================================================================
  // Phase 2.5: Dismiss any post-create PIN / setup screen & reach clean Home
  // =========================================================================
  log('  [Phase 2.5] Ensuring device is unlocked on Home screen before USB address queries...');
  await copilot.ensureHomeScreen();

  // =========================================================================
  // Phase 3: Re-probe Device via onekey-hw search to confirm initialized=true
  // =========================================================================
  const reprobeStart = Date.now();
  log('  [Phase 3] Verifying post-creation USB state via onekey-hw search...');
  const freshDevice = await waitForDeviceState(
    ctx,
    dev => dev.initialized === true,
    'Initialized new wallet',
    45_000
  );

  if (!freshDevice) {
    log('  [FAIL] Phase 3: Device did not report initialized=true after create-wallet');
    results.push({
      id: 'create-wallet-verify:post-probe',
      suite: 'create-wallet-verify',
      name: '创建后设备状态回查（initialized=true）',
      method: 'searchDevices',
      status: 'FAIL',
      durationMs: Date.now() - reprobeStart,
      reason: '45 秒内设备未上报 initialized=true',
    });
    return results;
  }

  // Update CLI target with new wallet's deviceId!
  cli.setDefaultConnectTarget(freshDevice.connectId, freshDevice.deviceId);
  Object.assign(ctx.device, freshDevice);

  log(`  [PASS] Phase 3: New wallet active on USB (deviceId=${freshDevice.deviceId})`);
  results.push({
    id: 'create-wallet-verify:post-probe',
    suite: 'create-wallet-verify',
    name: '创建后设备状态回查（initialized=true）',
    method: 'searchDevices',
    status: 'PASS',
    durationMs: Date.now() - reprobeStart,
    actual: `已初始化，deviceId=${freshDevice.deviceId}, unlocked=${freshDevice.unlocked}`,
  });

  // =========================================================================
  // Phase 4: Compare Captured Mnemonic Locally vs Live Hardware Addresses
  // =========================================================================
  log('  [Phase 4] Comparing newly generated mnemonic against SDK derivation & live hardware via onekey-hw CLI...');
  const addrCases = await mnemonicAddressSuite.run({
    ...ctx,
    device: freshDevice,
    config: {
      ...config,
      mnemonic: capturedMnemonic,
      passphrase: '',
      useEmptyPassphrase: true,
    },
  });

  for (const c of addrCases) {
    results.push({
      ...c,
      id: c.id.replace(/^mnemonic-address:/, 'create-wallet-verify:addr:'),
      suite: 'create-wallet-verify',
    });
  }

  // Phase 5: Dynamic SDK Multi-Chain Public Key Validation
  if (!config.skipPubkey) {
    log('  [Phase 5] 执行多链公钥动态 SDK 校验...');
    const pubCases = await pubkeySuite.run({
      ...ctx,
      device: freshDevice,
      config: {
        ...config,
        dataset: undefined,
        mnemonic: capturedMnemonic,
        passphrase: '',
        useEmptyPassphrase: true,
      },
    });
    for (const c of pubCases) {
      results.push({
        ...c,
        id: c.id.replace(/^pubkey:/, 'create-wallet-verify:pubkey:'),
        suite: 'create-wallet-verify',
        name: `[公钥] ${c.name}`,
      });
    }
  }

  // Phase 6: Dynamic Passphrase Variants Verification (aligned with expo-example/automation-test)
  if (config.verifyCreatePassphrase) {
    log('  [Phase 6] 执行新建 BIP39 钱包动态 Passphrase 变体校验（empty / asdfg7890 / 36位密语）...');
    const ppCases = await runDynamicCreatePassphraseVerification(
      { ...ctx, device: freshDevice },
      {
        suiteId: 'create-wallet-verify',
        kind: 'bip39',
        mnemonic: capturedMnemonic,
      }
    );
    results.push(...ppCases);
  }

  return results;
}

export const createWalletVerifySuite: TestSuiteDefinition = {
  id: 'create-wallet-verify',
  title: '创建新钱包 + 助记词采集 + SDK 地址校验',
  description:
    '端到端全自动闭环：重置设备 → 机械臂 OCR 闭环创建新钱包 → 采集并校验 BIP39 助记词 → 通过 onekey-hw CLI 对比多链硬件地址与本地 SDK 派生结果',
  category: 'wallet',
  interactive: true,
  run: runCreateWalletVerifySuite,
};
