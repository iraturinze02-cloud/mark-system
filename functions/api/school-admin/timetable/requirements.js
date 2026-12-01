import {
    connectDB,
    requireSchoolAdmin,
    json
} from "../../../_utils.js";

/*
 * Fila Grades System — Timetable Requirements API
 *
 * GET  /api/school-admin/timetable/requirements?academic_year_id=...
 * PUT  /api/school-admin/timetable/requirements
 *
 * Curricular requirements are stored in timetable_subject_requirements
 * with category='curricular'. Co-curricular requirements are stored in
 * timetable_co_curricular_requirements. Existing teacher assignments are
 * read only and are never modified by this endpoint.
 */

function errorResponse(message, status = 400) {
    return json({ success: false, message }, status);
}

function positiveInteger(value, label) {
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number <= 0) {
        throw new Error(`${label} must be a valid positive number.`);
    }
    return number;
}

function optionalPositiveInteger(value, label) {
    if (value === null || value === undefined || value === "") return null;
    return positiveInteger(value, label);
}

function normalizeRequirement(item, category) {
    if (!item || typeof item !== "object") {
        throw new Error("An invalid subject requirement was supplied.");
    }

    const classId = positiveInteger(item.classId, "Class");
    const subclassId = optionalPositiveInteger(item.subclassId, "Subclass");
    const subjectId = positiveInteger(
        category === "curricular" ? item.subjectId : item.coCurricularSubjectId,
        "Subject"
    );
    const periodsPerWeek = Number(item.periodsPerWeek);
    const doublePeriodsPerWeek = Number(item.doublePeriodsPerWeek ?? 0);
    const rawPreferredSlots = item.preferredSlots ?? item.preferred_slots ?? [];
    if (!Array.isArray(rawPreferredSlots)) throw new Error("Preferred day and period combinations must be an array.");
    const preferredSlots = rawPreferredSlots.map(slot => {
        const day = positiveInteger(slot?.day ?? slot?.dayOfWeek, "Preferred day");
        const period = positiveInteger(slot?.period ?? slot?.periodNumber, "Preferred period");
        if (day < 1 || day > 7) throw new Error("Preferred day must be between 1 and 7.");
        if (period > 30) throw new Error("Preferred period cannot be greater than 30.");
        return { day, period };
    });
    const uniquePreferredSlots = [...new Map(preferredSlots.map(slot => [`${slot.day}:${slot.period}`, slot])).values()];

    if (!Number.isInteger(periodsPerWeek) || periodsPerWeek < 1 || periodsPerWeek > 100) {
        throw new Error("Periods per week must be between 1 and 100.");
    }
    if (
        !Number.isInteger(doublePeriodsPerWeek) ||
        doublePeriodsPerWeek < 0 ||
        doublePeriodsPerWeek * 2 > periodsPerWeek
    ) {
        throw new Error("Double periods must be zero or greater, and two periods must be available for every double period.");
    }

    return {
        classId,
        subclassId,
        subjectId,
        periodsPerWeek,
        doublePeriodsPerWeek,
        preferredSlots: uniquePreferredSlots,
        teacherId: category === "curricular"
            ? optionalPositiveInteger(item.teacherId, "Teacher")
            : null,
        isActive: item.isActive !== false
    };
}

function deduplicateRequirements(items, category) {
    if (!Array.isArray(items)) {
        throw new Error(`The ${category} requirements must be an array.`);
    }
    const seen = new Set();
    return items.map(item => {
        const normalized = normalizeRequirement(item, category);
        const key = `${normalized.classId}:${normalized.subclassId ?? 0}:${normalized.subjectId}`;
        if (seen.has(key)) {
            throw new Error(`A duplicate ${category} requirement was supplied for class ${normalized.classId}.`);
        }
        seen.add(key);
        return normalized;
    });
}

function uniqueByTeacher(rows) {
    const seen = new Set();
    return rows.filter(row => {
        const id = Number(row.teacher_id);
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
    });
}

