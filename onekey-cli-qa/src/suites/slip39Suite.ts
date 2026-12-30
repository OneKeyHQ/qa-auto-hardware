import { batchGetAddressesViaSdk } from '../cli/sdkBatchHelper';
import { loadSlip39Datasets } from '../datasets/datasetLoader';
import {
  ADDRESS_METHOD_TO_CLI_CHAIN,
  checkCliAddressParamCompatibility,
  evaluateCompatibility,
} from '../devices/compatibility';

import type { CaseResult, SuiteContext, TestSuiteDefinition } from '../types';

async function runSlip39Suite(ctx: SuiteContext): Promise<CaseResult[]> {
  const { config, device, log } = ctx;
  const slip39 = loadSlip39Datasets();
  const targetId = config.dataset || 'count20_one_normal';
  const dataset = slip39.addressDatasets.find(d => d.id === targetId || d.name === targetId);

  if (!dataset) {
    throw new Error(
      `SLIP39 dataset "${targetId}" not found. Available: ${slip39.addressDatasets
        .map(d => d.id)
        .join(', ')}`
    );
  }

  log(`  SLIP39 Dataset: ${dataset.id} (${dataset.data.length} chain entries)`);
  const results: CaseResult[] = [];
  const chainFilter = config.chains?.map(c => c.toLowerCase());

  interface PlannedSlip39Item {
    id: string;
    name: string;
    method: string;
    chain: string;
    path: string;
    expected: string;
    extraParams?: Record<string, unknown>;
  }
  const planned: PlannedSlip39Item[] = [];

  for (const entry of dataset.data) {
    const method = String(entry.method || '');
    const cliChain = ADDRESS_METHOD_TO_CLI_CHAIN[method];
    if (chainFilter && (!cliChain || !chainFilter.includes(cliChain))) continue;

    const compat = evaluateCompatibility({
      deviceType: device.deviceType,
      protocol: device.protocol,
      method,
      securityChecksDisabled: config.securityChecksDisabled,
    });
    if (!compat.supported) {
      results.push({
        id: `slip39:${dataset.id}:${entry.name || method}`,
        suite: 'slip39',
        name: String(entry.name || method),
        method,
        chain: cliChain,
        status: 'SKIP',
        durationMs: 0,
        reason: compat.reason,
      });
      continue;
    }

    const params = (entry.params || {}) as Record<string, unknown>;
    const paramCheck = checkCliAddressParamCompatibility(method, params);
    if (!paramCheck.supported) {
      results.push({
        id: `slip39:${dataset.id}:${entry.name || method}`,
        suite: 'slip39',
        name: String(entry.name || method),
        method,
        chain: cliChain,
        status: 'SKIP',
        durationMs: 0,
        reason: paramCheck.reason,
      });
      continue;
    }

    const expectedMap = (entry.expectedAddress || entry.result || {}) as Record<string, any>;
    for (const [pathOrKey, val] of Object.entries(expectedMap)) {
      const expected = typeof val === 'string' ? val : String(val?.address || '');
      if (!expected) continue;
      // SLIP39 data entries may store full path as key or index key with template
      const pathVal = pathOrKey.startsWith('m/')
        ? pathOrKey
        : typeof params.path === 'string'
        ? params.path.replace('$$INDEX$$', pathOrKey).replace('$$CHANGE$$', '0').replace('$$ADDRESS_INDEX$$', '0')
        : '';
      if (!pathVal) continue;

      planned.push({
        id: `slip39:${dataset.id}:${entry.name || method}:${pathVal}`,
        name: `${entry.name || method} ${pathVal}`,
        method,
        chain: cliChain,
        path: pathVal,
        expected,
        extraParams: params,
      });
    }
  }

  log(`  Planned ${planned.length} SLIP39 address checks`);
  if (config.dryRun) {
    for (const item of planned) {
      results.push({
        id: item.id,
        suite: 'slip39',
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

  if (planned.length > 0) {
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
        const errMsg = resp?.error || '硬件返回错误';
        results.push({
          id: item.id,
          suite: 'slip39',
          name: item.name,
          method: item.method,
          chain: item.chain,
          path: item.path,
          status: Number(resp?.errorCode) === 415 ? 'SKIP' : 'FAIL',
          durationMs: resp?.durationMs ?? 0,
          expected: item.expected,
          reason: errMsg,
          command: resp?.command,
        });
        continue;
      }
      const actual = String(resp.payload?.address || '');
      const matched = actual.toLowerCase() === item.expected.toLowerCase();
      log(`  [${matched ? 'PASS' : 'FAIL'}] ${item.name} -> ${actual}`);
      results.push({
        id: item.id,
        suite: 'slip39',
        name: item.name,
        method: item.method,
        chain: item.chain,
        path: item.path,
        status: matched ? 'PASS' : 'FAIL',
        durationMs: resp.durationMs,
        expected: item.expected,
        actual,
        reason: matched ? undefined : 'SLIP39 地址不匹配（请确认设备已导入对应 SLIP39 分片助记词）',
        command: resp.command,
      });
    }
  }

  return results;
}

export const slip39Suite: TestSuiteDefinition = {
  id: 'slip39',
  title: 'SLIP39 多分片地址数据集校验',
  description:
    '通过 onekey-hw batch-get-address 执行 hardware-example 官方 SLIP39 地址数据集（count20_* / count33_*）逐项校验',
  category: 'wallet',
  interactive: false,
  run: runSlip39Suite,
};
