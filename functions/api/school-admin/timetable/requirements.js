
import {
    connectDB,
    requireSchoolAdmin,
    json
} from "../../../_utils.js";

/* =====================================================
   TIMETABLE REQUIREMENTS API

   GET:
   - Loads classes and subclasses.
   - Loads applicable curricular subjects.
   - Loads school co-curricular subjects.
   - Loads teacher assignments.
   - Resolves subclass assignment inheritance.
   - Loads saved requirements.

   PUT:
   - Saves requirements for selected classes only.
   - Preserves requirements for unselected classes.
   - Keeps curricular and co-curricular requirements separate.
===================================================== */

function errorResponse(message, status = 400) {
    return json({
        success: false,
        message
    }, status);
}

function positiveInteger(value, label) {
    const number = Number(value);

    if (!Number.isSafeInteger(number) || number <= 0) {
        throw new Error(`${label} must be a valid positive number.`);
    }

    return number;
}

function optionalPositiveInteger(value, label) {
    if (
        value === null ||
        value === undefined ||
        value === ""
    ) {
        return null;
    }

    return positiveInteger(value, label);
}

function normalizeRequirement(item, category) {
    const classId = positiveInteger(
        item.classId,
        "Class"
    );

    const subclassId = optionalPositiveInteger(
        item.subclassId,
        "Subclass"
    );

    const subjectId = positiveInteger(
        category === "curricular"
            ? item.subjectId
            : item.coCurricularSubjectId,
        "Subject"
    );

    const periodsPerWeek = Number(item.periodsPerWeek);

    const doublePeriodsPerWeek = Number(
        item.doublePeriodsPerWeek ?? 0
    );

    const preferredDay = optionalPositiveInteger(
        item.preferredDay,
        "Preferred day"
    );

    const preferredPeriod = optionalPositiveInteger(
        item.preferredPeriod,
        "Preferred period"
    );

    if (
        !Number.isInteger(periodsPerWeek) ||
        periodsPerWeek < 1 ||
        periodsPerWeek > 100
    ) {
        throw new Error(
            "Periods per week must be between 1 and 100."
        );
    }

    if (
        !Number.isInteger(doublePeriodsPerWeek) ||
        doublePeriodsPerWeek < 0 ||
        doublePeriodsPerWeek > Math.floor(periodsPerWeek / 2)
    ) {
        throw new Error(
            "Double periods must be zero or greater and cannot exceed half the weekly periods."
        );
    }

    if (
        preferredDay !== null &&
        (preferredDay < 1 || preferredDay > 7)
    ) {
        throw new Error(
            "Preferred day must be between 1 and 7."
        );
    }

    if (
        preferredPeriod !== null &&
        preferredPeriod < 1
    ) {
        throw new Error(
            "Preferred period must be greater than zero."
        );
    }

    return {
        classId,
        subclassId,
        subjectId,
        periodsPerWeek,
        doublePeriodsPerWeek,
        preferredDay,
        preferredPeriod,
        teacherId: category === "curricular"
            ? optionalPositiveInteger(
                item.teacherId,
                "Teacher"
            )
            : null,
        isActive: item.isActive !== false
    };
}

function deduplicateRequirements(items, category) {
    const seen = new Set();

    return items.map(item => {
        const normalized = normalizeRequirement(
            item,
            category
        );

        const key = [
            normalized.classId,
            normalized.subclassId ?? 0,
            normalized.subjectId
        ].join(":");

        if (seen.has(key)) {
            throw new Error(
                `Duplicate ${category.replace("_", "-")} requirement for class ${normalized.classId}.`
            );
        }

        seen.add(key);

        return normalized;
    });
}

/*
 * Assignment inheritance:
 *
 * 1. If a subclass has its own assignment for a subject,
 *    use those subclass-specific assignments.
 *
 * 2. Otherwise, inherit the whole-class assignment.
 *
 * 3. For whole-class assignments, a selected-year
 *    assignment takes priority over a NULL-year assignment.
 *
 * 4. If multiple teachers are assigned at the same
 *    effective scope, return all of them.
 */
