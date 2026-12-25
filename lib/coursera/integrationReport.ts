import type { HealthInput, HealthRow } from './integrationHealth';

export type IntegrationReport = {
  ranAt: string;
  coverage: HealthInput['coverage'];
  truncated: boolean;
  total: number;
  nextCursor: string | null;
  rows: HealthRow[];
};
