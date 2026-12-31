import { z } from 'zod';

export const salaryNegotiationSchema = z.object({
  currentOffer: z.coerce.number().min(1, 'Current offer is required').max(10_000_000),
  targetSalary: z.coerce.number().min(1, 'Target salary is required').max(10_000_000),
  jobTitle: z.string().min(2, 'Job title is required').max(200).optional(),
  companyName: z.string().min(1, 'Company name is required').max(200).optional(),
  deliveryMethod: z.enum(['phone', 'email']),
  prefill: z.boolean().optional(),
  subjectMemberId: z.string().uuid().optional(),
  sessionId: z.string().uuid().optional(),
});

