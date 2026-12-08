import { createPassphraseSessionFromContext, type HeadlessPassphraseSession } from '../cli/passphraseSession';

import type { CaseResult, SuiteContext, TestSuiteDefinition } from '../types';

type SwitchChainMode = 'btc' | 'evm' | 'dot' | 'ada' | 'multi';

const SWITCH_CHAIN_MODES: Array<{ mode: SwitchChainMode; label: string }> = [
  { mode: 'btc', label: 'BTC (Secp256k1)' },
  { mode: 'evm', label: 'EVM (Secp256k1)' },
  { mode: 'dot', label: 'Polkadot (Ed25519)' },
  { mode: 'ada', label: 'Cardano (Shelley)' },
  { mode: 'multi', label: '多链混切 (BTC/EVM/DOT/ADA)' },
];

function buildAddressRequest(chain: 'btc' | 'evm' | 'dot' | 'ada'): {
  method: string;
  path: string;
  params: Record<string, unknown>;
} {
  if (chain === 'evm') {
    return {
      method: 'evmGetAddress',
      path: "m/44'/60'/0'/0/0",
      params: { path: "m/44'/60'/0'/0/0", showOnOneKey: false },
    };
  }
  if (chain === 'dot') {
    return {
      method: 'polkadotGetAddress',
      path: "m/44'/354'/0'/0'/0'",
      params: {
        path: "m/44'/354'/0'/0'/0'",
        prefix: '0',
        network: 'polkadot',
        showOnOneKey: false,
      },
    };
  }
  if (chain === 'ada') {
    return {
      method: 'cardanoGetAddress',
      path: "m/1852'/1815'/0'/0/0",
      params: {
        addressParameters: {
          addressType: 0,
          path: "m/1852'/1815'/0'/0/0",
          stakingPath: "m/1852'/1815'/0'/2/0",
        },
        protocolMagic: 764824073,
        networkId: 1,
        derivationType: 1,
        address: '',
        showOnOneKey: false,
        isCheck: false,
      },
    };
  }
  return {
    method: 'btcGetAddress',
    path: "m/44'/0'/0'/0/0",
    params: { path: "m/44'/0'/0'/0/0", coin: 'btc', showOnOneKey: false },
  };
}

/**
 * Part A: Exact 1:1 port of expo-example/src/testTools/passphraseTest/TestSessionCountView.tsx
 * Repeatedly creates hidden wallets `$A& b1`, `$A& b2`, ... and re-verifies every prior slot
 * with allowPassphraseInput=false until hardware evicts the oldest LRU session slot.
 */
