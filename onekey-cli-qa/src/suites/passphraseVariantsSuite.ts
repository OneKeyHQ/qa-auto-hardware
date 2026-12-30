import { createPassphraseSessionFromContext } from '../cli/passphraseSession';
import {
  loadAddressDatasets,
  loadAddressVariantDatasets,
  loadPubkeyDatasets,
  loadSlip39Datasets,
  type AddressDataset,
  type PubkeyDataset,
  type Slip39DatasetItem,
} from '../datasets/datasetLoader';
import {
  ADDRESS_METHOD_TO_CLI_CHAIN,
  PUBKEY_METHOD_TO_CLI_CHAIN,
  evaluateCompatibility,
} from '../devices/compatibility';
import {
  deriveAptosPublicKey,
  deriveBtcAddress,
  deriveBtcPublicKey,
  deriveEvmAddress,
  deriveEvmPublicKey,
  deriveSolAddress,
  mnemonicToSeed,
} from '../validators/mnemonicDeriver';
import { slip39SharesToSeed } from '../validators/slip39Deriver';

import type { CaseResult, SuiteContext, TestSuiteDefinition } from '../types';

type VariantKey = 'normal' | 'passphrase_empty' | 'passphrase_1' | 'passphrase_2';

const DEFAULT_VARIANTS: VariantKey[] = [
  'normal',
  'passphrase_empty',
  'passphrase_1',
  'passphrase_2',
];

function stripHexPrefix(val: string): string {
  return val.trim().toLowerCase().replace(/^0x/, '');
}

function comparePubkeyPayload(
  actual: Record<string, any> | undefined,
  expected: Record<string, any> | string,
  method?: string
): { matched: boolean; expectedStr: string; actualStr: string } {
  if (!actual) {
    return {
      matched: false,
      expectedStr: typeof expected === 'string' ? expected : JSON.stringify(expected),
      actualStr: '',
    };
  }
  const actualRawPk = String(
    actual.publicKey || actual.publickey || actual.pub || actual.node?.public_key || ''
  );

  if (typeof expected === 'string') {
    const a = stripHexPrefix(actualRawPk);
    const e = stripHexPrefix(expected);
    const matched =
      Boolean(a) &&
      (a === e ||
        (method === 'suiGetPublicKey' &&
          ((e.length === 66 && e.startsWith('00') && a.length === 64 && e.slice(2) === a) ||
            (a.length === 66 && a.startsWith('00') && e.length === 64 && a.slice(2) === e))));
    return { matched, expectedStr: expected, actualStr: actualRawPk };
  }

  if (expected.xpub) {
    const actualXpub = String(actual.xpub || '');
    if (actualXpub.toLowerCase() !== String(expected.xpub).toLowerCase()) {
      return { matched: false, expectedStr: String(expected.xpub), actualStr: actualXpub };
    }
  }
  const expPk = expected.publicKey ?? expected.publickey ?? expected.node?.public_key;
  if (expPk) {
    if (!actualRawPk || stripHexPrefix(actualRawPk) !== stripHexPrefix(String(expPk))) {
      return { matched: false, expectedStr: String(expPk), actualStr: actualRawPk };
    }
  }
  if (expected.npub) {
    const actualNpub = String(actual.npub || '');
    if (actualNpub.toLowerCase() !== String(expected.npub).toLowerCase()) {
      return { matched: false, expectedStr: String(expected.npub), actualStr: actualNpub };
    }
  }

  return {
    matched: true,
    expectedStr: String(
      expected.publicKey || expected.publickey || expected.xpub || expected.npub || expected.node?.public_key || ''
    ),
    actualStr: actualRawPk || String(actual.xpub || actual.npub || ''),
  };
}

interface ResolvedVariantSlot {
  variantKey: VariantKey;
  label: string;
  datasetId: string;
  /** Whether hardware Passphrase protection must be ON (false for `normal`, true for `passphrase_empty`/`passphrase_1`/`passphrase_2`). */
  devicePassphraseEnabled: boolean;
  passphrase: string;
  /** Matches expo-example `useEmptyPassphrase: !passphrase` (true for both `normal` and `passphrase_empty`). */
  useEmptyPassphrase: boolean;
  bip39Address?: AddressDataset;
  bip39Variant?: AddressDataset;
  bip39Pubkey?: PubkeyDataset;
  slip39Address?: Slip39DatasetItem;
  slip39Pubkey?: Slip39DatasetItem;
}

