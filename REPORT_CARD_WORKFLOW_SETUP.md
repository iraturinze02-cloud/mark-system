# Fila Grades — Term Report Card Workflow (Phase 1)

This is an additive workflow foundation for term report cards. It does not replace the existing test-based report-card generator or modify existing marks, tests, examinations, enrollments, or grading settings.

## Files added/updated

- `database_report_cards_migration.sql` — additive database migration.
- `functions/api/report-card-workflow.js` — load learner enrollments, save narrative/developmental entries, submit, DOS review, and School Admin publication.
- `functions/api/classes.js` — allows teachers to load only classes assigned to them; School Admin/DOS behaviour is retained.
- `pages/school/report-card-workflow.html` — school-level workflow interface.
- `pages/teacher/report-card-workflow.html` — teacher-facing interface.
- `pages/school/report-cards.html` — adds a link to the new term workflow; the existing closed-test report generator is retained.

## Database migration

Run `database_report_cards_migration.sql` once in pgAdmin Query Tool against the Fila Grades database. It creates only `report_card_batches` and `report_card_entries` plus indexes. It does not delete or rewrite existing data.

## Workflow

1. Teacher or authorised school user loads an academic year, term, class and optional subclass.
2. Active learners are read from `student_enrollments` for that exact period.
3. Draft comments, attendance values and Pre-Primary developmental descriptors are saved.
4. Teacher submits the batch.
5. DOS reviews it.
6. School Admin publishes it.

Published/submitted batches are locked against ordinary draft editing. The existing marks and examinations remain the source of assessment scores and are not copied into these new workflow tables.

## Important scope note

This is Phase 1: secure term workflow and learner narrative/developmental-entry storage. It is not yet the final print-ready report card engine. The next phase must connect each learner's existing test and examination results, apply the school's grading settings and term/annual weighting, add report-card preview/PDF/print output, and implement versioned corrections after publication. Pre-Primary colour descriptors currently use neutral configurable labels (Emerging, Developing, Achieved); schools must approve their rubric before treating it as an official standard.

## Validation performed

- JavaScript syntax checks passed for the new workflow API, updated classes API and page script.
- Migration is additive and contains no destructive statements.
- Runtime database execution has not been performed; apply the migration and test against a staging copy before production deployment.