/*
 * Assignment inheritance for curricular assignments:
 * - For a subclass, a subclass-specific assignment overrides the whole-class one.
 * - At the same scope, academic-year-specific rows override legacy NULL-year rows.
 * - If no subclass-specific assignment exists for that subject, inherit whole-class.
 * - Multiple different effective teachers are returned as an explicit conflict.
 * - Duplicate rows for the same teacher (for example, one per term) count as one teacher.
 */
function resolveEffectiveAssignments(assignments, academicYearId, classId, subclassId, subjectId, subjectField) {
    const matching = assignments.filter(row =>
        Number(row.class_id) === Number(classId) &&
        Number(row[subjectField]) === Number(subjectId)
    );

    let chosenScope = "whole_class";
    let candidates = [];

    if (subclassId !== null && subclassId !== undefined) {
        const subclassRows = matching.filter(row =>
            Number(row.subclass_id) === Number(subclassId) &&
            (row.academic_year_id === null || Number(row.academic_year_id) === Number(academicYearId))
        );
        const subclassYearRows = subclassRows.filter(row => Number(row.academic_year_id) === Number(academicYearId));
        candidates = subclassYearRows.length
            ? subclassYearRows
            : subclassRows.filter(row => row.academic_year_id === null);
        if (candidates.length) chosenScope = "subclass";
    }

    if (!candidates.length) {
        const wholeRows = matching.filter(row =>
            (row.subclass_id === null || row.subclass_id === undefined) &&
            (row.academic_year_id === null || Number(row.academic_year_id) === Number(academicYearId))
        );
        const wholeYearRows = wholeRows.filter(row => Number(row.academic_year_id) === Number(academicYearId));
        candidates = wholeYearRows.length
            ? wholeYearRows
            : wholeRows.filter(row => row.academic_year_id === null);
        chosenScope = "whole_class";
    }

    return uniqueByTeacher(candidates).map(row => ({
        assignmentId: row.id,
        classId: Number(row.class_id),
        subclassId: subclassId === null ? null : Number(subclassId),
        subjectId: Number(row[subjectField]),
        teacherId: Number(row.teacher_id),
        teacherName: row.teacher_name,
        source: chosenScope,
        sourceSubclassId: chosenScope === "subclass" ? Number(row.subclass_id) : null,
        academicYearId: row.academic_year_id === null ? null : Number(row.academic_year_id)
    }));
}

function buildEffectiveAssignments(classes, subjects, assignments, academicYearId, subjectField, category) {
    const effective = [];
    const conflicts = [];

    for (const schoolClass of classes) {
        const scopes = [
            { subclassId: null, subclassName: null },
            ...(schoolClass.subclasses || []).map(subclass => ({
                subclassId: Number(subclass.id),
                subclassName: subclass.subclassName
            }))
        ];
        const applicableSubjects = category === "curricular"
            ? subjects.filter(subject => subject.education_level === schoolClass.educationLevel)
            : subjects;

        for (const scope of scopes) {
            for (const subject of applicableSubjects) {
                const subjectId = Number(subject.id);
                const teachers = resolveEffectiveAssignments(
                    assignments,
                    academicYearId,
                    schoolClass.id,
                    scope.subclassId,
                    subjectId,
                    subjectField
                );
                const assignmentConflict = teachers.length > 1;

                if (assignmentConflict) {
                    conflicts.push({
                        category,
                        classId: Number(schoolClass.id),
                        className: schoolClass.className,
                        subclassId: scope.subclassId,
                        subclassName: scope.subclassName,
                        subjectId,
                        subjectName: subject.subject_name,
                        teacherIds: teachers.map(item => item.teacherId),
                        teacherNames: teachers.map(item => item.teacherName),
                        message: `More than one effective teacher is assigned to ${subject.subject_name} for ${scope.subclassName || schoolClass.className}.`
                    });
                }

                // Flat rows are intentional: the wizard reads teacherId/teacherName
                // directly from each item in effective*Assignments.
                for (const teacher of teachers) {
                    effective.push({
                        ...teacher,
                        classId: Number(schoolClass.id),
                        className: schoolClass.className,
                        subclassId: scope.subclassId,
                        subclassName: scope.subclassName,
                        subjectId,
                        subjectName: subject.subject_name,
                        coCurricularSubjectId: category === "co_curricular" ? subjectId : undefined,
                        assignmentConflict
                    });
                }
            }
        }
    }

    return { effective, conflicts };
}