function resolveVariantFamily(
  baseDatasetId: string,
  requestedVariants: VariantKey[]
): { kind: 'bip39' | 'slip39'; slots: ResolvedVariantSlot[] } {
  const bipMatch = baseDatasetId.match(/^(one|two|three)-normal-(12|18|24)$/);
  if (bipMatch) {
    const [, prefix, count] = bipMatch;
    const addrList = loadAddressDatasets();
    const varList = loadAddressVariantDatasets();
    const pubList = loadPubkeyDatasets();

    const idByVariant: Record<VariantKey, string> = {
      normal: `${prefix}-normal-${count}`,
      passphrase_empty: `${prefix}-passphrase${count}-empty`,
      passphrase_1: `${prefix}-passphrase${count}-密语1`,
      passphrase_2: `${prefix}-passphrase${count}-密语2`,
    };

    const slots: ResolvedVariantSlot[] = [];
    for (const vk of requestedVariants) {
      const id = idByVariant[vk];
      const bip39Address = addrList.find(d => d.id === id || d.name === id);
      const bip39Variant = varList.find(d => d.id === id || d.name === id);
      const bip39Pubkey = pubList.find(d => d.id === id || d.name === id);
      if (!bip39Address && !bip39Variant && !bip39Pubkey) continue;
      const passphrase = vk === 'normal' ? '' : (bip39Address?.passphrase ?? bip39Variant?.passphrase ?? '');
      const label =
        vk === 'normal'
          ? '标准钱包 (normal, Passphrase 关闭)'
          : vk === 'passphrase_empty'
            ? 'passphrase_empty (Passphrase 开启 · 空密语)'
            : `${vk} (Passphrase="${passphrase}")`;
      slots.push({
        variantKey: vk,
        label,
        datasetId: id,
        devicePassphraseEnabled: vk !== 'normal',
        passphrase,
        useEmptyPassphrase: !passphrase,
        bip39Address,
        bip39Variant,
        bip39Pubkey,
      });
    }
    return { kind: 'bip39', slots };
  }

  const slipMatch = baseDatasetId.match(/^(count(?:20|33)_(?:one|two|three))(?:_normal)?$/);
  if (slipMatch) {
    const [, prefix] = slipMatch;
    const { addressDatasets, pubkeyDatasets } = loadSlip39Datasets();
    const idByVariant: Record<VariantKey, string> = {
      normal: `${prefix}_normal`,
      passphrase_empty: `${prefix}_passphrase_empty`,
      passphrase_1: `${prefix}_passphrase_1`,
      passphrase_2: `${prefix}_passphrase_2`,
    };

    const slots: ResolvedVariantSlot[] = [];
    for (const vk of requestedVariants) {
      const id = idByVariant[vk];
      const slip39Address = addressDatasets.find(d => d.id === id || d.name === id);
      const slip39Pubkey = pubkeyDatasets.find(d => d.id === id || d.name === id);
      if (!slip39Address && !slip39Pubkey) continue;
      const passphrase = vk === 'normal' ? '' : (slip39Address?.passphrase ?? slip39Pubkey?.passphrase ?? '');
      const label =
        vk === 'normal'
          ? '标准钱包 (normal, Passphrase 关闭)'
          : vk === 'passphrase_empty'
            ? 'passphrase_empty (Passphrase 开启 · 空密语)'
            : `${vk} (Passphrase="${passphrase}")`;
      slots.push({
        variantKey: vk,
        label,
        datasetId: id,
        devicePassphraseEnabled: vk !== 'normal',
        passphrase,
        useEmptyPassphrase: !passphrase,
        slip39Address,
        slip39Pubkey,
      });
    }
    return { kind: 'slip39', slots };
  }

  throw new Error(
    `无法为 "${baseDatasetId}" 解析 Passphrase 4 态数据集家族（支持 one|two|three-normal-12|18|24 或 count20|33_one|two|three_normal）`
  );
}

