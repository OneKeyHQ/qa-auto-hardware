import { createPassphraseSessionFromContext } from '../cli/passphraseSession';
import { loadSecurityCheckDataset } from '../datasets/datasetLoader';
import {
  SIGN_MSG_METHOD_TO_CLI_CHAIN,
  SIGN_TX_METHOD_TO_CLI_CHAIN,
  checkCliSignParamCompatibility,
  evaluateCompatibility,
} from '../devices/compatibility';

import type { CliExecutionResult } from '../cli/onekeyCli';
import type { CaseResult, SuiteContext, TestSuiteDefinition } from '../types';

function replaceCoinTypeDeep(obj: unknown, mark: string, coinType: string): any {
  if (typeof obj === 'string') {
    return obj.split(mark).join(coinType);
  }
  if (Array.isArray(obj)) {
    return obj.map(v => replaceCoinTypeDeep(v, mark, coinType));
  }
  if (obj && typeof obj === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      out[k] = replaceCoinTypeDeep(v, mark, coinType);
    }
    return out;
  }
  return obj;
}

async function runSecurityCheckCall(
  ctx: SuiteContext,
  method: string,
  params: Record<string, any>,
  expectedSuccess: boolean
): Promise<{ unsupportedReason?: string; result?: CliExecutionResult }> {
  const { cli, config } = ctx;
  const callOpts = {
    timeoutMs: expectedSuccess ? Math.max(config.timeoutMs, 120_000) : Math.max(config.timeoutMs, 45_000),
  };

  if (method === 'nostrSignSchnorr') {
    return {
      result: await cli.nostrSignSchnorr(
        {
          path: params.path,
          hash: params.hash,
        },
        callOpts
      ),
    };
  }
  if (method === 'confluxSignMessageCIP23') {
    return {
      result: await cli.confluxSignCip23(
        {
          path: params.path,
          domainHash: params.domainHash,
          messageHash: params.messageHash,
        },
        callOpts
      ),
    };
  }
  if (method === 'solSignOffchainMessage') {
    return {
      result: await cli.solSignOffchain(
        {
          path: params.path,
          messageHex: params.messageHex,
        },
        callOpts
      ),
    };
  }
  if (method === 'tonSignProof') {
    const freshExpireAt = Math.floor(Date.now() / 1000) + 86400;
    return {
      result: await cli.tonSignProof(
        {
          path: params.path,
          appdomain: params.appdomain,
          expireAt: freshExpireAt,
          comment: params.comment,
        },
        callOpts
      ),
    };
  }
  if (SIGN_MSG_METHOD_TO_CLI_CHAIN[method]) {
    const cliChain = SIGN_MSG_METHOD_TO_CLI_CHAIN[method];
    let message: string;
    if (cliChain === 'ton') {
      const { path: _p, ...rest } = params;
      rest.expireAt = Math.floor(Date.now() / 1000) + 86400;
      message = JSON.stringify(rest);
    } else if (cliChain === 'aptos') {
      message = String(params.payload?.message ?? 'hello');
    } else {
      message = String(params.messageHex ?? params.message ?? 'hello');
    }
    return {
      result: await cli.signMessage(
        {
          chain: cliChain,
          path: params.path,
          message,
        },
        callOpts
      ),
    };
  }
  if (SIGN_TX_METHOD_TO_CLI_CHAIN[method]) {
    const cliChain = SIGN_TX_METHOD_TO_CLI_CHAIN[method];
    const txPayload =
      params.transaction && typeof params.transaction === 'object' && !params.networkPassphrase
        ? (params.transaction as Record<string, unknown>)
        : (() => {
            const { path: _p, ...rest } = params;
            return rest;
          })();
    return {
      result: await cli.signTransaction(
        {
          chain: cliChain,
          path: params.path,
          transaction: txPayload,
        },
        callOpts
      ),
    };
  }

  return { unsupportedReason: `方法 "${method}" 未在 onekey-hw CLI 中映射` };
}

