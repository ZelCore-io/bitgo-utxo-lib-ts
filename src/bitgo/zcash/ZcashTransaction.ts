import { Transaction, crypto } from 'bitcoinjs-lib';
import * as types from 'bitcoinjs-lib/src/types';
import { BufferReader, BufferWriter } from 'bitcoinjs-lib/src/bufferutils';

const varuint = require('varuint-bitcoin');
const typeforce = require('typeforce');

import { networks } from '../../networks';
import { UtxoTransaction, varSliceSize } from '../UtxoTransaction';
import { fromBufferV4, fromBufferV5, toBufferV4, toBufferV5, VALUE_INT64_ZERO } from './ZcashBufferutils';
import { getBlake2bHash, getSignatureDigest, getTxidDigest, ZcashPrevOutput } from './hashZip0244';
import { getPrevOutputsSource } from './prevOutputsSource';

export { ZcashPrevOutput };

const ZERO = Buffer.from('0000000000000000000000000000000000000000000000000000000000000000', 'hex');

export type ZcashNetwork = typeof networks.zcash | typeof networks.zcashTest;

// https://github.com/zcash/zcash/blob/v4.7.0/src/primitives/transaction.h#L40
const SAPLING_VERSION_GROUP_ID = 0x892f2085;
// https://github.com/zcash/zcash/blob/v4.7.0/src/primitives/transaction.h#L52
const ZIP225_VERSION_GROUP_ID = 0x26a7270a;

// https://github.com/zcash/zcash/blob/v4.7.0/src/consensus/upgrades.cpp#L11
const OVERWINTER_BRANCH_ID = 0x5ba81b19;
const CANOPY_BRANCH_ID = 0xe9ff75a6;
const NU5_BRANCH_ID = 0xc2d6d0b4;
const NU6_BRANCH_ID = 0xc8e71055;
const NU6_1_BRANCH_ID = 0x4dec4df0;
// NU6.2 emergency hard fork, activated on mainnet at block 3364600
// https://github.com/zcash/zcash/releases (zcashd v6.20.0) — re-enables Orchard with a corrected circuit
const NU6_2_BRANCH_ID = 0x5437f330;
// NU6.3 network upgrade, activated on mainnet at block 3428143 (28 July 2026)
// https://zips.z.cash/zip-0258 — deployment of the NU6.3 network upgrade
const NU6_3_BRANCH_ID = 0x37a5165b;
// NU7 network upgrade, activated on mainnet at block 3543405 (6 November 2026)
// https://zips.z.cash/zip-0259 — from NU7, only v5 (and v6) transactions are valid (https://zips.z.cash/zip-2003)
const NU7_BRANCH_ID = 0x77190ad9;
// NU8 network upgrade, activated on mainnet at block 3685000 (17 December 2026), testnet at 4726000
// https://zips.z.cash/zip-0280 — v5 transactions stay valid; only the consensus branch id changes for them
const NU8_BRANCH_ID = 0x42e13092;

// Consensus branch id by activation height, newest first (ZIP 200). Heights from zebra v8.0.1
// zebra-chain/src/parameters/constants.rs and librustzcash zcash_protocol consensus.rs.
const ZCASH_MAINNET_BRANCH_IDS: [number, number][] = [
  [3_685_000, NU8_BRANCH_ID],
  [3_543_405, NU7_BRANCH_ID],
  [3_428_143, NU6_3_BRANCH_ID],
  [3_364_600, NU6_2_BRANCH_ID],
  [3_146_400, NU6_1_BRANCH_ID],
  [2_726_400, NU6_BRANCH_ID],
  [1_687_104, NU5_BRANCH_ID],
];
const ZCASH_TESTNET_BRANCH_IDS: [number, number][] = [
  [4_726_000, NU8_BRANCH_ID],
  [4_465_026, NU7_BRANCH_ID],
  [4_134_000, NU6_3_BRANCH_ID],
  [4_052_000, NU6_2_BRANCH_ID],
  [3_536_500, NU6_1_BRANCH_ID],
  [2_976_000, NU6_BRANCH_ID],
  [1_842_420, NU5_BRANCH_ID],
];

