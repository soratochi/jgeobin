# JGeoBin (`@soratochi/jgeobin`)

ゼロランタイム依存の純 TypeScript と `TypedArray` ゼロコピービューにより、日本の大字・町丁目レベル住所を **1 件あたり約 1.2 μs（83 万件/秒）** でオフライン完結ジオコーディングする高速バイナリフォーマット ＆ 検索コアライブラリです。

- **ゼロ通信・オフライン完結:** 全国 47 都道府県（1,912 自治体・132,427 町字・237,533 スロット）を Brotli 圧縮 **1.551 MiB**（展開後 5.291 MiB）に収容。
- **ゼロコピー・省メモリ:** `ArrayBuffer` へ `TypedArray` を直接マッピングし、ロード後の V8 ヒープ増分はわずか **+0.55 MiB**。
- **日本語住所の揺れに堅牢:** IVS（1/2単位）除去、全角数字・長音ハイフン統一、位取り漢数字、異体字 `FOLD`、政令市の区省略横断探索、県名省略、郡名スキップ、岩手県の丁目／地割混在、堺市「丁」、`0xFFFE` 丁目なし区域併存に対応。
- **ESM 単一出力:** `engines.node >= 22.12.0`、top-level await なし、Node.js / ブラウザ / Edge ランタイム両対応。

---

## インストールとバイナリ取得（コア v0.1.1 ／ 辞書 v0.1.0）

- **検索コア（npm）:** `npm install @soratochi/jgeobin`（ランタイム依存ゼロ・数十 KB）
- **全国辞書バイナリ（GitHub Releases）:** リリースアセットから `jgeobin-jp-town.bin.br`（1.551 MiB / `1,626,078 B`）または `jgeobin-jp-town.bin`（5.291 MiB / `5,547,752 B`）を取得して配置するか、下記 Reproducible Build 手順でデジタル庁 ABR 原典から再生成してください。
  - Release を公開すると `.github/workflows/release-assets.yml` が ABR 公式配布元から全国データを取得してビルドし、`jgeobin-jp-town.bin` / `.bin.br` / `SOURCES.json`（取得 URL・Last-Modified・SHA-256）/ `SHA256SUMS.txt` を添付します（既存タグには Actions の手動実行で添付可能。`record-sources.ts` 導入前の `v0.1.0` タグでも `main` の補助スクリプトを用いて実行可能）。
  - ヘッダの `dataDate` は ABR 町字マスター（`mt_town*.csv.zip`）の Last-Modified（JST 日付）です。手元でビルドする場合は `node --experimental-strip-types scripts/record-sources.ts --input ./data/raw/abr_all --output ./dist/SOURCES.json --head` で `SOURCES.json` を作り、`node --experimental-strip-types scripts/build-bin.ts ... --sources ./dist/SOURCES.json`（または `--data-date YYYYMMDD`）を実行します（Windows PowerShell の `npm run` は `--` を落としてフラグが npm に吸われるため、`node` を直接呼んでください）。どちらもない場合はビルド日を使わずエラーになります。
  - Release のダウンロード URL はリダイレクトされ CORS ヘッダがないため、ブラウザから直接 `fetch` せず、ビルド時に取得して同一オリジンの静的アセット（例：Cloudflare Pages、`Content-Encoding: br`）として配信してください。

## クイックスタート

### Node.js（`.bin.br` を展開して検索）

```ts
import fs from "node:fs";
import zlib from "node:zlib";
import { createGeocoder } from "@soratochi/jgeobin";

const compressed = fs.readFileSync("./jgeobin-jp-town.bin.br");
const raw = zlib.brotliDecompressSync(compressed);
const geocoder = createGeocoder(raw);

const res = geocoder.geocode("東京都千代田区霞が関一丁目２－１");
console.log(res);
// {
//   matchLevel: "chome",
//   pref: "東京都",
//   muni: "千代田区",
//   ward: null,
//   oaza: "霞が関",
//   chome: "1丁目",
//   lgCode: "131016",
//   machiazaId: 2001,
//   lat: 35.6739,
//   lon: 139.7526,
//   syntheticPoint: false,
//   rest: "2-1",
//   ambiguous: false,
//   candidates: [...]
// }
```

### ブラウザ / Edge（別アセット配信＋HTTP `Content-Encoding: br`）

```ts
import { createGeocoder } from "@soratochi/jgeobin";

const binUrl = new URL("./jgeobin-jp-town.bin", import.meta.url);
const buf = await (await fetch(binUrl)).arrayBuffer();
const geocoder = createGeocoder(buf);

const result = geocoder.geocode("神奈川県横浜市みなとみらい2丁目");
```

※非信頼バイナリを読み込む場合は、`createGeocoder(buf, { strictVerify: true, verifyChecksum: true })` を指定するだけでなく、**事前に `SHA256SUMS.txt` 等による SHA-256 検証を行ってください**。`verifyChecksum: true` の CRC-32（IEEE 802.3）は偶発的なデータ破損検出用であり、悪意ある改ざんを検出する暗号学的 MAC ではありません。

---

## 返却オブジェクト `GeocodeResult`

