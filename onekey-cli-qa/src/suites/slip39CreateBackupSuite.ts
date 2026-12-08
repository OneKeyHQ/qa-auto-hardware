import {
  DEFAULT_BACKUP_PASSPHRASE,
  collectDeviceIdentityFingerprint,
  compactText,
  compareFingerprints,
  corruptSlip39ShareAt,
  deriveIdentityFromSlip39Shares,
  ensureSlip39WalletLoaded,
  findBox,
  fixWordInInvalidShareList,
  openWalletMenuFromHome,
  probeCurrentDeviceEvmAddress,
  resolveMcpDeviceTestSet,
  resolveNamedSlip39Shares,
  returnToWalletMenu,
  sleep,
  verifyAbortModalContinueThenStop,
  verifyGeneratedSlip39BackupSet,
  waitForDeviceState,
} from './slip39BackupHelpers';

import type { OcrScanPayload } from '../copilot/mcpArmCopilot';
import type { CaseResult, SuiteContext, TestSuiteDefinition } from '../types';

/** Live-calibrated Neo 1.0.3 "多分片备份" -> "分片数量" grid coordinates (top un-scrolled). */
const NEO_SHARE_COUNT_COORDS: Record<number, { x: number; y: number }> = {
  2: { x: 197, y: 46 },
  3: { x: 205, y: 46 },
  4: { x: 214, y: 47 },
  5: { x: 222, y: 47 },
  6: { x: 230, y: 47 },
  7: { x: 197, y: 55 },
  8: { x: 205, y: 55 },
  9: { x: 213, y: 55 },
  10: { x: 222, y: 56 },
  11: { x: 230, y: 56 },
  12: { x: 196, y: 63 },
  13: { x: 205, y: 64 },
  14: { x: 213, y: 64 },
  15: { x: 221, y: 64 },
  16: { x: 230, y: 65 },
};

/**
 * Navigates from Home / Wallet menu into "创建多重备份" (or "创建新备份"), confirms intro & both
 * risk checkboxes, handles optional wrong-PIN test + valid PIN, and lands on "检查备份分片" word count page.
 */
async function enterCreateBackupToWordCount(
  ctx: SuiteContext,
  opts: { wrongPinFirst?: boolean } = {}
): Promise<{ ok: boolean; wrongPinText?: string; wordCountScan?: OcrScanPayload | null; error?: string }> {
  const inWallet = await openWalletMenuFromHome(ctx);
  if (!inWallet) {
    return { ok: false, error: '未能进入设备「设置 → 钱包」页面' };
  }

  const wScan = await ctx.copilot.scanScreen(false);
  const cbBtn = findBox(wScan, /创建多重备份|创建新备份/);
  if (!cbBtn?.armCoord) {
    return { ok: false, error: `钱包页未找到「创建多重备份/创建新备份」入口（${compactText(wScan)}）` };
  }
  await ctx.copilot.tapCalibrated(cbBtn.armCoord.x, cbBtn.armCoord.y, 1000);

  // Intro page ("创建多重备份 ... 继续")
  let scan = await ctx.copilot.scanScreen(false);
  if (scan?.text && /(额外|单分片备份|继续)/.test(scan.text) && !/(高级功能|当前备份)/.test(scan.text)) {
    const cont = findBox(scan, /^(继续|开始|下一步)$/, 1150);
    await ctx.copilot.tapCalibrated(cont?.armCoord?.x ?? 212, Math.min(94, cont?.armCoord?.y ?? 94), 950);
    scan = await ctx.copilot.scanScreen(false);
  }

  // Risk dual-checkboxes page ("我了解这是一项高级功能。" + "我了解当前备份仍可恢复此钱包。")
  if (scan?.text && /(高级功能|当前备份|钱包所有权)/.test(scan.text)) {
    const cb1 = findBox(scan, /高级功能/, 700, 1250);
    const cb2 = findBox(scan, /当前备份/, 850, 1350);
    await ctx.copilot.tapCalibrated(cb1?.armCoord?.x ?? 212, cb1?.armCoord?.y ?? 49, 450);
    await ctx.copilot.tapCalibrated(cb2?.armCoord?.x ?? 214, cb2?.armCoord?.y ?? 57, 550);
    await ctx.copilot.tapCalibrated(212, 94, 1200);
    for (let w = 0; w < 4; w += 1) {
      scan = await ctx.copilot.scanScreen(false);
      if (scan && (ctx.copilot.isPinScreen(scan) || /(检查备份分片|选择此备份分片|20个单词)/.test(scan.text || ''))) {
        break;
      }
      await sleep(500);
    }
  }

  let wrongPinText: string | undefined;
  if (scan && ctx.copilot.isPinScreen(scan)) {
    if (opts.wrongPinFirst) {
      const wrongPin = ctx.config.pin === '2222' ? '3333' : '2222';
      const afterWrong = await ctx.copilot.enterPinOnce(wrongPin, 1300);
      wrongPinText = compactText(afterWrong);
      const hasWrongHint = /(PIN\s*错误|错误|还剩\s*\d+\s*次|剩余\s*\d+\s*次)/i.test(wrongPinText);
      const stillOnPin = Boolean(afterWrong && ctx.copilot.isPinScreen(afterWrong));
      if (!hasWrongHint || !stillOnPin) {
        return {
          ok: false,
          wrongPinText,
          error: `创建新备份输错 PIN (${wrongPin}) 后未扣减次数或意外跳过 PIN（屏幕："${wrongPinText}"）`,
        };
      }
    }

    const afterValid = await ctx.copilot.enterPinOnce(ctx.config.pin, 1300);
    if (afterValid && ctx.copilot.isPinScreen(afterValid)) {
      return {
        ok: false,
        wrongPinText,
        error: `输入正确主 PIN 后仍停留在 PIN 键盘（屏幕："${compactText(afterValid)}"）`,
      };
    }
    scan = afterValid;
  }

  return { ok: true, wrongPinText, wordCountScan: scan };
}

/**
 * Selects word count (20 or 33) on "检查备份分片" page and lands on Share 1 QWERTY keyboard.
 */
async function selectWordCountOnCreateBackup(
  ctx: SuiteContext,
  wordCount: 20 | 33
): Promise<boolean> {
  const scan = await ctx.copilot.scanScreen(false);
  const wcRe = new RegExp(`^${wordCount}\\s*(个单词|词|位)?$`);
  const wcBtn =
    findBox(scan, wcRe, 700, 1550) ||
    (scan?.boxes || []).find(
      b => b.armCoord && b.y >= 700 && b.text.trim().startsWith(`${wordCount}个`)
    );
  if (!wcBtn?.armCoord) return false;
  await ctx.copilot.tapCalibrated(wcBtn.armCoord.x, Math.min(94, wcBtn.armCoord.y), 950);
  const nextScan = await ctx.copilot.scanScreen(false);
  const contBtn = findBox(nextScan, /^(继续|开始|开始输入)$/, 1150);
  if (contBtn?.armCoord) {
    await ctx.copilot.tapCalibrated(contBtn.armCoord.x, Math.min(94, contBtn.armCoord.y), 950);
  }
  return true;
}

/**
 * Completes ownership verification (entering all threshold shares) and advances through
 * "备份已验证 -> 完成" and "创建额外备份？ -> 继续" onto the "多分片备份" picker page.
 */
