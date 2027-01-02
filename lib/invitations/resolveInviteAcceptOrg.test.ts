import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildInviteAcceptExistingUserUpdate,
  chooseInviteAcceptOrganizationId,
  decideInviteAcceptExistingCounselorLink,
  decideInviteAcceptExistingPartnerLink,
  decideInviteAcceptPartnerProvisioning,
  decideInviteAcceptExistingProfileRole,
  decideInviteAcceptExistingProgram,
  decideInviteAcceptExistingTenant,
} from './resolveInviteAcceptOrg';

const INVITER_ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const REQUEST_ORG = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const DEFAULT_ORG = '00000000-0000-4000-8000-000000000001';

test('invite-accept prefers inviter org over request org and default', () => {
  assert.equal(
    chooseInviteAcceptOrganizationId(INVITER_ORG, REQUEST_ORG, DEFAULT_ORG),
    INVITER_ORG,
  );
});

test('invite-accept uses request org when inviter has no org', () => {
  assert.equal(
    chooseInviteAcceptOrganizationId(null, REQUEST_ORG, DEFAULT_ORG),
    REQUEST_ORG,
  );
  assert.equal(
    chooseInviteAcceptOrganizationId('   ', REQUEST_ORG, DEFAULT_ORG),
    REQUEST_ORG,
  );
});

test('invite-accept uses default org only as last resort', () => {
  assert.equal(
    chooseInviteAcceptOrganizationId(null, null, DEFAULT_ORG),
    DEFAULT_ORG,
  );
  assert.equal(
    chooseInviteAcceptOrganizationId('', undefined, DEFAULT_ORG),
    DEFAULT_ORG,
  );
});

test('invite-accept refuses a partner invite that cannot mint a partner_users row', () => {
  assert.equal(
    decideInviteAcceptPartnerProvisioning({
      invitationRole: 'partner',
      subgroupPartnerId: null,
    }),
    'refuse',
  );
  assert.equal(
    decideInviteAcceptPartnerProvisioning({
      invitationRole: 'partner',
      subgroupPartnerId: undefined,
    }),
    'refuse',
  );
  assert.equal(
    decideInviteAcceptPartnerProvisioning({
      invitationRole: 'partner',
      subgroupPartnerId: '',
    }),
    'refuse',
  );
});

test('invite-accept links a partner invite when the subgroup has a partner', () => {
  assert.equal(
    decideInviteAcceptPartnerProvisioning({
      invitationRole: 'partner',
      subgroupPartnerId: 'partner-a',
    }),
    'link',
  );
});

test('invite-accept skips partner provisioning for non-partner invites', () => {
  assert.equal(
    decideInviteAcceptPartnerProvisioning({
      invitationRole: 'member',
      subgroupPartnerId: null,
    }),
    'skip',
  );
});

test('invite-accept assigns a partner link only when the existing user has none', () => {
  assert.equal(
    decideInviteAcceptExistingPartnerLink({
      invitationRole: 'partner',
      targetPartnerId: 'partner-b',
      existingPartnerId: null,
    }),
    'assign',
  );
});

test('invite-accept keeps an existing same-partner link instead of rewriting it', () => {
  assert.equal(
    decideInviteAcceptExistingPartnerLink({
      invitationRole: 'partner',
      targetPartnerId: 'partner-a',
      existingPartnerId: 'partner-a',
    }),
    'keep',
  );
});

test('invite-accept refuses to move an existing partner user onto another partner', () => {
  assert.equal(
    decideInviteAcceptExistingPartnerLink({
      invitationRole: 'partner',
      targetPartnerId: 'partner-b',
      existingPartnerId: 'partner-a',
    }),
    'refuse',
  );
});

test('invite-accept ignores partner writes for non-partner invites', () => {
  assert.equal(
    decideInviteAcceptExistingPartnerLink({
      invitationRole: 'member',
      targetPartnerId: 'partner-b',
      existingPartnerId: 'partner-a',
    }),
    'keep',
  );
});

test('invite-accept assigns a counselor row only when the existing user has none', () => {
  assert.equal(
    decideInviteAcceptExistingCounselorLink({
      invitationRole: 'counselor',
      targetPartnerId: 'partner-b',
      existingCounselor: false,
      existingPartnerId: null,
    }),
    'assign',
  );
});

test('invite-accept keeps an existing counselor on the same partner', () => {
  assert.equal(
    decideInviteAcceptExistingCounselorLink({
      invitationRole: 'counselor',
      targetPartnerId: null,
      existingCounselor: true,
      existingPartnerId: null,
    }),
    'keep',
  );
});

test('invite-accept refuses to move an existing counselor onto another partner', () => {
  assert.equal(
    decideInviteAcceptExistingCounselorLink({
      invitationRole: 'counselor',
      targetPartnerId: 'partner-b',
      existingCounselor: true,
      existingPartnerId: 'partner-a',
    }),
    'refuse',
  );
});

