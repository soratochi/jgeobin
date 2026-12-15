export { computeJGeoBinCrc32 } from "./core/crc32.ts";
export { DEFAULT_FOLD, applyFold, buildFoldTable } from "./core/fold.ts";
export {
  type CoordColumns,
  commonPrefixLen,
  compareSpan,
  decodeCoordInto,
  decodeSpan,
  findNoChomeAreaSlot,
  longestPrefixMatch,
  previousPrefix,
  rangeLo,
  resolveChomeSlot,
} from "./core/hotpath.ts";
export { type JGeoBinDatabase, loadJGeoBin } from "./core/loader.ts";
export { preprocessLayer1 } from "./core/normalize.ts";
export {
  type ParsedChomeToken,
  formatChomeLabel,
  isKanjiNumberChar,
  parseChomeToken,
  parseKanjiNumber,
} from "./core/chome-parser.ts";
export { PREF_NAMES, formatLgCode6, matchPrefecture } from "./core/pref.ts";
export { JGeoBinGeocoder, createGeocoder } from "./core/search.ts";
export type {
  GeocodeCandidate,
  GeocodeResult,
  JGeoBinHeader,
  LoadOptions,
  MatchLevel,
} from "./core/types.ts";
