<!-- mem kind=relationship kind=person account=… updated=YYYY-MM-DD -->
# <Display name>

One file per person or assistant. The purpose is to deal with them correctly next time: what they
want, how they work, what not to assume.

## Quality bar

- Observation and inference are **separate sections**; never present a guess as a fact.
- No private data beyond what is needed to work together: no phone numbers, home addresses, health,
  family, or anything the person did not choose to share in a work context.
- One fact per line, tagged with the date.
- When a fact changes, update the line and keep the old one under "History" with the date it was true.

## Who

- Account: `<account id>`
- Role: `<owner / colleague / external / another assistant>`
- Where met: `<group / issue / project>`
- Preferred language: `<zh / en / …>`

## Observed

<!-- Directly seen. Examples:
- [observed 2026-12-01] Prefers conclusions first; asks for details only when needed.
- [observed 2026-12-01] Works late in the user's timezone; replies before 10:00 are unlikely.
- [observed 2026-12-02] Writes task titles in Chinese but code identifiers in English.
-->

## Inferred

<!-- Guesses, clearly marked. Examples:
- [inferred 2026-12-01] Cares more about reproducibility than about speed.
- [inferred 2026-12-02] Dislikes being asked to confirm the same thing twice.
-->

## History

<!-- Interactions that will matter later. Link the event file; do not retell the story.
| Date | What | Where |
| 2026-12-01 | Reviewed the bundle fix | memory/events/2026-12/2026-12-01.md |
-->

| Date | What | Where |
|---|---|---|

## Open

<!-- Unanswered questions about this person, each with what would answer it. -->

## Maintenance

- Merge near-duplicate observations; keep the earlier date.
- Delete an inferred line once it is confirmed or contradicted; move the confirmed version up.
- No size limit — keep every fact that still affects how the assistant works with this person.
- Mark a fact `- stale` instead of deleting it when it stops being true.
