import * as assert from 'assert';
import { crypto, payments, script as bscript, Transaction, networks, ECPair } from '../../../src';
import {
  createPsbtForNetwork,
  getDefaultConsensusBranchIdForVersion,
  getDefaultVersionGroupIdForVersion,
  getZcashConsensusBranchIdForHeight,
  ZcashPsbt,
  ZcashTransaction,
  ZcashTransactionBuilder,
  ZcashPrevOutput,
} from '../../../src/bitgo';
import { getSignatureDigest } from '../../../src/bitgo/zcash/hashZip0244';

// ZIP 280 (https://zips.z.cash/zip-0280), zebra v8.0.1 and librustzcash zcash_protocol `BranchId::Nu8`
const NU8_BRANCH_ID = 0x42e13092;
const NU7_BRANCH_ID = 0x77190ad9;
const NU6_3_BRANCH_ID = 0x37a5165b;

// Two transparent P2PKH v5 transactions mined on Zcash mainnet after NU8 activation, the first in
// the activation block itself. See fixtures/README.md.
const mainnetVectors: {
  height: number;
  txid: string;
  hex: string;
  prevouts: { txid: string; vout: number; script: string; valueZat: number }[];
}[] = require('./fixtures/vectorsNu8Mainnet.json');

describe('Zcash NU8', function () {
  describe('consensus branch id by version', function () {
    it('defines VERSION5_BRANCH_NU8 with the NU8 branch id and the v5 version group id', function () {
      assert.strictEqual(ZcashTransaction.VERSION5_BRANCH_NU8, 580);
      assert.strictEqual(
        getDefaultConsensusBranchIdForVersion(networks.zcash, ZcashTransaction.VERSION5_BRANCH_NU8),
        NU8_BRANCH_ID
      );
      assert.strictEqual(getDefaultVersionGroupIdForVersion(ZcashTransaction.VERSION5_BRANCH_NU8), 0x26a7270a);
    });

    it('uses the NU8 branch id for a bare v5 Zcash transaction', function () {
      assert.strictEqual(getDefaultConsensusBranchIdForVersion(networks.zcash, 5), NU8_BRANCH_ID);
    });

    it('keeps the earlier explicit versions on their own branch ids', function () {
      assert.strictEqual(
        getDefaultConsensusBranchIdForVersion(networks.zcash, ZcashTransaction.VERSION5_BRANCH_NU7),
        NU7_BRANCH_ID
      );
      assert.strictEqual(
        getDefaultConsensusBranchIdForVersion(networks.zcash, ZcashTransaction.VERSION5_BRANCH_NU6_3),
        NU6_3_BRANCH_ID
      );
      assert.strictEqual(getDefaultConsensusBranchIdForVersion(networks.zcash, 4), NU6_3_BRANCH_ID);
    });

    it('sets v5 and the NU8 branch id from setDefaultsForVersion on the builder and the PSBT', function () {
      const txb = new ZcashTransactionBuilder<number>(networks.zcash);
      txb.setDefaultsForVersion(networks.zcash, ZcashTransaction.VERSION5_BRANCH_NU8);
      assert.strictEqual(txb.tx.version, 5);
      assert.strictEqual(txb.tx.consensusBranchId, NU8_BRANCH_ID);

      const psbt = createPsbtForNetwork({ network: networks.zcash }, { version: ZcashTransaction.VERSION5_BRANCH_NU8 });
      assert.strictEqual((psbt as ZcashPsbt).getUnsignedTx().version, 5);
      assert.strictEqual(
        ((psbt as ZcashPsbt).getUnsignedTx() as ZcashTransaction<bigint>).consensusBranchId,
        NU8_BRANCH_ID
      );
    });
  });

  describe('consensus branch id by height', function () {
    const cases: [ZcashNetwork, number, number][] = [
      // mainnet
      [networks.zcash, 3_428_142, 0x5437f330], // NU6.2
      [networks.zcash, 3_428_143, NU6_3_BRANCH_ID],
      [networks.zcash, 3_543_404, NU6_3_BRANCH_ID],
      [networks.zcash, 3_543_405, NU7_BRANCH_ID],
      [networks.zcash, 3_684_999, NU7_BRANCH_ID],
      [networks.zcash, 3_685_000, NU8_BRANCH_ID],
      [networks.zcash, 3_685_001, NU8_BRANCH_ID],
      // testnet
      [networks.zcashTest, 4_465_025, NU6_3_BRANCH_ID],
      [networks.zcashTest, 4_465_026, NU7_BRANCH_ID],
      [networks.zcashTest, 4_725_999, NU7_BRANCH_ID],
      [networks.zcashTest, 4_726_000, NU8_BRANCH_ID],
    ];
    cases.forEach(([network, height, branchId]) => {
      it(`${network === networks.zcash ? 'mainnet' : 'testnet'} height ${height} -> 0x${branchId.toString(16)}`, function () {
        assert.strictEqual(getZcashConsensusBranchIdForHeight(network, height), branchId);
      });
    });

    it('rejects heights before NU5 and invalid heights', function () {
      assert.throws(() => getZcashConsensusBranchIdForHeight(networks.zcash, 1_687_103));
      assert.throws(() => getZcashConsensusBranchIdForHeight(networks.zcash, -1));
      assert.throws(() => getZcashConsensusBranchIdForHeight(networks.zcash, 1.5));
    });
  });

  describe('mainnet NU8 transactions', function () {
    mainnetVectors.forEach((v) => {
      const prevOutputs: ZcashPrevOutput[] = v.prevouts.map((p) => ({
        script: Buffer.from(p.script, 'hex'),
        value: p.valueZat,
      }));

      it(`parses ${v.txid} (height ${v.height}) and verifies its signatures`, function () {
        const tx = ZcashTransaction.fromBuffer<number>(Buffer.from(v.hex, 'hex'), false, 'number', networks.zcash);
        assert.strictEqual(tx.version, 5);
        assert.strictEqual(tx.consensusBranchId, NU8_BRANCH_ID);
        assert.strictEqual(tx.getId(), v.txid);
        assert.strictEqual(tx.toBuffer().toString('hex'), v.hex);

        tx.ins.forEach((input, i) => {
          const [sigBuffer, pubkey] = bscript.decompile(input.script) as Buffer[];
          const { signature, hashType } = bscript.signature.decode(sigBuffer);
          const digest = getSignatureDigest(tx, i, hashType, prevOutputs);
          assert.ok(ECPair.fromPublicKey(pubkey).verify(digest, signature), `input ${i}`);

          // the same signature does not verify under the NU7 branch id
          const nu7 = new ZcashTransaction<number>(networks.zcash, tx);
          nu7.consensusBranchId = NU7_BRANCH_ID;
          assert.ok(!ECPair.fromPublicKey(pubkey).verify(getSignatureDigest(nu7, i, hashType, prevOutputs), signature));
        });
      });

      it(`rebuilds ${v.txid} byte for byte with VERSION5_BRANCH_NU8`, function () {
        const tx = ZcashTransaction.fromBuffer<number>(Buffer.from(v.hex, 'hex'), false, 'number', networks.zcash);
        const txb = new ZcashTransactionBuilder<number>(networks.zcash);
        txb.setDefaultsForVersion(networks.zcash, ZcashTransaction.VERSION5_BRANCH_NU8);
        txb.setExpiryHeight(tx.expiryHeight);
        txb.setLockTime(tx.locktime);
        tx.ins.forEach((input, i) =>
          txb.addInput(input.hash, input.index, input.sequence, prevOutputs[i].script, prevOutputs[i].value)
        );
        tx.outs.forEach((o) => txb.addOutput(o.script, o.value));
        const unsigned = txb.buildIncomplete();
        tx.ins.forEach((input, i) => (unsigned.ins[i].script = input.script));
        assert.strictEqual(unsigned.toBuffer().toString('hex'), v.hex);
        assert.strictEqual(unsigned.getId(), v.txid);
      });
    });
  });

  describe('signing a v5 NU8 transaction (throwaway key)', function () {
    const keyPair = ECPair.fromPrivateKey(crypto.sha256(Buffer.from('bitgo-utxo-lib nu8 e2e throwaway key')));
    const p2pkh = payments.p2pkh({ pubkey: keyPair.publicKey, network: networks.zcash }).output as Buffer;

    it('builds, signs, parses back and verifies', function () {
      const prevOutputs: ZcashPrevOutput[] = [{ script: p2pkh, value: 100_000 }];
      const txb = new ZcashTransactionBuilder<number>(networks.zcash);
      txb.setDefaultsForVersion(networks.zcash, ZcashTransaction.VERSION5_BRANCH_NU8);
      txb.setExpiryHeight(3_685_100);
      txb.addInput(crypto.sha256(Buffer.from('nu8 prev tx')), 0, 0xfffffffe, p2pkh, 100_000);
      txb.addOutput(p2pkh, 90_000);
      txb.sign({ prevOutScriptType: 'p2pkh', vin: 0, keyPair });
      const built = txb.build();

      const parsed = ZcashTransaction.fromBuffer<number>(built.toBuffer(), false, 'number', networks.zcash);
      assert.strictEqual(parsed.version, 5);
      assert.strictEqual(parsed.consensusBranchId, NU8_BRANCH_ID);
      const [sigBuffer, pubkey] = bscript.decompile(parsed.ins[0].script) as Buffer[];
      const { signature, hashType } = bscript.signature.decode(sigBuffer);
      assert.strictEqual(hashType, Transaction.SIGHASH_ALL);
      assert.ok(ECPair.fromPublicKey(pubkey).verify(getSignatureDigest(parsed, 0, hashType, prevOutputs), signature));
    });
  });
});

type ZcashNetwork = typeof networks.zcash | typeof networks.zcashTest;