function resolveEffectiveAssignments(
    assignments,
    academicYearId,
    classId,
    subclassId,
    subjectId,
    subjectField
) {
    const matching = assignments.filter(item =>
        Number(item.class_id) === Number(classId) &&
        Number(item[subjectField]) === Number(subjectId)
    );

    if (subclassId !== null) {
        const specific = matching.filter(item =>
            Number(item.subclass_id) === Number(subclassId) &&
            Number(item.academic_year_id) === Number(academicYearId)
        );

        if (specific.length) {
            return specific.map(item => ({
                assignmentId: item.id,
                teacherId: item.teacher_id,
                teacherName: item.teacher_name,
                source: "subclass",
                sourceSubclassId: item.subclass_id
            }));
        }
    }

    const wholeClass = matching.filter(item =>
        item.subclass_id === null &&
        (
            Number(item.academic_year_id) === Number(academicYearId) ||
            item.academic_year_id === null
        )
    );

    const yearSpecific = wholeClass.filter(item =>
        Number(item.academic_year_id) === Number(academicYearId)
    );

    const effective = yearSpecific.length
        ? yearSpecific
        : wholeClass.filter(item =>
            item.academic_year_id === null
        );

    return effective.map(item => ({
        assignmentId: item.id,
        teacherId: item.teacher_id,
        teacherName: item.teacher_name,
        source: "whole_class",
        sourceSubclassId: null
    }));
}

/* =====================================================
   GET: LOAD REQUIREMENTS FORM DATA
===================================================== */

