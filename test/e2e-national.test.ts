import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import zlib from "node:zlib";
import { createGeocoder, loadJGeoBin } from "../src/index.ts";

const BIN_PATH = path.resolve("./dist/jgeobin-jp-town.bin");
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

    // Hokkaido fullwidth digits + 5線
    const rHokkaido = geocoder.geocode("北海道旭川市字近文５線２号");
    assert.equal(rHokkaido.matchLevel, "oaza");
    assert.equal(rHokkaido.muni, "旭川市");
    assert.ok(rHokkaido.oaza !== null && rHokkaido.oaza.includes("近文"));
    assert.equal(rHokkaido.rest, "2号");
  });

  it("resolves Iwate mixed suffixType (丁目 vs 地割) on the same OAZA without conflict", () => {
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

  it("resolves Sakai 丁, county skip, ward omission, pref omission, COORD_EXT, and surrogate pairs", () => {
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
