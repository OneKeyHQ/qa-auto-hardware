import type { CaseResult, SuiteContext, TestSuiteDefinition } from '../types';

async function runPassphraseSuite(ctx: SuiteContext): Promise<CaseResult[]> {
  const { config, cli, log } = ctx;
  const results: CaseResult[] = [];

  if (config.dryRun) {
    return [
      {
        id: 'passphrase:standard-determinism',
        suite: 'passphrase',
        name: '标准钱包跨会话地址一致性（EVM/BTC/SOL）',
        method: 'batchGetAddress',
        status: 'SKIP',
        durationMs: 0,
        reason: '演练模式（dry-run）跳过硬件调用',
      },
      {
        id: 'passphrase:hidden-isolation',
        suite: 'passphrase',
        name: '隐藏钱包与标准钱包地址隔离',
        method: 'getPassphraseState',
        status: 'SKIP',
        durationMs: 0,
        reason: '演练模式（dry-run）跳过硬件调用',
      },
    ];
  }

  const probeBundle = [
    { chain: 'evm', path: "m/44'/60'/0'/0/0", showOnDevice: false },
    { chain: 'btc', path: "m/84'/0'/0'/0/0", showOnDevice: false },
    { chain: 'sol', path: "m/44'/501'/0'/0'", showOnDevice: false },
  ];

  // 1. Standard wallet query (--use-empty-passphrase)
  const started1 = Date.now();
  const stdRes1 = await cli.batchGetAddress(probeBundle, {
    useEmptyPassphrase: true,
    passphraseState: undefined,
  });
  const stdAddrs1 = (stdRes1.data?.addresses || []).map((a: any) => String(a?.payload?.address || ''));
  const ok1 = stdRes1.ok && stdAddrs1.length === 3 && stdAddrs1.every(Boolean);

  // Query twice to ensure deterministic repeatability across USB sessions
  const stdRes2 = ok1
    ? await cli.batchGetAddress(probeBundle, {
        useEmptyPassphrase: true,
        passphraseState: undefined,
      })
    : undefined;
  const stdAddrs2 = (stdRes2?.data?.addresses || []).map((a: any) => String(a?.payload?.address || ''));
  const deterministic =
    ok1 &&
    Boolean(stdRes2?.ok) &&
    stdAddrs1.every((addr: string, idx: number) => addr === stdAddrs2[idx]);

  log(
    `  [${deterministic ? 'PASS' : 'FAIL'}] 标准钱包地址一致性 -> EVM=${stdAddrs1[0] || '?'} (${
      Date.now() - started1
    }ms)`
  );
  results.push({
    id: 'passphrase:standard-determinism',
    suite: 'passphrase',
    name: '标准钱包跨会话地址一致性（EVM/BTC/SOL）',
    method: 'batchGetAddress',
    status: deterministic ? 'PASS' : 'FAIL',
    durationMs: Date.now() - started1,
    actual: deterministic ? stdAddrs1.join(' | ') : undefined,
    reason: deterministic ? undefined : stdRes1.error || stdRes2?.error || '标准钱包两次查询地址不一致',
    command: stdRes1.command,
  });

  // 2. If user supplied --passphrase-state, verify hidden wallet derives distinct addresses!
  if (config.passphraseState) {
    const started2 = Date.now();
    const hidRes = await cli.batchGetAddress(probeBundle, {
      useEmptyPassphrase: false,
      passphraseState: config.passphraseState,
    });
    const hidAddrs = (hidRes.data?.addresses || []).map((a: any) => String(a?.payload?.address || ''));
    const allDifferent =
      hidRes.ok &&
      hidAddrs.length === 3 &&
      hidAddrs.every((addr: string, idx: number) => addr.length > 0 && addr !== stdAddrs1[idx]);

    log(
      `  [${allDifferent ? 'PASS' : 'FAIL'}] 隐藏钱包隔离校验 (passphraseState) -> EVM=${hidAddrs[0] || '?'}`
    );
    results.push({
      id: 'passphrase:hidden-isolation',
      suite: 'passphrase',
      name: '隐藏钱包与标准钱包地址隔离',
      method: 'batchGetAddress',
      status: allDifferent ? 'PASS' : 'FAIL',
      durationMs: Date.now() - started2,
      expected: '隐藏钱包 3 条链地址均应与标准钱包不同',
      actual: hidAddrs.join(' | '),
      reason: allDifferent ? undefined : hidRes.error || '隐藏钱包地址与标准钱包一致或查询失败',
      command: hidRes.command,
    });
  } else {
    log(
      '  [SKIP] 隐藏钱包隔离校验 -> 需传入 --passphrase-state <state>（可通过 "onekey-hw session connect" 获取）以验证隐藏钱包切换'
    );
    results.push({
      id: 'passphrase:hidden-isolation',
      suite: 'passphrase',
      name: '隐藏钱包与标准钱包地址隔离',
      method: 'getPassphraseState',
      status: 'SKIP',
      durationMs: 0,
      reason: '未传入 --passphrase-state <state>（需要已激活隐藏钱包会话状态）',
    });
  }

  return results;
}

export const hiddenWalletSuite: TestSuiteDefinition = {
  id: 'passphrase',
  title: 'Passphrase 与隐藏钱包会话隔离校验',
  description:
    '验证标准钱包跨 USB 会话地址派生的一致性；传入 --passphrase-state 时同步验证隐藏钱包与标准钱包的地址隔离',
  category: 'wallet',
  interactive: false,
  run: runPassphraseSuite,
};