/**
 * @return the consensus branch id of the network upgrade active at `height` on Zcash mainnet or
 * testnet. A transaction to be mined in the next block uses the id for the current tip height + 1.
 *
 * Only `networks.zcash` and `networks.zcashTest` (the exported objects themselves) are accepted.
 * Zcash-family forks (Flux, Komodo, BitcoinZ, Zclassic, ...) use their own branch ids and throw
 * here, as does a copy of a Zcash network object.
 *
 * A transaction built for tip + 1 shortly before an activation height is only valid under the old
 * branch id: if it is not mined before the activation it never will be, so its expiry height should
 * not reach past the activation.
 */
export function getZcashConsensusBranchIdForHeight(network: ZcashNetwork, height: number): number {
  let table: [number, number][];
  if (network === networks.zcash) {
    table = ZCASH_MAINNET_BRANCH_IDS;
  } else if (network === networks.zcashTest) {
    table = ZCASH_TESTNET_BRANCH_IDS;
  } else {
    throw new Error('getZcashConsensusBranchIdForHeight supports only networks.zcash and networks.zcashTest');
  }
  if (!Number.isSafeInteger(height) || height < 0) {
    throw new Error(`invalid height ${height}`);
  }
  const entry = table.find(([activationHeight]) => height >= activationHeight);
  if (!entry) {
    throw new Error(`no consensus branch id for height ${height} (before NU5)`);
  }
  return entry[1];
}

export class UnsupportedTransactionError extends Error {
  constructor(message: string) {
    super(message);
  }
}

export function getDefaultVersionGroupIdForVersion(version: number): number {
  switch (version) {
    case 400:
    case 450:
    case 455:
    case 457:
    case 458:
      return SAPLING_VERSION_GROUP_ID;
    case 500:
    case 550:
    case 552:
    case 553:
    case 560:
    case 580:
      return ZIP225_VERSION_GROUP_ID;
  }
  throw new Error(`no value for version ${version}`);
}

