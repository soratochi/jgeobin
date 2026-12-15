function isAsciiDigitCode(c: number): boolean {
  return c >= 0x30 && c <= 0x39;
}

function isFullwidthDigitCode(c: number): boolean {
  return c >= 0xff10 && c <= 0xff19;
}

function isHyphenLikeCode(c: number): boolean {
  return (
    c === 0x30fc || // ー (KATAKANA-HIRAGANA PROLONGED SOUND MARK)
    c === 0xff0d || // － (FULLWIDTH HYPHEN-MINUS)
    c === 0x2212 || // − (MINUS SIGN)
    c === 0x2010 || // ‐ (HYPHEN)
    c === 0x2015 || // ― (HORIZONTAL BAR)
    c === 0x2014 || // — (EM DASH)
    c === 0x2013 || // – (EN DASH)
    c === 0x2012 || // ‒ (FIGURE DASH)
    c === 0x2500    // ─ (BOX DRAWINGS LIGHT HORIZONTAL)
  );
}

function isIvsStart(input: string, i: number): number {
  const c = input.charCodeAt(i);
  if (c >= 0xfe00 && c <= 0xfe0f) return 1;
  if (c === 0xdb40 && i + 1 < input.length) {
    const lo = input.charCodeAt(i + 1);
    if (lo >= 0xdd00 && lo <= 0xddef) return 2;
  }
  return 0;
}

/**
 * 第1層前処理（§5.1-1）:
 *  - 変換対象文字が存在しない場合は新しい文字列を生成せずそのまま返す（ゼロアロケーション）。
 *  - 適用順序を固定：
 *      1. IVS 除去（U+FE00..U+FE0F の 1 単位、U+E0100..U+E01EF の 2 単位）
 *      2. 全角アラビア数字（０..９）の無条件半角化（0..9）
 *      3. 数字（0..9）に挟まれたハイフン・長音類を ASCII '-' へ統一
 *  - 漢数字は絶対にここで変換しない（OAZA 照合後の番号パーサ側でのみ扱う）。
 */
export function preprocessLayer1(input: string): string {
  const len = input.length;
  if (len === 0) return input;

  // 高速スキャン：変換対象がなければゼロアロケーションで即返却
  let needsTransform = false;
  for (let i = 0; i < len; i++) {
    const c = input.charCodeAt(i);
    if (isIvsStart(input, i) > 0 || isFullwidthDigitCode(c)) {
      needsTransform = true;
      break;
    }
    if (
      isHyphenLikeCode(c) &&
      i > 0 &&
      i + 1 < len &&
      isAsciiDigitCode(input.charCodeAt(i - 1)) &&
      isAsciiDigitCode(input.charCodeAt(i + 1))
    ) {
      needsTransform = true;
      break;
    }
  }
  if (!needsTransform) return input;

  // Step 1 (IVS 除去) + Step 2 (全角アラビア数字の無条件半角化)
  let s12 = "";
  for (let i = 0; i < len; i++) {
    const ivsLen = isIvsStart(input, i);
    if (ivsLen > 0) {
      i += ivsLen - 1;
      continue;
    }
    const c = input.charCodeAt(i);
    if (isFullwidthDigitCode(c)) {
      s12 += String.fromCharCode(c - 0xff10 + 0x30);
    } else {
      s12 += input[i]!;
    }
  }

  // Step 3 (数字間のハイフン・長音類を '-' へ統一)
  const len12 = s12.length;
  let hasHyphenChange = false;
  for (let i = 1; i + 1 < len12; i++) {
    if (
      isHyphenLikeCode(s12.charCodeAt(i)) &&
      isAsciiDigitCode(s12.charCodeAt(i - 1)) &&
      isAsciiDigitCode(s12.charCodeAt(i + 1))
    ) {
      hasHyphenChange = true;
      break;
    }
  }
  if (!hasHyphenChange) return s12;

  let out = "";
  for (let i = 0; i < len12; i++) {
    if (
      i > 0 &&
      i + 1 < len12 &&
      isHyphenLikeCode(s12.charCodeAt(i)) &&
      isAsciiDigitCode(s12.charCodeAt(i - 1)) &&
      isAsciiDigitCode(s12.charCodeAt(i + 1))
    ) {
      out += "-";
    } else {
      out += s12[i]!;
    }
  }
  return out;
}
