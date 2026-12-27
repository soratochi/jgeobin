import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_FOLD,
  applyFold,
  createGeocoder,
  matchPrefecture,
  parseChomeToken,
  parseKanjiNumber,
  preprocessLayer1,
} from "../src/index.ts";
import { endsWithChomeSuffix, isOrphanedSuffix } from "../src/core/search.ts";
import { buildMiniBinary } from "./helpers/mini-builder.ts";

describe("Layer 1 Normalization, FOLD, Pref & Chome Parser (§5.1, §5.2-6)", () => {
  it("preprocessLayer1 preserves zero-allocation on clean strings and enforces exact order without touching Kanji numerals", () => {
    const clean = "東京都千代田区霞が関1-2-1";
    assert.equal(preprocessLayer1(clean), clean);
    // IVS 1-unit (U+FE00) and 2-unit (U+E0100 = 0xDB40 0xDD00)
    assert.equal(preprocessLayer1("𠮷\uDB40\uDD00野\uFE00町１ー２"), "𠮷野町1-2");
    // Fullwidth digits + Hokkaido sen
    assert.equal(preprocessLayer1("字近文５線２号"), "字近文5線2号");
    // Kanji numerals MUST NOT be converted in Layer 1
    assert.equal(preprocessLayer1("静岡県静岡市葵区与一一丁目"), "静岡県静岡市葵区与一一丁目");
    assert.equal(preprocessLayer1("東京都八王子市"), "東京都八王子市");
    // Katakana long vowel mark NOT between digits is preserved
    assert.equal(preprocessLayer1("センター北1ー2"), "センター北1-2");
  });

  it("DEFAULT_FOLD / applyFold maps representative variants, CJK compatibility chars, keeps が/け and surrogates, and is idempotent (R5)", () => {
    for (const [src, expected] of [
      ["﨑", "崎"],
      ["髙", "高"],
      ["邊", "辺"],
      ["邉", "辺"],
      ["齋", "斎"],
      ["齊", "斎"],
      ["澤", "沢"],
      ["濱", "浜"],
      ["櫻", "桜"],
      ["國", "国"],
      ["德", "徳"],
      ["冨", "富"],
      ["ヶ", "ケ"],
      ["ヵ", "ケ"],
      ["ｹ", "ケ"],
      ["の", "ノ"],
      ["ッ", "ツ"],
      ["っ", "ツ"],
      ["福", "福"], // U+FA1B
      ["都", "都"], // U+FA26
      ["塚", "塚"], // U+FA10
      ["ａ", "A"],
      ["Ｚ", "Z"],
    ] as const) {
      assert.equal(applyFold(src), expected, `fold mismatch for ${src}`);
    }
    assert.equal(applyFold("霞が関けやき"), "霞が関けやき");
    // Surrogate pair code units remain untouched
    assert.equal(applyFold("𦚰"), "𦚰");
    // Idempotence across entire BMP
    for (let c = 0; c < 65536; c++) {
      const f1 = DEFAULT_FOLD[c]!;
      assert.equal(DEFAULT_FOLD[f1], f1, `non-idempotent fold at U+${c.toString(16)}`);
    }
  });

  it("matchPrefecture matches folded variant and CJK compatibility prefecture names (M2)", () => {
    assert.equal(matchPrefecture("德島県徳島市幸町1丁目", 0), 35);
    assert.equal(matchPrefecture("髙知県高知市本町1丁目", 0), 38);
    assert.equal(matchPrefecture("福島県福島市本町", 0), 6);
    assert.equal(matchPrefecture("東京\uFA26千代田区霞が関1丁目", 0), 12);
    assert.equal(matchPrefecture("不存在県", 0), -1);
  });

  it("parseKanjiNumber and parseChomeToken handle positional kanji, reject malformed sequences (R4), suffixes, banchi, and hyphen", () => {
    assert.equal(parseKanjiNumber("〇"), 0);
    assert.equal(parseKanjiNumber("零"), 0);
    assert.equal(parseKanjiNumber("十"), 10);
    assert.equal(parseKanjiNumber("十二"), 12);
    assert.equal(parseKanjiNumber("二十"), 20);
    assert.equal(parseKanjiNumber("二十三"), 23);
    assert.equal(parseKanjiNumber("百"), 100);
    assert.equal(parseKanjiNumber("百五"), 105);
    assert.equal(parseKanjiNumber("百十"), 110);
    assert.equal(parseKanjiNumber("二百三十四"), 234);

    // Malformed positional kanji sequences MUST be rejected
    for (const bad of ["十百", "十十", "百百", "〇十", "零十", "一〇十", "二十十", "十二十", "一二十", "二十〇", "百〇"]) {
      assert.equal(parseKanjiNumber(bad), null, `expected null for "${bad}"`);
    }

    assert.deepEqual(parseChomeToken("十二丁目3-4"), {
      kind: "explicit",
      suffixType: 1,
      num: 12,
      consumedLen: 4,
    });
    assert.deepEqual(parseChomeToken("3丁1番"), {
      kind: "explicit",
      suffixType: 2,
      num: 3,
      consumedLen: 2,
    });
    assert.deepEqual(parseChomeToken("第12地割5"), {
      kind: "explicit",
      suffixType: 3,
      num: 12,
      consumedLen: 5,
    });
    assert.deepEqual(parseChomeToken("12地割5"), {
      kind: "explicit",
      suffixType: 3,
      num: 12,
      consumedLen: 4,
    });
    assert.deepEqual(parseChomeToken("15番地2"), { kind: "banchi" });
    assert.deepEqual(parseChomeToken("15番2号"), { kind: "banchi" });
    assert.deepEqual(parseChomeToken("3-22"), { kind: "hyphen", num: 3, afterHyphenPos: 2 });
  });

  it("endsWithChomeSuffix and isOrphanedSuffix unit tests (R5)", () => {
    const encode = (s: string): { pool: Uint16Array; span: number } => {
      const pool = new Uint16Array(s.length);
      for (let i = 0; i < s.length; i++) pool[i] = s.charCodeAt(i);
      return { pool, span: ((s.length << 24) | 0) >>> 0 };
    };
    for (const pos of ["中宿1丁目", "小山田1地割", "大町東1丁"]) {
      const { pool, span } = encode(pos);
      assert.equal(endsWithChomeSuffix(pool, span), true, pos);
    }
    for (const neg of ["霞が関", "一", "丁"]) {
      const { pool, span } = encode(neg);
      assert.equal(endsWithChomeSuffix(pool, span), false, neg);
    }

    for (const orphan of ["丁目", "地割", "番地", "番", "号", "丁", "丁 ", "丁1", "丁-", "丁ー"]) {
      assert.equal(isOrphanedSuffix(orphan), true, orphan);
    }
    for (const nonOrphan of ["", "1丁目", "丁A", "公園"]) {
      assert.equal(isOrphanedSuffix(nonOrphan), false, nonOrphan);
    }
  });
});

