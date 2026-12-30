import { createPassphraseSessionFromContext } from '../cli/passphraseSession';
import {
  compareOcrScreenAddress,
  decodeQrFromImageBuffer,
  normalizeQrAddressPayload,
} from '../validators/qrDecoder';

import type { OcrBox } from '../copilot/mcpArmCopilot';
import type { CaseResult, SuiteContext, TestSuiteDefinition } from '../types';

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

interface PathVariantSpec {
  /** Label shown in Neo "选择派生路径" bottom sheet. */
  uiLabel: string;
  /** Regex matching OCR text in the path picker sheet. */
  uiRegex: RegExp;
  /** SDK method & params builder for a given 0-based accountIndex and addressIndex. */
  buildSdkCall: (accountIndex: number, addressIndex?: number) => {
    method: string;
    params: Record<string, unknown>;
    displayPath: string;
  };
}

interface ReceiveNetworkSpec {
  id: string;
  uiName: string;
  /** Regex matching this network row in "选择网络" list (tolerant to icon prefixes). */
  uiRegex: RegExp;
  /** Regex matching the network title on its detail page. */
  detailTitleRegex: RegExp;
  /** Whether Neo displays the top-right derivation path selector on this network's detail page. */
  hasPathSelector: boolean;
  /** Whether Neo displays the "地址 #1" fresh address selector (Bitcoin). */
  hasFreshAddress?: boolean;
  /** Default SDK call for 0-based accountIndex & addressIndex. */
  defaultSdkCall?: (accountIndex: number, addressIndex?: number) => {
    method: string;
    params: Record<string, unknown>;
    displayPath: string;
    extractAddress?: (payload: any) => string;
  };
  /** Alternative derivation paths shown in the top-right "选择派生路径" bottom sheet. */
  pathVariants?: PathVariantSpec[];
  /** Default UI label of the initially selected path (for switching back cleanly). */
  defaultPathUiLabel?: string;
}