export function getDefaultConsensusBranchIdForVersion(network: ZcashNetwork, version: number): number {
  switch (version) {
    case 1:
    case 2:
      return 0;
    case 3:
      switch (network) {
        case networks.komodo:
        case networks.safecoin:
        case networks.zelcash:
        case networks.flux:
        case networks.snowgem:
        case networks.gemlink:
        case networks.commercium:
        case networks.bitcoinz:
        case networks.fluxtestnet:
        case networks.hush:
          return 0x5ba81b19;
        case networks.zero:
          return 0x6f76727a;
        case networks.zclassic:
          return 0x5ba81b19;
        case networks.bzedge:
          return 0x6f77627a;
        default:
          return OVERWINTER_BRANCH_ID;
      }
    case ZcashTransaction.VERSION4_BRANCH_CANOPY:
      // https://zips.z.cash/zip-0251
      switch (network) {
        case networks.bitcoinz:
          // BitcoinZ uses the standard Zcash Canopy consensus branch id
          // (0xe9ff75a6), NOT the Komodo/Flux family value (0x76b809bb).
          // Canopy activated on BTCZ mainnet at height 1,735,000 (~Mar 2026).
          return CANOPY_BRANCH_ID;
        case networks.komodo:
        case networks.safecoin:
        case networks.zelcash:
        case networks.flux:
        case networks.snowgem:
        case networks.gemlink:
        case networks.commercium:
        case networks.fluxtestnet:
        case networks.hush:
          return 0x76b809bb;
        case networks.zero:
          return 0x7361707a;
        case networks.zclassic:
          return 0x930b540d;
        case networks.bzedge:
          return 0x736c627a;
        default:
          return CANOPY_BRANCH_ID;
      }
    case 4:
    case 5:
    case ZcashTransaction.VERSION4_BRANCH_NU5:
    case ZcashTransaction.VERSION5_BRANCH_NU5:
    case ZcashTransaction.VERSION4_BRANCH_NU6:
    case ZcashTransaction.VERSION5_BRANCH_NU6:
    case ZcashTransaction.VERSION4_BRANCH_NU6_2:
    case ZcashTransaction.VERSION5_BRANCH_NU6_2:
    case ZcashTransaction.VERSION4_BRANCH_NU6_3:
    case ZcashTransaction.VERSION5_BRANCH_NU6_3:
    case ZcashTransaction.VERSION5_BRANCH_NU7:
    case ZcashTransaction.VERSION5_BRANCH_NU8:
      // https://zips.z.cash/zip-0252
      switch (network) {
        case networks.bitcoinz:
          // BitcoinZ uses the standard Zcash Canopy consensus branch id
          // (0xe9ff75a6), NOT the Komodo/Flux family value (0x76b809bb).
          // Canopy activated on BTCZ mainnet at height 1,735,000 (~Mar 2026).
          return CANOPY_BRANCH_ID;
        case networks.komodo:
        case networks.safecoin:
        case networks.zelcash:
        case networks.flux:
        case networks.snowgem:
        case networks.gemlink:
        case networks.commercium:
        case networks.fluxtestnet:
        case networks.hush:
          return 0x76b809bb;
        case networks.zero:
          return 0x7361707a;
        case networks.zclassic:
          return 0x930b540d;
        case networks.bzedge:
          return 0x736c627a;
        default:
          // Zcash mainnet (and any network not explicitly listed above).
          // Pre-NU6.2 transactions keep the NU6.1 branch id, NU6.2-era
          // transactions keep the NU6.2 branch id, NU6.3 / bare v4
          // transactions use the NU6.3 branch id, NU7 transactions use the
          // NU7 branch id, and NU8 / bare v5 transactions use the NU8 branch id.
          if (
            version === ZcashTransaction.VERSION4_BRANCH_NU6 ||
            version === ZcashTransaction.VERSION5_BRANCH_NU6 ||
            version === ZcashTransaction.VERSION4_BRANCH_NU5 ||
            version === ZcashTransaction.VERSION5_BRANCH_NU5
          ) {
            return NU6_1_BRANCH_ID;
          }
          if (
            version === ZcashTransaction.VERSION4_BRANCH_NU6_2 ||
            version === ZcashTransaction.VERSION5_BRANCH_NU6_2
          ) {
            return NU6_2_BRANCH_ID;
          }
          if (
            version === ZcashTransaction.VERSION4_BRANCH_NU6_3 ||
            version === ZcashTransaction.VERSION5_BRANCH_NU6_3 ||
            version === 4
          ) {
            return NU6_3_BRANCH_ID;
          }
          if (version === ZcashTransaction.VERSION5_BRANCH_NU7) {
            return NU7_BRANCH_ID;
          }
          return NU8_BRANCH_ID;
      }
  }
  throw new Error(`no value for version ${version}`);
}

export class ZcashTransaction<TNumber extends number | bigint = number> extends UtxoTransaction<TNumber> {
  static VERSION_JOINSPLITS_SUPPORT = 2;
  static VERSION_OVERWINTER = 3;
  static VERSION_SAPLING = 4;

  static VERSION4_BRANCH_CANOPY = 400;
  static VERSION4_BRANCH_NU5 = 450;
  static VERSION4_BRANCH_NU6 = 455;
  static VERSION4_BRANCH_NU6_2 = 457;
  static VERSION4_BRANCH_NU6_3 = 458;
  static VERSION5_BRANCH_NU5 = 500;
  static VERSION5_BRANCH_NU6 = 550;
  static VERSION5_BRANCH_NU6_2 = 552;
  static VERSION5_BRANCH_NU6_3 = 553;
  static VERSION5_BRANCH_NU7 = 560;
  static VERSION5_BRANCH_NU8 = 580;

  // 1 if the transaction is post overwinter upgrade, 0 otherwise
  overwintered = 0;
  // 0x03C48270 (63210096) for overwinter and 0x892F2085 (2301567109) for sapling
  versionGroupId = 0;
  // Block height after which this transactions will expire, or 0 to disable expiry
  expiryHeight = 0;
  consensusBranchId: number;

