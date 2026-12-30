import { batchGetPubkeysViaSdk } from '../cli/sdkBatchHelper';
import {
  loadPubkeyDatasets,
  loadSlip39Datasets,
  resolveMnemonicFromConfig,
  resolveSlip39SharesFromConfig,
} from '../datasets/datasetLoader';
import {
  ADDRESS_METHOD_TO_CLI_CHAIN,
  PUBKEY_METHOD_TO_CLI_CHAIN,
  checkCliPubkeyParamCompatibility,
  evaluateCompatibility,
} from '../devices/compatibility';
import {
  LOCAL_PUBKEY_SPECS,
  mnemonicToSeed,
  type DerivedPubkeyResult,
} from '../validators/mnemonicDeriver';
import { slip39SharesToSeed } from '../validators/slip39Deriver';

import type { CaseResult, SuiteContext, TestSuiteDefinition } from '../types';

const PUBKEY_SMOKE_SPECS: Array<{ method: string; chain: string; path: string }> = [
  { method: 'evmGetPublicKey', chain: 'evm', path: "m/44'/60'/0'/0/0" },
  { method: 'btcGetPublicKey', chain: 'btc', path: "m/44'/0'/0'/0/0" },
  { method: 'aptosGetPublicKey', chain: 'aptos', path: "m/44'/637'/0'/0'/0'" },
  { method: 'cosmosGetPublicKey', chain: 'cosmos', path: "m/44'/118'/0'/0/0" },
  { method: 'suiGetPublicKey', chain: 'sui', path: "m/44'/784'/0'/0'/0'" },
  { method: 'starcoinGetPublicKey', chain: 'starcoin', path: "m/44'/101010'/0'/0'/0'" },
  { method: 'nostrGetPublicKey', chain: 'nostr', path: "m/44'/1237'/0'/0/0" },
  { method: 'cardanoGetPublicKey', chain: 'cardano', path: "m/1852'/1815'/0'/0/0" },
  { method: 'benfenGetPublicKey', chain: 'benfen', path: "m/44'/728'/0'/0'/0'" },
];

function stripHexPrefix(val: string): string {
  return val.trim().toLowerCase().replace(/^0x/, '');
}

/**
 * Compares two hex public keys, tolerating optional `0x` prefix and Sui's 1-byte Ed25519
 * scheme flag (`00` + 32-byte key in SLIP39 static datasets vs raw 32-byte key from firmware).
 */
function hexPubkeysEqual(actual: string, expected: string, method?: string): boolean {
  const a = stripHexPrefix(actual);
  const e = stripHexPrefix(expected);
  if (!a || !e) return false;
  if (a === e) return true;
  if (method === 'suiGetPublicKey') {
    if (e.length === 66 && e.startsWith('00') && a.length === 64 && e.slice(2) === a) return true;
    if (a.length === 66 && a.startsWith('00') && e.length === 64 && a.slice(2) === e) return true;
  }
  return false;
}

function extractRawPubkeyHex(payload: Record<string, any> | undefined): string {
  if (!payload) return '';
  return String(
    payload.publicKey ||
      payload.publickey ||
      payload.pub ||
      payload.node?.public_key ||
      payload.public_key ||
      ''
  );
}

function extractPubkeySummary(payload: Record<string, any> | undefined): string {
  if (!payload) return '';
  return String(
    payload.publicKey ||
      payload.publickey ||
      payload.pub ||
      payload.xpub ||
      payload.npub ||
      payload.node?.public_key ||
      payload.public_key ||
      ''
  );
}