const RECEIVE_NETWORK_CATALOG: ReceiveNetworkSpec[] = [
  {
    id: 'btc',
    uiName: 'Bitcoin',
    uiRegex: /^Bitcoin$/i,
    detailTitleRegex: /^Bitcoin$/i,
    hasPathSelector: true,
    hasFreshAddress: true,
    defaultPathUiLabel: 'Taproot',
    defaultSdkCall: (acc, addr = 0) => ({
      method: 'btcGetAddress',
      params: { path: `m/86'/0'/${acc}'/0/${addr}`, coin: 'btc', showOnOneKey: false },
      displayPath: `m/86'/0'/${acc}'/0/${addr}`,
    }),
    pathVariants: [
      {
        uiLabel: 'Nested Segwit',
        uiRegex: /Nested\s*Segwit/i,
        buildSdkCall: (acc, addr = 0) => ({
          method: 'btcGetAddress',
          params: { path: `m/49'/0'/${acc}'/0/${addr}`, coin: 'btc', showOnOneKey: false },
          displayPath: `m/49'/0'/${acc}'/0/${addr}`,
        }),
      },
      {
        uiLabel: 'Native Segwit',
        uiRegex: /Native\s*Segwit/i,
        buildSdkCall: (acc, addr = 0) => ({
          method: 'btcGetAddress',
          params: { path: `m/84'/0'/${acc}'/0/${addr}`, coin: 'btc', showOnOneKey: false },
          displayPath: `m/84'/0'/${acc}'/0/${addr}`,
        }),
      },
      {
        uiLabel: 'Legacy',
        uiRegex: /^Legacy$/i,
        buildSdkCall: (acc, addr = 0) => ({
          method: 'btcGetAddress',
          params: { path: `m/44'/0'/${acc}'/0/${addr}`, coin: 'btc', showOnOneKey: false },
          displayPath: `m/44'/0'/${acc}'/0/${addr}`,
        }),
      },
      {
        uiLabel: 'Taproot',
        uiRegex: /^Taproot$/i,
        buildSdkCall: (acc, addr = 0) => ({
          method: 'btcGetAddress',
          params: { path: `m/86'/0'/${acc}'/0/${addr}`, coin: 'btc', showOnOneKey: false },
          displayPath: `m/86'/0'/${acc}'/0/${addr}`,
        }),
      },
    ],
  },
  {
    id: 'evm',
    uiName: 'Ethereum',
    uiRegex: /^Ethereum$/i,
    detailTitleRegex: /^Ethereum$/i,
    hasPathSelector: true,
    defaultPathUiLabel: 'BIP44 Standard',
    defaultSdkCall: acc => ({
      method: 'evmGetAddress',
      params: { path: `m/44'/60'/0'/0/${acc}`, showOnOneKey: false },
      displayPath: `m/44'/60'/0'/0/${acc}`,
    }),
    pathVariants: [
      {
        uiLabel: 'Ledger Live',
        uiRegex: /Ledger\s*Live/i,
        buildSdkCall: acc => ({
          method: 'evmGetAddress',
          params: { path: `m/44'/60'/${acc}'/0/0`, showOnOneKey: false },
          displayPath: `m/44'/60'/${acc}'/0/0`,
        }),
      },
      {
        uiLabel: 'BIP44 Standard',
        uiRegex: /BIP44/i,
        buildSdkCall: acc => ({
          method: 'evmGetAddress',
          params: { path: `m/44'/60'/0'/0/${acc}`, showOnOneKey: false },
          displayPath: `m/44'/60'/0'/0/${acc}`,
        }),
      },
    ],
  },
  {
    id: 'sol',
    uiName: 'Solana',
    uiRegex: /Solana$/i,
    detailTitleRegex: /Solana/i,
    hasPathSelector: true,
    defaultPathUiLabel: 'BIP44 Standard',
    defaultSdkCall: acc => ({
      method: 'solGetAddress',
      params: { path: `m/44'/501'/${acc}'/0'`, showOnOneKey: false },
      displayPath: `m/44'/501'/${acc}'/0'`,
    }),
    pathVariants: [
      {
        uiLabel: 'Ledger Live',
        uiRegex: /Ledger\s*Live/i,
        buildSdkCall: acc => ({
          method: 'solGetAddress',
          params: { path: `m/44'/501'/${acc}'`, showOnOneKey: false },
          displayPath: `m/44'/501'/${acc}'`,
        }),
      },
      {
        uiLabel: 'BIP44 Standard',
        uiRegex: /BIP44/i,
        buildSdkCall: acc => ({
          method: 'solGetAddress',
          params: { path: `m/44'/501'/${acc}'/0'`, showOnOneKey: false },
          displayPath: `m/44'/501'/${acc}'/0'`,
        }),
      },
    ],
  },
  {
    id: 'tron',
    uiName: 'Tron',
    uiRegex: /^Tron$/i,
    detailTitleRegex: /^Tron$/i,
    hasPathSelector: false,
    defaultSdkCall: acc => ({
      method: 'tronGetAddress',
      params: { path: `m/44'/195'/0'/0/${acc}`, showOnOneKey: false },
      displayPath: `m/44'/195'/0'/0/${acc}`,
    }),
  },
  {
    id: 'ton',
    uiName: 'TON',
    uiRegex: /^TON$/i,
    detailTitleRegex: /^TON$/i,
    hasPathSelector: false,
    defaultSdkCall: acc => ({
      method: 'tonGetAddress',
      params: { path: `m/44'/607'/${acc}'`, showOnOneKey: false },
      displayPath: `m/44'/607'/${acc}'`,
    }),
  },
  {
    id: 'kaspa',
    uiName: 'Kaspa',
    uiRegex: /^Kaspa$/i,
    detailTitleRegex: /^Kaspa$/i,
    hasPathSelector: true,
    defaultSdkCall: acc => ({
      method: 'kaspaGetAddress',
      params: {
        path: `m/44'/111111'/0'/0/${acc}`,
        prefix: 'kaspa',
        scheme: 'schnorr',
        showOnOneKey: false,
      },
      displayPath: `m/44'/111111'/0'/0/${acc}`,
    }),
  },
  {
    id: 'sui',
    uiName: 'SUI',
    uiRegex: /^SUI$/i,
    detailTitleRegex: /^SUI$/i,
    hasPathSelector: false,
    defaultSdkCall: acc => ({
      method: 'suiGetAddress',
      params: { path: `m/44'/784'/${acc}'/0'/0'`, showOnOneKey: false },
      displayPath: `m/44'/784'/${acc}'/0'/0'`,
    }),
  },
  {
    id: 'doge',
    uiName: 'Dogecoin',
    uiRegex: /Dogecoin/i,
    detailTitleRegex: /Dogecoin/i,
    hasPathSelector: false,
    defaultSdkCall: acc => ({
      method: 'btcGetAddress',
      params: { path: `m/44'/3'/${acc}'/0/0`, coin: 'doge', showOnOneKey: false },
      displayPath: `m/44'/3'/${acc}'/0/0`,
    }),
  },
  {
    id: 'cardano',
    uiName: 'Cardano',
    uiRegex: /Cardano/i,
    detailTitleRegex: /Cardano/i,
    hasPathSelector: false,
    defaultSdkCall: acc => ({
      method: 'cardanoGetAddress',
      params: {
        addressParameters: {
          addressType: 0,
          path: `m/1852'/1815'/${acc}'/0/0`,
          stakingPath: `m/1852'/1815'/${acc}'/2/0`,
        },
        protocolMagic: 764824073,
        networkId: 1,
        derivationType: 1,
        address: '',
        showOnOneKey: false,
        isCheck: false,
      },
      displayPath: `m/1852'/1815'/${acc}'/0/0`,
    }),
  },
  {
    id: 'xrp',
    uiName: 'XRP Ledger',
    uiRegex: /XRP/i,
    detailTitleRegex: /XRP/i,
    hasPathSelector: false,
    defaultSdkCall: acc => ({
      method: 'xrpGetAddress',
      params: { path: `m/44'/144'/${acc}'/0/0`, showOnOneKey: false },
      displayPath: `m/44'/144'/${acc}'/0/0`,
    }),
  },
  {
    id: 'aptos',
    uiName: 'Aptos',
    uiRegex: /^Aptos$/i,
    detailTitleRegex: /^Aptos$/i,
    hasPathSelector: false,
    defaultSdkCall: acc => ({
      method: 'aptosGetAddress',
      params: { path: `m/44'/637'/${acc}'/0'/0'`, showOnOneKey: false },
      displayPath: `m/44'/637'/${acc}'/0'/0'`,
    }),
  },
  {
    id: 'algo',
    uiName: 'Algorand',
    uiRegex: /Algorand/i,
    detailTitleRegex: /Algorand/i,
    hasPathSelector: false,
    defaultSdkCall: acc => ({
      method: 'algoGetAddress',
      params: { path: `m/44'/283'/0'/0'/${acc}'`, showOnOneKey: false },
      displayPath: `m/44'/283'/0'/0'/${acc}'`,
    }),
  },
  {
    id: 'bch',
    uiName: 'Bitcoin Cash',
    uiRegex: /Bitcoin\s*Cash/i,
    detailTitleRegex: /Bitcoin\s*Cash/i,
    hasPathSelector: false,
    defaultSdkCall: acc => ({
      method: 'btcGetAddress',
      params: { path: `m/44'/145'/${acc}'/0/0`, coin: 'bch', showOnOneKey: false },
      displayPath: `m/44'/145'/${acc}'/0/0`,
    }),
  },
  {
    id: 'conflux',
    uiName: 'Conflux',
    uiRegex: /Conflux/i,
    detailTitleRegex: /Conflux/i,
    hasPathSelector: false,
    defaultSdkCall: acc => ({
      method: 'confluxGetAddress',
      params: { path: `m/44'/503'/0'/0/${acc}`, chainId: 1029, showOnOneKey: false },
      displayPath: `m/44'/503'/0'/0/${acc}`,
    }),
  },
  {
    id: 'cosmos',
    uiName: 'Cosmos',
    uiRegex: /^Cosmos$/i,
    detailTitleRegex: /^Cosmos$/i,
    hasPathSelector: false,
    defaultSdkCall: acc => ({
      method: 'cosmosGetAddress',
      params: { path: `m/44'/118'/0'/0/${acc}`, hrp: 'cosmos', showOnOneKey: false },
      displayPath: `m/44'/118'/0'/0/${acc}`,
    }),
  },
  {
    id: 'filecoin',
    uiName: 'Filecoin',
    uiRegex: /Filecoin/i,
    detailTitleRegex: /Filecoin/i,
    hasPathSelector: false,
    defaultSdkCall: acc => ({
      method: 'filecoinGetAddress',
      params: { path: `m/44'/461'/0'/0/${acc}`, showOnOneKey: false },
      displayPath: `m/44'/461'/0'/0/${acc}`,
    }),
  },
  {
    id: 'ltc',
    uiName: 'Litecoin',
    uiRegex: /Litecoin/i,
    detailTitleRegex: /Litecoin/i,
    hasPathSelector: true,
    defaultPathUiLabel: 'Nested Segwit',
    defaultSdkCall: acc => ({
      method: 'btcGetAddress',
      params: { path: `m/49'/2'/${acc}'/0/0`, coin: 'ltc', showOnOneKey: false },
      displayPath: `m/49'/2'/${acc}'/0/0`,
    }),
    pathVariants: [
      {
        uiLabel: 'Nested Segwit',
        uiRegex: /Nested\s*Segwit/i,
        buildSdkCall: acc => ({
          method: 'btcGetAddress',
          params: { path: `m/49'/2'/${acc}'/0/0`, coin: 'ltc', showOnOneKey: false },
          displayPath: `m/49'/2'/${acc}'/0/0`,
        }),
      },
      {
        uiLabel: 'Legacy',
        uiRegex: /^Legacy$/i,
        buildSdkCall: acc => ({
          method: 'btcGetAddress',
          params: { path: `m/44'/2'/${acc}'/0/0`, coin: 'ltc', showOnOneKey: false },
          displayPath: `m/44'/2'/${acc}'/0/0`,
        }),
      },
      {
        uiLabel: 'Native Segwit',
        uiRegex: /Native\s*Segwit/i,
        buildSdkCall: acc => ({
          method: 'btcGetAddress',
          params: { path: `m/84'/2'/${acc}'/0/0`, coin: 'ltc', showOnOneKey: false },
          displayPath: `m/84'/2'/${acc}'/0/0`,
        }),
      },
    ],
  },
  {
    id: 'near',
    uiName: 'NEAR',
    uiRegex: /^NEAR$/i,
    detailTitleRegex: /^NEAR$/i,
    hasPathSelector: false,
    defaultSdkCall: acc => ({
      method: 'nearGetAddress',
      params: { path: `m/44'/397'/${acc}'`, showOnOneKey: false },
      displayPath: `m/44'/397'/${acc}'`,
    }),
  },
  {
    id: 'nostr',
    uiName: 'Nostr',
    uiRegex: /^Nostr$/i,
    detailTitleRegex: /^Nostr$/i,
    hasPathSelector: false,
    defaultSdkCall: acc => ({
      method: 'nostrGetPublicKey',
      params: { path: `m/44'/1237'/${acc}'/0/0`, showOnOneKey: false },
      displayPath: `m/44'/1237'/${acc}'/0/0`,
      extractAddress: p => String(p?.npub || ''),
    }),
  },
  {
    id: 'polkadot',
    uiName: 'Polkadot',
    uiRegex: /Polkadot/i,
    detailTitleRegex: /Polkadot/i,
    hasPathSelector: false,
    defaultSdkCall: acc => ({
      method: 'polkadotGetAddress',
      params: {
        path: `m/44'/354'/${acc}'/0'/0'`,
        prefix: '0',
        network: 'polkadot',
        showOnOneKey: false,
      },
      displayPath: `m/44'/354'/${acc}'/0'/0'`,
    }),
  },
  {
    id: 'zcash',
    uiName: 'Zcash',
    uiRegex: /Zcash/i,
    detailTitleRegex: /Zcash/i,
    hasPathSelector: true,
    defaultSdkCall: acc => ({
      method: 'btcGetAddress',
      params: { path: `m/44'/133'/${acc}'/0/0`, coin: 'zec', showOnOneKey: false },
      displayPath: `m/44'/133'/${acc}'/0/0`,
    }),
  },
];

