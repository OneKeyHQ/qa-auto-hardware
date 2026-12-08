import type { ConnectProtocol, DeviceModel } from '../types';

export interface CompatibilityContext {
  deviceType: DeviceModel;
  protocol: ConnectProtocol;
  method: string;
  key?: string;
  params?: Record<string, unknown>;
  securityChecksDisabled?: boolean;
}

export interface CompatibilityDecision {
  supported: boolean;
  expectedSuccess: boolean;
  reason?: string;
  ruleId?: string;
}

export interface DeviceProfile {
  model: DeviceModel;
  displayName: string;
  defaultProtocol: ConnectProtocol;
  supportedProtocols: ConnectProtocol[];
  hasTouchscreen: boolean;
  screenConfirmStyle: 'buttons' | 'touch-slide' | 'touch-hold';
  description: string;
}

export const DEVICE_PROFILES: Record<Exclude<DeviceModel, 'unknown'>, DeviceProfile> = {
  classic: {
    model: 'classic',
    displayName: 'OneKey Classic',
    defaultProtocol: 'V1',
    supportedProtocols: ['V1'],
    hasTouchscreen: false,
    screenConfirmStyle: 'buttons',
    description: '经典四按键 OLED 硬件钱包（Protocol V1）',
  },
  classic1s: {
    model: 'classic1s',
    displayName: 'OneKey Classic 1S',
    defaultProtocol: 'V1',
    supportedProtocols: ['V1'],
    hasTouchscreen: false,
    screenConfirmStyle: 'buttons',
    description: '四按键 EAL6+ OLED 硬件钱包（Protocol V1）',
  },
  classicpure: {
    model: 'classicpure',
    displayName: 'OneKey Classic 1S Pure',
    defaultProtocol: 'V1',
    supportedProtocols: ['V1'],
    hasTouchscreen: false,
    screenConfirmStyle: 'buttons',
    description: '无电池版 Classic 1S Pure 硬件钱包（Protocol V1）',
  },
  mini: {
    model: 'mini',
    displayName: 'OneKey Mini',
    defaultProtocol: 'V1',
    supportedProtocols: ['V1'],
    hasTouchscreen: false,
    screenConfirmStyle: 'buttons',
    description: '小巧四按键彩屏 LCD 硬件钱包（Protocol V1）',
  },
  touch: {
    model: 'touch',
    displayName: 'OneKey Touch',
    defaultProtocol: 'V1',
    supportedProtocols: ['V1'],
    hasTouchscreen: true,
    screenConfirmStyle: 'touch-slide',
    description: '触控屏硬件钱包（Protocol V1）',
  },
  pro: {
    model: 'pro',
    displayName: 'OneKey Pro',
    defaultProtocol: 'V1',
    supportedProtocols: ['V1'],
    hasTouchscreen: true,
    screenConfirmStyle: 'touch-slide',
    description: '旗舰触控屏 + 指纹 + 气隙硬件钱包（Protocol V1）',
  },
  pro2: {
    model: 'pro2',
    displayName: 'OneKey Pro 2',
    defaultProtocol: 'V2',
    supportedProtocols: ['V2'],
    hasTouchscreen: true,
    screenConfirmStyle: 'touch-hold',
    description: '新一代 Protocol V2 旗舰触控屏硬件钱包',
  },
  neo: {
    model: 'neo',
    displayName: 'OneKey Neo',
    defaultProtocol: 'V2',
    supportedProtocols: ['V2'],
    hasTouchscreen: true,
    screenConfirmStyle: 'touch-hold',
    description: '新一代 Protocol V2 触控屏硬件钱包（支持 FIDO2）',
  },
};

export const ALL_DEVICE_MODELS = Object.keys(DEVICE_PROFILES) as Array<
  Exclude<DeviceModel, 'unknown'>
>;

/**
 * Exact V1-only method contract extracted from @onekeyfe/hd-core getMethodSupportedProtocols().
 * Methods NOT in this set (among the supported core API) run on BOTH V1 and V2.
 */
