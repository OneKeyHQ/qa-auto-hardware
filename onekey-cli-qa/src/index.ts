import path from 'node:path';
import { Command } from 'commander';

import { OneKeyCliClient, resolveOneKeyCliBin } from './cli/onekeyCli';
import { DeviceCopilot } from './copilot/mcpArmCopilot';
import {
  loadAddressDatasets,
  loadAddressVariantDatasets,
  loadChainMethodGroups,
  loadManifest,
  loadPubkeyDatasets,
  loadPubkeyVariantDatasets,
  loadSecurityCheckDataset,
  loadSlip39Datasets,
} from './datasets/datasetLoader';
import {
  ADDRESS_METHOD_TO_CLI_CHAIN,
  ALL_DEVICE_MODELS,
  DEVICE_PROFILES,
  PUBKEY_METHOD_TO_CLI_CHAIN,
  evaluateCompatibility,
  getDefaultProtocolForDevice,
  normalizeDeviceModel,
} from './devices/compatibility';
import { printTerminalSummary, summarizeSuite, writeReports } from './reporter/reportGenerator';
import { runRegressionOrchestrator } from './regression/regressionRunner';
import { REGRESSION_SCENARIOS, REGRESSION_TIERS, type RegressionTier } from './regression/scenarioCatalog';
import { ALL_SUITES, SUITE_PRESETS, resolveSelectedSuites } from './suites';

import type {
  ConfirmMode,
  ConnectProtocol,
  DeviceInfo,
  DeviceModel,
  QaRunReport,
  RunConfig,
  SuiteResult,
  TransportType,
} from './types';

function splitCsv(val?: string): string[] | undefined {
  if (!val) return undefined;
  const parts = val
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts : undefined;
}

