import { batchGetAddressesViaSdk } from '../cli/sdkBatchHelper';
import { loadAddressDatasets } from '../datasets/datasetLoader';
import {
  ADDRESS_METHOD_TO_CLI_CHAIN,
  checkCliAddressParamCompatibility,
  evaluateCompatibility,
} from '../devices/compatibility';

import type { CaseResult, SuiteContext, TestSuiteDefinition } from '../types';

const ALL_CHAIN_SMOKE_SPECS: Array<{ method: string; chain: string; path: string }> = [
  { method: 'evmGetAddress', chain: 'evm', path: "m/44'/60'/0'/0/0" },
  { method: 'btcGetAddress', chain: 'btc', path: "m/84'/0'/0'/0/0" },
  { method: 'solGetAddress', chain: 'sol', path: "m/44'/501'/0'/0'" },
  { method: 'tronGetAddress', chain: 'tron', path: "m/44'/195'/0'/0/0" },
  { method: 'cosmosGetAddress', chain: 'cosmos', path: "m/44'/118'/0'/0/0" },
  { method: 'cardanoGetAddress', chain: 'cardano', path: "m/1852'/1815'/0'/0/0" },
  { method: 'polkadotGetAddress', chain: 'polkadot', path: "m/44'/354'/0'/0'/0'" },
  { method: 'aptosGetAddress', chain: 'aptos', path: "m/44'/637'/0'/0'/0'" },
  { method: 'suiGetAddress', chain: 'sui', path: "m/44'/784'/0'/0'/0'" },
  { method: 'nearGetAddress', chain: 'near', path: "m/44'/397'/0'" },
  { method: 'xrpGetAddress', chain: 'xrp', path: "m/44'/144'/0'/0/0" },
  { method: 'tonGetAddress', chain: 'ton', path: "m/44'/607'/0'" },
  { method: 'filecoinGetAddress', chain: 'filecoin', path: "m/44'/461'/0'/0/0" },
  { method: 'kaspaGetAddress', chain: 'kaspa', path: "m/44'/111111'/0'/0/0" },
  { method: 'algoGetAddress', chain: 'algo', path: "m/44'/283'/0'/0'/0'" },
  { method: 'confluxGetAddress', chain: 'conflux', path: "m/44'/503'/0'/0/0" },
  { method: 'starcoinGetAddress', chain: 'starcoin', path: "m/44'/101010'/0'/0'/0'" },
  { method: 'nemGetAddress', chain: 'nem', path: "m/44'/43'/0'/0'/0'" },
  { method: 'stellarGetAddress', chain: 'stellar', path: "m/44'/148'/0'" },
  { method: 'nervosGetAddress', chain: 'nervos', path: "m/44'/309'/0'/0/0" },
  { method: 'alephiumGetAddress', chain: 'alephium', path: "m/44'/1234'/0'/0/0" },
  { method: 'neoGetAddress', chain: 'neo', path: "m/44'/888'/0'/0/0" },
  { method: 'dnxGetAddress', chain: 'dnx', path: "m/44'/29538'/0'/0'/0'" },
  { method: 'scdoGetAddress', chain: 'scdo', path: "m/44'/541'/0'/0/0" },
  { method: 'benfenGetAddress', chain: 'benfen', path: "m/44'/728'/0'/0'/0'" },
  { method: 'nexaGetAddress', chain: 'nexa', path: "m/44'/29223'/0'/0/0" },
];

