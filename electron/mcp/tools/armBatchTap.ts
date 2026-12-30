/**
 * MCP Tool: arm-batch-tap
 * High-throughput sequential tap executor: executes an array of (X, Y) taps (plus optional
 * near-edge park) inside a single MCP RPC call with distance-adaptive settle delays.
 */

import { z } from 'zod';
import {
  ARM_CONFIG,
  buildArmApiUrl,
  delay,
  getArmState,
  updateArmState,
} from '../state';

const tapPointSchema = z.object({
  x: z.number().min(0).describe('Target X position in millimeters'),
  y: z.number().min(0).describe('Target Y position in millimeters'),
  depth: z.number().min(1).max(15).optional().describe('Z-axis depth (default: 12)'),
  settleBeforeMs: z
    .number()
    .min(0)
    .max(1000)
    .optional()
    .describe('Base XY settle delay before lowering Z stylus (default: 70ms)'),
  clickDelayMs: z
    .number()
    .min(30)
    .max(600)
    .optional()
    .describe('Stylus hold time at touch depth (default: 95ms)'),
  delayAfterMs: z
    .number()
    .min(0)
    .max(2000)
    .optional()
    .describe('Wait after raising stylus before next tap (default: 70ms)'),
});

export const armBatchTapSchema = z.object({
  taps: z.array(tapPointSchema).min(1).max(60).describe('Ordered tap points to execute'),
  parkAfter: z
    .object({
      x: z.number().min(0),
      y: z.number().min(0),
      delayAfterMs: z.number().min(0).max(1500).optional(),
    })
    .optional()
    .describe('Optional park position to move to immediately after the final tap'),
});

export type ArmBatchTapInput = z.infer<typeof armBatchTapSchema>;

export interface ArmBatchTapOutput {
  success: boolean;
  message: string;
  tapCount: number;
  durationMs: number;
}

export async function executeArmBatchTap(
  input: ArmBatchTapInput,
  httpRequest: (url: string) => Promise<string>
): Promise<ArmBatchTapOutput> {
  const started = Date.now();
  const state = getArmState();

  if (!state.isConnected || state.resourceHandle <= 0) {
    return {
      success: false,
      message: 'Not connected to arm controller. Call arm-connect first.',
      tapCount: 0,
      durationMs: Date.now() - started,
    };
  }

  let curX = state.currentX;
  let curY = state.currentY;
  let lastDepth = state.zDepth;

  try {
    for (const tap of input.taps) {
      const targetX = Math.max(0, Math.round(tap.x));
      const targetY = Math.max(0, Math.round(tap.y));
      const depth = tap.depth ?? ARM_CONFIG.defaultZDepth;
      const baseSettle = tap.settleBeforeMs ?? 70;
      const clickDelayMs = tap.clickDelayMs ?? 95;
      const delayAfterMs = tap.delayAfterMs ?? 70;

      if (curX !== targetX || curY !== targetY) {
        const dist = Math.hypot(targetX - curX, targetY - curY);
        const moveUrl = buildArmApiUrl({
          duankou: '0',
          hco: state.resourceHandle,
          daima: `X${targetX}Y${targetY}`,
        });
        await httpRequest(moveUrl);
        curX = targetX;
        curY = targetY;
        // Scale settle by XY travel distance: short intra-keyboard hops (<=40mm) stay snappy (~100-175ms),
        // while long gantry jumps (>40mm, e.g. from viewPos (260,0) onto screen) get full mechanical settle
        // up to 520ms so the stylus never drops mid-flight.
        const adaptiveSettle =
          dist > 40
            ? Math.min(520, Math.round(baseSettle + dist * 3.8))
            : Math.min(220, Math.round(baseSettle + dist * 2.5));
        if (adaptiveSettle > 0) {
          await delay(adaptiveSettle);
        }
      }

      const downUrl = buildArmApiUrl({
        duankou: '0',
        hco: state.resourceHandle,
        daima: `Z${depth}`,
      });
      await httpRequest(downUrl);
      await delay(clickDelayMs);

      const upUrl = buildArmApiUrl({
        duankou: '0',
        hco: state.resourceHandle,
        daima: `Z${ARM_CONFIG.zUp}`,
      });
      await httpRequest(upUrl);
      lastDepth = depth;

      if (delayAfterMs > 0) {
        await delay(delayAfterMs);
      }
    }

    if (input.parkAfter) {
      const px = Math.max(0, Math.round(input.parkAfter.x));
      const py = Math.max(0, Math.round(input.parkAfter.y));
      let parkDist = 0;
      if (curX !== px || curY !== py) {
        parkDist = Math.hypot(px - curX, py - curY);
        const parkUrl = buildArmApiUrl({
          duankou: '0',
          hco: state.resourceHandle,
          daima: `X${px}Y${py}`,
        });
        await httpRequest(parkUrl);
        curX = px;
        curY = py;
      }
      // Gantry-mounted camera needs full travel + frame-buffer settle after returning to viewPos
      const minDistWait = parkDist > 40 ? Math.min(560, Math.round(160 + parkDist * 3.4)) : 180;
      const parkWait = Math.max(input.parkAfter.delayAfterMs ?? 240, minDistWait);
      if (parkWait > 0) {
        await delay(parkWait);
      }
    }

    updateArmState({ currentX: curX, currentY: curY, zDepth: lastDepth });

    return {
      success: true,
      message: `Executed ${input.taps.length} batch tap(s) in ${Date.now() - started}ms`,
      tapCount: input.taps.length,
      durationMs: Date.now() - started,
    };
  } catch (error) {
    updateArmState({ currentX: curX, currentY: curY, zDepth: lastDepth });
    const msg = error instanceof Error ? error.message : 'Unknown error';
    return {
      success: false,
      message: `arm-batch-tap failed: ${msg}`,
      tapCount: 0,
      durationMs: Date.now() - started,
    };
  }
}
