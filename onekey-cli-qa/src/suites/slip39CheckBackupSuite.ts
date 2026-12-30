import {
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
  resolveNamedSlip39Shares,
  returnToWalletMenu,
  sleep,
} from './slip39BackupHelpers';
import { generateBackupSlip39Shares } from '../validators/slip39Deriver';

import type { CaseResult, SuiteContext, TestSuiteDefinition } from '../types';

async function enterCheckBackupFlow(
  ctx: SuiteContext,
  opts: { wordCount: 20 | 33; wrongPinFirst?: boolean }
): Promise<{
  ok: boolean;
  wrongPinText?: string;
  error?: string;
}> {
  const inWallet = await openWalletMenuFromHome(ctx);
  if (!inWallet) {
    return { ok: false, error: '未能进入设备「设置 → 钱包」页面' };
  }

  const wScan = await ctx.copilot.scanScreen(false);
  const checkBtn = findBox(wScan, /核对助记词/);
  if (!checkBtn?.armCoord) {
    return { ok: false, error: `钱包页未找到「核对助记词」入口（${compactText(wScan)}）` };
  }

  await ctx.copilot.tapCalibrated(checkBtn.armCoord.x, checkBtn.armCoord.y, 1000);

  let wrongPinText: string | undefined;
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
        error: `输入错误主 PIN (${wrongPin}) 后未提示剩余次数或意外离开 PIN 键盘（屏幕："${wrongPinText}"）`,
      };
    }
  }

  // Enter valid main PIN (also resets remaining retry counter back to 5!)
  const afterValid = await ctx.copilot.enterPinOnce(ctx.config.pin, 1300);
  const afterValidText = compactText(afterValid);
  if (afterValid && ctx.copilot.isPinScreen(afterValid)) {
    return {
      ok: false,
      wrongPinText,
      error: `输入正确主 PIN 后仍停留在 PIN 键盘（屏幕："${afterValidText}"）`,
    };
  }

  // Word count selection page ("准备检查！ 选择单词数量。 20个单词 / 33个单词")
  const wcRe = new RegExp(`^${opts.wordCount}\\s*(个单词|词|位)?$`);
  const wcBtn =
    findBox(afterValid, wcRe, 700, 1550) ||
    (afterValid?.boxes || []).find(
      b => b.armCoord && b.y >= 700 && b.text.trim().startsWith(`${opts.wordCount}个`)
    );
  if (!wcBtn?.armCoord) {
    return {
      ok: false,
      wrongPinText,
      error: `未在核对助记词词数页找到「${opts.wordCount}个单词」（屏幕："${afterValidText}"）`,
    };
  }

  await ctx.copilot.tapCalibrated(wcBtn.armCoord.x, Math.min(94, wcBtn.armCoord.y), 950);

  // Intermediate intro screen ("输入助记词 ... 继续") if present
  const introScan = await ctx.copilot.scanScreen(false);
  const contBtn = findBox(introScan, /^(继续|开始|下一步|开始输入)$/, 1150);
  if (contBtn?.armCoord) {
    await ctx.copilot.tapCalibrated(contBtn.armCoord.x, Math.min(94, contBtn.armCoord.y), 950);
  }

  return { ok: true, wrongPinText };
}

