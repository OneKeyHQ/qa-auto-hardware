import { pubkeySuite } from './pubkeySuite';
import { slip39AddressSuite } from './slip39AddressSuite';
import { slip39Suite } from './slip39Suite';
import { resolveSlip39SharesFromConfig } from '../datasets/datasetLoader';
import { validateSlip39Share } from '../validators/slip39Deriver';

import type { CaseResult, DeviceInfo, SuiteContext, TestSuiteDefinition } from '../types';

/** Official SLIP39 dataset ID -> default mnemonics.local.json keys */
const DATASET_TO_SLIP39_KEYS: Record<string, string[]> = {
  count20_one_normal: ['slip39_20_1'],
  count20_two_normal: ['slip39_20_2_share1', 'slip39_20_2_share2'],
  count20_three_normal: Array.from({ length: 16 }, (_, i) => `slip39_20_16_share${i + 1}`),
  count33_one_normal: ['slip39_33_1'],
  count33_two_normal: ['slip39_33_2_share1', 'slip39_33_2_share2'],
};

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

async function runImportSlip39VerifySuite(ctx: SuiteContext): Promise<CaseResult[]> {
  const { config, device, cli, copilot, log } = ctx;
  const results: CaseResult[] = [];
  const deviceTestSetId = resolveMcpDeviceTestSet(device.deviceType);

  // Resolve shares from --slip39-shares, --slip39-keys, or --dataset (default: count20_one_normal)
  const datasetId =
    config.dataset ||
    (!config.slip39Shares?.length && !config.slip39Keys?.length ? 'count20_one_normal' : undefined);
  const effectiveKeys =
    config.slip39Keys && config.slip39Keys.length > 0
      ? config.slip39Keys
      : datasetId && DATASET_TO_SLIP39_KEYS[datasetId]
      ? DATASET_TO_SLIP39_KEYS[datasetId]
      : undefined;

  const shares = resolveSlip39SharesFromConfig({
    slip39Shares: config.slip39Shares,
    slip39Keys: effectiveKeys,
    mnemonicsFile: config.mnemonicsFile,
  });

  if (shares.length === 0) {
    const reason =
      '未解析到待导入的 SLIP39 分片：请传入 --dataset count20_one_normal|count20_two_normal|count33_one_normal|count33_two_normal，或传入 --slip39-shares / --slip39-keys';
    log(`  [SKIP] ${reason}`);
    return [
      {
        id: 'import-slip39-verify:config',
        suite: 'import-slip39-verify',
        name: 'SLIP39 导入分片配置检查',
        method: 'importSlip39Verify',
        status: 'SKIP',
        durationMs: 0,
        reason,
      },
    ];
  }

  const wordCount = shares[0].split(/\s+/).length;
  const invalidIdx = shares.findIndex(s => !validateSlip39Share(s));
  if (invalidIdx >= 0) {
    return [
      {
        id: 'import-slip39-verify:validate-input',
        suite: 'import-slip39-verify',
        name: '待导入 SLIP39 分片 RS1024 预校验',
        method: 'slip39ValidateShare',
        status: 'FAIL',
        durationMs: 0,
        reason: `第 ${invalidIdx + 1} 份待导入 SLIP39 分片未通过 RS1024 校验`,
      },
    ];
  }

  if (config.dryRun) {
    return [
      {
        id: 'import-slip39-verify:wipe',
        suite: 'import-slip39-verify',
        name: '重置 / 清除已有钱包（若已初始化）',
        method: 'deviceWipe',
        status: 'SKIP',
        durationMs: 0,
        reason: '演练模式（dry-run）跳过硬件调用',
      },
      {
        id: 'import-slip39-verify:import',
        suite: 'import-slip39-verify',
        name: `闭环 OCR+机械臂导入 SLIP39 钱包（${shares.length} 份 × ${wordCount} 词${
          datasetId ? `，数据集 ${datasetId}` : ''
        }）`,
        method: `ocr:import-slip39-${wordCount}x${shares.length}`,
        status: 'SKIP',
        durationMs: 0,
        reason: '演练模式（dry-run）跳过硬件调用',
      },
      {
        id: 'import-slip39-verify:address-compare',
        suite: 'import-slip39-verify',
        name: '校验导入后硬件地址与 SDK 主密钥派生、备份重分片及官方数据集一致性',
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
        ? 'import-slip39-verify 需使用 --confirm auto-arm（连接 qa-auto-hardware MCP OCR 与机械臂）'
        : `自动导入 SLIP39 钱包流程目前支持 neo/pro2/pro（当前连接设备：${device.deviceType}）`;
    log(`  [SKIP] ${reason}`);
    return [
      {
        id: 'import-slip39-verify:prereq',
        suite: 'import-slip39-verify',
        name: '导入 SLIP39 钱包自动化前置条件检查',
        method: 'importSlip39Verify',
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
        id: 'import-slip39-verify:wipe',
        suite: 'import-slip39-verify',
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
        id: 'import-slip39-verify:wipe',
        suite: 'import-slip39-verify',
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
      id: 'import-slip39-verify:wipe',
      suite: 'import-slip39-verify',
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
      id: 'import-slip39-verify:wipe',
      suite: 'import-slip39-verify',
      name: '重置 / 清除已有钱包',
      method: 'deviceWipe',
      status: 'SKIP',
      durationMs: 0,
      reason: '设备已处于未初始化状态，跳过重置',
    });
  } else {
    results.push({
      id: 'import-slip39-verify:wipe',
      suite: 'import-slip39-verify',
      name: '重置 / 清除已有钱包',
      method: 'deviceWipe',
      status: 'FAIL',
      durationMs: 0,
      reason: '设备已初始化且指定了 --no-wipe，无法直接导入新钱包',
    });
    return results;
  }

  // Phase 2: Closed-loop OCR + Arm SLIP39 Import
  const importStart = Date.now();
  log(
    `  [阶段 2] 正在通过闭环 OCR+机械臂导入 SLIP39 钱包（${shares.length} 份 × ${wordCount} 词${
      datasetId ? `，数据集 ${datasetId}` : ''
    }）...`
  );
  const importRes = await copilot.importSlip39ClosedLoopOcr(shares);
  await copilot.parkArm();

  if (!importRes.success) {
    log(`  [FAIL] 阶段 2：闭环 OCR 导入 SLIP39 钱包失败：${importRes.message}`);
    results.push({
      id: 'import-slip39-verify:import',
      suite: 'import-slip39-verify',
      name: `闭环 OCR+机械臂导入 SLIP39 钱包（${shares.length} 份 × ${wordCount} 词）`,
      method: `ocr:import-slip39-${wordCount}x${shares.length}`,
      status: 'FAIL',
      durationMs: Date.now() - importStart,
      reason: importRes.message,
    });
    return results;
  }

  log(
    `  [PASS] 阶段 2：成功导入 ${importRes.sharesImported} 份 × ${wordCount} 词 SLIP39 钱包 (${Date.now() - importStart}ms)`
  );
  results.push({
    id: 'import-slip39-verify:import',
    suite: 'import-slip39-verify',
    name: `闭环 OCR+机械臂导入 SLIP39 钱包（${shares.length} 份 × ${wordCount} 词）`,
    method: `ocr:import-slip39-${wordCount}x${shares.length}`,
    status: 'PASS',
    durationMs: Date.now() - importStart,
    expected: `${shares.length} 份 × ${wordCount} 词导入成功`,
    actual: `${importRes.sharesImported} 份 × ${wordCount} 词导入完成${datasetId ? `（${datasetId}）` : ''}`,
  });

  // Phase 2.5: Ensure unlocked on Home screen
  log('  [阶段 2.5] 确认设备已解锁并停留在主页...');
  await copilot.ensureHomeScreen();

  // Phase 3: Re-probe USB state
  const reprobeStart = Date.now();
  log('  [阶段 3] 通过 onekey-hw search 回查导入后 SLIP39 钱包的 USB 状态...');
  const freshDevice = await waitForDeviceState(
    ctx,
    dev => dev.initialized === true,
    '已导入 SLIP39 钱包',
    45_000
  );

  if (!freshDevice) {
    results.push({
      id: 'import-slip39-verify:post-probe',
      suite: 'import-slip39-verify',
      name: '导入后设备状态回查（initialized=true）',
      method: 'searchDevices',
      status: 'FAIL',
      durationMs: Date.now() - reprobeStart,
      reason: '45 秒内设备未上报 initialized=true',
    });
    return results;
  }

  cli.setDefaultConnectTarget(freshDevice.connectId, freshDevice.deviceId);
  Object.assign(ctx.device, freshDevice);
  log(`  [PASS] 阶段 3：导入 SLIP39 钱包 USB 就绪 (deviceId=${freshDevice.deviceId})`);
  results.push({
    id: 'import-slip39-verify:post-probe',
    suite: 'import-slip39-verify',
    name: '导入后设备状态回查（initialized=true）',
    method: 'searchDevices',
    status: 'PASS',
    durationMs: Date.now() - reprobeStart,
    actual: `已初始化，deviceId=${freshDevice.deviceId}, unlocked=${freshDevice.unlocked}`,
  });

  // Phase 4A: Dynamic SDK SLIP39 Address Validation (Hardware A == Local SDK MS B == Backup Re-split C)
  log('  [阶段 4A] 执行 SDK 动态 SLIP39 多链地址校验（A=B=C）...');
  const dynamicCases = await slip39AddressSuite.run({
    ...ctx,
    device: freshDevice,
    config: {
      ...config,
      slip39Shares: shares,
      passphrase: '',
      useEmptyPassphrase: true,
    },
  });
  for (const c of dynamicCases) {
    results.push({
      ...c,
      id: c.id.replace(/^slip39-address:/, 'import-slip39-verify:sdk:'),
      suite: 'import-slip39-verify',
    });
  }

  // Phase 4B: If imported from a known official dataset, cross-verify against official slip39-datasets.json too!
  if (datasetId && DATASET_TO_SLIP39_KEYS[datasetId]) {
    log(`  [阶段 4B] 同步交叉校验官方 SLIP39 数据集 "${datasetId}"...`);
    const datasetCases = await slip39Suite.run({
      ...ctx,
      device: freshDevice,
      config: {
        ...config,
        dataset: datasetId,
        passphrase: '',
        useEmptyPassphrase: true,
      },
    });
    for (const c of datasetCases) {
      results.push({
        ...c,
        id: c.id.replace(/^slip39:/, 'import-slip39-verify:dataset:'),
        suite: 'import-slip39-verify',
        name: `[官方数据集] ${c.name}`,
      });
    }
  }

  // Phase 4C: SLIP39 Multi-Chain Public Key Verification (official SLIP39 pubkey dataset or dynamic SDK derivation)
  if (!config.skipPubkey) {
    const useStaticPubkey = Boolean(datasetId && DATASET_TO_SLIP39_KEYS[datasetId]);
    log(
      useStaticPubkey
        ? `  [阶段 4C] 同步校验官方 SLIP39 公钥数据集 "${datasetId}"...`
        : '  [阶段 4C] 执行 SLIP39 多链公钥动态 SDK 校验...'
    );
    const pubCases = await pubkeySuite.run({
      ...ctx,
      device: freshDevice,
      config: {
        ...config,
        dataset: useStaticPubkey ? datasetId : undefined,
        slip39Shares: shares,
        passphrase: '',
        useEmptyPassphrase: true,
      },
    });
    for (const c of pubCases) {
      results.push({
        ...c,
        id: c.id.replace(/^pubkey:/, 'import-slip39-verify:pubkey:'),
        suite: 'import-slip39-verify',
        name: `[公钥] ${c.name}`,
      });
    }
  }

  return results;
}

export const importSlip39VerifySuite: TestSuiteDefinition = {
  id: 'import-slip39-verify',
  title: '导入 SLIP39 钱包 + SDK 多链地址校验（A=B=C + 官方数据集）',
  description:
    '端到端全自动闭环：重置设备 → 机械臂 OCR 闭环导入 SLIP39 分片（支持 20/33 词、单分片/多分片）→ 逐词视觉确认 → 对比硬件地址与本地 SDK Master Secret 派生、备份重分片及官方数据集',
  category: 'wallet',
  interactive: true,
  run: runImportSlip39VerifySuite,
};
