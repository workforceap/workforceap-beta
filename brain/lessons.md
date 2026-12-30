# Lessons

## Auth rollback

Deleting `auth.admin.deleteUser` after a failed provision removed logins that another request had already claimed. See #2898, #2926, #2945, #2966, #2973, #3046. New rollback goes through `deleteOrphanAuthUserAfterFailedProvision`.

## Email identity

`email: { contains }` is ILIKE. A neighbor address matched the wrong learner (#2267, #2320, #2729). Identity lookup uses exact equality.

## Tenant leftovers

December 2026 still landed pins for leftover tenant paths (#2916, #2919, #2927, #2977, #2979). A route is not scoped because a nearby route is.

## Proof

A green build did not catch portal smoke failures (#3045) or sign-in writes (#3053). Drive the flow and keep the recording.
