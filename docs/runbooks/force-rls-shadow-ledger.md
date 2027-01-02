# FORCE RLS shadow rehearsal — run ledger

> **Why this file exists (WAP-24).** `docs/runbooks/force-rls-staging-rehearsal.md`
> promotes the shadow rehearsal to a required PR check only after **30 consecutive
> clean runs**. Until 2026-09-21 the workflow was `workflow_dispatch`-only with no
> persisted result, so the streak could never accumulate. The nightly
> `schedule:` in `.github/workflows/force-rls-shadow.yml` now appends one row per
> run here.

## Where the rows live

- **This file on `master`** is the seed: the schema and the reading rules.
- **The live ledger is the `force-rls-shadow-ledger` branch.** Branch protection
  on `master` requires a pull request, so the workflow cannot commit here; it
  checks out `force-rls-shadow-ledger` (creating it from `master` on the first
  run), appends the row to this same path, and pushes with the workflow's
  `GITHUB_TOKEN`. Read it at
  `https://github.com/workforceap/workforceap-beta/blob/force-rls-shadow-ledger/docs/runbooks/force-rls-shadow-ledger.md`.
- Rows are append-only. Never edit or delete a row; a bad run stays on the
  record and the streak restarts after it.

## Counting the streak

The streak is the number of trailing `pass` rows since the most recent `fail`
(or since the first row). From a checkout of the ledger branch:

```bash
git fetch origin force-rls-shadow-ledger
git show origin/force-rls-shadow-ledger:docs/runbooks/force-rls-shadow-ledger.md \
  | grep -E '^\| [0-9]{4}-' | awk -F'|' '{ s = ($4 ~ /pass/) ? s + 1 : 0 } END { print s }'
```

When the number reaches **30**, follow "Promotion to required" in the runbook:
drop `continue-on-error: true` from the job, add it to the branch-protection
required checks, and record the flip below the table.

## Columns

| Column | Meaning |
| -- | -- |
| Run (UTC) | `date -u +%FT%TZ` at ledger-append time |
| Trigger | `schedule` (nightly) or `workflow_dispatch` |
| Result | `pass` — harness exit 0; `fail` — any non-zero exit, including infrastructure failures (a run that cannot prove the policies counts against the streak) |
| Run | link to the Actions run, which carries the `force-rls-summary` artifact |
| Commit | short SHA of the checked-out `master` |

## Ledger

