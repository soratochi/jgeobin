import assert from "node:assert/strict";
import { test } from "node:test";
import { abrUrlFor, dataDateFromFiles, httpDateToJstYmd, isTownMasterFile, isValidYmd } from "../src/builder/sources.ts";
import { buildJGeoBinFromAbr } from "../src/builder/build.ts";

const rec = (file: string, lastModified: string | null) => ({ file, url: abrUrlFor(file), lastModified, etag: null, bytes: 1, sha256: "" });

test("abrUrlFor maps ABR file names to official URLs", () => {
  assert.equal(abrUrlFor("mt_town_all.csv.zip"), "https://data.address-br.digital.go.jp/mt_town/mt_town_all.csv.zip");
  assert.equal(abrUrlFor("mt_town_pref13.csv.zip"), "https://data.address-br.digital.go.jp/mt_town/pref/mt_town_pref13.csv.zip");
  assert.equal(abrUrlFor("mt_town_pos_pref01.csv.zip"), "https://data.address-br.digital.go.jp/mt_town_pos/pref/mt_town_pos_pref01.csv.zip");
  assert.equal(abrUrlFor("other.zip"), null);
});

test("httpDateToJstYmd converts to the JST calendar date", () => {
  assert.equal(httpDateToJstYmd("Mon, 27 Oct 2025 14:59:59 GMT"), 20251027);
  assert.equal(httpDateToJstYmd("Mon, 27 Oct 2025 15:00:00 GMT"), 20251028);
  assert.equal(httpDateToJstYmd("not a date"), null);
});

test("dataDateFromFiles uses the newest town-master Last-Modified only", () => {
  const files = [
    rec("mt_town_all.csv.zip", "Wed, 03 Dec 2025 01:00:00 GMT"),
    rec("mt_town_pos_pref01.csv.zip", "Fri, 12 Dec 2025 01:00:00 GMT"),
  ];
  assert.equal(dataDateFromFiles(files), 20251203);
  assert.equal(dataDateFromFiles([rec("mt_town_pos_pref01.csv.zip", "Fri, 12 Dec 2025 01:00:00 GMT")]), null);
});

test("isTownMasterFile matches relative subdirectory paths (R6)", () => {
  assert.ok(isTownMasterFile("mt_town_all.csv.zip"));
  assert.ok(isTownMasterFile("sub/mt_town_all.csv.zip"));
  assert.ok(isTownMasterFile("sub\\mt_town_pref13.csv"));
  assert.ok(!isTownMasterFile("sub/mt_town_pos_pref13.csv.zip"));
});

test("buildJGeoBinFromAbr rejects missing or invalid dataDate (R6)", () => {
  assert.throws(
    () => buildJGeoBinFromAbr({ inputDir: "./data/raw", dataDate: 20251332 }),
    /Invalid dataDate/,
  );
  assert.throws(
    () => buildJGeoBinFromAbr({ inputDir: "./data/raw", dataDate: Number.NaN }),
    /Invalid dataDate/,
  );
});

test("isValidYmd", () => {
  assert.ok(isValidYmd(20251203));
  assert.ok(!isValidYmd(20251332));
  assert.ok(!isValidYmd(2025123));
});