function compareExpectedPubkey(
  actualPayload: Record<string, any> | undefined,
  expected: Record<string, any> | string,
  method?: string
): { matched: boolean; expectedStr: string; actualStr: string; mismatchDetail?: string } {
  if (!actualPayload) {
    return {
      matched: false,
      expectedStr: typeof expected === 'string' ? expected : JSON.stringify(expected),
      actualStr: '',
      mismatchDetail: '硬件返回 payload 为空',
    };
  }

  // SLIP39 dataset format: expected is a direct hex string (publicKey / node.public_key)
  if (typeof expected === 'string') {
    const actualHex = extractRawPubkeyHex(actualPayload);
    const matched = hexPubkeysEqual(actualHex, expected, method);
    return {
      matched,
      expectedStr: expected,
      actualStr: actualHex || extractPubkeySummary(actualPayload),
      mismatchDetail: matched ? undefined : '公钥十六进制不匹配',
    };
  }

  // BIP39 dataset / DerivedPubkeyResult object format
  if (expected.xpub) {
    const actualXpub = String(actualPayload.xpub || '');
    const expectedXpub = String(expected.xpub);
    if (actualXpub.toLowerCase() !== expectedXpub.toLowerCase()) {
      return {
        matched: false,
        expectedStr: expectedXpub,
        actualStr: actualXpub,
        mismatchDetail: 'xpub 扩展公钥不匹配',
      };
    }
  }

  const expectedPkRaw = expected.publicKey ?? expected.publickey ?? expected.node?.public_key;
  if (expectedPkRaw) {
    const actualPk = extractRawPubkeyHex(actualPayload);
    if (!hexPubkeysEqual(actualPk, String(expectedPkRaw), method)) {
      return {
        matched: false,
        expectedStr: String(expectedPkRaw),
        actualStr: actualPk,
        mismatchDetail: 'publicKey 不匹配',
      };
    }
  }

  if (expected.npub) {
    const actualNpub = String(actualPayload.npub || '');
    const expectedNpub = String(expected.npub);
    if (actualNpub.toLowerCase() !== expectedNpub.toLowerCase()) {
      return {
        matched: false,
        expectedStr: expectedNpub,
        actualStr: actualNpub,
        mismatchDetail: 'Nostr npub 不匹配',
      };
    }
  }

  return {
    matched: true,
    expectedStr: String(
      expected.publicKey ||
        expected.publickey ||
        expected.xpub ||
        expected.npub ||
        expected.node?.public_key ||
        ''
    ),
    actualStr: extractPubkeySummary(actualPayload),
  };
}

/**
 * Mode A1: Official BIP39 static pubkey dataset verification (36 datasets in pubkey-datasets.json).
 */