  // scriptPubKey and value of the coin spent by each transparent input, required by ZIP 244 (v5) signature hashes
  private prevOutputs?: ZcashPrevOutput<TNumber>[];

  constructor(public network: ZcashNetwork, tx?: ZcashTransaction<bigint | number>, amountType?: 'bigint' | 'number') {
    super(network, tx, amountType);

    let consensusBranchId;
    if (tx) {
      this.overwintered = tx.overwintered;
      this.versionGroupId = tx.versionGroupId;
      this.expiryHeight = tx.expiryHeight;

      if (tx.consensusBranchId !== undefined) {
        consensusBranchId = tx.consensusBranchId;
      }

      // copy only explicitly set prevout data, not a builder's live source
      const prevOutputs = tx.prevOutputs;
      if (prevOutputs) {
        const toAmount = (v: number | bigint): TNumber =>
          (amountType === 'bigint' ? BigInt(v) : amountType === 'number' ? Number(v) : v) as TNumber;
        this.prevOutputs = prevOutputs.map(({ script, value }) => ({ script, value: toAmount(value) }));
      }
    }
    this.consensusBranchId = consensusBranchId ?? getDefaultConsensusBranchIdForVersion(network, this.version);
  }

  static fromBuffer<TNumber extends number | bigint = number>(
    buffer: Buffer,
    __noStrict: boolean,
    amountType: 'number' | 'bigint' = 'number',
    network?: ZcashNetwork
  ): ZcashTransaction<TNumber> {
    /* istanbul ignore next */
    if (!network) {
      throw new Error(`must provide network`);
    }

    const bufferReader = new BufferReader(buffer);
    const tx = new ZcashTransaction<TNumber>(network);
    tx.version = bufferReader.readInt32();

    // Split the header into fOverwintered and nVersion
    // https://github.com/zcash/zcash/blob/v4.5.1/src/primitives/transaction.h#L772
    tx.overwintered = tx.version >>> 31; // Must be 1 for version 3 and up
    tx.version = tx.version & 0x07fffffff; // 3 for overwinter
    tx.consensusBranchId = getDefaultConsensusBranchIdForVersion(network, tx.version);

    if (tx.isOverwinterCompatible()) {
      tx.versionGroupId = bufferReader.readUInt32();
    }

    if (tx.version === 5) {
      fromBufferV5(bufferReader, tx, amountType);
    } else {
      fromBufferV4(bufferReader, tx, amountType);
    }

    if (__noStrict) return tx;
    if (bufferReader.offset !== buffer.length) {
      const trailing = buffer.slice(bufferReader.offset);
      throw new Error(`Unexpected trailing bytes: ${trailing.toString('hex')}`);
    }

    return tx;
  }

  static fromBufferWithVersion<TNumber extends number | bigint>(
    buf: Buffer,
    network: ZcashNetwork,
    version?: number,
    amountType: 'number' | 'bigint' = 'number'
  ): ZcashTransaction<TNumber> {
    const tx = ZcashTransaction.fromBuffer<TNumber>(buf, false, amountType, network);
    if (version) {
      tx.consensusBranchId = getDefaultConsensusBranchIdForVersion(network, version);
    }
    return tx;
  }

  byteLength(): number {
    let byteLength = super.byteLength();
    if (this.isOverwinterCompatible()) {
      byteLength += 4; // nVersionGroupId
    }
    if (this.isOverwinterCompatible()) {
      byteLength += 4; // nExpiryHeight
    }
    const emptyVectorLength = varuint.encodingLength(0);
    if (this.version === 5) {
      // https://github.com/zcash/zcash/blob/v4.5.1/src/primitives/transaction.h#L822
      byteLength += 4; // consensusBranchId
      byteLength += emptyVectorLength; // saplingBundle inputs
      byteLength += emptyVectorLength; // saplingBundle outputs
      byteLength += 1; // orchardBundle (empty)
    } else {
      if (this.isSaplingCompatible()) {
        // https://github.com/zcash/zcash/blob/v4.5.1/src/primitives/transaction.h#L862
        byteLength += 8; // valueBalance (uint64)
        byteLength += emptyVectorLength; // inputs
        byteLength += emptyVectorLength; // outputs
      }
      if (this.supportsJoinSplits()) {
        //
        byteLength += emptyVectorLength; // joinsplits
      }
    }
    return byteLength;
  }

