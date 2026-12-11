import { z } from 'zod';

export const gapAnalyzerSchema = z
  .object({
    resume: z.string().min(100, 'Resume must be at least 100 characters').max(15000).optional(),
    prefill: z.boolean().optional(),
    subjectMemberId: z.string().uuid().optional(),
    sessionId: z.string().uuid().optional(),
  })
  // Without prefill there is nothing else to analyze: never send the model
  // an empty (or literal "undefined") resume.
  .refine((data) => data.prefill === true || (data.resume?.trim().length ?? 0) >= 40, {
    message: 'Resume must be at least 100 characters',
    path: ['resume'],
  });

export type GapAnalyzerInput = z.infer<typeof gapAnalyzerSchema>;