function splitShares(val?: string): string[] | undefined {
  if (!val) return undefined;
  const parts = val
    .split(/[|\r\n]+/)
    .map(s => s.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts : undefined;
}

const program = new Command();

program
  .name('onekey-cli-qa')
  .description(
    'Reusable headless OneKey hardware QA test suite runner powered by onekey-hw CLI (multi-device, modular suites, optional MCP OCR-arm co-pilot)'
  )
  .version('1.0.0');

// ============================================================
// list-suites
// ============================================================
program
  .command('list-suites')
  .description('List all available modular test suites and preset profiles')
  .action(() => {
    console.log('\nAvailable Test Suites:');
    console.log('─'.repeat(92));
    for (const s of ALL_SUITES) {
      const mode = s.interactive ? 'interactive' : 'headless   ';
      console.log(`  ${s.id.padEnd(18)} [${s.category.padEnd(10)} | ${mode}]  ${s.title}`);
      console.log(`  ${' '.repeat(18)} ${s.description}`);
    }
    console.log('\nPreset Profiles (--suite <preset>):');
    for (const [preset, ids] of Object.entries(SUITE_PRESETS)) {
      console.log(`  ${preset.padEnd(16)} => ${ids.join(', ')}`);
    }
    console.log('');
  });

// ============================================================
// list-devices
// ============================================================
program
  .command('list-devices')
  .description('List all supported OneKey hardware device profiles and protocols')
  .action(() => {
    console.log('\nSupported OneKey Device Profiles:');
    console.log('─'.repeat(92));
    for (const model of ALL_DEVICE_MODELS) {
      const p = DEVICE_PROFILES[model];
      console.log(
        `  ${p.model.padEnd(12)} ${p.displayName.padEnd(24)} Protocol=${p.defaultProtocol}  Touch=${
          p.hasTouchscreen ? 'yes' : 'no '
        }  Confirm=${p.screenConfirmStyle.padEnd(11)}  ${p.description}`
      );
    }
    console.log('');
  });

// ============================================================
// list-datasets
// ============================================================
program
  .command('list-datasets')
  .description('List official hardware-example datasets synced into datasets/')
  .action(() => {
    const manifest = loadManifest();
    console.log('\nSynced Hardware-Example Datasets:');
    if (manifest) {
      console.log(`  Synced At:  ${manifest.syncedAt}`);
      console.log(`  Source SDK: ${manifest.sourceSdkDir} (hd-cli v${manifest.cliVersion})`);
    }
    const addr = loadAddressDatasets();
    const addrVar = loadAddressVariantDatasets();
    const pub = loadPubkeyDatasets();
    const pubVar = loadPubkeyVariantDatasets();
    const chainGroups = loadChainMethodGroups();
    const sec = loadSecurityCheckDataset();
    const slip = loadSlip39Datasets();

    console.log(`\n  BIP39 Address Datasets (${addr.length}):`);
    console.log(`    ${addr.map(d => d.id).join(', ')}`);
    console.log(`\n  BIP39 Variant Address Datasets (${addrVar.length}):`);
    console.log(`    ${addrVar.map(d => d.id).join(', ')}`);
    console.log(`\n  BIP39 Pubkey Datasets (${pub.length}):`);
    console.log(`    ${pub.map(d => d.id).join(', ')}`);
    console.log(`\n  BIP39 Variant Pubkey Datasets (${pubVar.length}):`);
    console.log(`    ${pubVar.map(d => d.id).join(', ')}`);
    console.log(`\n  Chain Methods (${chainGroups.length} chains):`);
    for (const g of chainGroups) {
      const total = g.methods.reduce((s, m) => s + m.presupposes.length, 0);
      console.log(
        `    ${g.symbol.padEnd(5)} (${g.name}): ${g.methods.map(m => m.method).join(', ')} [${total} cases]`
      );
    }
    console.log(`\n  Security Check / Blind Signature: ${sec.cases.length} methods`);
    console.log(
      `\n  SLIP39 Address Datasets (${slip.addressDatasets.length}): ${slip.addressDatasets
        .map(d => d.id)
        .slice(0, 8)
        .join(', ')} ...`
    );
    console.log('');
  });

// ============================================================
// matrix
// ============================================================
program
  .command('matrix')
  .description('Show multi-device compatibility matrix for CLI address & pubkey methods')
  .option('--device <model>', 'Filter to a single device model or "all"', 'all')
  .action(opts => {
    const models: Array<Exclude<DeviceModel, 'unknown'>> =
      opts.device === 'all'
        ? ALL_DEVICE_MODELS
        : [normalizeDeviceModel(opts.device) as Exclude<DeviceModel, 'unknown'>];

    const methods = [
      ...Object.keys(ADDRESS_METHOD_TO_CLI_CHAIN),
      ...Object.keys(PUBKEY_METHOD_TO_CLI_CHAIN),
      'evmSignTypedData',
      'btcSignPsbt',
      'aptosSignInMessage',
      'deviceVerify',
    ];

    const header = `  ${'Method'.padEnd(26)} ${models.map(m => m.padEnd(11)).join(' ')}`;
    console.log('\nMulti-Device Compatibility Matrix (Y = Supported, - = Skipped/Unsupported):');
    console.log('─'.repeat(header.length));
    console.log(header);
    console.log('─'.repeat(header.length));
    for (const method of methods) {
      const cols = models.map(m => {
        const res = evaluateCompatibility({
          deviceType: m,
          protocol: getDefaultProtocolForDevice(m),
          method,
        });
        return (res.supported ? 'Y' : '-').padEnd(11);
      });
      console.log(`  ${method.padEnd(26)} ${cols.join(' ')}`);
    }
    console.log('');
  });

// ============================================================
// probe
// ============================================================
program
  .command('probe')
  .description('Probe connected OneKey hardware via onekey-hw search and print device info')
  .option('--cli-bin <path>', 'Path to onekey-hw binary or dist/cli.js')
  .option('--transport <type>', 'Transport: usb or ble', 'usb')
  .option('--connect-id <id>', 'Target device connectId or serial')
  .option('--debug', 'Enable CLI debug logs', false)
  .action(async opts => {
    const cliBin = resolveOneKeyCliBin(opts.cliBin);
    const cli = new OneKeyCliClient(cliBin, {
      transport: opts.transport as TransportType,
      connectId: opts.connectId,
      debug: opts.debug,
    });
    console.log(`[probe] Using onekey-hw: ${cliBin}`);
    const device = await cli.probeDevice();
    if (!device) {
      console.error('[probe] No OneKey device detected.');
      process.exitCode = 1;
      return;
    }
    const hiddenWalletProtectionEnabled =
      device.passphraseProtection === true
        ? true
        : device.passphraseProtection === false
          ? false
          : null;
    console.log(
      JSON.stringify(
        {
          name: device.name,
          deviceType: device.deviceType,
          protocol: device.protocol,
          connectId: device.connectId,
          deviceId: device.deviceId,
          serialNo: device.serialNo,
          firmwareVersion: device.firmwareVersion,
          bleVersion: device.bleVersion,
          bootloaderVersion: device.bootloaderVersion,
          initialized: device.initialized,
          unlocked: device.unlocked,
          passphraseProtection: hiddenWalletProtectionEnabled,
          randomKeypad: device.randomKeypad,
        },
        null,
        2
      )
    );
  });

// ============================================================
// run
// ============================================================
program
  .command('run')
  .description('Run one or more hardware QA test suites via onekey-hw CLI')
  .option(
    '-s, --suite <suites>',
    'Comma-separated suite IDs or preset (smoke, readonly, mnemonic-full, all)',
    'smoke'
  )
  .option('--cli-bin <path>', 'Path to onekey-hw binary or dist/cli.js')
  .option('--transport <type>', 'Transport: usb or ble', 'usb')
  .option('--connect-id <id>', 'Target device connectId / serialNo')
  .option('--device-id <id>', 'Target deviceId')
  .option('--device <model>', 'Override device model (useful for --dry-run simulation)')
  .option('--protocol <proto>', 'Override protocol V1 or V2 (useful for --dry-run)')
  .option('--chains <list>', 'Comma-separated chain filter, e.g. evm,btc,sol,sui,ton')
  .option('--methods <list>', 'Comma-separated SDK method filter, e.g. evmSignMessage,solSignMessage')
  .option('--dataset <id>', 'Official dataset ID for address-batch / pubkey / slip39 suites')
  .option('--mnemonic <words>', 'BIP39 mnemonic for mnemonic-address validation suite')
  .option('--mnemonic-key <key>', 'Mnemonic key inside mnemonics.local.json (e.g. mnemonic_12_1)')
  .option(
    '--slip39-shares <shares>',
    'SLIP39 shares separated by "|" or newline for slip39-address validation suite'
  )
  .option(
    '--slip39-keys <keys>',
    'Comma-separated SLIP39 keys inside mnemonics.local.json (e.g. slip39_20_2_share1,slip39_20_2_share2)'
  )
  .option('--slip39-share-count <n>', 'Total SLIP39 shares for create-slip39-verify (default: 1)', '1')
  .option('--slip39-threshold <n>', 'Threshold for create-slip39-verify (default: 1)', '1')
  .option('--slip39-backup-shares <n>', 'Backup re-split total shares for A=B=C validation (default: 4)', '4')
  .option('--slip39-backup-threshold <n>', 'Backup re-split threshold for A=B=C validation (default: 3)', '3')
  .option('--mnemonics-file <path>', 'Custom path to mnemonics JSON file')
  .option('--passphrase <text>', 'Passphrase for local mnemonic derivation (default: empty)', '')
  .option('--passphrase-state <state>', 'Hidden wallet passphraseState for device CLI calls')
  .option('--no-empty-passphrase', 'Do not pass --use-empty-passphrase to onekey-hw')
  .option(
    '--variants <list>',
    'Comma-separated derivation index variants for mnemonic-address (default: 0,1,25,2147483646,2147483647)'
  )
  .option(
    '--passphrase-variants <list>',
    'Comma-separated passphrase variants for passphrase-variants (default: normal,passphrase_empty,passphrase_1,passphrase_2)'
  )
  .option('--keep-passphrase-enabled', 'Do not disable Passphrase protection after passphrase-* suites', false)
  .option('--verify-create-passphrase', 'Also verify dynamic Passphrase variants after creating a BIP39/SLIP39 wallet', false)
  .option('--attach-pin <digits>', 'Optional Attach-to-PIN digits for native V2 attach-to-pin suite')
  .option('--init-duration-count <n>', 'Round count for InitDurationTest in functional-stress (default: 5)', '5')
  .option('--init-duration-interval <ms>', 'Interval ms between rounds in InitDurationTest (default: 300)', '300')
  .option('--allow-wipe-functional', 'Allow destructive deviceWipe in functional-stress LockDeviceTest', false)
  .option('--fido-count <n>', 'Number of FIDO2 resident credentials to register in security-key suite (default: 50)', '50')
  .option('--fido-start-index <n>', 'Starting sequence index for security-key batch usernames (default: 1)', '1')
  .option('--fido-rp-id <rpId>', 'Relying Party ID for security-key suite (default: webauthn.io)', 'webauthn.io')
  .option('--fido-prefix <prefix>', 'Username prefix for security-key suite (default: qa_fido_)', 'qa_fido_')
  .option('--fido-verify-auth', 'Run sampled CTAP2 getAssertion auth verification after batch add', false)
  .option('--fido-include-negative', 'Include cancel/reject negative registration case before batch add', false)
  .option('--fido-test-limit', 'Attempt one overflow registration after batch add to verify 60-key storage limit rejection', false)
  .option('--fido-test-delete', 'Test detail view, delete-cancel, delete-confirm, deleted-key auth failure, and re-adding to 60 cap', false)
  .option('--fido-test-gate', 'Test precondition gates (Home screen outside Security Key app & locked device rejection, plus recovery)', false)
  .option('--fido-test-pagination', 'Test multi-page list pagination across all stored credentials + mid-page detail return', false)
  .option('--fido-test-special-users', 'Test Chinese, Emoji, 128-char long, and special-symbol usernames (register + UI photos + auth)', false)
  .option('--fido-python-bin <path>', 'Custom Python executable path with python-fido2 installed')
  .option('--readonly', 'Skip interactive signing cases (non-interactive queries & rejections only)', false)
  .option('--show-on-device', 'Display addresses on device screen during address suites', false)
  .option('--include-lock', 'Include lock device check in functional suite', false)
  .option('--word-count <count>', 'Mnemonic word count for create-wallet-verify: 12, 18, or 24', '12')
  .option('--no-wipe', 'Do not wipe an initialized device before create-wallet-verify')
  .option('--skip-pubkey', 'Skip automatic public key verification inside create/import/api-verify suites', false)
  .option('--reuse-wallet', 'Require reusing the existing wallet on device without wiping/re-importing', false)
  .option('--max-paths <n>', 'Limit max derivation paths per chain entry in dataset suites')
  .option('--security-checks-disabled', 'Indicate device safety checks are disabled', false)
  .option('--confirm <mode>', 'Device confirmation handler: manual or auto-arm', 'manual')
  .option('--mcp-url <url>', 'qa-auto-hardware MCP server URL for --confirm auto-arm', 'http://localhost:3847/mcp')
  .option('--arm-ip <ip>', 'Mechanical arm WCF controller IP override (default: 192.168.6.132)')
  .option('--arm-port <port>', 'Mechanical arm COM port (default: COM5)', 'COM5')
  .option('--pin <digits>', 'Device PIN for --confirm auto-arm auto-unlock', '1111')
  .option('--timeout <ms>', 'Per-command timeout in ms', '60000')
  .option('--dry-run', 'Plan & evaluate compatibility without calling physical hardware', false)
  .option('--report-dir <dir>', 'Output directory for JSON/Markdown reports', path.resolve(__dirname, '../reports'))
  .option('--no-report', 'Do not write JSON/Markdown report files')
  .option('--debug', 'Print onekey-hw stderr debug output', false)
  .action(async opts => {
    const suites = resolveSelectedSuites(splitCsv(opts.suite) ?? ['smoke']);
    const cliBin = resolveOneKeyCliBin(opts.cliBin);
    const confirmMode = (opts.confirm === 'auto-arm' ? 'auto-arm' : 'manual') as ConfirmMode;
    const deviceOverride = opts.device ? normalizeDeviceModel(opts.device) : undefined;
    const protocolOverride =
      opts.protocol === 'V1' || opts.protocol === 'V2'
        ? (opts.protocol as ConnectProtocol)
        : undefined;

    const parsedWordCount = parseInt(String(opts.wordCount), 10);
    const wordCount: 12 | 18 | 24 =
      parsedWordCount === 18 ? 18 : parsedWordCount === 24 ? 24 : 12;

    const config: RunConfig = {
      cliBin,
      transport: (opts.transport === 'ble' ? 'ble' : 'usb') as TransportType,
      connectId: opts.connectId,
      deviceId: opts.deviceId,
      passphraseState: opts.passphraseState,
      useEmptyPassphrase: Boolean(opts.emptyPassphrase && !opts.passphraseState),
      passphrase: opts.passphrase || '',
      mnemonic: opts.mnemonic,
      mnemonicKey: opts.mnemonicKey,
      slip39Shares: splitShares(opts.slip39Shares),
      slip39Keys: splitCsv(opts.slip39Keys),
      slip39ShareCount: Math.max(1, parseInt(String(opts.slip39ShareCount), 10) || 1),
      slip39Threshold: Math.max(1, parseInt(String(opts.slip39Threshold), 10) || 1),
      slip39BackupShareCount: parseInt(String(opts.slip39BackupShares), 10) || 0,
      slip39BackupThreshold: parseInt(String(opts.slip39BackupThreshold), 10) || 0,
      mnemonicsFile: opts.mnemonicsFile,
      dataset: opts.dataset,
      suites: suites.map(s => s.id),
      chains: splitCsv(opts.chains),
      methods: splitCsv(opts.methods),
      variants: splitCsv(opts.variants),
      passphraseVariants: splitCsv(opts.passphraseVariants),
      keepPassphraseEnabled: Boolean(opts.keepPassphraseEnabled),
      verifyCreatePassphrase: Boolean(opts.verifyCreatePassphrase),
      attachPin: opts.attachPin ? String(opts.attachPin).trim() : undefined,
      initDurationCount: Math.max(1, parseInt(String(opts.initDurationCount), 10) || 5),
      initDurationIntervalMs: Math.max(0, parseInt(String(opts.initDurationInterval), 10) || 300),
      allowWipeInFunctional: Boolean(opts.allowWipeFunctional),
      fidoCount: Math.max(0, parseInt(String(opts.fidoCount), 10) || 0),
      fidoStartIndex: Math.max(1, parseInt(String(opts.fidoStartIndex), 10) || 1),
      fidoRpId: opts.fidoRpId ? String(opts.fidoRpId).trim() : 'webauthn.io',
      fidoPrefix: opts.fidoPrefix ? String(opts.fidoPrefix) : 'qa_fido_',
      fidoVerifyAuth: Boolean(opts.fidoVerifyAuth),
      fidoIncludeNegative: Boolean(opts.fidoIncludeNegative),
      fidoTestLimit: Boolean(opts.fidoTestLimit),
      fidoTestDelete: Boolean(opts.fidoTestDelete),
      fidoTestGate: Boolean(opts.fidoTestGate),
      fidoTestPagination: Boolean(opts.fidoTestPagination),
      fidoTestSpecialUsers: Boolean(opts.fidoTestSpecialUsers),
      fidoPythonBin: opts.fidoPythonBin ? String(opts.fidoPythonBin).trim() : undefined,
      readonlyOnly: Boolean(opts.readonly),
      showOnDevice: Boolean(opts.showOnDevice),
      includeLockTest: Boolean(opts.includeLock),
      wordCount,
      wipeBeforeCreate: Boolean(opts.wipe),
      skipPubkey: Boolean(opts.skipPubkey),
      reuseWallet: Boolean(opts.reuseWallet),
      maxPaths: opts.maxPaths ? Math.max(1, parseInt(String(opts.maxPaths), 10) || 0) : undefined,
      securityChecksDisabled: Boolean(opts.securityChecksDisabled),
      deviceOverride,
      protocolOverride,
      confirmMode,
      mcpUrl: opts.mcpUrl,
      armServerIp: opts.armIp,
      armPort: opts.armPort,
      pin: opts.pin,
      timeoutMs: Math.max(5000, parseInt(String(opts.timeout), 10) || 60_000),
      dryRun: Boolean(opts.dryRun),
      debug: Boolean(opts.debug),
      reportDir: path.resolve(opts.reportDir),
      noReport: !opts.report,
    };

    const cli = new OneKeyCliClient(cliBin, {
      transport: config.transport,
      connectId: config.connectId,
      deviceId: config.deviceId,
      useEmptyPassphrase: config.useEmptyPassphrase,
      passphraseState: config.passphraseState,
      timeoutMs: config.timeoutMs,
      debug: config.debug,
    });

    // Step 1: Detect or simulate device profile
    let device: DeviceInfo;
    if (config.dryRun) {
      const model: DeviceModel = config.deviceOverride ?? 'neo';
      const protocol: ConnectProtocol =
        config.protocolOverride ?? getDefaultProtocolForDevice(model);
      device = {
        connectId: config.connectId || 'DRY_RUN_DEVICE',
        deviceId: config.deviceId || 'DRY_RUN_ID',
        deviceType: model,
        protocol,
        serialNo: 'DRY_RUN',
        name: `${DEVICE_PROFILES[model === 'unknown' ? 'neo' : model].displayName}（演练模式）`,
        firmwareVersion: 'dry-run',
        bleVersion: '',
        bootloaderVersion: '',
        initialized: true,
        unlocked: true,
        passphraseProtection: null,
        safetyChecks: null,
        randomKeypad: false,
      };
      console.log(`[init] Dry-run profile: ${device.name} (${device.deviceType} / ${device.protocol})`);
    } else {
      console.log(`[init] Probing device via ${cliBin} (--transport ${config.transport})...`);
      const probed = await cli.probeDevice();
      if (!probed) {
        console.error('[init] ERROR: No OneKey device found. Check USB/BLE connection.');
        process.exitCode = 1;
        return;
      }
      device = {
        ...probed,
        deviceType: config.deviceOverride ?? probed.deviceType,
        protocol: config.protocolOverride ?? probed.protocol,
      };
      cli.setDefaultConnectTarget(device.connectId, device.deviceId);
      console.log(
        `[init] Connected: ${device.name} | model=${device.deviceType} | protocol=${device.protocol} | fw=${device.firmwareVersion} | unlocked=${device.unlocked}`
      );
    }

    // Step 2: Initialize confirmation co-pilot (manual or MCP OCR-arm)
    const copilot = new DeviceCopilot({
      mode: config.confirmMode,
      mcpUrl: config.mcpUrl,
      armServerIp: config.armServerIp,
      armPort: config.armPort,
      pin: config.pin,
      deviceModel: device.deviceType,
      log: msg => console.log(msg),
    });

    if (!config.dryRun && config.confirmMode === 'auto-arm') {
      const readiness = await copilot.checkReady();
      console.log(`[copilot] ${readiness.detail}`);
      if (!readiness.ready) {
        console.warn('[copilot] WARNING: MCP auto-arm not fully ready; prompts may require manual action.');
      }
    }
    cli.setDefaultPromptHandler((ev, signal) => copilot.handleCliPrompt(ev, signal));

    // Step 3: Execute selected suites sequentially
    const runStarted = Date.now();
    const suiteResults: SuiteResult[] = [];

    for (const suite of suites) {
      console.log(`\n▶ Suite [${suite.id}] — ${suite.title}`);
      const suiteStart = Date.now();
      try {
        const cases = await suite.run({
          config,
          device,
          cli,
          copilot,
          log: msg => console.log(msg),
        });
        await copilot.waitIdle();
        suiteResults.push(summarizeSuite(suite.id, suite.title, suite.description, suiteStart, cases));
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        console.error(`  [错误] 套件 "${suite.id}" 执行异常：${errMsg}`);
        suiteResults.push(
          summarizeSuite(suite.id, suite.title, suite.description, suiteStart, [
            {
              id: `${suite.id}:crash`,
              suite: suite.id,
              name: '测试套件执行异常',
              method: suite.id,
              status: 'FAIL',
              durationMs: Date.now() - suiteStart,
              reason: errMsg,
            },
          ])
        );
      }
    }

    const totalPassed = suiteResults.reduce((s, r) => s + r.counts.passed, 0);
    const totalFailed = suiteResults.reduce((s, r) => s + r.counts.failed, 0);
    const totalSkipped = suiteResults.reduce((s, r) => s + r.counts.skipped, 0);
    const totalCases = suiteResults.reduce((s, r) => s + r.counts.total, 0);

    const report: QaRunReport = {
      runId: `qa-${Date.now()}`,
      generatedAt: new Date().toISOString(),
      cliBin,
      transport: config.transport,
      confirmMode: config.confirmMode,
      dryRun: config.dryRun,
      device,
      totals: {
        suites: suiteResults.length,
        total: totalCases,
        passed: totalPassed,
        failed: totalFailed,
        skipped: totalSkipped,
        durationMs: Date.now() - runStarted,
      },
      suites: suiteResults,
    };

    const files = config.noReport ? undefined : writeReports(report, config.reportDir);
    printTerminalSummary(report, files);

    if (totalFailed > 0) {
      process.exitCode = 1;
    }
  });

// ============================================================
// list-scenarios
// ============================================================
program
  .command('list-scenarios')
  .description('列出全部自动化回归场景与分层预设（smoke / daily / full）')
  .action(() => {
    console.log('\n可用回归分层（--tier <smoke|daily|full>）：');
    console.log('─'.repeat(92));
    for (const [tierKey, info] of Object.entries(REGRESSION_TIERS)) {
      console.log(`  ${tierKey.padEnd(8)} [${info.scenarioIds.length} 场景] ${info.title}`);
      console.log(`           ${info.description}`);
      console.log(`           场景清单：${info.scenarioIds.join(', ')}`);
    }
    console.log('\n全部回归场景清单（共 ' + REGRESSION_SCENARIOS.length + ' 项，含 automation-test 22 场景全集）：');
    console.log('─'.repeat(92));
    for (const s of REGRESSION_SCENARIOS) {
      const parity = s.isAutomationTestParity ? 'automation-test' : 'extended       ';
      console.log(`  ${s.id.padEnd(32)} [${parity}] ${s.title}`);
      console.log(`  ${' '.repeat(32)} 步骤：${s.steps.map(st => st.suiteId).join(' -> ')}`);
    }
    console.log('');
  });

// ============================================================
// regression
// ============================================================
program
  .command('regression')
  .description(
    '一键执行多层自动化回归编排（支持 smoke/daily/full 分层、MCP 摄像头自愈巡检、断点续跑与失败场景重跑）'
  )
  .option('-t, --tier <tier>', '回归分层：smoke | daily | full', 'smoke')
  .option('--scenarios <ids>', '自定义逗号分隔的场景 ID（覆盖 --tier）')
  .option('--resume <file>', '从断点检查点或上次 JSON 报告续跑（跳过已通过场景）')
  .option('--retry-failed <file>', '仅重跑上次回归检查点/报告中失败的场景')
  .option('--stop-on-fail', '任意场景失败时立即中止后续回归', false)
  .option('--auto-restart-mcp', '检测到 MCP 或摄像头冻结时自动重启 qa-auto-hardware Electron 服务', false)
  .option('--skip-passphrase-variants', '跳过每个导入场景中的 Passphrase 4 态与特殊字符步骤以加速验证', false)
  .option('--cli-bin <path>', 'Path to onekey-hw binary or dist/cli.js')
  .option('--transport <type>', 'Transport: usb or ble', 'usb')
  .option('--connect-id <id>', 'Target device connectId / serialNo')
  .option('--device-id <id>', 'Target deviceId')
  .option('--device <model>', 'Override device model (useful for --dry-run simulation)')
  .option('--protocol <proto>', 'Override protocol V1 or V2 (useful for --dry-run)')
  .option('--mnemonics-file <path>', 'Custom path to mnemonics JSON file')
  .option('--max-paths <n>', 'Limit max derivation paths per chain entry in dataset suites')
  .option('--attach-pin <digits>', 'Optional Attach-to-PIN digits for native V2 attach-to-pin scenario')
  .option('--confirm <mode>', 'Device confirmation handler: manual or auto-arm', 'auto-arm')
  .option('--mcp-url <url>', 'qa-auto-hardware MCP server URL for --confirm auto-arm', 'http://localhost:3847/mcp')
  .option('--arm-ip <ip>', 'Mechanical arm WCF controller IP override (default: 192.168.6.132)')
  .option('--arm-port <port>', 'Mechanical arm COM port (default: COM5)', 'COM5')
  .option('--pin <digits>', 'Device PIN for --confirm auto-arm auto-unlock', '1111')
  .option('--timeout <ms>', 'Per-command timeout in ms', '60000')
  .option('--dry-run', 'Plan & validate entire regression matrix without calling hardware', false)
  .option('--report-dir <dir>', 'Output directory for regression reports & checkpoints', path.resolve(__dirname, '../reports'))
  .option('--no-report', 'Do not write regression report or checkpoint files')
  .option('--debug', 'Print onekey-hw stderr debug output', false)
  .action(async opts => {
    const cliBin = resolveOneKeyCliBin(opts.cliBin);
    const confirmMode = (opts.confirm === 'auto-arm' ? 'auto-arm' : 'manual') as ConfirmMode;
    const deviceOverride = opts.device ? normalizeDeviceModel(opts.device) : undefined;
    const protocolOverride =
      opts.protocol === 'V1' || opts.protocol === 'V2'
        ? (opts.protocol as ConnectProtocol)
        : undefined;
    const tier: RegressionTier =
      opts.tier === 'full' ? 'full' : opts.tier === 'daily' ? 'daily' : 'smoke';

    const baseConfig: RunConfig = {
      cliBin,
      transport: (opts.transport === 'ble' ? 'ble' : 'usb') as TransportType,
      connectId: opts.connectId,
      deviceId: opts.deviceId,
      useEmptyPassphrase: true,
      passphrase: '',
      mnemonicsFile: opts.mnemonicsFile,
      suites: [],
      attachPin: opts.attachPin ? String(opts.attachPin).trim() : undefined,
      initDurationCount: 5,
      initDurationIntervalMs: 300,
      allowWipeInFunctional: false,
      readonlyOnly: false,
      showOnDevice: false,
      includeLockTest: false,
      wordCount: 12,
      wipeBeforeCreate: true,
      maxPaths: opts.maxPaths ? Math.max(1, parseInt(String(opts.maxPaths), 10) || 0) : undefined,
      securityChecksDisabled: false,
      deviceOverride,
      protocolOverride,
      confirmMode,
      mcpUrl: opts.mcpUrl,
      armServerIp: opts.armIp,
      armPort: opts.armPort,
      pin: opts.pin,
      timeoutMs: Math.max(5000, parseInt(String(opts.timeout), 10) || 60_000),
      dryRun: Boolean(opts.dryRun),
      debug: Boolean(opts.debug),
      reportDir: path.resolve(opts.reportDir),
      noReport: !opts.report,
    };

    const cli = new OneKeyCliClient(cliBin, {
      transport: baseConfig.transport,
      connectId: baseConfig.connectId,
      deviceId: baseConfig.deviceId,
      useEmptyPassphrase: baseConfig.useEmptyPassphrase,
      timeoutMs: baseConfig.timeoutMs,
      debug: baseConfig.debug,
    });

    let device: DeviceInfo;
    if (baseConfig.dryRun) {
      const model: DeviceModel = baseConfig.deviceOverride ?? 'neo';
      const protocol: ConnectProtocol =
        baseConfig.protocolOverride ?? getDefaultProtocolForDevice(model);
      device = {
        connectId: baseConfig.connectId || 'DRY_RUN_DEVICE',
        deviceId: baseConfig.deviceId || 'DRY_RUN_ID',
        deviceType: model,
        protocol,
        serialNo: 'DRY_RUN',
        name: `${DEVICE_PROFILES[model === 'unknown' ? 'neo' : model].displayName}（演练模式）`,
        firmwareVersion: 'dry-run',
        bleVersion: '',
        bootloaderVersion: '',
        initialized: true,
        unlocked: true,
        passphraseProtection: null,
        safetyChecks: null,
        randomKeypad: false,
      };
      console.log(`[regression] 演练设备画像：${device.name} (${device.deviceType} / ${device.protocol})`);
    } else {
      console.log(`[regression] 探测设备：${cliBin} (--transport ${baseConfig.transport})...`);
      const probed = await cli.probeDevice();
      if (!probed) {
        console.error('[regression] 错误：未检测到 OneKey 设备，请检查 USB/BLE 连接。');
        process.exitCode = 1;
        return;
      }
      device = {
        ...probed,
        deviceType: baseConfig.deviceOverride ?? probed.deviceType,
        protocol: baseConfig.protocolOverride ?? probed.protocol,
      };
      cli.setDefaultConnectTarget(device.connectId, device.deviceId);
      console.log(
        `[regression] 已连接：${device.name} | model=${device.deviceType} | protocol=${device.protocol} | fw=${device.firmwareVersion} | unlocked=${device.unlocked}`
      );
    }

    const copilot = new DeviceCopilot({
      mode: baseConfig.confirmMode,
      mcpUrl: baseConfig.mcpUrl,
      armServerIp: baseConfig.armServerIp,
      armPort: baseConfig.armPort,
      pin: baseConfig.pin,
      deviceModel: device.deviceType,
      log: msg => console.log(msg),
    });

    if (!baseConfig.dryRun && baseConfig.confirmMode === 'auto-arm') {
      const readiness = await copilot.checkReady();
      console.log(`[copilot] ${readiness.detail}`);
    }
    cli.setDefaultPromptHandler((ev, signal) => copilot.handleCliPrompt(ev, signal));

    const { report } = await runRegressionOrchestrator({
      tier,
      scenarioIds: splitCsv(opts.scenarios),
      resumePath: opts.resume,
      retryFailedPath: opts.retryFailed,
      stopOnFail: Boolean(opts.stopOnFail),
      autoRestartMcp: Boolean(opts.autoRestartMcp),
      skipPassphraseVariants: Boolean(opts.skipPassphraseVariants),
      baseConfig,
      device,
      cli,
      copilot,
      log: msg => console.log(msg),
    });

    if (report.totals.scenariosFailed > 0) {
      process.exitCode = 1;
    }
  });

program.parse();
