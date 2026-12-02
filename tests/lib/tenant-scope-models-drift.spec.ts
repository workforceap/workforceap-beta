// @vitest-environment node
/**
 * Every Prisma model with a scalar `organizationId` column must be in
 * TENANT_SCOPED_MODELS, or `withTenantScope` hands it through unscoped.
 * Read from the generated DMMF so a new tenant model fails here first.
 */
import { describe, expect, it } from 'vitest';
import { Prisma } from '@prisma/client';
import { TENANT_SCOPED_MODELS } from '@/lib/tenant/scopeProxy';

const delegateName = (model: string) => model.charAt(0).toLowerCase() + model.slice(1);

describe('TENANT_SCOPED_MODELS drift', () => {
  const orgModels = Prisma.dmmf.datamodel.models
    .filter((model) =>
      model.fields.some((field) => field.name === 'organizationId' && field.kind === 'scalar'),
    )
    .map((model) => delegateName(model.name));

  it('finds organizationId models in the generated client', () => {
    expect(orgModels.length).toBeGreaterThan(0);
  });

  it('scopes every model with a scalar organizationId', () => {
    const missing = orgModels.filter((name) => !TENANT_SCOPED_MODELS.has(name)).sort();
    expect(missing).toEqual([]);
  });
});
