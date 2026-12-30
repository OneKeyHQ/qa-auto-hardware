import fs from 'node:fs';
import path from 'node:path';

import { REGRESSION_TIERS, resolveRegressionScenarios } from './scenarioCatalog';
import { RegressionWatchdog } from './watchdog';
import { summarizeSuite } from '../reporter/reportGenerator';
import { SUITE_MAP } from '../suites';

import type { RegressionScenarioDefinition, RegressionTier } from './scenarioCatalog';
import type { OneKeyCliClient } from '../cli/onekeyCli';
import type { DeviceCopilot } from '../copilot/mcpArmCopilot';
import type { DeviceInfo, RunConfig, SuiteResult } from '../types';

export type ScenarioRunStatus = 'PASS' | 'FAIL' | 'SKIP';

export interface RegressionScenarioResult {
  scenarioId: string;
  jiraKey?: string;
  title: string;
  group: string;
  status: ScenarioRunStatus;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  watchdogRestarted?: boolean;
  error?: string;
  counts: {
    total: number;
    passed: number;
    failed: number;
    skipped: number;
  };
  suites: SuiteResult[];
}

export interface RegressionReport {
  runId: string;
  tier: RegressionTier | 'custom' | 'retry';
  generatedAt: string;
  cliBin: string;
  transport: RunConfig['transport'];
  confirmMode: RunConfig['confirmMode'];
  dryRun: boolean;
  device: DeviceInfo;
  requestedScenarioIds: string[];
  totals: {
    scenarios: number;
    scenariosPassed: number;
    scenariosFailed: number;
    scenariosSkipped: number;
    casesTotal: number;
    casesPassed: number;
    casesFailed: number;
    casesSkipped: number;
    durationMs: number;
  };
  scenarios: RegressionScenarioResult[];
}

export interface RegressionCheckpoint {
  runId: string;
  tier: RegressionTier | 'custom' | 'retry';
  createdAt: string;
  updatedAt: string;
  device: DeviceInfo;
  requestedScenarioIds: string[];
  completedScenarios: Record<string, RegressionScenarioResult>;
}

export interface RegressionRunOptions {
  tier?: RegressionTier;
  scenarioIds?: string[];
  resumePath?: string;
  retryFailedPath?: string;
  stopOnFail?: boolean;
  autoRestartMcp?: boolean;
  skipPassphraseVariants?: boolean;
  baseConfig: RunConfig;
  device: DeviceInfo;
  cli: OneKeyCliClient;
  copilot: DeviceCopilot;
  log: (msg: string) => void;
}

