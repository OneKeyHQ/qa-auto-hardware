import { createPassphraseSessionFromContext } from './passphraseSession';

import type { SuiteContext } from '../types';

export interface SdkBatchRequestItem {
  /** Optional explicit SDK method name (e.g. 'evmGetAddress', 'btcGetPublicKey'). */
  method?: string;
  /** CLI chain identifier (e.g. 'evm', 'btc', 'sol', 'cardano', 'polkadot'). */
  chain: string;
  /** Derivation path (e.g. "m/44'/60'/0'/0/0"). */
  path: string;
  /** Whether to require on-device confirmation (defaults to false for silent batching). */
  showOnOneKey?: boolean;
  /** Optional extra SDK params from official datasets (overrides chain defaults). */
  extraParams?: Record<string, unknown>;
}

export interface SdkBatchItemResult {
  ok: boolean;
  payload?: Record<string, any>;
  error?: string;
  errorCode?: number | string;
  durationMs: number;
  command: string;
}

export interface SdkBatchOptions {
  /** Max items per SDK `{ bundle }` request (default: 25). */
  chunkSize?: number;
  /** Whether to log per-method bundle timing summaries (default: false). */
  logBatchTiming?: boolean;
}

const CHAIN_ALIASES: Record<string, string> = {
  ethereum: 'evm',
  eth: 'evm',
  bitcoin: 'btc',
  solana: 'sol',
  dot: 'polkadot',
  ada: 'cardano',
  atom: 'cosmos',
  apt: 'aptos',
  ripple: 'xrp',
  xlm: 'stellar',
  fil: 'filecoin',
  ckb: 'nervos',
  alph: 'alephium',
  cfx: 'conflux',
  stc: 'starcoin',
  xem: 'nem',
  bfc: 'benfen',
};

const CLI_CHAIN_TO_ADDRESS_METHOD: Record<string, string> = {
  evm: 'evmGetAddress',
  btc: 'btcGetAddress',
  sol: 'solGetAddress',
  tron: 'tronGetAddress',
  cosmos: 'cosmosGetAddress',
  cardano: 'cardanoGetAddress',
  polkadot: 'polkadotGetAddress',
  aptos: 'aptosGetAddress',
  sui: 'suiGetAddress',
  near: 'nearGetAddress',
  xrp: 'xrpGetAddress',
  stellar: 'stellarGetAddress',
  ton: 'tonGetAddress',
  filecoin: 'filecoinGetAddress',
  kaspa: 'kaspaGetAddress',
  algo: 'algoGetAddress',
  conflux: 'confluxGetAddress',
  nervos: 'nervosGetAddress',
  alephium: 'alephiumGetAddress',
  neo: 'neoGetAddress',
  starcoin: 'starcoinGetAddress',
  nem: 'nemGetAddress',
  dnx: 'dnxGetAddress',
  scdo: 'scdoGetAddress',
  benfen: 'benfenGetAddress',
  nexa: 'nexaGetAddress',
};

const CLI_CHAIN_TO_PUBKEY_METHOD: Record<string, string> = {
  evm: 'evmGetPublicKey',
  btc: 'btcGetPublicKey',
  aptos: 'aptosGetPublicKey',
  cosmos: 'cosmosGetPublicKey',
  sui: 'suiGetPublicKey',
  starcoin: 'starcoinGetPublicKey',
  nostr: 'nostrGetPublicKey',
  benfen: 'benfenGetPublicKey',
  cardano: 'cardanoGetPublicKey',
};

function normalizeChain(chain: string): string {
  const key = chain.toLowerCase().trim();
  return CHAIN_ALIASES[key] || key;
}

/**
 * Mirrors packages/hd-cli/src/chains.ts `resolveGetAddress` defaults so direct SDK bundle
 * calls produce 100% identical hardware requests and addresses as `onekey-hw get-address`.
 */
