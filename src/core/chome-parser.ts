const KANJI_DIGITS: Readonly<Record<string, number>> = {
  "〇": 0,
  "零": 0,
  "一": 1,
  "二": 2,
  "三": 3,
  "四": 4,
  "五": 5,
  "六": 6,
  "七": 7,
  "八": 8,
  "九": 9,
};

export function isKanjiNumberChar(ch: string): boolean {
  return ch === "十" || ch === "百" || KANJI_DIGITS[ch] !== undefined;
}

/**
 * 位取り漢数字（一〜九、十、十二、二十、二十三、百五 等）および連番漢数字（〇、一二 等）を非負整数へ変換する。
 * 変換不能または 0..65533 の範囲外なら null を返す。
 */
export function parseKanjiNumber(str: string): number | null {
  if (str.length === 0) return null;
  let val = 0;
  if (str.includes("十") || str.includes("百")) {
    let seenHyaku = false;
    let seenJu = false;
    let digit: number | null = null;
    for (let i = 0; i < str.length; i++) {
      const ch = str[i]!;
      if (ch === "百") {
        if (seenHyaku || seenJu || digit === 0) return null;
        val += (digit ?? 1) * 100;
        digit = null;
        seenHyaku = true;
      } else if (ch === "十") {
        if (seenJu || digit === 0) return null;
        val += (digit ?? 1) * 10;
        digit = null;
        seenJu = true;
      } else {
        const d = KANJI_DIGITS[ch];
        if (d === undefined || d === 0 || digit !== null) return null;
        digit = d;
      }
    }
    val += digit ?? 0;
  } else {
    for (let i = 0; i < str.length; i++) {
      const d = KANJI_DIGITS[str[i]!];
      if (d === undefined) return null;
      val = val * 10 + d;
    }
  }
  return Number.isInteger(val) && val >= 0 && val <= 0xfffd ? val : null;
}

export type ParsedChomeToken =
  | { readonly kind: "empty" }
  | {
      readonly kind: "explicit";
      readonly suffixType: 1 | 2 | 3;
      readonly num: number;
      readonly consumedLen: number;
    }
  | { readonly kind: "banchi" }
  | {
      readonly kind: "hyphen";
      readonly num: number;
      readonly afterHyphenPos: number;
    }
  | { readonly kind: "other" };

function isAsciiDigit(c: number): boolean {
  return c >= 0x30 && c <= 0x39;
}

/**
 * OAZA 一致確定後の残余文字列の先頭から番号トークンと接尾辞を解析する（§5.2-6）。
 *
 * - 「丁目」を「丁」より先に 1 トークンとして識別する。
 * - 「地割」の場合は数字前の「第」を任意受理する。
 * - 数値直後が「番」「番地」「号」の場合は丁目として消費せず kind: "banchi" を返す。
 * - ハイフン省略表記 "X-Y"（X: ASCII数字列, 直後 '-', その後ろに ASCII数字）は kind: "hyphen" を返す。
 */
export function parseChomeToken(rem: string): ParsedChomeToken {
  if (rem.length === 0) return { kind: "empty" };

  let pos = 0;
  let hasDai = false;
  if (rem.charCodeAt(0) === 0x7b2c /* 第 */) {
    hasDai = true;
    pos = 1;
  }

  if (pos >= rem.length) return { kind: "other" };

  // 数値部の読み取り（ASCII 数字列 または 漢数字列）
  let num: number | null = null;
  let isAsciiNum = false;
  let numEnd = pos;

  if (isAsciiDigit(rem.charCodeAt(pos))) {
    isAsciiNum = true;
    while (numEnd < rem.length && isAsciiDigit(rem.charCodeAt(numEnd))) numEnd++;
    const parsed = Number(rem.slice(pos, numEnd));
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 0xfffd) {
      num = parsed;
    }
  } else if (isKanjiNumberChar(rem[pos]!)) {
    while (numEnd < rem.length && isKanjiNumberChar(rem[numEnd]!)) numEnd++;
    num = parseKanjiNumber(rem.slice(pos, numEnd));
  } else {
    return { kind: "other" };
  }

  // 接尾辞チェック（「丁目」を「丁」より先に識別）
  if (rem.startsWith("地割", numEnd)) {
    if (num === null) return { kind: "other" };
    return { kind: "explicit", suffixType: 3, num, consumedLen: numEnd + 2 };
  }

  // 「第」は地割専用。地割以外で「第」が付いていたら番号トークンとしない
  if (hasDai) return { kind: "other" };

  if (rem.startsWith("丁目", numEnd)) {
    if (num === null) return { kind: "other" };
    return { kind: "explicit", suffixType: 1, num, consumedLen: numEnd + 2 };
  }
  if (rem.startsWith("丁", numEnd)) {
    if (num === null) return { kind: "other" };
    return { kind: "explicit", suffixType: 2, num, consumedLen: numEnd + 1 };
  }

  // 数値直後が「番地」「番」「号」なら丁目として消費しない（直接番地）
  if (
    rem.startsWith("番地", numEnd) ||
    rem.startsWith("番", numEnd) ||
    rem.startsWith("号", numEnd)
  ) {
    return { kind: "banchi" };
  }

  // ハイフン省略表記 "X-Y"（X は ASCII 数字、直後 '-'、その後ろに ASCII 数字）
  if (
    isAsciiNum &&
    num !== null &&
    numEnd + 1 < rem.length &&
    rem.charCodeAt(numEnd) === 0x2d /* '-' */ &&
    isAsciiDigit(rem.charCodeAt(numEnd + 1))
  ) {
    return { kind: "hyphen", num, afterHyphenPos: numEnd + 1 };
  }

  return { kind: "other" };
}

export function formatChomeLabel(suffixType: number, num: number): string {
  if (suffixType === 1) return `${num}丁目`;
  if (suffixType === 2) return `${num}丁`;
  if (suffixType === 3) return `第${num}地割`;
  return String(num);
}