  isSaplingCompatible(): boolean {
    return !!this.overwintered && this.version >= ZcashTransaction.VERSION_SAPLING;
  }

  isOverwinterCompatible(): boolean {
    return !!this.overwintered && this.version >= ZcashTransaction.VERSION_OVERWINTER;
  }

  supportsJoinSplits(): boolean {
    return !!this.overwintered && this.version >= ZcashTransaction.VERSION_JOINSPLITS_SUPPORT;
  }

  /**
   * Build a hash for all or none of the transaction inputs depending on the hashtype
   * @param hashType
   * @returns Buffer - BLAKE2b hash or 256-bit zero if doesn't apply
   */
  getPrevoutHash(hashType: number): Buffer {
    if (!(hashType & Transaction.SIGHASH_ANYONECANPAY)) {
      const bufferWriter = new BufferWriter(Buffer.allocUnsafe(36 * this.ins.length));

      this.ins.forEach(function (txIn) {
        bufferWriter.writeSlice(txIn.hash);
        bufferWriter.writeUInt32(txIn.index);
      });

      return getBlake2bHash(bufferWriter.buffer, 'ZcashPrevoutHash');
    }
    return ZERO;
  }

  /**
   * Build a hash for all or none of the transactions inputs sequence numbers depending on the hashtype
   * @param hashType
   * @returns Buffer BLAKE2b hash or 256-bit zero if doesn't apply
   */
  getSequenceHash(hashType: number): Buffer {
    if (
      !(hashType & Transaction.SIGHASH_ANYONECANPAY) &&
      (hashType & 0x1f) !== Transaction.SIGHASH_SINGLE &&
      (hashType & 0x1f) !== Transaction.SIGHASH_NONE
    ) {
      const bufferWriter = new BufferWriter(Buffer.allocUnsafe(4 * this.ins.length));

      this.ins.forEach(function (txIn) {
        bufferWriter.writeUInt32(txIn.sequence);
      });

      return getBlake2bHash(bufferWriter.buffer, 'ZcashSequencHash');
    }
    return ZERO;
  }

  /**
   * Build a hash for one, all or none of the transaction outputs depending on the hashtype
   * @param hashType
   * @param inIndex
   * @returns Buffer BLAKE2b hash or 256-bit zero if doesn't apply
   */
  getOutputsHash(hashType: number, inIndex: number): Buffer {
    if ((hashType & 0x1f) !== Transaction.SIGHASH_SINGLE && (hashType & 0x1f) !== Transaction.SIGHASH_NONE) {
      // Find out the size of the outputs and write them
      const txOutsSize = this.outs.reduce(function (sum, output) {
        return sum + 8 + varSliceSize(output.script);
      }, 0);

      const bufferWriter = new BufferWriter(Buffer.allocUnsafe(txOutsSize));

      this.outs.forEach(function (out) {
        bufferWriter.writeUInt64(out.value);
        bufferWriter.writeVarSlice(out.script);
      });

      return getBlake2bHash(bufferWriter.buffer, 'ZcashOutputsHash');
    } else if ((hashType & 0x1f) === Transaction.SIGHASH_SINGLE && inIndex < this.outs.length) {
      // Write only the output specified in inIndex
      const output = this.outs[inIndex];

      const bufferWriter = new BufferWriter(Buffer.allocUnsafe(8 + varSliceSize(output.script)));
      bufferWriter.writeUInt64(output.value);
      bufferWriter.writeVarSlice(output.script);

      return getBlake2bHash(bufferWriter.buffer, 'ZcashOutputsHash');
    }
    return ZERO;
  }

