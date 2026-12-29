import { z } from 'zod';

// zod 배열은 모든 원소를 검사하고 실패한 원소마다 issue 를 남긴다 (GHSA-mrhx-c7xc-m3w5).
// zod 4.6.6 은 .max() 를 넘는 배열을 원소 검사 전에 거르지만, wire 배열은 중첩된다.
// 실현손익 10,000건 × 소비 lot 1,000건이면 4.5MB 요청 안에 실패 원소 수백만 개가 들어간다.
//
// 이 배열은 길이를 먼저 확인하고 첫 번째 잘못된 원소에서 멈춘다. 거절되는 입력의 비용은
// 중첩 단계마다 원소 하나 분량의 issue 로 묶인다. issue 에는 그 원소의 경로와 메시지가 남는다.
export function boundedArray<T extends z.ZodTypeAny>(
  element: T,
  { min = 0, max }: { min?: number; max: number },
) {
  return z
    .array(z.unknown())
    .max(max)
    .min(min)
    .transform((items, ctx) => {
      const parsed: z.output<T>[] = [];
      for (let index = 0; index < items.length; index++) {
        const result = element.safeParse(items[index]);
        if (!result.success) {
          const [first] = result.error.issues;
          ctx.addIssue({
            code: 'custom',
            path: [index, ...(first?.path ?? [])],
            message: first?.message ?? 'Invalid element',
          });
          return z.NEVER;
        }
        parsed.push(result.data);
      }
      return parsed;
    });
}
