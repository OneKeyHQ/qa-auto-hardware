import { runDynamicCreatePassphraseVerification } from './passphraseVariantsSuite';
import { pubkeySuite } from './pubkeySuite';
import { slip39AddressSuite } from './slip39AddressSuite';
import { validateSlip39Share } from '../validators/slip39Deriver';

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

async function waitForDeviceState(
  ctx: SuiteContext,
  predicate: (dev: DeviceInfo) => boolean,
  label: string,
  timeoutMs = 60_000
): Promise<DeviceInfo | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (ctx.config.confirmMode === 'auto-arm') {
      await ctx.copilot.clickBoxByText(/^(重启|立即重启|重新启动|reboot|restart)$/i).catch(() => false);
    }
    const dev = await ctx.cli.probeDevice({ timeoutMs: 20_000 }).catch(() => null);
    if (dev && predicate(dev)) {
      ctx.log(
        `  [probe] ${label} 就绪：${dev.name} (initialized=${dev.initialized}, unlocked=${dev.unlocked}, deviceId=${dev.deviceId || '无'})`
      );
      return dev;
    }
    await sleep(2500);
  }
  return null;
}

async function runCreateSlip39VerifySuite(ctx: SuiteContext): Promise<CaseResult[]> {
  const { config, device, cli, copilot, log } = ctx;
  const results: CaseResult[] = [];
  const shareCount = Math.max(1, config.slip39ShareCount ?? 1);
  const threshold = Math.min(shareCount, Math.max(1, config.slip39Threshold ?? 1));
  const deviceTestSetId = resolveMcpDeviceTestSet(device.deviceType);

  if (config.dryRun) {
    return [
      {
        id: 'create-slip39-verify:wipe',
        suite: 'create-slip39-verify',
        name: '重置 / 清除已有钱包（若已初始化）',
        method: 'deviceWipe',
        status: 'SKIP',
        durationMs: 0,
        reason: '演练模式（dry-run）跳过硬件调用',
        command: 'mcp:execute-sequence:reset-wallet',
      },
      {
        id: 'create-slip39-verify:create',
        suite: 'create-slip39-verify',
        name: `创建 SLIP39 钱包（${threshold}-of-${shareCount}）并 OCR 采集校验分片`,
        method: `ocr:create-slip39-${threshold}of${shareCount}`,
        status: 'SKIP',
        durationMs: 0,
        reason: '演练模式（dry-run）跳过硬件调用',
      },
      {
        id: 'create-slip39-verify:address-compare',
        suite: 'create-slip39-verify',
        name: '校验 SLIP39 主密钥派生、备份重分片与硬件多链地址一致性（A=B=C）',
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
        ? 'create-slip39-verify 需使用 --confirm auto-arm（连接 qa-auto-hardware MCP OCR 与机械臂）'
        : `自动创建 SLIP39 钱包流程目前支持 neo/pro2/pro（当前连接设备：${device.deviceType}）`;
    log(`  [SKIP] ${reason}`);
    return [
      {
        id: 'create-slip39-verify:prereq',
        suite: 'create-slip39-verify',
        name: '创建 SLIP39 钱包自动化前置条件检查',
        method: 'createSlip39Verify',
        status: 'SKIP',
        durationMs: 0,
        reason,
      },
    ];
  }

  await copilot.parkArm();

  // Phase 1: Wipe / Reset device if already initialized
  let currentDevice: DeviceInfo = device;
  if (currentDevice.initialized && config.wipeBeforeCreate) {
    const wipeStart = Date.now();
    const wipeCmdLabel = `mcp:execute-sequence:reset-wallet (${deviceTestSetId})`;
    log(`  [阶段 1] 设备已初始化 — 解锁进入主页并执行 MCP reset-wallet（${deviceTestSetId}）...`);
    if (!currentDevice.unlocked) {
      log('  [阶段 1] 设备处于锁定/息屏态，先通过 USB get-address 唤醒并自动输入 PIN 解锁...');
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
        id: 'create-slip39-verify:wipe',
        suite: 'create-slip39-verify',
        name: '重置 / 清除已有钱包',
        method: 'deviceWipe',
        status: 'FAIL',
        durationMs: Date.now() - wipeStart,
        reason: `MCP reset-wallet 执行失败：${seqReset.message}`,
        command: wipeCmdLabel,
      });
      return results;
    }

    log('  [阶段 1] 等待设备重启并上报未初始化状态...');
    await sleep(3000);
    const wipedDevice = await waitForDeviceState(
      ctx,
      dev => !dev.initialized,
      '未初始化设备',
      60_000
    );

    if (!wipedDevice) {
      results.push({
        id: 'create-slip39-verify:wipe',
        suite: 'create-slip39-verify',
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
    await sleep(2500);
    await copilot.parkArm();
    log(`  [PASS] 阶段 1：设备已重置并重启至未初始化界面 (${Date.now() - wipeStart}ms)`);
    results.push({
      id: 'create-slip39-verify:wipe',
      suite: 'create-slip39-verify',
      name: '重置 / 清除已有钱包',
      method: 'deviceWipe',
      status: 'PASS',
      durationMs: Date.now() - wipeStart,
      actual: `已重置为未初始化状态（${currentDevice.name}）`,
      command: wipeCmdLabel,
    });
  } else if (!currentDevice.initialized) {
    log('  [阶段 1] 设备已处于未初始化状态，跳过重置。');
    results.push({
      id: 'create-slip39-verify:wipe',
      suite: 'create-slip39-verify',
      name: '重置 / 清除已有钱包',
      method: 'deviceWipe',
      status: 'SKIP',
      durationMs: 0,
      reason: '设备已处于未初始化状态，跳过重置',
    });
  } else {
    results.push({
      id: 'create-slip39-verify:wipe',
      suite: 'create-slip39-verify',
      name: '重置 / 清除已有钱包',
      method: 'deviceWipe',
      status: 'FAIL',
      durationMs: 0,
      reason: '设备已初始化且指定了 --no-wipe，无法直接创建新钱包',
    });
    return results;
  }

  // Phase 2: Create SLIP39 wallet via closed-loop OCR + Homography & capture RS1024-verified shares
  const createStart = Date.now();
  log(`  [阶段 2] 正在通过闭环 OCR+机械臂创建 SLIP39 钱包（${threshold}-of-${shareCount}）...`);
  const createRes = await copilot.createSlip39ClosedLoopOcr(shareCount, threshold);
  await copilot.parkArm();

  if (!createRes.success || createRes.shares.length < threshold) {
    log(`  [FAIL] 阶段 2：闭环 OCR 创建 SLIP39 钱包失败：${createRes.message}`);
    results.push({
      id: 'create-slip39-verify:create',
      suite: 'create-slip39-verify',
      name: `创建 SLIP39 钱包（${threshold}-of-${shareCount}）并 OCR 采集校验分片`,
      method: `ocr:create-slip39-${threshold}of${shareCount}`,
      status: 'FAIL',
      durationMs: Date.now() - createStart,
      reason: createRes.message,
    });
    return results;
  }

  const allValid = createRes.shares.every(s => validateSlip39Share(s));
  if (!allValid) {
    results.push({
      id: 'create-slip39-verify:create',
      suite: 'create-slip39-verify',
      name: `创建 SLIP39 钱包（${threshold}-of-${shareCount}）并 OCR 采集校验分片`,
      method: `ocr:create-slip39-${threshold}of${shareCount}`,
      status: 'FAIL',
      durationMs: Date.now() - createStart,
      actual: createRes.shares.join(' | '),
      reason: '采集到的 SLIP39 分片未全部通过 RS1024 校验',
    });
    return results;
  }

  log(
    `  [PASS] 阶段 2：成功创建 ${threshold}-of-${shareCount} SLIP39 钱包并通过 RS1024 校验 (${Date.now() - createStart}ms)`
  );
  results.push({
    id: 'create-slip39-verify:create',
    suite: 'create-slip39-verify',
    name: `创建 SLIP39 钱包（${threshold}-of-${shareCount}）并 OCR 采集校验分片`,
    method: `ocr:create-slip39-${threshold}of${shareCount}`,
    status: 'PASS',
    durationMs: Date.now() - createStart,
    expected: `${shareCount} 份有效 SLIP39（RS1024 校验通过）`,
    actual: createRes.shares.join(' | '),
  });

  // Phase 2.5: Ensure device is unlocked on Home screen
  log('  [阶段 2.5] 确认设备已解锁并停留在主页...');
  await copilot.ensureHomeScreen();

  // Phase 3: Re-probe USB state
  const reprobeStart = Date.now();
  log('  [阶段 3] 通过 onekey-hw search 回查新建 SLIP39 钱包的 USB 状态...');
  const freshDevice = await waitForDeviceState(
    ctx,
    dev => dev.initialized === true,
    '新建 SLIP39 钱包',
    45_000
  );

  if (!freshDevice) {
    results.push({
      id: 'create-slip39-verify:post-probe',
      suite: 'create-slip39-verify',
      name: '创建后设备状态回查（initialized=true）',
      method: 'searchDevices',
      status: 'FAIL',
      durationMs: Date.now() - reprobeStart,
      reason: '45 秒内设备未上报 initialized=true',
    });
    return results;
  }

  cli.setDefaultConnectTarget(freshDevice.connectId, freshDevice.deviceId);
  Object.assign(ctx.device, freshDevice);
  log(`  [PASS] 阶段 3：新建 SLIP39 钱包 USB 就绪 (deviceId=${freshDevice.deviceId})`);
  results.push({
    id: 'create-slip39-verify:post-probe',
    suite: 'create-slip39-verify',
    name: '创建后设备状态回查（initialized=true）',
    method: 'searchDevices',
    status: 'PASS',
    durationMs: Date.now() - reprobeStart,
    actual: `已初始化，deviceId=${freshDevice.deviceId}, unlocked=${freshDevice.unlocked}`,
  });

  // Phase 4: Run slip39AddressSuite (Hardware A == Local SDK Master Secret B == Backup Re-split C)
  log('  [阶段 4] 正在对比采集的 SLIP39 分片本地派生、备份重分片与硬件多链地址（A=B=C）...');
  const addrCases = await slip39AddressSuite.run({
    ...ctx,
    device: freshDevice,
    config: {
      ...config,
      slip39Shares: createRes.shares,
      passphrase: '',
      useEmptyPassphrase: true,
    },
  });

  for (const c of addrCases) {
    results.push({
      ...c,
      id: c.id.replace(/^slip39-address:/, 'create-slip39-verify:addr:'),
      suite: 'create-slip39-verify',
    });
  }

  // Phase 5: Dynamic SDK Multi-Chain Public Key Validation for SLIP39
  if (!config.skipPubkey) {
    log('  [阶段 5] 执行 SLIP39 多链公钥动态 SDK 校验...');
    const pubCases = await pubkeySuite.run({
      ...ctx,
      device: freshDevice,
      config: {
        ...config,
        dataset: undefined,
        slip39Shares: createRes.shares,
        passphrase: '',
        useEmptyPassphrase: true,
      },
    });
    for (const c of pubCases) {
      results.push({
        ...c,
        id: c.id.replace(/^pubkey:/, 'create-slip39-verify:pubkey:'),
        suite: 'create-slip39-verify',
        name: `[公钥] ${c.name}`,
      });
    }
  }

  // Phase 6: Dynamic Passphrase Verification for newly created SLIP39 wallet (passphrase_empty + passphrase_2="onekey")
  if (config.verifyCreatePassphrase) {
    log('  [阶段 6] 执行新建 SLIP39 钱包动态 Passphrase 变体校验（empty / "onekey"）...');
    const ppCases = await runDynamicCreatePassphraseVerification(
      { ...ctx, device: freshDevice },
      {
        suiteId: 'create-slip39-verify',
        kind: 'slip39',
        slip39Shares: createRes.shares,
      }
    );
    results.push(...ppCases);
  }

  return results;
}

export const createSlip39VerifySuite: TestSuiteDefinition = {
  id: 'create-slip39-verify',
  title: '创建 SLIP39 钱包 + 分片采集 + SDK 多链地址校验（A=B=C）',
  description:
    '端到端全自动闭环：重置设备 → 机械臂 OCR 闭环创建 SLIP39 钱包（1-of-1 或 M-of-N）→ 采集并 RS1024 校验全部 20 词分片 → 对比多链硬件地址、本地 SDK Master Secret 派生及备份重分片结果',
  category: 'wallet',
  interactive: true,
  run: runCreateSlip39VerifySuite,
};
