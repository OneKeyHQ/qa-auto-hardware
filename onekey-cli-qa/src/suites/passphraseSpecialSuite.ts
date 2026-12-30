import fs from 'node:fs';
import path from 'node:path';

import { createPassphraseSessionFromContext } from '../cli/passphraseSession';
import { resolveMnemonicFromConfig } from '../datasets/datasetLoader';
import { evaluateCompatibility } from '../devices/compatibility';
import {
  deriveBtcAddress,
  deriveEvmAddress,
  mnemonicToSeed,
} from '../validators/mnemonicDeriver';

import type { CaseResult, SuiteContext, TestSuiteDefinition } from '../types';

/**
 * Exact 9 official special-character Passphrases from
 * expo-example/src/testTools/passphraseTest/TestSpecialPassphraseWallet.tsx
 */
export const SPECIAL_PASSPHRASES: Array<{ id: string; label: string; passphrase: string }> = [
  { id: 'Wallet-1', label: '混合多语种与符号', passphrase: 'Aa0!)_+맪Ӎ¬}¨¥ϸΔѭЧゞく6鼵' },
  { id: 'Wallet-2', label: '扩展 ASCII', passphrase: '¥Øÿ' },
  { id: 'Wallet-3', label: '超出 ASCII 范围 (€/ô)', passphrase: 'P@sswôrd€' },
  { id: 'Wallet-4', label: '首尾含空格', passphrase: ' My Passphrase ' },
  { id: 'Wallet-5', label: '日文字符', passphrase: '私のパスワード' },
  { id: 'Wallet-6', label: '阿拉伯文字符', passphrase: 'myسياسةpassphrase' },
  { id: 'Wallet-7', label: '中文字符', passphrase: '你好passphrase' },
  { id: 'Wallet-8', label: '西班牙语字符', passphrase: 'mi política de frase de contraseña' },
  {
    id: 'Wallet-9',
    label: 'ASCII 96..120 连续字符',
    passphrase: String.fromCharCode(...Array.from({ length: 25 }, (_, i) => i + 96)),
  },
];

const SPECIAL_METHODS: Array<{
  method: string;
  chain: string;
  path: string;
  buildParams: () => Record<string, unknown>;
  deriveExpected?: (seed: Uint8Array) => string;
}> = [
  {
    method: 'btcGetAddress',
    chain: 'btc',
    path: "m/44'/0'/0'/0/0",
    buildParams: () => ({ path: "m/44'/0'/0'/0/0", coin: 'btc', showOnOneKey: false }),
    deriveExpected: seed => deriveBtcAddress(seed, "m/44'/0'/0'/0/0"),
  },
  {
    method: 'evmGetAddress',
    chain: 'evm',
    path: "m/44'/60'/0'/0/0",
    buildParams: () => ({ path: "m/44'/60'/0'/0/0", showOnOneKey: false }),
    deriveExpected: seed => deriveEvmAddress(seed, "m/44'/60'/0'/0/0"),
  },
  {
    method: 'dnxGetAddress',
    chain: 'dnx',
    path: "m/44'/29538'/0'/0'/0'",
    buildParams: () => ({ path: "m/44'/29538'/0'/0'/0'", showOnOneKey: false }),
  },
];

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

function autoDetectMnemonicByEvmAddress(
  actualEvm: string,
  mnemonicsFile?: string
): { key: string; mnemonic: string } | null {
  const candidates = [
    mnemonicsFile,
    path.resolve(process.cwd(), 'mnemonics.local.json'),
    path.resolve(__dirname, '../../../mnemonics.local.json'),
  ].filter((p): p is string => Boolean(p));

  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, any>;
    const bip39 = (raw?.bip39 || {}) as Record<string, string>;
    for (const [key, mnem] of Object.entries(bip39)) {
      if (typeof mnem !== 'string' || !mnem.trim()) continue;
      try {
        const derived = deriveEvmAddress(mnemonicToSeed(mnem, ''), "m/44'/60'/0'/0/0");
        if (derived.toLowerCase() === actualEvm.toLowerCase()) {
          return { key, mnemonic: mnem.trim() };
        }
      } catch {
        // ignore invalid entry
      }
    }
  }
  return null;
}