function mapSavedCurricular(row) {
    return {
        id: row.id,
        classId: Number(row.class_id),
        subclassId: row.subclass_id === null ? null : Number(row.subclass_id),
        subjectId: Number(row.subject_id),
        periodsPerWeek: Number(row.periods_per_week),
        doublePeriodsPerWeek: Number(row.double_periods_per_week),
        preferredSlots: Array.isArray(row.preferred_slots) ? row.preferred_slots : (
            row.preferred_day !== null && row.preferred_period !== null
                ? [{ day: Number(row.preferred_day), period: Number(row.preferred_period) }]
                : []
        ),
        teacherId: row.teacher_id === null ? null : Number(row.teacher_id),
        isActive: row.is_active
    };
}

function mapSavedCoCurricular(row) {
    return {
        id: row.id,
        classId: Number(row.class_id),
        subclassId: row.subclass_id === null ? null : Number(row.subclass_id),
        coCurricularSubjectId: Number(row.co_curricular_subject_id),
        periodsPerWeek: Number(row.periods_per_week),
        doublePeriodsPerWeek: Number(row.double_periods_per_week),
        preferredSlots: Array.isArray(row.preferred_slots) ? row.preferred_slots : (
            row.preferred_day !== null && row.preferred_period !== null
                ? [{ day: Number(row.preferred_day), period: Number(row.preferred_period) }]
                : []
        ),
        isActive: row.is_active
    };
}