async function runSessionCountStressTest(
  session: HeadlessPassphraseSession,
  log: (msg: string) => void,
  maxProbeSlots = 16
): Promise<CaseResult[]> {
  const results: CaseResult[] = [];
  const startedAll = Date.now();
  const req = buildAddressRequest('btc');

  const wallets: Array<{
    walletName: string;
    passphrase: string;
    passphraseState: string;
    address: string;
  }> = [];

  log('  [阶段 A] Passphrase Session 最大容量与 LRU 淘汰压测（TestSessionCountView）...');
  let evictedAtCount: number | null = null;
  let mismatchError: string | null = null;

  for (let round = 1; round <= maxProbeSlots; round += 1) {
    const walletName = `Wallet-${round}`;
    const passphrase = `$A& b${round}`;

    const openRes = await session.openPassphraseWallet(passphrase, {
      useEmptyPassphrase: false,
      initSession: true,
    });
    if (!openRes.ok || !openRes.passphraseState) {
      mismatchError = `创建 ${walletName} 失败：${openRes.error}`;
      log(`  [FAIL] ${mismatchError}`);
      break;
    }

    const addrRes = await session.callMethod(
      req.method,
      {
        ...req.params,
        passphraseState: openRes.passphraseState,
        useEmptyPassphrase: false,
      },
      { passphrase, allowPassphraseInput: false }
    );

    if (!addrRes.ok || !addrRes.payload?.address) {
      mismatchError = `查询新建 ${walletName} 地址失败：${addrRes.error}`;
      log(`  [FAIL] ${mismatchError}`);
      break;
    }

    const newAddr = String(addrRes.payload.address);
    const duplicate = wallets.find(w => w.address === newAddr);
    if (duplicate) {
      mismatchError = `${walletName} 与 ${duplicate.walletName} 派生了相同地址 ${newAddr}`;
      log(`  [FAIL] ${mismatchError}`);
      break;
    }

    log(`  [Session #${round}] 创建 ${walletName} (Passphrase="${passphrase}") -> BTC=${newAddr}`);

    // Re-verify all previously cached sessions in reverse order (newest -> oldest) with allowPassphraseInput=false
    let evicted = false;
    for (const prev of [...wallets].reverse()) {
      const checkRes = await session.callMethod(
        req.method,
        {
          ...req.params,
          passphraseState: prev.passphraseState,
          useEmptyPassphrase: false,
        },
        { passphrase: '', allowPassphraseInput: false }
      );

      if (checkRes.passphraseRequested) {
        evicted = true;
        evictedAtCount = wallets.length;
        log(
          `  [PASS] 创建第 ${round} 个 Session 后，最旧槽位 ${prev.walletName} 触发淘汰（硬件实测最大并发 Passphrase Session 数 = ${evictedAtCount}）`
        );
        break;
      }

      if (!checkRes.ok) {
        mismatchError = `回查缓存槽位 ${prev.walletName} 失败：${checkRes.error}`;
        log(`  [FAIL] ${mismatchError}`);
        break;
      }

      const actualAddr = String(checkRes.payload?.address || '');
      if (actualAddr !== prev.address) {
        mismatchError = `缓存槽位 ${prev.walletName} 地址漂移：实际=${actualAddr}，预期=${prev.address}`;
        log(`  [FAIL] ${mismatchError}`);
        break;
      }
    }

    if (mismatchError || evicted) {
      break;
    }

    wallets.push({
      walletName,
      passphrase,
      passphraseState: openRes.passphraseState,
      address: newAddr,
    });
  }

  const passed = !mismatchError && (evictedAtCount !== null || wallets.length >= maxProbeSlots);
  results.push({
    id: 'passphrase-session:session-count',
    suite: 'passphrase-session',
    name: 'Passphrase Session 最大并发容量与 LRU 淘汰压测',
    method: 'getPassphraseState',
    chain: 'btc',
    path: req.path,
    status: passed ? 'PASS' : 'FAIL',
    durationMs: Date.now() - startedAll,
    expected: '新槽位地址唯一、缓存命中期间无漂移，超容量后准确淘汰最旧会话',
    actual:
      evictedAtCount !== null
        ? `实测最大并发 Passphrase Session 槽位数 = ${evictedAtCount}（第 ${evictedAtCount + 1} 个触发最旧槽位 LRU 淘汰）`
        : `连续验证 ${wallets.length} 个并发 Session 均未淘汰且全部命中`,
    reason: mismatchError || undefined,
  });

  return results;
}

/**
 * Part B: Exact 1:1 port of expo-example/src/testTools/passphraseTest/TestSwitchPassphraseWallet.tsx
 * Creates standard + hidden wallets and verifies sequential AND random switching across BTC/EVM/DOT/ADA/MultiChain.
 */