/** Calibrated Neo 1.0.3 "前往账户" numeric keypad coordinates (from live OCR verification). */
const NEO_GOTO_KEYPAD: Record<string, { x: number; y: number }> = {
  '1': { x: 199, y: 59 },
  '2': { x: 213, y: 60 },
  '3': { x: 228, y: 61 },
  '4': { x: 198, y: 71 },
  '5': { x: 213, y: 72 },
  '6': { x: 228, y: 72 },
  '7': { x: 198, y: 83 },
  '8': { x: 212, y: 84 },
  '9': { x: 227, y: 84 },
  '0': { x: 212, y: 95 },
  clear: { x: 198, y: 95 },
  confirm: { x: 227, y: 95 },
};

const ACCOUNT_SWITCH_TARGET = 55; // 1-based Account #55 -> 0-based index 54

async function waitForDetailPage(
  ctx: SuiteContext,
  timeoutMs = 8000
): Promise<{ ready: boolean; boxes: OcrBox[]; text: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const scan = await ctx.copilot.scanScreen(false);
    const boxes = scan?.boxes ?? [];
    const text = scan?.text ?? '';
    const hasDone = boxes.some(b => b.armCoord && /^(完成|Done)$/i.test(b.text.trim()));
    if (hasDone) {
      // Wait an extra beat if the QR/address area is still loading
      const hasAddrText = boxes.some(
        b => b.y >= 1205 && b.y <= 1535 && /[0-9a-zA-Z]{4,}/.test(b.text)
      );
      if (hasAddrText) {
        return { ready: true, boxes, text };
      }
    }
    await sleep(600);
  }
  const finalScan = await ctx.copilot.scanScreen(false);
  return {
    ready: Boolean(finalScan?.boxes?.some(b => /^(完成|Done)$/i.test(b.text.trim()))),
    boxes: finalScan?.boxes ?? [],
    text: finalScan?.text ?? '',
  };
}

