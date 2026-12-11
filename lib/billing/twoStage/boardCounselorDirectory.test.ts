import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { voucherBoardSignedStatement } from './attestations';
import {
  BILLING_BOARD_COUNSELOR_STORAGE_KEY,
  billingDirectoryStorageKey,
  canonicalizeBoardName,
  counselorsForBoard,
  DEFAULT_BILLING_BOARD_COUNSELOR_DIRECTORY,
  EMPTY_BILLING_BOARD_COUNSELOR_DIRECTORY,
  extractBoardFromVoucherAttestation,
  extractDirectoryFromCaseSummary,
  extractDirectoryFromStageContent,
  findMatchingCounselor,
  mergeBillingDirectory,
  readStoredBillingDirectory,
  writeStoredBillingDirectory,
} from './boardCounselorDirectory';
import { J5_KIND, J6_KIND } from './constants';
import type { CaseSummaryDto } from './dto';

describe('boardCounselorDirectory', () => {
  it('seeds both Workforce Solutions boards and all five counselors with WinAnsi-safe ASCII strings', () => {
    assert.deepEqual(DEFAULT_BILLING_BOARD_COUNSELOR_DIRECTORY.boards, [
      'Workforce Solutions Capital Area',
      'Workforce Solutions Rural Capital Area',
    ]);
    assert.deepEqual(DEFAULT_BILLING_BOARD_COUNSELOR_DIRECTORY.counselors, [
      {
        boardName: 'Workforce Solutions Capital Area',
        name: 'Anjelica Arias',
        email: 'Anjelica.Arias@WFSCapitalArea.com',
        phone: '(512) 597-7176',
      },
      {
        boardName: 'Workforce Solutions Capital Area',
        name: 'Joe Garcia',
        email: 'Joe.Garcia@WFSCapitalArea.com',
        phone: '(512) 350-3711',
      },
      {
        boardName: 'Workforce Solutions Capital Area',
        name: 'Makiya Battle',
        email: 'Makiya.Battle@WFSCapitalArea.com',
        phone: '(512) 597-7260',
      },
      {
        boardName: 'Workforce Solutions Capital Area',
        name: 'Felicia Martin-Simmons',
        email: 'Felicia.Martin-Simmons@WFSCapitalArea.com',
        phone: '(512) 381-4246',
      },
      {
        boardName: 'Workforce Solutions Rural Capital Area',
        name: 'Jamel McKnight',
        email: 'Jamel.McKnight@RuralCapital.net',
        phone: '(512) 244-2207',
      },
    ]);

    for (const board of DEFAULT_BILLING_BOARD_COUNSELOR_DIRECTORY.boards) {
      assert.match(board, /^[\x20-\x7e]+$/u);
    }
    for (const counselor of DEFAULT_BILLING_BOARD_COUNSELOR_DIRECTORY.counselors) {
      assert.match(counselor.boardName, /^[\x20-\x7e]+$/u);
      assert.match(counselor.name, /^[\x20-\x7e]+$/u);
      assert.match(counselor.email, /^[\x20-\x7e]+$/u);
      assert.match(counselor.phone, /^[\x20-\x7e]+$/u);
    }
  });

  it('canonicalizes Capital Area and Rural Capital Area aliases while preserving custom board names', () => {
    assert.equal(canonicalizeBoardName('  wfs   capital area '), 'Workforce Solutions Capital Area');
    assert.equal(canonicalizeBoardName('Workforce Solutions - Capital Area'), 'Workforce Solutions Capital Area');
    assert.equal(canonicalizeBoardName('WFS Rural Capital Area'), 'Workforce Solutions Rural Capital Area');
    assert.equal(canonicalizeBoardName('  rural capital   area '), 'Workforce Solutions Rural Capital Area');
    assert.equal(
      canonicalizeBoardName('Workforce Solutions - Rural Capital Area'),
      'Workforce Solutions Rural Capital Area',
    );
    assert.equal(canonicalizeBoardName('  Workforce Solutions   Alamo  '), 'Workforce Solutions Alamo');
    assert.equal(canonicalizeBoardName('   '), '');
  });

  it('merges and deduplicates boards and counselors, backfilling fuller fields and enforcing length bounds', () => {
    const partial = mergeBillingDirectory(DEFAULT_BILLING_BOARD_COUNSELOR_DIRECTORY, {
      boards: ['wfs capital area', 'Workforce Solutions Alamo'],
      counselors: [
        {
          boardName: '',
          name: 'Taylor Reed',
          email: '',
          phone: '',
        },
      ],
    });
    assert.deepEqual(partial.boards, [
      'Workforce Solutions Capital Area',
      'Workforce Solutions Rural Capital Area',
      'Workforce Solutions Alamo',
    ]);

    const upgraded = mergeBillingDirectory(partial, {
      boards: ['B'.repeat(101)],
      counselors: [
        {
          boardName: 'Workforce Solutions Heart of Texas',
          name: 'Taylor Reed',
          email: 'Taylor.Reed@HOTWorkforce.com',
          phone: '2542965300',
        },
        {
          boardName: 'wfs capital area',
          name: 'anjelica arias',
          email: 'anjelica.arias@wfscapitalarea.com',
          phone: '(512) 597-7176',
        },
        {
          boardName: 'Valid Board',
          name: 'N'.repeat(91),
          email: 'too.long@example.test',
          phone: '(512) 555-0100',
        },
        {
          boardName: 'Valid Board',
          name: 'Valid Name',
          email: `${'e'.repeat(250)}@example.test`,
          phone: '(512) 555-0100',
        },
        {
          boardName: 'Valid Board',
          name: 'Valid Name',
          email: 'valid@example.test',
          phone: '9'.repeat(41),
        },
      ],
    });

    assert.ok(upgraded.boards.includes('Workforce Solutions Heart of Texas'));
    assert.ok(!upgraded.boards.some((b) => b.length > 100));
    assert.equal(upgraded.counselors.length, 6);

    const anjelica = upgraded.counselors.find((c) => c.name === 'Anjelica Arias');
    assert.equal(anjelica?.email, 'Anjelica.Arias@WFSCapitalArea.com');

    const taylor = upgraded.counselors.find((c) => c.name === 'Taylor Reed');
    assert.deepEqual(taylor, {
      boardName: 'Workforce Solutions Heart of Texas',
      name: 'Taylor Reed',
      email: 'Taylor.Reed@HOTWorkforce.com',
      phone: '(254) 296-5300',
    });
  });

  it('extracts boards and counselors from J5/J6 stage content and CaseSummaryDto', () => {
    const fromJ5 = extractDirectoryFromStageContent({
      kind: J5_KIND,
      boardName: 'WFS Capital Area',
      counselor: { name: 'Alex Jordan', email: 'alex.jordan@wfscapitalarea.com', phone: '5125550144' },
    });
    assert.deepEqual(fromJ5, {
      boards: ['Workforce Solutions Capital Area'],
      counselors: [
        {
          boardName: 'Workforce Solutions Capital Area',
          name: 'Alex Jordan',
          email: 'alex.jordan@wfscapitalarea.com',
          phone: '(512) 555-0144',
        },
      ],
    });

    const fromJ6 = extractDirectoryFromStageContent({
      kind: J6_KIND,
      boardName: 'Workforce Solutions Gulf Coast',
      counselor: { name: 'Morgan Lee', email: 'morgan.lee@wrksolutions.com', phone: '(713) 555-0188' },
    });
    assert.deepEqual(fromJ6.boards, ['Workforce Solutions Gulf Coast']);
    assert.equal(fromJ6.counselors[0]?.name, 'Morgan Lee');
    assert.deepEqual(extractDirectoryFromStageContent({ kind: 'other' }), EMPTY_BILLING_BOARD_COUNSELOR_DIRECTORY);
    assert.deepEqual(extractDirectoryFromStageContent(null), EMPTY_BILLING_BOARD_COUNSELOR_DIRECTORY);

    const summary = {
      j5Quote: { boardName: 'Workforce Solutions Alamo', classStartDate: '2026-10-01', classEndDate: '2027-04-01' },
      j5: {
        current: {
          status: 'sent',
          recipients: [
            { role: 'counselor', name: 'Robin Diaz', email: 'robin.diaz@wsalamo.org', phone: '(210) 555-0122' },
          ],
        },
      },
      j6: {
        current: {
          status: 'draft',
          recipients: [
            { role: 'counselor', name: 'Robin Diaz', email: 'robin.diaz@wsalamo.org', phone: '(210) 555-0122' },
          ],
        },
      },
    } as unknown as CaseSummaryDto;
    const fromSummary = extractDirectoryFromCaseSummary(summary);
    assert.deepEqual(fromSummary, {
      boards: ['Workforce Solutions Alamo'],
      counselors: [
        {
          boardName: 'Workforce Solutions Alamo',
          name: 'Robin Diaz',
          email: 'robin.diaz@wsalamo.org',
          phone: '(210) 555-0122',
        },
      ],
    });
  });

  it('partitions counselors by board and finds matching counselors case-insensitively', () => {
    const partitioned = counselorsForBoard(DEFAULT_BILLING_BOARD_COUNSELOR_DIRECTORY, 'WFS Capital Area');
    assert.equal(partitioned.matching.length, 4);
    assert.equal(partitioned.others.length, 1);
    assert.equal(partitioned.others[0]?.name, 'Jamel McKnight');

    assert.equal(
      findMatchingCounselor(DEFAULT_BILLING_BOARD_COUNSELOR_DIRECTORY, 'jamel.mcknight@ruralcapital.net')?.name,
      'Jamel McKnight',
    );
    assert.equal(
      findMatchingCounselor(DEFAULT_BILLING_BOARD_COUNSELOR_DIRECTORY, { name: 'felicia martin-simmons' })?.phone,
      '(512) 381-4246',
    );
    assert.equal(findMatchingCounselor(DEFAULT_BILLING_BOARD_COUNSELOR_DIRECTORY, 'Assigned Counselor'), null);
  });

  it('extracts attested voucher board names from BillingAttestation statements', () => {
    const statement = voucherBoardSignedStatement({
      boardName: 'WFS Rural Capital Area',
      voucherReference: 'V-2026-09',
      receivedOn: '2026-09-28',
      authorizedClassName: 'Google IT Support Professional Certificate',
    });
    assert.equal(
      extractBoardFromVoucherAttestation({
        statement,
        voucherReference: 'V-2026-09',
        authorizedClassName: 'Google IT Support Professional Certificate',
      }),
      'Workforce Solutions Rural Capital Area',
    );
    assert.equal(
      extractBoardFromVoucherAttestation({
        statement: voucherBoardSignedStatement({
          boardName: 'Workforce Solutions Golden Crescent',
          voucherReference: 'V-99',
          receivedOn: '2026-10-01',
          authorizedClassName: 'CompTIA A+',
        }),
      }),
      'Workforce Solutions Golden Crescent',
    );
    assert.equal(extractBoardFromVoucherAttestation({ statement: 'Unrelated statement' }), '');
  });

  it('scopes localStorage entries by organizationId so Org A never leaks into Org B', () => {
    const bag = new Map<string, string>();
    const storage = {
      getItem: (key: string) => bag.get(key) ?? null,
      setItem: (key: string, value: string) => {
        bag.set(key, value);
      },
    };
    const orgACustom = {
      boards: ['Workforce Solutions Coastal Bend'],
      counselors: [
        {
          boardName: 'Workforce Solutions Coastal Bend',
          name: 'Dana Cruz',
          email: 'dana.cruz@workforcesolutionscb.org',
          phone: '(361) 882-7491',
        },
      ],
    };

    assert.equal(billingDirectoryStorageKey(), `${BILLING_BOARD_COUNSELOR_STORAGE_KEY}:default`);
    assert.equal(billingDirectoryStorageKey('org-a'), `${BILLING_BOARD_COUNSELOR_STORAGE_KEY}:org-a`);

    writeStoredBillingDirectory(orgACustom, 'org-a', storage);
    assert.ok(bag.has('wap.billing.boardCounselorDirectory.v1:org-a'));
    assert.deepEqual(readStoredBillingDirectory('org-a', storage), orgACustom);

    // Org B and default scope must NOT see Org A's stored entries.
    assert.deepEqual(readStoredBillingDirectory('org-b', storage), EMPTY_BILLING_BOARD_COUNSELOR_DIRECTORY);
    assert.deepEqual(readStoredBillingDirectory(undefined, storage), EMPTY_BILLING_BOARD_COUNSELOR_DIRECTORY);

    writeStoredBillingDirectory(orgACustom, undefined, storage);
    assert.deepEqual(readStoredBillingDirectory(undefined, storage), orgACustom);

    bag.set('wap.billing.boardCounselorDirectory.v1:default', '{not-valid-json');
    assert.deepEqual(readStoredBillingDirectory(undefined, storage), EMPTY_BILLING_BOARD_COUNSELOR_DIRECTORY);
  });
});