export const V1_ONLY_METHODS = new Set<string>([
  'evmSignMessageEIP712',
  'stellarGetAddress',
  'stellarSignTransaction',
  'nervosGetAddress',
  'nervosSignTransaction',
  'alephiumGetAddress',
  'alephiumSignMessage',
  'alephiumSignTransaction',
  'neoGetAddress',
  'neoSignTransaction',
  'dnxGetAddress',
  'dnxGetTrackingKey',
  'dnxSignTransaction',
  'scdoGetAddress',
  'scdoSignMessage',
  'scdoSignTransaction',
  'benfenGetAddress',
  'benfenGetPublicKey',
  'benfenSignMessage',
  'benfenSignTransaction',
  'nexaGetAddress',
  'nexaSignTransaction',
  'lnurlAuth',
  'deviceVerify',
  'allNetworkGetAddress',
]);

/**
 * SDK address method -> onekey-hw CLI chain identifier.
 */
export const ADDRESS_METHOD_TO_CLI_CHAIN: Record<string, string> = {
  evmGetAddress: 'evm',
  btcGetAddress: 'btc',
  solGetAddress: 'sol',
  tronGetAddress: 'tron',
  cosmosGetAddress: 'cosmos',
  cardanoGetAddress: 'cardano',
  polkadotGetAddress: 'polkadot',
  aptosGetAddress: 'aptos',
  suiGetAddress: 'sui',
  nearGetAddress: 'near',
  xrpGetAddress: 'xrp',
  stellarGetAddress: 'stellar',
  tonGetAddress: 'ton',
  filecoinGetAddress: 'filecoin',
  kaspaGetAddress: 'kaspa',
  algoGetAddress: 'algo',
  confluxGetAddress: 'conflux',
  nervosGetAddress: 'nervos',
  alephiumGetAddress: 'alephium',
  neoGetAddress: 'neo',
  starcoinGetAddress: 'starcoin',
  nemGetAddress: 'nem',
  dnxGetAddress: 'dnx',
  scdoGetAddress: 'scdo',
  benfenGetAddress: 'benfen',
  nexaGetAddress: 'nexa',
};

/**
 * SDK pubkey method -> onekey-hw CLI chain identifier (matches packages/hd-cli/src/chains.ts).
 */
export const PUBKEY_METHOD_TO_CLI_CHAIN: Record<string, string> = {
  evmGetPublicKey: 'evm',
  btcGetPublicKey: 'btc',
  aptosGetPublicKey: 'aptos',
  cosmosGetPublicKey: 'cosmos',
  suiGetPublicKey: 'sui',
  starcoinGetPublicKey: 'starcoin',
  nostrGetPublicKey: 'nostr',
  benfenGetPublicKey: 'benfen',
  cardanoGetPublicKey: 'cardano',
};

/**
 * SDK signTransaction method -> onekey-hw CLI chain identifier.
 */
export const SIGN_TX_METHOD_TO_CLI_CHAIN: Record<string, string> = {
  evmSignTransaction: 'evm',
  btcSignTransaction: 'btc',
  solSignTransaction: 'sol',
  tronSignTransaction: 'tron',
  cosmosSignTransaction: 'cosmos',
  aptosSignTransaction: 'aptos',
  suiSignTransaction: 'sui',
  nearSignTransaction: 'near',
  xrpSignTransaction: 'xrp',
  stellarSignTransaction: 'stellar',
  polkadotSignTransaction: 'polkadot',
  filecoinSignTransaction: 'filecoin',
  kaspaSignTransaction: 'kaspa',
  algoSignTransaction: 'algo',
  confluxSignTransaction: 'conflux',
  nervosSignTransaction: 'nervos',
  alephiumSignTransaction: 'alephium',
  neoSignTransaction: 'neo',
  dnxSignTransaction: 'dnx',
  scdoSignTransaction: 'scdo',
  benfenSignTransaction: 'benfen',
  nexaSignTransaction: 'nexa',
  cardanoSignTransaction: 'cardano',
  starcoinSignTransaction: 'starcoin',
};

/**
 * SDK signMessage method -> onekey-hw CLI chain identifier.
 */
export const SIGN_MSG_METHOD_TO_CLI_CHAIN: Record<string, string> = {
  evmSignMessage: 'evm',
  btcSignMessage: 'btc',
  solSignMessage: 'sol',
  tronSignMessage: 'tron',
  aptosSignMessage: 'aptos',
  suiSignMessage: 'sui',
  confluxSignMessage: 'conflux',
  starcoinSignMessage: 'starcoin',
  tonSignMessage: 'ton',
  nostrSignEvent: 'nostr',
  scdoSignMessage: 'scdo',
  alephiumSignMessage: 'alephium',
  benfenSignMessage: 'benfen',
  cardanoSignMessage: 'cardano',
};

