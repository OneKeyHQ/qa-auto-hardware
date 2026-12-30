import { batchGetAddressesViaSdk } from '../cli/sdkBatchHelper';
import { loadAddressVariantDatasets } from '../datasets/datasetLoader';
import {
  ADDRESS_METHOD_TO_CLI_CHAIN,
  checkCliAddressParamCompatibility,
  evaluateCompatibility,
} from '../devices/compatibility';

import type { CaseResult, SuiteContext, TestSuiteDefinition } from '../types';

async function runAddressVariantSuite(ctx: SuiteContext): Promise<CaseResult[]> {
  const { config, device, log } = ctx;
  const datasets = loadAddressVariantDatasets();
  const targetId = config.dataset || 'one-normal-12';
  const dataset = datasets.find(d => d.id === targetId || d.name === targetId);
  if (!dataset) {
    throw new Error(
      `未找到变种地址数据集 "${targetId}"。可执行 "onekey-cli-qa list-datasets" 查看可用列表。`
    );
  }

  const results: CaseResult[] = [];
  const chainFilter = config.chains?.map(c => c.toLowerCase());

  log(`  变种地址数据集：${dataset.id}（${dataset.entries.length} 组）`);
  if (dataset.passphrase !== undefined && !config.passphraseState) {
    log(
      `  [提示] 数据集 "${dataset.id}" 需要 Passphrase="${dataset.passphrase}"；如需自动切换 Passphrase 变体，建议使用 --suite passphrase-variants`
    );
  }

  interface PendingCheck {
    caseId: string;
    name: string;
    method: string;
    chain: string;
    path: string;
    expected: string;
  }

  const pending: PendingCheck[] = [];

  for (const entry of dataset.entries) {
    const cliChain = ADDRESS_METHOD_TO_CLI_CHAIN[entry.method];
    if (chainFilter && (!cliChain || !chainFilter.includes(cliChain))) continue;

    const compat = evaluateCompatibility({
      deviceType: device.deviceType,
      protocol: device.protocol,
      method: entry.method,
      securityChecksDisabled: config.securityChecksDisabled,
    });
    if (!compat.supported) {
      results.push({
        id: `address-variant:${dataset.id}:${entry.name}`,
        suite: 'address-variant',
        name: entry.name.replace(/"$/g, ''),
        method: entry.method,
        chain: cliChain,
        status: 'SKIP',
        durationMs: 0,
        reason: compat.reason,
      });
      continue;
    }

    const firstParams = (entry.bundle[0] || {}) as Record<string, unknown>;
    const paramCompat = checkCliAddressParamCompatibility(entry.method, firstParams);
    if (!paramCompat.supported) {
      results.push({
        id: `address-variant:${dataset.id}:${entry.name}`,
        suite: 'address-variant',
        name: entry.name.replace(/"$/g, ''),
        method: entry.method,
        chain: cliChain,
        status: 'SKIP',
        durationMs: 0,
        reason: paramCompat.reason,
      });
      continue;
    }

    const items =
      config.maxPaths && config.maxPaths > 0
        ? entry.bundle.slice(0, config.maxPaths)
        : entry.bundle;

    for (const item of items) {
      const pathVal = String(item.path || '');
      const expected = entry.expectedByPath[pathVal]?.address;
      if (!pathVal || !expected) continue;
      pending.push({
        caseId: `address-variant:${dataset.id}:${entry.name}:${pathVal}`,
        name: `${entry.name.replace(/"$/g, '')} ${pathVal}`,
        method: entry.method,
        chain: cliChain,
        path: pathVal,
        expected,
      });
    }
  }

  if (config.dryRun) {
    for (const p of pending) {
      results.push({
        id: p.caseId,
        suite: 'address-variant',
        name: p.name,
        method: p.method,
        chain: p.chain,
        path: p.path,
        status: 'SKIP',
        durationMs: 0,
        expected: p.expected,
        reason: '演练模式（dry-run）跳过硬件调用',
      });
    }
    return results;
  }

  if (pending.length > 0) {
    log(`  正在通过持久 SDK bundle 执行全部 ${pending.length} 条变种地址查询...`);
    const responses = await batchGetAddressesViaSdk(
      ctx,
      pending.map(c => ({
        method: c.method,
        chain: c.chain,
        path: c.path,
        showOnOneKey: config.showOnDevice,
      })),
      { logBatchTiming: true }
    );

    for (let i = 0; i < pending.length; i += 1) {
      const check = pending[i];
      const resp = responses[i];
      if (!resp || !resp.ok) {
        const code = Number(resp?.errorCode);
        const errMsg = resp?.error || '硬件返回错误';
        const status = code === 415 ? 'SKIP' : 'FAIL';
        log(`  [${status}] ${check.name} -> ${errMsg}`);
        results.push({
          id: check.caseId,
          suite: 'address-variant',
          name: check.name,
          method: check.method,
          chain: check.chain,
          path: check.path,
          status,
          durationMs: resp?.durationMs ?? 0,
          expected: check.expected,
          reason: errMsg,
          command: resp?.command,
        });
        continue;
      }

      const actual = String(resp.payload?.address || '');
      const matched = actual === check.expected;
      log(
        `  [${matched ? 'PASS' : 'FAIL'}] ${check.name} -> ${actual}${
          matched ? '' : ` (预期 ${check.expected})`
        }`
      );
      results.push({
        id: check.caseId,
        suite: 'address-variant',
        name: check.name,
        method: check.method,
        chain: check.chain,
        path: check.path,
        status: matched ? 'PASS' : 'FAIL',
        durationMs: resp.durationMs,
        expected: check.expected,
        actual,
        reason: matched ? undefined : '变种地址不匹配',
        command: resp.command,
      });
    }
  }

  return results;
}

export const addressVariantSuite: TestSuiteDefinition = {
  id: 'address-variant',
  title: '批量变种地址测试（多账户 / 找零 / 边界索引）',
  description:
    '对应 hardware-example「批量变种地址测试（dataVariant）」：通过 onekey-hw batch-get-address 校验 BTC 4 种脚本下 25 组账户与边界地址索引（共 100 条/数据集）',
  category: 'address',
  interactive: false,
  run: runAddressVariantSuite,
};
