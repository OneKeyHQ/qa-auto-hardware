import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [sdkDir, projectRoot] = process.argv.slice(2);
if (!sdkDir || !projectRoot) {
  console.error('Usage: tsx extract-from-sdk.ts <sdkDir> <projectRoot>');
  process.exit(1);
}

const testToolsDir = path.join(
  sdkDir,
  'packages',
  'connect-examples',
  'expo-example',
  'src',
  'testTools'
);
const outDir = path.join(projectRoot, 'datasets');
fs.mkdirSync(outDir, { recursive: true });

async function importTs(relPath: string) {
  const fullPath = path.join(testToolsDir, relPath);
  const url = pathToFileURL(fullPath).href;
  return import(url);
}

function writeJson(fileName: string, data: unknown) {
  const fullPath = path.join(outDir, fileName);
  fs.writeFileSync(fullPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  return fullPath;
}

async function main() {
  const sdkPkgPath = path.join(sdkDir, 'packages', 'hd-cli', 'package.json');
  const cliVersion = fs.existsSync(sdkPkgPath)
    ? JSON.parse(fs.readFileSync(sdkPkgPath, 'utf8')).version
    : 'unknown';

  // 1. Address datasets (BIP39 9x4 = 36 datasets, batch format)
  const addressDataMod = await importTs('addressTest/data/index.ts');
  const addressBatchCases = (addressDataMod.batchTestCases || []).map((tc: any) => ({
    id: tc.id,
    name: tc.name,
    description: tc.description || '',
    passphrase: tc.extra?.passphrase,
    passphraseState: tc.extra?.passphraseState || '',
    entries: (tc.data || []).map((entry: any) => ({
      method: entry.method,
      name: entry.name || entry.title || entry.method,
      bundle: entry.params?.bundle || [],
      expectedByPath: entry.result || {},
    })),
  }));
  writeJson('address-datasets.json', addressBatchCases);

  // 1B. Variant Address datasets (BIP39 9x4 = 36 datasets, batch format — multi-account/change/index)
  const addressVariantMod = await importTs('addressTest/dataVariant/index.ts');
  const addressVariantCases = (addressVariantMod.batchTestCases || []).map((tc: any) => ({
    id: tc.id,
    name: tc.name,
    description: tc.description || '',
    passphrase: tc.extra?.passphrase,
    passphraseState: tc.extra?.passphraseState || '',
    entries: (tc.data || []).map((entry: any) => ({
      method: entry.method,
      name: entry.name || entry.title || entry.method,
      bundle: entry.params?.bundle || [],
      expectedByPath: entry.result || {},
    })),
  }));
  writeJson('address-variant-datasets.json', addressVariantCases);

  // 2. Pubkey datasets (BIP39 9x4 = 36 datasets, batch format)
  const pubkeyDataMod = await importTs('pubkeyTest/data/index.ts');
  const pubkeyBatchCases = (pubkeyDataMod.batchTestCases || []).map((tc: any) => ({
    id: tc.id,
    name: tc.name,
    description: tc.description || '',
    passphrase: tc.extra?.passphrase,
    passphraseState: tc.extra?.passphraseState || '',
    entries: (tc.data || []).map((entry: any) => ({
      method: entry.method,
      name: entry.name || entry.title || entry.method,
      bundle: entry.params?.bundle || [],
      expectedByPath: entry.result || {},
    })),
  }));
  writeJson('pubkey-datasets.json', pubkeyBatchCases);

  // 2B. Variant Pubkey datasets (pubkeyTest/dataVariant)
  const pubkeyVariantMod = await importTs('pubkeyTest/dataVariant/index.ts');
  const pubkeyVariantCases = (pubkeyVariantMod.batchTestCases || []).map((tc: any) => ({
    id: tc.id,
    name: tc.name,
    description: tc.description || '',
    passphrase: tc.extra?.passphrase,
    passphraseState: tc.extra?.passphraseState || '',
    entries: (tc.data || []).map((entry: any) => ({
      method: entry.method,
      name: entry.name || entry.title || entry.method,
      bundle: entry.params?.bundle || [],
      expectedByPath: entry.result || {},
    })),
  }));
  writeJson('pubkey-variant-datasets.json', pubkeyVariantCases);

  // 3. Chain method datasets (BTC, ETH, ADA, SOL, DOT)
  const chainMod = await importTs('chainMethodTest/data/index.ts');
  const chainMethods = (chainMod.chainTestData || []).map((chain: any) => ({
    name: chain.name,
    symbol: chain.symbol,
    methods: (chain.data || []).map((entry: any) => ({
      method: entry.method,
      description: entry.description || '',
      confirmCount: entry.confirmCount,
      noSlide: entry.noSlide,
      presupposes: (entry.presupposes || []).map((p: any) => ({
        title: p.title,
        value: p.value,
      })),
    })),
  }));
  writeJson('chain-methods.json', chainMethods);

  // 4. Security check / Blind signature datasets
  const secDataMod = await importTs('securityCheckTest/blindSignature/data.ts');
  const secBaseMod = await importTs('securityCheckTest/blindSignature/baseParams.ts');
  const secCases = (secDataMod.default || []).map((entry: any) => ({
    method: entry.method,
    confirmCount: entry.confirmCount,
    noSlide: entry.noSlide,
    expected: entry.expected,
    baseParams: secBaseMod.baseParams?.[entry.method] || null,
    extraParams: entry.params || null,
  }));
  writeJson('security-check.json', {
    coinTypeMark: secBaseMod.COINTYPE_MARK || '$$COINTYPE$$',
    cases: secCases,
  });

  // 5. SLIP39 datasets (address + pubkey)
  const slip39AddrMod = await importTs('slip39Test/addressData/index.ts');
  const slip39PubMod = await importTs('slip39Test/pubKeyData/index.ts');
  const slip39Data = {
    addressDatasets: (slip39AddrMod.batchAddressTests || []).map((tc: any) => ({
      id: tc.id,
      name: tc.name,
      description: tc.description || '',
      passphrase: tc.passphrase,
      passphraseState: tc.passphraseState || '',
      data: tc.data || [],
    })),
    pubkeyDatasets: (slip39PubMod.allPubkeyTestCases || []).map((tc: any) => ({
      id: tc.id,
      name: tc.name,
      description: tc.description || '',
      passphrase: tc.passphrase,
      passphraseState: tc.passphraseState || '',
      data: tc.data || [],
    })),
  };
  writeJson('slip39-datasets.json', slip39Data);

  const manifest = {
    syncedAt: new Date().toISOString(),
    sourceSdkDir: sdkDir,
    cliVersion,
    counts: {
      addressDatasets: addressBatchCases.length,
      addressVariantDatasets: addressVariantCases.length,
      pubkeyDatasets: pubkeyBatchCases.length,
      pubkeyVariantDatasets: pubkeyVariantCases.length,
      chainMethodGroups: chainMethods.length,
      chainMethodCases: chainMethods.reduce(
        (sum: number, g: any) =>
          sum + g.methods.reduce((s: number, m: any) => s + m.presupposes.length, 0),
        0
      ),
      securityCheckMethods: secCases.length,
      slip39AddressDatasets: slip39Data.addressDatasets.length,
      slip39PubkeyDatasets: slip39Data.pubkeyDatasets.length,
    },
  };
  writeJson('manifest.json', manifest);

  console.log('[sync-datasets] Done! Summary:');
  console.log(JSON.stringify(manifest.counts, null, 2));
}

main().catch(err => {
  console.error('[sync-datasets] Failed:', err);
  process.exit(1);
});