  /**
   * Set the coin spent by every transparent input (scriptPubKey and value, in input order).
   * Final ZIP 244 (v5) signature hashes commit to the amounts and scriptPubKeys of all inputs,
   * so a v5 signature hash cannot be computed without them.
   * `ZcashTransactionBuilder` supplies them from its inputs; call this when hashing a transaction directly.
   * Pass `undefined` to clear them.
   */
  setPrevOutputs(prevOutputs: ZcashPrevOutput<TNumber>[] | undefined): void {
    if (prevOutputs === undefined) {
      this.prevOutputs = undefined;
      return;
    }
    if (!Array.isArray(prevOutputs)) {
      throw new Error(`prevOutputs must be an array`);
    }
    prevOutputs.forEach(({ script, value }, i) => {
      if (!Buffer.isBuffer(script)) {
        throw new Error(`prevOutputs[${i}].script must be a Buffer`);
      }
      if (!((typeof value === 'number' && Number.isSafeInteger(value)) || typeof value === 'bigint') || value < 0) {
        throw new Error(`prevOutputs[${i}].value must be a non-negative integer`);
      }
    });
    this.prevOutputs = prevOutputs.map(({ script, value }) => ({ script, value }));
  }

  /**
   * @returns the prevout data set with `setPrevOutputs`, or supplied by the `ZcashTransactionBuilder` that owns
   * this transaction, or undefined.
   */
  getPrevOutputs(): ZcashPrevOutput<TNumber>[] | undefined {
    if (this.prevOutputs) {
      return this.prevOutputs;
    }
    return getPrevOutputsSource(this)?.();
  }

  /**
   * Final ZIP 244 signature hash for a v5 transaction.
   * The `prevOutScript` argument of `hashForSignatureByNetwork` is not used: ZIP 244 commits to the scriptPubKey of
   * the spent coin (from the prevout data), not to the script code (for P2SH these differ).
   */
  private hashForSignatureV5(inIndex: number | undefined, value: bigint | number, hashType: number): Buffer {
    const prevOutputs = this.getPrevOutputs();
    if (this.ins.length > 0 && !this.isCoinbase()) {
      if (!prevOutputs) {
        throw new Error(
          'ZIP 244 (v5) signature hash needs the scriptPubKey and value of every input: call setPrevOutputs() on the transaction, or pass prevOutScript and value to ZcashTransactionBuilder.addInput()'
        );
      }
      if (inIndex !== undefined && prevOutputs[inIndex] && BigInt(prevOutputs[inIndex].value) !== BigInt(value)) {
        throw new Error(
          `ZIP 244 (v5) signature hash: value ${value} does not match prevOutputs[${inIndex}].value ${prevOutputs[inIndex].value}`
        );
      }
    }
    return getSignatureDigest(this, inIndex, hashType, prevOutputs ?? []);
  }

