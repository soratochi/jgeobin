export type MatchLevel = "none" | "pref" | "muni" | "ward" | "oaza" | "chome";

export interface GeocodeCandidate {
  readonly matchLevel: Exclude<MatchLevel, "none">;
  readonly pref: string;
  readonly muni: string | null;
  readonly ward: string | null;
  readonly oaza: string | null;
  readonly chome: string | null;
  readonly lgCode: string | null;
  readonly machiazaId: number | null;
  readonly lat: number | null;
  readonly lon: number | null;
  readonly syntheticPoint: boolean;
  readonly rest: string;
}

export interface GeocodeResult
  extends Omit<GeocodeCandidate, "matchLevel" | "pref"> {
  readonly matchLevel: MatchLevel;
  readonly pref: string | null;
  readonly ambiguous: boolean;
  readonly candidates: readonly GeocodeCandidate[];
}

export interface LoadOptions {
  /** SLOT 座標全件および parentRel の最長性まで検証する（CLI・非信頼入力向け） */
  readonly strictVerify?: boolean;
  /** ヘッダの IEEE 802.3 CRC-32 チェックサムを検証する */
  readonly verifyChecksum?: boolean;
}

export interface JGeoBinHeader {
  readonly versionMajor: number;
  readonly versionMinor: number;
  readonly flags: number;
  readonly totalBytes: number;
  readonly coordScale: number;
  readonly dataDate: number;
  readonly sectionCount: number;
  readonly headerSize: number;
  readonly checksum: number;
  readonly sourceId: number;
  readonly prefCount: number;
  readonly muniCount: number;
  readonly oazaCount: number;
  readonly coordCount: number;
  readonly extCoordCount: number;
}
