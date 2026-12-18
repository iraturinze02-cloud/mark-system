
import {
    connectDB,
    requireTestUser,
    json
} from "../../_utils.js";

/* =====================================================
   HELPERS
===================================================== */

function validId(value) {
    const number = Number(value);

    return Number.isSafeInteger(number) && number > 0
        ? number
        : null;
}

/* =====================================================
   GET: RECORD MARKS OPTIONS
===================================================== */

export async function onRequestGet(context) {
    const auth = await requireTestUser(context);

    if (auth.error) return auth.error;

    if (auth.role !== "teacher") {
        return json({
            success: false,
            message: "Only teachers can access Record Marks."
        }, 403);
    }

    const url = new URL(context.request.url);

    const academicYearId = validId(
        url.searchParams.get("academic_year_id")
    );

    const termId = validId(
        url.searchParams.get("term_id")
    );

    if (!academicYearId || !termId) {
        return json({
            success: false,
            message: "Please select an academic year and term first."
        }, 400);
    }

    let client;

    try {
        client = await connectDB(context);

        /* ---------------------------------------------
           1. VALIDATE SELECTED ACADEMIC PERIOD
        --------------------------------------------- */

        const periodResult = await client.query(
            `
            SELECT
                ay.id AS academic_year_id,
                ay.year_name AS academic_year,
                ay.start_date AS academic_year_start,
                ay.end_date AS academic_year_end,

                tm.id AS term_id,
                tm.term_number,
                tm.term_name,
                tm.start_date AS term_start,
                tm.end_date AS term_end

            FROM academic_years ay

            INNER JOIN terms tm
                ON tm.academic_year_id = ay.id
               AND tm.school_id = ay.school_id

            WHERE ay.id = $1
              AND tm.id = $2
              AND ay.school_id = $3

            LIMIT 1
            `,
            [
                academicYearId,
                termId,
                auth.schoolId
            ]
        );

        if (!periodResult.rows.length) {
            return json({
                success: false,
                message: "The selected academic year or term is invalid."
            }, 400);
        }

        const selectedPeriod = periodResult.rows[0];

        /* ---------------------------------------------
           2. AUTOMATICALLY CLOSE EXPIRED TESTS
              IN THE SELECTED PERIOD
        --------------------------------------------- */

        await client.query(
            `
            UPDATE tests t
            SET
                status = 'closed',
                closed_at = NOW(),
                updated_at = NOW()

            WHERE t.status = 'open'
              AND t.closing_at IS NOT NULL
              AND t.closing_at <= NOW()

              AND EXISTS (
                  SELECT 1
                  FROM test_schools tsc

                  INNER JOIN test_classes tc
                      ON tc.test_id = tsc.test_id
                     AND tc.school_id = tsc.school_id

                  INNER JOIN test_subjects ts
                      ON ts.test_id = tc.test_id

                  INNER JOIN teachers tr
                      ON tr.school_id = tc.school_id

                  INNER JOIN teacher_assignments ta
                      ON ta.teacher_id = tr.id
                     AND ta.school_id = tr.school_id
                     AND ta.class_id = tc.class_id
                     AND ta.subject_id = ts.subject_id

                  WHERE tsc.test_id = t.id
                    AND tsc.school_id = $1
                    AND tsc.academic_year_id = $2
                    AND tsc.term_id = $3

                    AND tr.user_id = $4
                    AND tr.school_id = $1
              )
            `,
            [
                auth.schoolId,
                academicYearId,
                termId,
                auth.userId
            ]
        );

        /* ---------------------------------------------
           3. LOAD TEACHER ASSIGNMENTS
              KEEP ALL EXISTING ASSIGNMENTS
        --------------------------------------------- */

        const assignmentsResult = await client.query(
            `
            SELECT DISTINCT
                ta.id AS assignment_id,
                ta.school_id,
                sch.school_name,

                ta.class_id,
                c.class_name,
                c.level_id,

                ta.subject_id,
                sub.subject_name,
                sub.subject_code

            FROM teachers tr

            INNER JOIN teacher_assignments ta
                ON ta.teacher_id = tr.id
               AND ta.school_id = tr.school_id

            INNER JOIN schools sch
                ON sch.id = ta.school_id

            INNER JOIN classes c
                ON c.id = ta.class_id

            INNER JOIN subjects sub
                ON sub.id = ta.subject_id

            WHERE tr.user_id = $1
              AND tr.school_id = $2

            ORDER BY
                c.class_name,
                sub.subject_name
            `,
            [
                auth.userId,
                auth.schoolId
            ]
        );

        /* ---------------------------------------------
           4. LOAD TESTS FOR SELECTED PERIOD
        --------------------------------------------- */

        const testsResult = await client.query(
            `
            SELECT DISTINCT
                ta.id AS assignment_id,

                t.id AS test_id,
                t.test_name,
                t.status,
                t.created_at,
                t.closing_at,

                t.created_by,
                creator.full_name AS creator_name,

                t.initiated_by,
                opener.full_name AS initiated_by_name,
                t.initiated_at,

                t.closed_by,
                closer.full_name AS closed_by_name,
                t.closed_at,

                tc.school_id,
                sch.school_name,

                tc.class_id,
                c.class_name,

                ts.subject_id,
                sub.subject_name,

                ts.total_marks,

                tsc.academic_year_id,
                tsc.term_id,

                CASE
                    WHEN t.status = 'open'
                     AND (
                         t.closing_at IS NULL
                         OR t.closing_at > NOW()
                     )
                    THEN TRUE
                    ELSE FALSE
                END AS available_for_marks

            FROM teachers tr

            INNER JOIN teacher_assignments ta
                ON ta.teacher_id = tr.id
               AND ta.school_id = tr.school_id

            INNER JOIN test_classes tc
                ON tc.school_id = ta.school_id
               AND tc.class_id = ta.class_id

            INNER JOIN test_subjects ts
                ON ts.test_id = tc.test_id
               AND ts.subject_id = ta.subject_id

            INNER JOIN test_schools tsc
                ON tsc.test_id = tc.test_id
               AND tsc.school_id = tc.school_id

            INNER JOIN tests t
                ON t.id = tc.test_id

            INNER JOIN schools sch
                ON sch.id = tc.school_id

            INNER JOIN classes c
                ON c.id = tc.class_id

            INNER JOIN subjects sub
                ON sub.id = ts.subject_id

            LEFT JOIN users creator
                ON creator.id = t.created_by

            LEFT JOIN users opener
                ON opener.id = t.initiated_by

            LEFT JOIN users closer
                ON closer.id = t.closed_by

            WHERE tr.user_id = $1
              AND tr.school_id = $2

              AND tsc.academic_year_id = $3
              AND tsc.term_id = $4

            ORDER BY
                t.created_at DESC,
                c.class_name,
                sub.subject_name
            `,
            [
                auth.userId,
                auth.schoolId,
                academicYearId,
                termId
            ]
        );

        /* ---------------------------------------------
           5. LOAD EXAMINATIONS FOR THIS TEACHER
              Examinations are stored separately from tests.
        --------------------------------------------- */

        const examinationsResult = await client.query(
            `
            SELECT DISTINCT
                ta.id AS assignment_id,
                e.id AS examination_id,
                e.exam_name,
                e.exam_type,
                e.exam_date,
                e.created_at,
                e.total_marks,
                e.school_id,
                sch.school_name,
                e.class_id,
                c.class_name,
                e.subject_id,
                sub.subject_name,
                e.academic_year_id,
                e.term_id
            FROM teachers tr
            INNER JOIN teacher_assignments ta
                ON ta.teacher_id = tr.id
               AND ta.school_id = tr.school_id
            INNER JOIN examinations e
                ON e.school_id = ta.school_id
               AND e.class_id = ta.class_id
               AND e.subject_id = ta.subject_id
            INNER JOIN schools sch ON sch.id = e.school_id
            INNER JOIN classes c ON c.id = e.class_id
            INNER JOIN subjects sub ON sub.id = e.subject_id
            WHERE tr.user_id = $1
              AND tr.school_id = $2
              AND e.academic_year_id = $3
              AND e.term_id = $4
            ORDER BY e.created_at DESC, c.class_name, sub.subject_name
            `,
            [auth.userId, auth.schoolId, academicYearId, termId]
        );

        /* ---------------------------------------------
           6. RETURN OPTIONS
        --------------------------------------------- */

        return json({
            success: true,

            teacher: {
                id: auth.userId,
                schoolId: auth.schoolId
            },

            academic_period: selectedPeriod,

            assignments: assignmentsResult.rows,
            tests: testsResult.rows,
            examinations: examinationsResult.rows
        });

    } catch (error) {
        console.error(
            "Record Marks options error:",
            error
        );

        return json({
            success: false,
            message: "Unable to load Record Marks options."
        }, 500);

    } finally {
        if (client) {
            await client.end().catch(() => {});
        }
    }
}
