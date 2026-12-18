
import {
    connectDB,
    authenticateRole,
    json
} from "../_utils.js";

/* =====================================================
   FILA GRADES SYSTEM
   SCHOOL REPORT CARDS API

   ACCESS:
   - School Admin only.

   SECTOR-ADMIN-CREATED TEST:
   - Verify the School Admin's sector using schools table.
   - Load participating schools in that sector.
   - Calculate school positions.
   - Calculate sector positions.
   - Return only the logged-in school's report cards.

   SCHOOL-ADMIN-CREATED TEST:
   - Load only the admin's school.
   - Calculate school positions only.

   IMPORTANT:
   - Only CLOSED tests can generate report cards.
   - Other schools' student records are never returned.
===================================================== */


/* =====================================================
   1. CALCULATE STUDENT PERFORMANCE
===================================================== */

function calculatePerformance(student, subjects) {

    let total = 0;
    let maximum = 0;
    let complete = true;

    const marks = student.marks || {};

    for (const subject of subjects) {

        const maxMark = Number(subject.maximum_mark || 0);
        const mark = marks[subject.id];

        maximum += maxMark;

        if (
            mark === null ||
            mark === undefined ||
            mark === "" ||
            !Number.isFinite(Number(mark))
        ) {
            complete = false;
            continue;
        }

        total += Number(mark);
    }

    if (!complete || maximum <= 0) {

        return {
            complete: false,
            total: null,
            maximum,
            percentage: null,
            position: null
        };
    }

    return {
        complete: true,
        total,
        maximum,
        percentage: (total / maximum) * 100,
        position: null
    };
}


/* =====================================================
   2. ASSIGN RANKS

   Competition ranking:
   1, 1, 3

   Equal percentages receive equal positions.
   Incomplete students are not ranked.
===================================================== */

function assignRanks(students, performanceMap) {

    const eligible = students
        .filter(student => {

            const result = performanceMap.get(student.id);

            return result && result.complete;

        })
        .slice()
        .sort((a, b) => {

            return (
                performanceMap.get(b.id).percentage -
                performanceMap.get(a.id).percentage
            );

        });

    let previousPercentage = null;
    let previousPosition = null;

    eligible.forEach((student, index) => {

        const result = performanceMap.get(student.id);

        const percentage = Number(
            result.percentage.toFixed(6)
        );

        if (percentage === previousPercentage) {

            result.position = previousPosition;

        } else {

            const position = index + 1;

            result.position = position;

            previousPercentage = percentage;
            previousPosition = position;
        }
    });
}


/* =====================================================
   3. GET REPORT CARDS
===================================================== */