async function runSlip39CheckBackupSuite(ctx: SuiteContext): Promise<CaseResult[]> {
  const { config, log } = ctx;
  const results: CaseResult[] = [];

  if (config.dryRun) {
    const dryIds: Array<[string, string]> = [
      ['ok54835:20w:setup', '[20词多份] 导入/确认 2-of-3 SLIP39 测试钱包并记录基线身份'],
      ['ok54835:20w:wrong-pin', '[20词多份] 错误主 PIN 拦截（扣减剩余次数）后输入正确 PIN 恢复'],
      ['ok54835:20w:invalid-share-fix', '[20词多份] 无效份额提示并在列表修正第 1 词 -> 接受第 1 份（剩余 1 份）'],
      ['ok54835:20w:dup-share-2nd', '[20词多份] 第二份输入重复份额拦截（提示其他分片且不增加计数）'],
      ['ok54835:20w:invalid-share-2nd-complete', '[20词多份] 第二份输入无效份额拦截并在列表修正 -> 达阈值核对一致'],
      ['ok54835:20w:non-device-and-alt-combo', '[20词多份] 非本机有效份额提示不匹配 -> 重试输入本机 share1+share3 核对一致'],
      ['ok54835:20w:sibling-backup-check', '[20词多份] 同钱包另一套有效 SLIP39 备份核对一致'],
      ['ok54835:20w:seed-unchanged', '[20词多份] 核对全程不改变本机钱包种子与多链地址'],
      ['ok54835:33w:setup', '[33词单份] 重置并导入 33 词单份额钱包并记录基线身份'],
      ['ok54835:33w:single-share-check', '[33词单份] 本机 33 词单份额核对一致'],
      ['ok54835:33w:prev-backup-check', '[33词单份] 同钱包此前/另一套有效 33 词多份备份核对一致且种子不变'],
    ];
    return dryIds.map(([id, name]) => ({
      id,
      suite: 'slip39-check-backup',
      name,
      method: 'ui:slip39-check-backup',
      status: 'SKIP',
      durationMs: 0,
      reason: '演练模式（dry-run）跳过硬件调用',
    }));
  }

  if (config.confirmMode !== 'auto-arm') {
    throw new Error('slip39-check-backup 需要开启 --confirm auto-arm（依赖机械臂与 PP-OCRv6）');
  }

  // Load controlled TEST_ONLY vectors from mnemonics.local.json
  const [share20_1, share20_2, share20_3, otherWallet20, share33_1, share33_2_1, share33_2_2] =
    resolveNamedSlip39Shares(ctx, [
      'slip39_20_2_share1',
      'slip39_20_2_share2',
      'slip39_20_2_share3',
      'slip39_20_1',
      'slip39_33_1',
      'slip39_33_2_share1',
      'slip39_33_2_share2',
    ]);

  // =========================================================================
  // Phase A: 20-word Multi-Share (2-of-3) Check Backup (OK-54835 P0 + P1)
  // =========================================================================
  const runPhase20 = async (): Promise<void> => {
  log('  [OK-54835 · 阶段 A] 准备 20 词多份额钱包（2-of-3）与基线多链地址...');
  const setup20Start = Date.now();
  const load20 = await ensureSlip39WalletLoaded(
    ctx,
    [share20_1, share20_2],
    '20词2-of-3测试钱包'
  );
  if (!load20.ok) {
    results.push({
      id: 'ok54835:20w:setup',
      suite: 'slip39-check-backup',
      name: '[20词多份] 导入/确认 2-of-3 SLIP39 测试钱包并记录基线身份',
      method: 'ensureSlip39Wallet',
      status: 'FAIL',
      durationMs: Date.now() - setup20Start,
      reason: load20.error,
    });
    return;
  }

  const baseline20 = await collectDeviceIdentityFingerprint(ctx);
  results.push({
    id: 'ok54835:20w:setup',
    suite: 'slip39-check-backup',
    name: '[20词多份] 导入/确认 2-of-3 SLIP39 测试钱包并记录基线身份',
    method: 'ensureSlip39Wallet',
    status: 'PASS',
    durationMs: Date.now() - setup20Start,
    actual: `${load20.reused ? '复用当前本机钱包' : '已重置并导入'} | 标准 EVM=${baseline20.standard.evm}`,
  });

  // Case 2: Wrong PIN -> decrement retry counter -> valid PIN -> enter 20-word input
  const pinStart = Date.now();
  log('  [OK-54835] 用例：错误主 PIN 扣减剩余次数，随后输入正确 PIN 进入 20 词核对...');
  const entry1 = await enterCheckBackupFlow(ctx, { wordCount: 20, wrongPinFirst: true });
  results.push({
    id: 'ok54835:20w:wrong-pin',
    suite: 'slip39-check-backup',
    name: '[20词多份] 错误主 PIN 拦截（扣减剩余次数）后输入正确 PIN 恢复',
    method: 'ui:check-backup-pin',
    status: entry1.ok ? 'PASS' : 'FAIL',
    durationMs: Date.now() - pinStart,
    expected: '错误 PIN 提示剩余次数且留在 PIN 键盘；正确 PIN 后进入 20 词输入',
    actual: entry1.wrongPinText,
    reason: entry1.error,
  });

  // Case 3: Invalid share (Word #1 corrupted on share1) -> list edit fix -> share 1 accepted (1/2)
  if (entry1.ok) {
    const invStart = Date.now();
    log('  [OK-54835] 用例：输入无效份额（篡改第 1 词）并在错误列表修正 -> 核验剩余数 1/2...');
    const { corruptedWords, originalWord, replacedWord } = corruptSlip39ShareAt(share20_1, 0);
    const enterInv = await ctx.copilot.enterSlip39ShareWords(corruptedWords, '无效share1(W1篡改)');
    await sleep(1000);
    const invScan = enterInv.lastScan || (await ctx.copilot.scanScreen(false));
    const invText = compactText(invScan);

    if (!/(无效短语|无效|编辑一个单词)/.test(invText)) {
      results.push({
        id: 'ok54835:20w:invalid-share-fix',
        suite: 'slip39-check-backup',
        name: '[20词多份] 无效份额提示并在列表修正第 1 词 -> 接受第 1 份（剩余 1 份）',
        method: 'ui:check-backup-invalid-fix',
        status: 'FAIL',
        durationMs: Date.now() - invStart,
        expected: '提示「无效短语」并提供列表单词编辑',
        actual: invText,
        reason: `输入无效份额后未提示无效短语（屏幕："${invText}"）`,
      });
    } else {
      const fixRes = await fixWordInInvalidShareList(ctx, 1, replacedWord, originalWord);
      const afterFixText = compactText(fixRes.afterScan);
      const accepted1of2 =
        fixRes.ok &&
        /(分片已接受|已输入\s*1\s*\/\s*2|剩余\s*1|还需\s*1)/.test(afterFixText);
      results.push({
        id: 'ok54835:20w:invalid-share-fix',
        suite: 'slip39-check-backup',
        name: '[20词多份] 无效份额提示并在列表修正第 1 词 -> 接受第 1 份（剩余 1 份）',
        method: 'ui:check-backup-invalid-fix',
        status: accepted1of2 ? 'PASS' : 'FAIL',
        durationMs: Date.now() - invStart,
        expected: '提示「无效短语」-> 列表修正第 1 词 -> 显示「分片已接受 / 已输入1/2个分片」',
        actual: `错误页="${invText.slice(0, 35)}" | 修正后="${afterFixText}"`,
        reason: accepted1of2
          ? undefined
          : fixRes.error || `列表修正后未进入 1/2 已接受提示（屏幕："${afterFixText}"）`,
      });

      // Case 4: Duplicate 2nd share (re-enter share1) -> rejected without incrementing count
      if (accepted1of2) {
        const cont1 = findBox(fixRes.afterScan, /^继续$/, 1150);
        await ctx.copilot.tapCalibrated(
          cont1?.armCoord?.x ?? 212,
          Math.min(94, cont1?.armCoord?.y ?? 94),
          1000
        );

        const dupStart = Date.now();
        log('  [OK-54835] 用例：第二份重复输入 share1，验证拦截提示且不增加已接受计数...');
        const share1Words = share20_1.trim().split(/\s+/);
        const dupRes = await ctx.copilot.enterSlip39ShareWords(share1Words, '重复share1');
        await sleep(900);
        const dupScan = dupRes.lastScan || (await ctx.copilot.scanScreen(false));
        const dupText = compactText(dupScan);
        const dupBlocked = /(请输入其他分片|助记词重复|重复)/.test(dupText);

        let stayedOnShare2 = false;
        if (dupBlocked) {
          const retryBtn = findBox(dupScan, /^(重试|继续|重新输入)$/, 1150);
          await ctx.copilot.tapCalibrated(
            retryBtn?.armCoord?.x ?? 212,
            Math.min(94, retryBtn?.armCoord?.y ?? 94),
            1000
          );
          const afterRetry = await ctx.copilot.scanScreen(false);
          stayedOnShare2 = /分片\s*2/.test(compactText(afterRetry));
        }

        results.push({
          id: 'ok54835:20w:dup-share-2nd',
          suite: 'slip39-check-backup',
          name: '[20词多份] 第二份输入重复份额拦截（提示其他分片且不增加计数）',
          method: 'ui:check-backup-duplicate',
          status: dupBlocked && stayedOnShare2 ? 'PASS' : 'FAIL',
          durationMs: Date.now() - dupStart,
          expected: '提示「请输入其他分片 / 助记词重复」且点击重试仍停留在分片 2（不计数）',
          actual: dupText,
          reason:
            dupBlocked && stayedOnShare2
              ? undefined
              : !dupBlocked
              ? `未拦截重复份额（屏幕："${dupText}"）`
              : '点击重试后未停留在分片 2 输入页',
        });

        // Case 5: Invalid 2nd share (corrupt Word #5 of share2 so W1..W4 valid header passes!) -> fix W5 -> match!
        if (dupBlocked && stayedOnShare2) {
          const inv2Start = Date.now();
          log('  [OK-54835] 用例：第二份输入含错词的无效分片（篡改第 5 词），验证提示并在列表修正后核对一致...');
          const bad2 = corruptSlip39ShareAt(share20_2, 4); // Word #5 (keeps share2's valid W1..W4 member header!)
          const enterBad2 = await ctx.copilot.enterSlip39ShareWords(
            bad2.corruptedWords,
            '无效share2(W5篡改)'
          );
          await sleep(1000);
          const bad2Scan = enterBad2.lastScan || (await ctx.copilot.scanScreen(false));
          const bad2Text = compactText(bad2Scan);

          if (!/(无效短语|无效|编辑一个单词)/.test(bad2Text)) {
            results.push({
              id: 'ok54835:20w:invalid-share-2nd-complete',
              suite: 'slip39-check-backup',
              name: '[20词多份] 第二份输入无效份额拦截并在列表修正 -> 达阈值核对一致',
              method: 'ui:check-backup-invalid-2nd',
              status: 'FAIL',
              durationMs: Date.now() - inv2Start,
              expected: '提示「无效短语」且不增加已接受数量，修正第 5 词后显示核对一致',
              actual: bad2Text,
              reason: `无效第二份未提示无效短语（屏幕："${bad2Text}"）`,
            });
          } else {
            const fix2 = await fixWordInInvalidShareList(
              ctx,
              5,
              bad2.replacedWord,
              bad2.originalWord
            );
            const afterFix2Text = compactText(fix2.afterScan);
            const matched =
              fix2.ok && /(正确|助记词相符|备份正确)/.test(afterFix2Text);
            results.push({
              id: 'ok54835:20w:invalid-share-2nd-complete',
              suite: 'slip39-check-backup',
              name: '[20词多份] 第二份输入无效份额拦截并在列表修正 -> 达阈值核对一致',
              method: 'ui:check-backup-invalid-2nd',
              status: matched ? 'PASS' : 'FAIL',
              durationMs: Date.now() - inv2Start,
              expected: '提示「无效短语」-> 修正第 5 词 -> 达阈值显示「正确 / 备份正确」',
              actual: `错误页="${bad2Text.slice(0, 35)}" | 修正后="${afterFix2Text}"`,
              reason: matched
                ? undefined
                : fix2.error || `修正第二份后未显示核对一致（屏幕："${afterFix2Text}"）`,
            });
            if (matched) {
              const doneBtn = findBox(fix2.afterScan, /^完成$/, 1150);
              await ctx.copilot.tapCalibrated(
                doneBtn?.armCoord?.x ?? 212,
                Math.min(94, doneBtn?.armCoord?.y ?? 94),
                1000
              );
            }
          }
        }
      }
    }
  }

  await returnToWalletMenu(ctx);

  // Case 6: Non-device valid share (slip39_20_1) -> mismatch prompt -> retry with share1 + share3 -> match!
  {
    const misStart = Date.now();
    log('  [OK-54835] 用例：输入非本机有效份额验证不匹配提示，随后重试输入本机 share1 + share3 核对一致...');
    const entry2 = await enterCheckBackupFlow(ctx, { wordCount: 20 });
    if (!entry2.ok) {
      results.push({
        id: 'ok54835:20w:non-device-and-alt-combo',
        suite: 'slip39-check-backup',
        name: '[20词多份] 非本机有效份额提示不匹配 -> 重试输入本机 share1+share3 核对一致',
        method: 'ui:check-backup-mismatch',
        status: 'FAIL',
        durationMs: Date.now() - misStart,
        reason: entry2.error,
      });
    } else {
      const otherRes = await ctx.copilot.enterSlip39ShareWords(
        otherWallet20.trim().split(/\s+/),
        '非本机有效份额(slip39_20_1)'
      );
      await sleep(1100);
      const misScan = otherRes.lastScan || (await ctx.copilot.scanScreen(false));
      const misText = compactText(misScan);
      const misDetected = /(助记词错误|属于另一个钱包|不匹配)/.test(misText);

      if (!misDetected) {
        results.push({
          id: 'ok54835:20w:non-device-and-alt-combo',
          suite: 'slip39-check-backup',
          name: '[20词多份] 非本机有效份额提示不匹配 -> 重试输入本机 share1+share3 核对一致',
          method: 'ui:check-backup-mismatch',
          status: 'FAIL',
          durationMs: Date.now() - misStart,
          expected: '提示「助记词错误 / 此助记词有效，但属于另一个钱包」',
          actual: misText,
          reason: `非本机有效份额未触发不匹配提示（屏幕："${misText}"）`,
        });
      } else {
        const retryBtn = findBox(misScan, /^重试$/, 1150);
        await ctx.copilot.tapCalibrated(
          retryBtn?.armCoord?.x ?? 212,
          Math.min(94, retryBtn?.armCoord?.y ?? 94),
          1000
        );
        // Enter share1 -> continue -> share3 (alternate threshold subset!)
        const s1Res = await ctx.copilot.enterSlip39ShareWords(
          share20_1.trim().split(/\s+/),
          '本机share1'
        );
        await sleep(1000);
        const s1Scan = s1Res.lastScan || (await ctx.copilot.scanScreen(false));
        const s1Text = compactText(s1Scan);
        const s1Ok = /(分片已接受|已输入\s*1\s*\/\s*2)/.test(s1Text);
        if (!s1Ok) {
          results.push({
            id: 'ok54835:20w:non-device-and-alt-combo',
            suite: 'slip39-check-backup',
            name: '[20词多份] 非本机有效份额提示不匹配 -> 重试输入本机 share1+share3 核对一致',
            method: 'ui:check-backup-mismatch',
            status: 'FAIL',
            durationMs: Date.now() - misStart,
            actual: s1Text,
            reason: `重试输入本机 share1 后未接受（屏幕："${s1Text}"）`,
          });
        } else {
          const c1 = findBox(s1Scan, /^继续$/, 1150);
          await ctx.copilot.tapCalibrated(c1?.armCoord?.x ?? 212, Math.min(94, c1?.armCoord?.y ?? 94), 950);
          const s3Res = await ctx.copilot.enterSlip39ShareWords(
            share20_3.trim().split(/\s+/),
            '本机share3'
          );
          await sleep(1200);
          const s3Scan = s3Res.lastScan || (await ctx.copilot.scanScreen(false));
          const s3Text = compactText(s3Scan);
          const matched = /(正确|助记词相符|备份正确)/.test(s3Text);
          results.push({
            id: 'ok54835:20w:non-device-and-alt-combo',
            suite: 'slip39-check-backup',
            name: '[20词多份] 非本机有效份额提示不匹配 -> 重试输入本机 share1+share3 核对一致',
            method: 'ui:check-backup-mismatch',
            status: matched ? 'PASS' : 'FAIL',
            durationMs: Date.now() - misStart,
            expected: '非本机提示不匹配 -> 重试输入 share1+share3 显示「正确 / 备份正确」',
            actual: `不匹配页="${misText.slice(0, 35)}" | 复核后="${s3Text}"`,
            reason: matched ? undefined : `share1+share3 核对未显示一致（屏幕："${s3Text}"）`,
          });
          if (matched) {
            const doneBtn = findBox(s3Scan, /^完成$/, 1150);
            await ctx.copilot.tapCalibrated(
              doneBtn?.armCoord?.x ?? 212,
              Math.min(94, doneBtn?.armCoord?.y ?? 94),
              1000
            );
          }
        }
      }
    }
  }

  await returnToWalletMenu(ctx);

  // Case 7: Same-wallet sibling SLIP39 backup check (different identifier, identical Master Secret!)
  {
    const sibStart = Date.now();
    log('  [OK-54835] 用例：使用同钱包另一套有效 SLIP39 备份（不同 identifier 同主密钥）核对...');
    const siblingShares = generateBackupSlip39Shares([share20_1, share20_2], '', 3, 2);
    const entry3 = await enterCheckBackupFlow(ctx, { wordCount: 20 });
    if (!entry3.ok || siblingShares.length < 2) {
      results.push({
        id: 'ok54835:20w:sibling-backup-check',
        suite: 'slip39-check-backup',
        name: '[20词多份] 同钱包另一套有效 SLIP39 备份核对一致',
        method: 'ui:check-backup-sibling',
        status: 'FAIL',
        durationMs: Date.now() - sibStart,
        reason: entry3.error || '生成同源参考备份失败',
      });
    } else {
      const r1 = await ctx.copilot.enterSlip39ShareWords(
        siblingShares[0].trim().split(/\s+/),
        '同源备份share1'
      );
      await sleep(1000);
      const sc1 = r1.lastScan || (await ctx.copilot.scanScreen(false));
      const t1 = compactText(sc1);
      if (!/(分片已接受|已输入\s*1\s*\/\s*2)/.test(t1)) {
        results.push({
          id: 'ok54835:20w:sibling-backup-check',
          suite: 'slip39-check-backup',
          name: '[20词多份] 同钱包另一套有效 SLIP39 备份核对一致',
          method: 'ui:check-backup-sibling',
          status: 'FAIL',
          durationMs: Date.now() - sibStart,
          actual: t1,
          reason: `同钱包另一套备份第 1 份未被接受（屏幕："${t1}"）`,
        });
      } else {
        const c1 = findBox(sc1, /^继续$/, 1150);
        await ctx.copilot.tapCalibrated(c1?.armCoord?.x ?? 212, Math.min(94, c1?.armCoord?.y ?? 94), 950);
        const r2 = await ctx.copilot.enterSlip39ShareWords(
          siblingShares[1].trim().split(/\s+/),
          '同源备份share2'
        );
        await sleep(1200);
        const sc2 = r2.lastScan || (await ctx.copilot.scanScreen(false));
        const t2 = compactText(sc2);
        const matched = /(正确|助记词相符|备份正确)/.test(t2);
        results.push({
          id: 'ok54835:20w:sibling-backup-check',
          suite: 'slip39-check-backup',
          name: '[20词多份] 同钱包另一套有效 SLIP39 备份核对一致',
          method: 'ui:check-backup-sibling',
          status: matched ? 'PASS' : 'FAIL',
          durationMs: Date.now() - sibStart,
          expected: '同钱包另一套有效备份第 1 份显示 1/2，第 2 份显示「正确 / 备份正确」',
          actual: `第1份="${t1.slice(0, 30)}" | 第2份="${t2}"`,
          reason: matched ? undefined : `同源另一套备份核对未通过（屏幕："${t2}"）`,
        });
        if (matched) {
          const doneBtn = findBox(sc2, /^完成$/, 1150);
          await ctx.copilot.tapCalibrated(
            doneBtn?.armCoord?.x ?? 212,
            Math.min(94, doneBtn?.armCoord?.y ?? 94),
            1000
          );
        }
      }
    }
  }

  // Case 8: Verify seed & multi-chain addresses unchanged after all checks
  {
    const postStart = Date.now();
    const after20 = await collectDeviceIdentityFingerprint(ctx, undefined, false);
    const cmp = compareFingerprints(after20, baseline20);
    results.push({
      id: 'ok54835:20w:seed-unchanged',
      suite: 'slip39-check-backup',
      name: '[20词多份] 核对全程不改变本机钱包种子与多链地址',
      method: 'verifySeedUnchanged',
      status: cmp.ok ? 'PASS' : 'FAIL',
      durationMs: Date.now() - postStart,
      expected: `标准 EVM=${baseline20.standard.evm} | 密语 EVM=${baseline20.hidden.evm}`,
      actual: `标准 EVM=${after20.standard.evm} | 密语 EVM=${after20.hidden.evm}`,
      reason: cmp.ok ? undefined : cmp.diffs.join('；'),
    });
  }

  };

  // =========================================================================
  // Phase B: 33-word Single-Share (1-of-1) + Sibling Multi-Share Backup Check
  // =========================================================================
  const runPhase33 = async (): Promise<void> => {
  log('  [OK-54835 · 阶段 B] 准备 33 词单份额钱包（slip39_33_1）...');
  const setup33Start = Date.now();
  const load33 = await ensureSlip39WalletLoaded(ctx, [share33_1], '33词单份额测试钱包');
  if (!load33.ok) {
    results.push({
      id: 'ok54835:33w:setup',
      suite: 'slip39-check-backup',
      name: '[33词单份] 重置并导入 33 词单份额钱包并记录基线身份',
      method: 'ensureSlip39Wallet',
      status: 'FAIL',
      durationMs: Date.now() - setup33Start,
      reason: load33.error,
    });
    return;
  }

  const baseline33 = await collectDeviceIdentityFingerprint(ctx);
  results.push({
    id: 'ok54835:33w:setup',
    suite: 'slip39-check-backup',
    name: '[33词单份] 重置并导入 33 词单份额钱包并记录基线身份',
    method: 'ensureSlip39Wallet',
    status: 'PASS',
    durationMs: Date.now() - setup33Start,
    actual: `${load33.reused ? '复用当前本机33词钱包' : '已重置并导入33词单份钱包'} | 标准 EVM=${baseline33.standard.evm}`,
  });

  // Case 10: 33-word single-share check
  {
    const c33Start = Date.now();
    log('  [OK-54835] 用例：33 词单份额本机核对（slip39_33_1）...');
    const entry33 = await enterCheckBackupFlow(ctx, { wordCount: 33 });
    if (!entry33.ok) {
      results.push({
        id: 'ok54835:33w:single-share-check',
        suite: 'slip39-check-backup',
        name: '[33词单份] 本机 33 词单份额核对一致',
        method: 'ui:check-backup-33w-single',
        status: 'FAIL',
        durationMs: Date.now() - c33Start,
        reason: entry33.error,
      });
    } else {
      const r33 = await ctx.copilot.enterSlip39ShareWords(
        share33_1.trim().split(/\s+/),
        '33词单份(slip39_33_1)'
      );
      await sleep(1400);
      const sc33 = r33.lastScan || (await ctx.copilot.scanScreen(false));
      const t33 = compactText(sc33);
      const matched = /(正确|助记词相符|备份正确)/.test(t33);
      results.push({
        id: 'ok54835:33w:single-share-check',
        suite: 'slip39-check-backup',
        name: '[33词单份] 本机 33 词单份额核对一致',
        method: 'ui:check-backup-33w-single',
        status: matched ? 'PASS' : 'FAIL',
        durationMs: Date.now() - c33Start,
        expected: '输入 1 份 33 词单份后显示「正确 / 备份正确」',
        actual: t33,
        reason: matched ? undefined : `33 词单份核对未通过（屏幕："${t33}"）`,
      });
      if (matched) {
        const doneBtn = findBox(sc33, /^完成$/, 1150);
        await ctx.copilot.tapCalibrated(
          doneBtn?.armCoord?.x ?? 212,
          Math.min(94, doneBtn?.armCoord?.y ?? 94),
          1000
        );
      }
    }
  }

  await returnToWalletMenu(ctx);

  // Case 11: Same 33-word wallet previous/sibling 2-of-3 backup (slip39_33_2_share1 + share2)
  {
    const prev33Start = Date.now();
    log('  [OK-54835] 用例：同钱包此前/另一套 33 词有效多份备份（slip39_33_2_share1+2）核对...');
    const entry33b = await enterCheckBackupFlow(ctx, { wordCount: 33 });
    if (!entry33b.ok) {
      results.push({
        id: 'ok54835:33w:prev-backup-check',
        suite: 'slip39-check-backup',
        name: '[33词单份] 同钱包此前/另一套有效 33 词多份备份核对一致且种子不变',
        method: 'ui:check-backup-33w-sibling',
        status: 'FAIL',
        durationMs: Date.now() - prev33Start,
        reason: entry33b.error,
      });
    } else {
      const r1 = await ctx.copilot.enterSlip39ShareWords(
        share33_2_1.trim().split(/\s+/),
        '33词同源备份share1'
      );
      await sleep(1100);
      const sc1 = r1.lastScan || (await ctx.copilot.scanScreen(false));
      const t1 = compactText(sc1);
      if (!/(分片已接受|已输入\s*1\s*\/\s*2)/.test(t1)) {
        results.push({
          id: 'ok54835:33w:prev-backup-check',
          suite: 'slip39-check-backup',
          name: '[33词单份] 同钱包此前/另一套有效 33 词多份备份核对一致且种子不变',
          method: 'ui:check-backup-33w-sibling',
          status: 'FAIL',
          durationMs: Date.now() - prev33Start,
          actual: t1,
          reason: `33 词同源多份第 1 份未被接受（屏幕："${t1}"）`,
        });
      } else {
        const c1 = findBox(sc1, /^继续$/, 1150);
        await ctx.copilot.tapCalibrated(c1?.armCoord?.x ?? 212, Math.min(94, c1?.armCoord?.y ?? 94), 950);
        const r2 = await ctx.copilot.enterSlip39ShareWords(
          share33_2_2.trim().split(/\s+/),
          '33词同源备份share2'
        );
        await sleep(1400);
        const sc2 = r2.lastScan || (await ctx.copilot.scanScreen(false));
        const t2 = compactText(sc2);
        const matched = /(正确|助记词相符|备份正确)/.test(t2);
        if (matched) {
          const doneBtn = findBox(sc2, /^完成$/, 1150);
          await ctx.copilot.tapCalibrated(
            doneBtn?.armCoord?.x ?? 212,
            Math.min(94, doneBtn?.armCoord?.y ?? 94),
            1000
          );
        }
        const after33 = await collectDeviceIdentityFingerprint(ctx, undefined, false);
        const cmp33 = compareFingerprints(after33, baseline33);
        const ok = matched && cmp33.ok;
        results.push({
          id: 'ok54835:33w:prev-backup-check',
          suite: 'slip39-check-backup',
          name: '[33词单份] 同钱包此前/另一套有效 33 词多份备份核对一致且种子不变',
          method: 'ui:check-backup-33w-sibling',
          status: ok ? 'PASS' : 'FAIL',
          durationMs: Date.now() - prev33Start,
          expected: '第 1 份显示 1/2，第 2 份显示核对一致，且本机 33 词钱包多链地址不变',
          actual: `第1份="${t1.slice(0, 30)}" | 第2份="${t2}" | EVM=${after33.standard.evm}`,
          reason: ok
            ? undefined
            : !matched
            ? `33 词同源备份核对未通过（屏幕："${t2}"）`
            : cmp33.diffs.join('；'),
        });
      }
    }
  }

  };

  // Smart phase scheduling: if the 33-word wallet is already loaded on device, run Phase B first
  // so we avoid an unnecessary wipe + re-import cycle.
  const currentEvm = await probeCurrentDeviceEvmAddress(ctx);
  const expected33Evm = deriveIdentityFromSlip39Shares([share33_1]).standard.evm;
  if (currentEvm && currentEvm.toLowerCase() === expected33Evm.toLowerCase()) {
    log(`  [OK-54835 · 智能排序] 检测到设备当前已加载 33 词钱包 (${currentEvm})，优先执行阶段 B（33 词）再执行阶段 A（20 词）`);
    await runPhase33();
    await runPhase20();
  } else {
    await runPhase20();
    await runPhase33();
  }

  await ctx.copilot.ensureHomeScreen();
  return results;
}

export const slip39CheckBackupSuite: TestSuiteDefinition = {
  id: 'slip39-check-backup',
  title: 'SLIP39 设备端「核对助记词」全流程自动化（OK-54835）',
  description:
    '对齐 OneKeyHQ/QA-AGENTS OK-54835：覆盖 20 词多份与 33 词单份核对、同钱包另一有效备份核对、错误主 PIN 扣减与复位、无效份额列表修正、非本机有效份额拦截、第二份重复/无效拦截及本机种子不变校验',
  category: 'wallet',
  interactive: true,
  run: runSlip39CheckBackupSuite,
};