/* ================================ GET ================================ */
export async function onRequestGet(context) {
    const auth = await requireSchoolAdmin(context);
    if (auth.error) return auth.error;

    const schoolId = Number(auth.schoolId);
    if (!Number.isSafeInteger(schoolId) || schoolId <= 0) {
        return errorResponse("Your school account could not be identified.", 403);
    }

    let client;
    try {
        const url = new URL(context.request.url);
        const academicYearId = positiveInteger(url.searchParams.get("academic_year_id"), "Academic year");
        client = await connectDB(context);

        const yearResult = await client.query(`
            SELECT id, year_name, start_date, end_date, status
            FROM academic_years
            WHERE id = $1 AND school_id = $2
            LIMIT 1
        `, [academicYearId, schoolId]);
        if (!yearResult.rows.length) {
            return errorResponse("The selected academic year does not belong to your school.", 404);
        }

        const settingsResult = await client.query(`
            SELECT id, max_periods_per_day, max_periods_per_week
            FROM school_timetable_settings
            WHERE school_id = $1 AND academic_year_id = $2
            LIMIT 1
        `, [schoolId, academicYearId]);
        const settings = settingsResult.rows[0] || null;
        const settingsId = settings ? Number(settings.id) : null;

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
            SELECT id, class_id, subclass_name
            FROM school_class_subclasses
            WHERE school_id = $1
              AND academic_year_id = $2
              AND LOWER(status) = 'active'
            ORDER BY class_id, subclass_name
        `, [schoolId, academicYearId]);

        const subclasses = subclassesResult.rows.map(row => ({
            id: Number(row.id),
            classId: Number(row.class_id),
            subclassName: row.subclass_name
        }));

        const classes = classesResult.rows.map(row => ({
            id: Number(row.id),
            classId: Number(row.id),
            className: row.class_name,
            levelId: Number(row.level_id),
            educationLevel: row.education_level,
            subclasses: subclasses.filter(sub => sub.classId === Number(row.id))
        }));

        const curricularSubjectsResult = await client.query(`
            SELECT DISTINCT
                s.id,
                s.subject_name,
                s.subject_code,
                scl.education_level
            FROM subjects s
            INNER JOIN subject_class_levels scl ON scl.subject_id = s.id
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

        const coCurricularSubjectsResult = await client.query(`
            SELECT id, subject_name, description
            FROM co_curricular_subjects
            WHERE school_id = $1
              AND LOWER(status) = 'active'
            ORDER BY subject_name
        `, [schoolId]);

        // Include year-specific and legacy rows at both whole-class and subclass scopes.
        // Only active teacher accounts with a valid teacher profile are effective.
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
               AND u.school_id = ta.school_id
            WHERE ta.school_id = $1
              AND (ta.academic_year_id = $2 OR ta.academic_year_id IS NULL)
              AND LOWER(COALESCE(u.status, '')) = 'active'
              AND LOWER(COALESCE(u.role, '')) = 'teacher'
            ORDER BY ta.class_id, ta.subject_id, ta.subclass_id NULLS FIRST,
                     ta.academic_year_id DESC NULLS LAST, ta.teacher_id
        `, [schoolId, academicYearId]);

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
               AND u.school_id = cta.school_id
            WHERE cta.school_id = $1
              AND cta.academic_year_id = $2
              AND LOWER(COALESCE(u.status, '')) = 'active'
              AND LOWER(COALESCE(u.role, '')) = 'teacher'
            ORDER BY cta.class_id, cta.co_curricular_subject_id,
                     cta.subclass_id NULLS FIRST, cta.teacher_id
        `, [schoolId, academicYearId]);

        const curricularEffective = buildEffectiveAssignments(
            classes,
            curricularSubjectsResult.rows,
            curricularAssignmentsResult.rows,
            academicYearId,
            "subject_id",
            "curricular"
        );
        const coCurricularEffective = buildEffectiveAssignments(
            classes,
            coCurricularSubjectsResult.rows,
            coCurricularAssignmentsResult.rows,
            academicYearId,
            "co_curricular_subject_id",
            "co_curricular"
        );

        let curricularRequirements = [];
        let coCurricularRequirements = [];
        if (settingsId !== null) {
            const [curricularSaved, coCurricularSaved] = await Promise.all([
                client.query(`
                    SELECT id, class_id, subclass_id, subject_id,
                           periods_per_week, double_periods_per_week,
                           preferred_day, preferred_period, preferred_slots, teacher_id, is_active
                    FROM timetable_subject_requirements
                    WHERE settings_id = $1 AND category = 'curricular'
                    ORDER BY class_id, subclass_id NULLS FIRST, subject_id
                `, [settingsId]),
                client.query(`
                    SELECT id, class_id, subclass_id, co_curricular_subject_id,
                           periods_per_week, double_periods_per_week,
                           preferred_day, preferred_period, preferred_slots, is_active
                    FROM timetable_co_curricular_requirements
                    WHERE settings_id = $1
                    ORDER BY class_id, subclass_id NULLS FIRST, co_curricular_subject_id
                `, [settingsId])
            ]);
            curricularRequirements = curricularSaved.rows.map(mapSavedCurricular);
            coCurricularRequirements = coCurricularSaved.rows.map(mapSavedCoCurricular);
        }

        const subjects = curricularSubjectsResult.rows.map(row => ({
            id: Number(row.id),
            subjectId: Number(row.id),
            subjectName: row.subject_name,
            subjectCode: row.subject_code,
            educationLevel: row.education_level
        }));
        const coCurricularSubjects = coCurricularSubjectsResult.rows.map(row => ({
            id: Number(row.id),
            coCurricularSubjectId: Number(row.id),
            subjectName: row.subject_name,
            description: row.description
        }));

        return json({
            success: true,
            academicYear: yearResult.rows[0],
            settings: settings ? {
                id: Number(settings.id),
                maxPeriodsPerDay: Number(settings.max_periods_per_day),
                maxPeriodsPerWeek: Number(settings.max_periods_per_week)
            } : null,
            classes,
            subclasses,
            // These aliases match the current 11-page wizard's property names.
            subjects,
            curricularSubjects: subjects,
            coCurricularSubjects,
            curricularRequirements,
            coCurricularRequirements,
            effectiveCurricularAssignments: curricularEffective.effective,
            effectiveCoCurricularAssignments: coCurricularEffective.effective,
            assignmentConflicts: [
                ...curricularEffective.conflicts,
                ...coCurricularEffective.conflicts
            ],
            // Keep raw assignment lists available for diagnostics and future UI use.
            curricularAssignments: curricularAssignmentsResult.rows.map(row => ({
                id: Number(row.id),
                classId: Number(row.class_id),
                subclassId: row.subclass_id === null ? null : Number(row.subclass_id),
                subjectId: Number(row.subject_id),
                teacherId: Number(row.teacher_id),
                teacherName: row.teacher_name,
                academicYearId: row.academic_year_id === null ? null : Number(row.academic_year_id),
                termId: row.term_id === null ? null : Number(row.term_id)
            })),
            coCurricularAssignments: coCurricularAssignmentsResult.rows.map(row => ({
                id: Number(row.id),
                classId: Number(row.class_id),
                subclassId: row.subclass_id === null ? null : Number(row.subclass_id),
                coCurricularSubjectId: Number(row.co_curricular_subject_id),
                teacherId: Number(row.teacher_id),
                teacherName: row.teacher_name,
                academicYearId: Number(row.academic_year_id)
            }))
        });
    } catch (error) {
        console.error("Load timetable requirements error:", error);
        return errorResponse(error.message || "Could not load timetable requirements.", 500);
    } finally {
        if (client) await client.end().catch(() => {});
    }
}