interface OverrideRule {
  id: string;
  methods: string[];
  when?: (ctx: CompatibilityContext) => boolean;
  expected: boolean;
  reason: string;
}

const DEVICE_OVERRIDES: Partial<Record<DeviceModel, OverrideRule[]>> = {
  classic: [
    {
      id: 'classic-unsupported-methods',
      methods: [
        'benfenGetAddress',
        'alephiumGetAddress',
        'alephiumSignTransaction',
        'alephiumSignMessage',
        'scdoGetAddress',
        'scdoSignTransaction',
        'scdoSignMessage',
        'tonGetAddress',
        'tonSignMessage',
        'tonSignProof',
        'neoGetAddress',
        'neoSignTransaction',
        'btcSignPsbt',
        'aptosSignInMessage',
        'deviceRebootToBoardloader',
      ],
      expected: false,
      reason: 'Classic 固件不支持该方法',
    },
    {
      id: 'classic-eip7702',
      methods: ['evmSignTransaction'],
      when: ({ params }) => {
        const tx = params?.transaction as Record<string, unknown> | undefined;
        return Boolean(tx?.authorizationList);
      },
      expected: false,
      reason: 'Classic 不支持 EIP-7702 authorizationList',
    },
    {
      id: 'classic-stellar-coin60-expected-success',
      methods: ['stellarSignTransaction'],
      when: ({ key }) => key === '60',
      expected: true,
      reason: 'Classic 允许 Stellar 使用 coinType 60',
    },
    {
      id: 'classic-nem-coin60-expected-success',
      methods: ['nemSignTransaction'],
      when: ({ key }) => key === '60',
      expected: true,
      reason: 'Classic 允许 NEM 使用 coinType 60',
    },
  ],
  classic1s: [
    {
      id: 'classic1s-dnx-limit',
      methods: ['dnxGetAddress', 'dnxSignTransaction'],
      expected: false,
      reason: '受限于硬件性能，Classic 1S 不支持 DNX',
    },
    {
      id: 'classic1s-stellar-coin60-safety-off',
      methods: ['stellarSignTransaction'],
      when: ({ key, securityChecksDisabled }) => key === '60' && securityChecksDisabled === true,
      expected: true,
      reason: '关闭安全检查时，Classic 1S 允许 Stellar 使用 coinType 60',
    },
    {
      id: 'classic1s-nem-coin60-safety-off',
      methods: ['nemSignTransaction'],
      when: ({ key, securityChecksDisabled }) => key === '60' && securityChecksDisabled === true,
      expected: true,
      reason: '关闭安全检查时，Classic 1S 允许 NEM 使用 coinType 60',
    },
  ],
  classicpure: [
    {
      id: 'classicpure-dnx-limit',
      methods: ['dnxGetAddress', 'dnxSignTransaction'],
      expected: false,
      reason: '受限于硬件性能，Classic 1S Pure 不支持 DNX',
    },
    {
      id: 'classicpure-stellar-coin60-safety-off',
      methods: ['stellarSignTransaction'],
      when: ({ key, securityChecksDisabled }) => key === '60' && securityChecksDisabled === true,
      expected: true,
      reason: '关闭安全检查时，Classic 1S Pure 允许 Stellar 使用 coinType 60',
    },
    {
      id: 'classicpure-nem-coin60-safety-off',
      methods: ['nemSignTransaction'],
      when: ({ key, securityChecksDisabled }) => key === '60' && securityChecksDisabled === true,
      expected: true,
      reason: '关闭安全检查时，Classic 1S Pure 允许 NEM 使用 coinType 60',
    },
  ],
  mini: [
    {
      id: 'mini-unsupported-sign-methods',
      methods: [
        'alephiumSignTransaction',
        'alephiumSignMessage',
        'dnxSignTransaction',
        'neoSignTransaction',
        'scdoSignTransaction',
        'scdoSignMessage',
        'tonSignMessage',
        'tonSignProof',
        'tronSignMessage',
      ],
      expected: false,
      reason: 'Mini 固件不支持该方法',
    },
    {
      id: 'mini-nem-coin60-expected-success',
      methods: ['nemSignTransaction'],
      when: ({ key }) => key === '60',
      expected: true,
      reason: 'Mini 允许 NEM 使用 coinType 60',
    },
    {
      id: 'mini-stellar-coin60-expected-success',
      methods: ['stellarSignTransaction'],
      when: ({ key }) => key === '60',
      expected: true,
      reason: 'Mini 允许 Stellar 使用 coinType 60',
    },
  ],
  touch: [
    {
      id: 'touch-unsupported-sign-methods',
      methods: [
        'alephiumSignTransaction',
        'alephiumSignMessage',
        'dnxSignTransaction',
        'neoSignTransaction',
        'scdoSignTransaction',
        'scdoSignMessage',
      ],
      expected: false,
      reason: 'Touch 固件不支持该方法',
    },
  ],
  pro: [
    {
      id: 'pro-dnx-unsupported',
      methods: ['dnxGetAddress', 'dnxSignTransaction'],
      expected: false,
      reason: 'Pro 不支持 DNX',
    },
  ],
  pro2: [],
  neo: [
    {
      id: 'neo-unregistered-v2-handlers',
      methods: [
        'starcoinGetAddress',
        'starcoinGetPublicKey',
        'starcoinSignMessage',
        'starcoinSignTransaction',
        'starcoinVerifyMessage',
        'nemGetAddress',
        'nemSignTransaction',
      ],
      expected: false,
      reason: 'Neo 固件（1.0.2）未注册 Starcoin（10300/10302）与 NEM（67）的 protobuf 处理器',
    },
  ],
};