describe("Hierarchical Geocoder (§5.2)", () => {
  const bin = buildMiniBinary({
    munis: [
      // Pref 0: Hokkaido - 札幌市 (parent city, 0) + 中央区 (ward, 1)
      {
        key: "札幌市",
        name: "札幌市",
        prefIdx: 0,
        lgCode5: 1100,
        baseLat: 430600,
        baseLon: 1413500,
        flags: 0x01,
        wardStart: 1,
        wardCount: 1,
        oazas: [],
      },
      {
        key: "中央区",
        name: "中央区",
        prefIdx: 0,
        lgCode5: 1101,
        baseLat: 430600,
        baseLon: 1413500,
        flags: 0x02,
        parentMuni: 0,
        oazas: [
          {
            key: "南1条西",
            name: "南一条西",
            suffixType: 1,
            syntheticPoint: true,
            slots: [
              { dLat: 0, dLon: 0, chomeNum: 0xffff, machiazaId: 0 },
              { dLat: 1, dLon: 1, chomeNum: 10, machiazaId: 1010 },
            ],
          },
        ],
      },
      // Pref 2: Iwate - 宮古市 (2, mixed suffixType 1 with 0xFFFE & suffixType 3 without 0xFFFE)
      {
        key: "宮古市",
        name: "宮古市",
        prefIdx: 2,
        lgCode5: 3202,
        baseLat: 396400,
        baseLon: 1419500,
        flags: 0x00,
        oazas: [
          {
            key: "小山田",
            name: "小山田",
            suffixType: 1,
            syntheticPoint: true,
            slots: [
              { dLat: 0, dLon: 0, chomeNum: 0xffff, machiazaId: 0 },
              { dLat: 5, dLon: 5, chomeNum: 1, machiazaId: 3001 },
              { dLat: 6, dLon: 6, chomeNum: 0xfffe, machiazaId: 32000 },
            ],
          },
          {
            key: "小山田",
            name: "小山田",
            suffixType: 3,
            syntheticPoint: true,
            slots: [
              { dLat: 10, dLon: 10, chomeNum: 0xffff, machiazaId: 0 },
              { dLat: 15, dLon: 15, chomeNum: 1, machiazaId: 3101 },
            ],
          },
        ],
      },
      // Pref 6: Fukushima - 福島市 (3) & 郡山市 (4, must NOT trigger county skip!)
      {
        key: "福島市",
        name: "福島市",
        prefIdx: 6,
        lgCode5: 7201,
        baseLat: 377500,
        baseLon: 1404600,
        flags: 0x00,
        oazas: [
          {
            key: "本町",
            name: "本町",
            suffixType: 0,
            slots: [{ dLat: 0, dLon: 0, chomeNum: 0xffff, machiazaId: 7101 }],
          },
        ],
      },
      {
        key: "郡山市",
        name: "郡山市",
        prefIdx: 6,
        lgCode5: 7203,
        baseLat: 374000,
        baseLon: 1403800,
        flags: 0x00,
        oazas: [
          {
            key: "駅前",
            name: "駅前",
            suffixType: 1,
            syntheticPoint: true,
            slots: [
              { dLat: 0, dLon: 0, chomeNum: 0xffff, machiazaId: 0 },
              { dLat: 1, dLon: 1, chomeNum: 1, machiazaId: 7001 },
            ],
          },
        ],
      },
      // Pref 12: Tokyo - 千代田区 (5) & 町田市 (6)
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
            key: "すずかけ",
            name: "大字すずかけ",
            suffixType: 0,
            slots: [{ dLat: 1, dLon: 1, chomeNum: 0xffff, machiazaId: 2901 }],
          },
          {
            key: "中宿",
            name: "中宿",
            suffixType: 1,
            syntheticPoint: true,
            slots: [
              { dLat: 2, dLon: 2, chomeNum: 0xffff, machiazaId: 0 },
              { dLat: 3, dLon: 3, chomeNum: 1, machiazaId: 2911 },
            ],
          },
          {
            key: "中宿1丁目",
            name: "中宿1丁目",
            suffixType: 0,
            slots: [{ dLat: 4, dLon: 4, chomeNum: 0xffff, machiazaId: 2912 }],
          },
          {
            key: "北ノ丸公園",
            name: "北の丸公園",
            suffixType: 0,
            slots: [{ dLat: 5, dLon: 5, chomeNum: 0xffff, machiazaId: 3000 }],
          },
          {
            key: "大",
            name: "大",
            suffixType: 0,
            slots: [{ dLat: 6, dLon: 6, chomeNum: 0xffff, machiazaId: 2900 }],
          },
          {
            key: "本町",
            name: "本町",
            suffixType: 0,
            slots: [{ dLat: 10, dLon: 10, chomeNum: 0xffff, machiazaId: 4001 }],
          },
          {
            key: "本町",
            name: "大字本町",
            suffixType: 0,
            slots: [{ dLat: 12, dLon: 12, chomeNum: 0xffff, machiazaId: 4002 }],
          },
          {
            key: "本町東",
            name: "本町東",
            suffixType: 1,
            syntheticPoint: true,
            slots: [
              { dLat: 20, dLon: 20, chomeNum: 0xffff, machiazaId: 0 },
              { dLat: 21, dLon: 21, chomeNum: 0, machiazaId: 5000 },
              { dLat: 23, dLon: 23, chomeNum: 3, machiazaId: 5003 },
              { dLat: 29, dLon: 29, chomeNum: 0xfffe, machiazaId: 5999 },
            ],
          },
          {
            key: "緑",
            name: "緑",
            suffixType: 1,
            syntheticPoint: true,
            slots: [
              { dLat: 30, dLon: 30, chomeNum: 0xffff, machiazaId: 0 },
              { dLat: 31, dLon: 31, chomeNum: 1, machiazaId: 6001 },
            ],
          },
          {
            key: "緑1",
            name: "緑1",
            suffixType: 0,
            slots: [{ dLat: 32, dLon: 32, chomeNum: 0xffff, machiazaId: 6010 }],
          },
          {
            key: "霞が関",
            name: "霞が関",
            suffixType: 1,
            syntheticPoint: true,
            slots: [
              { dLat: -10, dLon: 10, chomeNum: 0xffff, machiazaId: 0 },
              { dLat: -11, dLon: 11, chomeNum: 1, machiazaId: 2001 },
              { dLat: -12, dLon: 12, chomeNum: 2, machiazaId: 2002 },
            ],
          },
        ],
      },
      {
        key: "町田市",
        name: "町田市",
        prefIdx: 12,
        lgCode5: 13209,
        baseLat: 355400,
        baseLon: 1394500,
        flags: 0x00,
        oazas: [
          {
            key: "高ケ坂",
            name: "高ケ坂",
            suffixType: 0,
            slots: [{ dLat: -32768, dLon: -1, chomeNum: 0xffff, machiazaId: 53000 }],
          },
          {
            key: "高ヶ坂",
            name: "高ヶ坂",
            suffixType: 1,
            syntheticPoint: true,
            slots: [
              { dLat: 70, dLon: 46, chomeNum: 0xffff, machiazaId: 0 },
              { dLat: 70, dLon: 46, chomeNum: 1, machiazaId: 58001 },
            ],
          },
        ],
      },
      // Pref 13: Kanagawa - 横浜市 (parent city, 7) + 中区 (8) + 西区 (9)
      {
        key: "横浜市",
        name: "横浜市",
        prefIdx: 13,
        lgCode5: 14100,
        baseLat: 354500,
        baseLon: 1396300,
        flags: 0x01,
        wardStart: 8,
        wardCount: 2,
        oazas: [],
      },
      {
        key: "中区",
        name: "中区",
        prefIdx: 13,
        lgCode5: 14104,
        baseLat: 354400,
        baseLon: 1396400,
        flags: 0x02,
        parentMuni: 7,
        oazas: [
          {
            key: "みなとみらい",
            name: "みなとみらい",
            suffixType: 1,
            syntheticPoint: true,
            slots: [
              { dLat: 0, dLon: 0, chomeNum: 0xffff, machiazaId: 0 },
              { dLat: 1, dLon: 1, chomeNum: 1, machiazaId: 14001 },
            ],
          },
        ],
      },
      {
        key: "西区",
        name: "西区",
        prefIdx: 13,
        lgCode5: 14103,
        baseLat: 354600,
        baseLon: 1396200,
        flags: 0x02,
        parentMuni: 7,
        oazas: [
          {
            key: "みなとみらい",
            name: "みなとみらい",
            suffixType: 1,
            syntheticPoint: true,
            slots: [
              { dLat: 0, dLon: 0, chomeNum: 0xffff, machiazaId: 0 },
              { dLat: 2, dLon: 2, chomeNum: 1, machiazaId: 14101 },
              { dLat: 3, dLon: 3, chomeNum: 2, machiazaId: 14102 },
            ],
          },
        ],
      },
      // Pref 21: Shizuoka - 静岡市 (10) + 葵区 (11, trailing Kanji numeral "与一" + 1丁目)
      {
        key: "静岡市",
        name: "静岡市",
        prefIdx: 21,
        lgCode5: 22100,
        baseLat: 349700,
        baseLon: 1383800,
        flags: 0x01,
        wardStart: 11,
        wardCount: 1,
        oazas: [],
      },
      {
        key: "葵区",
        name: "葵区",
        prefIdx: 21,
        lgCode5: 22101,
        baseLat: 349700,
        baseLon: 1383800,
        flags: 0x02,
        parentMuni: 10,
        oazas: [
          {
            key: "与一",
            name: "与一",
            suffixType: 1,
            syntheticPoint: true,
            slots: [
              { dLat: 0, dLon: 0, chomeNum: 0xffff, machiazaId: 0 },
              { dLat: 5, dLon: 5, chomeNum: 1, machiazaId: 22001 },
            ],
          },
        ],
      },
      // Pref 22: Aichi - 蒲郡市 (12) & 豊山町 (13)
      {
        key: "蒲郡市",
        name: "蒲郡市",
        prefIdx: 22,
        lgCode5: 23214,
        baseLat: 348200,
        baseLon: 1372200,
        flags: 0x00,
        oazas: [
          {
            key: "港町",
            name: "港町",
            suffixType: 0,
            slots: [{ dLat: 0, dLon: 0, chomeNum: 0xffff, machiazaId: 23001 }],
          },
        ],
      },
      {
        key: "豊山町",
        name: "豊山町",
        prefIdx: 22,
        lgCode5: 23342,
        baseLat: 352500,
        baseLon: 1369200,
        flags: 0x00,
        oazas: [
          {
            key: "豊場",
            name: "大字豊場",
            suffixType: 0,
            slots: [{ dLat: 0, dLon: 0, chomeNum: 0xffff, machiazaId: 23101 }],
          },
        ],
      },
      // Pref 26: Osaka - 堺市 (14) + 堺区 (15, suffixType = 2 "丁")
      {
        key: "堺市",
        name: "堺市",
        prefIdx: 26,
        lgCode5: 27140,
        baseLat: 345700,
        baseLon: 1354800,
        flags: 0x01,
        wardStart: 15,
        wardCount: 1,
        oazas: [],
      },
      {
        key: "堺区",
        name: "堺区",
        prefIdx: 26,
        lgCode5: 27141,
        baseLat: 345700,
        baseLon: 1354800,
        flags: 0x02,
        parentMuni: 14,
        oazas: [
          {
            key: "大町東",
            name: "大町東",
            suffixType: 2,
            syntheticPoint: true,
            slots: [
              { dLat: 0, dLon: 0, chomeNum: 0xffff, machiazaId: 0 },
              { dLat: 2, dLon: 2, chomeNum: 3, machiazaId: 27003 },
            ],
          },
        ],
      },
      // Pref 35: Tokushima - 徳島市 (16)
      {
        key: "徳島市",
        name: "徳島市",
        prefIdx: 35,
        lgCode5: 36201,
        baseLat: 340700,
        baseLon: 1345500,
        flags: 0x00,
        oazas: [
          {
            key: "幸町",
            name: "幸町",
            suffixType: 1,
            syntheticPoint: true,
            slots: [
              { dLat: 0, dLon: 0, chomeNum: 0xffff, machiazaId: 0 },
              { dLat: 1, dLon: 1, chomeNum: 1, machiazaId: 36001 },
            ],
          },
        ],
      },
      // Pref 38: Kochi - 高知市 (17)
      {
        key: "高知市",
        name: "高知市",
        prefIdx: 38,
        lgCode5: 39201,
        baseLat: 335600,
        baseLon: 1335300,
        flags: 0x00,
        oazas: [
          {
            key: "本町",
            name: "本町",
            suffixType: 1,
            syntheticPoint: true,
            slots: [
              { dLat: 0, dLon: 0, chomeNum: 0xffff, machiazaId: 0 },
              { dLat: 1, dLon: 1, chomeNum: 1, machiazaId: 39001 },
            ],
          },
        ],
      },
    ],
  });

  const geocoder = createGeocoder(bin, { strictVerify: true, verifyChecksum: true });

  it("resolves standalone oaza, 0-chome, and 0xFFFE coexistence rules (name-only / banchi / X-Y)", () => {
    // Standalone oaza (0xFFFF) keeps rest intact
    const rStandalone = geocoder.geocode("東京都千代田区北の丸公園1-1");
    assert.equal(rStandalone.matchLevel, "oaza");
    assert.equal(rStandalone.oaza, "北の丸公園");
    assert.equal(rStandalone.machiazaId, 3000);
    assert.equal(rStandalone.syntheticPoint, false);
    assert.equal(rStandalone.rest, "1-1");

    // 0-chome
    const rZero = geocoder.geocode("東京都千代田区本町東0丁目5番");
    assert.equal(rZero.matchLevel, "chome");
    assert.equal(rZero.chome, "0丁目");
    assert.equal(rZero.machiazaId, 5000);
    assert.equal(rZero.rest, "5番");

    // 0xFFFE rule 1: name-only -> 0xFFFF synthetic head
    const rNameOnly = geocoder.geocode("東京都千代田区本町東");
    assert.equal(rNameOnly.matchLevel, "oaza");
    assert.equal(rNameOnly.machiazaId, null);
    assert.equal(rNameOnly.syntheticPoint, true);

    // 0xFFFE rule 2: direct banchi -> 0xFFFE
    const rBanchi = geocoder.geocode("東京都千代田区本町東15番地");
    assert.equal(rBanchi.matchLevel, "oaza");
    assert.equal(rBanchi.machiazaId, 5999);
    assert.equal(rBanchi.syntheticPoint, false);
    assert.equal(rBanchi.rest, "15番地");

    // 0xFFFE rule 3a: X-Y where X chome exists -> ambiguous with 2 candidates
    const rHyphenAmb = geocoder.geocode("東京都千代田区本町東3-22");
    assert.equal(rHyphenAmb.ambiguous, true);
    assert.equal(rHyphenAmb.candidates.length, 2);
    assert.equal(rHyphenAmb.candidates[0]!.machiazaId, 5003);
    assert.equal(rHyphenAmb.candidates[1]!.machiazaId, 5999);

    // Fullwidth digits + long vowel with 0xFFFE (R5)
    const rHyphenFw = geocoder.geocode("東京都千代田区本町東３ー２２");
    assert.equal(rHyphenFw.ambiguous, true);
    assert.equal(rHyphenFw.candidates.length, 2);
    assert.equal(rHyphenFw.candidates[0]!.machiazaId, 5003);
    assert.equal(rHyphenFw.candidates[1]!.machiazaId, 5999);

    // 0xFFFE rule 3b: X-Y where X chome does NOT exist -> 0xFFFE unique
    const rHyphenNoChome = geocoder.geocode("東京都千代田区本町東99-22");
    assert.equal(rHyphenNoChome.ambiguous, false);
    assert.equal(rHyphenNoChome.matchLevel, "oaza");
    assert.equal(rHyphenNoChome.machiazaId, 5999);
  });

  it("prefers explicit chome over unconsumed suffixType=0 sibling (M1) and keeps endsWithChomeSuffix coexistence", () => {
    const rMachida = geocoder.geocode("東京都町田市高ヶ坂1丁目");
    assert.equal(rMachida.matchLevel, "chome");
    assert.equal(rMachida.ambiguous, false);
    assert.equal(rMachida.oaza, "高ヶ坂");
    assert.equal(rMachida.chome, "1丁目");
    assert.equal(rMachida.machiazaId, 58001);
    assert.equal(rMachida.lat, 35.547);
    assert.equal(rMachida.lon, 139.4546);
    assert.equal(rMachida.rest, "");

    const rMachidaKanji = geocoder.geocode("東京都町田市高ヶ坂一丁目2-3");
    assert.equal(rMachidaKanji.matchLevel, "chome");
    assert.equal(rMachidaKanji.ambiguous, false);
    assert.equal(rMachidaKanji.machiazaId, 58001);
    assert.equal(rMachidaKanji.rest, "2-3");

    // endsWithChomeSuffix coexistence: "中宿"+"1丁目" (chome first) + "中宿1丁目" (oaza)
    const rNakajuku = geocoder.geocode("東京都千代田区中宿1丁目");
    assert.equal(rNakajuku.ambiguous, true);
    assert.equal(rNakajuku.candidates.length, 2);
    assert.equal(rNakajuku.candidates[0]!.matchLevel, "chome");
    assert.equal(rNakajuku.candidates[0]!.machiazaId, 2911);
    assert.equal(rNakajuku.candidates[1]!.matchLevel, "oaza");
    assert.equal(rNakajuku.candidates[1]!.machiazaId, 2912);
  });

  it("handles orphan suffix backtrack and 大字 prefix skip comparison (R5)", () => {
    const rOrphan = geocoder.geocode("東京都千代田区緑1丁目");
    assert.equal(rOrphan.matchLevel, "chome");
    assert.equal(rOrphan.oaza, "緑");
    assert.equal(rOrphan.chome, "1丁目");
    assert.equal(rOrphan.machiazaId, 6001);

    const rPrefixSkip = geocoder.geocode("東京都千代田区大字すずかけ");
    assert.equal(rPrefixSkip.matchLevel, "oaza");
    assert.equal(rPrefixSkip.oaza, "大字すずかけ");
    assert.equal(rPrefixSkip.machiazaId, 2901);
    assert.equal(rPrefixSkip.rest, "");
  });

  it("resolves variant prefecture names (M2) and IVS geocode queries (R5)", () => {
    assert.equal(geocoder.geocode("德島県徳島市幸町1丁目").machiazaId, 36001);
    assert.equal(geocoder.geocode("髙知県高知市本町1丁目").machiazaId, 39001);
    assert.equal(geocoder.geocode("福島県福島市本町").machiazaId, 7101);
    assert.equal(geocoder.geocode("東京\uFA26千代田区霞が関1丁目").machiazaId, 2001);

    const rIvs1 = geocoder.geocode("東京都千代田区霞が関\uFE00一丁目2-1");
    assert.equal(rIvs1.matchLevel, "chome");
    assert.equal(rIvs1.machiazaId, 2001);
    assert.equal(rIvs1.rest, "2-1");

    const rIvs2 = geocoder.geocode("東京都千代田区霞が関\uDB40\uDD00一丁目2-1");
    assert.equal(rIvs2.matchLevel, "chome");
    assert.equal(rIvs2.machiazaId, 2001);
    assert.equal(rIvs2.rest, "2-1");
  });

  it("handles duplicate homonyms, suffixType 2 (丁) & 3 (地割) coexistence, R3 banchi 0xFFFE priority, and trailing Kanji numeral", () => {
    // Duplicate oaza -> ambiguous: true
    const rDup = geocoder.geocode("東京都千代田区本町");
    assert.equal(rDup.ambiguous, true);
    assert.equal(rDup.candidates.length, 2);

    // Iwate mixed suffixType 1 vs 3 on same OAZA "小山田"
    const rChome = geocoder.geocode("岩手県宮古市小山田1丁目");
    assert.equal(rChome.ambiguous, false);
    assert.equal(rChome.matchLevel, "chome");
    assert.equal(rChome.machiazaId, 3001);

    const rChiwari = geocoder.geocode("岩手県宮古市小山田第1地割");
    assert.equal(rChiwari.ambiguous, false);
    assert.equal(rChiwari.matchLevel, "chome");
    assert.equal(rChiwari.chome, "第1地割");
    assert.equal(rChiwari.machiazaId, 3101);

    // Kanji & fullwidth chiwari (R5)
    assert.equal(geocoder.geocode("岩手県宮古市小山田第一地割").machiazaId, 3101);
    assert.equal(geocoder.geocode("岩手県宮古市小山田第１地割").machiazaId, 3101);

    // R3: direct banchi on mixed Iwate town MUST return only real 0xFFFE, NOT synthetic 0xFFFF from suffixType=3
    const rIwateBanchi = geocoder.geocode("岩手県宮古市小山田15番地");
    assert.equal(rIwateBanchi.ambiguous, false);
    assert.equal(rIwateBanchi.matchLevel, "oaza");
    assert.equal(rIwateBanchi.syntheticPoint, false);
    assert.equal(rIwateBanchi.machiazaId, 32000);
    assert.equal(rIwateBanchi.rest, "15番地");

    // Sakai suffixType = 2 ("丁") + kanji + ward omission (R5)
    const rCho = geocoder.geocode("大阪府堺市堺区大町東3丁");
    assert.equal(rCho.matchLevel, "chome");
    assert.equal(rCho.chome, "3丁");
    assert.equal(rCho.machiazaId, 27003);
    assert.equal(geocoder.geocode("大阪府堺市堺区大町東三丁").machiazaId, 27003);
    assert.equal(geocoder.geocode("大阪府堺市大町東3丁").machiazaId, 27003);

    // Trailing Kanji numeral + chome ("与一一丁目" and "与一1丁目")
    const rYoichi1 = geocoder.geocode("静岡県静岡市葵区与一1丁目");
    assert.equal(rYoichi1.matchLevel, "chome");
    assert.equal(rYoichi1.oaza, "与一");
    assert.equal(rYoichi1.chome, "1丁目");
    assert.equal(rYoichi1.machiazaId, 22001);

    const rYoichiKanji = geocoder.geocode("静岡県静岡市葵区与一一丁目");
    assert.equal(rYoichiKanji.matchLevel, "chome");
    assert.equal(rYoichiKanji.oaza, "与一");
    assert.equal(rYoichiKanji.chome, "1丁目");
  });

  it("handles designated city ward omission, pref omission, and county skip without breaking 郡山市/蒲郡市", () => {
    // Ward-omitted unique (2丁目 only in 西区)
    const rWardOmitUnique = geocoder.geocode("神奈川県横浜市みなとみらい2丁目");
    assert.equal(rWardOmitUnique.ambiguous, false);
    assert.equal(rWardOmitUnique.ward, "西区");
    assert.equal(rWardOmitUnique.machiazaId, 14102);

    // Pref-omitted + ward-omitted combined (R5)
    const rBothOmit = geocoder.geocode("横浜市みなとみらい2丁目");
    assert.equal(rBothOmit.pref, "神奈川県");
    assert.equal(rBothOmit.ward, "西区");
    assert.equal(rBothOmit.machiazaId, 14102);

    // Ward-omitted ambiguous (1丁目 in both 中区 and 西区)
    const rWardOmitAmb = geocoder.geocode("神奈川県横浜市みなとみらい1丁目");
    assert.equal(rWardOmitAmb.ambiguous, true);
    assert.equal(rWardOmitAmb.candidates.length, 2);

    // Pref-omitted resolution
    const rPrefOmit = geocoder.geocode("横浜市西区みなとみらい2丁目");
    assert.equal(rPrefOmit.pref, "神奈川県");
    assert.equal(rPrefOmit.ward, "西区");
    assert.equal(rPrefOmit.machiazaId, 14102);

    // County skip (西春日井郡 -> 豊山町)
    const rCounty = geocoder.geocode("愛知県西春日井郡豊山町豊場");
    assert.equal(rCounty.muni, "豊山町");
    assert.equal(rCounty.oaza, "大字豊場");

    // Non-misfire for 郡山市 and 蒲郡市
    assert.equal(geocoder.geocode("福島県郡山市駅前1丁目").muni, "郡山市");
    assert.equal(geocoder.geocode("愛知県蒲郡市港町").muni, "蒲郡市");
  });

  it("negative tests: non-existent chome/X-Y degrades to muni level and Sapporo abbreviation does not misfire", () => {
    // Non-existent chome "霞が関99丁目" MUST NOT fall back to 0xFFFF representative point
    const r99 = geocoder.geocode("東京都千代田区霞が関99丁目1-1");
    assert.equal(r99.matchLevel, "muni");
    assert.equal(r99.muni, "千代田区");
    assert.equal(r99.oaza, null);
    assert.equal(r99.rest, "霞が関99丁目1-1");

    // Non-0xFFFE non-existent X-Y also degrades to muni (R5)
    const r99Hyphen = geocoder.geocode("東京都千代田区霞が関99-1");
    assert.equal(r99Hyphen.matchLevel, "muni");
    assert.equal(r99Hyphen.oaza, null);

    // Sapporo regional abbreviation "南1西10" MUST NOT falsely resolve to "南1条西"
    const rSapporo = geocoder.geocode("北海道札幌市中央区南1西10");
    assert.equal(rSapporo.matchLevel, "ward");
    assert.equal(rSapporo.ward, "中央区");
    assert.equal(rSapporo.oaza, null);
    assert.equal(rSapporo.rest, "南1西10");
  });
});