async function runPassphraseVariantsSuite(ctx: SuiteContext): Promise<CaseResult[]> {
  const { config, device, copilot, log } = ctx;
  const baseDatasetId = config.dataset || 'one-normal-12';
  const requestedVariants: VariantKey[] =
    config.passphraseVariants && config.passphraseVariants.length > 0
      ? (config.passphraseVariants.filter(v =>
          ['normal', 'passphrase_empty', 'passphrase_1', 'passphrase_2'].includes(v)
        ) as VariantKey[])
      : DEFAULT_VARIANTS;

  const { kind, slots } = resolveVariantFamily(baseDatasetId, requestedVariants);
  const chainFilter = config.chains?.map(c => c.toLowerCase());
  const results: CaseResult[] = [];

  log(`  Passphrase 变体家族：${baseDatasetId}（${kind.toUpperCase()}，共 ${slots.length} 种变体）`);

  if (config.dryRun) {
    for (const slot of slots) {
      results.push({
        id: `passphrase-variants:${slot.variantKey}:open`,
        suite: 'passphrase-variants',
        name: `打开 ${slot.label}`,
        method: 'getPassphraseState',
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
    for (const slot of slots) {
      log(`\n  --- 变体：${slot.label}（数据集 ${slot.datasetId}）---`);

      // Match expo-example TestBatchAddress prepareRunner:
      // - normal: ensure usePassphrase=false
      // - passphrase_empty / passphrase_1 / passphrase_2: ensure usePassphrase=true
      if (session.passphraseProtection !== slot.devicePassphraseEnabled) {
        const toggleStart = Date.now();
        const toggleRes = await session.setPassphraseProtection(slot.devicePassphraseEnabled);
        results.push({
          id: `passphrase-variants:${slot.variantKey}:toggle-passphrase`,
          suite: 'passphrase-variants',
          name: slot.devicePassphraseEnabled ? '开启设备 Passphrase 保护' : '关闭设备 Passphrase 保护',
          method: 'deviceSettings',
          status: toggleRes.ok ? 'PASS' : 'FAIL',
          durationMs: Date.now() - toggleStart,
          reason: toggleRes.ok ? undefined : toggleRes.error,
        });
        if (!toggleRes.ok) {
          log(`  [FAIL] 切换 Passphrase 保护失败：${toggleRes.error}`);
          continue;
        }
        log(`  [PASS] 设备 Passphrase 保护已切换为 ${slot.devicePassphraseEnabled ? '开启' : '关闭'}`);
      }

      let passphraseState: string | undefined;
      if (slot.devicePassphraseEnabled) {
        const openStart = Date.now();
        const openRes = await session.openPassphraseWallet(slot.passphrase, {
          useEmptyPassphrase: slot.useEmptyPassphrase,
          initSession: true,
        });

        if (!openRes.ok) {
          log(`  [FAIL] 打开 ${slot.label} 失败：${openRes.error}`);
          results.push({
            id: `passphrase-variants:${slot.variantKey}:open`,
            suite: 'passphrase-variants',
            name: `打开 ${slot.label}`,
            method: 'getPassphraseState',
            status: 'FAIL',
            durationMs: Date.now() - openStart,
            reason: openRes.error,
          });
          continue;
        }

        passphraseState = slot.useEmptyPassphrase ? undefined : openRes.passphraseState;
        log(
          `  [PASS] 已激活 ${slot.label}（passphraseState=${passphraseState ? `${passphraseState.slice(0, 16)}...` : '空密语标准态'}）`
        );
        results.push({
          id: `passphrase-variants:${slot.variantKey}:open`,
          suite: 'passphrase-variants',
          name: `激活 ${slot.label}`,
          method: 'getPassphraseState',
          status: 'PASS',
          durationMs: Date.now() - openStart,
          actual: passphraseState || '(empty-passphrase-standard)',
        });
      } else {
        log(`  [PASS] 标准钱包就绪（Passphrase 关闭态）`);
        results.push({
          id: `passphrase-variants:${slot.variantKey}:open`,
          suite: 'passphrase-variants',
          name: `就绪 ${slot.label}`,
          method: 'deviceSettings',
          status: 'PASS',
          durationMs: 0,
          actual: '(standard-disabled)',
        });
      }

      // Helper to execute an AddressDataset (normal or variant) via persistent SDK bundle call
      const runBip39AddressDataset = async (ds: AddressDataset, tag: 'addr' | 'variant') => {
        const tagLabel = tag === 'variant' ? '变种地址' : '批量地址';
        for (const entry of ds.entries) {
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
              id: `passphrase-variants:${slot.variantKey}:${tag}:${entry.name}`,
              suite: 'passphrase-variants',
              name: `[${slot.variantKey}/${tagLabel}] ${entry.name.replace(/"$/g, '')}`,
              method: entry.method,
              chain: cliChain,
              status: 'SKIP',
              durationMs: 0,
              reason: compat.reason,
            });
            continue;
          }

          const bundleSlice =
            config.maxPaths && config.maxPaths > 0
              ? entry.bundle.slice(0, config.maxPaths)
              : entry.bundle;
          const cleanBundle = bundleSlice.map(item => ({ ...item, showOnOneKey: false }));

          const started = Date.now();
          const res = await session.callMethod<Array<Record<string, any>>>(
            entry.method,
            {
              bundle: cleanBundle,
              passphraseState,
              useEmptyPassphrase: slot.useEmptyPassphrase,
            },
            { passphrase: slot.passphrase }
          );

          if (!res.ok || !Array.isArray(res.payload)) {
            const status = res.errorCode === 415 ? 'SKIP' : 'FAIL';
            log(`  [${status}] [${slot.variantKey}/${tagLabel}] ${entry.name} -> ${res.error}`);
            results.push({
              id: `passphrase-variants:${slot.variantKey}:${tag}:${entry.name}`,
              suite: 'passphrase-variants',
              name: `[${slot.variantKey}/${tagLabel}] ${entry.name.replace(/"$/g, '')}`,
              method: entry.method,
              chain: cliChain,
              status,
              durationMs: Date.now() - started,
              reason: res.error || '批量返回结果为空',
            });
            continue;
          }

          let mismatches = 0;
          let firstMismatchDetail = '';
          let checkedCount = 0;
          for (let i = 0; i < cleanBundle.length; i += 1) {
            const reqItem = cleanBundle[i] as Record<string, any>;
            const pathVal = String(reqItem.path || reqItem.addressParameters?.path || '');
            const expectedAddr = entry.expectedByPath[pathVal]?.address;
            if (!expectedAddr) continue;
            checkedCount += 1;
            const actualAddr = String(res.payload[i]?.address || '');
            if (actualAddr !== expectedAddr) {
              mismatches += 1;
              if (!firstMismatchDetail) {
                firstMismatchDetail = `${pathVal}: 实际=${actualAddr}, 预期=${expectedAddr}`;
              }
            }
          }

          const ok = checkedCount > 0 && mismatches === 0;
          log(
            `  [${ok ? 'PASS' : 'FAIL'}] [${slot.variantKey}/${tagLabel}] ${entry.name.replace(/"$/g, '')} (${checkedCount} 条) ${
              ok ? '' : firstMismatchDetail
            } (${res.durationMs}ms)`
          );
          results.push({
            id: `passphrase-variants:${slot.variantKey}:${tag}:${entry.name}`,
            suite: 'passphrase-variants',
            name: `[${slot.variantKey}/${tagLabel}] ${entry.name.replace(/"$/g, '')}（${checkedCount} 条）`,
            method: entry.method,
            chain: cliChain,
            status: ok ? 'PASS' : 'FAIL',
            durationMs: Date.now() - started,
            actual: ok ? `${checkedCount}/${checkedCount} 全部匹配` : firstMismatchDetail,
            reason: ok ? undefined : `${mismatches}/${checkedCount} 条地址不匹配`,
          });
        }
      };

      // Helper to execute BIP39 PubkeyDataset via persistent SDK bundle call
      const runBip39PubkeyDataset = async (ds: PubkeyDataset) => {
        for (const entry of ds.entries) {
          const isAddrPk = entry.method === 'polkadotGetAddress' || entry.method === 'xrpGetAddress';
          const cliChain = isAddrPk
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
              id: `passphrase-variants:${slot.variantKey}:pubkey:${entry.name}`,
              suite: 'passphrase-variants',
              name: `[${slot.variantKey}/公钥] ${entry.name}`,
              method: entry.method,
              chain: cliChain,
              status: 'SKIP',
              durationMs: 0,
              reason: compat.reason,
            });
            continue;
          }

          const bundleSlice =
            config.maxPaths && config.maxPaths > 0
              ? entry.bundle.slice(0, config.maxPaths)
              : entry.bundle;
          const cleanBundle = bundleSlice.map(item => ({ ...item, showOnOneKey: false }));

          const started = Date.now();
          const res = await session.callMethod<Array<Record<string, any>>>(
            entry.method,
            {
              bundle: cleanBundle,
              passphraseState,
              useEmptyPassphrase: slot.useEmptyPassphrase,
            },
            { passphrase: slot.passphrase }
          );

          if (!res.ok || !Array.isArray(res.payload)) {
            const status = res.errorCode === 415 ? 'SKIP' : 'FAIL';
            log(`  [${status}] [${slot.variantKey}/公钥] ${entry.name} -> ${res.error}`);
            results.push({
              id: `passphrase-variants:${slot.variantKey}:pubkey:${entry.name}`,
              suite: 'passphrase-variants',
              name: `[${slot.variantKey}/公钥] ${entry.name}`,
              method: entry.method,
              chain: cliChain,
              status,
              durationMs: Date.now() - started,
              reason: res.error || '批量公钥返回为空',
            });
            continue;
          }

          let mismatches = 0;
          let firstMismatch = '';
          let checked = 0;
          for (let i = 0; i < cleanBundle.length; i += 1) {
            const pathVal = String((cleanBundle[i] as Record<string, any>).path || '');
            const expected = entry.expectedByPath[pathVal];
            if (!expected) continue;
            checked += 1;
            const cmp = comparePubkeyPayload(res.payload[i], expected, entry.method);
            if (!cmp.matched) {
              mismatches += 1;
              if (!firstMismatch) {
                firstMismatch = `${pathVal}: 实际=${cmp.actualStr}, 预期=${cmp.expectedStr}`;
              }
            }
          }

          const ok = checked > 0 && mismatches === 0;
          log(
            `  [${ok ? 'PASS' : 'FAIL'}] [${slot.variantKey}/公钥] ${entry.name} (${checked} 条) ${
              ok ? '' : firstMismatch
            } (${res.durationMs}ms)`
          );
          results.push({
            id: `passphrase-variants:${slot.variantKey}:pubkey:${entry.name}`,
            suite: 'passphrase-variants',
            name: `[${slot.variantKey}/公钥] ${entry.name}（${checked} 条）`,
            method: entry.method,
            chain: cliChain,
            status: ok ? 'PASS' : 'FAIL',
            durationMs: Date.now() - started,
            actual: ok ? `${checked}/${checked} 全部匹配` : firstMismatch,
            reason: ok ? undefined : `${mismatches}/${checked} 条公钥不匹配`,
          });
        }
      };

      // Helper to execute SLIP39 address/pubkey dataset via persistent SDK bundle call
      const runSlip39Dataset = async (ds: Slip39DatasetItem, mode: 'addr' | 'pubkey') => {
        const tagLabel = mode === 'addr' ? 'SLIP39地址' : 'SLIP39公钥';
        for (const entry of ds.data) {
          const method = String(entry.method || '');
          const name = String(entry.name || method);
          const cliChain =
            mode === 'addr' ? ADDRESS_METHOD_TO_CLI_CHAIN[method] : PUBKEY_METHOD_TO_CLI_CHAIN[method];
          if (chainFilter && (!cliChain || !chainFilter.includes(cliChain))) continue;

          const compat = evaluateCompatibility({
            deviceType: device.deviceType,
            protocol: device.protocol,
            method,
            securityChecksDisabled: config.securityChecksDisabled,
          });
          if (!compat.supported) {
            results.push({
              id: `passphrase-variants:${slot.variantKey}:${mode}:${name}`,
              suite: 'passphrase-variants',
              name: `[${slot.variantKey}/${tagLabel}] ${name}`,
              method,
              chain: cliChain,
              status: 'SKIP',
              durationMs: 0,
              reason: compat.reason,
            });
            continue;
          }

          const expectedMap = (
            mode === 'addr' ? entry.expectedAddress : entry.expectedPublicKey
          ) as Record<string, string> | undefined;
          if (!expectedMap) continue;

          const allPaths = Object.keys(expectedMap);
          const paths =
            config.maxPaths && config.maxPaths > 0 ? allPaths.slice(0, config.maxPaths) : allPaths;
          const baseParams = (entry.params || {}) as Record<string, unknown>;
          const bundle = paths.map(p => ({ ...baseParams, path: p, showOnOneKey: false }));

          const started = Date.now();
          const res = await session.callMethod<Array<Record<string, any>>>(
            method,
            {
              bundle,
              passphraseState,
              useEmptyPassphrase: slot.useEmptyPassphrase,
            },
            { passphrase: slot.passphrase }
          );

          if (!res.ok || !Array.isArray(res.payload)) {
            const status = res.errorCode === 415 ? 'SKIP' : 'FAIL';
            log(`  [${status}] [${slot.variantKey}/${tagLabel}] ${name} -> ${res.error}`);
            results.push({
              id: `passphrase-variants:${slot.variantKey}:${mode}:${name}`,
              suite: 'passphrase-variants',
              name: `[${slot.variantKey}/${tagLabel}] ${name}`,
              method,
              chain: cliChain,
              status,
              durationMs: Date.now() - started,
              reason: res.error || '批量返回为空',
            });
            continue;
          }

          let mismatches = 0;
          let firstMismatch = '';
          for (let i = 0; i < paths.length; i += 1) {
            const p = paths[i];
            const exp = expectedMap[p];
            if (mode === 'addr') {
              const actualAddr = String(res.payload[i]?.address || '');
              if (actualAddr !== exp) {
                mismatches += 1;
                if (!firstMismatch) firstMismatch = `${p}: 实际=${actualAddr}, 预期=${exp}`;
              }
            } else {
              const cmp = comparePubkeyPayload(res.payload[i], exp, method);
              if (!cmp.matched) {
                mismatches += 1;
                if (!firstMismatch) firstMismatch = `${p}: 实际=${cmp.actualStr}, 预期=${cmp.expectedStr}`;
              }
            }
          }

          const ok = paths.length > 0 && mismatches === 0;
          log(
            `  [${ok ? 'PASS' : 'FAIL'}] [${slot.variantKey}/${tagLabel}] ${name} (${paths.length} 条) ${
              ok ? '' : firstMismatch
            } (${res.durationMs}ms)`
          );
          results.push({
            id: `passphrase-variants:${slot.variantKey}:${mode}:${name}`,
            suite: 'passphrase-variants',
            name: `[${slot.variantKey}/${tagLabel}] ${name}（${paths.length} 条）`,
            method,
            chain: cliChain,
            status: ok ? 'PASS' : 'FAIL',
            durationMs: Date.now() - started,
            actual: ok ? `${paths.length}/${paths.length} 全部匹配` : firstMismatch,
            reason: ok ? undefined : `${mismatches}/${paths.length} 条不匹配`,
          });
        }
      };

      if (slot.bip39Address) await runBip39AddressDataset(slot.bip39Address, 'addr');
      if (slot.bip39Variant) await runBip39AddressDataset(slot.bip39Variant, 'variant');
      if (slot.bip39Pubkey && !config.skipPubkey) await runBip39PubkeyDataset(slot.bip39Pubkey);
      if (slot.slip39Address) await runSlip39Dataset(slot.slip39Address, 'addr');
      if (slot.slip39Pubkey && !config.skipPubkey) await runSlip39Dataset(slot.slip39Pubkey, 'pubkey');
    }
  } finally {
    // Restore passphrase protection to disabled so standard CLI suites keep working seamlessly
    if (!config.keepPassphraseEnabled && session.passphraseProtection === true) {
      await session.setPassphraseProtection(false).catch(() => undefined);
    }
    await session.dispose();
    await copilot.parkArm();
  }

  return results;
}

