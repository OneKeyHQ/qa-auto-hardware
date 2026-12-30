import { batchGetAddressesViaSdk } from '../cli/sdkBatchHelper';
import { resolveSlip39SharesFromConfig } from '../datasets/datasetLoader';
import { evaluateCompatibility } from '../devices/compatibility';
import {
  SLIP39_DERIVATION_SPECS,
  analyzeSlip39Shares,
  generateBackupSlip39Shares,
  slip39SharesToSeed,
} from '../validators/slip39Deriver';

import type { CaseResult, SuiteContext, TestSuiteDefinition } from '../types';

const DEFAULT_VARIANTS = ['0', '1', '25', '2147483646', '2147483647'];

interface PlannedSlip39AddressCheck {
  id: string;
  label: string;
  method: string;
  chain: string;
  path: string;
  expectedAddress: string;
  backupAddress?: string;
}

async function runSlip39AddressSuite(ctx: SuiteContext): Promise<CaseResult[]> {
  const { config, device, log } = ctx;
  const results: CaseResult[] = [];

  const shares = resolveSlip39SharesFromConfig({
    slip39Shares: config.slip39Shares,
    slip39Keys: config.slip39Keys,
    mnemonicsFile: config.mnemonicsFile,
  });

  if (shares.length === 0) {
    const msg =
      '已跳过：slip39-address 套件需提供 --slip39-shares "<分片1>|<分片2>" 或 --slip39-keys <key1,key2>（读取自 mnemonics.local.json）。';
    log(`  [SKIP] ${msg}`);
    return [
      {
        id: 'slip39-address:config',
        suite: 'slip39-address',
        name: 'SLIP39 分片配置检查',
        method: 'slip39Validation',
        status: 'SKIP',
        durationMs: 0,
        reason: msg,
      },
    ];
  }

  const passphrase = config.passphrase ?? '';

  // 1. Analyze SLIP39 shares (RS1024 checksum, OneKey Basic+Extendable compatibility, Master Secret recovery)
  const analyzeStart = Date.now();
  const analysis = analyzeSlip39Shares(shares, passphrase);
  if (!analysis.valid || !analysis.masterSecretHex) {
    const reason = analysis.errors.join('；') || 'SLIP39 分片校验或主密钥恢复失败';
    log(`  [FAIL] SLIP39 分片校验失败 -> ${reason}`);
    results.push({
      id: 'slip39-address:analyze',
      suite: 'slip39-address',
      name: `SLIP39 分片格式与 Master Secret 校验（${shares.length} 份）`,
      method: 'slip39RecoverSecret',
      status: 'FAIL',
      durationMs: Date.now() - analyzeStart,
      reason,
    });
    return results;
  }

  const meta = analysis.metadata;
  const compatLabel = meta?.isOnekeyCompatible ? 'OneKey 兼容（Basic + Extendable）' : '非标准 OneKey 扩展配置';
  log(
    `  [PASS] SLIP39 校验通过：${analysis.shareCount} 份 × ${analysis.wordCount} 词，阈值 ${analysis.threshold}，标识符 ${meta?.identifier ?? '?'}，Master Secret=${analysis.masterSecretHex}`
  );
  results.push({
    id: 'slip39-address:analyze',
    suite: 'slip39-address',
    name: `SLIP39 分片格式与 Master Secret 校验（${analysis.shareCount} 份 × ${analysis.wordCount} 词）`,
    method: 'slip39RecoverSecret',
    status: 'PASS',
    durationMs: Date.now() - analyzeStart,
    actual: `${compatLabel}，阈值=${analysis.threshold}，标识符=${meta?.identifier ?? '?'}，MS=${analysis.masterSecretHex}`,
  });

  const seed = slip39SharesToSeed(shares, passphrase);

  // 2. Optional Backup Re-split Verification (A = B = C, mirroring expo-example SLIP39AddressValidation)
  let backupSeed: Uint8Array | undefined;
  const backupShareCount = config.slip39BackupShareCount ?? 4;
  const backupThreshold = config.slip39BackupThreshold ?? 3;
  if (backupShareCount >= 1 && backupThreshold >= 1 && backupThreshold <= backupShareCount) {
    const backupStart = Date.now();
    try {
      const backupShares = generateBackupSlip39Shares(
        shares,
        passphrase,
        backupShareCount,
        backupThreshold
      );
      const recoveredBackupSeed = slip39SharesToSeed(backupShares.slice(0, backupThreshold), '');
      const backupHex = Buffer.from(recoveredBackupSeed).toString('hex');
      const matchedMs = backupHex === analysis.masterSecretHex;
      backupSeed = recoveredBackupSeed;
      log(
        `  [${matchedMs ? 'PASS' : 'FAIL'}] 备份重分片验证（${backupThreshold}-of-${backupShareCount}）-> ${
          matchedMs ? '恢复主密钥与原始主密钥完全一致' : `不匹配 (${backupHex})`
        }`
      );
      results.push({
        id: 'slip39-address:backup-resplit',
        suite: 'slip39-address',
        name: `SLIP39 备份重分片主密钥一致性校验（${backupThreshold}-of-${backupShareCount}）`,
        method: 'slip39BackupVerify',
        status: matchedMs ? 'PASS' : 'FAIL',
        durationMs: Date.now() - backupStart,
        expected: analysis.masterSecretHex,
        actual: backupHex,
        reason: matchedMs ? undefined : '备份重分片恢复的 Master Secret 与原始主密钥不一致',
      });
    } catch (err) {
      results.push({
        id: 'slip39-address:backup-resplit',
        suite: 'slip39-address',
        name: `SLIP39 备份重分片主密钥一致性校验（${backupThreshold}-of-${backupShareCount}）`,
        method: 'slip39BackupVerify',
        status: 'FAIL',
        durationMs: Date.now() - backupStart,
        reason: `备份重分片生成或恢复失败：${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // 3. Plan multi-chain address assertions (A = Hardware, B = Software from SLIP39 MS, C = Backup shares)
  const variants = config.variants && config.variants.length > 0 ? config.variants : DEFAULT_VARIANTS;
  const chainFilter = config.chains?.map(c => c.toLowerCase());
  const planned: PlannedSlip39AddressCheck[] = [];

  for (const spec of SLIP39_DERIVATION_SPECS) {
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
        id: `slip39-address:${spec.label}:skip`,
        suite: 'slip39-address',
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
      let backupAddress: string | undefined;
      try {
        expectedAddress = spec.derive(seed, derivedPath);
        if (backupSeed) {
          backupAddress = spec.derive(backupSeed, derivedPath);
        }
      } catch (err) {
        results.push({
          id: `slip39-address:${spec.chain}:${derivedPath}`,
          suite: 'slip39-address',
          name: `${spec.label} [${variant}]`,
          method: spec.method,
          chain: spec.chain,
          path: derivedPath,
          status: 'FAIL',
          durationMs: 0,
          reason: `本地 SLIP39 地址派生失败：${err instanceof Error ? err.message : String(err)}`,
        });
        continue;
      }
      planned.push({
        id: `slip39-address:${spec.chain}:${derivedPath}`,
        label: `${spec.label} [${variant}]`,
        method: spec.method,
        chain: spec.chain,
        path: derivedPath,
        expectedAddress,
        backupAddress,
      });
    }
  }

  log(
    `  已规划 ${planned.length} 项 SLIP39 多链地址比对（覆盖 ${new Set(planned.map(p => p.chain)).size} 条链，索引：${variants.join(', ')}）`
  );

  if (config.dryRun) {
    for (const item of planned) {
      results.push({
        id: item.id,
        suite: 'slip39-address',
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

  // 4. Execute all address queries in ONE persistent SDK session using native `{ bundle }` grouping
  if (planned.length > 0) {
    log(`  正在通过持久 SDK bundle 批量派发 ${planned.length} 条 SLIP39 地址查询...`);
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
          suite: 'slip39-address',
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
      const matchedB = actualAddress.toLowerCase() === item.expectedAddress.toLowerCase();
      const matchedC =
        !item.backupAddress || actualAddress.toLowerCase() === item.backupAddress.toLowerCase();
      const matched = matchedB && matchedC;
      log(
        `  [${matched ? 'PASS' : 'FAIL'}] ${item.label} ${item.path} -> ${actualAddress}${
          matched ? '' : ` (预期 ${item.expectedAddress})`
        }`
      );
      results.push({
        id: item.id,
        suite: 'slip39-address',
        name: item.label,
        method: item.method,
        chain: item.chain,
        path: item.path,
        status: matched ? 'PASS' : 'FAIL',
        durationMs: resp.durationMs,
        expected: item.expectedAddress,
        actual: actualAddress,
        reason: matched
          ? undefined
          : !matchedB
          ? '硬件地址与 SLIP39 本地派生地址不匹配（A≠B）'
          : '硬件地址与 SLIP39 备份重分片派生地址不匹配（A≠C）',
        command: resp.command,
      });
    }
  }

  return results;
}

export const slip39AddressSuite: TestSuiteDefinition = {
  id: 'slip39-address',
  title: 'SLIP39 任意分片多链地址校验（A=B=C）',
  description:
    'Hardware Example「SLIP39 测试」的无头 CLI 等价套件：输入任意 1-of-1 或 M-of-N 条 SLIP39 分片助记词，本地恢复 Master Secret 并校验备份重分片，再通过 onekey-hw batch-get-address 与硬件实时返回逐项比对',
  category: 'address',
  interactive: false,
  run: runSlip39AddressSuite,
};
