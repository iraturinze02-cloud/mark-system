# Fila Grades System — Pre-Primary Integration Update

## Scope of this update

This update integrates the existing Pre-Primary education level (database level ID `4`) into the current Fila Grades workflows without changing the existing Primary or Secondary level IDs, tables, endpoints, or stored records.

The update covers:

- Student class-level labels.
- Teacher assignment validation against Pre-Primary subject mappings.
- Class-level labels returned by tests, marks, teacher results, co-curricular and report-card APIs.
- Owner subject-to-education-level mapping for `PRE-PRIMARY`.
- Student class-name display for Baby Class, Middle Class and Top Class.

## Updated files

- `functions/api/co-curricular.js`
- `functions/api/record-marks/students.js`
- `functions/api/report-cards.js`
- `functions/api/school-marks.js`
- `functions/api/students.js`
- `functions/api/teacher-results.js`
- `functions/api/teachers/assignments.js`
- `functions/api/test-options.js`
- `functions/api/tests.js`
- `functions/api/owner/subjects.js`
- `pages/school/add-student.html`

## Existing files that already support dynamic classes

The following APIs already load classes and education levels from the database and therefore did not need hardcoded Pre-Primary additions:

- `functions/api/classes.js`
- `functions/api/subclasses.js`

## Database expectations

This code expects the existing database setup to remain in place:

- `education_levels.id = 4` represents `PRE-PRIMARY`.
- `classes.id = 13` represents `BABY CLASS`.
- `classes.id = 14` represents `MIDDLE CLASS`.
- `classes.id = 15` represents `TOP CLASS`.
- Each participating school has a `school_levels` row for `level_id = 4`.

No database migration is included or required for these code-only changes if those rows have already been created and verified.

## Important reporting limitation

The current `report-cards` endpoint and `pages/school/report-cards.html` are based on closed tests and marks. This update allows the existing test-based flow to identify Pre-Primary as a level, but it does **not** create the separate developmental assessment workflow.

A dedicated Pre-Primary developmental report-card module still needs its own learning areas, competencies, assessment rubric, observation/comment fields, review/publishing workflow and printable report layout. It should be implemented as a separate feature so that Primary and Secondary reporting remain unchanged.

## Validation performed

- JavaScript syntax checks passed for all ten updated API JavaScript files.
- All existing `CASE c.level_id` mappings in the updated API set now include level ID `4`.
- No database schema or existing student/mark records were changed by this code update.