export const hiddenWalletVariantsSuite: TestSuiteDefinition = {
  id: 'passphrase-variants',
  title: 'Passphrase 4 态变体全量校验（normal / empty / 密语1 / 密语2）',
  description:
    '对应 expo-example/automation-test 的 Passphrase 4 态组合：自动开启 Passphrase 并逐态校验官方批量地址、批量变种地址及批量公钥数据集（支持 BIP39 与 SLIP39）',
  category: 'wallet',
  interactive: true,
  run: runPassphraseVariantsSuite,
};

/**
 * Dynamic Passphrase verification for newly created random BIP39 / SLIP39 wallets,
 * aligned with expo-example/automation-test `BIP39_CREATE_PASSPHRASE_LITERALS` & `SLIP39_PASSPHRASE_LITERALS`.
 */
export async function runDynamicCreatePassphraseVerification(
  ctx: SuiteContext,
  opts: {
    suiteId: string;
    kind: 'bip39' | 'slip39';
    mnemonic?: string;
    slip39Shares?: string[];
  }
): Promise<CaseResult[]> {
  const { config, copilot, log } = ctx;
  const results: CaseResult[] = [];
  const variants: Array<{ key: string; passphrase: string }> =
    opts.kind === 'bip39'
      ? [
          { key: 'passphrase_empty', passphrase: '' },
          { key: 'passphrase_1', passphrase: 'asdfg7890' },
          { key: 'passphrase_2', passphrase: '1234567890qwertyuiopasdfghjklzxcvbnm' },
        ]
      : [
          { key: 'passphrase_empty', passphrase: '' },
          { key: 'passphrase_2', passphrase: 'onekey' },
        ];

  const session = createPassphraseSessionFromContext(ctx);
  await session.connect();

  try {
    const enableStart = Date.now();
    const enableRes = await session.setPassphraseProtection(true);
    results.push({
      id: `${opts.suiteId}:passphrase:enable`,
      suite: opts.suiteId,
      name: '[动态 Passphrase] 开启设备 Passphrase 保护',
      method: 'deviceSettings',
      status: enableRes.ok ? 'PASS' : 'FAIL',
      durationMs: Date.now() - enableStart,
      reason: enableRes.ok ? undefined : enableRes.error,
    });
    if (!enableRes.ok) {
      return results;
    }

    for (const variant of variants) {
      const useEmpty = variant.passphrase.length === 0;
      const label = useEmpty
        ? `${variant.key} (空密语标准态)`
        : `${variant.key} ("${variant.passphrase}")`;
      log(`  [动态 Passphrase] 校验新建钱包变体：${label}`);

      const openStart = Date.now();
      const openRes = await session.openPassphraseWallet(variant.passphrase, {
        useEmptyPassphrase: useEmpty,
        initSession: true,
      });
      if (!openRes.ok) {
        results.push({
          id: `${opts.suiteId}:passphrase:${variant.key}:open`,
          suite: opts.suiteId,
          name: `[动态 Passphrase/${variant.key}] 打开隐藏钱包`,
          method: 'getPassphraseState',
          status: 'FAIL',
          durationMs: Date.now() - openStart,
          reason: openRes.error,
        });
        continue;
      }

      const passphraseState = useEmpty ? undefined : openRes.passphraseState;
      const seed =
        opts.kind === 'bip39'
          ? mnemonicToSeed(opts.mnemonic || '', variant.passphrase)
          : slip39SharesToSeed(opts.slip39Shares || [], variant.passphrase);

      // 4 Address probes (EVM, BTC Legacy, BTC Native SegWit, SOL)
      const addrProbes: Array<{
        id: string;
        method: string;
        chain: string;
        path: string;
        params: Record<string, unknown>;
        expected: string;
      }> = [
        {
          id: 'evm',
          method: 'evmGetAddress',
          chain: 'evm',
          path: "m/44'/60'/0'/0/0",
          params: { path: "m/44'/60'/0'/0/0", showOnOneKey: false },
          expected: deriveEvmAddress(seed, "m/44'/60'/0'/0/0"),
        },
        {
          id: 'btc-legacy',
          method: 'btcGetAddress',
          chain: 'btc',
          path: "m/44'/0'/0'/0/0",
          params: { path: "m/44'/0'/0'/0/0", coin: 'btc', showOnOneKey: false },
          expected: deriveBtcAddress(seed, "m/44'/0'/0'/0/0"),
        },
        {
          id: 'btc-segwit',
          method: 'btcGetAddress',
          chain: 'btc',
          path: "m/84'/0'/0'/0/0",
          params: { path: "m/84'/0'/0'/0/0", coin: 'btc', showOnOneKey: false },
          expected: deriveBtcAddress(seed, "m/84'/0'/0'/0/0"),
        },
        {
          id: 'sol',
          method: 'solGetAddress',
          chain: 'sol',
          path: "m/44'/501'/0'/0'",
          params: { path: "m/44'/501'/0'/0'", showOnOneKey: false },
          expected: deriveSolAddress(seed, "m/44'/501'/0'/0'"),
        },
      ];

      for (const probe of addrProbes) {
        const started = Date.now();
        const res = await session.callMethod<Record<string, any>>(
          probe.method,
          {
            ...probe.params,
            passphraseState,
            useEmptyPassphrase: useEmpty,
          },
          { passphrase: variant.passphrase }
        );
        const actual = String(res.payload?.address || '');
        const ok = res.ok && actual === probe.expected;
        log(
          `    [${ok ? 'PASS' : 'FAIL'}] [${variant.key}/地址] ${probe.method} ${probe.path} -> ${
            ok ? actual : `实际=${actual || res.error} 预期=${probe.expected}`
          }`
        );
        results.push({
          id: `${opts.suiteId}:passphrase:${variant.key}:addr:${probe.id}`,
          suite: opts.suiteId,
          name: `[动态 Passphrase/${variant.key}] ${probe.method} ${probe.path}`,
          method: probe.method,
          chain: probe.chain,
          path: probe.path,
          status: ok ? 'PASS' : 'FAIL',
          durationMs: Date.now() - started,
          expected: probe.expected,
          actual: actual || undefined,
          reason: ok ? undefined : res.error || '动态 Passphrase 地址不匹配',
        });
      }

      // 5 Pubkey probes aligned with expo-example BIP39_CREATE_PUBKEY_PROBES
      if (!config.skipPubkey) {
        const btcPk = deriveBtcPublicKey(seed, "m/44'/0'/0'/0/0");
        const btcXpub = deriveBtcPublicKey(seed, "m/44'/0'/0'");
        const evmPk = deriveEvmPublicKey(seed, "m/44'/60'/0'/0/0");
        const evmXpub = deriveEvmPublicKey(seed, "m/44'/60'/0'");
        const aptosPk = deriveAptosPublicKey(seed, "m/44'/637'/0'/0'/0'");

        const pubProbes: Array<{
          id: string;
          method: string;
          chain: string;
          path: string;
          params: Record<string, unknown>;
          expected: Record<string, any>;
        }> = [
          {
            id: 'btc-pubkey',
            method: 'btcGetPublicKey',
            chain: 'btc',
            path: "m/44'/0'/0'/0/0",
            params: { path: "m/44'/0'/0'/0/0", coin: 'btc', showOnOneKey: false },
            expected: { publicKey: btcPk.publicKey, xpub: btcPk.xpub },
          },
          {
            id: 'btc-xpub',
            method: 'btcGetPublicKey',
            chain: 'btc',
            path: "m/44'/0'/0'",
            params: { path: "m/44'/0'/0'", coin: 'btc', showOnOneKey: false },
            expected: { publicKey: btcXpub.publicKey, xpub: btcXpub.xpub },
          },
          {
            id: 'evm-pubkey',
            method: 'evmGetPublicKey',
            chain: 'evm',
            path: "m/44'/60'/0'/0/0",
            params: { path: "m/44'/60'/0'/0/0", showOnOneKey: false },
            expected: { publicKey: evmPk.publicKey, xpub: evmPk.xpub },
          },
          {
            id: 'evm-xpub',
            method: 'evmGetPublicKey',
            chain: 'evm',
            path: "m/44'/60'/0'",
            params: { path: "m/44'/60'/0'", showOnOneKey: false },
            expected: { publicKey: evmXpub.publicKey, xpub: evmXpub.xpub },
          },
          {
            id: 'aptos-pubkey',
            method: 'aptosGetPublicKey',
            chain: 'aptos',
            path: "m/44'/637'/0'/0'/0'",
            params: { path: "m/44'/637'/0'/0'/0'", showOnOneKey: false },
            expected: { publicKey: aptosPk.publicKey },
          },
        ];

        for (const probe of pubProbes) {
          const started = Date.now();
          const res = await session.callMethod<Record<string, any>>(
            probe.method,
            {
              ...probe.params,
              passphraseState,
              useEmptyPassphrase: useEmpty,
            },
            { passphrase: variant.passphrase }
          );
          const cmp = comparePubkeyPayload(res.payload, probe.expected, probe.method);
          const ok = res.ok && cmp.matched;
          log(
            `    [${ok ? 'PASS' : 'FAIL'}] [${variant.key}/公钥] ${probe.method} ${probe.path} -> ${
              ok ? cmp.actualStr.slice(0, 24) + '...' : `实际=${cmp.actualStr || res.error} 预期=${cmp.expectedStr}`
            }`
          );
          results.push({
            id: `${opts.suiteId}:passphrase:${variant.key}:pubkey:${probe.id}`,
            suite: opts.suiteId,
            name: `[动态 Passphrase/${variant.key}/公钥] ${probe.method} ${probe.path}`,
            method: probe.method,
            chain: probe.chain,
            path: probe.path,
            status: ok ? 'PASS' : 'FAIL',
            durationMs: Date.now() - started,
            expected: cmp.expectedStr,
            actual: cmp.actualStr || undefined,
            reason: ok ? undefined : res.error || '动态 Passphrase 公钥不匹配',
          });
        }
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