export async function onRequestGet(context) {
    const auth = await requireSchoolAdmin(context);

    if (auth.error) return auth.error;

    const schoolId = Number(auth.schoolId);

    if (!Number.isSafeInteger(schoolId) || schoolId <= 0) {
        return errorResponse(
            "Your school account could not be identified.",
            403
        );
    }

    let client;

    try {
        const url = new URL(context.request.url);

        const academicYearId = positiveInteger(
            url.searchParams.get("academic_year_id"),
            "Academic year"
        );

        client = await connectDB(context);

        const yearResult = await client.query(`
            SELECT id, year_name
            FROM academic_years
            WHERE id = $1
              AND school_id = $2
            LIMIT 1
        `, [academicYearId, schoolId]);

        if (!yearResult.rows.length) {
            return errorResponse(
                "The selected academic year does not belong to your school.",
                404
            );
        }

        const settingsResult = await client.query(`
            SELECT
                id,
                max_periods_per_day,
                max_periods_per_week
            FROM school_timetable_settings
            WHERE school_id = $1
              AND academic_year_id = $2
            LIMIT 1
        `, [schoolId, academicYearId]);

        const settings = settingsResult.rows[0] || null;
        const settingsId = settings?.id ?? null;

        /*
         * Load classes belonging to the school's
         * configured education levels.
         */
        const classesResult = await client.query(`
            SELECT
                c.id,
                c.class_name,
                c.level_id,
                CASE
                    WHEN c.level_id = 1 THEN 'Primary'
                    WHEN c.level_id = 2 THEN 'Lower Secondary'
                    WHEN c.level_id = 3 THEN 'Upper Secondary'
                    ELSE NULL
                END AS education_level
            FROM classes c
            INNER JOIN school_levels sl
                ON sl.level_id = c.level_id
               AND sl.school_id = $1
            ORDER BY c.level_id, c.id
        `, [schoolId]);

        const subclassesResult = await client.query(`
            SELECT
                id,
                class_id,
                subclass_name
            FROM school_class_subclasses
            WHERE school_id = $1
              AND academic_year_id = $2
              AND LOWER(status) = 'active'
            ORDER BY class_id, subclass_name
        `, [schoolId, academicYearId]);

        const classes = classesResult.rows.map(item => ({
            id: item.id,
            className: item.class_name,
            levelId: item.level_id,
            educationLevel: item.education_level,
            subclasses: subclassesResult.rows
                .filter(subclass =>
                    Number(subclass.class_id) === Number(item.id)
                )
                .map(subclass => ({
                    id: subclass.id,
                    subclassName: subclass.subclass_name
                }))
        }));

        /*
         * Load curricular subjects applicable to
         * each education level.
         */
        const curricularSubjectsResult = await client.query(`
            SELECT
                s.id,
                s.subject_name,
                s.subject_code,
                scl.education_level
            FROM subjects s
            INNER JOIN subject_class_levels scl
                ON scl.subject_id = s.id
            WHERE scl.education_level IN (
                SELECT CASE
                    WHEN level_id = 1 THEN 'Primary'
                    WHEN level_id = 2 THEN 'Lower Secondary'
                    WHEN level_id = 3 THEN 'Upper Secondary'
                END
                FROM school_levels
                WHERE school_id = $1
            )
            ORDER BY scl.education_level, s.subject_name
        `, [schoolId]);

        /*
         * Load the school's active co-curricular subjects.
         */
        const coCurricularSubjectsResult = await client.query(`
            SELECT
                id,
                subject_name,
                description
            FROM co_curricular_subjects
            WHERE school_id = $1
              AND LOWER(status) = 'active'
            ORDER BY subject_name
        `, [schoolId]);

        /*
         * Load curricular teacher assignments.
         *
         * NULL academic_year_id represents a general
         * whole-class assignment.
         */
        const curricularAssignmentsResult = await client.query(`
            SELECT
                ta.id,
                ta.class_id,
                ta.subclass_id,
                ta.subject_id,
                ta.teacher_id,
                ta.academic_year_id,
                ta.term_id,
                u.full_name AS teacher_name
            FROM teacher_assignments ta
            INNER JOIN teachers t
                ON t.id = ta.teacher_id
               AND t.school_id = ta.school_id
            INNER JOIN users u
                ON u.id = t.user_id
            WHERE ta.school_id = $1
              AND (
                    ta.academic_year_id = $2
                    OR (
                        ta.academic_year_id IS NULL
                        AND ta.subclass_id IS NULL
                    )
              )
            ORDER BY
                ta.class_id,
                ta.subject_id,
                ta.subclass_id NULLS FIRST,
                ta.teacher_id
        `, [schoolId, academicYearId]);

        /*
         * Load co-curricular teacher assignments.
         */
        const coCurricularAssignmentsResult = await client.query(`
            SELECT
                cta.id,
                cta.class_id,
                cta.subclass_id,
                cta.co_curricular_subject_id,
                cta.teacher_id,
                cta.academic_year_id,
                u.full_name AS teacher_name
            FROM co_curricular_teacher_assignments cta
            INNER JOIN teachers t
                ON t.id = cta.teacher_id
               AND t.school_id = cta.school_id
            INNER JOIN users u
                ON u.id = t.user_id
            WHERE cta.school_id = $1
              AND cta.academic_year_id = $2
            ORDER BY
                cta.class_id,
                cta.co_curricular_subject_id,
                cta.subclass_id NULLS FIRST,
                cta.teacher_id
        `, [schoolId, academicYearId]);

        /*
         * Resolve effective curricular assignments
         * for whole classes and individual subclasses.
         */
        const effectiveCurricularAssignments = [];

        for (const schoolClass of classes) {
            const scopes = [
                { subclassId: null, subclassName: null },
                ...schoolClass.subclasses.map(subclass => ({
                    subclassId: Number(subclass.id),
                    subclassName: subclass.subclassName
                }))
            ];

            const subjects = curricularSubjectsResult.rows.filter(
                subject =>
                    subject.education_level === schoolClass.educationLevel
            );

            for (const scope of scopes) {
                for (const subject of subjects) {
                    const teachers = resolveEffectiveAssignments(
                        curricularAssignmentsResult.rows,
                        academicYearId,
                        schoolClass.id,
                        scope.subclassId,
                        subject.id,
                        "subject_id"
                    );

                    effectiveCurricularAssignments.push({
                        classId: schoolClass.id,
                        subclassId: scope.subclassId,
                        subclassName: scope.subclassName,
                        subjectId: subject.id,
                        teachers
                    });
                }
            }
        }

        /*
         * Resolve effective co-curricular assignments.
         */
        const effectiveCoCurricularAssignments = [];

        for (const schoolClass of classes) {
            const scopes = [
                { subclassId: null, subclassName: null },
                ...schoolClass.subclasses.map(subclass => ({
                    subclassId: Number(subclass.id),
                    subclassName: subclass.subclassName
                }))
            ];

            for (const scope of scopes) {
                for (const subject of coCurricularSubjectsResult.rows) {
                    const teachers = resolveEffectiveAssignments(
                        coCurricularAssignmentsResult.rows,
                        academicYearId,
                        schoolClass.id,
                        scope.subclassId,
                        subject.id,
                        "co_curricular_subject_id"
                    );

                    effectiveCoCurricularAssignments.push({
                        classId: schoolClass.id,
                        subclassId: scope.subclassId,
                        subclassName: scope.subclassName,
                        coCurricularSubjectId: subject.id,
                        teachers
                    });
                }
            }
        }

        /*
         * Load saved requirements.
         */
        let curricularRequirements = [];
        let coCurricularRequirements = [];

        if (settingsId !== null) {
            const curricularRequirementsResult = await client.query(`
                SELECT
                    id,
                    class_id,
                    subclass_id,
                    subject_id,
                    periods_per_week,
                    double_periods_per_week,
                    preferred_day,
                    preferred_period,
                    teacher_id,
                    is_active
                FROM timetable_subject_requirements
                WHERE settings_id = $1
                  AND category = 'curricular'
                ORDER BY class_id, subclass_id NULLS FIRST, subject_id
            `, [settingsId]);

            const coCurricularRequirementsResult = await client.query(`
                SELECT
                    id,
                    class_id,
                    subclass_id,
                    co_curricular_subject_id,
                    periods_per_week,
                    double_periods_per_week,
                    preferred_day,
                    preferred_period,
                    is_active
                FROM timetable_co_curricular_requirements
                WHERE settings_id = $1
                ORDER BY class_id, subclass_id NULLS FIRST,
                         co_curricular_subject_id
            `, [settingsId]);

            curricularRequirements =
                curricularRequirementsResult.rows.map(item => ({
                    id: item.id,
                    classId: item.class_id,
                    subclassId: item.subclass_id,
                    subjectId: item.subject_id,
                    periodsPerWeek: Number(item.periods_per_week),
                    doublePeriodsPerWeek: Number(
                        item.double_periods_per_week
                    ),
                    preferredDay: item.preferred_day,
                    preferredPeriod: item.preferred_period,
                    teacherId: item.teacher_id,
                    isActive: item.is_active
                }));

            coCurricularRequirements =
                coCurricularRequirementsResult.rows.map(item => ({
                    id: item.id,
                    classId: item.class_id,
                    subclassId: item.subclass_id,
                    coCurricularSubjectId:
                        item.co_curricular_subject_id,
                    periodsPerWeek: Number(item.periods_per_week),
                    doublePeriodsPerWeek: Number(
                        item.double_periods_per_week
                    ),
                    preferredDay: item.preferred_day,
                    preferredPeriod: item.preferred_period,
                    isActive: item.is_active
                }));
        }

        return json({
            success: true,
            academicYear: yearResult.rows[0],

            settings: settings ? {
                id: settings.id,
                maxPeriodsPerDay: Number(
                    settings.max_periods_per_day
                ),
                maxPeriodsPerWeek: Number(
                    settings.max_periods_per_week
                )
            } : null,

            classes,

            curricularSubjects:
                curricularSubjectsResult.rows.map(item => ({
                    id: item.id,
                    subjectName: item.subject_name,
                    subjectCode: item.subject_code,
                    educationLevel: item.education_level
                })),

            coCurricularSubjects:
                coCurricularSubjectsResult.rows.map(item => ({
                    id: item.id,
                    subjectName: item.subject_name,
                    description: item.description
                })),

            curricularAssignments:
                curricularAssignmentsResult.rows.map(item => ({
                    id: item.id,
                    classId: item.class_id,
                    subclassId: item.subclass_id,
                    subjectId: item.subject_id,
                    teacherId: item.teacher_id,
                    teacherName: item.teacher_name,
                    academicYearId: item.academic_year_id,
                    termId: item.term_id
                })),

            coCurricularAssignments:
                coCurricularAssignmentsResult.rows.map(item => ({
                    id: item.id,
                    classId: item.class_id,
                    subclassId: item.subclass_id,
                    coCurricularSubjectId:
                        item.co_curricular_subject_id,
                    teacherId: item.teacher_id,
                    teacherName: item.teacher_name,
                    academicYearId: item.academic_year_id
                })),

            effectiveCurricularAssignments,
            effectiveCoCurricularAssignments,

            requirements: {
                curricular: curricularRequirements,
                coCurricular: coCurricularRequirements
            }
        });

    } catch (error) {
        console.error(
            "Load timetable requirements error:",
            error
        );

        return errorResponse(
            error.message || "Could not load timetable requirements.",
            500
        );

    } finally {
        if (client) {
            await client.end().catch(() => {});
        }
    }
}

