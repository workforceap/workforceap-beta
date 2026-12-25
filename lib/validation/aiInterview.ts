import { z } from 'zod';

export const interviewStartRequestSchema = z.object({
  role: z.string().trim().min(1).max(120).optional(),
  experienceLevel: z.enum(['entry', 'mid', 'senior']).optional(),
});

export const interviewAnswerRequestSchema = z.object({
  sessionId: z.string().uuid(),
  answer: z.string().trim().min(1, 'Answer is required').max(4_000, 'Keep your answer under 4000 characters'),
});

export const interviewSessionIdSchema = z.string().uuid();

export const interviewResponseSchema = z.object({
  question: z.string().min(1).max(1_000),
  type: z.string().min(1).max(60),
  category: z.string().min(1).max(60),
});

export const interviewStartResponseSchema = z.object({
  opening: z.string().min(1).max(600),
  question: z.string().min(1).max(1_000),
  type: z.string().min(1).max(60),
  category: z.string().min(1).max(60),
});

const categorySchema = z.object({
  name: z.string().min(1).max(80),
  score: z.number().finite().min(0).max(100),
  feedback: z.string().min(1).max(600),
});

export const interviewResultsResponseSchema = z.object({
  overallScore: z.number().finite().min(0).max(100),
  categories: z.array(categorySchema).min(1).max(10),
  strengths: z.array(z.string().min(1).max(400)).min(1).max(10),
  improvements: z.array(z.string().min(1).max(400)).min(1).max(10),
  summary: z.string().min(1).max(1_000),
});