async function verifyOwnershipAndOpenPicker(
  ctx: SuiteContext,
  shares: string[],
  wordCount: 20 | 33
): Promise<{ ok: boolean; error?: string }> {
  const entry = await enterCreateBackupToWordCount(ctx);
  if (!entry.ok) return { ok: false, error: entry.error };

  const pickedWc = await selectWordCountOnCreateBackup(ctx, wordCount);
  if (!pickedWc) {
    return { ok: false, error: `未能在「检查备份分片」页面选择 ${wordCount} 个单词` };
  }

  for (let i = 0; i < shares.length; i += 1) {
    const words = shares[i].trim().split(/\s+/);
    const res = await ctx.copilot.enterSlip39ShareWords(
      words,
      `所有权核验share${i + 1}/${shares.length}`
    );
    await sleep(1100);
    const sc = res.lastScan || (await ctx.copilot.scanScreen(false));
    const txt = compactText(sc);
    if (i < shares.length - 1) {
      if (!/(分片已接受|已输入)/.test(txt)) {
        return { ok: false, error: `所有权核验第 ${i + 1} 份未被接受（屏幕："${txt}"）` };
      }
      const cont = findBox(sc, /^继续$/, 1150);
      await ctx.copilot.tapCalibrated(cont?.armCoord?.x ?? 212, Math.min(94, cont?.armCoord?.y ?? 94), 950);
    } else {
      if (!/(备份已验证|正确|无误)/.test(txt)) {
        return { ok: false, error: `所有权核验最终未显示验证通过（屏幕："${txt}"）` };
      }
      const done = findBox(sc, /^(完成|继续|下一步)$/, 1150);
      await ctx.copilot.tapCalibrated(done?.armCoord?.x ?? 212, Math.min(94, done?.armCoord?.y ?? 94), 1100);
    }
  }

  // "创建额外备份？" -> tap 继续 (222, 94)
  const extraScan = await ctx.copilot.scanScreen(false);
  if (extraScan?.text && extraScan.text.includes('创建额外备份')) {
    const cont = findBox(extraScan, /^继续$/, 1150);
    await ctx.copilot.tapCalibrated(cont?.armCoord?.x ?? 222, Math.min(94, cont?.armCoord?.y ?? 94), 1000);
  }

  const pickerScan = await ctx.copilot.scanScreen(false);
  const onPicker = Boolean(pickerScan?.text && /(多分片备份|分片数量|阈值)/.test(pickerScan.text));
  if (!onPicker) {
    return { ok: false, error: `未进入「多分片备份」配置页（屏幕："${compactText(pickerScan)}"）` };
  }
  return { ok: true };
}

/**
 * Extracts integer pill numbers visible below the "阈值" header on "多分片备份".
 */
function extractThresholdNumbers(scan: OcrScanPayload | null | undefined): number[] {
  const boxes = scan?.boxes || [];
  const header = boxes.find(b => /阈值/.test(b.text));
  const minY = header ? header.y + 40 : 1200;
  const nums = new Set<number>();
  for (const b of boxes) {
    if (b.y > minY && b.y < 1490 && /^\d{1,2}$/.test(b.text.trim())) {
      const n = parseInt(b.text.trim(), 10);
      if (n >= 1 && n <= 20) nums.add(n);
    }
  }
  return [...nums].sort((a, b) => a - b);
}

/**
 * Extracts integer pill numbers visible in the "分片数量" grid (above "阈值" header).
 */
function extractShareCountNumbers(scan: OcrScanPayload | null | undefined): number[] {
  const boxes = scan?.boxes || [];
  const header = boxes.find(b => /阈值/.test(b.text));
  const maxY = header ? header.y - 20 : 1200;
  const nums = new Set<number>();
  for (const b of boxes) {
    if (b.y >= 620 && b.y <= maxY && /^\d{1,2}$/.test(b.text.trim())) {
      const n = parseInt(b.text.trim(), 10);
      if (n >= 1 && n <= 20) nums.add(n);
    }
  }
  return [...nums].sort((a, b) => a - b);
}

/**
 * Selects shareCount & threshold on "多分片备份" picker page and taps "继续" to start generating shares.
 */
async function selectPickerConfigAndStart(
  ctx: SuiteContext,
  shareCount: number,
  threshold: number
): Promise<{ ok: boolean; error?: string }> {
  // Ensure scrolled to top first
  let scan = await ctx.copilot.scanScreen(false);
  if (!scan?.text?.includes('多分片备份')) {
    await ctx.copilot.swipeCalibrated(212, 46, 212, 86, 4);
    await sleep(850);
    scan = await ctx.copilot.scanScreen(false);
  }

  // 1. Tap target shareCount in upper grid
  const headerY = (scan?.boxes || []).find(b => /阈值/.test(b.text))?.y ?? 1240;
  const shareBox = (scan?.boxes || []).find(
    b => b.armCoord && b.y >= 750 && b.y < headerY - 15 && b.text.trim() === String(shareCount)
  );
  const shareCoord = shareBox?.armCoord ?? NEO_SHARE_COUNT_COORDS[shareCount];
  if (!shareCoord) {
    return { ok: false, error: `分片数量网格未找到目标数量 ${shareCount}` };
  }
  ctx.log(`  [picker] 选择分片数量=${shareCount} @ (${shareCoord.x},${shareCoord.y})`);
  await ctx.copilot.tapCalibrated(shareCoord.x, shareCoord.y, 850);

  // 2. If threshold >= 7 (e.g. 16/16 or 8/8), scroll down so lower threshold rows are visible
  if (threshold >= 7) {
    await ctx.copilot.swipeCalibrated(212, 82, 212, 42, 4);
    await sleep(900);
  }

  // 3. Tap target threshold below "阈值" header
  const tScan = await ctx.copilot.scanScreen(false);
  const tHeaderY = (tScan?.boxes || []).find(b => /阈值/.test(b.text))?.y ?? 1000;
  const threshBox = (tScan?.boxes || []).find(
    b =>
      b.armCoord &&
      b.y > tHeaderY + 30 &&
      b.y < 1490 &&
      b.text.trim() === String(threshold)
  );
  const fallbackThreshCoords: Record<number, { x: number; y: number }> = {
    2: { x: 196, y: 82 },
    3: { x: 204, y: 82 },
    16: { x: 229, y: 81 },
  };
  const threshCoord = threshBox?.armCoord ?? fallbackThreshCoords[threshold];
  if (!threshCoord) {
    return { ok: false, error: `阈值区域未找到目标阈值 ${threshold}（${compactText(tScan)}）` };
  }
  ctx.log(`  [picker] 选择阈值=${threshold} @ (${threshCoord.x},${threshCoord.y})`);
  await ctx.copilot.tapCalibrated(threshCoord.x, Math.min(90, threshCoord.y), 800);

  // 4. Tap "继续" (212, 94) to generate backup shares
  await ctx.copilot.tapCalibrated(212, 94, 1300);
  return { ok: true };
}

/**
 * Captures all N newly generated shares (20 or 33 words) with RS1024 validation & 3-word quiz per share,
 * then confirms the final "备份已验证 -> 完成" screen back to Wallet menu.
 */
async function captureAllGeneratedShares(
  ctx: SuiteContext,
  shareCount: number,
  threshold: number,
  wordCount: 20 | 33
): Promise<{ ok: boolean; shares: string[]; error?: string }> {
  const captured: string[] = [];
  for (let i = 1; i <= shareCount; i += 1) {
    const label = `${shareCount}/${threshold} 分片 ${i}/${shareCount}`;
    const res = await ctx.copilot.captureAndVerifyNewSlip39Share(wordCount, label, captured, 75);
    if (!res.ok || !res.share) {
      return { ok: false, shares: captured, error: res.error || `${label} 采集/核对失败` };
    }
    captured.push(res.share);
  }

  // Final screen should be "备份已验证 / 您的备份正确无误 / 完成"
  await sleep(900);
  const finalScan = await ctx.copilot.scanScreen(false);
  const finalText = compactText(finalScan);
  const doneBtn = findBox(finalScan, /^(完成|继续|好的)$/, 1150);
  if (doneBtn?.armCoord) {
    await ctx.copilot.tapCalibrated(doneBtn.armCoord.x, Math.min(94, doneBtn.armCoord.y), 1000);
  }
  if (!/(备份已验证|您的备份正确|完成|钱包|核对助记词)/.test(finalText)) {
    return {
      ok: false,
      shares: captured,
      error: `全部 ${shareCount} 份采集完成后未进入备份完成页（屏幕："${finalText}"）`,
    };
  }
  return { ok: true, shares: captured };
}