/* ================================ PUT ================================ */
export async function onRequestPut(context) {
    const auth = await requireSchoolAdmin(context);
    if (auth.error) return auth.error;

    const schoolId = Number(auth.schoolId);
    if (!Number.isSafeInteger(schoolId) || schoolId <= 0) {
        return errorResponse("Your school account could not be identified.", 403);
    }

    let payload;
    try {
        payload = await context.request.json();
    } catch {
        return errorResponse("Invalid request body.");
    }

    let client;
    try {
        const academicYearId = positiveInteger(payload.academicYearId, "Academic year");
        if (!Array.isArray(payload.selectedClassIds) || payload.selectedClassIds.length === 0) {
            return errorResponse("Select at least one class to save requirements.");
        }
        const selectedClassIds = [...new Set(payload.selectedClassIds.map(id => positiveInteger(id, "Selected class")))];
        const curricularRequirements = deduplicateRequirements(payload.curricularRequirements ?? [], "curricular");
        const coCurricularRequirements = deduplicateRequirements(payload.coCurricularRequirements ?? [], "co_curricular");

        for (const item of [...curricularRequirements, ...coCurricularRequirements]) {
            if (!selectedClassIds.includes(item.classId)) {
                throw new Error(`A requirement belongs to class ${item.classId}, which was not included in the selected classes.`);
            }
        }

        client = await connectDB(context);
        await client.query("BEGIN");

        const yearResult = await client.query(`
            SELECT id FROM academic_years
            WHERE id = $1 AND school_id = $2
            LIMIT 1
        `, [academicYearId, schoolId]);
        if (!yearResult.rows.length) {
            throw new Error("The selected academic year does not belong to your school.");
        }

        const settingsResult = await client.query(`
            SELECT id FROM school_timetable_settings
            WHERE school_id = $1 AND academic_year_id = $2
            LIMIT 1
        `, [schoolId, academicYearId]);
        if (!settingsResult.rows.length) {
            throw new Error("Save the timetable configuration for this academic year before saving subject requirements.");
        }
        const settingsId = Number(settingsResult.rows[0].id);

        const classResult = await client.query(`
            SELECT c.id, c.level_id
            FROM classes c
            INNER JOIN school_levels sl
                ON sl.level_id = c.level_id AND sl.school_id = $1
            WHERE c.id = ANY($2::bigint[])
        `, [schoolId, selectedClassIds]);
        if (classResult.rows.length !== selectedClassIds.length) {
            throw new Error("One or more selected classes do not belong to the education levels configured for your school.");
        }
        const selectedClasses = new Map(classResult.rows.map(row => [Number(row.id), Number(row.level_id)]));

        const allRequirements = [...curricularRequirements, ...coCurricularRequirements];
        const subclassIds = [...new Set(allRequirements.map(item => item.subclassId).filter(id => id !== null))];
        const validSubclasses = new Map();
        if (subclassIds.length) {
            const subclassResult = await client.query(`
                SELECT id, class_id
                FROM school_class_subclasses
                WHERE id = ANY($1::bigint[])
                  AND school_id = $2
                  AND academic_year_id = $3
                  AND LOWER(status) = 'active'
            `, [subclassIds, schoolId, academicYearId]);
            for (const row of subclassResult.rows) validSubclasses.set(Number(row.id), Number(row.class_id));
            if (validSubclasses.size !== subclassIds.length) {
                throw new Error("One or more selected subclasses are invalid or inactive for this academic year.");
            }
            for (const item of allRequirements) {
                if (item.subclassId !== null && validSubclasses.get(item.subclassId) !== item.classId) {
                    throw new Error("A selected subclass does not belong to its specified class.");
                }
            }
        }

        // Verify each curricular subject is assigned to the class's education level.
        const curricularSubjectIds = [...new Set(curricularRequirements.map(item => item.subjectId))];
        const levelNames = { 1: "Primary", 2: "Lower Secondary", 3: "Upper Secondary" };
        if (curricularSubjectIds.length) {
            const subjectResult = await client.query(`
                SELECT subject_id, education_level
                FROM subject_class_levels
                WHERE subject_id = ANY($1::bigint[])
            `, [curricularSubjectIds]);
            const subjectLevels = new Map();
            for (const row of subjectResult.rows) {
                if (!subjectLevels.has(Number(row.subject_id))) subjectLevels.set(Number(row.subject_id), new Set());
                subjectLevels.get(Number(row.subject_id)).add(row.education_level);
            }
            for (const item of curricularRequirements) {
                const levelName = levelNames[selectedClasses.get(item.classId)];
                if (!subjectLevels.has(item.subjectId) || !subjectLevels.get(item.subjectId).has(levelName)) {
                    throw new Error(`The selected curricular subject is not applicable to class ${item.classId}.`);
                }
            }
        }

        // Verify all co-curricular subjects belong to this school and are active.
        const coCurricularSubjectIds = [...new Set(coCurricularRequirements.map(item => item.subjectId))];
        if (coCurricularSubjectIds.length) {
            const subjectResult = await client.query(`
                SELECT id FROM co_curricular_subjects
                WHERE school_id = $1
                  AND id = ANY($2::bigint[])
                  AND LOWER(status) = 'active'
            `, [schoolId, coCurricularSubjectIds]);
            if (subjectResult.rows.length !== coCurricularSubjectIds.length) {
                throw new Error("One or more selected co-curricular subjects do not belong to your school or are inactive.");
            }
        }

        // Validate selected curricular teachers against active teacher profiles and
        // existing effective assignments. No assignment records are changed here.
        const selectedTeacherIds = [...new Set(curricularRequirements.map(item => item.teacherId).filter(id => id !== null))];
        if (selectedTeacherIds.length) {
            const teacherResult = await client.query(`
                SELECT t.id
                FROM teachers t
                INNER JOIN users u ON u.id = t.user_id
                WHERE t.school_id = $1
                  AND t.id = ANY($2::bigint[])
                  AND u.school_id = $1
                  AND LOWER(COALESCE(u.status, '')) = 'active'
                  AND LOWER(COALESCE(u.role, '')) = 'teacher'
            `, [schoolId, selectedTeacherIds]);
            if (teacherResult.rows.length !== selectedTeacherIds.length) {
                throw new Error("One or more selected teachers are not active teacher accounts in your school.");
            }

            const assignmentResult = await client.query(`
                SELECT ta.id, ta.class_id, ta.subclass_id, ta.subject_id,
                       ta.teacher_id, ta.academic_year_id, ta.term_id,
                       u.full_name AS teacher_name
                FROM teacher_assignments ta
                INNER JOIN teachers t ON t.id = ta.teacher_id AND t.school_id = ta.school_id
                INNER JOIN users u ON u.id = t.user_id AND u.school_id = ta.school_id
                WHERE ta.school_id = $1
                  AND (ta.academic_year_id = $2 OR ta.academic_year_id IS NULL)
                  AND ta.teacher_id = ANY($3::bigint[])
                  AND LOWER(COALESCE(u.status, '')) = 'active'
                  AND LOWER(COALESCE(u.role, '')) = 'teacher'
            `, [schoolId, academicYearId, selectedTeacherIds]);

            for (const requirement of curricularRequirements.filter(item => item.teacherId !== null)) {
                const effective = resolveEffectiveAssignments(
                    assignmentResult.rows,
                    academicYearId,
                    requirement.classId,
                    requirement.subclassId,
                    requirement.subjectId,
                    "subject_id"
                );
                if (!effective.some(row => row.teacherId === requirement.teacherId)) {
                    throw new Error(`The selected teacher is not an effective assignment for subject ${requirement.subjectId} in class ${requirement.classId}${requirement.subclassId ? `, subclass ${requirement.subclassId}` : ""}.`);
                }
            }
        }

        // Replace only requirements belonging to the selected classes.
        // All other classes' requirements remain untouched.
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

        for (const item of curricularRequirements) {
            await client.query(`
                INSERT INTO timetable_subject_requirements (
                    settings_id, class_id, subclass_id, subject_id, category,
                    periods_per_week, double_periods_per_week,
                    preferred_day, preferred_period, preferred_slots, teacher_id, is_active, updated_at
                ) VALUES ($1, $2, $3, $4, 'curricular', $5, $6, NULL, NULL, $7::jsonb, $8, $9, NOW())
            `, [
                settingsId, item.classId, item.subclassId, item.subjectId,
                item.periodsPerWeek, item.doublePeriodsPerWeek,
                JSON.stringify(item.preferredSlots), item.teacherId, item.isActive
            ]);
        }

        for (const item of coCurricularRequirements) {
            await client.query(`
                INSERT INTO timetable_co_curricular_requirements (
                    settings_id, school_id, academic_year_id, class_id, subclass_id,
                    co_curricular_subject_id, periods_per_week, double_periods_per_week,
                    preferred_day, preferred_period, preferred_slots, is_active, updated_at
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, NULL, $9::jsonb, $10, NOW())
            `, [
                settingsId, schoolId, academicYearId, item.classId, item.subclassId,
                item.subjectId, item.periodsPerWeek, item.doublePeriodsPerWeek,
                JSON.stringify(item.preferredSlots), item.isActive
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
                curricularRequirements: curricularRequirements.length,
                coCurricularRequirements: coCurricularRequirements.length
            }
        });
    } catch (error) {
        if (client) await client.query("ROLLBACK").catch(() => {});
        console.error("Save timetable requirements error:", error);
        return errorResponse(error.message || "Could not save timetable requirements.", 400);
    } finally {
        if (client) await client.end().catch(() => {});
    }
}