async function runSecurityCheckSuite(ctx: SuiteContext): Promise<CaseResult[]> {
  const { config, device, log } = ctx;
  const dataset = loadSecurityCheckDataset();
  const methodFilter = config.methods?.map(m => m.toLowerCase());
  const chainFilter = config.chains?.map(c => c.toLowerCase());
  const results: CaseResult[] = [];
  const sdkFallbackQueue: Array<{
    caseId: string;
    method: string;
    coinTypeKey: string;
    cliChain: string;
    casePath?: string;
    params: Record<string, any>;
    expectedSuccess: boolean;
  }> = [];

  for (const entry of dataset.cases) {
    if (methodFilter && !methodFilter.includes(entry.method.toLowerCase())) continue;

    const cliChain =
      SIGN_TX_METHOD_TO_CLI_CHAIN[entry.method] ||
      SIGN_MSG_METHOD_TO_CLI_CHAIN[entry.method] ||
      entry.method.replace(/(SignTransaction|SignMessage.*|SignSchnorr|SignProof|SignOffchain.*)$/, '').toLowerCase();
    if (chainFilter && !chainFilter.includes(cliChain)) continue;

    if (!entry.baseParams) {
      results.push({
        id: `security-check:${entry.method}`,
        suite: 'security-check',
        name: entry.method,
        method: entry.method,
        chain: cliChain,
        status: 'SKIP',
        durationMs: 0,
        reason: '安全检查数据集缺少 baseParams 配置',
      });
      continue;
    }

    for (const [coinTypeKey, baseExpected] of Object.entries(entry.expected)) {
      const mergedRaw = { ...entry.baseParams, ...(entry.extraParams || {}) };
      const params = replaceCoinTypeDeep(mergedRaw, dataset.coinTypeMark, coinTypeKey);
      const caseId = `security-check:${entry.method}:coinType=${coinTypeKey}`;

      // Check Protocol V1/V2 gate + device plugin overrides
      const compat = evaluateCompatibility(
        {
          deviceType: device.deviceType,
          protocol: device.protocol,
          method: entry.method,
          key: coinTypeKey,
          params,
          securityChecksDisabled: config.securityChecksDisabled,
        },
        baseExpected
      );

      const casePath =
        typeof params.path === 'string'
          ? params.path
          : typeof params.inputs?.[0]?.path === 'string'
          ? String(params.inputs[0].path)
          : undefined;

      // On Protocol V2, V1-only methods or unregistered firmware handlers are skipped outright
      if (compat.ruleId === 'protocol-v2-unsupported' || compat.ruleId === 'neo-unregistered-v2-handlers') {
        log(`  [SKIP] ${entry.method} (coinType=${coinTypeKey}) -> ${compat.reason}`);
        results.push({
          id: caseId,
          suite: 'security-check',
          name: `${entry.method} [coinType=${coinTypeKey}]`,
          method: entry.method,
          chain: cliChain,
          path: casePath,
          status: 'SKIP',
          durationMs: 0,
          reason: compat.reason,
        });
        continue;
      }

      const expectedSuccess = compat.expectedSuccess;

      // In --readonly mode, only run negative (expected=false) checks since firmware rejects them before user signing!
      if (config.readonlyOnly && expectedSuccess) {
        results.push({
          id: caseId,
          suite: 'security-check',
          name: `${entry.method} [coinType=${coinTypeKey}]`,
          method: entry.method,
          chain: cliChain,
          path: casePath,
          status: 'SKIP',
          durationMs: 0,
          expected: '允许签名（成功）',
          reason: '已启用 --readonly 过滤，跳过正向签名用例（仅执行异常 coinType 拒绝校验）',
        });
        continue;
      }

      if (config.dryRun) {
        results.push({
          id: caseId,
          suite: 'security-check',
          name: `${entry.method} [coinType=${coinTypeKey}]`,
          method: entry.method,
          chain: cliChain,
          path: casePath,
          status: 'SKIP',
          durationMs: 0,
          expected: expectedSuccess ? '允许签名（成功）' : '拒绝签名（报错拦截）',
          reason: '演练模式（dry-run）跳过硬件调用',
        });
        continue;
      }

      // Queue methods whose required SDK fields are omitted by stock onekey-hw CLI (e.g. aptosSignMessage / tronSignMessage)
      const cliSignCompat = checkCliSignParamCompatibility(entry.method);
      if (!cliSignCompat.supported) {
        sdkFallbackQueue.push({
          caseId,
          method: entry.method,
          coinTypeKey,
          cliChain,
          casePath,
          params,
          expectedSuccess,
        });
        continue;
      }

      const started = Date.now();
      const { unsupportedReason, result } = await runSecurityCheckCall(
        ctx,
        entry.method,
        params,
        expectedSuccess
      );
      await ctx.copilot.waitIdle();
      if (unsupportedReason) {
        sdkFallbackQueue.push({
          caseId,
          method: entry.method,
          coinTypeKey,
          cliChain,
          casePath,
          params,
          expectedSuccess,
        });
        continue;
      }

      const actualSuccess = Boolean(result?.ok);
      const passed = actualSuccess === expectedSuccess;
      log(
        `  [${passed ? 'PASS' : 'FAIL'}] ${entry.method} [coinType=${coinTypeKey}] expected=${
          expectedSuccess ? 'ALLOW' : 'REJECT'
        } actual=${actualSuccess ? 'ALLOW' : `REJECT(${result?.error || result?.errorCode})`} (${
          result?.durationMs ?? 0
        }ms)`
      );
      results.push({
        id: caseId,
        suite: 'security-check',
        name: `${entry.method} [coinType=${coinTypeKey}]`,
        method: entry.method,
        chain: cliChain,
        path: casePath,
        status: passed ? 'PASS' : 'FAIL',
        durationMs: Date.now() - started,
        expected: expectedSuccess ? '允许签名（成功）' : '拒绝签名（非法路径/coinType 拦截）',
        actual: actualSuccess ? '允许签名' : `拒绝签名：${result?.error || result?.errorCode}`,
        reason: passed
          ? undefined
          : `预期${expectedSuccess ? '允许签名' : '拒绝签名'}，实际${actualSuccess ? '允许签名' : '拒绝签名'}`,
        command: result?.command,
      });
    }
  }

  // Execute CLI-parameter-limited signing checks (e.g. aptosSignMessage, tronSignMessage) via persistent SDK
  if (sdkFallbackQueue.length > 0 && !config.dryRun) {
    log(
      `\n  [SDK 回退] 通过持久 Node-USB SDK 执行 ${sdkFallbackQueue.length} 项盲签安全检查用例...`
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
        if (!res.ok && res.errorCode === 415) {
          log(`  [SKIP] [SDK回退] ${fb.method} [coinType=${fb.coinTypeKey}] -> ${res.error}`);
          results.push({
            id: fb.caseId,
            suite: 'security-check',
            name: `${fb.method} [coinType=${fb.coinTypeKey}]（SDK 回退）`,
            method: fb.method,
            chain: fb.cliChain,
            path: fb.casePath,
            status: 'SKIP',
            durationMs: Date.now() - started,
            reason: res.error || '设备不支持该方法（code 415）',
            command: `sdk:${fb.method}`,
          });
          continue;
        }
        const actualSuccess = res.ok;
        const passed = actualSuccess === fb.expectedSuccess;
        log(
          `  [${passed ? 'PASS' : 'FAIL'}] [SDK回退] ${fb.method} [coinType=${fb.coinTypeKey}] expected=${
            fb.expectedSuccess ? 'ALLOW' : 'REJECT'
          } actual=${actualSuccess ? 'ALLOW' : `REJECT(${res.error || res.errorCode})`} (${res.durationMs}ms)`
        );
        results.push({
          id: fb.caseId,
          suite: 'security-check',
          name: `${fb.method} [coinType=${fb.coinTypeKey}]（SDK 回退）`,
          method: fb.method,
          chain: fb.cliChain,
          path: fb.casePath,
          status: passed ? 'PASS' : 'FAIL',
          durationMs: Date.now() - started,
          expected: fb.expectedSuccess ? '允许签名（成功）' : '拒绝签名（非法路径/coinType 拦截）',
          actual: actualSuccess ? '允许签名' : `拒绝签名：${res.error || res.errorCode}`,
          reason: passed
            ? undefined
            : `预期${fb.expectedSuccess ? '允许签名' : '拒绝签名'}，实际${actualSuccess ? '允许签名' : '拒绝签名'}`,
          command: `sdk:${fb.method}`,
        });
      }
    } finally {
      await session.dispose();
    }
  }

  return results;
}

export const securityCheckSuite: TestSuiteDefinition = {
  id: 'security-check',
  title: '安全检查与 CoinType 路径拦截矩阵',
  description:
    '运行 hardware-example 官方安全检查（blindSignature）矩阵，按设备兼容规则验证原生 coinType 放行与异常 coinType（60/999）拒绝拦截',
  category: 'security',
  interactive: true,
  run: runSecurityCheckSuite,
};