export async function onRequestGet(context) {

    /* ---------------------------------------------
       3.1 AUTHENTICATION

       Only School Admins and DOS can access this legacy test report API.
    --------------------------------------------- */

    const auth = await authenticateRole(context, [
        "school_admin",
        "dos"
    ]);

    if (auth.error) return auth.error;


    /* ---------------------------------------------
       3.2 GET SCHOOL ID FROM AUTHENTICATION
    --------------------------------------------- */

    const schoolId =
        auth.schoolId !== null &&
        auth.schoolId !== undefined
            ? String(auth.schoolId).trim()
            : "";

    if (!schoolId || !/^\d+$/.test(schoolId)) {

        return json({
            success: false,
            message: "Your account is not linked to a valid school."
        }, 403);
    }


    /* ---------------------------------------------
       3.3 VALIDATE TEST ID
    --------------------------------------------- */

    const url = new URL(context.request.url);

    const testId = url.searchParams.get("test_id");

    if (!testId || !/^\d+$/.test(testId)) {

        return json({
            success: false,
            message: "A valid test_id is required."
        }, 400);
    }


    let client;

    try {

        client = await connectDB(context);


        /* ---------------------------------------------
           4. GET THE SCHOOL'S OFFICIAL SECTOR ID

           IMPORTANT:
           schools.sector_id is the authoritative source.

           We do not depend on users.sector_id because
           School Admin accounts may have sector_id NULL.
        --------------------------------------------- */

        const schoolResult = await client.query(
            `
            SELECT
                id,
                school_name,
                sector_id

            FROM schools

            WHERE id = $1

            LIMIT 1
            `,
            [schoolId]
        );


        if (schoolResult.rows.length === 0) {

            return json({
                success: false,
                message: "Your linked school could not be found."
            }, 404);
        }


        const schoolRecord = schoolResult.rows[0];


        const rawSectorId =
            schoolRecord.sector_id !== null &&
            schoolRecord.sector_id !== undefined
                ? String(schoolRecord.sector_id).trim()
                : "";

        const sectorId = rawSectorId || null;


        /* ---------------------------------------------
           5. VERIFY TEST ACCESS AND CREATOR

           Sector Admin test:
           - School's official sector must match test sector.
           - School must participate in the test.

           School Admin test:
           - Test must belong to this school.
        --------------------------------------------- */

        const testResult = await client.query(
            `
            SELECT
                t.id,
                t.test_name,
                t.status,
                t.created_at,
                t.created_by,
                t.sector_id,
                t.school_id,

                creator.full_name AS creator_name,
                creator.role AS creator_role

            FROM tests t

            INNER JOIN users creator
                ON creator.id = t.created_by

            WHERE t.id = $1

              AND (

                    (
                        creator.role = 'sector_admin'

                        AND $2::bigint IS NOT NULL
                        AND t.sector_id = $2

                        AND EXISTS (
                            SELECT 1
                            FROM test_classes own_tc

                            WHERE own_tc.test_id = t.id
                              AND own_tc.school_id = $3
                        )
                    )

                    OR

                    (
                        creator.role = 'school_admin'

                        AND t.school_id = $3
                    )

              )

            LIMIT 1
            `,
            [testId, sectorId, schoolId]
        );


        if (testResult.rows.length === 0) {

            return json({
                success: false,
                message: "This test is not available to your school."
            }, 404);
        }


        const test = testResult.rows[0];


        /* ---------------------------------------------
           6. VERIFY TEST CREATOR
        --------------------------------------------- */

        const isSectorTest =
            test.creator_role === "sector_admin";

        if (
            !isSectorTest &&
            test.creator_role !== "school_admin"
        ) {

            return json({
                success: false,
                message: "Unsupported test creator role."
            }, 403);
        }


        if (isSectorTest && !sectorId) {

            return json({
                success: false,
                message:
                    "Your school is not linked to a sector. Contact your administrator."
            }, 403);
        }


        /* ---------------------------------------------
           7. REQUIRE TEST CLOSURE
        --------------------------------------------- */

        const testStatus = String(
            test.status || ""
        ).trim().toLowerCase();

        if (testStatus !== "closed") {

            return json({
                success: false,
                code: "TEST_NOT_CLOSED",
                message:
                    "This test is still open. Please wait for the test to be closed before generating report cards.",

                test: {
                    id: String(test.id),
                    name: test.test_name,
                    status: test.status
                }

            }, 409);
        }


        /* ---------------------------------------------
           8. SELECT PARTICIPATING SCHOOLS

           Sector test:
           Load participating schools belonging to the
           School Admin's official sector.

           School test:
           Load only the School Admin's school.
        --------------------------------------------- */

        let schoolCondition = "";

        const parameters = [testId];

        if (isSectorTest) {

            schoolCondition = `
                EXISTS (
                    SELECT 1
                    FROM schools scope_school

                    WHERE scope_school.id = tc.school_id
                      AND scope_school.sector_id = $2
                )
            `;

            parameters.push(sectorId);

        } else {

            schoolCondition = `
                tc.school_id = $2
            `;

            parameters.push(schoolId);
        }


        /* ---------------------------------------------
           9. LOAD STUDENTS, SUBJECTS AND MARKS

           Sector test:
           All participating schools in the sector are
           loaded internally for ranking.

           Their student records will NOT be returned
           to the logged-in School Admin.
        --------------------------------------------- */

        const result = await client.query(
            `
            SELECT
                tc.school_id,
                sch.school_name,

                c.id AS class_id,
                c.class_name,

                CASE c.level_id
                    WHEN 1 THEN 'Primary'
                    WHEN 2 THEN 'Lower Secondary'
                    WHEN 3 THEN 'Upper Secondary'
                    WHEN 4 THEN 'Pre-primary'
                    ELSE 'Unknown'
                END AS class_level,

                st.id AS student_id,
                st.full_name AS student_name,
                st.student_code,

                sub.id AS subject_id,
                sub.subject_name,
                sub.subject_code,

                ts.total_marks AS maximum_mark,

                m.score

            FROM test_classes tc

            INNER JOIN schools sch
                ON sch.id = tc.school_id

            INNER JOIN classes c
                ON c.id = tc.class_id

            INNER JOIN school_levels sl
                ON sl.school_id = tc.school_id
               AND sl.level_id = c.level_id

            INNER JOIN test_subjects ts
                ON ts.test_id = tc.test_id

            INNER JOIN subjects sub
                ON sub.id = ts.subject_id

            LEFT JOIN students st
                ON st.school_id = tc.school_id
               AND st.class_id = tc.class_id
               AND st.status = 'active'

            LEFT JOIN marks m
                ON m.test_id = tc.test_id
               AND m.student_id = st.id
               AND m.class_id = c.id
               AND m.subject_id = sub.id

            WHERE tc.test_id = $1
              AND ${schoolCondition}

            ORDER BY
                sch.school_name,
                c.class_name,
                st.full_name,
                sub.subject_name
            `,
            parameters
        );


        /* ---------------------------------------------
           10. ORGANIZE PARTICIPATING SCHOOL DATA
        --------------------------------------------- */

        const classesMap = new Map();

        for (const row of result.rows) {

            const classKey =
                `${row.school_id}_${row.class_id}`;


            if (!classesMap.has(classKey)) {

                classesMap.set(classKey, {

                    school_id: String(row.school_id),

                    school_name: row.school_name,

                    class_id: String(row.class_id),

                    class_name: row.class_name,

                    class_level: row.class_level,

                    subjects: [],

                    students: []

                });
            }


            const classItem = classesMap.get(classKey);


            /* -----------------------------------------
               SUBJECTS
            ----------------------------------------- */

            const subjectId = String(row.subject_id);

            if (
                !classItem.subjects.some(
                    subject => subject.id === subjectId
                )
            ) {

                classItem.subjects.push({

                    id: subjectId,

                    name: row.subject_name,

                    code: row.subject_code,

                    maximum_mark: Number(row.maximum_mark)

                });
            }


            /* -----------------------------------------
               STUDENTS
            ----------------------------------------- */

            if (row.student_id === null) {
                continue;
            }


            const studentId = String(row.student_id);

            let student = classItem.students.find(
                item => item.id === studentId
            );


            if (!student) {

                student = {

                    id: studentId,

                    name: row.student_name,

                    student_code: row.student_code,

                    marks: {}

                };

                classItem.students.push(student);
            }


            student.marks[subjectId] =
                row.score === null
                    ? null
                    : Number(row.score);
        }


        const allClasses = Array.from(
            classesMap.values()
        );


        /* ---------------------------------------------
           11. CALCULATE SCHOOL POSITIONS

           Students are ranked separately within each
           school's respective classes.
        --------------------------------------------- */

        for (const classItem of allClasses) {

            const performanceMap = new Map();


            for (const student of classItem.students) {

                performanceMap.set(

                    student.id,

                    calculatePerformance(
                        student,
                        classItem.subjects
                    )

                );
            }


            assignRanks(
                classItem.students,
                performanceMap
            );


            for (const student of classItem.students) {

                const performance =
                    performanceMap.get(student.id);


                student.school_position =
                    performance.position;

                student.sector_position = null;

                student.total =
                    performance.total;

                student.maximum =
                    performance.maximum;

                student.percentage =
                    performance.percentage;

                student.complete =
                    performance.complete;
            }
        }


        /* ---------------------------------------------
           12. CALCULATE SECTOR POSITIONS

           Only sector-admin-created tests receive
           sector positions.

           Students are compared against students in
           the same class across participating schools.
        --------------------------------------------- */

        if (isSectorTest) {

            const sectorGroups = new Map();


            for (const classItem of allClasses) {

                const classKey = String(
                    classItem.class_id
                );


                if (!sectorGroups.has(classKey)) {

                    sectorGroups.set(classKey, []);

                }


                sectorGroups.get(classKey).push(
                    ...classItem.students
                );
            }


            for (const students of sectorGroups.values()) {

                const performanceMap = new Map();


                for (const student of students) {

                    performanceMap.set(

                        student.id,

                        {

                            complete: student.complete,

                            percentage: student.percentage,

                            position: null

                        }

                    );
                }


                assignRanks(
                    students,
                    performanceMap
                );


                for (const student of students) {

                    student.sector_position =
                        performanceMap.get(
                            student.id
                        ).position;
                }
            }
        }


        /* ---------------------------------------------
           13. RETURN ONLY THIS SCHOOL'S REPORT CARDS

           Other participating schools are used only
           for calculating sector positions.

           Their student records are not returned.
        --------------------------------------------- */

        const ownClasses = allClasses.filter(

            classItem =>

                String(classItem.school_id) === schoolId

        );


        /* ---------------------------------------------
           14. CHECK REPORT DATA
        --------------------------------------------- */

        if (ownClasses.length === 0) {

            return json({

                success: false,

                message:
                    "No participating classes or students were found for your school."

            }, 404);
        }


        /* ---------------------------------------------
           15. RETURN RESPONSE
        --------------------------------------------- */

        return json({

            success: true,

            test: {

                id: String(test.id),

                name: test.test_name,

                status: test.status,

                created_at: test.created_at,

                full_name: test.creator_name,

                creator_role: test.creator_role,

                report_card_type: isSectorTest
                    ? "school_and_sector"
                    : "school_only"

            },

            school: {

                id: schoolId,

                name: schoolRecord.school_name,

                sector_id: sectorId

            },

            classes: ownClasses

        });


    } catch (error) {

        console.error(
            "School report cards error:",
            error
        );

        return json({

            success: false,

            message: "Unable to generate report cards."

        }, 500);

    } finally {

        if (client) {

            await client.end().catch(() => {});

        }
    }
}
