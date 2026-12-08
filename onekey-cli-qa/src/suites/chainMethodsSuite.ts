import { createPassphraseSessionFromContext } from '../cli/passphraseSession';
import { loadChainMethodGroups } from '../datasets/datasetLoader';
import {
  ADDRESS_METHOD_TO_CLI_CHAIN,
  PUBKEY_METHOD_TO_CLI_CHAIN,
  SIGN_MSG_METHOD_TO_CLI_CHAIN,
  SIGN_TX_METHOD_TO_CLI_CHAIN,
  checkCliAddressParamCompatibility,
  checkCliPubkeyParamCompatibility,
  checkCliSignParamCompatibility,
  evaluateCompatibility,
} from '../devices/compatibility';

import type { CliExecutionResult } from '../cli/onekeyCli';
import type { CaseResult, SuiteContext, TestSuiteDefinition } from '../types';

const READONLY_METHODS = new Set<string>([
  ...Object.keys(ADDRESS_METHOD_TO_CLI_CHAIN),
  ...Object.keys(PUBKEY_METHOD_TO_CLI_CHAIN),
]);

function normalizeChainAlias(symbolOrName: string): string[] {
  const s = symbolOrName.toLowerCase();
  if (s === 'eth' || s === 'ethereum') return ['eth', 'evm', 'ethereum'];
  if (s === 'btc' || s === 'bitcoin') return ['btc', 'bitcoin'];
  if (s === 'sol' || s === 'solana') return ['sol', 'solana'];
  if (s === 'ada' || s === 'cardano') return ['ada', 'cardano'];
  if (s === 'dot' || s === 'polkadot') return ['dot', 'polkadot'];
  return [s];
}

async function dispatchChainMethod(
  ctx: SuiteContext,
  method: string,
  value: Record<string, any>
): Promise<{ unsupportedReason?: string; result?: CliExecutionResult }> {
  const { cli, config } = ctx;
  const interactiveOpts = { timeoutMs: Math.max(config.timeoutMs, 120_000) };

  const signCompat = checkCliSignParamCompatibility(method);
  if (!signCompat.supported) {
    return { unsupportedReason: signCompat.reason };
  }

  // 1. Address methods (single or bundle)
  if (ADDRESS_METHOD_TO_CLI_CHAIN[method]) {
    const cliChain = ADDRESS_METHOD_TO_CLI_CHAIN[method];
    if (Array.isArray(value.bundle)) {
      const first = (value.bundle[0] || {}) as Record<string, unknown>;
      const paramCheck = checkCliAddressParamCompatibility(method, first);
      if (!paramCheck.supported) return { unsupportedReason: paramCheck.reason };

      const bundle = value.bundle.map((item: Record<string, any>) => ({
        chain: cliChain,
        path: item.path || item.addressParameters?.path,
        showOnDevice: Boolean(item.showOnOneKey ?? false),
      }));
      return { result: await cli.batchGetAddress(bundle, interactiveOpts) };
    }

    const paramCheck = checkCliAddressParamCompatibility(method, value);
    if (!paramCheck.supported) return { unsupportedReason: paramCheck.reason };

    const pathVal = value.path || value.addressParameters?.path;
    return {
      result: await cli.getAddress(
        {
          chain: cliChain,
          path: pathVal,
          showOnDevice: Boolean(value.showOnOneKey ?? false),
        },
        interactiveOpts
      ),
    };
  }

  // 2. PublicKey methods (single or bundle -> sequential CLI calls)
  if (PUBKEY_METHOD_TO_CLI_CHAIN[method]) {
    const cliChain = PUBKEY_METHOD_TO_CLI_CHAIN[method];
    const first = Array.isArray(value.bundle) ? value.bundle[0] || {} : value;
    const paramCheck = checkCliPubkeyParamCompatibility(method, first);
    if (!paramCheck.supported) return { unsupportedReason: paramCheck.reason };

    if (Array.isArray(value.bundle)) {
      let lastRes: CliExecutionResult | undefined;
      for (const item of value.bundle.slice(0, 5)) {
        lastRes = await cli.getPublicKey({
          chain: cliChain,
          path: item.path,
        });
        if (!lastRes.ok) return { result: lastRes };
      }
      return { result: lastRes };
    }

    return {
      result: await cli.getPublicKey({
        chain: cliChain,
        path: value.path,
      }),
    };
  }

  // 3. Sign message
  if (SIGN_MSG_METHOD_TO_CLI_CHAIN[method]) {
    const cliChain = SIGN_MSG_METHOD_TO_CLI_CHAIN[method];
    let message: string;
    if (cliChain === 'ton') {
      const { path: _p, ...rest } = value;
      rest.expireAt = Math.floor(Date.now() / 1000) + 86400;
      message = JSON.stringify(rest);
    } else if (cliChain === 'nostr') {
      message = JSON.stringify(value.event ?? value);
    } else if (cliChain === 'aptos') {
      message = String(value.payload?.message ?? value.message ?? 'hello');
    } else {
      message = String(value.messageHex ?? value.message ?? 'hello');
    }
    return {
      result: await cli.signMessage(
        {
          chain: cliChain,
          path: value.path,
          message,
        },
        interactiveOpts
      ),
    };
  }

  // 4. Sign transaction
  if (SIGN_TX_METHOD_TO_CLI_CHAIN[method]) {
    const cliChain = SIGN_TX_METHOD_TO_CLI_CHAIN[method];
    let txPayload: Record<string, unknown>;
    if (value.transaction && typeof value.transaction === 'object' && !value.networkPassphrase) {
      txPayload = value.transaction as Record<string, unknown>;
    } else {
      const { path: _p, ...rest } = value;
      txPayload = rest;
    }
    return {
      result: await cli.signTransaction(
        {
          chain: cliChain,
          path: value.path,
          transaction: txPayload,
        },
        interactiveOpts
      ),
    };
  }

  // 5. Chain-specific special signing / verify commands
  if (method === 'evmSignTypedData') {
    return {
      result: await cli.signTypedData(
        {
          path: value.path,
          data: value.data,
          metamaskV4Compat: value.metamaskV4Compat,
        },
        interactiveOpts
      ),
    };
  }

  if (method === 'solSignOffchainMessage') {
    return {
      result: await cli.solSignOffchain(
        {
          path: value.path,
          messageHex: String(value.messageHex),
        },
        interactiveOpts
      ),
    };
  }

  if (method === 'evmVerifyMessage' || method === 'btcVerifyMessage' || method === 'starcoinVerifyMessage') {
    const cliChain =
      method === 'evmVerifyMessage' ? 'evm' : method === 'btcVerifyMessage' ? 'btc' : 'starcoin';
    return {
      result: await cli.verifyMessage(
        {
          chain: cliChain,
          address: String(value.address || value.publicKey || ''),
          message: String(value.messageHex || value.message || ''),
          signature: String(value.signature || ''),
        },
        interactiveOpts
      ),
    };
  }

  return { unsupportedReason: `方法 "${method}" 未在 onekey-hw CLI 中暴露` };
}

