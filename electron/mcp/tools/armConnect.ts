/**
 * MCP Tool: arm-connect
 * Connects to the mechanical arm controller via COM port.
 * Includes automatic stale-handle recovery across app restarts/hot-reloads.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { z } from 'zod';
import {
  getArmState,
  updateArmState,
  buildArmApiUrl,
  parseServerResponse,
  parseResourceHandle,
  delay,
  ARM_CONFIG,
} from '../state';

/** Input schema for arm-connect tool */
export const armConnectSchema = z.object({
  serverIP: z
    .string()
    .optional()
    .describe('Server IP address (default: 192.168.6.132)'),
  comPort: z
    .string()
    .optional()
    .describe('COM port (default: COM5)'),
});

export type ArmConnectInput = z.infer<typeof armConnectSchema>;

/** Output type for arm-connect tool */
export interface ArmConnectOutput {
  success: boolean;
  message: string;
  handle?: number;
}

function getHandleCachePath(comPort: string): string {
  const safePort = comPort.replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(os.tmpdir(), `qa-auto-hw-arm-handle-${safePort}.json`);
}

function loadCachedHandle(serverIP: string, comPort: string): number {
  try {
    const raw = fs.readFileSync(getHandleCachePath(comPort), 'utf-8');
    const parsed = JSON.parse(raw) as { serverIP?: string; handle?: number };
    if (parsed.serverIP === serverIP && typeof parsed.handle === 'number' && parsed.handle > 0) {
      return parsed.handle;
    }
  } catch {
    // ignore missing or corrupt cache
  }
  return 0;
}

function saveCachedHandle(serverIP: string, comPort: string, handle: number): void {
  try {
    fs.writeFileSync(
      getHandleCachePath(comPort),
      JSON.stringify({ serverIP, comPort, handle, updatedAt: new Date().toISOString() }),
      'utf-8'
    );
  } catch {
    // non-fatal
  }
}

function clearCachedHandle(comPort: string): void {
  try {
    fs.unlinkSync(getHandleCachePath(comPort));
  } catch {
    // ignore
  }
}

/**
 * Executes the arm-connect tool.
 * Sends HTTP request to arm controller to open COM port.
 */
export async function executeArmConnect(
  input: ArmConnectInput,
  httpRequest: (url: string) => Promise<string>
): Promise<ArmConnectOutput> {
  const state = getArmState();

  if (state.isConnected) {
    // Already connected (either via MCP or UI) - return success
    return {
      success: true,
      message: `Already connected to arm controller on ${state.comPort}. Handle: ${state.resourceHandle}`,
      handle: state.resourceHandle,
    };
  }

  const serverIP = input.serverIP || ARM_CONFIG.defaultServerIP;
  const comPort = input.comPort || ARM_CONFIG.defaultComPort;

  updateArmState({ serverIP, comPort });

  try {
    const openUrl = buildArmApiUrl({
      duankou: comPort,
      hco: 0,
      daima: '0',
    });

    let response = await httpRequest(openUrl);
    let resourceHandle = parseResourceHandle(response);

    // If port is occupied (handle === 0), try releasing the last persisted handle and reconnecting once.
    if (resourceHandle <= 0) {
      const staleHandle = loadCachedHandle(serverIP, comPort);
      if (staleHandle > 0) {
        console.log(`[arm-connect] Port ${comPort} busy; releasing stale handle ${staleHandle} and retrying...`);
        try {
          const closeUrl = buildArmApiUrl({
            duankou: '0',
            hco: staleHandle,
            daima: '0',
          });
          await httpRequest(closeUrl);
        } catch {
          // ignore close failure and still attempt reopen
        }
        await delay(500);
        response = await httpRequest(openUrl);
        resourceHandle = parseResourceHandle(response);
        if (resourceHandle <= 0) {
          clearCachedHandle(comPort);
        }
      }
    }

    if (resourceHandle > 0) {
      saveCachedHandle(serverIP, comPort, resourceHandle);
      // Wait for device to be ready
      await delay(ARM_CONFIG.deviceReadyDelay);

      updateArmState({
        isConnected: true,
        resourceHandle,
        currentX: 0,
        currentY: 0,
      });

      return {
        success: true,
        message: `Connected to arm controller on ${comPort}. Handle: ${resourceHandle}`,
        handle: resourceHandle,
      };
    } else {
      const cleanResponse = parseServerResponse(response);
      return {
        success: false,
        message: cleanResponse
          ? `Failed to open port ${comPort}. Controller response: ${cleanResponse}`
          : `Failed to open port ${comPort}. Check if port is occupied or device is connected.`,
      };
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    return {
      success: false,
      message: `Connection failed: ${errorMessage}`,
    };
  }
}