| Run (UTC) | Trigger | Result | Run | Commit |
| -- | -- | -- | -- | -- |
| 2026-09-21T12:43:29Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/35601104271) | ac6e17b09 |
| 2026-09-22T11:34:24Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/35722089394) | 842a3cf43 |
| 2026-09-23T11:30:50Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/35854851302) | e97a497f8 |
| 2026-09-24T11:41:18Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/35994371811) | c19831706 |
| 2026-09-25T11:47:24Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/36131228815) | ff6d60148 |
| 2026-09-26T11:20:36Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/36238465679) | c9c95c346 |
| 2026-09-27T11:59:21Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/36317432950) | fe7539f49 |
| 2026-09-28T13:49:00Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/36431115467) | fde006636 |
| 2026-09-29T12:48:00Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/36570435526) | f68be4e0c |
| 2026-09-30T12:30:12Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/36715031215) | 0077a9abc |
| 2026-10-01T13:07:45Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/36866335775) | 0077a9abc |
| 2026-10-02T12:28:45Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/37006814631) | 0077a9abc |
| 2026-10-03T11:36:22Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/37120136289) | 0077a9abc |
| 2026-10-04T12:17:39Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/37201549535) | 0077a9abc |
| 2026-10-05T14:30:36Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/37325135343) | 79da6320b |
| 2026-10-06T13:15:53Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/37469299118) | 79da6320b |
| 2026-10-07T13:16:41Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/37627103728) | 9fc64d265 |
| 2026-10-08T13:23:33Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/37783822322) | 67dd07364 |
| 2026-10-09T13:12:13Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/37935033002) | 7225fdd5e |
| 2026-10-10T12:26:20Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/38051900446) | 21fa14eda |
| 2026-10-11T12:44:29Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/38140351074) | 4aa8475ee |
| 2026-10-12T15:16:16Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/38268878364) | 85d1396b7 |
| 2026-10-13T14:07:07Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/38410440835) | 376b306b7 |
| 2026-10-14T11:47:08Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/38558883270) | 376b306b7 |
| 2026-10-15T11:23:11Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/38726819904) | 30afca15a |
| 2026-10-16T11:18:08Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/38892750332) | 6036e0e61 |
| 2026-10-17T10:37:54Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/39025568770) | c77656b73 |
| 2026-10-18T10:59:44Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/39121361004) | efc27e4a4 |
| 2026-10-19T13:05:01Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/39257013001) | efc27e4a4 |
| 2026-10-20T11:31:15Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/39415392270) | efc27e4a4 |
| 2026-10-21T11:43:05Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/39593885179) | f8a12f527 |
| 2026-10-22T11:46:23Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/39772954248) | f8a12f527 |
| 2026-10-23T11:33:30Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/39946812281) | 25a52e599 |
| 2026-10-24T10:53:25Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/40087625353) | 25a52e599 |
| 2026-10-25T11:20:16Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/40188356044) | 25a52e599 |
| 2026-10-26T12:54:17Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/40326000778) | b558308b6 |
| 2026-10-27T12:05:33Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/40500948467) | aa3701207 |
| 2026-10-28T12:46:21Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/40690413914) | 7878e510e |
| 2026-10-29T12:55:11Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/40877164596) | 9a218aeb0 |
| 2026-10-30T12:58:08Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/41057987081) | 9a218aeb0 |
| 2026-10-31T12:19:13Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/41200506821) | a6eebc575 |
| 2026-11-01T13:15:36Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/41310292185) | a6eebc575 |
| 2026-11-02T15:41:50Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/41473957091) | a6eebc575 |
| 2026-11-03T14:06:06Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/41650184912) | a6eebc575 |
| 2026-11-04T14:26:45Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/41847443877) | a6eebc575 |
| 2026-11-05T14:34:32Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/42046136384) | a6eebc575 |
| 2026-11-06T14:12:11Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/42231657299) | a6eebc575 |
| 2026-11-07T12:54:55Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/42374486381) | a6eebc575 |
| 2026-11-08T13:17:46Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/42484173306) | a6eebc575 |
| 2026-11-09T16:09:05Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/42651659555) | a6eebc575 |
| 2026-11-10T14:48:56Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/42837701020) | 0dfc171a4 |
| 2026-11-11T14:13:09Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/43036169675) | ba41b4d7f |
| 2026-11-12T15:06:19Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/43244003628) | 8870ee353 |
| 2026-11-13T14:30:18Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/43443161290) | 4a03107db |
| 2026-11-14T13:27:18Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/43599754109) | 4a03107db |
| 2026-11-15T13:53:11Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/43721241168) | f7494f49a |
| 2026-11-16T15:37:14Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/43898115954) | f7494f49a |
| 2026-11-17T15:56:20Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/44119811707) | fcbc2f2fc |
| 2026-11-18T15:34:38Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/44337010829) | fcbc2f2fc |
| 2026-11-19T15:40:50Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/44557325499) | fcbc2f2fc |
| 2026-11-20T15:22:19Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/44762448212) | fcbc2f2fc |
| 2026-11-21T14:35:47Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/44914654370) | 9b5a1efec |
| 2026-11-22T14:30:20Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/45033066521) | 4137e0464 |
| 2026-11-23T17:58:59Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/45233280322) | 65379c80b |
| 2026-11-24T17:37:11Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/45450361615) | 65379c80b |
| 2026-11-25T17:08:31Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/45661359923) | 8cddcb8a2 |
| 2026-11-26T16:49:18Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/45862104854) | 8cddcb8a2 |
| 2026-11-27T16:34:31Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/46034625401) | 8cddcb8a2 |
| 2026-11-28T15:27:06Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/46159847770) | fc466eb55 |
| 2026-11-29T15:29:05Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/46278570689) | e96091cde |
| 2026-11-30T19:02:09Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/46490600447) | e96091cde |
| 2026-12-02T02:11:08Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/46792969252) | ddb047d92 |
| 2026-12-03T07:04:38Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/47054828159) | 52abeda67 |
| 2026-12-04T14:43:50Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/47356867856) | a60b6e024 |
| 2026-12-05T15:31:55Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/47536624253) | a60b6e024 |
| 2026-12-06T15:35:40Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/47667770132) | a60b6e024 |
| 2026-12-07T19:07:24Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/47898416220) | a60b6e024 |
| 2026-12-08T18:12:40Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/48127210520) | a60b6e024 |
| 2026-12-09T20:46:07Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/48401215032) | a60b6e024 |
| 2026-12-10T22:30:58Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/48662945111) | 141bd7df8 |
| 2026-12-11T23:20:43Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/48896894091) | 7a616f449 |
| 2026-12-12T22:01:03Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/49031628864) | 7a616f449 |
| 2026-12-13T21:24:18Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/49165701707) | 7a616f449 |
| 2026-12-15T01:27:20Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/49438242915) | cf3b108b3 |
| 2026-12-16T02:15:26Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/49699716377) | 5dac80e69 |
| 2026-12-16T17:07:20Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/49854680475) | 5dac80e69 |
| 2026-12-17T12:55:12Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/50057550649) | 5dac80e69 |
| 2026-12-18T12:35:46Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/50296285361) | 5dac80e69 |
| 2026-12-19T11:56:41Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/50484271959) | 7a65455ae |
| 2026-12-20T12:03:38Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/50622510970) | 0ca8a61c3 |
| 2026-12-21T15:00:50Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/50828434304) | 08aa0d726 |
| 2026-12-22T13:54:11Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/51074730774) | d5e6eb6d0 |
| 2026-12-23T13:39:27Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/51345872365) | a4c013edb |
| 2026-12-24T13:44:29Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/51597279613) | fbd73604c |
| 2026-12-25T13:37:56Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/51793454863) | 999295fc3 |
| 2026-12-26T12:55:07Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/51950551182) | 999295fc3 |
| 2026-12-27T13:10:21Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/52112743136) | 999295fc3 |
| 2026-12-28T16:27:54Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/52336683327) | 999295fc3 |
| 2026-12-29T14:56:46Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/52546390640) | 999295fc3 |
| 2026-12-30T14:12:21Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/52767004586) | 999295fc3 |
| 2026-12-31T14:24:39Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/52981129352) | 999295fc3 |
| 2027-01-01T14:53:28Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/53154605092) | 999295fc3 |
| 2027-01-02T13:34:32Z | schedule | fail | [run](https://github.com/workforceap/workforceap-beta/actions/runs/53304465024) | a93a1170d |