async function verifyCurrentReceiveScreen(
  ctx: SuiteContext,
  opts: {
    caseId: string;
    label: string;
    method: string;
    chainId: string;
    displayPath: string;
    expectedAddress?: string;
    alternativeExpectedAddresses?: Array<{ label: string; address: string }>;
    assertNoPathSelector?: boolean;
  }
): Promise<CaseResult> {
  const started = Date.now();
  const detail = await waitForDetailPage(ctx, 9000);
  if (!detail.ready) {
    return {
      id: opts.caseId,
      suite: 'receive-address-verify',
      name: opts.label,
      method: opts.method,
      chain: opts.chainId,
      path: opts.displayPath,
      status: 'FAIL',
      durationMs: Date.now() - started,
      expected: opts.expectedAddress,
      reason: `未进入收款详情页（当前屏幕：${detail.text.replace(/\s+/g, ' ').slice(0, 60)}）`,
    };
  }

  // Capture raw camera frame & decode QR code (up to 2 attempts in case of transient glare)
  let qrData: string | undefined;
  let qrStrategy = '';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const frame = await ctx.copilot.captureFrame();
    if (frame.ok && frame.buffer) {
      const dec = decodeQrFromImageBuffer(frame.buffer, { mimeType: frame.mimeType });
      if (dec.ok && dec.data) {
        qrData = normalizeQrAddressPayload(dec.data);
        qrStrategy = `${dec.strategy} (${dec.durationMs}ms)`;
        break;
      }
    }
    if (attempt === 0) await sleep(450);
  }

  // Resolve effective expected address (handles chains whose default path could match one of multiple candidates)
  let targetExpected = opts.expectedAddress;
  let matchedVariantNote = '';
  if (
    qrData &&
    targetExpected &&
    qrData !== targetExpected &&
    opts.alternativeExpectedAddresses &&
    opts.alternativeExpectedAddresses.length > 0
  ) {
    const alt = opts.alternativeExpectedAddresses.find(a => a.address === qrData);
    if (alt) {
      targetExpected = alt.address;
      matchedVariantNote = `（默认路径=${alt.label}）`;
    }
  }

  // Fallback when SDK doesn't expose this chain (e.g. Zcash): cross-verify QR == OCR screen text
  const referenceAddr = targetExpected || qrData || '';
  const ocrCmp = referenceAddr
    ? compareOcrScreenAddress(detail.boxes, referenceAddr)
    : {
        ocrText: '',
        exactMatch: false,
        visualMatch: false,
        isVisiblePrefixMatch: false,
        detail: '无法获取预期地址且二维码解码失败',
      };

  // Optional assertion: Tron / TON / SUI must NOT render the top-right derivation path icon
  let pathIconViolation = '';
  if (opts.assertNoPathSelector) {
    const topRightIcon = detail.boxes.find(
      b => b.x >= 720 && b.y >= 640 && b.y <= 750 && b.text.trim().length <= 3
    );
    if (topRightIcon) {
      pathIconViolation = `不应显示顶部派生路径入口，但右上角检测到 "${topRightIcon.text}"`;
    }
  }

  const qrOk = Boolean(qrData) && (!targetExpected || qrData === targetExpected);
  const ocrOk = ocrCmp.visualMatch;
  const ok = qrOk && ocrOk && !pathIconViolation;

  const actualSummary = qrData
    ? `QR=${qrData}${matchedVariantNote} | OCR=${ocrCmp.exactMatch ? '逐字一致' : ocrCmp.isVisiblePrefixMatch ? `前缀${ocrCmp.ocrText.length}字一致` : ocrCmp.visualMatch ? '视觉一致' : `不匹配(${ocrCmp.ocrText})`} [${qrStrategy}]`
    : `QR解码失败 | OCR=${ocrCmp.ocrText || '空'}`;

  const reasons: string[] = [];
  if (!qrData) reasons.push('屏幕二维码解码失败');
  else if (targetExpected && qrData !== targetExpected) {
    reasons.push(`二维码地址与 SDK 不一致（QR=${qrData}）`);
  }
  if (!ocrOk) reasons.push(ocrCmp.detail);
  if (pathIconViolation) reasons.push(pathIconViolation);

  ctx.log(
    `  [${ok ? 'PASS' : 'FAIL'}] ${opts.label} -> ${ok ? actualSummary : reasons.join('；')}`
  );

  return {
    id: opts.caseId,
    suite: 'receive-address-verify',
    name: opts.label,
    method: opts.method,
    chain: opts.chainId,
    path: opts.displayPath,
    status: ok ? 'PASS' : 'FAIL',
    durationMs: Date.now() - started,
    expected: targetExpected || '(QR==OCR自校验)',
    actual: actualSummary,
    reason: ok ? undefined : reasons.join('；'),
  };
}

async function clickDoneOnDetailPage(ctx: SuiteContext): Promise<void> {
  const scan = await ctx.copilot.scanScreen(false);
  const doneBtn = (scan?.boxes ?? []).find(b => b.armCoord && /^(完成|Done)$/i.test(b.text.trim()));
  const x = doneBtn?.armCoord?.x ?? 212;
  const y = Math.min(95, doneBtn?.armCoord?.y ?? 94);
  await ctx.copilot.tapCalibrated(x, y, 800);
}

async function scrollNetworkListToTop(ctx: SuiteContext): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    const scan = await ctx.copilot.scanScreen(false);
    const hasAccount = (scan?.boxes ?? []).some(b => /Account\s*#\d+/i.test(b.text));
    if (hasAccount) return;
    await ctx.copilot.swipeCalibrated(212, 42, 212, 86, 3);
    await sleep(650);
  }
}

async function findAndTapNetworkInList(
  ctx: SuiteContext,
  spec: ReceiveNetworkSpec
): Promise<boolean> {
  // Check currently visible items first, then scroll down up to 7 times, then wrap back up if needed
  for (let pass = 0; pass < 2; pass += 1) {
    let nearBottomRetries = 0;
    for (let step = 0; step < 8; step += 1) {
      const scan = await ctx.copilot.scanScreen(false);
      const boxes = scan?.boxes ?? [];
      const match = boxes.find(
        b => b.armCoord && b.y >= 740 && b.y <= 1520 && spec.uiRegex.test(b.text.trim())
      );
      if (match?.armCoord) {
        await ctx.copilot.tapCalibrated(match.armCoord.x, match.armCoord.y, 1100);
        return true;
      }
      // If item is visible near bottom bezel (y > 1520), do one gentle upward scroll to center it.
      // If it still sits near bottom after scrolling (e.g. very last item Zcash at list bottom),
      // tap it directly clamped safely above the bottom home indicator (y <= 94).
      const nearBottom = boxes.find(
        b => b.y > 1520 && b.y <= 1680 && spec.uiRegex.test(b.text.trim())
      );
      if (nearBottom) {
        if (nearBottomRetries >= 1 && nearBottom.armCoord) {
          await ctx.copilot.tapCalibrated(
            nearBottom.armCoord.x,
            Math.min(94, nearBottom.armCoord.y),
            1100
          );
          return true;
        }
        nearBottomRetries += 1;
        await ctx.copilot.swipeCalibrated(212, 80, 212, 54, 3);
        await sleep(750);
        continue;
      }
      if (step < 7) {
        await ctx.copilot.swipeCalibrated(212, 82, 212, 42, 3);
        await sleep(750);
      }
    }
    if (pass === 0) {
      await scrollNetworkListToTop(ctx);
    }
  }
  return false;
}

