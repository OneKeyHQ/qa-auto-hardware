import { createPassphraseSessionFromContext } from '../cli/passphraseSession';
import { loadPubkeyVariantDatasets, resolveMnemonicFromConfig } from '../datasets/datasetLoader';
import { evaluateCompatibility } from '../devices/compatibility';
import {
  deriveBtcPublicKey,
  deriveEvmPublicKey,
  mnemonicToSeed,
} from '../validators/mnemonicDeriver';

import type { CaseResult, SuiteContext, TestSuiteDefinition } from '../types';

const DYNAMIC_VARIANT_PUBKEY_CASES: Array<{
  id: string;
  method: 'btcGetPublicKey' | 'evmGetPublicKey';
  chain: string;
  path: string;
  params: Record<string, unknown>;
}> = [
  {
    id: 'btc-44-change-200',
    method: 'btcGetPublicKey',
    chain: 'btc',
    path: "m/44'/0'/0'/1/200",
    params: { path: "m/44'/0'/0'/1/200", coin: 'btc', showOnOneKey: false },
  },
  {
    id: 'btc-44-acc100-200',
    method: 'btcGetPublicKey',
    chain: 'btc',
    path: "m/44'/0'/100'/0/200",
    params: { path: "m/44'/0'/100'/0/200", coin: 'btc', showOnOneKey: false },
  },
  {
    id: 'btc-44-maxacc-change-200',
    method: 'btcGetPublicKey',
    chain: 'btc',
    path: "m/44'/0'/2147483647'/1/200",
    params: { path: "m/44'/0'/2147483647'/1/200", coin: 'btc', showOnOneKey: false },
  },
  {
    id: 'btc-49-acc100-change-200',
    method: 'btcGetPublicKey',
    chain: 'btc',
    path: "m/49'/0'/100'/1/200",
    params: { path: "m/49'/0'/100'/1/200", coin: 'btc', showOnOneKey: false },
  },
  {
    id: 'btc-84-maxacc-change-200',
    method: 'btcGetPublicKey',
    chain: 'btc',
    path: "m/84'/0'/2147483647'/1/200",
    params: { path: "m/84'/0'/2147483647'/1/200", coin: 'btc', showOnOneKey: false },
  },
  {
    id: 'btc-86-change-200',
    method: 'btcGetPublicKey',
    chain: 'btc',
    path: "m/86'/0'/0'/1/200",
    params: { path: "m/86'/0'/0'/1/200", coin: 'btc', showOnOneKey: false },
  },
  {
    id: 'evm-change-200',
    method: 'evmGetPublicKey',
    chain: 'evm',
    path: "m/44'/60'/0'/1/200",
    params: { path: "m/44'/60'/0'/1/200", showOnOneKey: false },
  },
  {
    id: 'evm-acc100-200',
    method: 'evmGetPublicKey',
    chain: 'evm',
    path: "m/44'/60'/100'/0/200",
    params: { path: "m/44'/60'/100'/0/200", showOnOneKey: false },
  },
  {
    id: 'evm-maxacc-change-200',
    method: 'evmGetPublicKey',
    chain: 'evm',
    path: "m/44'/60'/2147483647'/1/200",
    params: { path: "m/44'/60'/2147483647'/1/200", showOnOneKey: false },
  },
];

function stripHex(s: string): string {
  return s.trim().toLowerCase().replace(/^0x/, '');
}

