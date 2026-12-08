import { evaluateCompatibility } from '../devices/compatibility';

import type { CaseResult, SuiteContext, TestSuiteDefinition } from '../types';

const SCOPE_LABELS: Record<'runtime' | 'settings' | 'firmware', string> = {
  runtime: '运行状态 / runtime',
  settings: '设备设置 / settings',
  firmware: '固件信息 / firmware',
};

async function runDeviceInfoSuite(ctx: SuiteContext): Promise<CaseResult[]> {
  const results: CaseResult[] = [];
  const { cli, device, config, log } = ctx;

  // 1. search
  {
    const started = Date.now();
    if (config.dryRun) {
      results.push({
        id: 'device-info:search',
        suite: 'device-info',
        name: '设备搜索（USB/BLE）',
        method: 'searchDevices',
        status: 'SKIP',
        durationMs: 0,
        reason: '演练模式（dry-run）跳过硬件调用',
        command: 'onekey-hw search',
      });
    } else {
      const res = await cli.search();
      const found = Array.isArray(res.data?.payload) ? res.data.payload.length : 0;
      const passed = res.ok && found > 0;
      log(`  [${passed ? 'PASS' : 'FAIL'}] search -> 发现 ${found} 台设备 (${res.durationMs}ms)`);
      results.push({
        id: 'device-info:search',
        suite: 'device-info',
        name: '设备搜索（USB/BLE）',
        method: 'searchDevices',
        status: passed ? 'PASS' : 'FAIL',
        durationMs: Date.now() - started,
        actual: passed ? `发现 ${found} 台设备：${device.name} (${device.deviceType}/${device.protocol})` : undefined,
        reason: passed ? undefined : res.error || '未返回任何设备',
        command: res.command,
      });
    }
  }

  // 2. get-features
  {
    const started = Date.now();
    if (config.dryRun) {
      results.push({
        id: 'device-info:get-features',
        suite: 'device-info',
        name: '获取设备特性（get-features）',
        method: 'getFeatures',
        status: 'SKIP',
        durationMs: 0,
        reason: '演练模式（dry-run）跳过硬件调用',
        command: 'onekey-hw get-features',
      });
    } else {
      const res = await cli.getFeatures();
      const payload = res.data?.payload;
      const passed = res.ok && Boolean(payload?.deviceId || payload?.device_id || payload?.serialNo);
      log(
        `  [${passed ? 'PASS' : 'FAIL'}] get-features -> type=${payload?.deviceType ?? '?'}, fw=${payload?.firmwareVersion ?? '?'} (${res.durationMs}ms)`
      );
      results.push({
        id: 'device-info:get-features',
        suite: 'device-info',
        name: '获取设备特性（get-features）',
        method: 'getFeatures',
        status: passed ? 'PASS' : 'FAIL',
        durationMs: Date.now() - started,
        actual: passed
          ? `deviceType=${payload?.deviceType}, serial=${payload?.serialNo}, fw=${payload?.firmwareVersion}`
          : undefined,
        reason: passed ? undefined : res.error || '缺少设备特性字段',
        command: res.command,
      });
    }
  }

  // 3. get-state (runtime, settings, firmware)
  for (const scope of ['runtime', 'settings', 'firmware'] as const) {
    const started = Date.now();
    const id = `device-info:get-state:${scope}`;
    const caseName = `获取设备状态（${SCOPE_LABELS[scope]}）`;
    if (config.dryRun) {
      results.push({
        id,
        suite: 'device-info',
        name: caseName,
        method: 'getDeviceState',
        status: 'SKIP',
        durationMs: 0,
        reason: '演练模式（dry-run）跳过硬件调用',
        command: `onekey-hw get-state --scope ${scope}`,
      });
      continue;
    }
    const res = await cli.getState(scope);
    const payload = res.data?.payload;
    const passed = res.ok && Boolean(payload && typeof payload === 'object');
    log(`  [${passed ? 'PASS' : 'FAIL'}] get-state --scope ${scope} (${res.durationMs}ms)`);
    results.push({
      id,
      suite: 'device-info',
      name: caseName,
      method: 'getDeviceState',
      status: passed ? 'PASS' : 'FAIL',
      durationMs: Date.now() - started,
      actual: passed
        ? `protocol=${payload?.protocol ?? device.protocol}, fw=${payload?.versions?.firmware ?? device.firmwareVersion}`
        : undefined,
      reason: passed ? undefined : res.error || '设备状态返回为空',
      command: res.command,
    });
  }

  // 4. device-verify (V1 only; cleanly skipped on V2 devices like Neo/Pro2)
  {
    const compat = evaluateCompatibility({
      deviceType: device.deviceType,
      protocol: device.protocol,
      method: 'deviceVerify',
    });
    const started = Date.now();
    if (!compat.supported) {
      log(`  [SKIP] device-verify -> ${compat.reason}`);
      results.push({
        id: 'device-info:device-verify',
        suite: 'device-info',
        name: '设备真伪校验（device-verify）',
        method: 'deviceVerify',
        status: 'SKIP',
        durationMs: 0,
        reason: compat.reason,
        command: 'onekey-hw device-verify',
      });
    } else if (config.dryRun) {
      results.push({
        id: 'device-info:device-verify',
        suite: 'device-info',
        name: '设备真伪校验（device-verify）',
        method: 'deviceVerify',
        status: 'SKIP',
        durationMs: 0,
        reason: '演练模式（dry-run）跳过硬件调用',
        command: 'onekey-hw device-verify',
      });
    } else {
      const res = await cli.deviceVerify();
      const passed = res.ok;
      log(`  [${passed ? 'PASS' : 'FAIL'}] device-verify (${res.durationMs}ms)`);
      results.push({
        id: 'device-info:device-verify',
        suite: 'device-info',
        name: '设备真伪校验（device-verify）',
        method: 'deviceVerify',
        status: passed ? 'PASS' : 'FAIL',
        durationMs: Date.now() - started,
        actual: passed ? '真伪校验通过' : undefined,
        reason: passed ? undefined : res.error,
        command: res.command,
      });
    }
  }

  return results;
}

export const deviceInfoSuite: TestSuiteDefinition = {
  id: 'device-info',
  title: '设备发现与状态检查',
  description:
    '通过 onekey-hw CLI 验证设备搜索（search）、特性查询（get-features）、运行/设置/固件状态（get-state）及真伪校验（device-verify）',
  category: 'core',
  interactive: false,
  run: runDeviceInfoSuite,
};
