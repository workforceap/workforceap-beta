import test from 'node:test';
import assert from 'node:assert/strict';

import { DISCOVERED_COURSERA_PROGRAMS } from '../content/courseraDiscoveredCatalog';
import {
  findModuleForItem,
  getCourseModuleMap,
  getModuleMapIndex,
  parseModuleMap,
  requiredItemIds,
} from './moduleMap';

function fixture() {
  return {
    version: 1,
    generatedAt: '2026-12-04T00:00:00.000Z',
    source: 'test fixture',
    courses: [
      {
        courseraCourseId: 'COURSE_A',
        courseSlug: 'course-a',
        courseraSlug: 'course-a',
        courseName: 'Course A',
        contentVersion: 'abc',
        modules: [
          {
            moduleKey: 'M1',
            name: 'Module 1',
            order: 1,
            items: [
              { itemId: 'i1', name: 'Lecture', type: 'lecture', courseraType: 'lecture', required: true },
              { itemId: 'i2', name: 'Discuss', type: 'discussion', courseraType: 'discussionPrompt', required: false },
              { itemId: 'i3', name: 'Quiz', type: 'quiz', courseraType: 'exam', required: true },
            ],
          },
          {
            moduleKey: 'M2',
            name: 'Module 2',
            order: 2,
            optional: true,
            items: [{ itemId: 'i4', name: 'Bonus', type: 'lecture', required: true }],
          },
        ],
      },
    ],
    skipped: [],
  };
}

function indexOf(raw: unknown) {
  const result = parseModuleMap(raw);
  if (!result.ok) assert.fail(result.error);
  return result.index;
}

test('parseModuleMap indexes courses and items', () => {
  const index = indexOf(fixture());
  assert.equal(getCourseModuleMap('COURSE_A', index)?.courseName, 'Course A');
  assert.equal(findModuleForItem('COURSE_A', 'i3', index)?.moduleKey, 'M1');
  assert.equal(findModuleForItem('COURSE_A', 'i4', index)?.moduleKey, 'M2');
  assert.equal(findModuleForItem(' COURSE_A ', ' i1 ', index)?.moduleKey, 'M1');
});

test('unknown course, unknown item and empty ids return null', () => {
  const index = indexOf(fixture());
  assert.equal(getCourseModuleMap('NOPE', index), null);
  assert.equal(getCourseModuleMap('', index), null);
  assert.equal(getCourseModuleMap(null, index), null);
  assert.equal(findModuleForItem('COURSE_A', 'missing', index), null);
  assert.equal(findModuleForItem('NOPE', 'i1', index), null);
  assert.equal(findModuleForItem('COURSE_A', undefined, index), null);
});

test('requiredItemIds keeps required items and drops optional modules', () => {
  const course = getCourseModuleMap('COURSE_A', indexOf(fixture()));
  assert.ok(course);
  assert.deepEqual(requiredItemIds(course.modules[0]), ['i1', 'i3']);
  assert.deepEqual(requiredItemIds(course.modules[1]), []);
});

test('parseModuleMap rejects malformed maps', () => {
  const cases: Array<[string, (raw: ReturnType<typeof fixture>) => unknown]> = [
    ['wrong version', (raw) => ({ ...raw, version: 2 })],
    ['missing item id', (raw) => { raw.courses[0].modules[0].items[0].itemId = ''; return raw; }],
    ['non-boolean required', (raw) => { (raw.courses[0].modules[0].items[0] as { required: unknown }).required = 'yes'; return raw; }],
    ['no modules', (raw) => { raw.courses[0].modules = []; return raw; }],
    ['duplicate course', (raw) => ({ ...raw, courses: [raw.courses[0], raw.courses[0]] })],
    ['duplicate item', (raw) => { raw.courses[0].modules[1].items[0].itemId = 'i1'; return raw; }],
    ['duplicate module', (raw) => { raw.courses[0].modules[1].moduleKey = 'M1'; return raw; }],
    ['order gap', (raw) => { raw.courses[0].modules[1].order = 3; return raw; }],
    ['not an object', () => 'nope'],
  ];
  for (const [label, mutate] of cases) {
    const result = parseModuleMap(mutate(fixture()));
    assert.equal(result.ok, false, `${label} should be rejected`);
  }
});

test('bundled module-map.json validates and covers catalog courses', () => {
  const index = getModuleMapIndex();
  assert.ok(index.courses.size > 0, 'bundled map should not be empty (invalid file falls back to empty)');
  const catalogIds = new Set(
    Object.values(DISCOVERED_COURSERA_PROGRAMS).flatMap((program) => program.courses.map((course) => course.courseId)),
  );
  for (const id of index.courses.keys()) {
    assert.ok(catalogIds.has(id), `mapped course ${id} should come from the discovered catalog`);
  }
});

test('bundled map excludes optional-titled material from required items', () => {
  const course = [...getModuleMapIndex().courses.values()].find(
    (entry) => entry.courseraSlug === 'ai-for-business-generation-and-prediction',
  );
  assert.ok(course, 'AI for Business course should be mapped');
  const mod = findModuleForItem(course.courseraCourseId, 'qhszr');
  const item = mod?.items.find((entry) => entry.itemId === 'qhszr');
  assert.ok(mod && item, 'live optional-titled reading fixture should exist');
  assert.match(item.name, /^\[Optional\]/i);
  assert.equal(item.required, false);
  assert.ok(!requiredItemIds(mod).includes(item.itemId));
});

test('bundled map: a leading bare "Optional" word is not required either', () => {
  const index = getModuleMapIndex();
  for (const itemId of ['v9VtX', 'zX8DT', 'BVQjE']) {
    const course = [...index.courses.values()].find((entry) =>
      entry.modules.some((mod) => mod.items.some((item) => item.itemId === itemId)));
    assert.ok(course, `${itemId} should be mapped`);
    const mod = findModuleForItem(course.courseraCourseId, itemId)!;
    const item = mod.items.find((entry) => entry.itemId === itemId)!;
    assert.match(item.name, /^Optional\s/);
    assert.equal(item.required, false, `${itemId} "${item.name}" should not be required`);
    assert.ok(!requiredItemIds(mod).includes(itemId));
  }
  const leadingOptional = /^\s*(?:\[optional\]|\(optional\)|optional\b)/i;
  const stillRequired = [...index.courses.values()]
    .flatMap((course) => course.modules.flatMap((mod) => mod.items))
    .filter((item) => item.required && leadingOptional.test(item.name))
    .map((item) => `${item.itemId} ${item.name}`);
  assert.deepEqual(stillRequired, []);
});

test('bundled map: Technical Support Fundamentals worked example', () => {
  const course = getCourseModuleMap('7sBiclFIEeetjQ5ppGVTyA');
  assert.ok(course, 'technical-support-fundamentals should be mapped');
  assert.equal(course.courseraSlug, 'technical-support-fundamentals');
  assert.equal(course.modules[0].moduleKey, 'T9JmS');
  // F3fZT = "Program Introduction" lecture, the xAPI /item/F3fZT id.
  const found = findModuleForItem('7sBiclFIEeetjQ5ppGVTyA', 'F3fZT');
  assert.equal(found?.moduleKey, 'T9JmS');
  assert.ok(found && requiredItemIds(found).includes('F3fZT'));
  for (const mod of course.modules) {
    for (const item of mod.items) {
      if (item.courseraType === 'ungradedWidget' || item.courseraType === 'discussionPrompt') {
        assert.equal(item.required, false, `${item.itemId} (${item.courseraType}) should not be required`);
      }
    }
  }
});
