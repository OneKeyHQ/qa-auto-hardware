import type { RunConfig } from '../types';

export type RegressionTier = 'smoke' | 'daily' | 'full';

export type RegressionScenarioGroup =
  | 'core'
  | 'api'
  | 'bip39-create'
  | 'bip39-import'
  | 'slip39-create'
  | 'slip39-import'
  | 'passphrase'
  | 'extended';

export interface RegressionStep {
  suiteId: string;
  label: string;
  configOverrides?: Partial<RunConfig>;
  /** Skip this step when --skip-passphrase-variants is passed to regression. */
  isPassphraseVariantStep?: boolean;
}

export interface RegressionScenarioDefinition {
  id: string;
  jiraKey?: string;
  title: string;
  group: RegressionScenarioGroup;
  description: string;
  /** Whether this scenario belongs to expo-example/automation-test 22-scenario catalog. */
  isAutomationTestParity: boolean;
  steps: RegressionStep[];
}

function makeBip39ImportScenario(
  id: string,
  wordCount: 12 | 18 | 24,
  vector: 'one' | 'two' | 'three',
  includeSpecialPassphrase: boolean,
  includePubkeyVariant = false
): RegressionScenarioDefinition {
  const vectorNum = vector === 'one' ? 1 : vector === 'two' ? 2 : 3;
  const dataset = `${vector}-normal-${wordCount}`;
  const mnemonicKey = `mnemonic_${wordCount}_${vectorNum}`;

  const steps: RegressionStep[] = [
    {
      suiteId: 'import-wallet-verify',
      label: `导入 ${wordCount} 词 BIP39（${dataset}）并校验地址与公钥`,
      configOverrides: {
        dataset,
        mnemonicKey,
        wordCount,
      },
    },
    {
      suiteId: 'address-variant',
      label: `批量变种地址校验（${dataset}，100 条路径）`,
      configOverrides: { dataset },
    },
    {
      suiteId: 'passphrase-variants',
      label: `Passphrase 密语态变体校验（empty / 密语1 / 密语2，${dataset}）`,
      configOverrides: {
        dataset,
        // normal 标准态已由前置 import-wallet-verify 与 address-variant 完整覆盖，避免重复跑一遍
        passphraseVariants: ['passphrase_empty', 'passphrase_1', 'passphrase_2'],
      },
      isPassphraseVariantStep: true,
    },
  ];

  if (includePubkeyVariant) {
    steps.push({
      suiteId: 'pubkey-variant',
      label: `批量变种公钥校验（${dataset}）`,
      configOverrides: { dataset },
    });
  }

  if (includeSpecialPassphrase) {
    steps.push({
      suiteId: 'passphrase-special',
      label: `特殊字符 Passphrase 校验（9 组多语种/符号，${mnemonicKey}）`,
      configOverrides: { mnemonicKey },
      isPassphraseVariantStep: true,
    });
  }

  return {
    id,
    jiraKey: 'OK-26054',
    title: `BIP39 导入 / ${wordCount} 词 (${vector})`,
    group: 'bip39-import',
    description: `导入 ${dataset}，验证标准多链地址/公钥、100 条变种地址、Passphrase 4 态变体${
      includeSpecialPassphrase ? '及 9 组特殊字符 Passphrase' : ''
    }`,
    isAutomationTestParity: true,
    steps,
  };
}

function makeBip39CreateScenario(
  id: string,
  wordCount: 12 | 18 | 24
): RegressionScenarioDefinition {
  return {
    id,
    jiraKey: 'OK-26053',
    title: `BIP39 创建 / ${wordCount} 词`,
    group: 'bip39-create',
    description: `重置设备 → 机械臂 OCR 闭环创建 ${wordCount} 词 BIP39 钱包 → 多链地址、公钥及动态 Passphrase 校验`,
    isAutomationTestParity: true,
    steps: [
      {
        suiteId: 'create-wallet-verify',
        label: `创建 ${wordCount} 词 BIP39 钱包并完成地址/公钥/Passphrase 校验`,
        configOverrides: {
          wordCount,
          wipeBeforeCreate: true,
          verifyCreatePassphrase: true,
        },
      },
    ],
  };
}

