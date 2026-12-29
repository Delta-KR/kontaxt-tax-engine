import { z } from 'zod';
import type { IncomeKindWire } from '@kontaxt/shared';

// Preserve source classification through storage, hashing and completed reports.
export const incomeKindSchema = z.enum([
  'lending', 'staking', 'airdrop', 'hardfork', 'mining',
]) satisfies z.ZodType<IncomeKindWire>;
