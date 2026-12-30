import {
  LOCAL_DERIVATION_SPECS,
  derivePolkadotSlip39Address,
  type LocalDerivationSpec,
} from './mnemonicDeriver';
import { Slip39, WORD_LIST, validateMnemonic as validateSlip39Core } from './slip39';

export { WORD_LIST as SLIP39_WORDLIST };

export interface Slip39Metadata {
  identifier: number;
  extendableBackupFlag: number;
  isExtendable: boolean;
  iterationExponent: number;
  pbkdf2Iterations: number;
  groupIndex: number;
  groupThreshold: number;
  groupCount: number;
  memberIndex: number;
  memberThreshold: number;
  configType: 'SLIP39 Basic' | 'SLIP39 Advanced';
  isOnekeyCompatible: boolean;
}

export interface Slip39AnalysisResult {
  valid: boolean;
  shareCount: number;
  wordCount: number;
  threshold: number;
  masterSecretHex?: string;
  metadata?: Slip39Metadata;
  errors: string[];
}

export function normalizeSlip39Share(share: string): string {
  return share.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function validateSlip39Share(share: string): boolean {
  const norm = normalizeSlip39Share(share);
  if (!norm) return false;
  return validateSlip39Core(norm);
}

/**
 * Parses SLIP39 header metadata from the first 4 words of a valid share.
 */
export function parseSlip39Metadata(share: string): Slip39Metadata {
  const words = normalizeSlip39Share(share).split(' ');
  if (words.length < 20) {
    throw new Error(`SLIP39 分片词数不足（当前 ${words.length} 词，最少需要 20 词）`);
  }
  const indices = words.map(w => {
    const idx = WORD_LIST.indexOf(w);
    if (idx === -1) {
      throw new Error(`包含非 SLIP39 词库单词：${w}`);
    }
    return idx;
  });

  // First 2 words (20 bits): identifier (15 bits) | extendableFlag (1 bit) | iterationExp (4 bits)
  const word01 = (indices[0] << 10) | indices[1];
  const identifier = word01 >> 5;
  const extendableBackupFlag = (word01 >> 4) & 1;
  const iterationExponent = word01 & 0x0f;

  // Next 2 words (20 bits): groupIndex (4) | groupThreshold-1 (4) | groupCount-1 (4) | memberIndex (4) | memberThreshold-1 (4)
  const word23 = (indices[2] << 10) | indices[3];
  const groupIndex = (word23 >> 16) & 0x0f;
  const groupThreshold = ((word23 >> 12) & 0x0f) + 1;
  const groupCount = ((word23 >> 8) & 0x0f) + 1;
  const memberIndex = (word23 >> 4) & 0x0f;
  const memberThreshold = (word23 & 0x0f) + 1;

  const isExtendable = extendableBackupFlag === 1;
  const configType = groupCount > 1 ? 'SLIP39 Advanced' : 'SLIP39 Basic';
  const isOnekeyCompatible = configType === 'SLIP39 Basic' && isExtendable;

  return {
    identifier,
    extendableBackupFlag,
    isExtendable,
    iterationExponent,
    pbkdf2Iterations: 10000 * 2 ** iterationExponent,
    groupIndex,
    groupThreshold,
    groupCount,
    memberIndex,
    memberThreshold,
    configType,
    isOnekeyCompatible,
  };
}

/**
 * Recovers the SLIP39 master secret (used directly as BIP32 / SLIP-0010 seed by OneKey hardware).
 */
export function slip39SharesToSeed(shares: string[], passphrase = ''): Uint8Array {
  const cleaned = shares.map(normalizeSlip39Share).filter(Boolean);
  if (cleaned.length === 0) {
    throw new Error('未提供有效的 SLIP39 分片助记词');
  }
  const secretBytes = Slip39.recoverSecret(cleaned, passphrase);
  return Uint8Array.from(secretBytes);
}

/**
 * Analyzes SLIP39 shares (format, RS1024 checksum, metadata, recovery threshold, OneKey compatibility).
 */
export function analyzeSlip39Shares(shares: string[], passphrase = ''): Slip39AnalysisResult {
  const cleaned = shares.map(normalizeSlip39Share).filter(Boolean);
  if (cleaned.length === 0) {
    return {
      valid: false,
      shareCount: 0,
      wordCount: 0,
      threshold: 0,
      errors: ['未提供任何 SLIP39 分片'],
    };
  }

  const errors: string[] = [];
  const wordCount = cleaned[0].split(' ').length;

  for (let i = 0; i < cleaned.length; i += 1) {
    if (!validateSlip39Share(cleaned[i])) {
      errors.push(`第 ${i + 1} 份 SLIP39 分片未通过 RS1024 校验`);
    }
  }

  let metadata: Slip39Metadata | undefined;
  try {
    metadata = parseSlip39Metadata(cleaned[0]);
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }

  let masterSecretHex: string | undefined;
  let recoveredThreshold = metadata?.memberThreshold ?? 0;
  try {
    const seed = slip39SharesToSeed(cleaned, passphrase);
    masterSecretHex = Buffer.from(seed).toString('hex');
    if (metadata) {
      recoveredThreshold = metadata.memberThreshold;
    }
  } catch (err) {
    errors.push(`无法恢复 Master Secret：${err instanceof Error ? err.message : String(err)}`);
  }

  return {
    valid: errors.length === 0 && Boolean(masterSecretHex),
    shareCount: cleaned.length,
    wordCount,
    threshold: recoveredThreshold,
    masterSecretHex,
    metadata,
    errors,
  };
}

/**
 * Generates re-split backup SLIP39 shares from recovered master secret (for A = B = C validation,
 * identical to expo-example SLIP39AddressValidation).
 */
export function generateBackupSlip39Shares(
  originalShares: string[],
  passphrase: string,
  shareCount: number,
  threshold: number
): string[] {
  const masterSecret = slip39SharesToSeed(originalShares, passphrase);
  const slip = Slip39.fromArray(Array.from(masterSecret), {
    passphrase: '',
    threshold: 1,
    groups: [[threshold, shareCount, 'Backup Group']],
    iterationExponent: 1,
    extendableBackupFlag: 1,
    title: 'SLIP39 Backup',
  });
  return slip.root ? slip.root.mnemonics : [];
}

/**
 * Multi-chain derivation specs for SLIP39 master secret (identical to BIP39 except Polkadot uses
 * direct SLIP-0010 Ed25519 derivation instead of Ledger Ed25519-BIP32).
 */
export const SLIP39_DERIVATION_SPECS: LocalDerivationSpec[] = LOCAL_DERIVATION_SPECS.map(spec => {
  if (spec.method === 'polkadotGetAddress') {
    return {
      ...spec,
      label: 'Polkadot (SLIP39 SS58:0)',
      derive: (seed: Uint8Array, path: string) => derivePolkadotSlip39Address(seed, path, 0),
    };
  }
  return spec;
});
