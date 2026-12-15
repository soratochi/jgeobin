/**
 * 第2層 FOLD 写像表（Uint16Array(65536) / 128 KiB）を構築する。
 *
 * §5.1-2 契約:
 *  - 英字全角・半角小文字 -> 半角大文字 (A..Z)
 *  - 全角アラビア数字 ０..９ -> 半角 0..9
 *  - ヶ / ヵ / ｹ -> ケ、の -> ノ、ッ / っ -> ツ
 *  - CJK 互換漢字 (U+F900..U+FAFF) の BMP 単一文字 NFC 展開 + 代表異体字
 *  - ひらがな「が」「け」、すべての漢数字、サロゲート領域 (0xD800..0xDFFF) は恒等写像
 */
export function buildFoldTable(): Uint16Array {
  const fold = new Uint16Array(65536);
  for (let i = 0; i < 65536; i++) {
    fold[i] = i;
  }

  // ASCII a..z -> A..Z
  for (let c = 0x61; c <= 0x7a; c++) fold[c] = c - 0x20;
  // Fullwidth A..Z -> ASCII A..Z
  for (let c = 0xff21; c <= 0xff3a; c++) fold[c] = c - 0xff21 + 0x41;
  // Fullwidth a..z -> ASCII A..Z
  for (let c = 0xff41; c <= 0xff5a; c++) fold[c] = c - 0xff41 + 0x41;
  // Fullwidth 0..9 -> ASCII 0..9
  for (let c = 0xff10; c <= 0xff19; c++) fold[c] = c - 0xff10 + 0x30;

  // CJK Compatibility Ideographs (U+F900..U+FAFF) -> BMP single code unit NFC
  for (let c = 0xf900; c <= 0xfaff; c++) {
    const nfc = String.fromCharCode(c).normalize("NFC");
    if (nfc.length === 1) {
      fold[c] = nfc.charCodeAt(0);
    }
  }

  const pairs: readonly (readonly [string, string])[] = [
    ["ヶ", "ケ"],
    ["ヵ", "ケ"],
    ["ｹ", "ケ"],
    ["の", "ノ"],
    ["ッ", "ツ"],
    ["っ", "ツ"],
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
  ];
  for (let i = 0; i < pairs.length; i++) {
    const pair = pairs[i]!;
    fold[pair[0].charCodeAt(0)] = pair[1].charCodeAt(0);
  }

  // 除外契約の明示的保証: ひらがな「が」「け」・サロゲート領域は恒等写像
  fold["が".charCodeAt(0)] = "が".charCodeAt(0);
  fold["け".charCodeAt(0)] = "け".charCodeAt(0);
  for (let c = 0xd800; c <= 0xdfff; c++) {
    fold[c] = c;
  }

  return fold;
}

export const DEFAULT_FOLD: Uint16Array = buildFoldTable();

export function applyFold(input: string, fold: Uint16Array = DEFAULT_FOLD): string {
  const len = input.length;
  let changed = false;
  for (let i = 0; i < len; i++) {
    const c = input.charCodeAt(i);
    if (fold[c] !== c) {
      changed = true;
      break;
    }
  }
  if (!changed) return input;
  let out = "";
  for (let i = 0; i < len; i++) {
    out += String.fromCharCode(fold[input.charCodeAt(i)]!);
  }
  return out;
}
