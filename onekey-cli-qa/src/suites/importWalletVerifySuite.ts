import { validateMnemonic } from '@scure/bip39';
import { wordlist as englishWordlist } from '@scure/bip39/wordlists/english';

import { addressBatchSuite } from './addressDatasetSuite';
import { mnemonicAddressSuite } from './mnemonicAddressSuite';
import { pubkeySuite } from './pubkeySuite';
import { resolveMnemonicFromConfig } from '../datasets/datasetLoader';

import type { CaseResult, DeviceInfo, SuiteContext, TestSuiteDefinition } from '../types';

/** Official BIP39 dataset ID -> default mnemonics.local.json key */
const DATASET_TO_BIP39_KEY: Record<string, string> = {
  'one-normal-12': 'mnemonic_12_1',
  'two-normal-12': 'mnemonic_12_2',
  'three-normal-12': 'mnemonic_12_3',
  'api-normal-12': 'mnemonic_12_api',
  'one-normal-18': 'mnemonic_18_1',
  'two-normal-18': 'mnemonic_18_2',
  'three-normal-18': 'mnemonic_18_3',
  'one-normal-24': 'mnemonic_24_1',
  'two-normal-24': 'mnemonic_24_2',
  'three-normal-24': 'mnemonic_24_3',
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

async function runImportWalletVerifySuite(ctx: SuiteContext): Promise<CaseResult[]> {
  const { config, device, cli, copilot, log } = ctx;
  const results: CaseResult[] = [];
  const deviceTestSetId = resolveMcpDeviceTestSet(device.deviceType);

  const defaultDatasetByWordCount =
    config.wordCount === 18
      ? 'one-normal-18'
      : config.wordCount === 24
      ? 'one-normal-24'
      : 'one-normal-12';
  const datasetId =
    config.dataset || (!config.mnemonic && !config.mnemonicKey ? defaultDatasetByWordCount : undefined);
  const effectiveKey =
    config.mnemonicKey || (datasetId && DATASET_TO_BIP39_KEY[datasetId] ? DATASET_TO_BIP39_KEY[datasetId] : undefined);

  const mnemonic = resolveMnemonicFromConfig({
    mnemonic: config.mnemonic,
    mnemonicKey: effectiveKey,
    mnemonicsFile: config.mnemonicsFile,
  });

  if (!mnemonic) {
    const reason =
      '未解析到待导入的 BIP39 助记词：请传入 --dataset one-normal-12|one-normal-18|one-normal-24，或传入 --mnemonic / --mnemonic-key';
    log(`  [SKIP] ${reason}`);
    return [
      {
        id: 'import-wallet-verify:config',
        suite: 'import-wallet-verify',
        name: 'BIP39 导入助记词配置检查',
        method: 'importWalletVerify',
        status: 'SKIP',
        durationMs: 0,
        reason,
      },
    ];
  }

  const words = mnemonic.trim().toLowerCase().split(/\s+/);
  const wordCount = words.length;
  if (!validateMnemonic(words.join(' '), englishWordlist)) {
    return [
      {
        id: 'import-wallet-verify:validate-input',
        suite: 'import-wallet-verify',
        name: '待导入 BIP39 助记词校验和预检',
        method: 'bip39Validate',
        status: 'FAIL',
        durationMs: 0,
        reason: `待导入助记词（${wordCount} 词）未通过 BIP39 校验和验证`,
      },
    ];
  }

  if (config.dryRun) {
    return [
      {
        id: 'import-wallet-verify:wipe',
        suite: 'import-wallet-verify',
        name: '重置 / 清除已有钱包（若已初始化）',
        method: 'deviceWipe',
        status: 'SKIP',
        durationMs: 0,
        reason: '演练模式（dry-run）跳过硬件调用',
      },
      {
        id: 'import-wallet-verify:import',
        suite: 'import-wallet-verify',
        name: `闭环 OCR+机械臂导入 BIP39 钱包（${wordCount} 词${datasetId ? `，数据集 ${datasetId}` : ''}）`,
        method: `ocr:import-bip39-${wordCount}`,
        status: 'SKIP',
        durationMs: 0,
        reason: '演练模式（dry-run）跳过硬件调用',
      },
      {
        id: 'import-wallet-verify:address-compare',
        suite: 'import-wallet-verify',
        name: '校验导入后硬件多链地址与本地 SDK 派生及官方数据集一致性',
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
        ? 'import-wallet-verify 需使用 --confirm auto-arm（连接 qa-auto-hardware MCP OCR 与机械臂）'
        : `自动导入 BIP39 钱包流程目前支持 neo/pro2/pro（当前连接设备：${device.deviceType}）`;
    log(`  [SKIP] ${reason}`);
    return [
      {
        id: 'import-wallet-verify:prereq',
        suite: 'import-wallet-verify',
        name: '导入 BIP39 钱包自动化前置条件检查',
        method: 'importWalletVerify',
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
        id: 'import-wallet-verify:wipe',
        suite: 'import-wallet-verify',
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
        id: 'import-wallet-verify:wipe',
        suite: 'import-wallet-verify',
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
      id: 'import-wallet-verify:wipe',
      suite: 'import-wallet-verify',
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
      id: 'import-wallet-verify:wipe',
      suite: 'import-wallet-verify',
      name: '重置 / 清除已有钱包',
      method: 'deviceWipe',
      status: 'SKIP',
      durationMs: 0,
      reason: '设备已处于未初始化状态，跳过重置',
    });
  } else {
    results.push({
      id: 'import-wallet-verify:wipe',
      suite: 'import-wallet-verify',
      name: '重置 / 清除已有钱包',
      method: 'deviceWipe',
      status: 'FAIL',
      durationMs: 0,
      reason: '设备已初始化且指定了 --no-wipe，无法直接导入新钱包',
    });
    return results;
  }

  // Phase 2: Closed-loop OCR + Arm BIP39 Import
  const importStart = Date.now();
  log(
    `  [阶段 2] 正在通过闭环 OCR+机械臂导入 BIP39 钱包（${wordCount} 词${
      datasetId ? `，数据集 ${datasetId}` : ''
    }）...`
  );
  const importRes = await copilot.importBip39ClosedLoopOcr(words.join(' '));
  await copilot.parkArm();

  if (!importRes.success) {
    log(`  [FAIL] 阶段 2：闭环 OCR 导入 BIP39 钱包失败：${importRes.message}`);
    results.push({
      id: 'import-wallet-verify:import',
      suite: 'import-wallet-verify',
      name: `闭环 OCR+机械臂导入 BIP39 钱包（${wordCount} 词）`,
      method: `ocr:import-bip39-${wordCount}`,
      status: 'FAIL',
      durationMs: Date.now() - importStart,
      reason: importRes.message,
    });
    return results;
  }

  log(`  [PASS] 阶段 2：成功导入 ${wordCount} 词 BIP39 钱包 (${Date.now() - importStart}ms)`);
  results.push({
    id: 'import-wallet-verify:import',
    suite: 'import-wallet-verify',
    name: `闭环 OCR+机械臂导入 BIP39 钱包（${wordCount} 词）`,
    method: `ocr:import-bip39-${wordCount}`,
    status: 'PASS',
    durationMs: Date.now() - importStart,
    expected: `${wordCount} 词 BIP39 导入成功`,
    actual: `${wordCount} 词导入完成${datasetId ? `（${datasetId}）` : ''}`,
  });

  // Phase 2.5: Ensure unlocked on Home screen
  log('  [阶段 2.5] 确认设备已解锁并停留在主页...');
  await copilot.ensureHomeScreen();

  // Phase 3: Re-probe USB state
  const reprobeStart = Date.now();
  log('  [阶段 3] 通过 onekey-hw search 回查导入后 BIP39 钱包的 USB 状态...');
  const freshDevice = await waitForDeviceState(
    ctx,
    dev => dev.initialized === true,
    '已导入 BIP39 钱包',
    45_000
  );

  if (!freshDevice) {
    results.push({
      id: 'import-wallet-verify:post-probe',
      suite: 'import-wallet-verify',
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
  log(`  [PASS] 阶段 3：导入 BIP39 钱包 USB 就绪 (deviceId=${freshDevice.deviceId})`);
  results.push({
    id: 'import-wallet-verify:post-probe',
    suite: 'import-wallet-verify',
    name: '导入后设备状态回查（initialized=true）',
    method: 'searchDevices',
    status: 'PASS',
    durationMs: Date.now() - reprobeStart,
    actual: `已初始化，deviceId=${freshDevice.deviceId}, unlocked=${freshDevice.unlocked}`,
  });

  // Phase 4A: SDK Local Derivation vs Hardware Multi-Chain Address Validation
  log('  [阶段 4A] 执行 SDK 本地派生多链地址校验...');
  const dynamicCases = await mnemonicAddressSuite.run({
    ...ctx,
    device: freshDevice,
    config: {
      ...config,
      mnemonic: words.join(' '),
      passphrase: '',
      useEmptyPassphrase: true,
    },
  });
  for (const c of dynamicCases) {
    results.push({
      ...c,
      id: c.id.replace(/^mnemonic-address:/, 'import-wallet-verify:sdk:'),
      suite: 'import-wallet-verify',
    });
  }

  // Phase 4B: If imported from a known official BIP39 dataset, cross-verify against official address-datasets.json!
  if (datasetId && DATASET_TO_BIP39_KEY[datasetId] && datasetId !== 'api-normal-12') {
    log(`  [阶段 4B] 同步交叉校验官方 BIP39 地址数据集 "${datasetId}"...`);
    const datasetCases = await addressBatchSuite.run({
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
        id: c.id.replace(/^address-batch:/, 'import-wallet-verify:dataset:'),
        suite: 'import-wallet-verify',
        name: `[官方数据集] ${c.name}`,
      });
    }
  }

  // Phase 4C: Multi-Chain Public Key Verification (official BIP39 pubkey dataset or dynamic SDK derivation)
  if (!config.skipPubkey) {
    const useStaticPubkey = Boolean(
      datasetId && DATASET_TO_BIP39_KEY[datasetId] && datasetId !== 'api-normal-12'
    );
    log(
      useStaticPubkey
        ? `  [阶段 4C] 同步校验官方 BIP39 公钥数据集 "${datasetId}"...`
        : '  [阶段 4C] 执行多链公钥动态 SDK 校验...'
    );
    const pubCases = await pubkeySuite.run({
      ...ctx,
      device: freshDevice,
      config: {
        ...config,
        dataset: useStaticPubkey ? datasetId : undefined,
        mnemonic: words.join(' '),
        passphrase: '',
        useEmptyPassphrase: true,
      },
    });
    for (const c of pubCases) {
      results.push({
        ...c,
        id: c.id.replace(/^pubkey:/, 'import-wallet-verify:pubkey:'),
        suite: 'import-wallet-verify',
        name: `[公钥] ${c.name}`,
      });
    }
  }

  return results;
}

export const importWalletVerifySuite: TestSuiteDefinition = {
  id: 'import-wallet-verify',
  title: '导入 BIP39 钱包 + SDK 多链地址校验（12/18/24 词 + 官方数据集）',
  description:
    '端到端全自动闭环：重置设备 → 机械臂 OCR 闭环导入 BIP39 助记词（支持 12/18/24 词）→ 逐词视觉确认 → 对比硬件地址与本地 SDK 派生及官方 BIP39 数据集',
  category: 'wallet',
  interactive: true,
  run: runImportWalletVerifySuite,
};