async function switchDerivationPathOnDetail(
  ctx: SuiteContext,
  targetRegex: RegExp,
  targetLabel: string
): Promise<boolean> {
  // Tap top-right branch icon (calibrated @ 231, 31)
  await ctx.copilot.tapCalibrated(231, 31, 900);
  const scan = await ctx.copilot.scanScreen(false);
  const boxes = scan?.boxes ?? [];
  const opt = boxes.find(b => b.armCoord && b.y >= 1140 && targetRegex.test(b.text.trim()));
  if (!opt?.armCoord) {
    ctx.log(`  [warn] 未在派生路径弹层找到 "${targetLabel}"`);
    // Dismiss sheet by tapping empty top area
    await ctx.copilot.tapCalibrated(212, 40, 700);
    return false;
  }
  await ctx.copilot.tapCalibrated(opt.armCoord.x, Math.min(95, opt.armCoord.y), 1100);
  return true;
}

async function openReceiveListFromHome(ctx: SuiteContext): Promise<boolean> {
  await ctx.copilot.ensureHomeScreen();
  const scan = await ctx.copilot.scanScreen(false);
  const recvBtn = (scan?.boxes ?? []).find(
    b => b.armCoord && /^(收款|Receive)$/i.test(b.text.trim())
  );
  const x = recvBtn?.armCoord?.x ?? 219;
  const y = recvBtn?.armCoord?.y ?? 78;
  await ctx.copilot.tapCalibrated(x, y, 1000);
  const after = await ctx.copilot.scanScreen(false);
  return Boolean(after?.text && /(选择网络|Select Network|Account\s*#)/i.test(after.text));
}

async function exitReceiveListToHome(ctx: SuiteContext): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    const scan = await ctx.copilot.scanScreen(false);
    const t = scan?.text ?? '';
    if (t.includes('收款') && (t.includes('安全密钥') || t.includes('资产组合'))) {
      return;
    }
    if (t.includes('完成')) {
      await clickDoneOnDetailPage(ctx);
      continue;
    }
    if (t.includes('选择网络')) {
      await ctx.copilot.swipeCalibrated(212, 97, 212, 58, 3);
      await sleep(900);
      continue;
    }
    await ctx.copilot.ensureHomeScreen();
    return;
  }
}

