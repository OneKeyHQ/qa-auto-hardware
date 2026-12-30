/**
 * Real-time OCR screen state classifier, target text matcher, verify-slot
 * Y-locator, and automatic wrong-page recovery / back-navigation planner.
 *
 * Pure TypeScript so both renderer (CameraPanel / ControlPanel) and Electron
 * main MCP tools share the exact same logic.
 */

import {
  mapFramePixelToArm,
  type HomographyCalibration,
  type Point2D,
} from './homography';

export interface OcrBoxItem {
  text: string;
  confidence: number;
  x: number;
  y: number;
  w: number;
  h: number;
  center: Point2D;
  /** Physical mechanical arm coordinate (mm) when calibration is available */
  armCoord?: Point2D | null;
}

export type ScreenPageKind =
  | 'welcome'
  | 'language'
  | 'setup-mode'
  | 'naming'
  | 'pin'
  | 'wallet-choice'
  | 'mnemonic-display'
  | 'mnemonic-verify'
  | 'mnemonic-incorrect'
  | 'verify-complete'
  | 'lock-screen'
  | 'info-or-about'
  | 'error-dialog'
  | 'unknown';

export interface RecoveryAction {
  strategy: 'click-text-button' | 'click-top-left-back' | 'unlock-lockscreen' | 'retry-mnemonic-verify';
  label: string;
  reason: string;
  /** Pixel target in current frame (if applicable) */
  pixel?: Point2D;
  /** Mapped physical arm target in mm (if calibration or device default is available) */
  armCoord?: Point2D;
  matchedText?: string;
}

export interface ScreenAnalysis {
  pageKind: ScreenPageKind;
  isErrorOrUnexpected: boolean;
  summary: string;
  matchedKeywords: string[];
  /** Suggested back / recovery action if the agent clicked the wrong place */
  suggestedBackAction: RecoveryAction | null;
}

/** Fallback top-left "<" back icon coordinates in mm per device when no text back button is visible. */
const DEVICE_BACK_ICON_ARM_COORDS: Record<'pro' | 'pro2' | 'neo', Point2D> = {
  pro: { x: 19, y: 26 },
  pro2: { x: 196, y: 31 },
  neo: { x: 196, y: 31 },
};

/** Reference pixel location (in 1080x1920) of the top-left back icon on OneKey screens. */
const TOP_LEFT_BACK_ICON_REF_PIXEL: Point2D = { x: 299, y: 697 };

const BACK_BUTTON_PATTERNS: Array<{ pattern: RegExp; priority: number; label: string }> = [
  { pattern: /^(返回|上一步|back|previous)$/i, priority: 100, label: '返回' },
  { pattern: /^(取消|cancel)$/i, priority: 92, label: '取消' },
  { pattern: /^(关闭|退出|close|exit|dismiss)$/i, priority: 88, label: '关闭' },
  { pattern: /^(重试|retry|try\s*again)$/i, priority: 85, label: '重试' },
  { pattern: /(返回|取消|关闭|重试|back|cancel|close|retry)/i, priority: 70, label: '返回/取消' },
  { pattern: /^[<←‹×✕xX]$/, priority: 65, label: '返回图标' },
];

export function enrichOcrBoxes(
  rawBoxes: ReadonlyArray<{ text: string; confidence: number; x: number; y: number; w: number; h: number }>,
  frameWidth: number,
  frameHeight: number,
  calibration: HomographyCalibration | null
): OcrBoxItem[] {
  return rawBoxes.map((box) => {
    const center: Point2D = {
      x: Math.round(box.x + box.w / 2),
      y: Math.round(box.y + box.h / 2),
    };
    const armCoord = calibration
      ? mapFramePixelToArm(calibration, center, frameWidth, frameHeight)
      : null;
    return {
      text: box.text,
      confidence: box.confidence,
      x: box.x,
      y: box.y,
      w: box.w,
      h: box.h,
      center,
      armCoord,
    };
  });
}

function normalizeMatchText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, '').trim();
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[] = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
      prev = tmp;
    }
  }
  return dp[n];
}

/**
 * Finds the best matching OCR box for one or more target strings (exact > substring > small edit distance).
 */