function escapeMd(val?: string): string {
  if (!val) return '';
  return val.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)}s`;
  const mins = Math.floor(ms / 60_000);
  const secs = ((ms % 60_000) / 1000).toFixed(1);
  return `${mins}m ${secs}s`;
}

function formatScenarioStatus(status: ScenarioRunStatus): string {
  if (status === 'PASS') return '通过 (PASS)';
  if (status === 'FAIL') return '失败 (FAIL)';
  return '跳过 (SKIP)';
}

function loadPreviousCheckpointOrReport(filePath: string): {
  runId?: string;
  tier?: RegressionTier | 'custom' | 'retry';
  requestedScenarioIds: string[];
  resultsById: Record<string, RegressionScenarioResult>;
} {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) {
    throw new Error(`未找到指定的检查点或报告文件：${abs}`);
  }
  const raw = JSON.parse(fs.readFileSync(abs, 'utf8')) as Record<string, any>;

  // Checkpoint format
  if (raw.completedScenarios && typeof raw.completedScenarios === 'object') {
    const cp = raw as RegressionCheckpoint;
    return {
      runId: cp.runId,
      tier: cp.tier,
      requestedScenarioIds: cp.requestedScenarioIds || Object.keys(cp.completedScenarios),
      resultsById: cp.completedScenarios,
    };
  }

  // Final RegressionReport format
  if (Array.isArray(raw.scenarios)) {
    const rep = raw as RegressionReport;
    const resultsById: Record<string, RegressionScenarioResult> = {};
    for (const s of rep.scenarios) {
      resultsById[s.scenarioId] = s;
    }
    return {
      runId: rep.runId,
      tier: rep.tier,
      requestedScenarioIds: rep.requestedScenarioIds || rep.scenarios.map(s => s.scenarioId),
      resultsById,
    };
  }

  throw new Error(`文件格式无效，非回归检查点或回归 JSON 报告：${abs}`);
}

export function renderRegressionMarkdown(
  report: RegressionReport,
  checkpointPath?: string
): string {
  const lines: string[] = [];
  const overall = report.totals.scenariosFailed === 0 ? '通过' : '失败';
  const tierLabel =
    report.tier === 'smoke' || report.tier === 'daily' || report.tier === 'full'
      ? `${report.tier}（${REGRESSION_TIERS[report.tier].title}）`
      : report.tier === 'retry'
        ? 'retry（失败场景重跑）'
        : 'custom（自定义场景集合）';

  lines.push(`# OneKey 自动化回归总报告（${overall}）`);
  lines.push('');
  lines.push(`- **回归编号**：\`${report.runId}\``);
  lines.push(`- **回归层级**：${tierLabel}`);
  lines.push(`- **生成时间**：${report.generatedAt}`);
  lines.push(
    `- **测试设备**：${report.device.name}（型号 \`${report.device.deviceType}\`，协议 \`${report.device.protocol}\`，固件 \`${report.device.firmwareVersion}\`，序列号 \`${report.device.serialNo || '无'}\`）`
  );
  lines.push(
    `- **通信方式 / 确认模式**：\`${report.transport}\` / ${
      report.confirmMode === 'auto-arm' ? '机械臂自动确认 (`auto-arm`)' : '手动确认 (`manual`)'
    }${report.dryRun ? '（**演练模式 DRY-RUN**）' : ''}`
  );
  lines.push(
    `- **场景汇总**：共 **${report.totals.scenarios}** 个场景 —— **通过 ${report.totals.scenariosPassed}**，**失败 ${report.totals.scenariosFailed}**，**跳过 ${report.totals.scenariosSkipped}**`
  );
  lines.push(
    `- **用例汇总**：共 **${report.totals.casesTotal}** 项用例 —— **通过 ${report.totals.casesPassed}**，**失败 ${report.totals.casesFailed}**，**跳过 ${report.totals.casesSkipped}**（总耗时 ${formatDuration(report.totals.durationMs)}）`
  );
  if (checkpointPath) {
    lines.push(`- **断点检查点文件**：\`${checkpointPath}\``);
  }
  lines.push('');

  lines.push('## 一、回归场景总览');
  lines.push('');
  lines.push('| 状态 | 场景 ID | Jira | 场景名称 | 用例总计 | 通过 | 失败 | 跳过 | 耗时 |');
  lines.push('| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: |');
  for (const s of report.scenarios) {
    lines.push(
      `| **${formatScenarioStatus(s.status)}** | \`${s.scenarioId}\` | ${s.jiraKey || '-'} | ${escapeMd(s.title)} | ${s.counts.total} | ${s.counts.passed} | ${s.counts.failed} | ${s.counts.skipped} | ${formatDuration(s.durationMs)} |`
    );
  }
  lines.push('');

  const failedScenarios = report.scenarios.filter(s => s.status === 'FAIL');
  if (failedScenarios.length > 0) {
    lines.push('## 二、失败场景与一键重跑命令');
    lines.push('');
    for (const fsItem of failedScenarios) {
      lines.push(`### 失败场景：\`${fsItem.scenarioId}\` — ${fsItem.title}`);
      if (fsItem.error) {
        lines.push(`- **异常摘要**：${escapeMd(fsItem.error)}`);
      }
      for (const suite of fsItem.suites) {
        const failedCases = suite.cases.filter(c => c.status === 'FAIL');
        for (const fc of failedCases) {
          lines.push(
            `- \`[${suite.suite}]\` **${escapeMd(fc.name)}**（\`${fc.method}\`${
              fc.path ? ` / \`${fc.path}\`` : ''
            }）：${escapeMd(fc.reason || '失败')}${fc.expected ? `；预期=\`${fc.expected}\`` : ''}${
              fc.actual ? `；实际=\`${fc.actual}\`` : ''
            }`
          );
        }
      }
      lines.push('');
    }
    if (checkpointPath) {
      lines.push('可通过以下命令仅重跑本次失败的场景：');
      lines.push('');
      lines.push('```bash');
      lines.push(`node dist/index.js regression --retry-failed "${checkpointPath}" --confirm ${report.confirmMode}`);
      lines.push('```');
      lines.push('');
    }
  }

  lines.push(`## ${failedScenarios.length > 0 ? '三' : '二'}、各场景套件明细`);
  lines.push('');
  for (const s of report.scenarios) {
    lines.push(`### 场景：\`${s.scenarioId}\` — ${s.title}（${formatScenarioStatus(s.status)}）`);
    lines.push('');
    lines.push('| 测试套件 | 总计 | 通过 | 失败 | 跳过 | 耗时 |');
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: |');
    for (const suite of s.suites) {
      lines.push(
        `| \`${suite.suite}\`（${escapeMd(suite.title)}） | ${suite.counts.total} | ${suite.counts.passed} | ${suite.counts.failed} | ${suite.counts.skipped} | ${formatDuration(suite.durationMs)} |`
      );
    }
    lines.push('');
  }

  return `${lines.join('\n')}\n`;
}

export async function runRegressionOrchestrator(opts: RegressionRunOptions): Promise<{
  report: RegressionReport;
  checkpointPath?: string;
  jsonPath?: string;
  mdPath?: string;
}> {
  const { baseConfig, cli, copilot, log } = opts;
  let currentDevice: DeviceInfo = opts.device;

  let runId = `reg-${Date.now()}`;
  let tierLabel: RegressionReport['tier'] = opts.scenarioIds?.length
    ? 'custom'
    : (opts.tier ?? 'smoke');
  let scenarios: RegressionScenarioDefinition[];
  const completedMap: Record<string, RegressionScenarioResult> = {};

  if (opts.resumePath) {
    const prev = loadPreviousCheckpointOrReport(opts.resumePath);
    if (prev.runId) runId = prev.runId;
    if (prev.tier) tierLabel = prev.tier;
    scenarios = resolveRegressionScenarios({ scenarioIds: prev.requestedScenarioIds });
    for (const [sid, res] of Object.entries(prev.resultsById)) {
      if (res.status === 'PASS') {
        completedMap[sid] = res;
      }
    }
    log(
      `[regression] 断点续跑：保留已通过的 ${Object.keys(completedMap).length} 个场景，继续执行剩余 ${
        scenarios.length - Object.keys(completedMap).length
      } 个场景`
    );
  } else if (opts.retryFailedPath) {
    const prev = loadPreviousCheckpointOrReport(opts.retryFailedPath);
    tierLabel = 'retry';
    const failedIds = Object.values(prev.resultsById)
      .filter(s => s.status === 'FAIL')
      .map(s => s.scenarioId);
    if (failedIds.length === 0) {
      log('[regression] 上次回归报告中无失败场景，无需重跑。');
      scenarios = [];
    } else {
      scenarios = resolveRegressionScenarios({ scenarioIds: failedIds });
      log(`[regression] 失败重跑模式：将重跑 ${scenarios.length} 个失败场景（${failedIds.join(', ')}）`);
    }
  } else {
    scenarios = resolveRegressionScenarios({
      tier: opts.tier ?? 'smoke',
      scenarioIds: opts.scenarioIds,
    });
  }

  const reportDir = baseConfig.reportDir;
  if (!baseConfig.noReport) {
    fs.mkdirSync(reportDir, { recursive: true });
  }
  const checkpointPath = baseConfig.noReport
    ? undefined
    : path.join(reportDir, `regression-${runId}-state.json`);

  const saveCheckpoint = () => {
    if (!checkpointPath) return;
    const cp: RegressionCheckpoint = {
      runId,
      tier: tierLabel,
      createdAt: new Date(runStarted).toISOString(),
      updatedAt: new Date().toISOString(),
      device: currentDevice,
      requestedScenarioIds: scenarios.map(s => s.id),
      completedScenarios: completedMap,
    };
    fs.writeFileSync(checkpointPath, `${JSON.stringify(cp, null, 2)}\n`, 'utf8');
  };

  const watchdog = new RegressionWatchdog({
    mcpUrl: baseConfig.mcpUrl,
    autoRestartMcp: Boolean(opts.autoRestartMcp),
    log,
  });

  const runStarted = Date.now();
  const orderedResults: RegressionScenarioResult[] = [];

  for (let idx = 0; idx < scenarios.length; idx += 1) {
    const scenario = scenarios[idx];
    const progressTag = `[${idx + 1}/${scenarios.length}]`;

    if (completedMap[scenario.id]) {
      log(`\n${progressTag} 跳过已通过场景：${scenario.id} — ${scenario.title}`);
      orderedResults.push(completedMap[scenario.id]);
      continue;
    }

    log(`\n${'━'.repeat(76)}`);
    log(`${progressTag} 开始回归场景：${scenario.id} — ${scenario.title}`);
    log(`      说明：${scenario.description}`);
    log(`${'━'.repeat(76)}`);

    const scenarioStarted = Date.now();
    let watchdogRestarted = false;
    const suiteResults: SuiteResult[] = [];
    let scenarioError: string | undefined;

    if (!baseConfig.dryRun) {
      const health = await watchdog.ensureHealthy(copilot, scenario.id);
      watchdogRestarted = health.restarted;
      if (!health.ok) {
        scenarioError = health.detail;
        log(`  [FAIL] Watchdog 前置检查失败：${health.detail}`);
      } else {
        // Re-probe USB device so fresh deviceId / initialized / unlocked state propagates cleanly
        const refreshed = await cli.probeDevice({ timeoutMs: 25_000 }).catch(() => null);
        if (refreshed) {
          currentDevice = {
            ...refreshed,
            deviceType: baseConfig.deviceOverride ?? refreshed.deviceType,
            protocol: baseConfig.protocolOverride ?? refreshed.protocol,
          };
          cli.setDefaultConnectTarget(currentDevice.connectId, currentDevice.deviceId);
        }
      }
    }

    if (!scenarioError) {
      for (const step of scenario.steps) {
        if (opts.skipPassphraseVariants && step.isPassphraseVariantStep) {
          log(`  [跳过步骤] ${step.label}（已指定 --skip-passphrase-variants）`);
          continue;
        }
        const suiteDef = SUITE_MAP[step.suiteId];
        if (!suiteDef) {
          const msg = `回归步骤引用的套件 "${step.suiteId}" 未注册`;
          log(`  [FAIL] ${msg}`);
          suiteResults.push(
            summarizeSuite(step.suiteId, step.label, msg, Date.now(), [
              {
                id: `${scenario.id}:${step.suiteId}:missing`,
                suite: step.suiteId,
                name: step.label,
                method: step.suiteId,
                status: 'FAIL',
                durationMs: 0,
                reason: msg,
              },
            ])
          );
          break;
        }

        const stepConfig: RunConfig = {
          ...baseConfig,
          ...(step.configOverrides || {}),
          suites: [step.suiteId],
        };

        log(`\n  ▶ 步骤 [${suiteDef.id}] — ${step.label}`);
        const stepStart = Date.now();
        try {
          const cases = await suiteDef.run({
            config: stepConfig,
            device: currentDevice,
            cli,
            copilot,
            log,
          });
          await copilot.waitIdle();
          const summarized = summarizeSuite(
            suiteDef.id,
            suiteDef.title,
            suiteDef.description,
            stepStart,
            cases
          );
          suiteResults.push(summarized);

          // Refresh device info if wallet was created/imported so subsequent steps see the latest deviceId
          if (
            !baseConfig.dryRun &&
            (step.suiteId === 'import-wallet-verify' ||
              step.suiteId === 'create-wallet-verify' ||
              step.suiteId === 'import-slip39-verify' ||
              step.suiteId === 'create-slip39-verify' ||
              step.suiteId === 'api-verify')
          ) {
            const refreshed = await cli.probeDevice({ timeoutMs: 20_000 }).catch(() => null);
            if (refreshed) {
              currentDevice = {
                ...refreshed,
                deviceType: baseConfig.deviceOverride ?? refreshed.deviceType,
                protocol: baseConfig.protocolOverride ?? refreshed.protocol,
              };
              cli.setDefaultConnectTarget(currentDevice.connectId, currentDevice.deviceId);
            }
          }

          // If a prerequisite wallet import/create step failed, abort remaining steps in THIS scenario
          if (
            summarized.counts.failed > 0 &&
            (step.suiteId === 'import-wallet-verify' ||
              step.suiteId === 'import-slip39-verify' ||
              step.suiteId === 'create-wallet-verify' ||
              step.suiteId === 'create-slip39-verify')
          ) {
            scenarioError = `前置步骤 ${step.suiteId} 存在 ${summarized.counts.failed} 项失败，已中止本场景后续步骤`;
            log(`  [中止场景] ${scenarioError}`);
            break;
          }
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          scenarioError = `步骤 ${step.suiteId} 执行异常：${errMsg}`;
          log(`  [错误] ${scenarioError}`);
          suiteResults.push(
            summarizeSuite(suiteDef.id, suiteDef.title, suiteDef.description, stepStart, [
              {
                id: `${scenario.id}:${step.suiteId}:crash`,
                suite: suiteDef.id,
                name: step.label,
                method: suiteDef.id,
                status: 'FAIL',
                durationMs: Date.now() - stepStart,
                reason: errMsg,
              },
            ])
          );
          await watchdog.recoverAfterFailure(copilot);
          break;
        }
      }
    }

    const total = suiteResults.reduce((s, r) => s + r.counts.total, 0);
    const passed = suiteResults.reduce((s, r) => s + r.counts.passed, 0);
    const failed = suiteResults.reduce((s, r) => s + r.counts.failed, 0);
    const skipped = suiteResults.reduce((s, r) => s + r.counts.skipped, 0);

    let status: ScenarioRunStatus = 'PASS';
    if (scenarioError || failed > 0) {
      status = 'FAIL';
    } else if (total > 0 && skipped === total) {
      status = 'SKIP';
    }

    const scenarioResult: RegressionScenarioResult = {
      scenarioId: scenario.id,
      jiraKey: scenario.jiraKey,
      title: scenario.title,
      group: scenario.group,
      status,
      startedAt: new Date(scenarioStarted).toISOString(),
      endedAt: new Date().toISOString(),
      durationMs: Date.now() - scenarioStarted,
      watchdogRestarted,
      error: scenarioError,
      counts: { total, passed, failed, skipped },
      suites: suiteResults,
    };

    completedMap[scenario.id] = scenarioResult;
    orderedResults.push(scenarioResult);
    saveCheckpoint();

    if (status === 'FAIL') {
      await watchdog.recoverAfterFailure(copilot);
      if (opts.stopOnFail) {
        log(`\n[regression] 检测到场景 ${scenario.id} 失败且已开启 --stop-on-fail，停止后续场景。`);
        break;
      }
    }
  }

  const report: RegressionReport = {
    runId,
    tier: tierLabel,
    generatedAt: new Date().toISOString(),
    cliBin: baseConfig.cliBin,
    transport: baseConfig.transport,
    confirmMode: baseConfig.confirmMode,
    dryRun: baseConfig.dryRun,
    device: currentDevice,
    requestedScenarioIds: scenarios.map(s => s.id),
    totals: {
      scenarios: orderedResults.length,
      scenariosPassed: orderedResults.filter(s => s.status === 'PASS').length,
      scenariosFailed: orderedResults.filter(s => s.status === 'FAIL').length,
      scenariosSkipped: orderedResults.filter(s => s.status === 'SKIP').length,
      casesTotal: orderedResults.reduce((s, r) => s + r.counts.total, 0),
      casesPassed: orderedResults.reduce((s, r) => s + r.counts.passed, 0),
      casesFailed: orderedResults.reduce((s, r) => s + r.counts.failed, 0),
      casesSkipped: orderedResults.reduce((s, r) => s + r.counts.skipped, 0),
      durationMs: Date.now() - runStarted,
    },
    scenarios: orderedResults,
  };

  let jsonPath: string | undefined;
  let mdPath: string | undefined;
  if (!baseConfig.noReport) {
    fs.mkdirSync(reportDir, { recursive: true });
    const stamp = report.generatedAt.replace(/[:.]/g, '-').slice(0, 19);
    const baseName = `${stamp}-${currentDevice.deviceType}-regression-${tierLabel}`;
    jsonPath = path.join(reportDir, `${baseName}.json`);
    mdPath = path.join(reportDir, `${baseName}.md`);
    fs.writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    fs.writeFileSync(mdPath, renderRegressionMarkdown(report, checkpointPath), 'utf8');
  }

  // Print consolidated Chinese summary
  const line = '='.repeat(80);
  log(`\n${line}`);
  log(
    `  OneKey 自动化回归总汇总  |  层级：${tierLabel}  |  设备：${currentDevice.name} (${currentDevice.deviceType} / ${currentDevice.protocol} / FW ${currentDevice.firmwareVersion})`
  );
  log(line);
  for (const s of orderedResults) {
    const tag = s.status === 'FAIL' ? '失败' : s.status === 'SKIP' ? '跳过' : '通过';
    log(
      `  [${tag}] ${s.scenarioId.padEnd(32)} 用例=${String(s.counts.total).padStart(4)}  通过=${String(
        s.counts.passed
      ).padStart(4)}  失败=${String(s.counts.failed).padStart(3)}  跳过=${String(
        s.counts.skipped
      ).padStart(3)}  (${formatDuration(s.durationMs)})`
    );
  }
  log('-'.repeat(80));
  log(
    `  场景：${report.totals.scenarios}（通过 ${report.totals.scenariosPassed} / 失败 ${report.totals.scenariosFailed} / 跳过 ${report.totals.scenariosSkipped}） | 用例：${report.totals.casesTotal}（通过 ${report.totals.casesPassed} / 失败 ${report.totals.casesFailed} / 跳过 ${report.totals.casesSkipped}） | 总耗时：${formatDuration(report.totals.durationMs)}`
  );
  if (checkpointPath) log(`  检查点：   ${checkpointPath}`);
  if (jsonPath) log(`  JSON 报告：${jsonPath}`);
  if (mdPath) log(`  MD 报告：  ${mdPath}`);
  log(`${line}\n`);

  return { report, checkpointPath, jsonPath, mdPath };
}
