import fs from 'node:fs';
import path from 'node:path';

export interface AddressDatasetEntry {
  method: string;
  name: string;
  bundle: Array<Record<string, unknown>>;
  expectedByPath: Record<string, { address: string }>;
}

export interface AddressDataset {
  id: string;
  name: string;
  description: string;
  passphrase?: string;
  passphraseState: string;
  entries: AddressDatasetEntry[];
}

export interface PubkeyDatasetEntry {
  method: string;
  name: string;
  bundle: Array<Record<string, unknown>>;
  expectedByPath: Record<string, Record<string, any>>;
}

export interface PubkeyDataset {
  id: string;
  name: string;
  description: string;
  passphrase?: string;
  passphraseState: string;
  entries: PubkeyDatasetEntry[];
}

export interface ChainMethodPresuppose {
  title: string;
  value: Record<string, any>;
}

export interface ChainMethodItem {
  method: string;
  description: string;
  confirmCount?: number;
  noSlide?: boolean;
  presupposes: ChainMethodPresuppose[];
}

export interface ChainMethodGroup {
  name: string;
  symbol: string;
  methods: ChainMethodItem[];
}

export interface SecurityCheckCase {
  method: string;
  confirmCount?: number;
  noSlide?: boolean;
  expected: Record<string, boolean>;
  baseParams: Record<string, any> | null;
  extraParams: Record<string, any> | null;
}

export interface SecurityCheckDataset {
  coinTypeMark: string;
  cases: SecurityCheckCase[];
}

export interface Slip39DatasetItem {
  id: string;
  name: string;
  description: string;
  passphrase?: string;
  passphraseState?: string;
  data: Array<Record<string, any>>;
}

export interface Slip39Datasets {
  addressDatasets: Slip39DatasetItem[];
  pubkeyDatasets: Slip39DatasetItem[];
}

export interface DatasetManifest {
  syncedAt: string;
  sourceSdkDir: string;
  cliVersion: string;
  counts: Record<string, number>;
}

const DATASETS_DIR = path.resolve(__dirname, '../../datasets');

function loadJsonFile<T>(fileName: string): T {
  const fullPath = path.join(DATASETS_DIR, fileName);
  if (!fs.existsSync(fullPath)) {
    throw new Error(
      `Dataset file not found: ${fullPath}. Run "yarn sync-datasets --sdk-dir <path-to-hardware-js-sdk>" first.`
    );
  }
  return JSON.parse(fs.readFileSync(fullPath, 'utf8')) as T;
}

export function loadManifest(): DatasetManifest | null {
  const fullPath = path.join(DATASETS_DIR, 'manifest.json');
  if (!fs.existsSync(fullPath)) return null;
  return JSON.parse(fs.readFileSync(fullPath, 'utf8')) as DatasetManifest;
}

export function loadAddressDatasets(): AddressDataset[] {
  return loadJsonFile<AddressDataset[]>('address-datasets.json');
}

export function loadAddressVariantDatasets(): AddressDataset[] {
  return loadJsonFile<AddressDataset[]>('address-variant-datasets.json');
}

export function loadPubkeyDatasets(): PubkeyDataset[] {
  return loadJsonFile<PubkeyDataset[]>('pubkey-datasets.json');
}

export function loadPubkeyVariantDatasets(): PubkeyDataset[] {
  return loadJsonFile<PubkeyDataset[]>('pubkey-variant-datasets.json');
}

export function loadChainMethodGroups(): ChainMethodGroup[] {
  return loadJsonFile<ChainMethodGroup[]>('chain-methods.json');
}

export function loadSecurityCheckDataset(): SecurityCheckDataset {
  return loadJsonFile<SecurityCheckDataset>('security-check.json');
}

export function loadSlip39Datasets(): Slip39Datasets {
  return loadJsonFile<Slip39Datasets>('slip39-datasets.json');
}

export function resolveMnemonicFromConfig(opts: {
  mnemonic?: string;
  mnemonicKey?: string;
  mnemonicsFile?: string;
}): string | undefined {
  if (opts.mnemonic && opts.mnemonic.trim()) {
    return opts.mnemonic.trim();
  }
  if (!opts.mnemonicKey) return undefined;

  const candidateFiles = [
    opts.mnemonicsFile,
    path.resolve(process.cwd(), 'mnemonics.local.json'),
    path.resolve(__dirname, '../../../mnemonics.local.json'),
  ].filter((p): p is string => Boolean(p));

  for (const filePath of candidateFiles) {
    if (!fs.existsSync(filePath)) continue;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, any>;
    const found =
      raw?.bip39?.[opts.mnemonicKey] ??
      raw?.slip39?.[opts.mnemonicKey] ??
      raw?.[opts.mnemonicKey];
    if (typeof found === 'string' && found.trim()) {
      return found.trim();
    }
  }
  throw new Error(
    `Mnemonic key "${opts.mnemonicKey}" not found in mnemonics file(s): ${candidateFiles.join(', ')}`
  );
}

export function resolveSlip39SharesFromConfig(opts: {
  slip39Shares?: string[];
  slip39Keys?: string[];
  mnemonicsFile?: string;
}): string[] {
  const direct = (opts.slip39Shares || []).map(s => s.trim()).filter(Boolean);
  if (direct.length > 0) {
    return direct;
  }

  const keys = (opts.slip39Keys || []).map(k => k.trim()).filter(Boolean);
  if (keys.length === 0) return [];

  const candidateFiles = [
    opts.mnemonicsFile,
    path.resolve(process.cwd(), 'mnemonics.local.json'),
    path.resolve(__dirname, '../../../mnemonics.local.json'),
  ].filter((p): p is string => Boolean(p));

  const resolved: string[] = [];
  for (const key of keys) {
    let foundVal: string | undefined;
    for (const filePath of candidateFiles) {
      if (!fs.existsSync(filePath)) continue;
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, any>;
      const val = raw?.slip39?.[key] ?? raw?.[key];
      if (typeof val === 'string' && val.trim()) {
        foundVal = val.trim();
        break;
      }
    }
    if (!foundVal) {
      throw new Error(
        `SLIP39 助记词键 "${key}" 未在配置文件中找到：${candidateFiles.join(', ')}`
      );
    }
    resolved.push(foundVal);
  }
  return resolved;
}