function buildSdkAddressCall(item: SdkBatchRequestItem): {
  method: string;
  params: Record<string, unknown>;
} {
  const chain = normalizeChain(item.chain);
  const method = item.method || CLI_CHAIN_TO_ADDRESS_METHOD[chain];
  if (!method) {
    throw new Error(`未找到链 "${item.chain}" 对应的 SDK GetAddress 方法`);
  }

  const showOnOneKey = Boolean(item.showOnOneKey ?? false);
  const extra = item.extraParams ? { ...item.extraParams } : {};

  let defaults: Record<string, unknown>;
  switch (method) {
    case 'btcGetAddress':
      defaults = { path: item.path, coin: 'btc', showOnOneKey };
      break;
    case 'cardanoGetAddress':
      defaults = {
        addressParameters: { path: item.path, addressType: 0 },
        networkId: 1,
        protocolMagic: 764824073,
        derivationType: 1,
        showOnOneKey,
      };
      break;
    case 'polkadotGetAddress':
      defaults = { path: item.path, prefix: 0, network: 'polkadot', showOnOneKey };
      break;
    case 'kaspaGetAddress':
      defaults = { path: item.path, prefix: 'kaspa', showOnOneKey };
      break;
    case 'nervosGetAddress':
      defaults = { path: item.path, network: 'ckb', showOnOneKey };
      break;
    case 'alephiumGetAddress':
      defaults = { path: item.path, group: 0, showOnOneKey };
      break;
    case 'nemGetAddress':
      defaults = { path: item.path, network: 104, showOnOneKey };
      break;
    case 'nexaGetAddress':
      defaults = { path: item.path, prefix: 'nexa', showOnOneKey };
      break;
    default:
      defaults = { path: item.path, showOnOneKey };
      break;
  }

  // Merge extra dataset params cleanly while guaranteeing resolved concrete path & showOnOneKey
  const merged: Record<string, unknown> = { ...defaults, ...extra, showOnOneKey };
  if (method === 'cardanoGetAddress') {
    delete merged.path;
    const ap: Record<string, unknown> =
      merged.addressParameters && typeof merged.addressParameters === 'object'
        ? { ...(merged.addressParameters as Record<string, unknown>) }
        : { addressType: 0 };
    if (item.path) {
      ap.path = item.path;
    }
    merged.addressParameters = ap;
  } else if (item.path) {
    merged.path = item.path;
  }

  return { method, params: merged };
}

/**
 * Mirrors packages/hd-cli/src/chains.ts `resolveGetPublicKey` defaults (plus address-based
 * pubkey methods `polkadotGetAddress` / `xrpGetAddress` used in official BIP39 pubkey datasets).
 */
function buildSdkPubkeyCall(item: SdkBatchRequestItem): {
  method: string;
  params: Record<string, unknown>;
} {
  if (item.method === 'polkadotGetAddress' || item.method === 'xrpGetAddress') {
    return buildSdkAddressCall(item);
  }

  const chain = normalizeChain(item.chain);
  const method = item.method || CLI_CHAIN_TO_PUBKEY_METHOD[chain];
  if (!method) {
    throw new Error(`未找到链 "${item.chain}" 对应的 SDK GetPublicKey 方法`);
  }

  const showOnOneKey = Boolean(item.showOnOneKey ?? false);
  const extra = item.extraParams ? { ...item.extraParams } : {};

  let defaults: Record<string, unknown>;
  switch (method) {
    case 'btcGetPublicKey':
      defaults = { path: item.path, coin: 'btc', showOnOneKey };
      break;
    case 'cardanoGetPublicKey':
      defaults = { path: item.path, derivationType: 1, showOnOneKey };
      break;
    default:
      defaults = { path: item.path, showOnOneKey };
      break;
  }

  const merged: Record<string, unknown> = { ...defaults, ...extra, showOnOneKey };
  if (item.path) {
    merged.path = item.path;
  }
  return { method, params: merged };
}

