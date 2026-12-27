import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  PREF_NAMES,
  createGeocoder,
  decodeCoordInto,
  decodeSpan,
  formatChomeLabel,
  formatLgCode6,
  loadJGeoBin,
} from "../src/index.ts";

const BIN_PATH = path.resolve(process.env["JGEOBIN_BIN_PATH"] ?? "./dist/jgeobin-jp-town.bin");

describe("Nationwide Full Roundtrip (All MUNI / OAZA / SLOT)", { skip: !fs.existsSync(BIN_PATH) }, () => {
  it("roundtrips every single OAZA and SLOT in dist/jgeobin-jp-town.bin", () => {
    const binBuf = fs.readFileSync(BIN_PATH);
    const db = loadJGeoBin(binBuf, { strictVerify: true, verifyChecksum: true });
    const geocoder = createGeocoder(db);
    const scratch = new Float64Array(2);

    const M = db.header.muniCount;
    let totalSlots = 0;
    let passedSlots = 0;
    let ambiguousPasses = 0;
    let chomeSlots = 0;
    let chomeDemotions = 0;
    const failures: string[] = [];

    const t0 = performance.now();

    for (let m = 0; m < M; m++) {
      const oStart = db.muni.oazaStart[m]!;
      const oEnd = db.muni.oazaStart[m + 1]!;
      if (oStart >= oEnd) continue;

      const pref = PREF_NAMES[db.muni.prefIdx[m]!]!;
      const isWard = (db.muni.flags[m]! & 0x02) !== 0;
      const muniPrefix = isWard
        ? `${pref}${db.muniNames[db.muni.parentMuni[m]!]!}${db.muniNames[m]!}`
        : `${pref}${db.muniNames[m]!}`;
      const expectedLgCode = formatLgCode6(db.muni.lgCode5[m]!);

      for (let g = oStart; g < oEnd; g++) {
        const oazaName = decodeSpan(db.pool, db.oaza.nameSpan[g]!);
        const suffixType = db.oaza.suffixType[g]!;
        const isSyntheticGroup = (db.oaza.flags[g]! & 0x01) !== 0;
        const sStart = db.oaza.slotStart[g]!;
        const sEnd = db.oaza.slotStart[g + 1]!;

        for (let s = sStart; s < sEnd; s++) {
          totalSlots++;
          const chomeNum = db.slot.chomeNum[s]!;
          const isExplicitChome = chomeNum <= 0xfffd;
          let query: string;
          if (chomeNum === 0xffff) {
            query = `${muniPrefix}${oazaName}`;
          } else if (chomeNum === 0xfffe) {
            query = `${muniPrefix}${oazaName}1番地`;
          } else {
            chomeSlots++;
            query = `${muniPrefix}${oazaName}${formatChomeLabel(suffixType, chomeNum)}`;
          }

          const isSyntheticHead = s === sStart && isSyntheticGroup;
          const rawId = db.slot.machiazaId[s]!;
          const expectedId = isSyntheticHead || rawId === 0 ? null : rawId;
          const hasCoord = decodeCoordInto(db.coords, m, s, scratch);
          const expectedLat = hasCoord ? scratch[0]! : null;
          const expectedLon = hasCoord ? scratch[1]! : null;

          const res = geocoder.geocode(query);
          if (isExplicitChome && res.matchLevel !== "chome") {
            chomeDemotions++;
            if (failures.length < 20) {
              failures.push(`DEMOTION q="${query}" topLevel=${res.matchLevel} oaza=${res.oaza} rest="${res.rest}"`);
            }
          }

          let ok = false;
          if (res.ambiguous) {
            ok = res.candidates.some(
              (c) =>
                c.lgCode === expectedLgCode &&
                c.machiazaId === expectedId &&
                c.lat === expectedLat &&
                c.lon === expectedLon,
            );
            if (ok) ambiguousPasses++;
          } else {
            ok =
              res.lgCode === expectedLgCode &&
              res.machiazaId === expectedId &&
              res.lat === expectedLat &&
              res.lon === expectedLon;
          }

          if (ok) {
            passedSlots++;
          } else if (failures.length < 20) {
            failures.push(
              `q="${query}" expected=(lg=${expectedLgCode},id=${expectedId},lat=${expectedLat},lon=${expectedLon}) ` +
                `got=(lvl=${res.matchLevel},amb=${res.ambiguous},lg=${res.lgCode},id=${res.machiazaId},lat=${res.lat},lon=${res.lon},rest="${res.rest}")`,
            );
          }
        }
      }
    }

    const elapsedMs = performance.now() - t0;
    console.log(
      `[Roundtrip] passed=${passedSlots}/${totalSlots} (ambiguous=${ambiguousPasses}), ` +
        `chomeSlots=${chomeSlots}, chomeDemotions=${chomeDemotions}, ` +
        `failed=${totalSlots - passedSlots}, elapsed=${elapsedMs.toFixed(1)}ms (${((elapsedMs * 1000) / totalSlots).toFixed(2)} us/query)`,
    );
    if (failures.length > 0) {
      console.error("First failures:\n" + failures.join("\n"));
    }
    assert.equal(passedSlots, totalSlots, `Failed ${totalSlots - passedSlots} / ${totalSlots} slots`);
    assert.equal(chomeDemotions, 0, `Expected 0 explicit chome top-level demotions, got ${chomeDemotions}`);
  });
});