export function matchTargetTextBox(
  boxes: readonly OcrBoxItem[],
  targets: string | readonly string[]
): { box: OcrBoxItem; matchedTarget: string; matchType: 'exact' | 'contains' | 'fuzzy'; score: number } | null {
  const targetList = (Array.isArray(targets) ? targets : [targets])
    .map((t) => String(t).trim())
    .filter(Boolean);
  if (targetList.length === 0 || boxes.length === 0) return null;

  let best: { box: OcrBoxItem; matchedTarget: string; matchType: 'exact' | 'contains' | 'fuzzy'; score: number } | null = null;

  for (const box of boxes) {
    const normBox = normalizeMatchText(box.text);
    if (!normBox) continue;

    for (const target of targetList) {
      const normTarget = normalizeMatchText(target);
      if (!normTarget) continue;

      let matchType: 'exact' | 'contains' | 'fuzzy' | null = null;
      let score = 0;

      if (normBox === normTarget) {
        matchType = 'exact';
        score = 1000 + box.confidence;
      } else if (normBox.includes(normTarget) || (normBox.length >= 2 && normTarget.includes(normBox))) {
        const lengthRatio = Math.min(normBox.length, normTarget.length) / Math.max(normBox.length, normTarget.length);
        // Avoid clicking long body paragraphs (e.g. "继续之前，请找一个安静、私") when looking for a short button label ("继续").
        if (normTarget.length <= 4 && normBox.length >= normTarget.length * 3) {
          continue;
        }
        matchType = 'contains';
        score = 600 + lengthRatio * 200 + box.confidence;
      } else if (normTarget.length >= 3 && normBox.length >= 3) {
        const dist = levenshtein(normBox, normTarget);
        const maxAllowed = normTarget.length >= 6 ? 2 : 1;
        if (dist <= maxAllowed) {
          matchType = 'fuzzy';
          score = 300 - dist * 80 + box.confidence;
        }
      }

      if (matchType && (!best || score > best.score)) {
        best = { box, matchedTarget: target, matchType, score };
      }
    }
  }

  return best;
}

/**
 * Finds the best back/cancel/recovery button on the current screen.
 */
export function findBackAction(
  boxes: readonly OcrBoxItem[],
  frameWidth: number,
  frameHeight: number,
  calibration: HomographyCalibration | null,
  deviceTestSetId: 'pro' | 'pro2' | 'neo' = 'neo'
): RecoveryAction {
  const fullText = boxes.map((b) => b.text).join('\n');

  if (/助记词不正确|incorrect|wrong\s*word/i.test(fullText)) {
    const retryMatch = matchTargetTextBox(boxes, ['重试', 'Retry']);
    return {
      strategy: 'retry-mnemonic-verify',
      label: '助记词不正确-重试',
      reason: '检测到“助记词不正确”错误页，点击重试重新进入验证',
      pixel: retryMatch?.box.center,
      armCoord: retryMatch?.box.armCoord ?? (deviceTestSetId === 'pro' ? { x: 45, y: 85 } : { x: 212, y: 94 }),
      matchedText: retryMatch?.box.text,
    };
  }

  if (/点击解锁|slide\s*to\s*unlock|tap\s*to\s*unlock/i.test(fullText)) {
    const unlockMatch = matchTargetTextBox(boxes, ['点击解锁', 'Unlock']);
    return {
      strategy: 'unlock-lockscreen',
      label: '锁屏解锁',
      reason: '检测到设备处于锁屏状态，需点击解锁并输入 PIN',
      pixel: unlockMatch?.box.center,
      armCoord: unlockMatch?.box.armCoord ?? (deviceTestSetId === 'pro' ? { x: 35, y: 85 } : { x: 212, y: 92 }),
      matchedText: unlockMatch?.box.text,
    };
  }

  // Priority 1: explicit back / cancel / close / skip text button detected by OCR.
  let bestTextCandidate: { box: OcrBoxItem; score: number; label: string } | null = null;
  for (const box of boxes) {
    const trimmed = box.text.trim();
    if (!trimmed) continue;
    for (const rule of BACK_BUTTON_PATTERNS) {
      if (rule.pattern.test(trimmed)) {
        const score = rule.priority * 10 + box.confidence;
        if (!bestTextCandidate || score > bestTextCandidate.score) {
          bestTextCandidate = { box, score, label: rule.label };
        }
        break;
      }
    }
  }

  if (bestTextCandidate) {
    const isTopLeftBackIcon =
      /^[<←‹×✕xX]$/.test(bestTextCandidate.box.text.trim())
      || (frameHeight > 0 && bestTextCandidate.box.center.y < frameHeight * 0.45);
    const fallbackArm =
      bestTextCandidate.box.armCoord
      ?? (isTopLeftBackIcon
        ? DEVICE_BACK_ICON_ARM_COORDS[deviceTestSetId]
        : (deviceTestSetId === 'pro' ? { x: 19, y: 87 } : { x: 203, y: 93 }));
    return {
      strategy: isTopLeftBackIcon ? 'click-top-left-back' : 'click-text-button',
      label: `点击"${bestTextCandidate.box.text}"返回`,
      reason: `在屏幕识别到返回/取消类按钮 "${bestTextCandidate.box.text}"`,
      pixel: bestTextCandidate.box.center,
      armCoord: fallbackArm,
      matchedText: bestTextCandidate.box.text,
    };
  }

  // Priority 2: top-left navigation back arrow icon.
  const refScaledPixel: Point2D = {
    x: Math.round((TOP_LEFT_BACK_ICON_REF_PIXEL.x * frameWidth) / 1080),
    y: Math.round((TOP_LEFT_BACK_ICON_REF_PIXEL.y * frameHeight) / 1920),
  };
  const calibratedBack = calibration
    ? mapFramePixelToArm(calibration, refScaledPixel, frameWidth, frameHeight)
    : null;
  return {
    strategy: 'click-top-left-back',
    label: '点击左上角返回图标',
    reason: '未检测到文字返回按钮，回退点击页面左上角返回箭头区域',
    pixel: refScaledPixel,
    armCoord: calibratedBack ?? DEVICE_BACK_ICON_ARM_COORDS[deviceTestSetId],
  };
}