async function runSwitchPassphraseWalletsTest(
  session: HeadlessPassphraseSession,
  log: (msg: string) => void,
  modes: Array<{ mode: SwitchChainMode; label: string }>,
  walletCount = 5,
  switchRounds = 10
): Promise<CaseResult[]> {
  const results: CaseResult[] = [];
  log(
    `  [阶段 B] 多隐藏钱包反复切换测试（TestSwitchPassphraseWallet：${modes.length} 组模式 × ${walletCount} 钱包 × 顺序 ${switchRounds} 次 + 随机 ${switchRounds} 次）...`
  );

  for (const { mode, label } of modes) {
    const modeStart = Date.now();
    const wallets: Array<{
      id: string;
      chain: 'btc' | 'evm' | 'dot' | 'ada';
      method: string;
      path: string;
      params: Record<string, unknown>;
      passphrase: string;
      useEmptyPassphrase: boolean;
      passphraseState?: string;
      address: string;
    }> = [];

    let initError: string | null = null;
    for (let i = 0; i < walletCount; i += 1) {
      const chain: 'btc' | 'evm' | 'dot' | 'ada' =
        mode === 'multi' ? (['btc', 'evm', 'dot', 'ada'][i % 4] as 'btc' | 'evm' | 'dot' | 'ada') : mode;
      const req = buildAddressRequest(chain);
      const isStandard = i === 0;
      const passphrase = isStandard ? '' : `${mode}-${i}`;

      const openRes = await session.openPassphraseWallet(passphrase, {
        useEmptyPassphrase: isStandard,
        initSession: true,
      });
      if (!openRes.ok) {
        initError = `${label} 初始化 Wallet-${i} 失败：${openRes.error}`;
        break;
      }

      const passphraseState = isStandard ? undefined : openRes.passphraseState;
      const addrRes = await session.callMethod(
        req.method,
        {
          ...req.params,
          passphraseState,
          useEmptyPassphrase: isStandard,
        },
        { passphrase }
      );
      if (!addrRes.ok || !addrRes.payload?.address) {
        initError = `${label} 获取 Wallet-${i} 初始地址失败：${addrRes.error}`;
        break;
      }

      wallets.push({
        id: `Wallet-${i}`,
        chain,
        method: req.method,
        path: req.path,
        params: req.params,
        passphrase,
        useEmptyPassphrase: isStandard,
        passphraseState,
        address: String(addrRes.payload.address),
      });
    }

    if (initError) {
      log(`  [FAIL] ${initError}`);
      results.push({
        id: `passphrase-session:switch:${mode}`,
        suite: 'passphrase-session',
        name: `多隐藏钱包切换（${label}）`,
        method: mode === 'multi' ? 'multiGetAddress' : buildAddressRequest(mode).method,
        chain: mode,
        status: 'FAIL',
        durationMs: Date.now() - modeStart,
        reason: initError,
      });
      continue;
    }

    // Run both sequential (switchRounds) AND deterministic pseudo-random (switchRounds) switches
    const plan: Array<{ phase: '顺序' | '随机'; walletIdx: number }> = [];
    for (let k = 0; k < switchRounds; k += 1) {
      plan.push({ phase: '顺序', walletIdx: k % walletCount });
    }
    let rng = 1337 + mode.length * 97;
    for (let k = 0; k < switchRounds; k += 1) {
      rng = (rng * 1103515245 + 12345) & 0x7fffffff;
      plan.push({ phase: '随机', walletIdx: rng % walletCount });
    }

    let switchError: string | null = null;
    let passedSwitches = 0;
    for (let stepIdx = 0; stepIdx < plan.length; stepIdx += 1) {
      const { phase, walletIdx } = plan[stepIdx];
      const w = wallets[walletIdx];
      const res = await session.callMethod(
        w.method,
        {
          ...w.params,
          passphraseState: w.passphraseState,
          useEmptyPassphrase: w.useEmptyPassphrase,
        },
        { passphrase: w.passphrase }
      );

      if (!res.ok) {
        switchError = `[${phase}第${stepIdx + 1}次] 切换至 ${w.id} (${w.method}) 失败：${res.error}`;
        break;
      }
      const actualAddr = String(res.payload?.address || '');
      if (actualAddr !== w.address) {
        switchError = `[${phase}第${stepIdx + 1}次] ${w.id} 地址串台：实际=${actualAddr}，预期=${w.address}`;
        break;
      }
      passedSwitches += 1;
    }

    const ok = !switchError;
    log(
      `  [${ok ? 'PASS' : 'FAIL'}] 多隐藏钱包切换（${label}）：${passedSwitches}/${plan.length} 次（顺序 ${switchRounds} + 随机 ${switchRounds}）${
        ok ? '全部一致' : ` — ${switchError}`
      } (${Date.now() - modeStart}ms)`
    );
    results.push({
      id: `passphrase-session:switch:${mode}`,
      suite: 'passphrase-session',
      name: `多隐藏钱包切换（${label}，顺序 ${switchRounds} 次 + 随机 ${switchRounds} 次）`,
      method: mode === 'multi' ? 'multiGetAddress' : buildAddressRequest(mode).method,
      chain: mode,
      status: ok ? 'PASS' : 'FAIL',
      durationMs: Date.now() - modeStart,
      expected: `${walletCount} 个钱包（含标准钱包）反复切换 ${plan.length} 次地址零串台`,
      actual: ok ? `${passedSwitches}/${plan.length} 次切换全部精确匹配` : undefined,
      reason: switchError || undefined,
    });
  }

  return results;
}