function makeSlip39CreateScenario(
  id: string,
  caseLabel: string,
  shareCount: number,
  threshold: number
): RegressionScenarioDefinition {
  return {
    id,
    jiraKey: 'OK-5504',
    title: `SLIP39 创建 / ${caseLabel}`,
    group: 'slip39-create',
    description: `重置设备 → 创建 SLIP39 ${caseLabel}（${threshold}-of-${shareCount}）→ OCR 采集 RS1024 校验 → A=B=C 多链地址、公钥及动态 Passphrase 校验`,
    isAutomationTestParity: true,
    steps: [
      {
        suiteId: 'create-slip39-verify',
        label: `创建 SLIP39 ${caseLabel} 并完成 A=B=C 地址/公钥/Passphrase 校验`,
        configOverrides: {
          slip39ShareCount: shareCount,
          slip39Threshold: threshold,
          wipeBeforeCreate: true,
          verifyCreatePassphrase: true,
        },
      },
    ],
  };
}

function makeSlip39ImportScenario(
  id: string,
  caseLabel: string,
  dataset: string
): RegressionScenarioDefinition {
  return {
    id,
    jiraKey: 'OK-40090',
    title: `SLIP39 导入 / ${caseLabel}`,
    group: 'slip39-import',
    description: `重置设备 → 导入 SLIP39 ${caseLabel}（${dataset}）→ A=B=C 地址/公钥 + Passphrase 4 态校验`,
    isAutomationTestParity: true,
    steps: [
      {
        suiteId: 'import-slip39-verify',
        label: `导入 SLIP39 ${caseLabel}（${dataset}）并校验地址与公钥`,
        configOverrides: { dataset },
      },
      {
        suiteId: 'passphrase-variants',
        label: `SLIP39 Passphrase 密语态变体校验（empty / 密语1 / 密语2，${dataset}）`,
        configOverrides: {
          dataset,
          // normal 标准态已由前置 import-slip39-verify 完整覆盖，避免重复跑一遍
          passphraseVariants: ['passphrase_empty', 'passphrase_1', 'passphrase_2'],
        },
        isPassphraseVariantStep: true,
      },
    ],
  };
}

