
import {
    connectDB,
    authenticateRole,
    json
} from "../_utils.js";

export async function onRequestGet(context) {
    const auth = await authenticateRole(context, [
        "sector_admin",
        "school_admin",
        "dos"
    ]);

    if (auth.error) return auth.error;

    let client;

    try {
        client = await connectDB(context);

        let scopeCondition = "";
        let parameters = [];

        const url = new URL(context.request.url);

        const selectedYear = url.searchParams.get("academic_year");
        const selectedTerm = Number(url.searchParams.get("term_number"));
        const requestedTestId = url.searchParams.get("test_id");
        const sectorView = url.searchParams.get("view") === "sector";

        if (
            !selectedYear ||
            !Number.isInteger(selectedTerm) ||
            selectedTerm < 1 ||
            selectedTerm > 3
        ) {
            return json({
                success: false,
                message: "Please select a valid academic year and term."
            }, 400);
        }

        const accessDeniedMessage =
            "You are not yet allowed to access this page because marks recording for this test is still in progress. Please come back later.";

        // =====================================================
        // SECTOR ADMIN
        // Only Sector Admin-created tests in their own sector.
        // =====================================================

        if (auth.role === "sector_admin") {
            if (!auth.sectorId) {
                return json({
                    success: false,
                    message: "Your account is not linked to a sector."
                }, 403);
            }

            scopeCondition = `
                EXISTS (
                    SELECT 1
                    FROM schools scope_school
                    WHERE scope_school.id = tc.school_id
                      AND scope_school.sector_id = $1
                )

                AND (
                    t.sector_id = $1

                    OR EXISTS (
                        SELECT 1
                        FROM test_schools assigned_school
                        INNER JOIN schools assigned
                            ON assigned.id = assigned_school.school_id
                        WHERE assigned_school.test_id = t.id
                          AND assigned.sector_id = $1
                    )
                )

                AND creator.role = 'sector_admin'
            `;

            parameters = [auth.sectorId];

            // If a specific test is requested, restrict results to it.
            if (requestedTestId) {
                parameters.push(requestedTestId);
                scopeCondition += `
                    AND t.id = $${parameters.length}
                `;
            }
        }

        // =====================================================
        // SCHOOL ADMIN / DOS
        // =====================================================

        else {
            if (!auth.schoolId) {
                return json({
                    success: false,
                    message: "Your account is not linked to a school."
                }, 403);
            }

            // -------------------------------------------------
            // NORMAL SCHOOL RESULTS
            // Only Sector Admin, School Admin and DOS tests.
            // Teacher-created tests are excluded.
            // -------------------------------------------------

            if (!sectorView) {
                scopeCondition = `
                    tc.school_id = $1

                    AND creator.role IN (
                        'sector_admin',
                        'school_admin',
                        'dos'
                    )

                    AND (
                        t.school_id = $1

                        OR EXISTS (
                            SELECT 1
                            FROM test_schools assigned_school
                            WHERE assigned_school.test_id = t.id
                              AND assigned_school.school_id = $1
                        )
                    )
                `;

                parameters = [auth.schoolId];

                // Validate a specifically requested school test.
                if (requestedTestId) {
                    const accessCheck = await client.query(
                        `
                        SELECT t.id
                        FROM tests t

                        INNER JOIN users creator
                            ON creator.id = t.created_by

                        INNER JOIN test_classes tc
                            ON tc.test_id = t.id

                        WHERE t.id = $1
                          AND creator.role IN (
                              'sector_admin',
                              'school_admin',
                              'dos'
                          )
                          AND tc.school_id = $2

                          AND (
                              t.school_id = $2

                              OR EXISTS (
                                  SELECT 1
                                  FROM test_schools assigned_school
                                  WHERE assigned_school.test_id = t.id
                                    AND assigned_school.school_id = $2
                              )
                          )

                        LIMIT 1
                        `,
                        [requestedTestId, auth.schoolId]
                    );

                    if (!accessCheck.rows.length) {
                        return json({
                            success: false,
                            message: accessDeniedMessage
                        }, 403);
                    }

                    parameters.push(requestedTestId);

                    scopeCondition += `
                        AND t.id = $${parameters.length}
                    `;
                }
            }

            // -------------------------------------------------
            // SECTOR-WIDE RESULTS
            // ONLY Sector Admin-created tests are allowed.
            // -------------------------------------------------

            else {
                if (!requestedTestId) {
                    scopeCondition = `
                        t.status = 'closed'

                        AND creator.role = 'sector_admin'

                        AND tc.school_id IN (
                            SELECT id
                            FROM schools
                            WHERE sector_id = (
                                SELECT sector_id
                                FROM schools
                                WHERE id = $1
                            )
                        )

                        AND (
                            t.sector_id = (
                                SELECT sector_id
                                FROM schools
                                WHERE id = $1
                            )

                            OR EXISTS (
                                SELECT 1
                                FROM schools owner_school
                                WHERE owner_school.id = t.school_id
                                  AND owner_school.sector_id = (
                                      SELECT sector_id
                                      FROM schools
                                      WHERE id = $1
                                  )
                            )

                            OR EXISTS (
                                SELECT 1
                                FROM test_schools assigned_school
                                INNER JOIN schools assigned
                                    ON assigned.id = assigned_school.school_id
                                WHERE assigned_school.test_id = t.id
                                  AND assigned.sector_id = (
                                      SELECT sector_id
                                      FROM schools
                                      WHERE id = $1
                                  )
                            )
                        )
                    `;

                    parameters = [auth.schoolId];
                }

                // -------------------------------------------------
                // SPECIFIC SECTOR-WIDE TEST
                // Only closed Sector Admin-created tests.
                // -------------------------------------------------

                else {
                    const accessCheck = await client.query(
                        `
                        SELECT t.id
                        FROM tests t

                        INNER JOIN users creator
                            ON creator.id = t.created_by

                        INNER JOIN schools user_school
                            ON user_school.id = $2

                        WHERE t.id = $1
                          AND t.status = 'closed'
                          AND creator.role = 'sector_admin'

                          AND (
                              t.sector_id = user_school.sector_id

                              OR EXISTS (
                                  SELECT 1
                                  FROM schools owner_school
                                  WHERE owner_school.id = t.school_id
                                    AND owner_school.sector_id = user_school.sector_id
                              )

                              OR EXISTS (
                                  SELECT 1
                                  FROM test_schools assigned_school
                                  INNER JOIN schools assigned
                                      ON assigned.id = assigned_school.school_id
                                  WHERE assigned_school.test_id = t.id
                                    AND assigned.sector_id = user_school.sector_id
                              )
                          )

                          AND EXISTS (
                              SELECT 1
                              FROM test_classes result_class
                              INNER JOIN schools result_school
                                  ON result_school.id = result_class.school_id
                              WHERE result_class.test_id = t.id
                                AND result_school.sector_id = user_school.sector_id
                          )

                        LIMIT 1
                        `,
                        [requestedTestId, auth.schoolId]
                    );

                    if (!accessCheck.rows.length) {
                        return json({
                            success: false,
                            message: accessDeniedMessage
                        }, 403);
                    }

                    scopeCondition = `
                        t.id = $1
                        AND t.status = 'closed'

                        AND creator.role = 'sector_admin'

                        AND tc.school_id IN (
                            SELECT id
                            FROM schools
                            WHERE sector_id = (
                                SELECT sector_id
                                FROM schools
                                WHERE id = $2
                            )
                        )

                        AND (
                            t.sector_id = (
                                SELECT sector_id
                                FROM schools
                                WHERE id = $2
                            )

                            OR EXISTS (
                                SELECT 1
                                FROM schools owner_school
                                WHERE owner_school.id = t.school_id
                                  AND owner_school.sector_id = (
                                      SELECT sector_id
                                      FROM schools
                                      WHERE id = $2
                                  )
                            )

                            OR EXISTS (
                                SELECT 1
                                FROM test_schools assigned_school
                                INNER JOIN schools assigned
                                    ON assigned.id = assigned_school.school_id
                                WHERE assigned_school.test_id = t.id
                                  AND assigned.sector_id = (
                                      SELECT sector_id
                                      FROM schools
                                      WHERE id = $2
                                  )
                            )
                        )
                    `;

                    parameters = [
                        requestedTestId,
                        auth.schoolId
                    ];
                }
            }
        }

        // =====================================================
        // ACADEMIC PERIOD FILTERS
        // =====================================================

        parameters.push(selectedYear);
        const yearParameter = `$${parameters.length}`;

        parameters.push(selectedTerm);
        const termParameter = `$${parameters.length}`;

        scopeCondition += `
            AND ay.year_name = ${yearParameter}
            AND tm.term_number = ${termParameter}
        `;

        // =====================================================
        // LOAD RESULTS
        // =====================================================

        const result = await client.query(
            `
            SELECT
                t.id AS test_id,
                t.test_name,
                t.status,
                t.created_at AS test_created_at,
                t.created_by,
                t.sector_id AS test_sector_id,
                t.school_id AS test_school_id,

                creator.full_name AS creator_name,
                creator.role AS creator_role,

                tc.school_id,
                tsc.academic_year_id,
                tsc.term_id,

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
                st.gender AS student_gender,

                se.status AS enrollment_status,

                sub.id AS subject_id,
                sub.subject_name,
                sub.subject_code,

                testSubject.total_marks AS maximum_mark,

                m.score

            FROM tests t

            INNER JOIN users creator
                ON creator.id = t.created_by

            INNER JOIN test_classes tc
                ON tc.test_id = t.id

            INNER JOIN test_schools tsc
                ON tsc.test_id = t.id
               AND tsc.school_id = tc.school_id

            INNER JOIN academic_years ay
                ON ay.id = tsc.academic_year_id
               AND ay.school_id = tsc.school_id

            INNER JOIN terms tm
                ON tm.id = tsc.term_id
               AND tm.academic_year_id = tsc.academic_year_id
               AND tm.school_id = tsc.school_id

            INNER JOIN classes c
                ON c.id = tc.class_id

            INNER JOIN school_levels sl
                ON sl.school_id = tc.school_id
               AND sl.level_id = c.level_id

            INNER JOIN schools sch
                ON sch.id = tc.school_id

            LEFT JOIN student_enrollments se
                ON se.school_id = tc.school_id
               AND se.class_id = c.id
               AND se.academic_year_id = tsc.academic_year_id
               AND se.term_id = tsc.term_id
               AND LOWER(TRIM(se.status)) = 'active'

            LEFT JOIN students st
                ON st.id = se.student_id
               AND st.school_id = tc.school_id
               AND LOWER(TRIM(st.status)) = 'active'

            INNER JOIN test_subjects testSubject
                ON testSubject.test_id = t.id

            INNER JOIN subjects sub
                ON sub.id = testSubject.subject_id

            LEFT JOIN marks m
                ON m.test_id = t.id
               AND m.student_id = st.id
               AND m.class_id = c.id
               AND m.subject_id = sub.id

            WHERE ${scopeCondition}

            ORDER BY
                t.created_at DESC,
                sch.school_name,
                c.class_name,
                st.full_name,
                sub.subject_name
            `,
            parameters
        );

        // =====================================================
        // CALCULATE SECTOR POSITIONS
        // For closed Sector Admin-created tests only.
        // Compare learners in the same class across schools.
        // =====================================================

        const sectorTestIds = [
            ...new Set(
                result.rows
                    .filter(row =>
                        row.creator_role === "sector_admin" &&
                        row.status === "closed"
                    )
                    .map(row => String(row.test_id))
            )
        ];

        const sectorPositions = new Map();

        if (sectorTestIds.length > 0) {

            const sectorCondition =
                auth.role === "sector_admin"
                    ? "participant_school.sector_id = $2"
                    : `participant_school.sector_id = (
                        SELECT sector_id
                        FROM schools
                        WHERE id = $2
                    )`;

            const rankingResult = await client.query(
                `
                WITH learner_performance AS (

                    SELECT
                        t.id AS test_id,
                        tc.class_id,
                        st.id AS student_id,

                        ROUND(
                            (
                                SUM(m.score)::numeric /
                                NULLIF(
                                    SUM(testSubject.total_marks),
                                    0
                                )
                            ) * 100,
                            6
                        ) AS percentage

                    FROM tests t

                    INNER JOIN users creator
                        ON creator.id = t.created_by

                    INNER JOIN test_classes tc
                        ON tc.test_id = t.id

                    INNER JOIN test_schools tsc
                        ON tsc.test_id = t.id
                       AND tsc.school_id = tc.school_id

                    INNER JOIN schools participant_school
                        ON participant_school.id = tc.school_id

                    INNER JOIN classes c
                        ON c.id = tc.class_id

                    INNER JOIN student_enrollments se
                        ON se.school_id = tc.school_id
                       AND se.class_id = c.id
                       AND se.academic_year_id = tsc.academic_year_id
                       AND se.term_id = tsc.term_id
                       AND LOWER(TRIM(se.status)) = 'active'

                    INNER JOIN students st
                        ON st.id = se.student_id
                       AND st.school_id = tc.school_id
                       AND LOWER(TRIM(st.status)) = 'active'

                    INNER JOIN test_subjects testSubject
                        ON testSubject.test_id = t.id

                    LEFT JOIN marks m
                        ON m.test_id = t.id
                       AND m.student_id = st.id
                       AND m.class_id = c.id
                       AND m.subject_id = testSubject.subject_id

                    INNER JOIN academic_years ay
                        ON ay.id = tsc.academic_year_id
                       AND ay.school_id = tsc.school_id

                    INNER JOIN terms tm
                        ON tm.id = tsc.term_id
                       AND tm.academic_year_id = tsc.academic_year_id
                       AND tm.school_id = tsc.school_id

                    WHERE t.id::text = ANY($1::text[])
                      AND t.status = 'closed'
                      AND creator.role = 'sector_admin'
                      AND ${sectorCondition}

                      AND ay.year_name = $3
                      AND tm.term_number = $4

                    GROUP BY
                        t.id,
                        tc.class_id,
                        st.id

                    HAVING
                        COUNT(DISTINCT testSubject.subject_id)
                        FILTER (WHERE m.score IS NOT NULL)
                        =
                        COUNT(DISTINCT testSubject.subject_id)

                        AND SUM(testSubject.total_marks) > 0
                )

                SELECT
                    test_id,
                    class_id,
                    student_id,
                    percentage,

                    RANK() OVER (
                        PARTITION BY test_id, class_id
                        ORDER BY percentage DESC
                    ) AS sector_position

                FROM learner_performance
                `,
                [
                    sectorTestIds,
                    auth.role === "sector_admin"
                        ? auth.sectorId
                        : auth.schoolId,
                    selectedYear,
                    selectedTerm
                ]
            );

            for (const row of rankingResult.rows) {

                const key =
                    `${row.test_id}:${row.class_id}:${row.student_id}`;

                sectorPositions.set(
                    key,
                    Number(row.sector_position)
                );
            }
        }

        // =====================================================
        // BUILD TESTS RESPONSE
        // =====================================================

        const testsMap = new Map();

        for (const row of result.rows) {
            const testKey = String(row.test_id);

            if (!testsMap.has(testKey)) {
                testsMap.set(testKey, {
                    id: testKey,
                    name: row.test_name,
                    status: row.status,
                    created_at: row.test_created_at,
                    created_by: String(row.created_by),
                    creator_name: row.creator_name,
                    creator_role: row.creator_role,

                    sector_id: row.test_sector_id === null
                        ? null
                        : String(row.test_sector_id),

                    school_id: row.test_school_id === null
                        ? null
                        : String(row.test_school_id),

                    report_card_type:
                        row.creator_role === "sector_admin"
                            ? "school_and_sector"
                            : "school_only",

                    classes: []
                });
            }

            const test = testsMap.get(testKey);

            let classItem = test.classes.find(item =>
                String(item.class_id) === String(row.class_id) &&
                String(item.school_id) === String(row.school_id)
            );

            if (!classItem) {
                classItem = {
                    class_id: String(row.class_id),
                    class_name: row.class_name,
                    class_level: row.class_level,
                    school_id: String(row.school_id),
                    school_name: row.school_name,
                    academic_year_id: String(row.academic_year_id),
                    term_id: String(row.term_id),
                    subjects: [],
                    students: []
                };

                test.classes.push(classItem);
            }

            const subjectId = String(row.subject_id);

            if (!classItem.subjects.some(
                subject => subject.id === subjectId
            )) {
                classItem.subjects.push({
                    id: subjectId,
                    name: row.subject_name,
                    code: row.subject_code,
                    maximum_mark: Number(row.maximum_mark)
                });
            }

            if (row.student_id === null) continue;

            const studentId = String(row.student_id);

            let student = classItem.students.find(
                item => item.id === studentId
            );

            
            if (!student) {

                const positionKey =
                    `${row.test_id}:${row.class_id}:${row.student_id}`;

                student = {
                    id: studentId,
                    name: row.student_name,
                    student_code: row.student_code,
                    gender: row.student_gender,

                    sector_position:
                        sectorPositions.get(positionKey) ?? null,

                    marks: {}
                };

                classItem.students.push(student);
            }

            student.marks[subjectId] =
                row.score === null
                    ? null
                    : Number(row.score);
        }

        return json({
            success: true,
            tests: Array.from(testsMap.values()),
            user: {
                role: auth.role,
                schoolId: auth.schoolId,
                sectorId: auth.sectorId
            }
        });

    } catch (error) {
        console.error("School Marks loading error:", error);

        return json({
            success: false,
            message: "Unable to load school marks."
        }, 500);

    } finally {
        if (client) {
            await client.end().catch(() => {});
        }
    }
}