async function runReceiveAddressVerifySuite(ctx: SuiteContext): Promise<CaseResult[]> {
  const { config, copilot, log } = ctx;
  const results: CaseResult[] = [];

  if (config.confirmMode !== 'auto-arm' && !config.dryRun) {
    throw new Error('receive-address-verify 需要开启 --confirm auto-arm（依赖 MCP 机械臂 + 摄像头二维码解码 + PP-OCRv6）');
  }

  const chainFilter = config.chains?.map(c => c.toLowerCase());
  const selectedNetworks =
    chainFilter && !chainFilter.includes('all')
      ? RECEIVE_NETWORK_CATALOG.filter(
          n => chainFilter.includes(n.id) || chainFilter.includes(n.uiName.toLowerCase())
        )
      : RECEIVE_NETWORK_CATALOG;

  log(
    `  设备端收款地址与二维码三真值核对（SDK == 二维码解码 == 屏幕 OCR），本次覆盖 ${selectedNetworks.length} 条网络`
  );

  if (config.dryRun) {
    for (const net of selectedNetworks) {
      results.push({
        id: `receive-address-verify:acc1:${net.id}`,
        suite: 'receive-address-verify',
        name: `[Account #1] ${net.uiName} 收款二维码与屏幕地址三真值核对`,
        method: net.defaultSdkCall?.(0).method || 'qr+ocr',
        chain: net.id,
        path: net.defaultSdkCall?.(0).displayPath,
        status: 'SKIP',
        durationMs: 0,
        reason: '演练模式（dry-run）跳过硬件调用',
      });
    }
    return results;
  }

  // =========================================================================
  // Phase 1: Pre-fetch ALL Ground-Truth SDK Addresses on Home Screen
  // =========================================================================
  log('  [阶段 1] 确保设备停留在主页，并批量预取全部预期链地址真值（USB SDK）...');
  await copilot.ensureHomeScreen();

  const sdkTruth = new Map<string, string>(); // key -> expected address
  const session = createPassphraseSessionFromContext(ctx);
  await session.connect();
  try {
    const queryAndStore = async (
      key: string,
      method: string,
      params: Record<string, unknown>,
      extractAddress?: (payload: any) => string
    ) => {
      const res = await session.callMethod<Record<string, any>>(method, {
        ...params,
        useEmptyPassphrase: config.useEmptyPassphrase,
        ...(config.passphraseState ? { passphraseState: config.passphraseState } : {}),
      });
      if (res.ok && res.payload) {
        const addr = extractAddress
          ? extractAddress(res.payload)
          : String(res.payload.address || '');
        if (addr) {
          sdkTruth.set(key, addr);
        }
      }
    };

    // 1.1 Account #1 (index 0) for all selected networks
    for (const net of selectedNetworks) {
      if (net.defaultSdkCall) {
        const call = net.defaultSdkCall(0, 0);
        await queryAndStore(`acc1:${net.id}:default`, call.method, call.params, call.extractAddress);
      }
      // Also pre-fetch alternative paths for BTC / SOL / LTC / ETH
      if (net.pathVariants && (net.id === 'btc' || net.id === 'sol' || net.id === 'ltc')) {
        for (const pv of net.pathVariants) {
          const call = pv.buildSdkCall(0, 0);
          await queryAndStore(`acc1:${net.id}:path:${pv.uiLabel}`, call.method, call.params);
        }
      }
      // Pre-fetch BTC fresh address #2 (index 1) on Taproot
      if (net.id === 'btc' && net.defaultSdkCall) {
        const freshCall = net.defaultSdkCall(0, 1);
        await queryAndStore('acc1:btc:fresh2', freshCall.method, freshCall.params);
      }
    }

    // 1.2 Account #55 (index 54) ground truth for BTC (Taproot) & ETH (BIP44 Standard + Ledger Live)
    const accIdx = ACCOUNT_SWITCH_TARGET - 1;
    const btcSpec = RECEIVE_NETWORK_CATALOG.find(n => n.id === 'btc')!;
    const ethSpec = RECEIVE_NETWORK_CATALOG.find(n => n.id === 'evm')!;
    if (btcSpec.defaultSdkCall) {
      const c = btcSpec.defaultSdkCall(accIdx, 0);
      await queryAndStore(`acc${ACCOUNT_SWITCH_TARGET}:btc:default`, c.method, c.params);
    }
    if (ethSpec.defaultSdkCall) {
      const c = ethSpec.defaultSdkCall(accIdx, 0);
      await queryAndStore(`acc${ACCOUNT_SWITCH_TARGET}:evm:default`, c.method, c.params);
    }
    for (const pv of ethSpec.pathVariants ?? []) {
      const c = pv.buildSdkCall(accIdx, 0);
      await queryAndStore(`acc${ACCOUNT_SWITCH_TARGET}:evm:path:${pv.uiLabel}`, c.method, c.params);
    }
  } finally {
    await session.dispose();
  }

  log(`  [阶段 1] 已预取 ${sdkTruth.size} 条 SDK 预期地址真值，开始设备端「收款」实机核对...`);

  // =========================================================================
  // Phase 2: Open "收款" & Triple-Oracle Verify Each Network on Account #1
  // =========================================================================
  try {
    const opened = await openReceiveListFromHome(ctx);
    results.push({
      id: 'receive-address-verify:open-receive',
      suite: 'receive-address-verify',
      name: '主屏幕进入「收款」并校验选择网络列表',
      method: 'ui:receive-entry',
      status: opened ? 'PASS' : 'FAIL',
      durationMs: 1200,
      reason: opened ? undefined : '未能通过主屏幕进入「选择网络」页面',
    });
    if (!opened) return results;

    for (const net of selectedNetworks) {
      log(`\n  --- 核对网络：${net.uiName}（Account #1）---`);
      const tapped = await findAndTapNetworkInList(ctx, net);
      if (!tapped) {
        log(`  [FAIL] 未在「选择网络」列表中找到 ${net.uiName}`);
        results.push({
          id: `receive-address-verify:acc1:${net.id}`,
          suite: 'receive-address-verify',
          name: `[Account #1] ${net.uiName} 收款地址与二维码核对`,
          method: net.defaultSdkCall?.(0).method || 'qr+ocr',
          chain: net.id,
          status: 'FAIL',
          durationMs: 0,
          reason: `在设备「选择网络」列表中未找到 ${net.uiName}`,
        });
        continue;
      }

      const defaultCall = net.defaultSdkCall?.(0, 0);
      const expectedDefault = sdkTruth.get(`acc1:${net.id}:default`);
      const alts = (net.pathVariants ?? [])
        .map(pv => ({
          label: pv.uiLabel,
          address: sdkTruth.get(`acc1:${net.id}:path:${pv.uiLabel}`) || '',
        }))
        .filter(a => Boolean(a.address));

      results.push(
        await verifyCurrentReceiveScreen(ctx, {
          caseId: `receive-address-verify:acc1:${net.id}:default`,
          label: `[Account #1] ${net.uiName} 默认地址（SDK == 二维码 == OCR）`,
          method: defaultCall?.method || 'qr+ocr',
          chainId: net.id,
          displayPath: defaultCall?.displayPath || '-',
          expectedAddress: expectedDefault,
          alternativeExpectedAddresses: alts,
          assertNoPathSelector: !net.hasPathSelector,
        })
      );

      // 2.1 Bitcoin: test all 4 derivation paths + fresh address #2 -> #1
      if (net.id === 'btc' && net.pathVariants) {
        for (const pv of net.pathVariants) {
          if (pv.uiLabel === net.defaultPathUiLabel) continue;
          const switched = await switchDerivationPathOnDetail(ctx, pv.uiRegex, pv.uiLabel);
          if (!switched) {
            results.push({
              id: `receive-address-verify:acc1:btc:path:${pv.uiLabel}`,
              suite: 'receive-address-verify',
              name: `[Account #1] Bitcoin 切换路径 ${pv.uiLabel}`,
              method: 'btcGetAddress',
              chain: 'btc',
              path: pv.buildSdkCall(0, 0).displayPath,
              status: 'FAIL',
              durationMs: 0,
              reason: `无法在派生路径弹层选择 ${pv.uiLabel}`,
            });
            continue;
          }
          results.push(
            await verifyCurrentReceiveScreen(ctx, {
              caseId: `receive-address-verify:acc1:btc:path:${pv.uiLabel}`,
              label: `[Account #1] Bitcoin 路径切换 -> ${pv.uiLabel}`,
              method: 'btcGetAddress',
              chainId: 'btc',
              displayPath: pv.buildSdkCall(0, 0).displayPath,
              expectedAddress: sdkTruth.get(`acc1:btc:path:${pv.uiLabel}`),
            })
          );
        }
        // Switch back to Taproot before testing fresh address
        const taprootVar = net.pathVariants.find(p => p.uiLabel === 'Taproot')!;
        await switchDerivationPathOnDetail(ctx, taprootVar.uiRegex, 'Taproot');

        // Test BTC fresh address #1 -> #2 -> #1
        const freshScan = await copilot.scanScreen(false);
        const addrPill = (freshScan?.boxes ?? []).find(
          b => b.armCoord && /地址\s*#?\d*/.test(b.text.trim())
        );
        if (addrPill?.armCoord) {
          await copilot.tapCalibrated(addrPill.armCoord.x, addrPill.armCoord.y, 900);
          const listScan = await copilot.scanScreen(false);
          const addr2Box = (listScan?.boxes ?? []).find(
            b => b.armCoord && /地址\s*#?2\b/.test(b.text.trim())
          );
          if (addr2Box?.armCoord) {
            await copilot.tapCalibrated(addr2Box.armCoord.x, addr2Box.armCoord.y, 1100);
            results.push(
              await verifyCurrentReceiveScreen(ctx, {
                caseId: 'receive-address-verify:acc1:btc:fresh2',
                label: '[Account #1] Bitcoin 新鲜地址切换 -> 地址 #2 (Taproot)',
                method: 'btcGetAddress',
                chainId: 'btc',
                displayPath: "m/86'/0'/0'/0/1",
                expectedAddress: sdkTruth.get('acc1:btc:fresh2'),
              })
            );
            // Restore back to 地址 #1
            const backScan = await copilot.scanScreen(false);
            const pill2 = (backScan?.boxes ?? []).find(
              b => b.armCoord && /地址\s*#?\d*/.test(b.text.trim())
            );
            if (pill2?.armCoord) {
              await copilot.tapCalibrated(pill2.armCoord.x, pill2.armCoord.y, 900);
              const l2 = await copilot.scanScreen(false);
              const a1 = (l2?.boxes ?? []).find(
                b => b.armCoord && /地址\s*#?1\b/.test(b.text.trim())
              );
              if (a1?.armCoord) {
                await copilot.tapCalibrated(a1.armCoord.x, a1.armCoord.y, 900);
              }
            }
          }
        }
      }

      // 2.2 Solana: test Ledger Live path switch -> restore BIP44 Standard
      if (net.id === 'sol' && net.pathVariants) {
        const ledgerVar = net.pathVariants.find(p => p.uiLabel === 'Ledger Live');
        const stdVar = net.pathVariants.find(p => p.uiLabel === 'BIP44 Standard');
        if (ledgerVar && (await switchDerivationPathOnDetail(ctx, ledgerVar.uiRegex, 'Ledger Live'))) {
          results.push(
            await verifyCurrentReceiveScreen(ctx, {
              caseId: 'receive-address-verify:acc1:sol:path:LedgerLive',
              label: '[Account #1] Solana 路径切换 -> Ledger Live',
              method: 'solGetAddress',
              chainId: 'sol',
              displayPath: ledgerVar.buildSdkCall(0, 0).displayPath,
              expectedAddress: sdkTruth.get('acc1:sol:path:Ledger Live'),
            })
          );
          if (stdVar) {
            await switchDerivationPathOnDetail(ctx, stdVar.uiRegex, 'BIP44 Standard');
          }
        }
      }

      await clickDoneOnDetailPage(ctx);
    }

    // =========================================================================
    // Phase 3: Account Selector, Boundary Inputs (0 / 1000000001) & Account #55
    // =========================================================================
    if (!chainFilter || chainFilter.includes('all') || chainFilter.includes('btc')) {
      log(`\n  --- 阶段 3：账户边界校验（0 / 1000000001）与 Account #${ACCOUNT_SWITCH_TARGET} 跨账户核对 ---`);
      await scrollNetworkListToTop(ctx);
      const topScan = await copilot.scanScreen(false);
      const accPill = (topScan?.boxes ?? []).find(
        b => b.armCoord && /Account\s*#\d+/i.test(b.text)
      );

      if (accPill?.armCoord) {
        await copilot.tapCalibrated(accPill.armCoord.x, accPill.armCoord.y, 900);
        // Open "前往账户" (top-right » @ 232, 31)
        await copilot.tapCalibrated(232, 31, 900);

        // 3.1 Invalid account 0
        const inv0Start = Date.now();
        await copilot.batchTapCalibrated(
          [NEO_GOTO_KEYPAD['0'], NEO_GOTO_KEYPAD.confirm],
          200,
          900
        );
        const inv0Scan = await copilot.scanScreen(false);
        const inv0Text = inv0Scan?.text ?? '';
        const inv0Ok = /(无效|invalid|前往账户)/i.test(inv0Text) && !inv0Text.includes('选择网络');
        log(
          `  [${inv0Ok ? 'PASS' : 'FAIL'}] 前往账户边界输入 0（预期拒绝拦截）-> "${inv0Text.replace(/\s+/g, ' ').slice(0, 60)}"`
        );
        results.push({
          id: 'receive-address-verify:account:invalid-0',
          suite: 'receive-address-verify',
          name: '账户编号非法边界输入 0（预期提示「无效的账户」且留在键盘）',
          method: 'ui:goto-account',
          status: inv0Ok ? 'PASS' : 'FAIL',
          durationMs: Date.now() - inv0Start,
          actual: inv0Text.replace(/\s+/g, ' ').slice(0, 80),
          reason: inv0Ok ? undefined : '输入非法账户 0 未被拦截',
        });

        // Clear any remaining digit on keypad if still displayed
        const preInvMax = (inv0Scan?.boxes ?? []).find(
          b => b.y >= 700 && b.y <= 960 && /^\d+$/.test(b.text.trim())
        );
        if (preInvMax) {
          await copilot.batchTapCalibrated(
            Array.from({ length: preInvMax.text.trim().length }, () => NEO_GOTO_KEYPAD.clear),
            180,
            600
          );
        }

        // 3.2 Invalid account 1000000001
        const invMaxStart = Date.now();
        const overDigits = '1000000001'.split('').map(d => NEO_GOTO_KEYPAD[d]);
        await copilot.batchTapCalibrated([...overDigits, NEO_GOTO_KEYPAD.confirm], 180, 900);
        const invMaxScan = await copilot.scanScreen(false);
        const invMaxText = invMaxScan?.text ?? '';
        const invMaxOk =
          /(无效|invalid|前往账户)/i.test(invMaxText) && !invMaxText.includes('选择网络');
        log(
          `  [${invMaxOk ? 'PASS' : 'FAIL'}] 前往账户边界输入 1000000001（预期拒绝拦截）-> "${invMaxText.replace(/\s+/g, ' ').slice(0, 60)}"`
        );
        results.push({
          id: 'receive-address-verify:account:invalid-1000000001',
          suite: 'receive-address-verify',
          name: '账户编号非法边界输入 1000000001（预期提示「无效的账户」且留在键盘）',
          method: 'ui:goto-account',
          status: invMaxOk ? 'PASS' : 'FAIL',
          durationMs: Date.now() - invMaxStart,
          actual: invMaxText.replace(/\s+/g, ' ').slice(0, 80),
          reason: invMaxOk ? undefined : '输入非法账户 1000000001 未被拦截',
        });

        // Clear if any digits remain
        const preValid = (invMaxScan?.boxes ?? []).find(
          b => b.y >= 700 && b.y <= 960 && /^\d+$/.test(b.text.trim())
        );
        if (preValid) {
          await copilot.batchTapCalibrated(
            Array.from({ length: preValid.text.trim().length }, () => NEO_GOTO_KEYPAD.clear),
            180,
            600
          );
        }

        // 3.3 Valid jump to Account #55
        const jumpStart = Date.now();
        const targetDigits = String(ACCOUNT_SWITCH_TARGET)
          .split('')
          .map(d => NEO_GOTO_KEYPAD[d]);
        await copilot.batchTapCalibrated([...targetDigits, NEO_GOTO_KEYPAD.confirm], 200, 1100);
        const afterJump = await copilot.scanScreen(false);
        const jumpOk = Boolean(
          afterJump?.text && new RegExp(`Account\\s*#${ACCOUNT_SWITCH_TARGET}\\b`, 'i').test(afterJump.text)
        );
        log(
          `  [${jumpOk ? 'PASS' : 'FAIL'}] 跳转至有效账户 Account #${ACCOUNT_SWITCH_TARGET}`
        );
        results.push({
          id: `receive-address-verify:account:jump-${ACCOUNT_SWITCH_TARGET}`,
          suite: 'receive-address-verify',
          name: `前往有效账户 Account #${ACCOUNT_SWITCH_TARGET}`,
          method: 'ui:goto-account',
          status: jumpOk ? 'PASS' : 'FAIL',
          durationMs: Date.now() - jumpStart,
          expected: `Account #${ACCOUNT_SWITCH_TARGET}`,
          actual: (afterJump?.text || '').replace(/\s+/g, ' ').slice(0, 60),
          reason: jumpOk ? undefined : `未能跳转至 Account #${ACCOUNT_SWITCH_TARGET}`,
        });

        if (jumpOk) {
          // Verify BTC on Account #55
          const btcSpec = RECEIVE_NETWORK_CATALOG.find(n => n.id === 'btc')!;
          if (await findAndTapNetworkInList(ctx, btcSpec)) {
            results.push(
              await verifyCurrentReceiveScreen(ctx, {
                caseId: `receive-address-verify:acc${ACCOUNT_SWITCH_TARGET}:btc`,
                label: `[Account #${ACCOUNT_SWITCH_TARGET}] Bitcoin Taproot 收款地址三真值核对`,
                method: 'btcGetAddress',
                chainId: 'btc',
                displayPath: `m/86'/0'/${ACCOUNT_SWITCH_TARGET - 1}'/0/0`,
                expectedAddress: sdkTruth.get(`acc${ACCOUNT_SWITCH_TARGET}:btc:default`),
              })
            );
            await clickDoneOnDetailPage(ctx);
          }

          // Verify ETH BIP44 Standard + Ledger Live on Account #55 (paths diverge cleanly at #55!)
          const ethSpec = RECEIVE_NETWORK_CATALOG.find(n => n.id === 'evm')!;
          if (await findAndTapNetworkInList(ctx, ethSpec)) {
            results.push(
              await verifyCurrentReceiveScreen(ctx, {
                caseId: `receive-address-verify:acc${ACCOUNT_SWITCH_TARGET}:evm:bip44`,
                label: `[Account #${ACCOUNT_SWITCH_TARGET}] Ethereum (BIP44 Standard) 三真值核对`,
                method: 'evmGetAddress',
                chainId: 'evm',
                displayPath: `m/44'/60'/0'/0/${ACCOUNT_SWITCH_TARGET - 1}`,
                expectedAddress: sdkTruth.get(`acc${ACCOUNT_SWITCH_TARGET}:evm:default`),
              })
            );
            const ledgerVar = ethSpec.pathVariants?.find(p => p.uiLabel === 'Ledger Live');
            const stdVar = ethSpec.pathVariants?.find(p => p.uiLabel === 'BIP44 Standard');
            if (
              ledgerVar &&
              (await switchDerivationPathOnDetail(ctx, ledgerVar.uiRegex, 'Ledger Live'))
            ) {
              results.push(
                await verifyCurrentReceiveScreen(ctx, {
                  caseId: `receive-address-verify:acc${ACCOUNT_SWITCH_TARGET}:evm:ledger-live`,
                  label: `[Account #${ACCOUNT_SWITCH_TARGET}] Ethereum 路径切换 -> Ledger Live`,
                  method: 'evmGetAddress',
                  chainId: 'evm',
                  displayPath: `m/44'/60'/${ACCOUNT_SWITCH_TARGET - 1}'/0/0`,
                  expectedAddress: sdkTruth.get(`acc${ACCOUNT_SWITCH_TARGET}:evm:path:Ledger Live`),
                })
              );
              if (stdVar) {
                await switchDerivationPathOnDetail(ctx, stdVar.uiRegex, 'BIP44 Standard');
              }
            }
            await clickDoneOnDetailPage(ctx);
          }

          // Restore Account #1 cleanly
          await scrollNetworkListToTop(ctx);
          const sRestore = await copilot.scanScreen(false);
          const p55 = (sRestore?.boxes ?? []).find(
            b => b.armCoord && /Account\s*#\d+/i.test(b.text)
          );
          if (p55?.armCoord) {
            await copilot.tapCalibrated(p55.armCoord.x, p55.armCoord.y, 850);
            await copilot.tapCalibrated(232, 31, 850);
            await copilot.batchTapCalibrated(
              [NEO_GOTO_KEYPAD['1'], NEO_GOTO_KEYPAD.confirm],
              200,
              900
            );
          }
        }
      }
    }
  } finally {
    await exitReceiveListToHome(ctx).catch(() => undefined);
    await copilot.parkArm();
  }

  return results;
}

export const receiveAddressVerifySuite: TestSuiteDefinition = {
  id: 'receive-address-verify',
  title: '设备端「收款」地址与二维码 OCR 三真值核对（OK-54792 / OK-54793 / OK-20152）',
  description:
    '对齐 OneKeyHQ/QA-AGENTS 收款测试矩阵：机械臂操作设备端「收款」遍历 21 条网络、派生路径切换、BTC 新鲜地址与账户边界（0 / 1000000001 / #55），执行 SDK 真值 == 屏幕二维码解码 == PP-OCRv6 屏幕地址文本三真值交叉校验',
  category: 'address',
  interactive: true,
  run: runReceiveAddressVerifySuite,
};