async function runPubkeyVariantSuite(ctx: SuiteContext): Promise<CaseResult[]> {
  const { config, device, log } = ctx;
  const results: CaseResult[] = [];
  const datasets = loadPubkeyVariantDatasets();

  // Mode 1: Official pubkey-variant dataset (e.g. two-normal-24 / two-passphrase24-empty)
  const officialDs = config.dataset
    ? datasets.find(d => d.id === config.dataset || d.name === config.dataset)
    : undefined;

  if (officialDs) {
    log(`  批量变种公钥官方数据集：${officialDs.id}（${officialDs.entries.length} 组）`);
    if (config.dryRun) {
      for (const entry of officialDs.entries) {
        results.push({
          id: `pubkey-variant:${officialDs.id}:${entry.name}`,
          suite: 'pubkey-variant',
          name: `${entry.name}（${entry.bundle.length} 条变种路径）`,
          method: entry.method,
          status: 'SKIP',
          durationMs: 0,
          reason: '演练模式（dry-run）跳过硬件调用',
        });
      }
      return results;
    }

    const session = createPassphraseSessionFromContext(ctx);
    await session.connect();
    try {
      for (const entry of officialDs.entries) {
        const compat = evaluateCompatibility({
          deviceType: device.deviceType,
          protocol: device.protocol,
          method: entry.method,
          securityChecksDisabled: config.securityChecksDisabled,
        });
        if (!compat.supported) {
          results.push({
            id: `pubkey-variant:${officialDs.id}:${entry.name}`,
            suite: 'pubkey-variant',
            name: entry.name,
            method: entry.method,
            status: 'SKIP',
            durationMs: 0,
            reason: compat.reason,
          });
          continue;
        }

        const cleanBundle = entry.bundle.map(item => ({ ...item, showOnOneKey: false }));
        const started = Date.now();
        const res = await session.callMethod<Array<Record<string, any>>>(entry.method, {
          bundle: cleanBundle,
          useEmptyPassphrase: config.useEmptyPassphrase,
          ...(config.passphraseState ? { passphraseState: config.passphraseState } : {}),
        });

        if (!res.ok || !Array.isArray(res.payload)) {
          const status = res.errorCode === 415 ? 'SKIP' : 'FAIL';
          results.push({
            id: `pubkey-variant:${officialDs.id}:${entry.name}`,
            suite: 'pubkey-variant',
            name: entry.name,
            method: entry.method,
            status,
            durationMs: Date.now() - started,
            reason: res.error || '批量变种公钥返回为空',
          });
          continue;
        }

        for (let i = 0; i < cleanBundle.length; i += 1) {
          const pathVal = String((cleanBundle[i] as Record<string, any>).path || '');
          const expected = entry.expectedByPath[pathVal];
          if (!expected) continue;
          const actual = res.payload[i] || {};
          const actualXpub = String(actual.xpub || '');
          const actualPk = String(actual.publicKey || actual.node?.public_key || '');
          const expXpub = String(expected.xpub || '');
          const expPk = String(expected.publicKey || expected.node?.public_key || '');
          const xpubOk = !expXpub || actualXpub.toLowerCase() === expXpub.toLowerCase();
          const pkOk = !expPk || stripHex(actualPk) === stripHex(expPk);
          const ok = xpubOk && pkOk;
          log(
            `  [${ok ? 'PASS' : 'FAIL'}] ${entry.name} ${pathVal} -> ${
              ok ? actualXpub || actualPk : `实际=${actualXpub}/${actualPk} 预期=${expXpub}/${expPk}`
            }`
          );
          results.push({
            id: `pubkey-variant:${officialDs.id}:${entry.name}:${pathVal}`,
            suite: 'pubkey-variant',
            name: `${entry.name} ${pathVal}`,
            method: entry.method,
            path: pathVal,
            status: ok ? 'PASS' : 'FAIL',
            durationMs: Math.round((Date.now() - started) / cleanBundle.length),
            expected: expXpub || expPk,
            actual: actualXpub || actualPk,
            reason: ok ? undefined : '变种公钥或 xpub 不匹配',
          });
        }
      }
    } finally {
      await session.dispose();
    }
    return results;
  }

  // Mode 2: Dynamic variant pubkey derivation for any mnemonic / mnemonicKey
  const mnemonic = resolveMnemonicFromConfig({
    mnemonic: config.mnemonic,
    mnemonicKey: config.mnemonicKey || 'mnemonic_12_1',
    mnemonicsFile: config.mnemonicsFile,
  });
  if (!mnemonic) {
    throw new Error('pubkey-variant 需要传入官方 --dataset two-normal-24 或有效的 --mnemonic / --mnemonic-key');
  }

  log(
    `  批量变种公钥动态派生校验（共 ${DYNAMIC_VARIANT_PUBKEY_CASES.length} 条多账户/找零/边界路径）`
  );
  if (config.dryRun) {
    for (const item of DYNAMIC_VARIANT_PUBKEY_CASES) {
      results.push({
        id: `pubkey-variant:dynamic:${item.id}`,
        suite: 'pubkey-variant',
        name: `${item.method} ${item.path}`,
        method: item.method,
        chain: item.chain,
        path: item.path,
        status: 'SKIP',
        durationMs: 0,
        reason: '演练模式（dry-run）跳过硬件调用',
      });
    }
    return results;
  }

  const seed = mnemonicToSeed(mnemonic, config.passphrase || '');
  const session = createPassphraseSessionFromContext(ctx);
  await session.connect();
  try {
    for (const item of DYNAMIC_VARIANT_PUBKEY_CASES) {
      const expected =
        item.method === 'btcGetPublicKey'
          ? deriveBtcPublicKey(seed, item.path)
          : deriveEvmPublicKey(seed, item.path);

      const started = Date.now();
      const res = await session.callMethod<Record<string, any>>(item.method, {
        ...item.params,
        useEmptyPassphrase: config.useEmptyPassphrase,
        ...(config.passphraseState ? { passphraseState: config.passphraseState } : {}),
      });

      if (!res.ok || !res.payload) {
        const status = res.errorCode === 415 ? 'SKIP' : 'FAIL';
        log(`  [${status}] ${item.method} ${item.path} -> ${res.error}`);
        results.push({
          id: `pubkey-variant:dynamic:${item.id}`,
          suite: 'pubkey-variant',
          name: `${item.method} ${item.path}`,
          method: item.method,
          chain: item.chain,
          path: item.path,
          status,
          durationMs: Date.now() - started,
          expected: expected.xpub || expected.publicKey,
          reason: res.error || '变种公钥查询失败',
        });
        continue;
      }

      const actualXpub = String(res.payload.xpub || '');
      const actualPk = String(res.payload.publicKey || res.payload.node?.public_key || '');
      const xpubOk = !expected.xpub || actualXpub.toLowerCase() === expected.xpub.toLowerCase();
      const pkOk = !expected.publicKey || stripHex(actualPk) === stripHex(expected.publicKey);
      const ok = xpubOk && pkOk;
      log(
        `  [${ok ? 'PASS' : 'FAIL'}] ${item.method} ${item.path} -> ${
          ok
            ? `${actualXpub.slice(0, 24)}...`
            : `实际=${actualXpub}/${actualPk} 预期=${expected.xpub}/${expected.publicKey}`
        } (${res.durationMs}ms)`
      );
      results.push({
        id: `pubkey-variant:dynamic:${item.id}`,
        suite: 'pubkey-variant',
        name: `${item.method} ${item.path}`,
        method: item.method,
        chain: item.chain,
        path: item.path,
        status: ok ? 'PASS' : 'FAIL',
        durationMs: Date.now() - started,
        expected: expected.xpub || expected.publicKey,
        actual: actualXpub || actualPk,
        reason: ok ? undefined : '变种公钥或 xpub 与本地 SDK 派生不一致',
      });
    }
  } finally {
    await session.dispose();
  }

  return results;
}

export const pubkeyVariantSuite: TestSuiteDefinition = {
  id: 'pubkey-variant',
  title: '批量变种公钥校验（多账户 / 找零 / 边界索引）',
  description:
    '对应 expo-example/pubkeyTest/dataVariant：支持官方 two-normal-24 变种公钥数据集及任意助记词 BTC/EVM 深度找零与边界账户公钥派生比对',
  category: 'pubkey',
  interactive: false,
  run: runPubkeyVariantSuite,
};