export function normalizeDeviceModel(raw?: string | null): DeviceModel {
  if (!raw) return 'unknown';
  const s = raw.toLowerCase().replace(/[\s_-]+/g, '');
  if (s === 'classic1s' || s === 'classic1spure') {
    return s === 'classic1spure' ? 'classicpure' : 'classic1s';
  }
  if (s === 'classicpure' || s === 'pure') return 'classicpure';
  if (s === 'classic') return 'classic';
  if (s === 'mini') return 'mini';
  if (s === 'touch') return 'touch';
  if (s === 'pro2') return 'pro2';
  if (s === 'pro') return 'pro';
  if (s === 'neo') return 'neo';
  return 'unknown';
}

export function getDefaultProtocolForDevice(model: DeviceModel): ConnectProtocol {
  if (model === 'neo' || model === 'pro2') return 'V2';
  return 'V1';
}

/**
 * Evaluate whether a method/case is supported on the given device model & protocol.
 * Mirrors expo-example/src/testTools/deviceCompatibility + Protocol V1/V2 contract.
 */
export function evaluateCompatibility(
  ctx: CompatibilityContext,
  defaultExpected = true
): CompatibilityDecision {
  // 1. Protocol V2 contract gate
  if (ctx.protocol === 'V2' && V1_ONLY_METHODS.has(ctx.method)) {
    return {
      supported: false,
      expectedSuccess: false,
      ruleId: 'protocol-v2-unsupported',
      reason: `${ctx.method} 仅支持 Protocol V1，Protocol V2 设备（${ctx.deviceType}）不可用`,
    };
  }

  // 2. Device plugin overrides (in order)
  const rules = DEVICE_OVERRIDES[ctx.deviceType] || [];
  for (const rule of rules) {
    if (!rule.methods.includes(ctx.method)) continue;
    if (rule.when && !rule.when(ctx)) continue;
    return {
      supported: rule.expected,
      expectedSuccess: rule.expected,
      ruleId: rule.id,
      reason: rule.reason,
    };
  }

  return {
    supported: true,
    expectedSuccess: defaultExpected,
  };
}

/**
 * Checks whether stock `onekey-hw` CLI exposes all required chain-specific parameters
 * for an address/pubkey dataset entry (so non-default fork params aren't falsely tested as default).
 */
