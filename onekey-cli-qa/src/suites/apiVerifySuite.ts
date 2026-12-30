import { chainMethodsSuite } from './chainMethodsSuite';
import { importWalletVerifySuite } from './importWalletVerifySuite';
import { pubkeySuite } from './pubkeySuite';
import { securityCheckSuite } from './securityCheckSuite';
import { resolveMnemonicFromConfig } from '../datasets/datasetLoader';
import { deriveEvmAddress, mnemonicToSeed } from '../validators/mnemonicDeriver';

import type { CaseResult, SuiteContext, TestSuiteDefinition } from '../types';

const API_MNEMONIC_KEY = 'mnemonic_12_api';
const API_DATASET_ID = 'api-normal-12';
const EVM_PROBE_PATH = "m/44'/60'/0'/0/0";

async function runApiVerifySuite(ctx: SuiteContext): Promise<CaseResult[]> {
  const { config, device, cli, copilot, log } = ctx;
  const results: CaseResult[] = [];

  const mnemonic = resolveMnemonicFromConfig({
    mnemonic: config.mnemonic,
    mnemonicKey: config.mnemonicKey || API_MNEMONIC_KEY,
    mnemonicsFile: config.mnemonicsFile,
  });

  if (!mnemonic) {
    const reason = `未在 mnemonics.local.json 中找到 API 专属助记词 "${API_MNEMONIC_KEY}"，请先配置或通过 --mnemonic 传入`;
    log(`  [SKIP] ${reason}`);
    return [
      {
        id: 'api-verify:config',
        suite: 'api-verify',
        name: 'API 专属助记词配置检查',
        method: 'apiVerify',
        status: 'SKIP',
        durationMs: 0,
        reason,
      },
    ];
  }

  const expectedEvm = deriveEvmAddress(mnemonicToSeed(mnemonic, ''), EVM_PROBE_PATH);

  if (config.dryRun) {
    const chainCases = await chainMethodsSuite.run(ctx);
    const secCases = await securityCheckSuite.run(ctx);
    return [
      {
        id: 'api-verify:prepare-wallet',
        suite: 'api-verify',
        name: `准备 API 专属钱包（${API_DATASET_ID}，预期 EVM=${expectedEvm}）`,
        method: 'importWalletVerify',
        status: 'SKIP',
        durationMs: 0,
        reason: '演练模式（dry-run）跳过硬件钱包准备',
      },
      ...chainCases.map(c => ({
        ...c,
        id: c.id.replace(/^chain-methods:/, 'api-verify:chain:'),
        suite: 'api-verify',
        name: `[链方法] ${c.name}`,
      })),
      ...secCases.map(c => ({
        ...c,
        id: c.id.replace(/^security-check:/, 'api-verify:security:'),
        suite: 'api-verify',
        name: `[盲签安全检查] ${c.name}`,
      })),
    ];
  }

  // =========================================================================
  // Phase 1: Ensure device holds the dedicated api-normal-12 wallet
  // =========================================================================
  const prepStart = Date.now();
  let walletReady = false;

  if (device.initialized) {
    if (config.confirmMode === 'auto-arm') {
      await copilot.ensureHomeScreen();
    }
    const probeRes = await cli.getAddress(
      { chain: 'evm', path: EVM_PROBE_PATH, showOnDevice: false },
      { useEmptyPassphrase: true, passphraseState: undefined, timeoutMs: 45_000 }
    );
    const actualEvm = String(probeRes.data?.payload?.address || '');
    if (probeRes.ok && actualEvm.toLowerCase() === expectedEvm.toLowerCase()) {
      walletReady = true;
      log(`  [PASS] 阶段 1：当前设备已加载 API 专属助记词（${API_DATASET_ID}，EVM=${actualEvm}），复用现有钱包`);
      results.push({
        id: 'api-verify:prepare-wallet',
        suite: 'api-verify',
        name: `校验 / 准备 API 专属助记词（${API_DATASET_ID}）`,
        method: 'evmGetAddress',
        chain: 'evm',
        path: EVM_PROBE_PATH,
        status: 'PASS',
        durationMs: Date.now() - prepStart,
        expected: expectedEvm,
        actual: actualEvm,
      });
    } else {
      log(
        `  [阶段 1] 当前设备 EVM=${actualEvm || '(查询失败)'}，与 ${API_DATASET_ID} (${expectedEvm}) 不一致，自动导入专属助记词...`
      );
    }
  }

  if (!walletReady) {
    if (config.reuseWallet) {
      results.push({
        id: 'api-verify:prepare-wallet',
        suite: 'api-verify',
        name: `校验 / 准备 API 专属助记词（${API_DATASET_ID}）`,
        method: 'importWalletVerify',
        status: 'FAIL',
        durationMs: Date.now() - prepStart,
        expected: expectedEvm,
        reason: '指定了 --reuse-wallet，但当前设备并非 api-normal-12 专属钱包',
      });
      return results;
    }

    log(`  [阶段 1] 通过机械臂 OCR 闭环自动导入 API 专属助记词（${API_DATASET_ID}，12 词）...`);
    const importCases = await importWalletVerifySuite.run({
      ...ctx,
      config: {
        ...config,
        dataset: API_DATASET_ID,
        mnemonic,
        mnemonicKey: API_MNEMONIC_KEY,
        wordCount: 12,
        wipeBeforeCreate: true,
        skipPubkey: false,
        useEmptyPassphrase: true,
        passphrase: '',
        passphraseState: undefined,
      },
    });

    for (const c of importCases) {
      results.push({
        ...c,
        id: c.id.replace(/^import-wallet-verify:/, 'api-verify:import:'),
        suite: 'api-verify',
        name: `[导入 ${API_DATASET_ID}] ${c.name}`,
      });
    }

    const importFailed = importCases.some(c => c.status === 'FAIL');
    if (importFailed) {
      log('  [FAIL] 阶段 1：导入 API 专属助记词失败，终止后续链方法与盲签测试');
      return results;
    }
  } else if (!config.skipPubkey) {
    // Even when reusing an existing api-normal-12 wallet, run dynamic pubkey probe if requested
    log(`  [阶段 1B] 执行 ${API_DATASET_ID} 动态多链公钥校验...`);
    const pubCases = await pubkeySuite.run({
      ...ctx,
      config: {
        ...config,
        dataset: undefined,
        mnemonic,
        passphrase: '',
        useEmptyPassphrase: true,
      },
    });
    for (const c of pubCases) {
      results.push({
        ...c,
        id: c.id.replace(/^pubkey:/, 'api-verify:pubkey:'),
        suite: 'api-verify',
        name: `[公钥] ${c.name}`,
      });
    }
  }

  // =========================================================================
  // Phase 2: Chain Methods Batch Suite (BTC / ETH / ADA / SOL / DOT — 56 cases)
  // =========================================================================
  log('  [阶段 2] 执行链方法批量测试（chain-methods：BTC / ETH / ADA / SOL / DOT）...');
  const chainCases = await chainMethodsSuite.run({
    ...ctx,
    config: {
      ...config,
      useEmptyPassphrase: true,
      passphraseState: undefined,
    },
  });
  for (const c of chainCases) {
    results.push({
      ...c,
      id: c.id.replace(/^chain-methods:/, 'api-verify:chain:'),
      suite: 'api-verify',
      name: `[链方法] ${c.name}`,
    });
  }

  // =========================================================================
  // Phase 3: Blind Signature Security Check Matrix (34 methods)
  // =========================================================================
  log('  [阶段 3] 执行盲签安全检查矩阵（security-check：原生 coinType 放行 + 异常 coinType 拦截）...');
  const secCases = await securityCheckSuite.run({
    ...ctx,
    config: {
      ...config,
      useEmptyPassphrase: true,
      passphraseState: undefined,
    },
  });
  for (const c of secCases) {
    results.push({
      ...c,
      id: c.id.replace(/^security-check:/, 'api-verify:security:'),
      suite: 'api-verify',
      name: `[盲签安全检查] ${c.name}`,
    });
  }

  return results;
}

export const apiVerifySuite: TestSuiteDefinition = {
  id: 'api-verify',
  title: 'API 专属独立闭环（导入 api-normal-12 + 链方法批量测试 + 盲签安全检查）',
  description:
    '对应 expo-example/automation-test 独立模块（bip39_import_12_api）：自动准备/复用专属助记词 api-normal-12 → 机械臂 OCR 闭环确认 → 全量执行 chain-methods（5 链 56 用例）与 security-check（34 方法盲签安全矩阵）',
  category: 'signing',
  interactive: true,
  run: runApiVerifySuite,
};
