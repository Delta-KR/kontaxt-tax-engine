import { z } from 'zod';
import { boundedArray } from '@/lib/validation/bounded-array';
import { MAX_PREV_ENTRIES, parsedTransactionSchema } from '@/lib/validation/calculate';
import { REPORT_TRANSACTION_LIMIT, reportRequestSchema, unifiedTransactionSchema } from '@/lib/validation/report';

// Match the persisted session's limits before replacing it. In particular, a
// swap creates two unified legs, so 10,000 source fills need not fit a session.
export const binancePayloadSchema = z.object({
  calculationPipelineVersion: reportRequestSchema.shape.calculationPipelineVersion,
  newParsed: boundedArray(parsedTransactionSchema, { min: 1, max: MAX_PREV_ENTRIES }),
  allParsed: boundedArray(parsedTransactionSchema, { min: 1, max: MAX_PREV_ENTRIES }),
  allUnified: boundedArray(unifiedTransactionSchema, { min: 1, max: REPORT_TRANSACTION_LIMIT }),
  result: reportRequestSchema.shape.result,
  year: reportRequestSchema.shape.year,
  method: z.enum(['totalAverage', 'fifo', 'avg']),
});