async function runPassphraseSessionSuite(ctx: SuiteContext): Promise<CaseResult[]> {
  const { config, copilot, log } = ctx;
  const chainFilter = config.chains?.map(c => c.toLowerCase());
  const activeModes = chainFilter
    ? SWITCH_CHAIN_MODES.filter(m => chainFilter.includes(m.mode))
    : SWITCH_CHAIN_MODES;

  if (config.dryRun) {
    return [
      {
        id: 'passphrase-session:session-count',
        suite: 'passphrase-session',
        name: 'Passphrase Session 最大并发容量与 LRU 淘汰压测',
        method: 'getPassphraseState',
        chain: 'btc',
        status: 'SKIP',
        durationMs: 0,
        reason: '演练模式（dry-run）跳过硬件调用',
      },
      ...activeModes.map(m => ({
        id: `passphrase-session:switch:${m.mode}`,
        suite: 'passphrase-session',
        name: `多隐藏钱包切换（${m.label}，顺序 10 次 + 随机 10 次）`,
        method: m.mode === 'multi' ? 'multiGetAddress' : buildAddressRequest(m.mode).method,
        chain: m.mode,
        status: 'SKIP' as const,
        durationMs: 0,
        reason: '演练模式（dry-run）跳过硬件调用',
      })),
    ];
  }

  const results: CaseResult[] = [];
  const session = createPassphraseSessionFromContext(ctx);
  await session.connect();

  try {
    const enableStart = Date.now();
    const enableRes = await session.setPassphraseProtection(true);
    results.push({
      id: 'passphrase-session:enable',
      suite: 'passphrase-session',
      name: '开启设备 Passphrase 保护',
      method: 'deviceSettings',
      status: enableRes.ok ? 'PASS' : 'FAIL',
      durationMs: Date.now() - enableStart,
      reason: enableRes.ok ? undefined : enableRes.error,
    });
    if (!enableRes.ok) {
      log(`  [FAIL] 开启 Passphrase 保护失败：${enableRes.error}`);
      return results;
    }

    const countCases = await runSessionCountStressTest(session, log, 16);
    results.push(...countCases);

    const switchCases = await runSwitchPassphraseWalletsTest(session, log, activeModes, 5, 10);
    results.push(...switchCases);
  } finally {
    if (!config.keepPassphraseEnabled && session.passphraseProtection === true) {
      await session.setPassphraseProtection(false).catch(() => undefined);
    }
    await session.dispose();
    await copilot.parkArm();
  }

  return results;
}

export const hiddenWalletSessionSuite: TestSuiteDefinition = {
  id: 'passphrase-session',
  title: 'Passphrase Session 容量压测与多隐藏钱包切换测试',
  description:
    '对应 expo-example/passphrase-test：完整执行 Session 最大并发数量与 LRU 淘汰压测（TestSessionCountView）及 BTC/EVM/DOT/ADA/多链隐藏钱包顺序与随机反复切换校验（TestSwitchPassphraseWallet）',
  category: 'wallet',
  interactive: true,
  run: runPassphraseSessionSuite,
};