async function runBip39PubkeyDataset(
  ctx: SuiteContext,
  datasetId: string
): Promise<CaseResult[] | null> {
  const { config, device, log } = ctx;
  const datasets = loadPubkeyDatasets();
  const dataset = datasets.find(d => d.id === datasetId || d.name === datasetId);
  if (!dataset) return null;

  const chainFilter = config.chains?.map(c => c.toLowerCase());
  const results: CaseResult[] = [];
  log(`  BIP39 公钥数据集模式：${dataset.id}（${dataset.entries.length} 组）`);

  interface PlannedBip39Pubkey {
    caseId: string;
    name: string;
    method: string;
    chain: string;
    path: string;
    expected: Record<string, any>;
    extraParams?: Record<string, unknown>;
  }
  const planned: PlannedBip39Pubkey[] = [];

  for (const entry of dataset.entries) {
    const isAddressBasedPubkey =
      entry.method === 'polkadotGetAddress' || entry.method === 'xrpGetAddress';
    const cliChain = isAddressBasedPubkey
      ? ADDRESS_METHOD_TO_CLI_CHAIN[entry.method]
      : PUBKEY_METHOD_TO_CLI_CHAIN[entry.method];
    if (chainFilter && (!cliChain || !chainFilter.includes(cliChain))) continue;

    const compat = evaluateCompatibility({
      deviceType: device.deviceType,
      protocol: device.protocol,
      method: entry.method,
      securityChecksDisabled: config.securityChecksDisabled,
    });
    if (!compat.supported) {
      results.push({
        id: `pubkey:${dataset.id}:${entry.name}`,
        suite: 'pubkey',
        name: entry.name,
        method: entry.method,
        chain: cliChain,
        status: 'SKIP',
        durationMs: 0,
        reason: compat.reason,
      });
      continue;
    }

    const firstParams = (entry.bundle[0] || {}) as Record<string, unknown>;
    if (!isAddressBasedPubkey) {
      const paramCompat = checkCliPubkeyParamCompatibility(entry.method, firstParams);
      if (!paramCompat.supported) {
        results.push({
          id: `pubkey:${dataset.id}:${entry.name}`,
          suite: 'pubkey',
          name: entry.name,
          method: entry.method,
          chain: cliChain,
          status: 'SKIP',
          durationMs: 0,
          reason: paramCompat.reason,
        });
        continue;
      }
    }

    const items =
      config.maxPaths && config.maxPaths > 0
        ? entry.bundle.slice(0, config.maxPaths)
        : entry.bundle;

    for (const item of items) {
      const pathVal = String(item.path || '');
      const expected = entry.expectedByPath[pathVal];
      if (!pathVal || !expected) continue;

      const caseId = `pubkey:${dataset.id}:${entry.name}:${pathVal}`;
      if (config.dryRun) {
        results.push({
          id: caseId,
          suite: 'pubkey',
          name: `${entry.name} ${pathVal}`,
          method: entry.method,
          chain: cliChain,
          path: pathVal,
          status: 'SKIP',
          durationMs: 0,
          expected:
            expected.publicKey ||
            expected.publickey ||
            expected.xpub ||
            expected.node?.public_key,
          reason: '演练模式（dry-run）跳过硬件调用',
        });
        continue;
      }

      planned.push({
        caseId,
        name: `${entry.name} ${pathVal}`,
        method: entry.method,
        chain: cliChain,
        path: pathVal,
        expected,
        extraParams: item as Record<string, unknown>,
      });
    }
  }

  if (planned.length > 0) {
    const responses = await batchGetPubkeysViaSdk(
      ctx,
      planned.map(p => ({
        method: p.method,
        chain: p.chain,
        path: p.path,
        showOnOneKey: false,
        extraParams: p.extraParams,
      })),
      { logBatchTiming: true }
    );

    for (let i = 0; i < planned.length; i += 1) {
      const item = planned[i];
      const res = responses[i];
      if (!res || !res.ok) {
        const status = Number(res?.errorCode) === 415 ? 'SKIP' : 'FAIL';
        log(`  [${status}] ${item.name} -> ${res?.error || '硬件返回错误'}`);
        results.push({
          id: item.caseId,
          suite: 'pubkey',
          name: item.name,
          method: item.method,
          chain: item.chain,
          path: item.path,
          status,
          durationMs: res?.durationMs ?? 0,
          reason: res?.error || '硬件返回错误',
          command: res?.command,
        });
        continue;
      }

      const cmp = compareExpectedPubkey(res.payload, item.expected, item.method);
      log(
        `  [${cmp.matched ? 'PASS' : 'FAIL'}] ${item.name} -> ${cmp.actualStr.slice(
          0,
          36
        )}... (${res.durationMs}ms)`
      );
      results.push({
        id: item.caseId,
        suite: 'pubkey',
        name: item.name,
        method: item.method,
        chain: item.chain,
        path: item.path,
        status: cmp.matched ? 'PASS' : 'FAIL',
        durationMs: res.durationMs,
        expected: cmp.expectedStr,
        actual: cmp.actualStr,
        reason: cmp.matched ? undefined : cmp.mismatchDetail || '公钥不匹配',
        command: res.command,
      });
    }
  }

  return results;
}

/**
 * Mode A2: Official SLIP39 static pubkey dataset verification (20 datasets in slip39-datasets.json).
 */
