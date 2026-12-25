import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PROGRESS_BACKED_COURSE_PROGRESS_ORDER_BY,
  PROGRESS_BACKED_COURSERA_PROGRESS_ORDER_BY,
  resolveProgressBackedProgramSlug,
} from './currentOrganizationEnrollments';

const DIGITAL_LITERACY = 'digital-literacy-empowerment-class';
const ANALYTICS = 'data-analytics-professional-certificate-google';

test('progress-backed course queries sort null activity last', () => {
  assert.deepEqual(PROGRESS_BACKED_COURSE_PROGRESS_ORDER_BY[0], {
    lastActivityAt: { sort: 'desc', nulls: 'last' },
  });
  assert.deepEqual(PROGRESS_BACKED_COURSERA_PROGRESS_ORDER_BY[0], {
    lastActivityTime: { sort: 'desc', nulls: 'last' },
  });
});

test('ignores leftover Digital Literacy rows with null activity in favor of dated Coursera progress', () => {
  const slug = resolveProgressBackedProgramSlug({
    organizationId: 'org-a',
    enrolledProgram: null,
    courseEnrollments: [],
    courseProgress: [
      { programSlug: DIGITAL_LITERACY, lastActivityAt: null, completedAt: null },
      { programSlug: DIGITAL_LITERACY, lastActivityAt: null, completedAt: null },
      { programSlug: DIGITAL_LITERACY, lastActivityAt: null, completedAt: null },
      { programSlug: DIGITAL_LITERACY, lastActivityAt: null, completedAt: null },
      { programSlug: DIGITAL_LITERACY, lastActivityAt: null, completedAt: null },
    ],
    courseraCourseProgress: [
      {
        organizationId: 'org-a',
        programSlug: ANALYTICS,
        isRemovedFromProgram: false,
        lastActivityTime: new Date('2026-12-20T12:00:00.000Z'),
      },
    ],
  });
  assert.equal(slug, ANALYTICS);
});

test('picks the catalog program with the latest learner activity even when undated leftovers are listed first', () => {
  const slug = resolveProgressBackedProgramSlug({
    enrolledProgram: null,
    courseEnrollments: [],
    courseProgress: [
      { programSlug: DIGITAL_LITERACY, lastActivityAt: null, completedAt: null },
      { programSlug: ANALYTICS, lastActivityAt: new Date('2026-12-21T00:00:00.000Z') },
    ],
  });
  assert.equal(slug, ANALYTICS);
});

test('does not treat a later completedAt-less leftover as newer than a dated completion', () => {
  const slug = resolveProgressBackedProgramSlug({
    enrolledProgram: null,
    courseEnrollments: [],
    courseProgress: [
      { programSlug: ANALYTICS, lastActivityAt: null, completedAt: new Date('2026-11-01T00:00:00.000Z') },
      { programSlug: DIGITAL_LITERACY, lastActivityAt: null, completedAt: null },
    ],
  });
  assert.equal(slug, ANALYTICS);
});

test('still requires no CourseEnrollment and no legacy enrolledProgram', () => {
  assert.equal(resolveProgressBackedProgramSlug({
    enrolledProgram: ANALYTICS,
    courseEnrollments: [],
    courseProgress: [{ programSlug: DIGITAL_LITERACY, lastActivityAt: new Date() }],
  }), null);
  assert.equal(resolveProgressBackedProgramSlug({
    enrolledProgram: null,
    courseEnrollments: [{ organizationId: 'org-a', programSlug: ANALYTICS }],
    courseProgress: [{ programSlug: DIGITAL_LITERACY, lastActivityAt: new Date() }],
  }), null);
});