V8 Hidden Class を単態に保つため、全プロパティは固定形状（該当なしは `null`）で返却されます。

| フィールド | 型 | 内容 |
| :--- | :--- | :--- |
| `matchLevel` | `"none" \| "pref" \| "muni" \| "ward" \| "oaza" \| "chome"` | 確定した最深一致レベル |
| `pref` | `string \| null` | 都道府県名 |
| `muni` | `string \| null` | 市区町村名（政令市では親市名） |
| `ward` | `string \| null` | 政令市の行政区名（それ以外は `null`） |
| `oaza` | `string \| null` | 大字・町名 |
| `chome` | `string \| null` | 丁目・丁・地割表記（代表点・`0xFFFE` は `null`） |
| `lgCode` | `string \| null` | 検査数字付き 6 桁全国地方公共団体コード |
| `machiazaId` | `number \| null` | ABR 町字 ID（合成代表点または上位階層一致時は `null`） |
| `lat` / `lon` | `number \| null` | 代表点座標（度、JGD2011 / JGD2000 混在、`NO_COORD` 時は `null`） |
| `syntheticPoint` | `boolean` | 先頭代表点が配下スロット medoid の合成座標か否か |
| `rest` | `string` | 未消費の番地・建物名等 |
| `ambiguous` | `boolean` | 同順位の複数候補が存在する場合 `true` |
| `candidates` | `readonly GeocodeCandidate[]` | 候補配列（一意時は 1 件、不一致時は空配列） |

---

## 実測ベンチマーク（全国 47 都道府県・公開 API 込み）

実行環境：Node.js v22.14.0 / Windows x64 / AMD Ryzen 7 5700U（詳細：[docs/benchmark-report.md](docs/benchmark-report.md)）。

> **注記（v0.1.1）:** 下表の数値は **v0.1.0 時点**（`.bin.br` `1,629,775 B`、旧 `scripts/bench.ts` 母集団：先頭 28 都道府県・実区省略 1.32%・実降格 0.77%）の Windows x64 実測値です。v0.1.1 で `scripts/bench.ts` の母集団を全 47 都道府県均等・実区省略 10%・実降格 5% に是正済みのため、**新母集団での Windows 環境再計測が必要です**（現在の Release `v0.1.0` 配布 `.bin.br` アセットは `1,626,078 B` / `1.551 MiB`）。

| 計測項目 | 実測値（v0.1.0 時点） |
| :--- | ---: |
| バイナリサイズ（非圧縮 / Brotli q11） | **5.291 MiB** / **1.554 MiB**（Release v0.1.0 実アセットは **1.551 MiB**） |
| コールドスタート（Brotli 展開 / `loadJGeoBin` 通常ロード） | **27.92 ms** / **17.60 ms** |
| ロード後メモリ増分（`heapUsed` / `rss`） | **+0.55 MiB** / **+0.74 MiB** |
| 単発検索レイテンシ（標準住所 p50 / p95 / p99） | **0.90 μs** / **2.10 μs** / **2.20 μs** |
| 単発検索レイテンシ（区省略横断 p50 / 県名省略 p50） | **2.20 μs** / **0.80 μs** |
| 10 万件混合バッチ（旧母集団：標準・全角・区省略・県省略・不一致） | **119.8 ms（1.20 μs / 件、834,601 件 / 秒）** |
| 全国全件ラウンドトリップ（237,533 スロット） | **237,533 / 237,533 通過（100.00%）** |

---

## Reproducible Build（全国バイナリの再生成）

デジタル庁「アドレス・ベース・レジストリ」の全国町字マスター（`mt_town_all.csv.zip`）および都道府県別位置参照拡張（`mt_town_pos_pref01..47.csv.zip`）を `./data/raw/abr_all` に配置し、以下を実行します（Windows PowerShell でもそのまま動作する `node` 直接呼び出し形式）。

```bash
node --experimental-strip-types scripts/record-sources.ts --input ./data/raw/abr_all --output ./dist/SOURCES.json --head
node --experimental-strip-types scripts/build-bin.ts --input ./data/raw/abr_all --output ./dist/jgeobin-jp-town.bin --allowlist ./config/approved-collisions.json --sources ./dist/SOURCES.json --brotli
npm run typecheck
npm run test:all
npm run bench
```

※オフライン等で HTTP HEAD が届かない場合や固定日付で再生成する場合は、`--sources ./dist/SOURCES.json` の代わりに `--data-date YYYYMMDD` を指定してください。`curl -D ./data/raw/abr_all/_headers/<ファイル名>.txt` でヘッダを保存済みなら `--head` は不要です。  
※国交省「位置参照情報」等の外部座標 CSV で欠損座標を補完する場合は `--supplement-pos <dir>` を指定できます。バイナリ仕様の詳細は [docs/format-spec.md](docs/format-spec.md) を参照してください。

---

## 出典・ライセンス

GitHub Releases で配布している全国住所バイナリデータ（npm パッケージ `@soratochi/jgeobin` には同梱されません）は、デジタル庁「アドレス・ベース・レジストリ」を加工して作成しています。詳細は [ATTRIBUTION.md](ATTRIBUTION.md) を参照してください。