async function runSdkBatchCore(
  ctx: SuiteContext,
  requests: SdkBatchRequestItem[],
  builder: (item: SdkBatchRequestItem) => { method: string; params: Record<string, unknown> },
  opts: SdkBatchOptions = {}
): Promise<SdkBatchItemResult[]> {
  if (requests.length === 0) return [];

  const chunkSize = Math.max(1, opts.chunkSize ?? 25);
  const results: SdkBatchItemResult[] = new Array(requests.length);

  // Build resolved SDK calls and group by (method, showOnOneKey) while preserving caller index
  interface IndexedCall {
    index: number;
    method: string;
    params: Record<string, unknown>;
    showOnOneKey: boolean;
  }

  const groupOrder: string[] = [];
  const groups = new Map<string, IndexedCall[]>();

  for (let i = 0; i < requests.length; i += 1) {
    const req = requests[i];
    try {
      const built = builder(req);
      const showOnOneKey = Boolean(req.showOnOneKey ?? false);
      const groupKey = `${built.method}::${showOnOneKey ? '1' : '0'}`;
      let arr = groups.get(groupKey);
      if (!arr) {
        arr = [];
        groups.set(groupKey, arr);
        groupOrder.push(groupKey);
      }
      arr.push({ index: i, method: built.method, params: built.params, showOnOneKey });
    } catch (err) {
      results[i] = {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        durationMs: 0,
        command: `sdk-batch:${req.method || req.chain}`,
      };
    }
  }

  const session = createPassphraseSessionFromContext(ctx);
  await session.connect();

  try {
    // Resolve passphrase common params once for the entire persistent session
    let passphraseState = ctx.config.passphraseState;
    const explicitPassphrase = ctx.config.passphrase ?? '';
    let useEmptyPassphrase = !passphraseState && explicitPassphrase.length === 0;

    if (!passphraseState && session.passphraseProtection === true) {
      const opened = await session.openPassphraseWallet(explicitPassphrase, {
        useEmptyPassphrase,
        initSession: true,
      });
      if (opened.ok && !useEmptyPassphrase && opened.passphraseState) {
        passphraseState = opened.passphraseState;
      }
    }

    const commonParams: Record<string, unknown> = {
      useEmptyPassphrase,
      ...(passphraseState ? { passphraseState } : {}),
    };
    const callOpts = explicitPassphrase ? { passphrase: explicitPassphrase } : {};
    const singleOnlyMethods = new Set<string>();

    for (const groupKey of groupOrder) {
      const entries = groups.get(groupKey)!;
      if (entries.length === 0) continue;
      const { method, showOnOneKey } = entries[0];

      // Interactive showOnOneKey calls or single-item groups run directly on the persistent session
      if (showOnOneKey || entries.length === 1 || singleOnlyMethods.has(method)) {
        for (const entry of entries) {
          const res = await session.callMethod<Record<string, any>>(
            method,
            { ...entry.params, ...commonParams },
            callOpts
          );
          results[entry.index] = {
            ok: res.ok,
            payload: res.payload,
            error: res.error,
            errorCode: res.errorCode,
            durationMs: res.durationMs,
            command: `sdk:${method}`,
          };
        }
        continue;
      }

      // Chunk into native SDK `{ bundle: [...] }` calls (one USB round-trip sequence per chunk!)
      for (let offset = 0; offset < entries.length; offset += chunkSize) {
        const chunk = entries.slice(offset, offset + chunkSize);

        if (chunk.length === 1 || singleOnlyMethods.has(method)) {
          for (const entry of chunk) {
            const res = await session.callMethod<Record<string, any>>(
              method,
              { ...entry.params, ...commonParams },
              callOpts
            );
            results[entry.index] = {
              ok: res.ok,
              payload: res.payload,
              error: res.error,
              errorCode: res.errorCode,
              durationMs: res.durationMs,
              command: `sdk:${method}`,
            };
          }
          continue;
        }

        const bundleParams = chunk.map(c => c.params);
        const res = await session.callMethod<Array<Record<string, any>>>(
          method,
          {
            bundle: bundleParams,
            ...commonParams,
          },
          callOpts
        );

        if (res.ok && Array.isArray(res.payload) && res.payload.length === chunk.length) {
          const perItemMs = Math.max(1, Math.round(res.durationMs / chunk.length));
          if (opts.logBatchTiming) {
            ctx.log(
              `  [sdk-bundle] ${method} × ${chunk.length} 完成 (${res.durationMs}ms, 均 ${perItemMs}ms/条)`
            );
          }
          for (let k = 0; k < chunk.length; k += 1) {
            results[chunk[k].index] = {
              ok: true,
              payload: res.payload[k],
              durationMs: perItemMs,
              command: `sdk-bundle:${method}(${chunk.length})`,
            };
          }
          continue;
        }

        // Fast-fail if firmware explicitly reports UnsupportedMessage (code 415) for the whole method
        if (!res.ok && Number(res.errorCode) === 415) {
          const perItemMs = Math.max(1, Math.round(res.durationMs / chunk.length));
          for (let k = 0; k < chunk.length; k += 1) {
            results[chunk[k].index] = {
              ok: false,
              error: res.error,
              errorCode: res.errorCode,
              durationMs: perItemMs,
              command: `sdk-bundle:${method}(${chunk.length})`,
            };
          }
          continue;
        }

        // Graceful fallback: method does not support `bundle` OR one item inside the chunk failed
        // (e.g., boundary index code 802/803). Re-dispatch individually on the SAME persistent session!
        if (!Array.isArray(res.payload) && res.ok) {
          singleOnlyMethods.add(method);
        }
        for (const entry of chunk) {
          const singleRes = await session.callMethod<Record<string, any>>(
            method,
            { ...entry.params, ...commonParams },
            callOpts
          );
          results[entry.index] = {
            ok: singleRes.ok,
            payload: singleRes.payload,
            error: singleRes.error,
            errorCode: singleRes.errorCode,
            durationMs: singleRes.durationMs,
            command: `sdk:${method}`,
          };
        }
      }
    }
  } finally {
    await session.dispose();
    await ctx.copilot.waitIdle();
  }

  return results;
}

/**
 * Executes a batch of multi-chain address queries over ONE persistent Node-USB SDK session,
 * automatically grouping by SDK method into native `{ bundle: [...] }` calls (with automatic
 * per-item fallback on the same session if a method or single path fails).
 */
export async function batchGetAddressesViaSdk(
  ctx: SuiteContext,
  requests: SdkBatchRequestItem[],
  opts: SdkBatchOptions = {}
): Promise<SdkBatchItemResult[]> {
  return runSdkBatchCore(ctx, requests, buildSdkAddressCall, opts);
}

/**
 * Executes a batch of multi-chain public-key queries over ONE persistent Node-USB SDK session,
 * eliminating per-path CLI subprocess spawns (~12-15x faster than looping `onekey-hw get-public-key`).
 */
export async function batchGetPubkeysViaSdk(
  ctx: SuiteContext,
  requests: SdkBatchRequestItem[],
  opts: SdkBatchOptions = {}
): Promise<SdkBatchItemResult[]> {
  return runSdkBatchCore(ctx, requests, buildSdkPubkeyCall, opts);
}
