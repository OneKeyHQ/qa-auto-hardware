import { addressBatchSuite, addressSmokeSuite } from './addressDatasetSuite';
import { addressVariantSuite } from './addressVariantSuite';
import { apiVerifySuite } from './apiVerifySuite';
import { attachToPinSuite } from './attachToPinSuite';
import { chainMethodsSuite } from './chainMethodsSuite';
import { createSlip39VerifySuite } from './createSlip39VerifySuite';
import { createWalletVerifySuite } from './createWalletVerifySuite';
import { deviceInfoSuite } from './deviceInfoSuite';
import { functionalStressSuite } from './functionalStressSuite';
import { functionalSuite } from './functionalSuite';
import { importSlip39VerifySuite } from './importSlip39VerifySuite';
import { importWalletVerifySuite } from './importWalletVerifySuite';
import { mnemonicAddressSuite } from './mnemonicAddressSuite';
import { hiddenWalletSessionSuite } from './passphraseSessionSuite';
import { hiddenWalletSpecialSuite } from './passphraseSpecialSuite';
import { hiddenWalletSuite } from './passphraseSuite';
import { hiddenWalletVariantsSuite } from './passphraseVariantsSuite';
import { pubkeySuite } from './pubkeySuite';
import { pubkeyVariantSuite } from './pubkeyVariantSuite';
import { receiveAddressVerifySuite } from './receiveAddressVerifySuite';
import { securityCheckSuite } from './securityCheckSuite';
import { securityKeySuite } from './securityKeySuite';
import { slip39AddressSuite } from './slip39AddressSuite';
import { slip39CheckBackupSuite } from './slip39CheckBackupSuite';
import { slip39CreateBackupSuite } from './slip39CreateBackupSuite';
import { slip39Suite } from './slip39Suite';

import type { TestSuiteDefinition } from '../types';

export const ALL_SUITES: TestSuiteDefinition[] = [
  deviceInfoSuite,
  createWalletVerifySuite,
  importWalletVerifySuite,
  createSlip39VerifySuite,
  importSlip39VerifySuite,
  apiVerifySuite,
  addressSmokeSuite,
  mnemonicAddressSuite,
  slip39AddressSuite,
  addressBatchSuite,
  addressVariantSuite,
  pubkeySuite,
  pubkeyVariantSuite,
  receiveAddressVerifySuite,
  chainMethodsSuite,
  securityCheckSuite,
  securityKeySuite,
  hiddenWalletSuite,
  hiddenWalletVariantsSuite,
  hiddenWalletSpecialSuite,
  hiddenWalletSessionSuite,
  attachToPinSuite,
  slip39Suite,
  slip39CheckBackupSuite,
  slip39CreateBackupSuite,
  functionalSuite,
  functionalStressSuite,
];

export const SUITE_MAP: Record<string, TestSuiteDefinition> = Object.fromEntries(
  ALL_SUITES.map(suite => [suite.id, suite])
);

export const SUITE_PRESETS: Record<string, string[]> = {
  smoke: ['device-info', 'address-smoke', 'pubkey'],
  readonly: ['device-info', 'address-smoke', 'pubkey', 'chain-methods', 'passphrase', 'functional'],
  'mnemonic-full': ['device-info', 'mnemonic-address', 'address-smoke', 'pubkey'],
  all: ALL_SUITES.filter(
    s =>
      s.id !== 'create-wallet-verify' &&
      s.id !== 'import-wallet-verify' &&
      s.id !== 'create-slip39-verify' &&
      s.id !== 'import-slip39-verify' &&
      s.id !== 'slip39-check-backup' &&
      s.id !== 'slip39-create-backup' &&
      s.id !== 'api-verify' &&
      s.id !== 'security-key'
  ).map(s => s.id),
};

export function resolveSelectedSuites(requested: string[]): TestSuiteDefinition[] {
  const expandedIds: string[] = [];
  for (const raw of requested) {
    const token = raw.trim().toLowerCase();
    if (!token) continue;
    if (SUITE_PRESETS[token]) {
      for (const id of SUITE_PRESETS[token]) {
        if (!expandedIds.includes(id)) expandedIds.push(id);
      }
      continue;
    }
    if (!SUITE_MAP[token]) {
      const valid = [...Object.keys(SUITE_MAP), ...Object.keys(SUITE_PRESETS)].join(', ');
      throw new Error(`Unknown suite or preset "${raw}". Valid options: ${valid}`);
    }
    if (!expandedIds.includes(token)) {
      expandedIds.push(token);
    }
  }
  return expandedIds.map(id => SUITE_MAP[id]);
}
