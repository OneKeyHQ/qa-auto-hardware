import { ed25519 } from '@noble/curves/ed25519';
import { secp256k1 } from '@noble/curves/secp256k1';
import { blake2b } from '@noble/hashes/blake2b';
import { hmac } from '@noble/hashes/hmac';
import { ripemd160 } from '@noble/hashes/ripemd160';
import { sha256 } from '@noble/hashes/sha256';
import { sha3_256, keccak_256 } from '@noble/hashes/sha3';
import { sha512, sha512_256 } from '@noble/hashes/sha512';
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils';
import { base32, base58, base58xrp, base64url, bech32, bech32m, createBase58check } from '@scure/base';
import { HDKey } from '@scure/bip32';
import { mnemonicToSeedSync } from '@scure/bip39';

const base58checkSha256 = createBase58check(sha256);

function normalizeMnemonic(mnemonic: string): string {
  return mnemonic.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function mnemonicToSeed(mnemonic: string, passphrase = ''): Uint8Array {
  return mnemonicToSeedSync(normalizeMnemonic(mnemonic), passphrase);
}

/**
 * SLIP-0010 hardened Ed25519 key derivation (identical to micro-ed25519-hdkey / OneKey firmware).
 */
function deriveEd25519Slip10(seed: Uint8Array, path: string): { privateKey: Uint8Array; publicKey: Uint8Array } {
  let I = hmac(sha512, utf8ToBytes('ed25519 seed'), seed);
  let key = I.slice(0, 32);
  let chainCode = I.slice(32);

  const segments = path
    .replace(/^m\/?/, '')
    .split('/')
    .filter(Boolean);

  for (const seg of segments) {
    const hardened = seg.endsWith("'") || seg.endsWith('h') || seg.endsWith('H');
    const idx = parseInt(hardened ? seg.slice(0, -1) : seg, 10);
    if (!Number.isInteger(idx) || idx < 0) {
      throw new Error(`Invalid Ed25519 path segment: ${seg}`);
    }
    const index = (idx + 0x80000000) >>> 0;
    const data = new Uint8Array(1 + 32 + 4);
    data[0] = 0x00;
    data.set(key, 1);
    const view = new DataView(data.buffer);
    view.setUint32(33, index, false);

    I = hmac(sha512, chainCode, data);
    key = I.slice(0, 32);
    chainCode = I.slice(32);
  }

  const publicKey = ed25519.getPublicKey(key);
  return { privateKey: key, publicKey };
}

function deriveSecp256k1(seed: Uint8Array, path: string): { privateKey: Uint8Array; publicKey: Uint8Array } {
  const master = HDKey.fromMasterSeed(seed);
  const child = master.derive(path);
  if (!child.privateKey || !child.publicKey) {
    throw new Error(`Failed to derive secp256k1 key at ${path}`);
  }
  return { privateKey: child.privateKey, publicKey: child.publicKey };
}

function hash160(data: Uint8Array): Uint8Array {
  return ripemd160(sha256(data));
}

function toEip55Checksum(addrNoPrefix: string): string {
  const lower = addrNoPrefix.toLowerCase();
  const hash = bytesToHex(keccak_256(utf8ToBytes(lower)));
  let out = '0x';
  for (let i = 0; i < lower.length; i += 1) {
    out += parseInt(hash[i], 16) >= 8 ? lower[i].toUpperCase() : lower[i];
  }
  return out;
}

function crc16Xmodem(data: Uint8Array): number {
  let crc = 0;
  for (let i = 0; i < data.length; i += 1) {
    crc ^= data[i] << 8;
    for (let bit = 0; bit < 8; bit += 1) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc;
}

function taggedHash(tag: string, msg: Uint8Array): Uint8Array {
  const tagHash = sha256(utf8ToBytes(tag));
  return sha256(concatBytes(tagHash, tagHash, msg));
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  return BigInt(`0x${bytesToHex(bytes)}`);
}

// ============================================================
// Per-chain offline deterministic address derivations
// ============================================================

export function deriveEvmAddress(seed: Uint8Array, path: string): string {
  const { privateKey } = deriveSecp256k1(seed, path);
  const uncompressed = secp256k1.getPublicKey(privateKey, false);
  const hash = bytesToHex(keccak_256(uncompressed.slice(1)));
  return toEip55Checksum(hash.slice(-40));
}

export function deriveBtcAddress(seed: Uint8Array, path: string): string {
  const { publicKey } = deriveSecp256k1(seed, path);
  const purpose = path.split('/')[1];

  if (purpose === "44'") {
    // P2PKH Legacy
    return base58checkSha256.encode(concatBytes(new Uint8Array([0x00]), hash160(publicKey)));
  }

  if (purpose === "49'") {
    // P2SH-P2WPKH Nested SegWit: redeemScript = OP_0 PUSH20 <hash160(pubkey)>
    const witnessProg = hash160(publicKey);
    const redeemScript = concatBytes(new Uint8Array([0x00, 0x14]), witnessProg);
    return base58checkSha256.encode(concatBytes(new Uint8Array([0x05]), hash160(redeemScript)));
  }

  if (purpose === "84'") {
    // P2WPKH Native SegWit (bech32 witness v0)
    const words = bech32.toWords(hash160(publicKey));
    return bech32.encode('bc', [0, ...words]);
  }

  if (purpose === "86'") {
    // P2TR Taproot (BIP-341 tweaked x-only pubkey, bech32m witness v1)
    const P = secp256k1.ProjectivePoint.fromHex(publicKey);
    // lift_x: ensure even Y
    const evenP = P.y % 2n === 0n ? P : P.negate();
    const xOnly = evenP.toRawBytes(true).slice(1);
    const tweak = bytesToBigInt(taggedHash('TapTweak', xOnly));
    const Q = evenP.add(secp256k1.ProjectivePoint.BASE.multiply(tweak));
    const qXOnly = Q.toRawBytes(true).slice(1);
    const words = bech32m.toWords(qXOnly);
    return bech32m.encode('bc', [1, ...words]);
  }

  throw new Error(`Unsupported BTC derivation purpose in path: ${path}`);
}

export function deriveSolAddress(seed: Uint8Array, path: string): string {
  const { publicKey } = deriveEd25519Slip10(seed, path);
  return base58.encode(publicKey);
}

export function deriveSuiAddress(seed: Uint8Array, path: string): string {
  const { publicKey } = deriveEd25519Slip10(seed, path);
  const flagged = concatBytes(new Uint8Array([0x00]), publicKey);
  return `0x${bytesToHex(blake2b(flagged, { dkLen: 32 }))}`;
}

export function deriveAptosAddress(seed: Uint8Array, path: string): string {
  const { publicKey } = deriveEd25519Slip10(seed, path);
  const flagged = concatBytes(publicKey, new Uint8Array([0x00]));
  return `0x${bytesToHex(sha3_256(flagged))}`;
}

export function deriveTronAddress(seed: Uint8Array, path: string): string {
  const { privateKey } = deriveSecp256k1(seed, path);
  const uncompressed = secp256k1.getPublicKey(privateKey, false);
  const addr20 = keccak_256(uncompressed.slice(1)).slice(-20);
  return base58checkSha256.encode(concatBytes(new Uint8Array([0x41]), addr20));
}

export function deriveCosmosAddress(seed: Uint8Array, path: string, hrp = 'cosmos'): string {
  const { publicKey } = deriveSecp256k1(seed, path);
  return bech32.encode(hrp, bech32.toWords(hash160(publicKey)));
}

export function deriveNearAddress(seed: Uint8Array, path: string): string {
  const { publicKey } = deriveEd25519Slip10(seed, path);
  return bytesToHex(publicKey);
}

export function deriveXrpAddress(seed: Uint8Array, path: string): string {
  const { publicKey } = deriveSecp256k1(seed, path);
  const payload = concatBytes(new Uint8Array([0x00]), hash160(publicKey));
  const checksum = sha256(sha256(payload)).slice(0, 4);
  return base58xrp.encode(concatBytes(payload, checksum));
}

export function deriveAlgoAddress(seed: Uint8Array, path: string): string {
  const { publicKey } = deriveEd25519Slip10(seed, path);
  const checksum = sha512_256(publicKey).slice(28, 32);
  return base32.encode(concatBytes(publicKey, checksum)).slice(0, 58);
}

function leToBigInt(bytes: Uint8Array): bigint {
  let result = 0n;
  for (let i = bytes.length - 1; i >= 0; i -= 1) {
    result = (result << 8n) | BigInt(bytes[i]);
  }
  return result;
}

function bigIntToLe(value: bigint, length: number): Uint8Array {
  const out = new Uint8Array(length);
  let x = value;
  for (let i = 0; i < length; i += 1) {
    out[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return out;
}

/**
 * Khovratovich BIP32-Ed25519 hardened derivation shared by Ledger (BIP39) and SLIP-0023 (SLIP39) Polkadot keys.
 */
function deriveKhovratovichHardened(rootXprv: Uint8Array, path: string): Uint8Array {
  let xprv = rootXprv;
  const segments = path
    .replace(/^m\/?/, '')
    .split('/')
    .filter(Boolean);

  for (const seg of segments) {
    const idx = parseInt(seg.replace(/['hH]$/, ''), 10);
    if (!Number.isInteger(idx) || idx < 0) {
      throw new Error(`Invalid Polkadot path segment: ${seg}`);
    }
    const index = (idx + 0x80000000) >>> 0;
    const kl = xprv.subarray(0, 32);
    const kr = xprv.subarray(32, 64);
    const cc = xprv.subarray(64, 96);
    const data = concatBytes(new Uint8Array([0]), kl, kr, bigIntToLe(BigInt(index), 4));
    const z = hmac(sha512, cc, data);
    data[0] = 0x01;
    const newKl = bigIntToLe(leToBigInt(kl) + leToBigInt(z.subarray(0, 28)) * 8n, 32);
    const newKr = bigIntToLe(leToBigInt(kr) + leToBigInt(z.subarray(32, 64)), 32);
    const newCc = hmac(sha512, cc, data).subarray(32, 64);
    xprv = concatBytes(newKl, newKr, newCc);
  }

  return ed25519.getPublicKey(xprv.subarray(0, 32));
}

/**
 * Ledger Ed25519-BIP32 (Khovratovich) derivation used by OneKey BIP39 Polkadot accounts.
 * Matches @polkadot/util-crypto ledgerMaster + ledgerDerivePrivate + ed25519PairFromSeed.
 */
function derivePolkadotLedgerEd25519(seed: Uint8Array, path: string): Uint8Array {
  const label = utf8ToBytes('ed25519 seed');
  const chainCode = hmac(sha256, label, concatBytes(new Uint8Array([1]), seed));
  let priv: Uint8Array | undefined;
  while (!priv || (priv[31] & 0x20) !== 0) {
    priv = hmac(sha512, label, priv ?? seed);
  }
  priv[0] &= 0xf8;
  priv[31] &= 0x7f;
  priv[31] |= 0x40;
  return deriveKhovratovichHardened(concatBytes(priv, chainCode), path);
}

function encodeSs58Address(publicKey: Uint8Array, prefix = 0): string {
  const prefixBytes =
    prefix < 64
      ? new Uint8Array([prefix])
      : new Uint8Array([
          ((prefix & 0b00000000_11111100) >> 2) | 0b01000000,
          (prefix >> 8) | ((prefix & 0b00000000_00000011) << 6),
        ]);
  const payload = concatBytes(prefixBytes, publicKey);
  const checksum = blake2b(concatBytes(utf8ToBytes('SS58PRE'), payload), { dkLen: 64 }).slice(0, 2);
  return base58.encode(concatBytes(payload, checksum));
}

export function derivePolkadotAddress(seed: Uint8Array, path: string, prefix = 0): string {
  const publicKey = derivePolkadotLedgerEd25519(seed, path);
  return encodeSs58Address(publicKey, prefix);
}

/**
 * SLIP39 Polkadot address derivation: SLIP-0023 root ("ed25519 cardano seed" -> sha512(I[:32]) clamped + I[32:])
 * followed by Khovratovich hardened child derivation and ed25519 public key (verified 5/5 against live OneKey Neo).
 */
export function derivePolkadotSlip39Address(seed: Uint8Array, path: string, prefix = 0): string {
  const I = hmac(sha512, utf8ToBytes('ed25519 cardano seed'), seed);
  const ext = sha512(I.subarray(0, 32));
  ext[0] &= 0xf8;
  ext[31] = (ext[31] & 0x1f) | 0x40;
  const publicKey = deriveKhovratovichHardened(concatBytes(ext, I.subarray(32, 64)), path);
  return encodeSs58Address(publicKey, prefix);
}

export function deriveStellarAddress(seed: Uint8Array, path: string): string {
  const { publicKey } = deriveEd25519Slip10(seed, path);
  const payload = concatBytes(new Uint8Array([6 << 3]), publicKey); // 0x30 ('G')
  const crc = crc16Xmodem(payload);
  const checksum = new Uint8Array([crc & 0xff, (crc >> 8) & 0xff]);
  return base32.encode(concatBytes(payload, checksum));
}

export function deriveStarcoinAddress(seed: Uint8Array, path: string): string {
  const { publicKey } = deriveEd25519Slip10(seed, path);
  const authKey = sha3_256(concatBytes(publicKey, new Uint8Array([0x00])));
  return `0x${bytesToHex(authKey.slice(-16))}`;
}

/**
 * TON Wallet v4R2 (workchain 0, walletId 698983191, non-bounceable mainnet UQ...)
 * Computed directly from TVM cell representation hash without requiring tonweb!
 */
const TON_V4R2_CODE_HASH = hexToBytes(
  'feb5ff6820e2ff0d9483e7e0d62c817d846789fb4ae580c878866d959dabd5c0'
);

export function deriveTonV4R2Address(
  seed: Uint8Array,
  path: string,
  opts: { workchain?: number; walletId?: number; bounceable?: boolean; testnet?: boolean } = {}
): string {
  const { publicKey } = deriveEd25519Slip10(seed, path);
  const workchain = opts.workchain ?? 0;
  const walletId = opts.walletId ?? 698983191 + workchain;
  const bounceable = opts.bounceable ?? false;
  const testnet = opts.testnet ?? false;

  // Data cell: seqno(32b=0) | subwallet_id(32b) | pubkey(256b) | plugins_dict(1b=0) => 321 bits (41 bytes padded with 0x40)
  // d1 = 0 refs, ordinary = 0x00; d2 = floor(321/8) + ceil(321/8) = 40 + 41 = 81 = 0x51
  const dataBits = new Uint8Array(41);
  const dv = new DataView(dataBits.buffer);
  dv.setUint32(0, 0, false); // seqno = 0
  dv.setUint32(4, walletId >>> 0, false);
  dataBits.set(publicKey, 8);
  dataBits[40] = 0x40; // 1 zero bit (empty plugins dict) + completion tag bit '1' -> 0b01000000
  const dataCellHash = sha256(concatBytes(new Uint8Array([0x00, 0x51]), dataBits));

  // StateInit cell: 5 bits 0b00110 (split_depth=0, special=0, code=1, data=1, library=0) + 2 refs (code, data)
  // padded byte: 0b00110100 = 0x34
  // d1 = 2 refs = 0x02; d2 = floor(5/8) + ceil(5/8) = 0 + 1 = 0x01
  // depths of code cell (v4R2 code tree max depth = 7) and data cell (depth = 0)
  const codeDepth = new Uint8Array([0x00, 0x07]);
  const dataDepth = new Uint8Array([0x00, 0x00]);
  const stateInitHash = sha256(
    concatBytes(
      new Uint8Array([0x02, 0x01, 0x34]),
      codeDepth,
      dataDepth,
      TON_V4R2_CODE_HASH,
      dataCellHash
    )
  );

  let tag = bounceable ? 0x11 : 0x51;
  if (testnet) tag |= 0x80;
  const rawAddr = concatBytes(new Uint8Array([tag, workchain & 0xff]), stateInitHash);
  const crc = crc16Xmodem(rawAddr);
  const full = concatBytes(rawAddr, new Uint8Array([(crc >> 8) & 0xff, crc & 0xff]));
  return base64url.encode(full);
}

export interface LocalDerivationSpec {
  chain: string;
  method: string;
  label: string;
  pathTemplate: string;
  derive: (seed: Uint8Array, path: string) => string;
}

export const LOCAL_DERIVATION_SPECS: LocalDerivationSpec[] = [
  {
    chain: 'evm',
    method: 'evmGetAddress',
    label: 'EVM (Ethereum)',
    pathTemplate: "m/44'/60'/0'/0/$$INDEX$$",
    derive: deriveEvmAddress,
  },
  {
    chain: 'btc',
    method: 'btcGetAddress',
    label: 'BTC Legacy (P2PKH)',
    pathTemplate: "m/44'/0'/$$INDEX$$'/0/0",
    derive: deriveBtcAddress,
  },
  {
    chain: 'btc',
    method: 'btcGetAddress',
    label: 'BTC Nested SegWit (P2SH)',
    pathTemplate: "m/49'/0'/$$INDEX$$'/0/0",
    derive: deriveBtcAddress,
  },
  {
    chain: 'btc',
    method: 'btcGetAddress',
    label: 'BTC Native SegWit (Bech32)',
    pathTemplate: "m/84'/0'/$$INDEX$$'/0/0",
    derive: deriveBtcAddress,
  },
  {
    chain: 'btc',
    method: 'btcGetAddress',
    label: 'BTC Taproot (P2TR)',
    pathTemplate: "m/86'/0'/$$INDEX$$'/0/0",
    derive: deriveBtcAddress,
  },
  {
    chain: 'sol',
    method: 'solGetAddress',
    label: 'Solana',
    pathTemplate: "m/44'/501'/$$INDEX$$'/0'",
    derive: deriveSolAddress,
  },
  {
    chain: 'sui',
    method: 'suiGetAddress',
    label: 'Sui',
    pathTemplate: "m/44'/784'/$$INDEX$$'/0'/0'",
    derive: deriveSuiAddress,
  },
  {
    chain: 'aptos',
    method: 'aptosGetAddress',
    label: 'Aptos',
    pathTemplate: "m/44'/637'/$$INDEX$$'/0'/0'",
    derive: deriveAptosAddress,
  },
  {
    chain: 'tron',
    method: 'tronGetAddress',
    label: 'Tron',
    pathTemplate: "m/44'/195'/0'/0/$$INDEX$$",
    derive: deriveTronAddress,
  },
  {
    chain: 'cosmos',
    method: 'cosmosGetAddress',
    label: 'Cosmos',
    pathTemplate: "m/44'/118'/0'/0/$$INDEX$$",
    derive: (seed, p) => deriveCosmosAddress(seed, p, 'cosmos'),
  },
  {
    chain: 'near',
    method: 'nearGetAddress',
    label: 'NEAR',
    pathTemplate: "m/44'/397'/$$INDEX$$'",
    derive: deriveNearAddress,
  },
  {
    chain: 'xrp',
    method: 'xrpGetAddress',
    label: 'XRP (Ripple)',
    pathTemplate: "m/44'/144'/$$INDEX$$'/0/0",
    derive: deriveXrpAddress,
  },
  {
    chain: 'algo',
    method: 'algoGetAddress',
    label: 'Algorand',
    pathTemplate: "m/44'/283'/0'/0'/$$INDEX$$'",
    derive: deriveAlgoAddress,
  },
  {
    chain: 'polkadot',
    method: 'polkadotGetAddress',
    label: 'Polkadot (SS58:0)',
    pathTemplate: "m/44'/354'/$$INDEX$$'/0'/0'",
    derive: (seed, p) => derivePolkadotAddress(seed, p, 0),
  },
  {
    chain: 'ton',
    method: 'tonGetAddress',
    label: 'TON (v4R2)',
    pathTemplate: "m/44'/607'/$$INDEX$$'",
    derive: (seed, p) => deriveTonV4R2Address(seed, p),
  },
  {
    chain: 'starcoin',
    method: 'starcoinGetAddress',
    label: 'Starcoin',
    pathTemplate: "m/44'/101010'/0'/0'/$$INDEX$$'",
    derive: deriveStarcoinAddress,
  },
  {
    chain: 'stellar',
    method: 'stellarGetAddress',
    label: 'Stellar (V1)',
    pathTemplate: "m/44'/148'/$$INDEX$$'",
    derive: deriveStellarAddress,
  },
];

// ============================================================
// Per-chain offline deterministic public key derivations
// ============================================================

export interface DerivedPubkeyResult {
  publicKey?: string;
  xpub?: string;
  npub?: string;
}

export interface LocalPubkeySpec {
  chain: string;
  method: string;
  label: string;
  path: string;
  derive: (seed: Uint8Array) => DerivedPubkeyResult;
}

const BIP32_VERSIONS_BY_PURPOSE: Record<string, { public: number; private: number }> = {
  "44'": { public: 0x0488b21e, private: 0x0488ade4 }, // xpub / xprv
  "48'": { public: 0x0488b21e, private: 0x0488ade4 }, // xpub / xprv
  "49'": { public: 0x049d7cb2, private: 0x049d7878 }, // ypub / yprv
  "84'": { public: 0x04b24746, private: 0x04b2430c }, // zpub / zprv
  "86'": { public: 0x0488b21e, private: 0x0488ade4 }, // xpub / xprv
};

export function deriveBtcPublicKey(seed: Uint8Array, path: string): DerivedPubkeyResult {
  const purpose = path.split('/')[1] || "44'";
  const versions = BIP32_VERSIONS_BY_PURPOSE[purpose] ?? BIP32_VERSIONS_BY_PURPOSE["44'"];
  const master = HDKey.fromMasterSeed(seed, versions);
  const child = master.derive(path);
  if (!child.publicKey) {
    throw new Error(`Failed to derive BTC public key at ${path}`);
  }
  return {
    publicKey: bytesToHex(child.publicKey),
    xpub: child.publicExtendedKey,
  };
}

export function deriveEvmPublicKey(seed: Uint8Array, path: string): DerivedPubkeyResult {
  const master = HDKey.fromMasterSeed(seed);
  const child = master.derive(path);
  if (!child.publicKey) {
    throw new Error(`Failed to derive EVM public key at ${path}`);
  }
  return {
    publicKey: bytesToHex(child.publicKey),
    xpub: child.publicExtendedKey,
  };
}

export function deriveCosmosPublicKey(seed: Uint8Array, path: string): DerivedPubkeyResult {
  const { publicKey } = deriveSecp256k1(seed, path);
  return { publicKey: bytesToHex(publicKey) };
}

export function deriveSuiPublicKey(seed: Uint8Array, path: string): DerivedPubkeyResult {
  const { publicKey } = deriveEd25519Slip10(seed, path);
  return { publicKey: bytesToHex(publicKey) };
}

export function deriveAptosPublicKey(seed: Uint8Array, path: string): DerivedPubkeyResult {
  const { publicKey } = deriveEd25519Slip10(seed, path);
  return { publicKey: bytesToHex(publicKey) };
}

export function deriveNostrPublicKey(seed: Uint8Array, path: string): DerivedPubkeyResult {
  const { publicKey } = deriveSecp256k1(seed, path);
  const xOnly = publicKey.slice(1);
  return {
    publicKey: bytesToHex(xOnly),
    npub: bech32.encode('npub', bech32.toWords(xOnly)),
  };
}

/**
 * Dynamic public key verification probes matching expo-example automationTest
 * (BIP39_CREATE_PUBKEY_PROBES + SLIP39 multi-chain pubkey suite).
 */
export const LOCAL_PUBKEY_SPECS: LocalPubkeySpec[] = [
  {
    chain: 'btc',
    method: 'btcGetPublicKey',
    label: 'BTC Legacy (pubkey)',
    path: "m/44'/0'/0'/0/0",
    derive: seed => deriveBtcPublicKey(seed, "m/44'/0'/0'/0/0"),
  },
  {
    chain: 'btc',
    method: 'btcGetPublicKey',
    label: 'BTC Legacy (xpub)',
    path: "m/44'/0'/0'",
    derive: seed => deriveBtcPublicKey(seed, "m/44'/0'/0'"),
  },
  {
    chain: 'btc',
    method: 'btcGetPublicKey',
    label: 'BTC Nested SegWit (ypub)',
    path: "m/49'/0'/0'",
    derive: seed => deriveBtcPublicKey(seed, "m/49'/0'/0'"),
  },
  {
    chain: 'btc',
    method: 'btcGetPublicKey',
    label: 'BTC Native SegWit (zpub)',
    path: "m/84'/0'/0'",
    derive: seed => deriveBtcPublicKey(seed, "m/84'/0'/0'"),
  },
  {
    chain: 'btc',
    method: 'btcGetPublicKey',
    label: 'BTC Taproot (xpub)',
    path: "m/86'/0'/0'",
    derive: seed => deriveBtcPublicKey(seed, "m/86'/0'/0'"),
  },
  {
    chain: 'evm',
    method: 'evmGetPublicKey',
    label: 'EVM (pubkey)',
    path: "m/44'/60'/0'/0/0",
    derive: seed => deriveEvmPublicKey(seed, "m/44'/60'/0'/0/0"),
  },
  {
    chain: 'evm',
    method: 'evmGetPublicKey',
    label: 'EVM (xpub)',
    path: "m/44'/60'/0'",
    derive: seed => deriveEvmPublicKey(seed, "m/44'/60'/0'"),
  },
  {
    chain: 'cosmos',
    method: 'cosmosGetPublicKey',
    label: 'Cosmos',
    path: "m/44'/118'/0'/0/0",
    derive: seed => deriveCosmosPublicKey(seed, "m/44'/118'/0'/0/0"),
  },
  {
    chain: 'sui',
    method: 'suiGetPublicKey',
    label: 'Sui',
    path: "m/44'/784'/0'/0'/0'",
    derive: seed => deriveSuiPublicKey(seed, "m/44'/784'/0'/0'/0'"),
  },
  {
    chain: 'aptos',
    method: 'aptosGetPublicKey',
    label: 'Aptos',
    path: "m/44'/637'/0'/0'/0'",
    derive: seed => deriveAptosPublicKey(seed, "m/44'/637'/0'/0'/0'"),
  },
  {
    chain: 'nostr',
    method: 'nostrGetPublicKey',
    label: 'Nostr',
    path: "m/44'/1237'/0'/0/0",
    derive: seed => deriveNostrPublicKey(seed, "m/44'/1237'/0'/0/0"),
  },
];
