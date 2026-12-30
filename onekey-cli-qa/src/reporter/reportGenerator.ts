import fs from 'node:fs';
import path from 'node:path';

import type { CaseStatus, ConfirmMode, QaRunReport, SuiteResult } from '../types';

function escapeMd(val?: string): string {
  if (!val) return '';
  return val.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function formatStatusLabel(status: CaseStatus): string {
  if (status === 'PASS') return '通过 (PASS)';
  if (status === 'FAIL') return '失败 (FAIL)';
  return '跳过 (SKIP)';
}

function formatConfirmModeLabel(mode: ConfirmMode): string {
  return mode === 'auto-arm' ? '机械臂自动确认 (`auto-arm`)' : '手动确认 (`manual`)';
}

export function renderMarkdownReport(report: QaRunReport): string {
  const lines: string[] = [];
  const overallStatus = report.totals.failed === 0 ? '通过' : '失败';

  lines.push(`# OneKey CLI 硬件测试报告（${overallStatus}）`);
  lines.push('');
  lines.push(`- **运行编号**：\`${report.runId}\``);
  lines.push(`- **生成时间**：${report.generatedAt}`);
  lines.push(
    `- **测试设备**：${report.device.name}（型号 \`${report.device.deviceType}\`，协议 \`${report.device.protocol}\`，固件 \`${report.device.firmwareVersion}\`，序列号 \`${report.device.serialNo || '无'}\`）`
  );
  lines.push(
    `- **通信方式 / 确认模式**：\`${report.transport}\` / ${formatConfirmModeLabel(report.confirmMode)}${
      report.dryRun ? '（**演练模式 DRY-RUN**）' : ''
    }`
  );
  lines.push(`- **CLI 路径**：\`${report.cliBin}\``);
  lines.push(
    `- **测试汇总**：共 **${report.totals.total}** 项 —— **通过 ${report.totals.passed}**，**失败 ${report.totals.failed}**，**跳过 ${report.totals.skipped}**（总耗时 ${formatDuration(report.totals.durationMs)}）`
  );
  lines.push('');

  lines.push('## 测试套件汇总');
  lines.push('');
  lines.push('| 测试套件 | 总计 | 通过 | 失败 | 跳过 | 耗时 |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: |');
  for (const s of report.suites) {
    lines.push(
      `| \`${s.suite}\`（${escapeMd(s.title)}） | ${s.counts.total} | ${s.counts.passed} | ${s.counts.failed} | ${s.counts.skipped} | ${formatDuration(s.durationMs)} |`
    );
  }
  lines.push('');

  for (const suite of report.suites) {
    lines.push(`## 套件明细：\`${suite.suite}\` — ${suite.title}`);
    if (suite.description) {
      lines.push('');
      lines.push(`> **套件说明**：${escapeMd(suite.description)}`);
    }
    lines.push('');
    lines.push('| 状态 | 用例名称 | 方法 | 路径 | 结果 / 详情 | 耗时 |');
    lines.push('| --- | --- | --- | --- | --- | ---: |');
    for (const c of suite.cases) {
      let detail = '';
      if (c.status === 'PASS') {
        detail = c.actual ? `\`${escapeMd(c.actual.slice(0, 80))}\`` : '通过';
      } else if (c.status === 'SKIP') {
        detail = escapeMd(c.reason || '已跳过');
      } else {
        const parts: string[] = [];
        if (c.reason) parts.push(c.reason);
        if (c.expected) parts.push(`预期=${c.expected}`);
        if (c.actual) parts.push(`实际=${c.actual}`);
        detail = escapeMd(parts.join('；'));
      }
      lines.push(
        `| **${formatStatusLabel(c.status)}** | ${escapeMd(c.name)} | \`${escapeMd(c.method)}\` | ${
          c.path ? `\`${escapeMd(c.path)}\`` : '-'
        } | ${detail} | ${formatDuration(c.durationMs)} |`
      );
    }
    lines.push('');
  }

  return `${lines.join('\n')}\n`;
}

export function writeReports(
  report: QaRunReport,
  reportDir: string
): { jsonPath: string; mdPath: string } {
  fs.mkdirSync(reportDir, { recursive: true });
  const stamp = report.generatedAt.replace(/[:.]/g, '-').slice(0, 19);
  const suiteSlug = report.suites.map(s => s.suite).join('_').slice(0, 48);
  const baseName = `${stamp}-${report.device.deviceType}-${suiteSlug}`;

  const jsonPath = path.join(reportDir, `${baseName}.json`);
  const mdPath = path.join(reportDir, `${baseName}.md`);

  fs.writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  fs.writeFileSync(mdPath, renderMarkdownReport(report), 'utf8');

  return { jsonPath, mdPath };
}

export function printTerminalSummary(report: QaRunReport, files?: { jsonPath: string; mdPath: string }): void {
  const line = '='.repeat(76);
  console.log(`\n${line}`);
  console.log(
    `  OneKey CLI 硬件测试汇总  |  设备：${report.device.name} (${report.device.deviceType} / ${report.device.protocol} / FW ${report.device.firmwareVersion})`
  );
  console.log(line);
  for (const s of report.suites) {
    const tag = s.counts.failed > 0 ? '失败' : '通过';
    console.log(
      `  [${tag}] ${s.suite.padEnd(20)} 总计=${String(s.counts.total).padStart(3)}  通过=${String(
        s.counts.passed
      ).padStart(3)}  失败=${String(s.counts.failed).padStart(3)}  跳过=${String(
        s.counts.skipped
      ).padStart(3)}  (${formatDuration(s.durationMs)})`
    );
  }
  console.log('-'.repeat(76));
  console.log(
    `  总计：${report.totals.total} 项用例 | 通过：${report.totals.passed} | 失败：${report.totals.failed} | 跳过：${report.totals.skipped} | 总耗时：${formatDuration(
      report.totals.durationMs
    )}`
  );
  if (files) {
    console.log(`  JSON 报告：${files.jsonPath}`);
    console.log(`  MD 报告：  ${files.mdPath}`);
  }
  console.log(`${line}\n`);
}

export function summarizeSuite(
  suiteId: string,
  title: string,
  description: string,
  startedAtMs: number,
  cases: SuiteResult['cases']
): SuiteResult {
  const endedAtMs = Date.now();
  const passed = cases.filter(c => c.status === 'PASS').length;
  const failed = cases.filter(c => c.status === 'FAIL').length;
  const skipped = cases.filter(c => c.status === 'SKIP').length;
  return {
    suite: suiteId,
    title,
    description,
    startedAt: new Date(startedAtMs).toISOString(),
    endedAt: new Date(endedAtMs).toISOString(),
    durationMs: endedAtMs - startedAtMs,
    counts: {
      total: cases.length,
      passed,
      failed,
      skipped,
    },
    cases,
  };
}
