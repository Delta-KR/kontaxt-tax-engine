import type {
  ParsedTransactionWire,
  TaxMethodWire,
  TaxResultWire,
  UnifiedTransactionWire,
} from './wire';

// 업로드 이력 메타 1건 — SessionData.uploads 원소.
export interface UploadMeta {
  fileName: string;
  exchange: string;
  txCount: number;
  uploadedAt: string;
}

// 한 사람의 장부와 마지막 계산 결과를 함께 저장할 때 쓰는 모양.
export interface SessionData {
  /** Absent on legacy ledgers; set only after the server pipeline completes. */
  calculationPipelineVersion?: string;
  allParsed: ParsedTransactionWire[];
  allUnified: UnifiedTransactionWire[];
  result: TaxResultWire | null;
  year: number;
  method: TaxMethodWire;
  uploads: UploadMeta[];
}