async function runSlip39PubkeyDataset(
  ctx: SuiteContext,
  datasetId: string
): Promise<CaseResult[] | null> {
  const { config, device, log } = ctx;
  const { pubkeyDatasets } = loadSlip39Datasets();
  const dataset = pubkeyDatasets.find(d => d.id === datasetId || d.name === datasetId);
  if (!dataset) return null;

  const chainFilter = config.chains?.map(c => c.toLowerCase());
  const results: CaseResult[] = [];
  log(`  SLIP39 公钥数据集模式：${dataset.id}（${dataset.data.length} 组）`);

  interface PlannedSlip39Pubkey {
    caseId: string;
    name: string;
    method: string;
    chain: string;
    path: string;
    expectedHex: string;
    extraParams?: Record<string, unknown>;
  }
  const planned: PlannedSlip39Pubkey[] = [];

  for (const entry of dataset.data) {
    const method = String(entry.method || '');
    const name = String(entry.name || method);
    const cliChain = PUBKEY_METHOD_TO_CLI_CHAIN[method];
    if (chainFilter && (!cliChain || !chainFilter.includes(cliChain))) continue;

    const compat = evaluateCompatibility({
      deviceType: device.deviceType,
      protocol: device.protocol,
      method,
      securityChecksDisabled: config.securityChecksDisabled,
    });
    if (!compat.supported) {
      results.push({
        id: `pubkey:${dataset.id}:${name}`,
        suite: 'pubkey',
        name,
        method,
        chain: cliChain,
        status: 'SKIP',
        durationMs: 0,
        reason: compat.reason,
      });
      continue;
    }

    const entryParams = (entry.params || {}) as Record<string, unknown>;
    const paramCompat = checkCliPubkeyParamCompatibility(method, entryParams);
    if (!paramCompat.supported) {
      results.push({
        id: `pubkey:${dataset.id}:${name}`,
        suite: 'pubkey',
        name,
        method,
        chain: cliChain,
        status: 'SKIP',
        durationMs: 0,
        reason: paramCompat.reason,
      });
      continue;
    }

    const expectedMap = (entry.expectedPublicKey || {}) as Record<string, string>;
    const allPaths = Object.keys(expectedMap);
    const paths = config.maxPaths && config.maxPaths > 0 ? allPaths.slice(0, config.maxPaths) : allPaths;

    for (const pathVal of paths) {
      const expectedHex = expectedMap[pathVal];
      const caseId = `pubkey:${dataset.id}:${name}:${pathVal}`;
      if (config.dryRun) {
        results.push({
          id: caseId,
          suite: 'pubkey',
          name: `${name} ${pathVal}`,
          method,
          chain: cliChain,
          path: pathVal,
          status: 'SKIP',
          durationMs: 0,
          expected: expectedHex,
          reason: '演练模式（dry-run）跳过硬件调用',
        });
        continue;
      }

      planned.push({
        caseId,
        name: `${name} ${pathVal}`,
        method,
        chain: cliChain,
        path: pathVal,
        expectedHex,
        extraParams: entryParams,
      });
    }
  }

  if (planned.length > 0) {
    const responses = await batchGetPubkeysViaSdk(
      ctx,
      planned.map(p => ({
        method: p.method,
        chain: p.chain,
        path: p.path,
        showOnOneKey: false,
        extraParams: p.extraParams,
      })),
      { logBatchTiming: true }
    );

    for (let i = 0; i < planned.length; i += 1) {
      const item = planned[i];
      const res = responses[i];
      if (!res || !res.ok) {
        const status = Number(res?.errorCode) === 415 ? 'SKIP' : 'FAIL';
        log(`  [${status}] ${item.name} -> ${res?.error || '硬件返回错误'}`);
        results.push({
          id: item.caseId,
          suite: 'pubkey',
          name: item.name,
          method: item.method,
          chain: item.chain,
          path: item.path,
          status,
          durationMs: res?.durationMs ?? 0,
          reason: res?.error || '硬件返回错误',
          command: res?.command,
        });
        continue;
      }

      const cmp = compareExpectedPubkey(res.payload, item.expectedHex, item.method);
      log(
        `  [${cmp.matched ? 'PASS' : 'FAIL'}] ${item.name} -> ${cmp.actualStr.slice(
          0,
          36
        )}... (${res.durationMs}ms)`
      );
      results.push({
        id: item.caseId,
        suite: 'pubkey',
        name: item.name,
        method: item.method,
        chain: item.chain,
        path: item.path,
        status: cmp.matched ? 'PASS' : 'FAIL',
        durationMs: res.durationMs,
        expected: cmp.expectedStr,
        actual: cmp.actualStr,
        reason: cmp.matched ? undefined : cmp.mismatchDetail || '公钥不匹配',
        command: res.command,
      });
    }
  }

  return results;
}

/**
 * Mode B: Dynamic local SDK pubkey derivation vs live hardware (works for freshly created BIP39 or SLIP39 wallets).
 */