export const REGRESSION_SCENARIOS: RegressionScenarioDefinition[] = [
  // ── Core Device Health ──
  {
    id: 'device_health',
    title: '设备基础信息与固件状态检查',
    group: 'core',
    description: '验证设备发现、特性查询、运行/固件/Bootloader 状态与基础冒烟地址',
    isAutomationTestParity: false,
    steps: [
      { suiteId: 'device-info', label: '设备发现与状态检查' },
      { suiteId: 'functional', label: '设备固件与 Bootloader 检查' },
    ],
  },

  // ── Automation Test Scenario #1: API Standalone Closed-Loop ──
  {
    id: 'bip39_import_12_api',
    jiraKey: 'OK-26054',
    title: 'BIP39 导入 / API 专用助记词（链方法 + 盲签安全检查）',
    group: 'api',
    description: '导入 api-normal-12，执行 5 链 56 项链方法批量测试与 34 方法盲签安全矩阵',
    isAutomationTestParity: true,
    steps: [
      {
        suiteId: 'api-verify',
        label: 'API 专属闭环（api-normal-12 + chain-methods + security-check）',
      },
    ],
  },

  // ── Automation Test Scenarios #2~#4: BIP39 Create (12 / 18 / 24) ──
  makeBip39CreateScenario('ok26053_bip39_create_12', 12),
  makeBip39CreateScenario('ok26053_bip39_create_18', 18),
  makeBip39CreateScenario('ok26053_bip39_create_24', 24),

  // ── Automation Test Scenarios #5~#13: BIP39 Import (one/two/three × 12/18/24) ──
  // 特殊字符 Passphrase（9 组多语种/符号）按 12/18/24 词各保留 1 组代表向量（one），避免 9 遍重复执行
  makeBip39ImportScenario('ok26054_bip39_import_12', 12, 'one', true),
  makeBip39ImportScenario('ok26054_bip39_import_12_two', 12, 'two', false),
  makeBip39ImportScenario('ok26054_bip39_import_12_three', 12, 'three', false),
  makeBip39ImportScenario('ok26054_bip39_import_18', 18, 'one', true),
  makeBip39ImportScenario('ok26054_bip39_import_18_two', 18, 'two', false),
  makeBip39ImportScenario('ok26054_bip39_import_18_three', 18, 'three', false),
  makeBip39ImportScenario('ok26054_bip39_import_24', 24, 'one', true),
  makeBip39ImportScenario('ok26054_bip39_import_24_two', 24, 'two', false, true),
  makeBip39ImportScenario('ok26054_bip39_import_24_three', 24, 'three', false),

  // ── Automation Test Scenarios #14~#17: SLIP39 Create ──
  makeSlip39CreateScenario('ok5504_slip39_create_20_1of1', '20(1-1)', 1, 1),
  makeSlip39CreateScenario('ok5504_slip39_create_20_2of2', '20(2-2)', 2, 2),
  makeSlip39CreateScenario('ok5504_slip39_create_20_8of8', '20(8-8)', 8, 8),
  makeSlip39CreateScenario('ok5504_slip39_create_20_16of2', '20(16-2)', 16, 2),

  // ── Automation Test Scenarios #18~#22: SLIP39 Import ──
  makeSlip39ImportScenario('ok40090_slip39_import_20_1of1', '20(1-1)', 'count20_one_normal'),
  makeSlip39ImportScenario('ok40090_slip39_import_20_3of2', '20(3-2)', 'count20_two_normal'),
  makeSlip39ImportScenario('ok40090_slip39_import_20_16of16', '20(16-16)', 'count20_three_normal'),
  makeSlip39ImportScenario('ok40090_slip39_import_33_1of1', '33(1-1)', 'count33_one_normal'),
  makeSlip39ImportScenario('ok40090_slip39_import_33_2of3', '33(2-3)', 'count33_two_normal'),

  // ── Extended Expo-Example Modules ──
  {
    id: 'passphrase_session_stress',
    title: 'Passphrase Session 并发容量 LRU 压测与多隐藏钱包切换',
    group: 'passphrase',
    description: '对应 expo-example/passphrase-test：Session 上限 LRU 淘汰 + 5 链模式顺序/随机切换',
    isAutomationTestParity: false,
    steps: [
      {
        suiteId: 'passphrase-session',
        label: 'Session 容量压测与 5 链隐藏钱包切换',
      },
    ],
  },
  {
    id: 'pubkey_variant',
    title: '批量变种公钥校验（count24_two）',
    group: 'extended',
    description: '对应 expo-example/pubkeyTest/dataVariant：导入 two-normal-24 并校验多账户变种公钥',
    isAutomationTestParity: false,
    steps: [
      {
        suiteId: 'import-wallet-verify',
        label: '准备 two-normal-24 钱包环境',
        configOverrides: { dataset: 'two-normal-24', mnemonicKey: 'mnemonic_24_2', wordCount: 24, skipPubkey: true },
      },
      {
        suiteId: 'pubkey-variant',
        label: '批量变种公钥校验（two-normal-24）',
        configOverrides: { dataset: 'two-normal-24' },
      },
    ],
  },
  {
    id: 'functional_stress',
    title: '功能性压测（初始化耗时 + 锁屏/解锁/Passphrase 切换循环）',
    group: 'extended',
    description: '对应 expo-example/functionalTesting：InitDurationTest 延迟基准 + LockDeviceTest 全流程闭环',
    isAutomationTestParity: false,
    steps: [
      {
        suiteId: 'functional-stress',
        label: '初始化耗时基准 + 锁屏解锁与 Passphrase 开关切换压测',
      },
    ],
  },
  {
    id: 'attach_to_pin',
    title: 'Attach-to-PIN / 隐藏钱包主从隔离与反复切换验证',
    group: 'extended',
    description: '对应 expo-example/attachToPinTest：主钱包与隐藏钱包（支持 Attach-to-PIN 与主机 Passphrase）地址隔离与切换校验',
    isAutomationTestParity: false,
    steps: [
      {
        suiteId: 'attach-to-pin',
        label: '主钱包 / 隐藏钱包（Attach-to-PIN）多链隔离切换验证',
      },
    ],
  },
  {
    id: 'receive_address_qr_ocr',
    jiraKey: 'OK-54792',
    title: '设备端「收款」21 网络地址与二维码 OCR 三真值核对',
    group: 'extended',
    description:
      '对齐 QA-AGENTS（OK-54792 / OK-54793 / OK-20152）：遍历 21 链、派生路径切换、BTC 新鲜地址与账户边界（0 / 1000000001 / #55），执行 SDK == 二维码解码 == OCR 屏幕文本三真值校验',
    isAutomationTestParity: false,
    steps: [
      {
        suiteId: 'receive-address-verify',
        label: '设备端收款 21 网络 + 派生路径 + 新鲜地址 + 账户边界三真值核对',
      },
    ],
  },
  {
    id: 'ok54835_slip39_check_backup',
    jiraKey: 'OK-54835',
    title: 'SLIP39 设备端核对助记词（20词多份 + 33词单份 + 错误/重复修正）',
    group: 'extended',
    description:
      '对齐 QA-AGENTS OK-54835：机械臂自动验证 20 词多份/33 词单份及同源备份核对、错误主 PIN 扣减与复位、无效/非本机份额提示与修正、第二份重复/无效拦截与种子不变',
    isAutomationTestParity: false,
    steps: [
      {
        suiteId: 'slip39-check-backup',
        label: '执行 SLIP39 核对助记词全流程（OK-54835）',
      },
    ],
  },
  {
    id: 'ok54833_slip39_create_backup',
    jiraKey: 'OK-54833',
    title: 'SLIP39 设备端创建多重/新备份（2/2·3/2·8/3·16/16 + 33词 + 8/3 实机对照）',
    group: 'extended',
    description:
      '对齐 QA-AGENTS OK-54833：覆盖份额/阈值可选范围、错 PIN/无效/非本机/重复/不足阈值拦截、3 节点终止取消/停止、全矩阵实机抄写与 3 词核对、8/3 实机恢复对照与 33 词新备份',
    isAutomationTestParity: false,
    steps: [
      {
        suiteId: 'slip39-create-backup',
        label: '执行 SLIP39 创建新备份全矩阵（OK-54833）',
      },
    ],
  },
];

