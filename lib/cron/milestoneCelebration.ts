/**
 * Page size for GET /api/cron/milestone-celebration. Completions in the window
 * are paged; a single `take` used to drop later rows forever.
 *
 * Lives outside the route module because Next.js rejects non-route exports
 * from `route.ts`.
 */
export const MILESTONE_CELEBRATION_PAGE_SIZE = 100;
