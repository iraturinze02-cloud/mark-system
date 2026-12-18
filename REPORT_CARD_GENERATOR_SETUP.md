# Fila Grades — Term Report Card Generator

## What changed

- Report-card entry is available to `school_admin` and `dos` only.
- The Report Cards button in the school marks page is visible to those two roles and no longer depends on selecting a particular test first.
- The report-card page selects academic year, term, class and optional subclass.
- The generator reads active `student_enrollments`, assigned curricular subjects, term tests, examinations and their marks.
- Every assigned subject must have at least one test and at least one examination.
- All tests configured for the selected class/subject/term must be closed.
- Every active learner in the selected scope must have a mark for every configured test and examination.
- Missing marks are treated as incomplete, never as zero.
- Calculations follow `pages/teacher/teacher-results.html`: tests are normalized to `overall_test_max` and examinations to `overall_exam_max`, defaulting to 90 + 90 when no saved setting exists.
- Existing grade bands are applied: A >= 80, B >= 75, C >= 70, D >= 65, E >= 60, S >= 50, otherwise F.
- Pre-Primary (level 4) is deliberately routed to a separate developmental-reporting design, not this numeric calculation.

## Files

- `functions/api/report-card-generator.js` — readiness check and term calculation API.
- `pages/school/report-cards.html` — admin/DOS selection, completeness report and printable report-card preview.
- `pages/school/school-marks.html` — Report Cards navigation visible to School Admin and DOS.
- `functions/api/report-cards.js` — legacy single-test endpoint also accepts DOS; the new page uses `report-card-generator`.

## Deployment

Copy the updated files into the project, preserving the directory paths, then deploy to Cloudflare Pages. No database migration is required for this generator stage; it reads existing tables (`student_enrollments`, `teacher_assignments`, `test_schools`, `test_classes`, `test_subjects`, `tests`, `examinations`, `marks`, and `grading_settings`).

## Important scope note

This stage provides assessment completeness checks, calculations, learner preview and browser print / Save as PDF. It does not yet implement an immutable published archive, formal DOS review / School Admin approval states, correction versioning, attendance, comments, or annual weighted results. Those should be added after validating the calculations against actual school records.