/**
 * Real hardware recovery verification for the newly generated 8/3 backup:
 *  1) Factory-reset device and enter Restore Wallet -> Mnemonic -> 20 words
 *  2) Enter ONLY 2 shares (threshold - 1) -> assert device displays "已输入2/3个分片" (cannot recover!)
 *  3) Continue and enter 3rd share -> reach Home screen -> verify USB Standard & Hidden addresses match!
 */
async function runOnDevice8of3RecoveryControl(
  ctx: SuiteContext,
  shares8of3: string[],
  baseline: Awaited<ReturnType<typeof collectDeviceIdentityFingerprint>>
): Promise<{ ok: boolean; detail: string; error?: string }> {
  const deviceTestSetId = resolveMcpDeviceTestSet(ctx.device.deviceType);
  if (!deviceTestSetId) {
    return { ok: false, detail: '', error: `不支持设备型号 ${ctx.device.deviceType}` };
  }

  await ctx.copilot.ensureHomeScreen();
  ctx.log('  [OK-54833 · 8/3 实机对照] 正在重置设备，准备用新生成的 8/3 备份做 2份不足 vs 3份足额实机恢复...');
  const resetRes = await ctx.copilot.executeSequence('reset-wallet', deviceTestSetId);
  await ctx.copilot.parkArm();
  if (!resetRes.success) {
    return { ok: false, detail: '', error: `重置设备失败：${resetRes.message}` };
  }
  await sleep(3000);
  const wiped = await waitForDeviceState(ctx, d => !d.initialized, '未初始化设备(8/3对照)', 70_000);
  if (!wiped) {
    return { ok: false, detail: '', error: '重置设备后等待未初始化状态超时' };
  }
  await sleep(2500);

  // Navigate setup wizard until Share 1 QWERTY keyboard (reusing exact same OCR setup sequence)
  const dummySignal = new AbortController().signal;
  let reachedQwerty = false;
  for (let step = 1; step <= 32; step += 1) {
    const scan = await ctx.copilot.scanScreen(false);
    const text = scan?.text || '';
    if (!scan?.boxes || scan.boxes.length === 0) {
      await ctx.copilot.tapCalibrated(212, 65, 1300);
      continue;
    }
    if (/分片\s*1\s*[·.\-]\s*1\s*[\/1Il]\s*20/.test(text)) {
      reachedQwerty = true;
      break;
    }
    if (/\bHello\b|欢迎|你好/i.test(text) && !text.includes('简体中文')) {
      await ctx.copilot.tapCalibrated(212, 65, 1400);
      continue;
    }
    const zh = findBox(scan, /^简体中文$/, 640);
    if (zh?.armCoord) {
      await ctx.copilot.tapCalibrated(zh.armCoord.x, Math.min(94, zh.armCoord.y), 2200);
      continue;
    }
    const manual = findBox(scan, /^手动设置$/, 640);
    if (manual?.armCoord) {
      await ctx.copilot.tapCalibrated(manual.armCoord.x, Math.min(94, manual.armCoord.y), 1400);
      continue;
    }
    if (text.includes('命名') || text.includes('名称') || /SeedCard/i.test(text)) {
      const skip = findBox(scan, /^(暂不|跳过)$/, 640);
      if (skip?.armCoord) {
        await ctx.copilot.tapCalibrated(skip.armCoord.x, Math.min(94, skip.armCoord.y), 950);
        continue;
      }
    }
    if (ctx.copilot.isPinScreen(scan)) {
      await ctx.copilot.autoEnterPin(dummySignal);
      await sleep(1100);
      continue;
    }
    if (text.includes('设置您的钱包') || (text.includes('创建') && text.includes('恢复'))) {
      const restore = findBox(scan, /^(恢复钱包|恢复)$/, 1100);
      if (restore?.armCoord) {
        await ctx.copilot.tapCalibrated(restore.armCoord.x, Math.min(94, restore.armCoord.y), 1100);
        continue;
      }
    }
    if (text.includes('恢复方式') || /OneKey\s*Lite/i.test(text)) {
      const mn = findBox(scan, /^助记词$/, 800);
      if (mn?.armCoord) {
        await ctx.copilot.tapCalibrated(mn.armCoord.x, Math.min(94, mn.armCoord.y), 1000);
        continue;
      }
    }
    if (/(12\s*个|18\s*个|24\s*个|20\s*个|单词数)/.test(text)) {
      const w20 = (scan.boxes || []).find(b => b.armCoord && b.y >= 700 && b.text.trim().startsWith('20个'));
      if (w20?.armCoord) {
        await ctx.copilot.tapCalibrated(w20.armCoord.x, Math.min(94, w20.armCoord.y), 1000);
        continue;
      }
      await ctx.copilot.swipeCalibrated(213, 85, 213, 55, 2);
      await sleep(900);
      continue;
    }
    const cont = findBox(scan, /^(继续|下一步|开始输入|确认|好的)$/, 1050);
    if (cont?.armCoord) {
      await ctx.copilot.tapCalibrated(cont.armCoord.x, Math.min(94, cont.armCoord.y), 1100);
      continue;
    }
    await sleep(700);
  }

  if (!reachedQwerty) {
    return { ok: false, detail: '', error: '8/3 实机恢复导航未能进入分片 1 输入键盘' };
  }

  // Enter Share 1 of 8/3
  const r1 = await ctx.copilot.enterSlip39ShareWords(shares8of3[0].trim().split(/\s+/), '8/3新备份-分片1');
  await sleep(1000);
  const sc1 = r1.lastScan || (await ctx.copilot.scanScreen(false));
  const t1 = compactText(sc1);
  if (!/(分片已接受|已输入\s*1\s*\/\s*3)/.test(t1)) {
    return { ok: false, detail: t1, error: `8/3 实机恢复第 1 份未提示 1/3（屏幕："${t1}"）` };
  }
  const c1 = findBox(sc1, /^继续$/, 1150);
  await ctx.copilot.tapCalibrated(c1?.armCoord?.x ?? 212, Math.min(94, c1?.armCoord?.y ?? 94), 950);

  // Enter Share 2 of 8/3 -> MUST STILL REQUIRE 3RD SHARE (2/3, NOT RECOVERED!)
  const r2 = await ctx.copilot.enterSlip39ShareWords(shares8of3[1].trim().split(/\s+/), '8/3新备份-分片2');
  await sleep(1000);
  const sc2 = r2.lastScan || (await ctx.copilot.scanScreen(false));
  const t2 = compactText(sc2);
  const blockedAt2of3 =
    /(分片已接受|已输入\s*2\s*\/\s*3)/.test(t2) &&
    !/(恢复成功|钱包已就绪|安全密钥|收款)/.test(t2);
  if (!blockedAt2of3) {
    return {
      ok: false,
      detail: t2,
      error: `8/3 仅输入 2 份后未按预期停在 2/3 等待第 3 份（屏幕："${t2}"）`,
    };
  }
  ctx.log(`  [OK-54833 · 8/3 实机对照] 已验证 2 份不足阈值被拦截："${t2}"，继续补入第 3 份...`);
  const c2 = findBox(sc2, /^继续$/, 1150);
  await ctx.copilot.tapCalibrated(c2?.armCoord?.x ?? 212, Math.min(94, c2?.armCoord?.y ?? 94), 950);

  // Enter Share 3 of 8/3 -> completes recovery!
  await ctx.copilot.enterSlip39ShareWords(shares8of3[2].trim().split(/\s+/), '8/3新备份-分片3');
  await sleep(1500);

  // Advance post-recovery buttons to Home screen
  for (let i = 0; i < 12; i += 1) {
    const sc = await ctx.copilot.scanScreen(false);
    const txt = sc?.text || '';
    if (txt.includes('安全密钥') || txt.includes('收款') || txt.includes('同步您的资产组合')) {
      break;
    }
    if (txt.includes('投资组合') && txt.includes('代币')) {
      const closeX = (sc?.boxes || []).find(
        b => b.armCoord && b.x > 650 && b.y < 800 && /^[xX×]$/.test(b.text.trim())
      );
      if (closeX?.armCoord) {
        await ctx.copilot.tapCalibrated(closeX.armCoord.x, closeX.armCoord.y, 800);
        continue;
      }
    }
    const btn = findBox(sc, /^(继续|完成|开始使用|进入主页|暂不|跳过|确认|好的|仅PIN|仅\s*PIN)$/, 1050);
    if (btn?.armCoord) {
      await ctx.copilot.tapCalibrated(btn.armCoord.x, Math.min(94, btn.armCoord.y), 1100);
      continue;
    }
    await sleep(750);
  }

  await ctx.copilot.ensureHomeScreen();
  const recoveredDev = await waitForDeviceState(ctx, d => d.initialized, '8/3新备份实机恢复', 45_000);
  if (!recoveredDev) {
    return { ok: false, detail: '', error: '8/3 新备份实机恢复后 USB 回查超时' };
  }
  ctx.device.deviceId = recoveredDev.deviceId;
  ctx.device.initialized = recoveredDev.initialized;
  ctx.device.unlocked = recoveredDev.unlocked;

  const recoveredFp = await collectDeviceIdentityFingerprint(ctx, DEFAULT_BACKUP_PASSPHRASE, true);
  const cmp = compareFingerprints(recoveredFp, baseline);
  if (!cmp.ok) {
    return {
      ok: false,
      detail: `实机恢复 EVM=${recoveredFp.standard.evm}`,
      error: `8/3 新备份实机恢复后身份与原钱包不一致：${cmp.diffs.join('；')}`,
    };
  }

  return {
    ok: true,
    detail: `2份实机停在2/3未恢复；补入第3份恢复成功，标准 EVM=${recoveredFp.standard.evm}、密语 EVM=${recoveredFp.hidden.evm} 与原钱包 100% 一致`,
  };
}