async function runDynamicPubkeyVerification(
  ctx: SuiteContext,
  seed: Uint8Array,
  sourceLabel: string
): Promise<CaseResult[]> {
  const { config, device, log } = ctx;
  const chainFilter = config.chains?.map(c => c.toLowerCase());
  const results: CaseResult[] = [];
  log(`  动态 SDK 公钥校验模式（${sourceLabel}，共 ${LOCAL_PUBKEY_SPECS.length} 项探针）`);

  interface PlannedDynamicPubkey {
    caseId: string;
    label: string;
    method: string;
    chain: string;
    path: string;
    expected: DerivedPubkeyResult;
  }
  const planned: PlannedDynamicPubkey[] = [];

  for (const spec of LOCAL_PUBKEY_SPECS) {
    if (chainFilter && !chainFilter.includes(spec.chain)) continue;

    const compat = evaluateCompatibility({
      deviceType: device.deviceType,
      protocol: device.protocol,
      method: spec.method,
      securityChecksDisabled: config.securityChecksDisabled,
    });
    if (!compat.supported) {
      results.push({
        id: `pubkey:dynamic:${spec.chain}:${spec.path}`,
        suite: 'pubkey',
        name: `${spec.label} ${spec.path}`,
        method: spec.method,
        chain: spec.chain,
        path: spec.path,
        status: 'SKIP',
        durationMs: 0,
        reason: compat.reason,
      });
      continue;
    }

    let expected: DerivedPubkeyResult;
    try {
      expected = spec.derive(seed);
    } catch (err) {
      results.push({
        id: `pubkey:dynamic:${spec.chain}:${spec.path}`,
        suite: 'pubkey',
        name: `${spec.label} ${spec.path}`,
        method: spec.method,
        chain: spec.chain,
        path: spec.path,
        status: 'FAIL',
        durationMs: 0,
        reason: `本地公钥派生失败：${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    const caseId = `pubkey:dynamic:${spec.chain}:${spec.path}`;
    if (config.dryRun) {
      results.push({
        id: caseId,
        suite: 'pubkey',
        name: `${spec.label} ${spec.path}`,
        method: spec.method,
        chain: spec.chain,
        path: spec.path,
        status: 'SKIP',
        durationMs: 0,
        expected: expected.xpub || expected.publicKey || expected.npub,
        reason: '演练模式（dry-run）跳过硬件调用',
      });
      continue;
    }

    planned.push({
      caseId,
      label: spec.label,
      method: spec.method,
      chain: spec.chain,
      path: spec.path,
      expected,
    });
  }

  if (planned.length > 0) {
    const responses = await batchGetPubkeysViaSdk(
      ctx,
      planned.map(p => ({
        method: p.method,
        chain: p.chain,
        path: p.path,
        showOnOneKey: false,
      })),
      { logBatchTiming: true }
    );

    for (let i = 0; i < planned.length; i += 1) {
      const item = planned[i];
      const res = responses[i];
      if (!res || !res.ok) {
        const status = Number(res?.errorCode) === 415 ? 'SKIP' : 'FAIL';
        log(`  [${status}] ${item.label} ${item.path} -> ${res?.error || '硬件返回错误'}`);
        results.push({
          id: item.caseId,
          suite: 'pubkey',
          name: `${item.label} ${item.path}`,
          method: item.method,
          chain: item.chain,
          path: item.path,
          status,
          durationMs: res?.durationMs ?? 0,
          reason: res?.error || '硬件返回错误',
          command: res?.command,
        });
        continue;
      }

      const cmp = compareExpectedPubkey(res.payload, item.expected, item.method);
      log(
        `  [${cmp.matched ? 'PASS' : 'FAIL'}] ${item.label.padEnd(26)} ${item.path.padEnd(20)} -> ${cmp.actualStr.slice(
          0,
          36
        )}... (${res.durationMs}ms)`
      );
      results.push({
        id: item.caseId,
        suite: 'pubkey',
        name: `${item.label} ${item.path}`,
        method: item.method,
        chain: item.chain,
        path: item.path,
        status: cmp.matched ? 'PASS' : 'FAIL',
        durationMs: res.durationMs,
        expected: cmp.expectedStr,
        actual: cmp.actualStr,
        reason: cmp.matched ? undefined : cmp.mismatchDetail || '硬件公钥与本地 SDK 派生不一致',
        command: res.command,
      });
    }
  }

  return results;
}

async function runPubkeySuite(ctx: SuiteContext): Promise<CaseResult[]> {
  const { config, device, log } = ctx;
  const results: CaseResult[] = [];
  const chainFilter = config.chains?.map(c => c.toLowerCase());

  // Mode A: Static Dataset verification (BIP39 or SLIP39) if --dataset is explicitly provided
  if (config.dataset) {
    const bip39Res = await runBip39PubkeyDataset(ctx, config.dataset);
    if (bip39Res !== null) return bip39Res;

    const slip39Res = await runSlip39PubkeyDataset(ctx, config.dataset);
    if (slip39Res !== null) return slip39Res;

    throw new Error(
      `未找到公钥数据集 "${config.dataset}"（已检索 BIP39 与 SLIP39 数据集）。可执行 "onekey-cli-qa list-datasets" 查看可用列表。`
    );
  }

  // Mode B: Dynamic verification when --slip39-shares / --slip39-keys or --mnemonic / --mnemonic-key is supplied
  const slip39Shares = resolveSlip39SharesFromConfig({
    slip39Shares: config.slip39Shares,
    slip39Keys: config.slip39Keys,
    mnemonicsFile: config.mnemonicsFile,
  });
  if (slip39Shares.length > 0) {
    const seed = slip39SharesToSeed(slip39Shares, config.passphrase || '');
    return runDynamicPubkeyVerification(ctx, seed, `SLIP39 ${slip39Shares.length} 份分片`);
  }

  const mnemonic = resolveMnemonicFromConfig({
    mnemonic: config.mnemonic,
    mnemonicKey: config.mnemonicKey,
    mnemonicsFile: config.mnemonicsFile,
  });
  if (mnemonic) {
    const seed = mnemonicToSeed(mnemonic, config.passphrase || '');
    return runDynamicPubkeyVerification(ctx, seed, `BIP39 ${mnemonic.split(/\s+/).length} 词`);
  }

  // Mode C: Universal multi-chain pubkey smoke (works with any wallet currently on device)
  const runnableSmoke: Array<{ method: string; chain: string; path: string }> = [];
  for (const spec of PUBKEY_SMOKE_SPECS) {
    if (chainFilter && !chainFilter.includes(spec.chain)) continue;

    const compat = evaluateCompatibility({
      deviceType: device.deviceType,
      protocol: device.protocol,
      method: spec.method,
      securityChecksDisabled: config.securityChecksDisabled,
    });
    if (!compat.supported) {
      log(`  [SKIP] ${spec.chain} (${spec.method}) -> ${compat.reason}`);
      results.push({
        id: `pubkey:${spec.chain}`,
        suite: 'pubkey',
        name: `获取公钥（${spec.chain.toUpperCase()}）`,
        method: spec.method,
        chain: spec.chain,
        path: spec.path,
        status: 'SKIP',
        durationMs: 0,
        reason: compat.reason,
      });
      continue;
    }

    if (config.dryRun) {
      results.push({
        id: `pubkey:${spec.chain}`,
        suite: 'pubkey',
        name: `获取公钥（${spec.chain.toUpperCase()}）`,
        method: spec.method,
        chain: spec.chain,
        path: spec.path,
        status: 'SKIP',
        durationMs: 0,
        reason: '演练模式（dry-run）跳过硬件调用',
      });
      continue;
    }

    runnableSmoke.push(spec);
  }

  if (runnableSmoke.length > 0) {
    const responses = await batchGetPubkeysViaSdk(
      ctx,
      runnableSmoke.map(s => ({
        method: s.method,
        chain: s.chain,
        path: s.path,
        showOnOneKey: false,
      })),
      { logBatchTiming: true }
    );

    for (let i = 0; i < runnableSmoke.length; i += 1) {
      const spec = runnableSmoke[i];
      const res = responses[i];
      const pub = extractPubkeySummary(res?.payload);
      const passed = Boolean(res?.ok && pub.length > 0);
      const status = passed ? 'PASS' : Number(res?.errorCode) === 415 ? 'SKIP' : 'FAIL';
      log(
        `  [${status}] ${spec.chain.padEnd(10)} ${spec.path.padEnd(24)} -> ${
          passed ? `${pub.slice(0, 44)}${pub.length > 44 ? '...' : ''}` : res?.error || '硬件返回错误'
        } (${res?.durationMs ?? 0}ms)`
      );
      results.push({
        id: `pubkey:${spec.chain}`,
        suite: 'pubkey',
        name: `获取公钥（${spec.chain.toUpperCase()}）`,
        method: spec.method,
        chain: spec.chain,
        path: spec.path,
        status,
        durationMs: res?.durationMs ?? 0,
        actual: pub || undefined,
        reason: passed ? undefined : res?.error || '返回公钥为空',
        command: res?.command,
      });
    }
  }

  return results;
}

export const pubkeySuite: TestSuiteDefinition = {
  id: 'pubkey',
  title: '多链公钥批量校验（BIP39 / SLIP39 / 动态派生）',
  description:
    '通过 onekey-hw get-public-key 校验多链公钥：支持 BIP39/SLIP39 官方数据集（--dataset）、任意助记词/分片本地 SDK 动态派生校验，以及通用冒烟模式',
  category: 'pubkey',
  interactive: false,
  run: runPubkeySuite,
};
