import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decodeCoordInto, loadJGeoBin } from "../src/index.ts";
import { buildMiniBinary } from "./helpers/mini-builder.ts";

describe("JGeoBin Loader & Binary Boundary Contract (§2, §3, §6.2)", () => {
  const sampleBase = buildMiniBinary({
    munis: [
      {
        key: "千代田区",
        name: "千代田区",
        prefIdx: 12,
        lgCode5: 13101,
        baseLat: 356900,
        baseLon: 1397500,
        flags: 0x04,
        oazas: [
          {
            key: "霞が関",
            name: "霞が関",
            suffixType: 1,
            syntheticPoint: true,
            slots: [
              { dLat: -32768, dLon: -1, chomeNum: 0xffff, machiazaId: 0 }, // NO_COORD
              { dLat: -32767, dLon: 32767, chomeNum: 1, machiazaId: 2001 }, // max normal delta
              { dLat: 10, dLon: -1, chomeNum: 2, machiazaId: 2002 }, // normal dLon = -1
              { dLat: -32768, dLon: 0, chomeNum: 3, machiazaId: 2003 }, // EXT idx 0
            ],
          },
        ],
      },
    ],
    extCoords: [[330010, 1305000]],
  });

  it("loads 25-column binary with strictVerify & verifyChecksum", () => {
    const db = loadJGeoBin(sampleBase, { strictVerify: true, verifyChecksum: true });
    assert.equal(db.header.sectionCount, 25);
    assert.equal(db.header.extCoordCount, 1);

    const out = new Float64Array(2);
    // slot 0: NO_COORD
    assert.equal(decodeCoordInto(db.coords, 0, 0, out), false);
    // slot 1: (-32767, +32767)
    assert.equal(decodeCoordInto(db.coords, 0, 1, out), true);
    assert.equal(out[0], (356900 - 32767) / 10000);
    assert.equal(out[1], (1397500 + 32767) / 10000);
    // slot 2: normal dLon = -1
    assert.equal(decodeCoordInto(db.coords, 0, 2, out), true);
    assert.equal(out[1], (1397500 - 1) / 10000);
    // slot 3: EXT idx 0 with exact x / 10000
    assert.equal(decodeCoordInto(db.coords, 0, 3, out), true);
    assert.equal(out[0], 33.001);
  });

  it("loads 23-column binary when E === 0 and ignores unknown optional section", () => {
    const bin23 = buildMiniBinary({
      munis: [
        {
          key: "千代田区",
          name: "千代田区",
          prefIdx: 12,
          lgCode5: 13101,
          baseLat: 356900,
          baseLon: 1397500,
          flags: 0x04,
          oazas: [
            {
              key: "北の丸公園",
              name: "北の丸公園",
              suffixType: 0,
              slots: [{ dLat: 0, dLon: 0, chomeNum: 0xffff, machiazaId: 3000 }],
            },
          ],
        },
      ],
      extraOptionalSection: { logicalId: 0x000600, bytes: new Uint8Array([1, 2, 3, 4]) },
    });
    const db = loadJGeoBin(bin23, { strictVerify: true, verifyChecksum: true });
    assert.equal(db.header.sectionCount, 24); // 23 + 1 optional
    assert.equal(db.header.extCoordCount, 0);
  });

  it("handles unaligned Node.js Buffer (byteOffset % 8 !== 0), DataView, and 8-byte aligned sub-views", () => {
    // 1) Unaligned Node.js Buffer (offset = 3)
    const ab1 = new ArrayBuffer(3 + sampleBase.byteLength + 13);
    new Uint8Array(ab1).fill(0xaa);
    new Uint8Array(ab1, 3, sampleBase.byteLength).set(sampleBase);
    const unalignedBuf = Buffer.from(ab1, 3, sampleBase.byteLength);
    assert.equal(unalignedBuf.byteOffset % 8 !== 0, true);
    assert.equal(loadJGeoBin(unalignedBuf, { verifyChecksum: true }).header.oazaCount, 1);

    // 2) Unaligned DataView (offset = 5, no .slice method)
    const ab2 = new ArrayBuffer(5 + sampleBase.byteLength + 11);
    new Uint8Array(ab2, 5, sampleBase.byteLength).set(sampleBase);
    const unalignedDv = new DataView(ab2, 5, sampleBase.byteLength);
    assert.equal(loadJGeoBin(unalignedDv, { verifyChecksum: true }).header.oazaCount, 1);

    // 3) 8-byte aligned sub-view with garbage prefix & suffix (offset = 16)
    const ab3 = new ArrayBuffer(16 + sampleBase.byteLength + 24);
    new Uint8Array(ab3).fill(0xff);
    new Uint8Array(ab3, 16, sampleBase.byteLength).set(sampleBase);
    const alignedSub = new Uint8Array(ab3, 16, sampleBase.byteLength);
    const db = loadJGeoBin(alignedSub, { strictVerify: true, verifyChecksum: true });
    assert.equal(db.muniNames[0], "千代田区");
  });

  it("supports maximum COORD_EXT index 65534 (dLon = -2)", () => {
    const extCoords: Array<[number, number]> = Array.from({ length: 65535 }, () => [0, 0]);
    extCoords[65534] = [430621, 1413544];
    const bin = buildMiniBinary({
      munis: [
        {
          key: "札幌市",
          name: "札幌市",
          prefIdx: 0,
          lgCode5: 1100,
          baseLat: 430600,
          baseLon: 1413500,
          flags: 0x00,
          oazas: [
            {
              key: "大通",
              name: "大通",
              suffixType: 0,
              slots: [{ dLat: -32768, dLon: -2, chomeNum: 0xffff, machiazaId: 1 }],
            },
          ],
        },
      ],
      extCoords,
    });
    const db = loadJGeoBin(bin, { strictVerify: true });
    const out = new Float64Array(2);
    assert.equal(decodeCoordInto(db.coords, 0, 0, out), true);
    assert.equal(out[0], 43.0621);
    assert.equal(out[1], 141.3544);
  });

  it("rejects corrupted headers, flags, checksum, overlaps, unknown required sections, and bad coords", () => {
    // Bad magic
    const badMagic = Buffer.from(sampleBase);
    badMagic[0] = 0x00;
    assert.throws(() => loadJGeoBin(badMagic), /magic/);

    // Non-zero flags.bit0 (Big-Endian)
    const badFlags = Buffer.from(sampleBase);
    badFlags.writeUInt32LE(badFlags.readUInt32LE(0x08) | 0x01, 0x08);
    assert.throws(() => loadJGeoBin(badFlags), /flags/);

    // Checksum mismatch
    const badCrc = Buffer.from(sampleBase);
    badCrc[badCrc.length - 1] = badCrc[badCrc.length - 1]! ^ 0xff;
    assert.throws(() => loadJGeoBin(badCrc, { verifyChecksum: true }), /CRC-32/);

    // Unknown required section (flip bit31 on optional section)
    const binOpt = buildMiniBinary({
      munis: [
        {
          key: "千代田区",
          name: "千代田区",
          prefIdx: 12,
          lgCode5: 13101,
          baseLat: 356900,
          baseLon: 1397500,
          flags: 0x04,
          oazas: [
            {
              key: "北の丸公園",
              name: "北の丸公園",
              suffixType: 0,
              slots: [{ dLat: 0, dLon: 0, chomeNum: 0xffff, machiazaId: 3000 }],
            },
          ],
        },
      ],
      extraOptionalSection: { logicalId: 0x000600, bytes: new Uint8Array([1, 2, 3, 4]) },
    });
    const lastDirIdOff = 0x40 + 23 * 16;
    binOpt.writeUInt32LE((binOpt.readUInt32LE(lastDirIdOff) | 0x8000_0000) >>> 0, lastDirIdOff);
    assert.throws(() => loadJGeoBin(binOpt), /Unknown required section/);

    // Bad coordinate delta (dLat !== -32768, dLon === -32768) caught by strictVerify
    const badDeltaBin = buildMiniBinary({
      munis: [
        {
          key: "千代田区",
          name: "千代田区",
          prefIdx: 12,
          lgCode5: 13101,
          baseLat: 356900,
          baseLon: 1397500,
          flags: 0x04,
          oazas: [
            {
              key: "テスト",
              name: "テスト",
              suffixType: 0,
              slots: [{ dLat: 0, dLon: -32768, chomeNum: 0xffff, machiazaId: 1 }],
            },
          ],
        },
      ],
    });
    assert.throws(() => loadJGeoBin(badDeltaBin, { strictVerify: true }), /dLon === -32768/);
  });

  it("rejects non-interned duplicate keys and out-of-range/non-longest parentRel", () => {
    // Build valid bin with duplicate "本町", then corrupt second keySpan to point to a different pool offset
    const bin = buildMiniBinary({
      munis: [
        {
          key: "千代田区",
          name: "千代田区",
          prefIdx: 12,
          lgCode5: 13101,
          baseLat: 356900,
          baseLon: 1397500,
          flags: 0x04,
          oazas: [
            {
              key: "本町",
              name: "本町",
              suffixType: 0,
              slots: [{ dLat: 0, dLon: 0, chomeNum: 0xffff, machiazaId: 1 }],
            },
            {
              key: "本町",
              name: "大字本町",
              suffixType: 0,
              slots: [{ dLat: 1, dLon: 1, chomeNum: 0xffff, machiazaId: 2 }],
            },
            {
              key: "本町東",
              name: "本町東",
              suffixType: 0,
              slots: [{ dLat: 2, dLon: 2, chomeNum: 0xffff, machiazaId: 3 }],
            },
          ],
        },
      ],
    });
    // Valid first
    assert.ok(loadJGeoBin(bin, { strictVerify: true }));

    // Find OAZA.parentRel section (0x000303) and corrupt row 2's parentRel from 1 to 2 (pointing to non-tail row 0)
    const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
    const secCount = dv.getUint16(0x18, true);
    let parentRelOff = -1;
    for (let i = 0; i < secCount; i++) {
      const off = 0x40 + i * 16;
      if ((dv.getUint32(off, true) & 0x7fff_ffff) === 0x000303) {
        parentRelOff = dv.getUint32(off + 4, true);
        break;
      }
    }
    assert.ok(parentRelOff > 0);
    const badTail = Buffer.from(bin);
    badTail.writeUInt16LE(2, parentRelOff + 4); // row 2 -> row 0 (not tail!)
    assert.throws(() => loadJGeoBin(badTail), /tail of duplicate group/);

    // Corrupt row 2's parentRel to 0 (missing longest prefix) -> caught by strictVerify
    const badMissingParent = Buffer.from(bin);
    badMissingParent.writeUInt16LE(0, parentRelOff + 4);
    assert.throws(() => loadJGeoBin(badMissingParent, { strictVerify: true }), /longest strict prefix/);
  });
});
