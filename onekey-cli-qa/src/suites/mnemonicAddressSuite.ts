import { batchGetAddressesViaSdk } from '../cli/sdkBatchHelper';
import { resolveMnemonicFromConfig } from '../datasets/datasetLoader';
import { evaluateCompatibility } from '../devices/compatibility';
import { LOCAL_DERIVATION_SPECS, mnemonicToSeed } from '../validators/mnemonicDeriver';

import type { CaseResult, SuiteContext, TestSuiteDefinition } from '../types';

const DEFAULT_VARIANTS = ['0', '1', '25', '2147483646', '2147483647'];

interface PlannedMnemonicCheck {
  id: string;
  label: string;
  method: string;
  chain: string;
  path: string;
  expectedAddress: string;
}

async function runMnemonicAddressSuite(ctx: SuiteContext): Promise<CaseResult[]> {
  const { config, device, log } = ctx;
  const results: CaseResult[] = [];

  const mnemonic = resolveMnemonicFromConfig({
    mnemonic: config.mnemonic,
    mnemonicKey: config.mnemonicKey,
    mnemonicsFile: config.mnemonicsFile,
  });

  if (!mnemonic) {
    const msg =
      '已跳过：mnemonic-address 套件需提供 --mnemonic "<助记词>" 或 --mnemonic-key <key>（读取自 mnemonics.local.json）。';
    log(`  [SKIP] ${msg}`);
    return [
      {
        id: 'mnemonic-address:config',
        suite: 'mnemonic-address',
        name: '助记词配置检查',
        method: 'mnemonicValidation',
        status: 'SKIP',
        durationMs: 0,
        reason: msg,
      },
    ];
  }

  const variants = config.variants && config.variants.length > 0 ? config.variants : DEFAULT_VARIANTS;
  const chainFilter = config.chains?.map(c => c.toLowerCase());
  const seed = mnemonicToSeed(mnemonic, config.passphrase ?? '');

  const planned: PlannedMnemonicCheck[] = [];

  for (const spec of LOCAL_DERIVATION_SPECS) {
    if (chainFilter && !chainFilter.includes(spec.chain.toLowerCase())) {
      continue;
    }

    const compat = evaluateCompatibility({
      deviceType: device.deviceType,
      protocol: device.protocol,
      method: spec.method,
      securityChecksDisabled: config.securityChecksDisabled,
    });

    if (!compat.supported) {
      log(`  [SKIP] ${spec.label} (${spec.method}) -> ${compat.reason}`);
      results.push({
        id: `mnemonic-address:${spec.label}:skip`,
        suite: 'mnemonic-address',
        name: `${spec.label}（${variants.length} 条路径）`,
        method: spec.method,
        chain: spec.chain,
        status: 'SKIP',
        durationMs: 0,
        reason: compat.reason,
      });
      continue;
    }

    for (const variant of variants) {
      const derivedPath = spec.pathTemplate.replace('$$INDEX$$', variant);
      let expectedAddress: string;
      try {
        expectedAddress = spec.derive(seed, derivedPath);
      } catch (err) {
        results.push({
          id: `mnemonic-address:${spec.chain}:${derivedPath}`,
          suite: 'mnemonic-address',
          name: `${spec.label} [${variant}]`,
          method: spec.method,
          chain: spec.chain,
          path: derivedPath,
          status: 'FAIL',
          durationMs: 0,
          reason: `本地地址派生失败：${err instanceof Error ? err.message : String(err)}`,
        });
        continue;
      }
      planned.push({
        id: `mnemonic-address:${spec.chain}:${derivedPath}`,
        label: `${spec.label} [${variant}]`,
        method: spec.method,
        chain: spec.chain,
        path: derivedPath,
        expectedAddress,
      });
    }
  }

  log(
    `  Planned ${planned.length} address checks across ${new Set(planned.map(p => p.chain)).size} chain(s) (variants: ${variants.join(', ')})`
  );

  if (config.dryRun) {
    for (const item of planned) {
      results.push({
        id: item.id,
        suite: 'mnemonic-address',
        name: item.label,
        method: item.method,
        chain: item.chain,
        path: item.path,
        status: 'SKIP',
        durationMs: 0,
        expected: item.expectedAddress,
        reason: '演练模式（dry-run）跳过硬件调用',
      });
    }
    return results;
  }

  // Execute all planned checks in ONE persistent SDK session using native `{ bundle }` grouping
  if (planned.length > 0) {
    log(`  正在通过持久 SDK bundle 批量派发 ${planned.length} 条地址查询...`);
    const responses = await batchGetAddressesViaSdk(
      ctx,
      planned.map(item => ({
        method: item.method,
        chain: item.chain,
        path: item.path,
        showOnOneKey: config.showOnDevice,
      })),
      { logBatchTiming: true }
    );

    for (let j = 0; j < planned.length; j += 1) {
      const item = planned[j];
      const resp = responses[j];
      if (!resp || !resp.ok) {
        const code = Number(resp?.errorCode);
        const errMsg = resp?.error || '硬件返回错误';
        const isSkippedError = code === 802 || code === 803 || code === 415;
        const status = isSkippedError ? 'SKIP' : 'FAIL';
        log(`  [${status}] ${item.label} ${item.path} -> ${errMsg}`);
        results.push({
          id: item.id,
          suite: 'mnemonic-address',
          name: item.label,
          method: item.method,
          chain: item.chain,
          path: item.path,
          status,
          durationMs: resp?.durationMs ?? 0,
          expected: item.expectedAddress,
          reason: `${errMsg}${resp?.errorCode !== undefined ? ` (code ${resp.errorCode})` : ''}`,
          command: resp?.command,
        });
        continue;
      }

      const actualAddress = String(resp.payload?.address || resp.payload?.trackingKey || '');
      const matched = actualAddress.toLowerCase() === item.expectedAddress.toLowerCase();
      log(
        `  [${matched ? 'PASS' : 'FAIL'}] ${item.label} ${item.path} -> ${actualAddress}${
          matched ? '' : ` (expected ${item.expectedAddress})`
        }`
      );
      results.push({
        id: item.id,
        suite: 'mnemonic-address',
        name: item.label,
        method: item.method,
        chain: item.chain,
        path: item.path,
        status: matched ? 'PASS' : 'FAIL',
        durationMs: resp.durationMs,
        expected: item.expectedAddress,
        actual: actualAddress,
        reason: matched ? undefined : '地址不匹配',
        command: resp.command,
      });
    }
  }

  return results;
}

export const mnemonicAddressSuite: TestSuiteDefinition = {
  id: 'mnemonic-address',
  title: '助记词多链地址一致性校验',
  description:
    'Hardware Example「Mnemonic Address Test」的无头 CLI 等价套件：根据 BIP39 助记词本地离线派生预期地址，并通过 onekey-hw batch-get-address 与硬件实时返回逐项比对',
  category: 'address',
  interactive: false,
  run: runMnemonicAddressSuite,
};
