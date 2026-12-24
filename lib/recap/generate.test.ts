import test from 'node:test';
import assert from 'node:assert/strict';
import { buildWins, countTrainingThisWeek, planRouteForGoalType } from './generate';
import { buildWeeklyRecapEmailSummary } from './buildWeeklyRecapEmailSummary';

test('a goal type without a dedicated tool opens the goal on the career plan page (WAP-188)', () => {
  assert.deepEqual(planRouteForGoalType('custom'), {
    href: '/dashboard/career-brief#goals',
    cta: 'View goal',
    icon: 'flag',
  });
});

test('goal types with a dedicated tool keep routing to that tool', () => {
  assert.equal(planRouteForGoalType('build_resume').href, '/dashboard/ai-tools/resume-studio?view=rewrite');
  assert.equal(planRouteForGoalType('apply_to_jobs').href, '/dashboard/job-applications');
});

test('a career pivot step lands on the goals section, the only place on the career brief to act on it', () => {
  assert.deepEqual(planRouteForGoalType('career_pivot'), {
    href: '/dashboard/career-brief#goals',
    cta: 'Open career brief',
    icon: 'insights',
  });
});

const WEEK_START = new Date('2026-11-23T00:00:00.000Z');
const WEEK_END = new Date('2026-11-29T23:59:59.999Z');

test('a learner active only on Coursera this week gets a training win, not an empty week', () => {
  const training = countTrainingThisWeek({
    courseProgress: [],
    courseraCourseProgress: [
      { courseraCourseId: 'ccna-1', lastActivityTime: new Date('2026-11-26T10:00:00.000Z'), completionTime: null },
      { courseraCourseId: 'ccna-2', lastActivityTime: new Date('2026-10-01T10:00:00.000Z'), completionTime: null },
    ],
    weekStart: WEEK_START,
    end: WEEK_END,
  });
  assert.deepEqual(training, { coursesActive: 1, coursesCompleted: 0 });

  const wins = buildWins({
    trainingCoursesActive: training.coursesActive,
    trainingCoursesCompleted: training.coursesCompleted,
    applicationsAdded: 0,
    resourcesCompleted: 0,
    pathwayStepsCompleted: 0,
    aiToolsUsed: 0,
    pointsThisWeek: 0,
    certsThisWeek: 0,
    goalStepsCompletedThisWeek: 0,
    goalsCompletedThisWeek: 0,
  });
  assert.equal(wins.length, 1);
  assert.equal(wins[0].key, 'training_active');
});

test('a course seen in both CourseProgress and the Coursera report counts once', () => {
  const training = countTrainingThisWeek({
    courseProgress: [
      { programSlug: 'ccna', courseSlug: 'ccna-1', courseId: 'ccna-1', lastActivityAt: new Date('2026-11-24T10:00:00.000Z'), completedAt: new Date('2026-11-25T10:00:00.000Z') },
    ],
    courseraCourseProgress: [
      { courseraCourseId: 'ccna-1', lastActivityTime: new Date('2026-11-25T10:00:00.000Z'), completionTime: new Date('2026-11-25T10:00:00.000Z') },
    ],
    weekStart: WEEK_START,
    end: WEEK_END,
  });
  assert.deepEqual(training, { coursesActive: 1, coursesCompleted: 1 });
});

test('an old completion imported this week is not celebrated as finished this week', () => {
  const training = countTrainingThisWeek({
    courseProgress: [
      { programSlug: 'ccna', courseSlug: 'ccna-1', courseId: 'ccna-1', lastActivityAt: new Date('2025-11-24T10:00:00.000Z'), completedAt: new Date('2026-11-25T10:00:00.000Z') },
      { programSlug: 'ccna', courseSlug: 'ccna-2', courseId: 'ccna-2', lastActivityAt: null, completedAt: new Date('2026-11-25T10:00:00.000Z') },
    ],
    courseraCourseProgress: [
      { courseraCourseId: 'ccna-3', lastActivityTime: new Date('2025-11-24T10:00:00.000Z'), completionTime: new Date('2026-11-25T10:00:00.000Z') },
    ],
    weekStart: WEEK_START,
    end: WEEK_END,
  });
  assert.deepEqual(training, { coursesActive: 0, coursesCompleted: 0 });
});

test('the recap email lists training courses worked on when there are any', () => {
  const withTraining = buildWeeklyRecapEmailSummary({
    weekInReview: { trainingCoursesActive: 2, trainingCoursesCompleted: 1 },
  });
  assert.match(withTraining, /Training courses worked on: 2 \(1 finished\)/);
  const without = buildWeeklyRecapEmailSummary({ weekInReview: {} });
  assert.doesNotMatch(without, /Training courses/);
});