test('invite-accept keeps an existing user in the inviter tenant', () => {
  assert.equal(
    decideInviteAcceptExistingTenant({
      inviteeOrganizationId: INVITER_ORG,
      inviterOrganizationId: INVITER_ORG,
    }),
    'accept',
  );
});

test('invite-accept refuses an existing user from another organization', () => {
  assert.equal(
    decideInviteAcceptExistingTenant({
      inviteeOrganizationId: REQUEST_ORG,
      inviterOrganizationId: INVITER_ORG,
    }),
    'refuse',
  );
});

test('invite-accept refuses when the inviter organization cannot be compared', () => {
  assert.equal(
    decideInviteAcceptExistingTenant({
      inviteeOrganizationId: REQUEST_ORG,
      inviterOrganizationId: null,
    }),
    'refuse',
  );
  assert.equal(
    decideInviteAcceptExistingTenant({
      inviteeOrganizationId: REQUEST_ORG,
      inviterOrganizationId: '   ',
    }),
    'refuse',
  );
});

test('invite-accept skips the tenant check when there is no existing user row', () => {
  assert.equal(
    decideInviteAcceptExistingTenant({
      inviteeOrganizationId: null,
      inviterOrganizationId: INVITER_ORG,
    }),
    'accept',
  );
});

test('existing invitee update never includes organizationId', () => {
  const patch = buildInviteAcceptExistingUserUpdate({
    fullName: 'Ada Lovelace',
    email: 'ada@example.com',
    phone: '555-0100',
    enrolledProgram: 'it-support',
    enrolledAt: new Date('2026-01-01T00:00:00Z'),
  });
  assert.equal(Object.hasOwn(patch, 'organizationId'), false);
  assert.equal(patch.fullName, 'Ada Lovelace');
  assert.equal(patch.deletedAt, null);
  assert.equal(patch.email, 'ada@example.com');
});

test('invite-accept writes a profile role for members and missing profiles', () => {
  assert.equal(decideInviteAcceptExistingProfileRole(null, 'admin'), 'write');
  assert.equal(decideInviteAcceptExistingProfileRole('', 'counselor'), 'write');
  assert.equal(decideInviteAcceptExistingProfileRole('member', 'admin'), 'write');
  assert.equal(decideInviteAcceptExistingProfileRole('member', 'member'), 'write');
});

test('invite-accept keeps a matching staff profile and refuses demotion', () => {
  assert.equal(decideInviteAcceptExistingProfileRole('admin', 'admin'), 'keep');
  assert.equal(decideInviteAcceptExistingProfileRole('counselor', 'counselor'), 'keep');
  assert.equal(decideInviteAcceptExistingProfileRole('partner', 'partner'), 'keep');
  assert.equal(decideInviteAcceptExistingProfileRole('super_admin', 'member'), 'refuse');
  assert.equal(decideInviteAcceptExistingProfileRole('Super Admin', 'admin'), 'refuse');
  assert.equal(decideInviteAcceptExistingProfileRole('admin', 'member'), 'refuse');
  assert.equal(decideInviteAcceptExistingProfileRole('counselor', 'member'), 'refuse');
  assert.equal(decideInviteAcceptExistingProfileRole('case_manager', 'partner'), 'refuse');
});

test('invite-accept assigns a program only when the existing member has none', () => {
  assert.equal(
    decideInviteAcceptExistingProgram({
      invitationRole: 'member',
      invitationProgramSlug: 'it-support-professional-certificate-google',
      enrolledProgram: null,
      primaryProgramSlug: null,
    }),
    'assign',
  );
});

test('invite-accept keeps an existing equivalent assignment instead of restamping enrolledAt', () => {
  assert.equal(
    decideInviteAcceptExistingProgram({
      invitationRole: 'member',
      invitationProgramSlug: 'comptia-a-professional-certificate',
      enrolledProgram: 'comptia-a-plus',
      primaryProgramSlug: 'comptia-a-plus',
    }),
    'keep',
  );
  assert.equal(
    decideInviteAcceptExistingProgram({
      invitationRole: 'member',
      invitationProgramSlug: 'it-support-professional-certificate-google',
      enrolledProgram: 'it-support-professional-certificate-google',
      primaryProgramSlug: null,
    }),
    'keep',
  );
});

test('invite-accept refuses to switch an existing member onto another program', () => {
  assert.equal(
    decideInviteAcceptExistingProgram({
      invitationRole: 'member',
      invitationProgramSlug: 'comptia-a-professional-certificate',
      enrolledProgram: 'it-support-professional-certificate-google',
      primaryProgramSlug: 'it-support-professional-certificate-google',
    }),
    'refuse',
  );
});

test('invite-accept ignores program writes for non-member invites', () => {
  assert.equal(
    decideInviteAcceptExistingProgram({
      invitationRole: 'counselor',
      invitationProgramSlug: 'it-support-professional-certificate-google',
      enrolledProgram: null,
      primaryProgramSlug: null,
    }),
    'keep',
  );
});
