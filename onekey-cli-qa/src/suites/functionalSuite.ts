import type { CaseResult, SuiteContext, TestSuiteDefinition } from '../types';

async function runFunctionalSuite(ctx: SuiteContext): Promise<CaseResult[]> {
  const { config, cli, log } = ctx;
  const results: CaseResult[] = [];

  const checks: Array<{
    id: string;
    name: string;
    method: string;
    cmdPreview: string;
    exec: () => ReturnType<typeof cli.firmwareCheck>;
  }> = [
    {
      id: 'functional:firmware-check',
      name: '固件版本更新检查（firmware-check）',
      method: 'checkFirmwareRelease',
      cmdPreview: 'onekey-hw firmware-check',
      exec: () => cli.firmwareCheck(),
    },
    {
      id: 'functional:firmware-check-all',
      name: '全组件固件检查（系统/BLE/Bootloader）',
      method: 'checkAllFirmwareRelease',
      cmdPreview: 'onekey-hw firmware-check-all',
      exec: () => cli.firmwareCheckAll(),
    },
    {
      id: 'functional:bootloader-check',
      name: 'Bootloader 版本检查（bootloader-check）',
      method: 'checkBootloaderRelease',
      cmdPreview: 'onekey-hw bootloader-check',
      exec: () => cli.bootloaderCheck(),
    },
  ];

  for (const check of checks) {
    if (config.dryRun) {
      results.push({
        id: check.id,
        suite: 'functional',
        name: check.name,
        method: check.method,
        status: 'SKIP',
        durationMs: 0,
        reason: '演练模式（dry-run）跳过硬件调用',
        command: check.cmdPreview,
      });
      continue;
    }

    const started = Date.now();
    const res = await check.exec();
    const passed = res.ok;
    const status = passed ? 'PASS' : res.errorCode === 415 ? 'SKIP' : 'FAIL';
    const summary = passed
      ? JSON.stringify(res.data?.payload ?? 'ok').slice(0, 90)
      : res.error || '执行失败';
    log(`  [${status}] ${check.name} -> ${summary} (${res.durationMs}ms)`);
    results.push({
      id: check.id,
      suite: 'functional',
      name: check.name,
      method: check.method,
      status,
      durationMs: Date.now() - started,
      actual: passed ? summary : undefined,
      reason: passed ? undefined : res.error,
      command: res.command,
    });
  }

  // Optional lock device functional test (opt-in via --include-lock)
  if (config.includeLockTest) {
    if (config.dryRun) {
      results.push({
        id: 'functional:lock-device',
        suite: 'functional',
        name: '设备锁屏指令（lock）',
        method: 'deviceLock',
        status: 'SKIP',
        durationMs: 0,
        reason: '演练模式（dry-run）跳过硬件调用',
        command: 'onekey-hw lock',
      });
    } else {
      const started = Date.now();
      const res = await cli.lock();
      log(`  [${res.ok ? 'PASS' : 'FAIL'}] 设备锁屏 (${res.durationMs}ms)`);
      results.push({
        id: 'functional:lock-device',
        suite: 'functional',
        name: '设备锁屏指令（lock）',
        method: 'deviceLock',
        status: res.ok ? 'PASS' : 'FAIL',
        durationMs: Date.now() - started,
        actual: res.ok ? '已锁屏' : undefined,
        reason: res.ok ? undefined : res.error,
        command: res.command,
      });
    }
  } else {
    results.push({
      id: 'functional:lock-device',
      suite: 'functional',
      name: '设备锁屏指令（lock）',
      method: 'deviceLock',
      status: 'SKIP',
      durationMs: 0,
      reason: '默认跳过（需显式传入 --include-lock 启用设备锁屏测试）',
      command: 'onekey-hw lock',
    });
  }

  return results;
}

export const functionalSuite: TestSuiteDefinition = {
  id: 'functional',
  title: '设备功能与固件版本检查',
  description:
    '执行非破坏性设备功能检查（firmware-check、firmware-check-all、bootloader-check 及可选设备锁屏检查）',
  category: 'functional',
  interactive: false,
  run: runFunctionalSuite,
};