export function checkCliAddressParamCompatibility(
  method: string,
  params: Record<string, unknown> = {}
): { supported: boolean; reason?: string } {
  const cliChain = ADDRESS_METHOD_TO_CLI_CHAIN[method];
  if (!cliChain) {
    return {
      supported: false,
      reason: `方法 ${method} 未在 onekey-hw get-address/batch-get-address 中映射`,
    };
  }

  if (method === 'btcGetAddress') {
    const coin = typeof params.coin === 'string' ? params.coin.toLowerCase() : 'btc';
    if (coin !== 'btc') {
      return {
        supported: false,
        reason: `onekey-hw get-address 固定使用 coin='btc'（数据集要求 coin='${coin}'）`,
      };
    }
  }

  if (method === 'polkadotGetAddress') {
    const network = typeof params.network === 'string' ? params.network.toLowerCase() : 'polkadot';
    const prefix = params.prefix !== undefined ? String(params.prefix) : '0';
    if (network !== 'polkadot' || prefix !== '0') {
      return {
        supported: false,
        reason: `onekey-hw get-address 固定使用 network='polkadot' / prefix=0（数据集要求 network='${network}', prefix=${prefix}）`,
      };
    }
  }

  if (method === 'cosmosGetAddress') {
    const hrp = typeof params.hrp === 'string' ? params.hrp.toLowerCase() : 'cosmos';
    if (hrp !== 'cosmos') {
      return {
        supported: false,
        reason: `onekey-hw get-address 固定使用 hrp='cosmos'（数据集要求 hrp='${hrp}'）`,
      };
    }
  }

  if (method === 'cardanoGetAddress') {
    const ap = params.addressParameters as Record<string, unknown> | undefined;
    if (ap && ap.addressType !== undefined && Number(ap.addressType) !== 0) {
      return {
        supported: false,
        reason: `onekey-hw cardano get-address 固定使用 addressType=0`,
      };
    }
    if (ap && ap.stakingPath) {
      return {
        supported: false,
        reason: `onekey-hw cardano get-address 未透传 stakingPath 参数（addressType=0 需传入 stakingPath）`,
      };
    }
    if (params.derivationType !== undefined && Number(params.derivationType) !== 1) {
      return {
        supported: false,
        reason: `onekey-hw cardano get-address 固定使用 derivationType=1（数据集要求 ${params.derivationType}）`,
      };
    }
  }

  if (method === 'tonGetAddress') {
    if (params.isBounceable === true || params.isTestnetOnly === true) {
      return {
        supported: false,
        reason: `onekey-hw ton get-address 默认使用主网非弹回（non-bounceable）v4R2 地址`,
      };
    }
    if (params.walletVersion !== undefined && Number(params.walletVersion) !== 3) {
      return {
        supported: false,
        reason: `onekey-hw ton get-address 固定使用 walletVersion=3（v4R2）`,
      };
    }
  }

  if (method === 'kaspaGetAddress') {
    const prefix = typeof params.prefix === 'string' ? params.prefix.toLowerCase() : 'kaspa';
    if (prefix !== 'kaspa') {
      return {
        supported: false,
        reason: `onekey-hw kaspa get-address 固定使用 prefix='kaspa'（数据集要求 '${prefix}'）`,
      };
    }
  }

  if (method === 'nervosGetAddress') {
    const network = typeof params.network === 'string' ? params.network.toLowerCase() : 'ckb';
    if (network !== 'ckb') {
      return {
        supported: false,
        reason: `onekey-hw nervos get-address 固定使用 network='ckb'`,
      };
    }
  }

  return { supported: true };
}

export function checkCliPubkeyParamCompatibility(
  method: string,
  params: Record<string, unknown> = {}
): { supported: boolean; reason?: string } {
  const cliChain = PUBKEY_METHOD_TO_CLI_CHAIN[method];
  if (!cliChain) {
    return {
      supported: false,
      reason: `方法 ${method} 未在 onekey-hw get-public-key 中映射`,
    };
  }
  if (method === 'btcGetPublicKey') {
    const coin = typeof params.coin === 'string' ? params.coin.toLowerCase() : 'btc';
    if (coin !== 'btc') {
      return {
        supported: false,
        reason: `onekey-hw get-public-key 固定使用 coin='btc'（数据集要求 coin='${coin}'）`,
      };
    }
  }
  return { supported: true };
}

/**
 * Checks whether stock `onekey-hw` CLI forwards all required SDK parameters for a signing method.
 */
export function checkCliSignParamCompatibility(
  method: string
): { supported: boolean; reason?: string } {
  if (method === 'tronSignMessage') {
    return {
      supported: false,
      reason: `onekey-hw sign-message --chain tron 未透传 messageType='V2'，hd-core 会直接拒签 V1 遗留消息`,
    };
  }
  if (method === 'aptosSignMessage') {
    return {
      supported: false,
      reason: `onekey-hw sign-message --chain aptos 未透传必填字段 payload.nonce，hd-core 参数校验会直接报错`,
    };
  }
  return { supported: true };
}