export const REGRESSION_SCENARIO_MAP: Record<string, RegressionScenarioDefinition> =
  Object.fromEntries(REGRESSION_SCENARIOS.map(s => [s.id, s]));

export const REGRESSION_TIERS: Record<
  RegressionTier,
  { title: string; description: string; scenarioIds: string[] }
> = {
  smoke: {
    title: '冒烟回归（约 15~20 分钟）',
    description: '设备基础状态 + API 专属闭环（5 链 56 用例 + 盲签安全矩阵）+ 功能性锁屏/耗时校验',
    scenarioIds: ['device_health', 'bip39_import_12_api', 'functional_stress'],
  },
  daily: {
    title: '每日核心回归（约 60~80 分钟）',
    description:
      '覆盖 API 闭环、BIP39 12 词导入（含变种地址/Passphrase 4 态/特殊字符）、Session 压测、SLIP39 20(1-1)/33(2-3) 导入、BIP39/SLIP39 创建、功能性压测与 Attach-to-PIN',
    scenarioIds: [
      'device_health',
      'bip39_import_12_api',
      'ok26054_bip39_import_12',
      'passphrase_session_stress',
      'attach_to_pin',
      'receive_address_qr_ocr',
      'functional_stress',
      'ok40090_slip39_import_20_1of1',
      'ok40090_slip39_import_33_2of3',
      'ok26053_bip39_create_12',
      'ok5504_slip39_create_20_1of1',
    ],
  },
  full: {
    title: '全量夜间回归（22 项 automation-test 全集 + 扩展模块）',
    description:
      '完整执行 expo-example/automation-test 全部 22 场景，叠加 Session 压测、变种公钥、功能性压测与 Attach-to-PIN',
    scenarioIds: [
      'device_health',
      'bip39_import_12_api',
      'ok26054_bip39_import_12',
      'passphrase_session_stress',
      'attach_to_pin',
      'receive_address_qr_ocr',
      'functional_stress',
      'ok26054_bip39_import_12_two',
      'ok26054_bip39_import_12_three',
      'ok26054_bip39_import_18',
      'ok26054_bip39_import_18_two',
      'ok26054_bip39_import_18_three',
      'ok26054_bip39_import_24',
      'ok26054_bip39_import_24_two',
      'ok26054_bip39_import_24_three',
      'ok40090_slip39_import_20_1of1',
      'ok40090_slip39_import_20_3of2',
      'ok40090_slip39_import_20_16of16',
      'ok40090_slip39_import_33_1of1',
      'ok40090_slip39_import_33_2of3',
      'ok26053_bip39_create_12',
      'ok26053_bip39_create_18',
      'ok26053_bip39_create_24',
      'ok5504_slip39_create_20_1of1',
      'ok5504_slip39_create_20_2of2',
      'ok5504_slip39_create_20_8of8',
      'ok5504_slip39_create_20_16of2',
      'ok54835_slip39_check_backup',
      'ok54833_slip39_create_backup',
    ],
  },
};

export function resolveRegressionScenarios(opts: {
  tier?: RegressionTier;
  scenarioIds?: string[];
}): RegressionScenarioDefinition[] {
  const ids =
    opts.scenarioIds && opts.scenarioIds.length > 0
      ? opts.scenarioIds
      : REGRESSION_TIERS[opts.tier ?? 'smoke'].scenarioIds;

  const resolved: RegressionScenarioDefinition[] = [];
  const seen = new Set<string>();
  for (const raw of ids) {
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    const def = REGRESSION_SCENARIO_MAP[id];
    if (!def) {
      throw new Error(
        `未知的回归场景 ID："${id}"。请运行 "onekey-cli-qa list-scenarios" 查看全部可用场景。`
      );
    }
    seen.add(id);
    resolved.push(def);
  }
  return resolved;
}
