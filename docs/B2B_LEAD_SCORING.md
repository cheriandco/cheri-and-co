# B2B Lead Agent: live qualification and scoring (milestone B-2)

Status: built and tested locally; **no migration needed** (it uses the existing `leads.score` and `leads.temperature` columns; the B-1 trigger already keeps the two consistent). Not committed.

## Principle

The score is a **prioritisation signal**, not a qualification decision. Nothing in the scoring code reads or writes a lead's stage, and a score change never moves a lead. A person still qualifies leads and moves the pipeline (the B-1 transition matrix is unchanged). The rule is pure and deterministic (`src/lib/b2b-scoring.ts`): no AI, no network, no sample data.

## What is reused

The existing sample qualification rubric in `src/lib/agent-logic.ts`: the same five factors, the same points (30 / 20 / 15 / 15 / 20), the same category pattern, the same metro list, the same "unconfirmed contact" pattern, and the same temperature thresholds (`temperatureFor`: 75 or more HOT, 55 or more WARM, otherwise COLD, which is also what the database checks). The three patterns were moved into exported constants so the sample and live rules cannot drift apart; the sample behaviour is unchanged (existing tests pass).

## Mapping of stored fields to factors

| Factor | Points | Stored field | Earns the points when |
|---|---|---|---|
| Category fit | 30 | `retailers.category` | recorded and matches `jewel / accessor / boutique / gift / fashion / concept` |
| Location | 20 | `retailers.location` | recorded and names one of Mumbai, Delhi, Bengaluru, Pune, Hyderabad, Jaipur, Kolkata, Chennai |
| Instagram presence | 15 | `retailers.instagram` | a handle is recorded (with or without the `@`) |
| Named contact | 15 | `retailers.contact` | recorded and not "to be confirmed" / "unknown" |
| Recent engagement | 20 | **not available** | never: shown as "Not available", earns 0 and is not in the maximum |

Not used, on purpose: `email`, `phone`, `website`, `qualification` notes (the existing rubric has no factor for them, and free text is not parsed), the stage, `last_activity_at`, orders (no revenue or order history is inferred), anything from the sample data.

Why engagement is unavailable: a live lead stores no engagement history, and `last_activity_at` only moves when someone changes the stage, so it would reward a lead for merely being new. It can become a factor when B-4 records real sales activity.

## Formula

```
earned   = sum of the points of the factors above that the saved details support (0 for anything missing)
maximum  = 80   (30 + 20 + 15 + 15: the points that can be measured from stored data)
score    = round(earned / maximum * 100)          -> 0 to 100
temperature = HOT if score >= 75, WARM if score >= 55, otherwise COLD
```

Missing information earns zero **and stays in the maximum**, so an unknown lowers the score instead of being ignored: a retailer with only a metro city recorded scores 25 (COLD), not 100. Only the engagement factor is outside the maximum, because it cannot be measured for any lead (this scaling is a decision for the owner to confirm; without it the best possible score would be 80 and almost nothing could be HOT).

Reachable scores: 0, 19, 25, 38, 44, 56, 63, 75, 81, 100 (all three temperatures can occur; for example category + Instagram + named contact = 60 of 80 = 75 = HOT).

## When it is calculated and saved

- Creating a retailer (form, API or CSV import): after the atomic create, the new lead's score and temperature are saved.
- Editing a retailer: the latest lead of that retailer is re-scored from the saved details. Nothing is written if the values are unchanged.
- Only `score` and `temperature` are written, by one update scoped to the organisation and the lead. Never the stage, owner or `last_activity_at`.
- Scoring is derived data: if saving it fails, the retailer write still succeeds, the lead keeps its old values, and it is scored the next time the details are saved.
- **Leads created before B-2 stay unscored (NULL) until their retailer's details are next saved.** The API marks them with `scoring.scored = false`. A one-off backfill is not part of B-2 (decision for the owner; it would be a small, human-triggered action).

## API

No new route. `GET /api/retailers`, `GET /api/leads`, `GET /api/retailers/:id` and the pipeline already return the saved `score`, `temperature` and `stage`. Live records now also carry `scoring`:

```
scoring: { scored: boolean, computedScore, computedTemperature, earned, maximum,
           factors: [{ label, ok, points, earned, measurable, note }] }
```

`scored` is false until a score has been saved. `computedScore` is what the current saved details give (it equals the saved score unless the lead predates B-2). The sample demo does not have `scoring`.

## Orchestrator and pipeline

Unchanged in scope. The orchestrator already counts HOT leads and builds follow-up suggestions from the retailers' saved `temperature` and `score`; those are now real values for scored live leads. The pipeline board and funnel read the stage, which scoring never touches.

## Not done (out of B-2)

No assignment or follow-up automation (B-3), no sales activity (B-4), no UI for the factors (B-5; the live detail page still hides its sample factor list), no backfill of older leads, no Google Places, no AI.