async function runSlip39CreateBackupSuite(ctx: SuiteContext): Promise<CaseResult[]> {
  const { config, log } = ctx;
  const results: CaseResult[] = [];

  if (config.dryRun) {
    const dryCases: Array<[string, string]> = [
      ['ok54833:20w:setup', '[20词] 导入/确认 2-of-3 SLIP39 钱包并记录标准与密语基线身份'],
      ['ok54833:20w:abort-node1-start', '[20词] 终止与继续（节点 1：开始核对页取消终止→留在流程，确认停止→回钱包页）'],
      ['ok54833:20w:wrong-pin-invalid-under-threshold', '[20词] 错误 PIN 扣减与复位 + 无效份额修正 + 不足阈值（1/2）拦截'],
      ['ok54833:20w:abort-node2-after-1-share', '[20词] 终止与继续（节点 2：已输入 1 份后取消终止→留在分片 2，确认停止→回钱包页）'],
      ['ok54833:20w:mismatch-and-dup-to-config', '[20词] 非本机有效份额不匹配 + 重复份额不计数 + 补齐阈值进入备份配置页'],
      ['ok54833:20w:abort-node3-config', '[20词] 终止与继续（节点 3：备份配置页取消/停止返回钱包页且未标完成）'],
      ['ok54833:20w:picker-ranges', '[20词] 份额和阈值可选范围校验（1/2/3/8/16）'],
      ['ok54833:20w:rebuild-2of2', '[20词] 实机创建新备份 2/2（抄写+3词核对+1份不足/2份足额标准与密语身份对照）'],
      ['ok54833:20w:rebuild-3of2', '[20词] 实机创建新备份 3/2（抄写+3词核对+1份不足/2份多组合标准与密语身份对照）'],
      ['ok54833:20w:rebuild-8of3', '[20词] 实机创建新备份 8/3（抄写+3词核对+2份不足/3份多组合标准与密语身份对照）'],
      ['ok54833:20w:rebuild-16of16', '[20词] 实机创建新备份 16/16（16份抄写+3词核对+15份不足/16份足额身份对照）'],
      ['ok54833:20w:ondevice-8of3-recovery', '[20词] 新生成 8/3 备份实机恢复对照（2份不可恢复 vs 3份恢复后标准与密语地址一致）'],
      ['ok54833:33w:setup', '[33词] 导入 33 词单份额钱包并记录标准与密语基线身份'],
      ['ok54833:33w:rebuild-2of2', '[33词] 实机创建 33 词新备份 2/2（33词抄写+3词核对+1份不足/2份足额身份对照）'],
    ];
    return dryCases.map(([id, name]) => ({
      id,
      suite: 'slip39-create-backup',
      name,
      method: 'ui:slip39-create-backup',
      status: 'SKIP',
      durationMs: 0,
      reason: '演练模式（dry-run）跳过硬件调用',
    }));
  }

  if (config.confirmMode !== 'auto-arm') {
    throw new Error('slip39-create-backup 需要开启 --confirm auto-arm（依赖机械臂与 PP-OCRv6）');
  }

  const [share20_1, share20_2, otherWallet20, share33_1] = resolveNamedSlip39Shares(ctx, [
    'slip39_20_2_share1',
    'slip39_20_2_share2',
    'slip39_20_1',
    'slip39_33_1',
  ]);

  // =========================================================================
  // Phase A: 20-word Multi-Share Wallet (2-of-3) — All P0 + P1 Scenarios
  // =========================================================================
  const runPhase20 = async (): Promise<void> => {
  log('  [OK-54833 · 阶段 A] 准备 20 词多份额钱包（2-of-3）、关闭自动锁定并记录标准/密语基线身份...');
  const setup20Start = Date.now();
  const load20 = await ensureSlip39WalletLoaded(
    ctx,
    [share20_1, share20_2],
    '20词2-of-3测试钱包'
  );
  if (!load20.ok) {
    results.push({
      id: 'ok54833:20w:setup',
      suite: 'slip39-create-backup',
      name: '[20词] 导入/确认 2-of-3 SLIP39 钱包并记录标准与密语基线身份',
      method: 'ensureSlip39Wallet',
      status: 'FAIL',
      durationMs: Date.now() - setup20Start,
      reason: load20.error,
    });
    return;
  }

  const baseline20 = await collectDeviceIdentityFingerprint(ctx, DEFAULT_BACKUP_PASSPHRASE, true);
  results.push({
    id: 'ok54833:20w:setup',
    suite: 'slip39-create-backup',
    name: '[20词] 导入/确认 2-of-3 SLIP39 钱包并记录标准与密语基线身份',
    method: 'ensureSlip39Wallet',
    status: 'PASS',
    durationMs: Date.now() - setup20Start,
    actual: `标准 EVM=${baseline20.standard.evm} | 密语("${DEFAULT_BACKUP_PASSPHRASE}") EVM=${baseline20.hidden.evm}`,
  });

  // Case 1: Abort Node 1 (Start of verification) -> Cancel stays, Stop returns to Wallet
  {
    const started = Date.now();
    log('  [OK-54833] 用例：终止与继续（节点 1 — 开始核对页返回：取消留在流程，确认停止回钱包页）...');
    const entry = await enterCreateBackupToWordCount(ctx);
    if (!entry.ok) {
      results.push({
        id: 'ok54833:20w:abort-node1-start',
        suite: 'slip39-create-backup',
        name: '[20词] 终止与继续（节点 1：开始核对页取消终止→留在流程，确认停止→回钱包页）',
        method: 'ui:create-backup-abort-start',
        status: 'FAIL',
        durationMs: Date.now() - started,
        reason: entry.error,
      });
    } else {
      await selectWordCountOnCreateBackup(ctx, 20);
      const abortRes = await verifyAbortModalContinueThenStop(ctx, {
        triggerTap: { x: 198, y: 30 },
        stayScreenRegex: /(分片\s*1|1\s*\/\s*20|q\s+w|输入助记词)/i,
        nodeLabel: '开始核对页',
      });
      results.push({
        id: 'ok54833:20w:abort-node1-start',
        suite: 'slip39-create-backup',
        name: '[20词] 终止与继续（节点 1：开始核对页取消终止→留在流程，确认停止→回钱包页）',
        method: 'ui:create-backup-abort-start',
        status: abortRes.ok ? 'PASS' : 'FAIL',
        durationMs: Date.now() - started,
        actual: abortRes.detail,
        reason: abortRes.error,
      });
    }
    await returnToWalletMenu(ctx);
  }

  // Case 2 & Case 3: Wrong PIN -> Valid PIN -> Invalid share fix -> Under-threshold (1/2) -> Abort Node 2 (after 1 share)
  {
    const started = Date.now();
    log('  [OK-54833] 用例：原 PIN 错误扣减与复位 + 无效份额列表修正 + 不足阈值（1/2）拦截...');
    const entry = await enterCreateBackupToWordCount(ctx, { wrongPinFirst: true });
    let reachedAfterShare1 = false;

    if (!entry.ok) {
      results.push({
        id: 'ok54833:20w:wrong-pin-invalid-under-threshold',
        suite: 'slip39-create-backup',
        name: '[20词] 错误 PIN 扣减与复位 + 无效份额修正 + 不足阈值（1/2）拦截',
        method: 'ui:create-backup-pin-invalid',
        status: 'FAIL',
        durationMs: Date.now() - started,
        actual: entry.wrongPinText,
        reason: entry.error,
      });
    } else {
      await selectWordCountOnCreateBackup(ctx, 20);
      const bad1 = corruptSlip39ShareAt(share20_1, 0);
      const enterBad = await ctx.copilot.enterSlip39ShareWords(bad1.corruptedWords, '无效share1(W1篡改)');
      await sleep(1000);
      const badScan = enterBad.lastScan || (await ctx.copilot.scanScreen(false));
      const badText = compactText(badScan);

      if (!/(无效短语|无效|编辑一个单词)/.test(badText)) {
        results.push({
          id: 'ok54833:20w:wrong-pin-invalid-under-threshold',
          suite: 'slip39-create-backup',
          name: '[20词] 错误 PIN 扣减与复位 + 无效份额修正 + 不足阈值（1/2）拦截',
          method: 'ui:create-backup-pin-invalid',
          status: 'FAIL',
          durationMs: Date.now() - started,
          actual: badText,
          reason: `无效份额未提示无效短语（屏幕："${badText}"）`,
        });
      } else {
        const fix1 = await fixWordInInvalidShareList(ctx, 1, bad1.replacedWord, bad1.originalWord);
        const fix1Text = compactText(fix1.afterScan);
        // Under-threshold check: 1/2 accepted, MUST NOT enter backup config page!
        const underThresholdOk =
          fix1.ok &&
          /(分片已接受|已输入\s*1\s*\/\s*2)/.test(fix1Text) &&
          !/(多分片备份|创建额外备份|分片数量)/.test(fix1Text);
        reachedAfterShare1 = underThresholdOk;
        results.push({
          id: 'ok54833:20w:wrong-pin-invalid-under-threshold',
          suite: 'slip39-create-backup',
          name: '[20词] 错误 PIN 扣减与复位 + 无效份额修正 + 不足阈值（1/2）拦截',
          method: 'ui:create-backup-pin-invalid',
          status: underThresholdOk ? 'PASS' : 'FAIL',
          durationMs: Date.now() - started,
          expected: '错 PIN 提示剩余次数 -> 无效份额提示并修正 -> 停在 1/2 且不可进入新备份配置',
          actual: `错PIN="${(entry.wrongPinText || '').slice(0, 26)}" | 修正后="${fix1Text}"`,
          reason: underThresholdOk
            ? undefined
            : fix1.error || `修正第 1 份后未停在 1/2 提示页（屏幕："${fix1Text}"）`,
        });
      }
    }

    // Abort Node 2: After 1 share accepted -> tap 继续 to enter Share 2 keyboard -> test abort modal!
    const abort2Start = Date.now();
    if (!reachedAfterShare1) {
      results.push({
        id: 'ok54833:20w:abort-node2-after-1-share',
        suite: 'slip39-create-backup',
        name: '[20词] 终止与继续（节点 2：已输入 1 份后取消终止→留在分片 2，确认停止→回钱包页）',
        method: 'ui:create-backup-abort-share1',
        status: 'FAIL',
        durationMs: 0,
        reason: '前置步骤未到达已输入 1 份状态，无法验证节点 2 终止弹窗',
      });
    } else {
      log('  [OK-54833] 用例：终止与继续（节点 2 — 已输入 1 份进入分片 2 后取消终止/确认停止）...');
      await ctx.copilot.tapCalibrated(212, 94, 950);
      const abort2 = await verifyAbortModalContinueThenStop(ctx, {
        triggerTap: { x: 198, y: 30 },
        stayScreenRegex: /(分片\s*2|1\s*\/\s*20|q\s+w)/i,
        nodeLabel: '已输入1份(分片2页)',
      });
      results.push({
        id: 'ok54833:20w:abort-node2-after-1-share',
        suite: 'slip39-create-backup',
        name: '[20词] 终止与继续（节点 2：已输入 1 份后取消终止→留在分片 2，确认停止→回钱包页）',
        method: 'ui:create-backup-abort-share1',
        status: abort2.ok ? 'PASS' : 'FAIL',
        durationMs: Date.now() - abort2Start,
        actual: abort2.detail,
        reason: abort2.error,
      });
    }
    await returnToWalletMenu(ctx);
  }

  // Case 4 & Case 5: Non-device valid share mismatch -> share1 -> duplicate share1 -> share2 -> Abort Node 3 (config entry)
  {
    const started = Date.now();
    log('  [OK-54833] 用例：非本机有效份额不匹配 -> 修正输入 share1 -> 重复份额拦截 -> 补齐 share2 进入配置...');
    const entry = await enterCreateBackupToWordCount(ctx);
    let reachedConfigPrompt = false;

    if (!entry.ok) {
      results.push({
        id: 'ok54833:20w:mismatch-and-dup-to-config',
        suite: 'slip39-create-backup',
        name: '[20词] 非本机有效份额不匹配 + 重复份额不计数 + 补齐阈值进入备份配置页',
        method: 'ui:create-backup-mismatch-dup',
        status: 'FAIL',
        durationMs: Date.now() - started,
        reason: entry.error,
      });
    } else {
      await selectWordCountOnCreateBackup(ctx, 20);
      // 1) Non-device valid share (slip39_20_1)
      const misRes = await ctx.copilot.enterSlip39ShareWords(
        otherWallet20.trim().split(/\s+/),
        '非本机有效份额(slip39_20_1)'
      );
      await sleep(1100);
      const misScan = misRes.lastScan || (await ctx.copilot.scanScreen(false));
      const misText = compactText(misScan);
      const misBlocked = /(助记词错误|属于另一个钱包|不匹配)/.test(misText);

      if (!misBlocked) {
        results.push({
          id: 'ok54833:20w:mismatch-and-dup-to-config',
          suite: 'slip39-create-backup',
          name: '[20词] 非本机有效份额不匹配 + 重复份额不计数 + 补齐阈值进入备份配置页',
          method: 'ui:create-backup-mismatch-dup',
          status: 'FAIL',
          durationMs: Date.now() - started,
          actual: misText,
          reason: `非本机有效份额未提示不匹配（屏幕："${misText}"）`,
        });
      } else {
        // Retry with real share1
        const retryBtn = findBox(misScan, /^重试$/, 1150);
        await ctx.copilot.tapCalibrated(retryBtn?.armCoord?.x ?? 212, Math.min(94, retryBtn?.armCoord?.y ?? 94), 950);
        const s1Res = await ctx.copilot.enterSlip39ShareWords(
          share20_1.trim().split(/\s+/),
          '本机share1'
        );
        await sleep(1000);
        const s1Scan = s1Res.lastScan || (await ctx.copilot.scanScreen(false));
        const s1Text = compactText(s1Scan);
        const c1 = findBox(s1Scan, /^继续$/, 1150);
        await ctx.copilot.tapCalibrated(c1?.armCoord?.x ?? 212, Math.min(94, c1?.armCoord?.y ?? 94), 950);

        // 2) Duplicate share1 -> blocked & does not increment count
        const dupRes = await ctx.copilot.enterSlip39ShareWords(
          share20_1.trim().split(/\s+/),
          '重复share1'
        );
        await sleep(900);
        const dupScan = dupRes.lastScan || (await ctx.copilot.scanScreen(false));
        const dupText = compactText(dupScan);
        const dupBlocked = /(请输入其他分片|助记词重复|重复)/.test(dupText);
        const retryDup = findBox(dupScan, /^(重试|继续)$/, 1150);
        await ctx.copilot.tapCalibrated(retryDup?.armCoord?.x ?? 212, Math.min(94, retryDup?.armCoord?.y ?? 94), 950);

        // 3) Complete with valid share2 -> reaches "备份已验证 -> 完成 -> 创建额外备份？"
        const s2Res = await ctx.copilot.enterSlip39ShareWords(
          share20_2.trim().split(/\s+/),
          '本机share2'
        );
        await sleep(1300);
        const s2Scan = s2Res.lastScan || (await ctx.copilot.scanScreen(false));
        const s2Text = compactText(s2Scan);
        const verified = /(备份已验证|正确|无误)/.test(s2Text);
        if (verified) {
          const doneBtn = findBox(s2Scan, /^(完成|继续)$/, 1150);
          await ctx.copilot.tapCalibrated(doneBtn?.armCoord?.x ?? 212, Math.min(94, doneBtn?.armCoord?.y ?? 94), 1000);
        }
        const cfgPromptScan = await ctx.copilot.scanScreen(false);
        const cfgPromptText = compactText(cfgPromptScan);
        reachedConfigPrompt = /(创建额外备份|多分片备份|分片数量)/.test(cfgPromptText);

        const ok = misBlocked && /(已输入\s*1\s*\/\s*2|分片已接受)/.test(s1Text) && dupBlocked && reachedConfigPrompt;
        results.push({
          id: 'ok54833:20w:mismatch-and-dup-to-config',
          suite: 'slip39-create-backup',
          name: '[20词] 非本机有效份额不匹配 + 重复份额不计数 + 补齐阈值进入备份配置页',
          method: 'ui:create-backup-mismatch-dup',
          status: ok ? 'PASS' : 'FAIL',
          durationMs: Date.now() - started,
          expected: '非本机提示不匹配 -> 重复份额拦截不计数 -> 补齐阈值进入备份配置入口',
          actual: `非本机="${misText.slice(0, 22)}" | 重复="${dupText.slice(0, 22)}" | 配置页="${cfgPromptText.slice(0, 28)}"`,
          reason: ok ? undefined : `验证链路未全部命中预期（${cfgPromptText}）`,
        });
      }
    }

    // Case 5: Abort Node 3 (Backup config entry page "创建额外备份？" -> tap 取消 -> handle modal or direct exit back to Wallet)
    const abort3Start = Date.now();
    if (!reachedConfigPrompt) {
      results.push({
        id: 'ok54833:20w:abort-node3-config',
        suite: 'slip39-create-backup',
        name: '[20词] 终止与继续（节点 3：备份配置页取消/停止返回钱包页且未标完成）',
        method: 'ui:create-backup-abort-config',
        status: 'FAIL',
        durationMs: 0,
        reason: '前置步骤未到达备份配置入口页',
      });
    } else {
      log('  [OK-54833] 用例：终止与继续（节点 3 — 备份配置页取消/终止返回钱包页）...');
      const cur = await ctx.copilot.scanScreen(false);
      const cancelBtn = findBox(cur, /^(取消|返回)$/, 1150);
      await ctx.copilot.tapCalibrated(
        cancelBtn?.armCoord?.x ?? 201,
        Math.min(94, cancelBtn?.armCoord?.y ?? 94),
        1000
      );
      const afterCancel = await ctx.copilot.scanScreen(false);
      const afterCancelText = compactText(afterCancel);
      let abort3Ok = false;
      let abort3Detail = afterCancelText;

      if (/(停止|终止|放弃|不会完成)/.test(afterCancelText)) {
        // Modal appeared -> test Cancel (stay) then Confirm Stop (return to Wallet)!
        const keep = findBox(afterCancel, /^(继续|取消|返回)$/, 950);
        if (keep?.armCoord) {
          await ctx.copilot.tapCalibrated(keep.armCoord.x, Math.min(94, keep.armCoord.y), 900);
          const stayed = compactText(await ctx.copilot.scanScreen(false));
          await ctx.copilot.tapCalibrated(cancelBtn?.armCoord?.x ?? 201, Math.min(94, cancelBtn?.armCoord?.y ?? 94), 900);
          const modal2 = await ctx.copilot.scanScreen(false);
          const stop2 = findBox(modal2, /^(停止|确认停止|退出|放弃)$/, 950);
          await ctx.copilot.tapCalibrated(stop2?.armCoord?.x ?? 222, Math.min(94, stop2?.armCoord?.y ?? 69), 1000);
          const afterStop = compactText(await ctx.copilot.scanScreen(false));
          abort3Ok = /(创建额外备份|多分片备份)/.test(stayed) && /(核对助记词|创建多重备份|钱包)/.test(afterStop);
          abort3Detail = `取消终止留在="${stayed.slice(0, 26)}" | 确认停止回="${afterStop.slice(0, 26)}"`;
        }
      } else if (/(核对助记词|创建多重备份|钱包)/.test(afterCancelText)) {
        // Direct cancel on "创建额外备份？" returns cleanly to Wallet page without completing backup
        abort3Ok = true;
        abort3Detail = `在「创建额外备份？」点击取消直接返回钱包页，未标为已完成（"${afterCancelText.slice(0, 40)}"）`;
      }

      results.push({
        id: 'ok54833:20w:abort-node3-config',
        suite: 'slip39-create-backup',
        name: '[20词] 终止与继续（节点 3：备份配置页取消/停止返回钱包页且未标完成）',
        method: 'ui:create-backup-abort-config',
        status: abort3Ok ? 'PASS' : 'FAIL',
        durationMs: Date.now() - abort3Start,
        actual: abort3Detail,
        reason: abort3Ok ? undefined : `备份配置页取消后未回到钱包页（屏幕："${afterCancelText}"）`,
      });
    }
    await returnToWalletMenu(ctx);
  }

  // =========================================================================
  // Case 6: Picker Range Verification (1 / 2 / 3 / 8 / 16) + Full 5-Group Matrix Rebuild
  // =========================================================================
  let supportsSingleShareBackup = false;
  let pickerReadyForFirstRebuild = false;

  {
    const rangeStart = Date.now();
    log('  [OK-54833] 用例：进入「多分片备份」配置页，校验份额数 1/2/3/8/16 对应阈值可选范围...');
    const openPicker = await verifyOwnershipAndOpenPicker(ctx, [share20_1, share20_2], 20);
    if (!openPicker.ok) {
      results.push({
        id: 'ok54833:20w:picker-ranges',
        suite: 'slip39-create-backup',
        name: '[20词] 份额和阈值可选范围校验（1/2/3/8/16）',
        method: 'ui:create-backup-picker-ranges',
        status: 'FAIL',
        durationMs: Date.now() - rangeStart,
        reason: openPicker.error,
      });
    } else {
      const rangeErrors: string[] = [];
      const rangeNotes: string[] = [];

      const topScan = await ctx.copilot.scanScreen(false);
      const shareGridNums = extractShareCountNumbers(topScan);
      supportsSingleShareBackup = shareGridNums.includes(1);

      // Check 1 (Pro2 may expose 1/1; Neo 1.0.3 "多分片备份" starts at 2)
      if (supportsSingleShareBackup) {
        const oneBox = (topScan?.boxes || []).find(
          b => b.armCoord && b.y >= 700 && b.y < 1200 && b.text.trim() === '1'
        );
        if (oneBox?.armCoord) {
          await ctx.copilot.tapCalibrated(oneBox.armCoord.x, oneBox.armCoord.y, 750);
          const t1 = extractThresholdNumbers(await ctx.copilot.scanScreen(false));
          if (t1.length !== 1 || t1[0] !== 1) {
            rangeErrors.push(`份额=1 预期阈值仅[1]，实际[${t1.join(',')}]`);
          } else {
            rangeNotes.push('1->[1]');
          }
        }
      } else {
        rangeNotes.push('1->Neo 1.0.3 多分片网格仅开放 2..16（不含 1）');
      }

      // Check 2 -> threshold ONLY [2]
      await ctx.copilot.tapCalibrated(NEO_SHARE_COUNT_COORDS[2].x, NEO_SHARE_COUNT_COORDS[2].y, 750);
      const t2 = extractThresholdNumbers(await ctx.copilot.scanScreen(false));
      if (t2.includes(3) || t2.includes(1) || !t2.includes(2)) {
        rangeErrors.push(`份额=2 预期阈值仅[2]，实际[${t2.join(',')}]`);
      } else {
        rangeNotes.push(`2->[${t2.join(',')}]`);
      }

      // Check 3 -> threshold [2, 3] (no 4)
      await ctx.copilot.tapCalibrated(NEO_SHARE_COUNT_COORDS[3].x, NEO_SHARE_COUNT_COORDS[3].y, 750);
      const t3 = extractThresholdNumbers(await ctx.copilot.scanScreen(false));
      if (!t3.includes(2) || !t3.includes(3) || t3.includes(4)) {
        rangeErrors.push(`份额=3 预期阈值[2,3]，实际[${t3.join(',')}]`);
      } else {
        rangeNotes.push(`3->[${t3.join(',')}]`);
      }

      // Check 8 -> threshold 2..8 (scroll down to inspect 7..8 and assert no 9)
      await ctx.copilot.tapCalibrated(NEO_SHARE_COUNT_COORDS[8].x, NEO_SHARE_COUNT_COORDS[8].y, 750);
      const t8Top = extractThresholdNumbers(await ctx.copilot.scanScreen(false));
      await ctx.copilot.swipeCalibrated(212, 82, 212, 48, 3);
      await sleep(800);
      const t8Bot = extractThresholdNumbers(await ctx.copilot.scanScreen(false));
      const t8All = [...new Set([...t8Top, ...t8Bot])].sort((a, b) => a - b);
      if (!t8All.includes(2) || !t8All.includes(8) || t8All.some(n => n > 8)) {
        rangeErrors.push(`份额=8 预期阈值 2..8，实际[${t8All.join(',')}]`);
      } else {
        rangeNotes.push(`8->[2..8](max=${Math.max(...t8All)})`);
      }
      await ctx.copilot.swipeCalibrated(212, 48, 212, 86, 3);
      await sleep(800);

      // Check 16 -> threshold 2..16 (scroll down to inspect up to 16 and assert no 17)
      await ctx.copilot.tapCalibrated(NEO_SHARE_COUNT_COORDS[16].x, NEO_SHARE_COUNT_COORDS[16].y, 750);
      await ctx.copilot.swipeCalibrated(212, 82, 212, 42, 4);
      await sleep(900);
      const t16Bot = extractThresholdNumbers(await ctx.copilot.scanScreen(false));
      if (!t16Bot.includes(2) || !t16Bot.includes(16) || t16Bot.some(n => n > 16)) {
        rangeErrors.push(`份额=16 预期阈值 2..16，实际[${t16Bot.join(',')}]`);
      } else {
        rangeNotes.push(`16->[2..16](max=${Math.max(...t16Bot)})`);
      }
      // Scroll back to top of picker so we can directly start the first rebuild group!
      await ctx.copilot.swipeCalibrated(212, 46, 212, 86, 4);
      await sleep(850);
      pickerReadyForFirstRebuild = true;

      results.push({
        id: 'ok54833:20w:picker-ranges',
        suite: 'slip39-create-backup',
        name: '[20词] 份额和阈值可选范围校验（1/2/3/8/16）',
        method: 'ui:create-backup-picker-ranges',
        status: rangeErrors.length === 0 ? 'PASS' : 'FAIL',
        durationMs: Date.now() - rangeStart,
        expected: '2->仅2；3->2..3；8->2..8；16->2..16（支持1时仅1）且无超范围值',
        actual: rangeNotes.join(' | '),
        reason: rangeErrors.length > 0 ? rangeErrors.join('；') : undefined,
      });
    }
  }

  // Full Matrix Rebuilds on 20-word Wallet: (1/1 if supported), 2/2, 3/2, 8/3, 16/16
  const matrixGroups: Array<{ id: string; shareCount: number; threshold: number }> = [
    ...(supportsSingleShareBackup ? [{ id: '1of1', shareCount: 1, threshold: 1 }] : []),
    { id: '2of2', shareCount: 2, threshold: 2 },
    { id: '3of2', shareCount: 3, threshold: 2 },
    { id: '8of3', shareCount: 8, threshold: 3 },
    { id: '16of16', shareCount: 16, threshold: 16 },
  ];

  let captured8of3Shares: string[] = [];

  for (let idx = 0; idx < matrixGroups.length; idx += 1) {
    const grp = matrixGroups[idx];
    const gStart = Date.now();
    const caseId = `ok54833:20w:rebuild-${grp.id}`;
    const caseName = `[20词] 实机创建新备份 ${grp.shareCount}/${grp.threshold}（抄写+3词核对+${
      grp.threshold > 1 ? `${grp.threshold - 1}份不足/` : ''
    }${grp.threshold}份足额标准与密语身份对照）`;

    log(`  [OK-54833] 开始实机重建 ${grp.shareCount}/${grp.threshold} 新备份（20 词）...`);

    const useExistingPicker = idx === 0 && pickerReadyForFirstRebuild;
    if (!useExistingPicker) {
      await returnToWalletMenu(ctx);
      const openRes = await verifyOwnershipAndOpenPicker(ctx, [share20_1, share20_2], 20);
      if (!openRes.ok) {
        results.push({
          id: caseId,
          suite: 'slip39-create-backup',
          name: caseName,
          method: `ui:create-backup-${grp.id}`,
          status: 'FAIL',
          durationMs: Date.now() - gStart,
          reason: openRes.error,
        });
        await returnToWalletMenu(ctx);
        continue;
      }
    }

    const startRes = await selectPickerConfigAndStart(ctx, grp.shareCount, grp.threshold);
    if (!startRes.ok) {
      results.push({
        id: caseId,
        suite: 'slip39-create-backup',
        name: caseName,
        method: `ui:create-backup-${grp.id}`,
        status: 'FAIL',
        durationMs: Date.now() - gStart,
        reason: startRes.error,
      });
      await returnToWalletMenu(ctx);
      continue;
    }

    const capRes = await captureAllGeneratedShares(ctx, grp.shareCount, grp.threshold, 20);
    if (!capRes.ok) {
      results.push({
        id: caseId,
        suite: 'slip39-create-backup',
        name: caseName,
        method: `ui:create-backup-${grp.id}`,
        status: 'FAIL',
        durationMs: Date.now() - gStart,
        actual: `已采集 ${capRes.shares.length}/${grp.shareCount} 份`,
        reason: capRes.error,
      });
      await returnToWalletMenu(ctx);
      continue;
    }

    const verify = verifyGeneratedSlip39BackupSet({
      shares: capRes.shares,
      expectedShareCount: grp.shareCount,
      expectedThreshold: grp.threshold,
      expectedWordCount: 20,
      baselineFingerprint: baseline20,
    });

    if (grp.id === '8of3' && verify.ok) {
      captured8of3Shares = capRes.shares;
    }

    log(`  [${verify.ok ? 'PASS' : 'FAIL'}] ${caseName} -> ${verify.summary}`);
    results.push({
      id: caseId,
      suite: 'slip39-create-backup',
      name: caseName,
      method: `ui:create-backup-${grp.id}`,
      status: verify.ok ? 'PASS' : 'FAIL',
      durationMs: Date.now() - gStart,
      expected: `生成 ${grp.shareCount} 份 20 词有效分片（阈值 ${grp.threshold}），标准与密语多链地址与原钱包一致`,
      actual: verify.summary,
      reason: verify.ok ? undefined : verify.errors.join('；'),
    });
  }

  // Case: Real on-device 8/3 recovery control (2 shares insufficient vs 3 shares full identity match!)
  {
    const recStart = Date.now();
    if (captured8of3Shares.length < 3) {
      results.push({
        id: 'ok54833:20w:ondevice-8of3-recovery',
        suite: 'slip39-create-backup',
        name: '[20词] 新生成 8/3 备份实机恢复对照（2份不可恢复 vs 3份恢复后标准与密语地址一致）',
        method: 'ui:recover-8of3-control',
        status: 'FAIL',
        durationMs: 0,
        reason: '前置 8/3 备份未生成成功，无法执行实机恢复对照',
      });
    } else {
      const recRes = await runOnDevice8of3RecoveryControl(ctx, captured8of3Shares, baseline20);
      results.push({
        id: 'ok54833:20w:ondevice-8of3-recovery',
        suite: 'slip39-create-backup',
        name: '[20词] 新生成 8/3 备份实机恢复对照（2份不可恢复 vs 3份恢复后标准与密语地址一致）',
        method: 'ui:recover-8of3-control',
        status: recRes.ok ? 'PASS' : 'FAIL',
        durationMs: Date.now() - recStart,
        expected: '2 份停在 2/3 无法完成恢复；3 份完成恢复后标准与密语多链地址与原钱包 100% 一致',
        actual: recRes.detail,
        reason: recRes.error,
      });
    }
  }

  };

  // =========================================================================
  // Phase B: 33-word Wallet (slip39_33_1) -> Create 33-word New Backup (2/2)
  // =========================================================================
  const runPhase33 = async (): Promise<void> => {
  log('  [OK-54833 · 阶段 B] 准备 33 词单份额钱包并验证生成 33 词新备份（2/2）...');
  const setup33Start = Date.now();
  const load33 = await ensureSlip39WalletLoaded(ctx, [share33_1], '33词单份额测试钱包');
  if (!load33.ok) {
    results.push({
      id: 'ok54833:33w:setup',
      suite: 'slip39-create-backup',
      name: '[33词] 导入 33 词单份额钱包并记录标准与密语基线身份',
      method: 'ensureSlip39Wallet',
      status: 'FAIL',
      durationMs: Date.now() - setup33Start,
      reason: load33.error,
    });
    return;
  }

  const baseline33 = await collectDeviceIdentityFingerprint(ctx, DEFAULT_BACKUP_PASSPHRASE, true);
  results.push({
    id: 'ok54833:33w:setup',
    suite: 'slip39-create-backup',
    name: '[33词] 导入 33 词单份额钱包并记录标准与密语基线身份',
    method: 'ensureSlip39Wallet',
    status: 'PASS',
    durationMs: Date.now() - setup33Start,
    actual: `${load33.reused ? '复用当前本机33词钱包' : '已重置并导入'} | 标准 EVM=${baseline33.standard.evm} | 密语("${DEFAULT_BACKUP_PASSPHRASE}") EVM=${baseline33.hidden.evm}`,
  });

  // Rebuild 2/2 (33-word shares!)
  {
    const g33Start = Date.now();
    const caseName = '[33词] 实机创建 33 词新备份 2/2（33词抄写+3词核对+1份不足/2份足额身份对照）';
    const open33 = await verifyOwnershipAndOpenPicker(ctx, [share33_1], 33);
    if (!open33.ok) {
      results.push({
        id: 'ok54833:33w:rebuild-2of2',
        suite: 'slip39-create-backup',
        name: caseName,
        method: 'ui:create-backup-33w-2of2',
        status: 'FAIL',
        durationMs: Date.now() - g33Start,
        reason: open33.error,
      });
    } else {
      const start33 = await selectPickerConfigAndStart(ctx, 2, 2);
      if (!start33.ok) {
        results.push({
          id: 'ok54833:33w:rebuild-2of2',
          suite: 'slip39-create-backup',
          name: caseName,
          method: 'ui:create-backup-33w-2of2',
          status: 'FAIL',
          durationMs: Date.now() - g33Start,
          reason: start33.error,
        });
      } else {
        const cap33 = await captureAllGeneratedShares(ctx, 2, 2, 33);
        if (!cap33.ok) {
          results.push({
            id: 'ok54833:33w:rebuild-2of2',
            suite: 'slip39-create-backup',
            name: caseName,
            method: 'ui:create-backup-33w-2of2',
            status: 'FAIL',
            durationMs: Date.now() - g33Start,
            actual: `已采集 ${cap33.shares.length}/2 份`,
            reason: cap33.error,
          });
        } else {
          const verify33 = verifyGeneratedSlip39BackupSet({
            shares: cap33.shares,
            expectedShareCount: 2,
            expectedThreshold: 2,
            expectedWordCount: 33,
            baselineFingerprint: baseline33,
          });
          results.push({
            id: 'ok54833:33w:rebuild-2of2',
            suite: 'slip39-create-backup',
            name: caseName,
            method: 'ui:create-backup-33w-2of2',
            status: verify33.ok ? 'PASS' : 'FAIL',
            durationMs: Date.now() - g33Start,
            expected: '33 词钱包生成 2 份 33 词有效分片（阈值 2），1 份不足拒绝，2 份标准与密语地址一致',
            actual: verify33.summary,
            reason: verify33.ok ? undefined : verify33.errors.join('；'),
          });
        }
      }
    }
  }

  };

  // Smart phase scheduling: if the 33-word wallet is already loaded on device, run Phase B first
  // so we reuse it cleanly and avoid an unnecessary wipe + re-import cycle.
  const currentEvm = await probeCurrentDeviceEvmAddress(ctx);
  const expected33Evm = deriveIdentityFromSlip39Shares([share33_1]).standard.evm;
  if (currentEvm && currentEvm.toLowerCase() === expected33Evm.toLowerCase()) {
    log(`  [OK-54833 · 智能排序] 检测到设备当前已加载 33 词钱包 (${currentEvm})，优先执行阶段 B（33 词）再执行阶段 A（20 词）`);
    await runPhase33();
    await runPhase20();
  } else {
    await runPhase20();
    await runPhase33();
  }

  await ctx.copilot.ensureHomeScreen();
  return results;
}

export const slip39CreateBackupSuite: TestSuiteDefinition = {
  id: 'slip39-create-backup',
  title: 'SLIP39 设备端「创建多重/新备份」全矩阵自动化（OK-54833）',
  description:
    '对齐 OneKeyHQ/QA-AGENTS OK-54833：覆盖 20/33 词重建备份、份额/阈值范围校验（1/2/3/8/16）、错 PIN/无效/非本机/重复/不足阈值拦截、3 节点终止取消/停止、全矩阵（2/2、3/2、8/3、16/16，固件支持时含 1/1）实机抄写与 3 词核对、足额/不足额及 8/3 实机恢复对照',
  category: 'wallet',
  interactive: true,
  run: runSlip39CreateBackupSuite,
};