/**
 * Classifies the current hardware wallet screen state from OCR boxes.
 */
export function classifyScreen(
  boxes: readonly OcrBoxItem[],
  frameWidth: number,
  frameHeight: number,
  calibration: HomographyCalibration | null,
  deviceTestSetId: 'pro' | 'pro2' | 'neo' = 'neo'
): ScreenAnalysis {
  const fullText = boxes.map((b) => b.text).join('\n');
  const lower = fullText.toLowerCase();
  const matchedKeywords: string[] = [];

  const detect = (kind: ScreenPageKind, isErr: boolean, summary: string, keywords: string[]): ScreenAnalysis => ({
    pageKind: kind,
    isErrorOrUnexpected: isErr,
    summary,
    matchedKeywords: keywords,
    suggestedBackAction: findBackAction(boxes, frameWidth, frameHeight, calibration, deviceTestSetId),
  });

  if (/助记词不正确|mnemonic.*incorrect|invalid\s*mnemonic|wrong\s*word/i.test(fullText)) {
    return detect('mnemonic-incorrect', true, '助记词验证失败/错误页', ['助记词不正确']);
  }
  if (/点击解锁|tap\s*to\s*unlock|unlock/i.test(fullText)) {
    return detect('lock-screen', true, '设备锁屏页', ['解锁']);
  }
  if (/seedcard|关于设备|固件版本|蓝牙名称|bootloader|serial\s*number/i.test(fullText)) {
    return detect('info-or-about', true, '非预期信息/设置详情页（疑似误触）', ['关于/SeedCard']);
  }
  if (/失败|错误|无效|error|failed|invalid/i.test(fullText)) {
    return detect('error-dialog', true, '错误或失败提示页', ['错误/失败']);
  }
  if (/单词\s*[#＃]?\s*\d{1,2}|word\s*[#＃]?\s*\d{1,2}/i.test(fullText)) {
    return detect('mnemonic-verify', false, '助记词验证答题页', ['单词 #N']);
  }
  if (/已确认|已完成|备份完成|verified|confirmed|wallet\s*is\s*ready/i.test(fullText)) {
    return detect('verify-complete', false, '验证/备份完成页', ['完成/已确认']);
  }
  if (/简体中文|繁體中文|english/i.test(fullText) && /language|语言|简体|english/i.test(fullText)) {
    return detect('language', false, '语言选择页', ['语言']);
  }
  if (/手动设置|快速开始|开始设置|manual\s*setup/i.test(fullText)) {
    return detect('setup-mode', false, '设置方式选择页', ['手动设置']);
  }
  if (/命名|name\s*your|暂不/i.test(fullText)) {
    return detect('naming', false, '设备命名页', ['命名']);
  }
  if (/pin|设置\s*pin|输入\s*pin|解锁密码/i.test(fullText)) {
    return detect('pin', false, 'PIN 码设置/输入页', ['PIN']);
  }
  if (/创建新钱包|导入钱包|create\s*new\s*wallet|import\s*wallet/i.test(fullText)) {
    return detect('wallet-choice', false, '创建/导入钱包选择页', ['创建/导入']);
  }
  if (/(^|\s)hello(\s|$)/i.test(lower) || /safeos/i.test(lower)) {
    if (lower.includes('hello')) matchedKeywords.push('Hello');
    if (lower.includes('safeos')) matchedKeywords.push('safeOS');
    return detect('welcome', false, '初始欢迎页 (Hello)', matchedKeywords);
  }
  const numberedWordMatches = fullText.match(/\b\d{1,2}\s*[.,]\s*[a-z]{3,8}\b/gi);
  if (numberedWordMatches && numberedWordMatches.length >= 4) {
    return detect('mnemonic-display', false, `助记词展示页（检测到 ${numberedWordMatches.length} 项）`, ['numbered-words']);
  }

  return detect('unknown', false, boxes.length === 0 ? '未识别到文字（可能息屏或未对准）' : '其他页面', []);
}

export interface SlottedVerifyOption {
  slotIndex: 0 | 1 | 2;
  word: string;
  rawText: string;
  confidence: number;
  /** Box center inside the options ROI */
  roiCenter: Point2D;
}

/**
 * Maps verification option boxes to their physical 3-row slot indices (0=top, 1=middle, 2=bottom)
 * using their vertical position inside the options ROI instead of fragile array order.
 *
 * This guarantees that even if one row is missed or a header noise box appears at the top,
 * the remaining recognized options still map to their exact physical screen rows.
 */
export function locateVerifyOptionsBySlotY(
  boxes: ReadonlyArray<{ text: string; confidence: number; x: number; y: number; w: number; h: number }>,
  roiHeight: number,
  isWordlistWord: (word: string) => boolean
): SlottedVerifyOption[] {
  if (!boxes.length || roiHeight <= 0) return [];

  const bestBySlot = new Map<0 | 1 | 2, SlottedVerifyOption & { score: number }>();

  for (const box of boxes) {
    if (box.w <= 0 || box.h <= 0) continue;
    const tokens = (box.text.match(/[a-zA-Z]{2,16}/g) ?? [])
      .map((t) => t.toLowerCase().replace(/[^a-z]/g, ''))
      .filter((t) => t.length >= 2 && t.length <= 12);
    if (tokens.length === 0) continue;

    // Prefer wordlist token if multiple tokens appear in the same box, else longest token.
    const validToken = tokens.find(isWordlistWord);
    const word = validToken ?? tokens.reduce((a, b) => (b.length > a.length ? b : a));
    const cy = box.y + box.h / 2;
    const relY = cy / roiHeight;

    // Ignore extreme top/bottom edge noise outside the 3 option bands.
    if (relY < 0.04 || relY > 0.97) continue;

    let slotIndex: 0 | 1 | 2;
    if (relY < 0.36) {
      slotIndex = 0;
    } else if (relY <= 0.67) {
      slotIndex = 1;
    } else {
      slotIndex = 2;
    }

    const inWordlist = isWordlistWord(word);
    const score = (inWordlist ? 1000 : 0) + box.confidence + word.length * 5;
    const existing = bestBySlot.get(slotIndex);
    if (!existing || score > existing.score) {
      bestBySlot.set(slotIndex, {
        slotIndex,
        word,
        rawText: box.text,
        confidence: box.confidence,
        roiCenter: { x: Math.round(box.x + box.w / 2), y: Math.round(cy) },
        score,
      });
    }
  }

  return Array.from(bestBySlot.values())
    .sort((a, b) => a.slotIndex - b.slotIndex)
    .map(({ slotIndex, word, rawText, confidence, roiCenter }) => ({
      slotIndex,
      word,
      rawText,
      confidence,
      roiCenter,
    }));
}