async function runChainMethodsSuite(ctx: SuiteContext): Promise<CaseResult[]> {
  const { config, device, log } = ctx;
  const groups = loadChainMethodGroups();
  const chainFilter = config.chains?.map(c => c.toLowerCase());
  const methodFilter = config.methods?.map(m => m.toLowerCase());
  const results: CaseResult[] = [];
  const sdkFallbackQueue: Array<{
    caseId: string;
    name: string;
    method: string;
    chain: string;
    path?: string;
    params: Record<string, any>;
    reason: string;
  }> = [];

  for (const group of groups) {
    const aliases = normalizeChainAlias(group.symbol);
    if (chainFilter && !aliases.some(a => chainFilter.includes(a))) {
      continue;
    }

    log(`  Chain group: ${group.name} (${group.symbol}) — ${group.methods.length} method(s)`);

    for (const item of group.methods) {
      if (methodFilter && !methodFilter.includes(item.method.toLowerCase())) {
        continue;
      }

      const isReadonly = READONLY_METHODS.has(item.method);
      if (config.readonlyOnly && !isReadonly) {
        results.push({
          id: `chain-methods:${group.symbol}:${item.method}`,
          suite: 'chain-methods',
          name: `${group.symbol} ${item.method}（${item.presupposes.length} 项用例）`,
          method: item.method,
          chain: group.symbol.toLowerCase(),
          status: 'SKIP',
          durationMs: 0,
          reason: '已启用 --readonly 过滤，跳过交互式签名方法',
        });
        continue;
      }

      for (const preset of item.presupposes) {
        const caseId = `chain-methods:${group.symbol}:${item.method}:${preset.title}`;
        const compat = evaluateCompatibility({
          deviceType: device.deviceType,
          protocol: device.protocol,
          method: item.method,
          params: preset.value,
          securityChecksDisabled: config.securityChecksDisabled,
        });

        if (!compat.supported) {
          log(`  [SKIP] ${group.symbol} ${item.method} [${preset.title}] -> ${compat.reason}`);
          results.push({
            id: caseId,
            suite: 'chain-methods',
            name: `${group.symbol} ${item.method} - ${preset.title}`,
            method: item.method,
            chain: group.symbol.toLowerCase(),
            path: typeof preset.value?.path === 'string' ? preset.value.path : undefined,
            status: 'SKIP',
            durationMs: 0,
            reason: compat.reason,
          });
          continue;
        }

        if (config.dryRun) {
          results.push({
            id: caseId,
            suite: 'chain-methods',
            name: `${group.symbol} ${item.method} - ${preset.title}`,
            method: item.method,
            chain: group.symbol.toLowerCase(),
            path: typeof preset.value?.path === 'string' ? preset.value.path : undefined,
            status: 'SKIP',
            durationMs: 0,
            reason: '演练模式（dry-run）跳过硬件调用',
          });
          continue;
        }

        const started = Date.now();
        const { unsupportedReason, result } = await dispatchChainMethod(ctx, item.method, preset.value);
        await ctx.copilot.waitIdle();
        if (unsupportedReason) {
          // Queue for persistent SDK fallback after CLI batch completes (avoids USB contention)
          sdkFallbackQueue.push({
            caseId,
            name: `${group.symbol} ${item.method} - ${preset.title}`,
            method: item.method,
            chain: group.symbol.toLowerCase(),
            path:
              typeof preset.value?.path === 'string'
                ? preset.value.path
                : typeof preset.value?.addressParameters?.path === 'string'
                  ? String(preset.value.addressParameters.path)
                  : undefined,
            params: preset.value,
            reason: unsupportedReason,
          });
          continue;
        }

        const ok = Boolean(result?.ok);
        const status = ok ? 'PASS' : result?.errorCode === 415 ? 'SKIP' : 'FAIL';
        const summary = ok
          ? JSON.stringify(result?.data?.payload ?? result?.data?.addresses?.length ?? 'ok').slice(0, 80)
          : result?.error || '执行失败';
        log(
          `  [${status}] ${group.symbol} ${item.method} [${preset.title}] -> ${summary} (${result?.durationMs ?? 0}ms)`
        );
        results.push({
          id: caseId,
          suite: 'chain-methods',
          name: `${group.symbol} ${item.method} - ${preset.title}`,
          method: item.method,
          chain: group.symbol.toLowerCase(),
          path: typeof preset.value?.path === 'string' ? preset.value.path : undefined,
          status,
          durationMs: Date.now() - started,
          actual: ok ? summary : undefined,
          reason: ok ? undefined : result?.error,
          command: result?.command,
        });
      }
    }
  }

  // Execute any CLI-parameter-limited cases via persistent hd-common-connect-sdk session
  if (sdkFallbackQueue.length > 0 && !config.dryRun) {
    log(
      `\n  [SDK 回退] 通过持久 Node-USB SDK 执行 ${sdkFallbackQueue.length} 项 CLI 未透传参数的链方法用例...`
    );
    const session = createPassphraseSessionFromContext(ctx);
    await session.connect();
    try {
      for (const fb of sdkFallbackQueue) {
        const started = Date.now();
        const sdkParams: Record<string, unknown> = {
          ...fb.params,
          useEmptyPassphrase: config.useEmptyPassphrase,
          ...(config.passphraseState ? { passphraseState: config.passphraseState } : {}),
        };
        const res = await session.callMethod(fb.method, sdkParams);
        const ok = res.ok;
        const status = ok ? 'PASS' : res.errorCode === 415 ? 'SKIP' : 'FAIL';
        const summary = ok
          ? JSON.stringify(res.payload ?? 'ok').slice(0, 80)
          : res.error || 'SDK 回退执行失败';
        log(`  [${status}] [SDK回退] ${fb.name} -> ${summary} (${res.durationMs}ms)`);
        results.push({
          id: fb.caseId,
          suite: 'chain-methods',
          name: `${fb.name}（SDK 回退）`,
          method: fb.method,
          chain: fb.chain,
          path: fb.path,
          status,
          durationMs: Date.now() - started,
          actual: ok ? summary : undefined,
          reason: ok ? undefined : res.error,
          command: `sdk:${fb.method}`,
        });
      }
    } finally {
      await session.dispose();
    }
  }

  return results;
}

export const chainMethodsSuite: TestSuiteDefinition = {
  id: 'chain-methods',
  title: '链方法综合测试（BTC/ETH/SOL/ADA/DOT 等）',
  description:
    '通过 onekey-hw CLI 运行 hardware-example 官方 chainMethodTest 用例（含 getAddress、getPublicKey、signMessage、signTransaction、signTypedData、verifyMessage、EIP-7702）',
  category: 'signing',
  interactive: true,
  run: runChainMethodsSuite,
};
