export const PREF_NAMES: readonly string[] = [
  "北海道",
  "青森県",
  "岩手県",
  "宮城県",
  "秋田県",
  "山形県",
  "福島県",
  "茨城県",
  "栃木県",
  "群馬県",
  "埼玉県",
  "千葉県",
  "東京都",
  "神奈川県",
  "新潟県",
  "富山県",
  "石川県",
  "福井県",
  "山梨県",
  "長野県",
  "岐阜県",
  "静岡県",
  "愛知県",
  "三重県",
  "滋賀県",
  "京都府",
  "大阪府",
  "兵庫県",
  "奈良県",
  "和歌山県",
  "鳥取県",
  "島根県",
  "岡山県",
  "広島県",
  "山口県",
  "徳島県",
  "香川県",
  "愛媛県",
  "高知県",
  "福岡県",
  "佐賀県",
  "長崎県",
  "熊本県",
  "大分県",
  "宮崎県",
  "鹿児島県",
  "沖縄県",
];

/** 先頭1文字ごとの都道府県インデックス一覧（高速先頭一致用） */
const PREF_BY_FIRST_CHAR = new Map<number, number[]>();
for (let i = 0; i < PREF_NAMES.length; i++) {
  const name = PREF_NAMES[i]!;
  const c0 = name.charCodeAt(0);
  let list = PREF_BY_FIRST_CHAR.get(c0);
  if (list === undefined) {
    list = [];
    PREF_BY_FIRST_CHAR.set(c0, list);
  }
  list.push(i);
}

/**
 * 入力文字列の pos 位置から都道府県名に前方一致するかを判定する。
 * 見つからない場合は -1 を返す。
 */
export function matchPrefecture(input: string, pos: number): number {
  if (pos < 0 || pos >= input.length) return -1;
  const list = PREF_BY_FIRST_CHAR.get(input.charCodeAt(pos));
  if (list === undefined) return -1;
  for (let i = 0; i < list.length; i++) {
    const prefIdx = list[i]!;
    const name = PREF_NAMES[prefIdx]!;
    if (input.startsWith(name, pos)) return prefIdx;
  }
  return -1;
}

/**
 * JIS X 0402 上位5桁整数（例: 13101）から検査数字付き 6 桁団体コード文字列（例: "131016"）を生成する。
 */
export function formatLgCode6(lgCode5: number): string {
  const s5 = String(lgCode5).padStart(5, "0");
  const sum =
    (s5.charCodeAt(0) - 0x30) * 6 +
    (s5.charCodeAt(1) - 0x30) * 5 +
    (s5.charCodeAt(2) - 0x30) * 4 +
    (s5.charCodeAt(3) - 0x30) * 3 +
    (s5.charCodeAt(4) - 0x30) * 2;
  const check = (11 - (sum % 11)) % 10;
  return `${s5}${check}`;
}