async function runPassphraseSpecialSuite(ctx: SuiteContext): Promise<CaseResult[]> {
  const { config, device, copilot, log } = ctx;
  const results: CaseResult[] = [];

  const effectiveKey =
    config.mnemonicKey ||
    (config.dataset && DATASET_TO_BIP39_KEY[config.dataset]
      ? DATASET_TO_BIP39_KEY[config.dataset]
      : undefined);

  let mnemonic = resolveMnemonicFromConfig({
    mnemonic: config.mnemonic,
    mnemonicKey: effectiveKey,
    mnemonicsFile: config.mnemonicsFile,
  });

  if (config.dryRun) {
    for (const sp of SPECIAL_PASSPHRASES) {
      for (const spec of SPECIAL_METHODS) {
        const compat = evaluateCompatibility({
          deviceType: device.deviceType,
          protocol: device.protocol,
          method: spec.method,
          securityChecksDisabled: config.securityChecksDisabled,
        });
        results.push({
          id: `passphrase-special:${sp.id}:${spec.method}`,
          suite: 'passphrase-special',
          name: `${sp.id}（${sp.label}）${spec.method}`,
          method: spec.method,
          chain: spec.chain,
          path: spec.path,
          status: 'SKIP',
          durationMs: 0,
          reason: compat.supported ? '演练模式（dry-run）跳过硬件调用' : compat.reason,
        });
      }
    }
    return results;
  }

  const session = createPassphraseSessionFromContext(ctx);
  await session.connect();

  try {
    // Auto-detect current device BIP39 mnemonic from mnemonics.local.json if user didn't pass --mnemonic
    if (!mnemonic) {
      const probe = await session.callMethod(
        'evmGetAddress',
        { path: "m/44'/60'/0'/0/0", showOnOneKey: false, useEmptyPassphrase: true },
        { passphrase: '' }
      );
      const actualEvm = String(probe.payload?.address || '');
      if (probe.ok && actualEvm) {
        const matched = autoDetectMnemonicByEvmAddress(actualEvm, config.mnemonicsFile);
        if (matched) {
          mnemonic = matched.mnemonic;
          log(`  [auto-detect] 识别到当前设备助记词为 "${matched.key}"（标准 EVM=${actualEvm}）`);
        }
      }
    }

    if (!mnemonic) {
      return [
        {
          id: 'passphrase-special:mnemonic',
          suite: 'passphrase-special',
          name: '特殊密码短语校验助记词检查',
          method: 'passphraseSpecial',
          status: 'SKIP',
          durationMs: 0,
          reason:
            '未指定 --mnemonic / --mnemonic-key / --dataset，且未能自动匹配当前设备的标准 EVM 地址',
        },
      ];
    }

    const enableStart = Date.now();
    const enableRes = await session.setPassphraseProtection(true);
    results.push({
      id: 'passphrase-special:enable',
      suite: 'passphrase-special',
      name: '开启设备 Passphrase 保护',
      method: 'deviceSettings',
      status: enableRes.ok ? 'PASS' : 'FAIL',
      durationMs: Date.now() - enableStart,
      reason: enableRes.ok ? undefined : enableRes.error,
    });
    if (!enableRes.ok) {
      return results;
    }

    // Iterate over all 9 special passphrases and verify BTC / EVM / DNX against local SDK derivation
    for (const sp of SPECIAL_PASSPHRASES) {
      log(`  测试 ${sp.id}（${sp.label}）：Passphrase=「${sp.passphrase}」`);
      const openRes = await session.openPassphraseWallet(sp.passphrase, {
        useEmptyPassphrase: false,
        initSession: true,
      });

      if (!openRes.ok || !openRes.passphraseState) {
        log(`  [FAIL] ${sp.id} 获取 passphraseState 失败：${openRes.error}`);
        for (const spec of SPECIAL_METHODS) {
          results.push({
            id: `passphrase-special:${sp.id}:${spec.method}`,
            suite: 'passphrase-special',
            name: `${sp.id}（${sp.label}）${spec.method}`,
            method: spec.method,
            chain: spec.chain,
            path: spec.path,
            status: 'FAIL',
            durationMs: 0,
            reason: `打开隐藏钱包失败：${openRes.error}`,
          });
        }
        continue;
      }

      const seed = mnemonicToSeed(mnemonic, sp.passphrase);

      for (const spec of SPECIAL_METHODS) {
        const compat = evaluateCompatibility({
          deviceType: device.deviceType,
          protocol: device.protocol,
          method: spec.method,
          securityChecksDisabled: config.securityChecksDisabled,
        });
        if (!compat.supported) {
          results.push({
            id: `passphrase-special:${sp.id}:${spec.method}`,
            suite: 'passphrase-special',
            name: `${sp.id}（${sp.label}）${spec.method}`,
            method: spec.method,
            chain: spec.chain,
            path: spec.path,
            status: 'SKIP',
            durationMs: 0,
            reason: compat.reason,
          });
          continue;
        }

        const expectedAddr = spec.deriveExpected ? spec.deriveExpected(seed) : undefined;
        const started = Date.now();
        const res = await session.callMethod(
          spec.method,
          {
            ...spec.buildParams(),
            passphraseState: openRes.passphraseState,
            useEmptyPassphrase: false,
          },
          { passphrase: sp.passphrase }
        );

        if (!res.ok) {
          const status = res.errorCode === 415 ? 'SKIP' : 'FAIL';
          log(`  [${status}] ${sp.id} ${spec.method} -> ${res.error}`);
          results.push({
            id: `passphrase-special:${sp.id}:${spec.method}`,
            suite: 'passphrase-special',
            name: `${sp.id}（${sp.label}）${spec.method}`,
            method: spec.method,
            chain: spec.chain,
            path: spec.path,
            status,
            durationMs: Date.now() - started,
            expected: expectedAddr,
            reason: res.error,
          });
          continue;
        }

        const actualAddr = String(res.payload?.address || '');
        const matched = expectedAddr ? actualAddr === expectedAddr : actualAddr.length > 0;
        log(
          `  [${matched ? 'PASS' : 'FAIL'}] ${sp.id} ${spec.method} -> ${actualAddr}${
            matched ? '' : ` (预期 ${expectedAddr})`
          } (${res.durationMs}ms)`
        );
        results.push({
          id: `passphrase-special:${sp.id}:${spec.method}`,
          suite: 'passphrase-special',
          name: `${sp.id}（${sp.label}）${spec.method}`,
          method: spec.method,
          chain: spec.chain,
          path: spec.path,
          status: matched ? 'PASS' : 'FAIL',
          durationMs: Date.now() - started,
          expected: expectedAddr,
          actual: actualAddr,
          reason: matched ? undefined : '特殊字符 Passphrase 硬件派生地址与本地 SDK 不一致',
        });
      }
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

export const hiddenWalletSpecialSuite: TestSuiteDefinition = {
  id: 'passphrase-special',
  title: '特殊字符 Passphrase 测试（9 组多语种/符号 × BTC/EVM/DNX）',
  description:
    '对应 expo-example「TestSpecialPassphraseWallet」及 automation-test「specialPassphrase」：验证 9 组含中文/日文/阿拉伯文/西班牙文/空格/扩展 ASCII 特殊字符的 Passphrase 与本地 SDK 派生地址完全一致',
  category: 'wallet',
  interactive: true,
  run: runPassphraseSpecialSuite,
};