async function runAddressSmokeSuite(ctx: SuiteContext): Promise<CaseResult[]> {
  const { config, device, cli, log } = ctx;
  const results: CaseResult[] = [];
  const chainFilter = config.chains?.map(c => c.toLowerCase());

  const runnable: Array<{ method: string; chain: string; path: string }> = [];

  for (const spec of ALL_CHAIN_SMOKE_SPECS) {
    if (chainFilter && !chainFilter.includes(spec.chain.toLowerCase())) continue;

    const compat = evaluateCompatibility({
      deviceType: device.deviceType,
      protocol: device.protocol,
      method: spec.method,
      securityChecksDisabled: config.securityChecksDisabled,
    });

    if (!compat.supported) {
      log(`  [SKIP] ${spec.chain} (${spec.method}) -> ${compat.reason}`);
      results.push({
        id: `address-smoke:${spec.chain}`,
        suite: 'address-smoke',
        name: `获取地址（${spec.chain.toUpperCase()}）`,
        method: spec.method,
        chain: spec.chain,
        path: spec.path,
        status: 'SKIP',
        durationMs: 0,
        reason: compat.reason,
      });
      continue;
    }

    runnable.push(spec);
  }

  if (config.dryRun) {
    for (const item of runnable) {
      results.push({
        id: `address-smoke:${item.chain}`,
        suite: 'address-smoke',
        name: `获取地址（${item.chain.toUpperCase()}）`,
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

  // If showOnDevice is requested, invoke individual get-address so user/auto-arm confirms each screen cleanly
  if (config.showOnDevice) {
    for (const item of runnable) {
      const started = Date.now();
      const res = await cli.getAddress({
        chain: item.chain,
        path: item.path,
        showOnDevice: true,
      });
      const address = String(res.data?.payload?.address || '');
      const passed = res.ok && address.length > 0;
      log(
        `  [${passed ? 'PASS' : 'FAIL'}] ${item.chain} (showOnDevice) -> ${address || res.error} (${res.durationMs}ms)`
      );
      results.push({
        id: `address-smoke:${item.chain}`,
        suite: 'address-smoke',
        name: `获取地址（${item.chain.toUpperCase()}，设备上确认）`,
        method: item.method,
        chain: item.chain,
        path: item.path,
        status: passed ? 'PASS' : 'FAIL',
        durationMs: Date.now() - started,
        actual: address || undefined,
        reason: passed ? undefined : res.error || '返回地址为空',
        command: res.command,
      });
    }
    return results;
  }

  // Fast persistent SDK session across all supported chains
  const responses = await batchGetAddressesViaSdk(
    ctx,
    runnable.map(r => ({ method: r.method, chain: r.chain, path: r.path, showOnOneKey: false })),
    { logBatchTiming: true }
  );

  for (let i = 0; i < runnable.length; i += 1) {
    const item = runnable[i];
    const resp = responses[i];
    if (!resp || !resp.ok) {
      const code = resp?.errorCode;
      const errMsg = resp?.error || '硬件返回错误';
      const status = Number(code) === 415 ? 'SKIP' : 'FAIL';
      log(`  [${status}] ${item.chain} ${item.path} -> ${errMsg}`);
      results.push({
        id: `address-smoke:${item.chain}`,
        suite: 'address-smoke',
        name: `获取地址（${item.chain.toUpperCase()}）`,
        method: item.method,
        chain: item.chain,
        path: item.path,
        status,
        durationMs: resp?.durationMs ?? 0,
        reason: `${errMsg}${code !== undefined ? ` (code ${code})` : ''}`,
        command: resp?.command,
      });
      continue;
    }

    const address = String(resp.payload?.address || resp.payload?.trackingKey || '');
    const passed = address.length > 0;
    log(`  [${passed ? 'PASS' : 'FAIL'}] ${item.chain.padEnd(10)} ${item.path.padEnd(24)} -> ${address}`);
    results.push({
      id: `address-smoke:${item.chain}`,
      suite: 'address-smoke',
      name: `获取地址（${item.chain.toUpperCase()}）`,
      method: item.method,
      chain: item.chain,
      path: item.path,
      status: passed ? 'PASS' : 'FAIL',
      durationMs: resp.durationMs,
      actual: address || undefined,
      reason: passed ? undefined : '返回地址为空',
      command: resp.command,
    });
  }

  return results;
}

async function runAddressDatasetSuite(ctx: SuiteContext): Promise<CaseResult[]> {
  const { config, device, log } = ctx;
  const datasets = loadAddressDatasets();
  const targetId = config.dataset || 'one-normal-12';
  const dataset = datasets.find(d => d.id === targetId || d.name === targetId);
  if (!dataset) {
    throw new Error(
      `Address dataset "${targetId}" not found. Run "onekey-cli-qa list-datasets" to see all ${datasets.length} datasets.`
    );
  }

  log(`  Dataset: ${dataset.id} (${dataset.entries.length} chain groups)`);
  const results: CaseResult[] = [];
  const chainFilter = config.chains?.map(c => c.toLowerCase());

  interface PlannedItem {
    id: string;
    name: string;
    method: string;
    chain: string;
    path: string;
    expected: string;
    extraParams?: Record<string, unknown>;
  }

  const planned: PlannedItem[] = [];

  for (const entry of dataset.entries) {
    const cliChain = ADDRESS_METHOD_TO_CLI_CHAIN[entry.method];
    if (chainFilter && cliChain && !chainFilter.includes(cliChain)) continue;
    if (chainFilter && !cliChain) continue;

    const compat = evaluateCompatibility({
      deviceType: device.deviceType,
      protocol: device.protocol,
      method: entry.method,
      securityChecksDisabled: config.securityChecksDisabled,
    });
    if (!compat.supported) {
      results.push({
        id: `address-batch:${dataset.id}:${entry.name}`,
        suite: 'address-batch',
        name: `${entry.name}（${entry.bundle.length} 条路径）`,
        method: entry.method,
        chain: cliChain,
        status: 'SKIP',
        durationMs: 0,
        reason: compat.reason,
      });
      continue;
    }

    const firstParams = (entry.bundle[0] || {}) as Record<string, unknown>;
    const cliParamCompat = checkCliAddressParamCompatibility(entry.method, firstParams);
    if (!cliParamCompat.supported) {
      results.push({
        id: `address-batch:${dataset.id}:${entry.name}`,
        suite: 'address-batch',
        name: `${entry.name}（${entry.bundle.length} 条路径）`,
        method: entry.method,
        chain: cliChain,
        status: 'SKIP',
        durationMs: 0,
        reason: cliParamCompat.reason,
      });
      continue;
    }

    for (const bundleItem of entry.bundle) {
      const pathVal =
        typeof bundleItem.path === 'string'
          ? bundleItem.path
          : typeof (bundleItem.addressParameters as Record<string, unknown> | undefined)?.path ===
            'string'
          ? String((bundleItem.addressParameters as Record<string, unknown>).path)
          : '';
      const expected = entry.expectedByPath[pathVal]?.address;
      if (!pathVal || !expected) continue;

      planned.push({
        id: `address-batch:${dataset.id}:${entry.name}:${pathVal}`,
        name: `${entry.name} ${pathVal}`,
        method: entry.method,
        chain: cliChain,
        path: pathVal,
        expected,
        extraParams: bundleItem as Record<string, unknown>,
      });
    }
  }

  log(`  Planned ${planned.length} exact address assertions from official dataset "${dataset.id}"`);

  if (config.dryRun) {
    for (const item of planned) {
      results.push({
        id: item.id,
        suite: 'address-batch',
        name: item.name,
        method: item.method,
        chain: item.chain,
        path: item.path,
        status: 'SKIP',
        durationMs: 0,
        expected: item.expected,
        reason: '演练模式（dry-run）跳过硬件调用',
      });
    }
    return results;
  }

  // Execute all planned paths in ONE persistent SDK session using native `{ bundle }` grouping
  const responses = await batchGetAddressesViaSdk(
    ctx,
    planned.map(c => ({
      method: c.method,
      chain: c.chain,
      path: c.path,
      showOnOneKey: config.showOnDevice,
      extraParams: c.extraParams,
    })),
    { logBatchTiming: true }
  );

  for (let j = 0; j < planned.length; j += 1) {
    const item = planned[j];
    const resp = responses[j];
    if (!resp || !resp.ok) {
      const code = Number(resp?.errorCode);
      const errMsg = resp?.error || '硬件返回错误';
      const status = code === 415 || code === 802 || code === 803 ? 'SKIP' : 'FAIL';
      log(`  [${status}] ${item.name} -> ${errMsg}`);
      results.push({
        id: item.id,
        suite: 'address-batch',
        name: item.name,
        method: item.method,
        chain: item.chain,
        path: item.path,
        status,
        durationMs: resp?.durationMs ?? 0,
        expected: item.expected,
        reason: errMsg,
        command: resp?.command,
      });
      continue;
    }

    const actual = String(resp.payload?.address || '');
    const matched = actual.toLowerCase() === item.expected.toLowerCase();
    log(
      `  [${matched ? 'PASS' : 'FAIL'}] ${item.name} -> ${actual}${
        matched ? '' : ` (expected ${item.expected})`
      }`
    );
    results.push({
      id: item.id,
      suite: 'address-batch',
      name: item.name,
      method: item.method,
      chain: item.chain,
      path: item.path,
      status: matched ? 'PASS' : 'FAIL',
      durationMs: resp.durationMs,
      expected: item.expected,
      actual,
      reason: matched ? undefined : '预期地址不匹配（请确认设备已导入对应数据集助记词）',
      command: resp.command,
    });
  }

  return results;
}

export const addressSmokeSuite: TestSuiteDefinition = {
  id: 'address-smoke',
  title: '多链地址冒烟测试',
  description:
    '通过 onekey-hw CLI 查询当前设备支持的全部链地址（V1 最多 26 条链 / V2 最多 18 条链，不依赖特定助记词）',
  category: 'address',
  interactive: false,
  run: runAddressSmokeSuite,
};

export const addressBatchSuite: TestSuiteDefinition = {
  id: 'address-batch',
  title: '官方 BIP39 地址数据集批量校验',
  description:
    '通过 onekey-hw batch-get-address 执行 hardware-example 官方 BIP39 地址数据集（36 组：12/18/24 词 × 标准/Passphrase），逐条精确断言地址一致性',
  category: 'address',
  interactive: false,
  run: runAddressDatasetSuite,
};