  /**
   * Hash transaction for signing a transparent transaction in Zcash. Protected transactions are not supported.
   * @param inIndex
   * @param prevOutScript
   * @param value
   * @param hashType
   * @returns Buffer BLAKE2b hash
   */
  hashForSignatureByNetwork(
    inIndex: number | undefined,
    prevOutScript: Buffer,
    value: bigint | number | undefined,
    hashType: number
  ): Buffer {
    if (value === undefined) {
      throw new Error(`must provide value`);
    }

    // https://github.com/zcash/zcash/blob/v4.5.1/src/script/interpreter.cpp#L1175
    if (this.version === 5) {
      return this.hashForSignatureV5(inIndex, value, hashType);
    }

    // ZCash amounts are always within Number.MAX_SAFE_INTEGER
    value = typeof value === 'bigint' ? Number(value) : value;
    typeforce(types.tuple(types.UInt32, types.Buffer, types.Number), [inIndex, prevOutScript, value]);

    if (inIndex === undefined) {
      throw new Error(`invalid inIndex`);
    }

    /* istanbul ignore next */
    if (inIndex >= this.ins.length) {
      throw new Error('Input index is out of range');
    }

    /* istanbul ignore next */
    if (!this.isOverwinterCompatible()) {
      throw new Error(`unsupported version ${this.version}`);
    }

    const hashPrevouts = this.getPrevoutHash(hashType);
    const hashSequence = this.getSequenceHash(hashType);
    const hashOutputs = this.getOutputsHash(hashType, inIndex);
    const hashJoinSplits = ZERO;
    const hashShieldedSpends = ZERO;
    const hashShieldedOutputs = ZERO;

    let baseBufferSize = 0;
    baseBufferSize += 4 * 5; // header, nVersionGroupId, lock_time, nExpiryHeight, hashType
    baseBufferSize += 32 * 4; // 256 hashes: hashPrevouts, hashSequence, hashOutputs, hashJoinSplits
    baseBufferSize += 4 * 2; // input.index, input.sequence
    baseBufferSize += 8; // value
    baseBufferSize += 32; // input.hash
    baseBufferSize += varSliceSize(prevOutScript); // prevOutScript
    if (this.isSaplingCompatible()) {
      baseBufferSize += 32 * 2; // hashShieldedSpends and hashShieldedOutputs
      baseBufferSize += 8; // valueBalance
    }

    const mask = this.overwintered ? 1 : 0;
    const header = this.version | (mask << 31);

    const bufferWriter = new BufferWriter(Buffer.alloc(baseBufferSize));
    bufferWriter.writeInt32(header);
    bufferWriter.writeUInt32(this.versionGroupId);
    bufferWriter.writeSlice(hashPrevouts);
    bufferWriter.writeSlice(hashSequence);
    bufferWriter.writeSlice(hashOutputs);
    bufferWriter.writeSlice(hashJoinSplits);
    if (this.isSaplingCompatible()) {
      bufferWriter.writeSlice(hashShieldedSpends);
      bufferWriter.writeSlice(hashShieldedOutputs);
    }
    bufferWriter.writeUInt32(this.locktime);
    bufferWriter.writeUInt32(this.expiryHeight);
    if (this.isSaplingCompatible()) {
      bufferWriter.writeSlice(VALUE_INT64_ZERO);
    }
    bufferWriter.writeInt32(hashType);

    // The input being signed (replacing the scriptSig with scriptCode + amount)
    // The prevout may already be contained in hashPrevout, and the nSequence
    // may already be contained in hashSequence.
    const input = this.ins[inIndex];
    bufferWriter.writeSlice(input.hash);
    bufferWriter.writeUInt32(input.index);
    bufferWriter.writeVarSlice(prevOutScript);
    bufferWriter.writeUInt64(value);
    bufferWriter.writeUInt32(input.sequence);

    const personalization = Buffer.alloc(16);
    const prefix = 'ZcashSigHash';
    personalization.write(prefix);
    personalization.writeUInt32LE(this.consensusBranchId, prefix.length);

    return getBlake2bHash(bufferWriter.buffer, personalization);
  }

  toBuffer(buffer?: Buffer, initialOffset = 0): Buffer {
    if (!buffer) buffer = Buffer.allocUnsafe(this.byteLength());

    const bufferWriter = new BufferWriter(buffer, initialOffset);

    if (this.isOverwinterCompatible()) {
      const mask = this.overwintered ? 1 : 0;
      bufferWriter.writeInt32(this.version | (mask << 31)); // Set overwinter bit
      bufferWriter.writeUInt32(this.versionGroupId);
    } else {
      bufferWriter.writeInt32(this.version);
    }

    if (this.version === 5) {
      toBufferV5(bufferWriter, this);
    } else {
      toBufferV4(bufferWriter, this);
    }

    if (initialOffset !== undefined) {
      return buffer.slice(initialOffset, bufferWriter.offset);
    }
    return buffer;
  }

  getHash(forWitness?: boolean): Buffer {
    if (forWitness) {
      throw new Error(`invalid argument`);
    }
    if (this.version === 5) {
      return getTxidDigest(this);
    }
    return crypto.hash256(this.toBuffer());
  }

  clone<TN2 extends number | bigint = TNumber>(amountType?: 'bigint' | 'number'): ZcashTransaction<TN2> {
    return new ZcashTransaction<TN2>(this.network, this, amountType);
  }
}