/* =====================================================
   PUT: SAVE REQUIREMENTS FOR SELECTED CLASSES
===================================================== */

export async function onRequestPut(context) {
    const auth = await requireSchoolAdmin(context);

    if (auth.error) return auth.error;

    const schoolId = Number(auth.schoolId);

    if (!Number.isSafeInteger(schoolId) || schoolId <= 0) {
        return errorResponse(
            "Your school account could not be identified.",
            403
        );
    }

    let payload;

    try {
        payload = await context.request.json();
    } catch {
        return errorResponse("Invalid request body.");
    }

    let client;

    try {
        const academicYearId = positiveInteger(
            payload.academicYearId,
            "Academic year"
        );

        if (!Array.isArray(payload.selectedClassIds)) {
            return errorResponse(
                "Select at least one class to save requirements."
            );
        }

        const selectedClassIds = [
            ...new Set(
                payload.selectedClassIds.map(id =>
                    positiveInteger(id, "Selected class")
                )
            )
        ];

        if (!selectedClassIds.length) {
            return errorResponse(
                "Select at least one class to save requirements."
            );
        }

        const curricularRequirements = deduplicateRequirements(
            payload.curricularRequirements ?? [],
            "curricular"
        );

        const coCurricularRequirements = deduplicateRequirements(
            payload.coCurricularRequirements ?? [],
            "co_curricular"
        );

        for (const item of [
            ...curricularRequirements,
            ...coCurricularRequirements
        ]) {
            if (!selectedClassIds.includes(item.classId)) {
                throw new Error(
                    `A requirement belongs to class ${item.classId}, which was not included in the selected classes.`
                );
            }
        }

        client = await connectDB(context);

        await client.query("BEGIN");

        const yearResult = await client.query(`
            SELECT id
            FROM academic_years
            WHERE id = $1
              AND school_id = $2
            LIMIT 1
        `, [academicYearId, schoolId]);

        if (!yearResult.rows.length) {
            throw new Error(
                "The selected academic year does not belong to your school."
            );
        }

        /*
         * The configuration must already exist.
         * This prevents requirements being saved against
         * a timetable year without timetable settings.
         */
        const settingsResult = await client.query(`
            SELECT id
            FROM school_timetable_settings
            WHERE school_id = $1
              AND academic_year_id = $2
            LIMIT 1
        `, [schoolId, academicYearId]);

        if (!settingsResult.rows.length) {
            throw new Error(
                "Save the timetable configuration for this academic year before saving subject requirements."
            );
        }

        const settingsId = settingsResult.rows[0].id;

        /*
         * Verify selected classes belong to a level
         * enabled for this school.
         */
        const classResult = await client.query(`
            SELECT c.id, c.level_id
            FROM classes c
            INNER JOIN school_levels sl
                ON sl.level_id = c.level_id
               AND sl.school_id = $1
            WHERE c.id = ANY($2::bigint[])
        `, [schoolId, selectedClassIds]);

        if (classResult.rows.length !== selectedClassIds.length) {
            throw new Error(
                "One or more selected classes do not belong to the education levels configured for your school."
            );
        }

        const selectedClasses = new Map(
            classResult.rows.map(item => [
                Number(item.id),
                Number(item.level_id)
            ])
        );

        /*
         * Validate all selected subclasses.
         */
        const allRequirements = [
            ...curricularRequirements,
            ...coCurricularRequirements
        ];

        const subclassIds = [
            ...new Set(
                allRequirements
                    .map(item => item.subclassId)
                    .filter(id => id !== null)
            )
        ];

        if (subclassIds.length) {
            const subclassResult = await client.query(`
                SELECT id, class_id
                FROM school_class_subclasses
                WHERE id = ANY($1::bigint[])
                  AND school_id = $2
                  AND academic_year_id = $3
                  AND LOWER(status) = 'active'
            `, [
                subclassIds,
                schoolId,
                academicYearId
            ]);

            const validSubclasses = new Map(
                subclassResult.rows.map(item => [
                    Number(item.id),
                    Number(item.class_id)
                ])
            );

            if (validSubclasses.size !== subclassIds.length) {
                throw new Error(
                    "One or more selected subclasses are invalid or inactive for this academic year."
                );
            }

            for (const item of allRequirements) {
                if (
                    item.subclassId !== null &&
                    validSubclasses.get(item.subclassId) !== item.classId
                ) {
                    throw new Error(
                        "A selected subclass does not belong to its specified class."
                    );
                }
            }
        }

        /*
         * Validate curricular subjects against the
         * selected class education level.
         */
        const curricularSubjectIds = [
            ...new Set(
                curricularRequirements.map(item => item.subjectId)
            )
        ];

        if (curricularSubjectIds.length) {
            const subjectResult = await client.query(`
                SELECT
                    subject_id,
                    education_level
                FROM subject_class_levels
                WHERE subject_id = ANY($1::bigint[])
            `, [curricularSubjectIds]);

            const subjectLevels = new Map();

            for (const item of subjectResult.rows) {
                if (!subjectLevels.has(Number(item.subject_id))) {
                    subjectLevels.set(
                        Number(item.subject_id),
                        new Set()
                    );
                }

                subjectLevels
                    .get(Number(item.subject_id))
                    .add(item.education_level);
            }

            const levelNames = {
                1: "Primary",
                2: "Lower Secondary",
                3: "Upper Secondary"
            };

            for (const item of curricularRequirements) {
                const levelName = levelNames[
                    selectedClasses.get(item.classId)
                ];

                if (
                    !subjectLevels.has(item.subjectId) ||
                    !subjectLevels.get(item.subjectId).has(levelName)
                ) {
                    throw new Error(
                        `The selected curricular subject is not applicable to class ${item.classId}.`
                    );
                }
            }
        }

        /*
         * Verify co-curricular subjects belong to this school
         * and are active.
         */
        const coCurricularSubjectIds = [
            ...new Set(
                coCurricularRequirements.map(item => item.subjectId)
            )
        ];

        if (coCurricularSubjectIds.length) {
            const subjectResult = await client.query(`
                SELECT id
                FROM co_curricular_subjects
                WHERE school_id = $1
                  AND id = ANY($2::bigint[])
                  AND LOWER(status) = 'active'
            `, [schoolId, coCurricularSubjectIds]);

            if (
                subjectResult.rows.length !==
                coCurricularSubjectIds.length
            ) {
                throw new Error(
                    "One or more selected co-curricular subjects do not belong to your school or are inactive."
                );
            }
        }

        /*
         * Validate optional curricular teacher selections.
         */
        const teacherIds = [
            ...new Set(
                curricularRequirements
                    .map(item => item.teacherId)
                    .filter(id => id !== null)
            )
        ];

        if (teacherIds.length) {
            const teacherResult = await client.query(`
                SELECT id
                FROM teachers
                WHERE school_id = $1
                  AND id = ANY($2::bigint[])
            `, [schoolId, teacherIds]);

            if (teacherResult.rows.length !== teacherIds.length) {
                throw new Error(
                    "One or more selected teachers do not belong to your school."
                );
            }
        }

        /*
         * Replace requirements only for selected classes.
         * Unselected classes remain untouched.
         */
        await client.query(`
            DELETE FROM timetable_subject_requirements
            WHERE settings_id = $1
              AND category = 'curricular'
              AND class_id = ANY($2::bigint[])
        `, [settingsId, selectedClassIds]);

        await client.query(`
            DELETE FROM timetable_co_curricular_requirements
            WHERE settings_id = $1
              AND class_id = ANY($2::bigint[])
        `, [settingsId, selectedClassIds]);

        /*
         * Save curricular requirements.
         */
        for (const item of curricularRequirements) {
            await client.query(`
                INSERT INTO timetable_subject_requirements (
                    settings_id,
                    class_id,
                    subclass_id,
                    subject_id,
                    category,
                    periods_per_week,
                    double_periods_per_week,
                    preferred_day,
                    preferred_period,
                    teacher_id,
                    is_active,
                    updated_at
                )
                VALUES (
                    $1, $2, $3, $4, 'curricular',
                    $5, $6, $7, $8, $9, $10, NOW()
                )
            `, [
                settingsId,
                item.classId,
                item.subclassId,
                item.subjectId,
                item.periodsPerWeek,
                item.doublePeriodsPerWeek,
                item.preferredDay,
                item.preferredPeriod,
                item.teacherId,
                item.isActive
            ]);
        }

        /*
         * Save co-curricular requirements separately.
         */
        for (const item of coCurricularRequirements) {
            await client.query(`
                INSERT INTO timetable_co_curricular_requirements (
                    settings_id,
                    school_id,
                    academic_year_id,
                    class_id,
                    subclass_id,
                    co_curricular_subject_id,
                    periods_per_week,
                    double_periods_per_week,
                    preferred_day,
                    preferred_period,
                    is_active,
                    updated_at
                )
                VALUES (
                    $1, $2, $3, $4, $5, $6,
                    $7, $8, $9, $10, $11, NOW()
                )
            `, [
                settingsId,
                schoolId,
                academicYearId,
                item.classId,
                item.subclassId,
                item.subjectId,
                item.periodsPerWeek,
                item.doublePeriodsPerWeek,
                item.preferredDay,
                item.preferredPeriod,
                item.isActive
            ]);
        }

        await client.query("COMMIT");

        return json({
            success: true,
            message: "Timetable requirements saved successfully.",
            settingsId,
            academicYearId,
            summary: {
                selectedClasses: selectedClassIds.length,
                curricularRequirements:
                    curricularRequirements.length,
                coCurricularRequirements:
                    coCurricularRequirements.length
            }
        });

    } catch (error) {
        if (client) {
            await client.query("ROLLBACK").catch(() => {});
        }

        console.error(
            "Save timetable requirements error:",
            error
        );

        return errorResponse(
            error.message || "Could not save timetable requirements.",
            500
        );

    } finally {
        if (client) {
            await client.end().catch(() => {});
        }
    }
}
