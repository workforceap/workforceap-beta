import test from 'node:test';
import assert from 'node:assert/strict';
import { prisma } from '../db/prisma';
import { classifyFailedSignupProvision } from './signupAuthCleanup';

const AUTH_ID = 'auth-user-1';

function installLookupMocks(t: { after: (fn: () => void) => void }) {
  const userDelegate = prisma.user as { findUnique: (...args: unknown[]) => unknown };
  const partnerUserDelegate = prisma.partnerUser as { findUnique: (...args: unknown[]) => unknown };
  const employerDelegate = prisma.employer as { findUnique: (...args: unknown[]) => unknown };
  const originalUserFind = userDelegate.findUnique;
  const originalPartnerUserFind = partnerUserDelegate.findUnique;
  const originalEmployerFind = employerDelegate.findUnique;

  const state = {
    user: null as { id: string } | null | 'throw',
    partnerUser: null as { id: string } | null | 'throw',
    employer: null as { id: string } | null | 'throw',
  };

  userDelegate.findUnique = async () => {
    if (state.user === 'throw') throw new Error('user lookup failed');
    return state.user;
  };
  partnerUserDelegate.findUnique = async () => {
    if (state.partnerUser === 'throw') throw new Error('partner lookup failed');
    return state.partnerUser;
  };
  employerDelegate.findUnique = async () => {
    if (state.employer === 'throw') throw new Error('employer lookup failed');
    return state.employer;
  };

  t.after(() => {
    userDelegate.findUnique = originalUserFind;
    partnerUserDelegate.findUnique = originalPartnerUserFind;
    employerDelegate.findUnique = originalEmployerFind;
  });

  return state;
}

test('unclaimed Auth id is safe to release', async (t) => {
  const state = installLookupMocks(t);
  state.user = null;
  assert.deepEqual(await classifyFailedSignupProvision(AUTH_ID, 'partner'), { kind: 'unclaimed' });
  assert.deepEqual(await classifyFailedSignupProvision(AUTH_ID, 'employer'), { kind: 'unclaimed' });
});

test('lost-ack partner signup continues when PartnerUser exists', async (t) => {
  const state = installLookupMocks(t);
  state.user = { id: AUTH_ID };
  state.partnerUser = { id: 'pu-1' };
  assert.deepEqual(await classifyFailedSignupProvision(AUTH_ID, 'partner'), { kind: 'continue' });
});

test('lost-ack employer signup continues when Employer exists', async (t) => {
  const state = installLookupMocks(t);
  state.user = { id: AUTH_ID };
  state.employer = { id: 'emp-1' };
  assert.deepEqual(await classifyFailedSignupProvision(AUTH_ID, 'employer'), { kind: 'continue' });
});

test('concurrent provisioner that won the Auth id is a conflict, not a release', async (t) => {
  const state = installLookupMocks(t);
  state.user = { id: AUTH_ID };
  state.partnerUser = null;
  state.employer = null;
  assert.deepEqual(await classifyFailedSignupProvision(AUTH_ID, 'partner'), { kind: 'conflict' });
  assert.deepEqual(await classifyFailedSignupProvision(AUTH_ID, 'employer'), { kind: 'conflict' });
});

test('claim lookup failure fails closed', async (t) => {
  const state = installLookupMocks(t);
  state.user = 'throw';
  const originalError = console.error;
  console.error = () => undefined;
  t.after(() => {
    console.error = originalError;
  });
  assert.deepEqual(await classifyFailedSignupProvision(AUTH_ID, 'partner'), { kind: 'lookup_failed' });
});
