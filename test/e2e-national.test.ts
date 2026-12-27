import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import zlib from "node:zlib";
import { createGeocoder, decodeSpan, loadJGeoBin } from "../src/index.ts";
import { PREF_NAMES } from "../src/core/pref.ts";

const BIN_PATH = path.resolve(process.env["JGEOBIN_BIN_PATH"] ?? "./dist/jgeobin-jp-town.bin");
const BR_PATH = `${BIN_PATH}.br`;

describe("Nationwide 47-Prefecture Production Binary E2E", { skip: !fs.existsSync(BIN_PATH) }, () => {
  const binBuf = fs.existsSync(BIN_PATH) ? fs.readFileSync(BIN_PATH) : Buffer.alloc(0);
  const db = binBuf.byteLength > 0 ? loadJGeoBin(binBuf, { strictVerify: true, verifyChecksum: true }) : null!;
  const geocoder = db ? createGeocoder(db) : null!;

  it("loads nationwide binary with strictVerify + verifyChecksum and matches Brotli decompressed bytes", () => {
    assert.equal(db.header.prefCount, 47);
    assert.equal(db.header.muniCount, 1912); // 20 政令市親市すべて独立収録 (1907 + 5)
    assert.equal(db.header.extCoordCount, 1);
    assert.equal(db.header.sectionCount, 25);

    if (fs.existsSync(BR_PATH)) {
      const br = fs.readFileSync(BR_PATH);
      const decompressed = zlib.brotliDecompressSync(br);
      assert.equal(Buffer.compare(decompressed, binBuf), 0);
    }
  });

  it("resolves representative nationwide addresses including IVS, fullwidth digits, and kanji chome", () => {
    const rKasumi = geocoder.geocode("東京都千代田区霞が関一丁目2-1");
    assert.equal(rKasumi.matchLevel, "chome");
    assert.equal(rKasumi.pref, "東京都");
    assert.equal(rKasumi.muni, "千代田区");
    assert.equal(rKasumi.oaza, "霞が関");
    assert.equal(rKasumi.chome, "1丁目");
    assert.equal(rKasumi.lgCode, "131016");
    assert.equal(rKasumi.rest, "2-1");
    assert.ok(rKasumi.lat !== null && rKasumi.lat > 35.6 && rKasumi.lat < 35.7);

    // IVS 1-unit (U+FE00) and 2-unit (U+E0100 = 0xDB40 0xDD00)
    const rIvs1 = geocoder.geocode("東京都千代田区霞が関\uFE00一丁目2-1");
    assert.equal(rIvs1.matchLevel, "chome");
    assert.equal(rIvs1.machiazaId, rKasumi.machiazaId);
    assert.equal(rIvs1.rest, "2-1");

    const rIvs2 = geocoder.geocode("東京都千代田区霞が関\uDB40\uDD00一丁目2-1");
    assert.equal(rIvs2.matchLevel, "chome");
    assert.equal(rIvs2.machiazaId, rKasumi.machiazaId);
    assert.equal(rIvs2.rest, "2-1");

    // Hokkaido fullwidth digits + 5線
    const rHokkaido = geocoder.geocode("北海道旭川市字近文５線２号");
    assert.equal(rHokkaido.matchLevel, "oaza");
    assert.equal(rHokkaido.muni, "旭川市");
    assert.ok(rHokkaido.oaza !== null && rHokkaido.oaza.includes("近文"));
    assert.equal(rHokkaido.rest, "2号");
  });

  it("resolves Iwate mixed suffixType (丁目 vs 地割) on the same OAZA without conflict (incl. R3 banchi)", () => {
    const rChome = geocoder.geocode("岩手県宮古市小山田1丁目");
    assert.equal(rChome.ambiguous, false);
    assert.equal(rChome.matchLevel, "chome");
    assert.equal(rChome.oaza, "小山田");
    assert.equal(rChome.chome, "1丁目");

    const rChiwari1 = geocoder.geocode("岩手県宮古市小山田第1地割");
    assert.equal(rChiwari1.ambiguous, false);
    assert.equal(rChiwari1.matchLevel, "chome");
    assert.equal(rChiwari1.oaza, "小山田");
    assert.equal(rChiwari1.chome, "第1地割");
    assert.notEqual(rChome.machiazaId, rChiwari1.machiazaId);

    const rChiwari2 = geocoder.geocode("岩手県宮古市小山田1地割");
    assert.equal(rChiwari2.machiazaId, rChiwari1.machiazaId);

    // R3: real 0xFFFE slot prevents synthetic 0xFFFF from being mixed in
    const rBanchi = geocoder.geocode("岩手県宮古市小山田15番地");
    assert.equal(rBanchi.ambiguous, false);
    assert.equal(rBanchi.matchLevel, "oaza");
    assert.equal(rBanchi.syntheticPoint, false);
    assert.equal(rBanchi.machiazaId, 32000);
  });

  it("resolves all 3 nationwide trailing-Kanji-numeral + chome towns", () => {
    for (const [addr, expectedOaza] of [
      ["静岡県静岡市葵区与一一丁目", "与一"],
      ["静岡県静岡市葵区与一1丁目", "与一"],
      ["愛知県清須市助七一丁目", "助七"],
      ["愛知県弥富市又八一丁目", "又八"],
    ] as const) {
      const r = geocoder.geocode(addr);
      assert.equal(r.matchLevel, "chome", `Failed for ${addr}`);
      assert.equal(r.oaza, expectedOaza, `Wrong oaza for ${addr}`);
      assert.equal(r.chome, "1丁目", `Wrong chome for ${addr}`);
    }
  });

  it("resolves Sakai 丁, county skip, ward omission, pref omission, COORD_EXT, surrogate pairs, M1, M2, and 0xFFFE coexistence", () => {
    // Sakai 丁 (suffixType = 2)
    const rSakai = geocoder.geocode("大阪府堺市堺区大町東1丁");
    assert.equal(rSakai.matchLevel, "chome");
    assert.equal(rSakai.chome, "1丁");

    // County skip (西春日井郡 -> 豊山町) & non-misfire (郡山市 / 蒲郡市)
    const rCounty = geocoder.geocode("愛知県西春日井郡豊山町豊場");
    assert.equal(rCounty.muni, "豊山町");
    assert.equal(rCounty.matchLevel, "oaza");
    assert.equal(geocoder.geocode("福島県郡山市駅前1丁目").muni, "郡山市");
    assert.equal(geocoder.geocode("愛知県蒲郡市港町").muni, "蒲郡市");

    // Designated city ward omission
    const rYokohama = geocoder.geocode("神奈川県横浜市みなとみらい2丁目");
    assert.equal(rYokohama.ward, "西区");
    assert.equal(rYokohama.matchLevel, "chome");

    // Pref omission
    const rPrefOmit = geocoder.geocode("千代田区霞が関1丁目");
    assert.equal(rPrefOmit.pref, "東京都");
    assert.equal(rPrefOmit.muni, "千代田区");
    assert.equal(rPrefOmit.chome, "1丁目");

    // M2: variant & CJK compatibility prefecture names
    assert.equal(geocoder.geocode("德島県徳島市幸町1丁目").pref, "徳島県");
    assert.equal(geocoder.geocode("髙知県高知市本町1丁目").pref, "高知県");
    assert.equal(geocoder.geocode("福島県福島市本町").pref, "福島県");
    assert.equal(geocoder.geocode("東京\uFA26千代田区霞が関1丁目").pref, "東京都");

    // Only nationwide COORD_EXT record: 沖ノ鳥島
    const rOkino = geocoder.geocode("東京都小笠原村沖ノ鳥島");
    assert.equal(rOkino.matchLevel, "oaza");
    assert.equal(rOkino.lat, 20.4256);
    assert.equal(rOkino.lon, 136.0811);

    // Surrogate pair place name: 大阪府貝塚市𦚰濱 (U+266B0)
    const rSurrogate = geocoder.geocode("大阪府貝塚市𦚰濱");
    assert.equal(rSurrogate.matchLevel, "oaza");
    assert.equal(rSurrogate.oaza, "𦚰濱");

    // Approved FOLD collision (東京都町田市 高ヶ坂 / 高ケ坂)
    const rFoldCol = geocoder.geocode("東京都町田市高ヶ坂");
    assert.equal(rFoldCol.ambiguous, true);
    assert.equal(rFoldCol.candidates.length, 2);

    // M1: explicit chome on approved FOLD collision returns chome with coords and empty rest
    const rMachida1 = geocoder.geocode("東京都町田市高ヶ坂1丁目");
    assert.equal(rMachida1.matchLevel, "chome");
    assert.equal(rMachida1.oaza, "高ヶ坂");
    assert.equal(rMachida1.chome, "1丁目");
    assert.equal(rMachida1.ambiguous, false);
    assert.ok(rMachida1.lat !== null && rMachida1.lon !== null);
    assert.equal(rMachida1.rest, "");

    // R5: 0xFFFE coexistence verified directly on the nationwide binary
    let found0xFFFE = false;
    for (let m = 0; m < db.header.muniCount && !found0xFFFE; m++) {
      const pref = PREF_NAMES[db.muni.prefIdx[m]!]!;
      const isWard = (db.muni.flags[m]! & 0x02) !== 0;
      const prefix = isWard
        ? `${pref}${db.muniNames[db.muni.parentMuni[m]!]!}${db.muniNames[m]!}`
        : `${pref}${db.muniNames[m]!}`;
      for (let g = db.muni.oazaStart[m]!; g < db.muni.oazaStart[m + 1]!; g++) {
        const keySpan = db.oaza.keySpan[g]!;
        const hasDup =
          (g > db.muni.oazaStart[m]! && db.oaza.keySpan[g - 1] === keySpan) ||
          (g + 1 < db.muni.oazaStart[m + 1]! && db.oaza.keySpan[g + 1] === keySpan);
        if (hasDup || db.oaza.suffixType[g] !== 1) continue;
        let chomeVal = -1;
        let hasFFFE = false;
        for (let s = db.oaza.slotStart[g]! + 1; s < db.oaza.slotStart[g + 1]!; s++) {
          const ch = db.slot.chomeNum[s]!;
          if (ch === 0xfffe) hasFFFE = true;
          else if (ch <= 0xfffd && chomeVal < 0) chomeVal = ch;
        }
        if (hasFFFE && chomeVal >= 0) {
          const oaza = decodeSpan(db.pool, db.oaza.nameSpan[g]!);
          const rBanchi = geocoder.geocode(`${prefix}${oaza}15番地`);
          assert.equal(rBanchi.matchLevel, "oaza");
          assert.equal(rBanchi.syntheticPoint, false);
          const rHyphen = geocoder.geocode(`${prefix}${oaza}${chomeVal}-99`);
          assert.equal(rHyphen.ambiguous, true);
          assert.equal(rHyphen.candidates.length, 2);
          found0xFFFE = true;
          break;
        }
      }
    }
    assert.equal(found0xFFFE, true, "expected to find at least one 0xFFFE coexistence town");
  });

  it("enforces negative non-misfire rules and missing-coord municipality flags", () => {
    // Non-existent chome degrades to muni level
    const r99 = geocoder.geocode("東京都千代田区霞が関99丁目1-1");
    assert.equal(r99.matchLevel, "muni");
    assert.equal(r99.muni, "千代田区");
    assert.equal(r99.oaza, null);

    // Sapporo regional abbreviation does not misfire to unrelated oaza
    const rSapporo = geocoder.geocode("北海道札幌市中央区南1西10");
    assert.equal(rSapporo.matchLevel, "ward");
    assert.equal(rSapporo.ward, "中央区");
    assert.equal(rSapporo.oaza, null);

    // All-missing-coord municipality returns null lat/lon at muni level
    const rMissing = geocoder.geocode("岩手県岩泉町");
    assert.equal(rMissing.matchLevel, "muni");
    assert.equal(rMissing.muni, "岩泉町");
    assert.equal(rMissing.lat, null);
    assert.equal(rMissing.lon, null);
  });
});
