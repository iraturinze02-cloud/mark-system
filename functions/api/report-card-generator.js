import {
    connectDB,
    authenticateRole,
    json
} from "../_utils.js";

/*
 * Fila Grades - term report-card calculation and readiness.
 * Access: School Admin and DOS only.
 *
 * Required for each assigned curricular subject:
 * - At least one test, and every configured test must be closed.
 * - At least one examination.
 * - Every active enrolled learner in the selected scope must have
 *   a mark for every test and examination.
 *
 * Calculation matches teacher-results.html:
 *   (sum of test marks / sum of test maxima) * overall_test_max
 * + (sum of exam marks / sum of exam maxima) * overall_exam_max
 * Defaults: 90 + 90. Missing marks are never converted to zero.
 */

const validId = value => /^[1-9]\d*$/.test(String(value ?? ""));

function gradeFor(percentage) {
    if (percentage === null || !Number.isFinite(Number(percentage))) return "Pending";
    const p = Number(percentage);
    if (p >= 80) return "A";
    if (p >= 75) return "B";
    if (p >= 70) return "C";
    if (p >= 65) return "D";
    if (p >= 60) return "E";
    if (p >= 50) return "S";
    return "F";
}

export async function onRequestGet(context) {
    const auth = await authenticateRole(context, ["school_admin", "dos"]);
    if (auth.error) return auth.error;

    const schoolId = String(auth.schoolId || "");
    if (!validId(schoolId)) {
        return json({ success: false, message: "Your account is not linked to a valid school." }, 403);
    }

    const url = new URL(context.request.url);
    const academicYearId = url.searchParams.get("academic_year_id");
    const termId = url.searchParams.get("term_id");
    const classId = url.searchParams.get("class_id");
    const subclassParam = url.searchParams.get("subclass_id") || "";
    const subclassId = subclassParam || null;

    if (![academicYearId, termId, classId].every(validId) || (subclassId && !validId(subclassId))) {
        return json({ success: false, message: "Select a valid academic year, term and class." }, 400);
    }

    let db;
    try {
        db = await connectDB(context);

        const scopeResult = await db.query(`
            SELECT s.school_name, ay.year_name, tm.term_name, tm.term_number,
                   c.class_name, c.level_id
            FROM schools s
            INNER JOIN academic_years ay ON ay.school_id = s.id AND ay.id = $2
            INNER JOIN terms tm ON tm.school_id = s.id AND tm.academic_year_id = ay.id AND tm.id = $3
            INNER JOIN classes c ON c.id = $4
            INNER JOIN school_levels sl ON sl.school_id = s.id AND sl.level_id = c.level_id
            WHERE s.id = $1
            LIMIT 1
        `, [schoolId, academicYearId, termId, classId]);

        if (!scopeResult.rowCount) {
            return json({ success: false, message: "The selected academic period or class does not belong to your school." }, 403);
        }
        const scope = scopeResult.rows[0];

        if (String(scope.level_id) === "4") {
            return json({
                success: false,
                code: "PREPRIMARY_SEPARATE_REPORTING",
                message: "Pre-Primary uses developmental reporting. It does not use the Primary/Secondary test-and-examination calculation."
            }, 409);
        }

        if (subclassId) {
            const subResult = await db.query(`
                SELECT id, subclass_name FROM school_class_subclasses
                WHERE id = $1 AND school_id = $2 AND academic_year_id = $3
                  AND class_id = $4 AND LOWER(TRIM(status)) = 'active'
                LIMIT 1
            `, [subclassId, schoolId, academicYearId, classId]);
            if (!subResult.rowCount) {
                return json({ success: false, message: "The selected subclass does not belong to this class and academic year." }, 400);
            }
            scope.subclass_name = subResult.rows[0].subclass_name;
        }

        // Only currently active enrollments are report-card candidates.
        const studentResult = await db.query(`
            SELECT DISTINCT ON (s.id)
                s.id::text AS student_id, s.full_name, s.student_code,
                se.subclass_id::text AS subclass_id,
                scs.subclass_name
            FROM student_enrollments se
            INNER JOIN students s ON s.id = se.student_id
                AND s.school_id = se.school_id AND s.status = 'active'
            LEFT JOIN school_class_subclasses scs ON scs.id = se.subclass_id
                AND scs.school_id = se.school_id
                AND scs.academic_year_id = se.academic_year_id
                AND scs.class_id = se.class_id
            WHERE se.school_id = $1 AND se.academic_year_id = $2
              AND se.term_id = $3 AND se.class_id = $4
              AND LOWER(TRIM(se.status)) = 'active'
              AND ($5::bigint IS NULL OR se.subclass_id = $5)
            ORDER BY s.id, se.created_at DESC NULLS LAST, se.id DESC
        `, [schoolId, academicYearId, termId, classId, subclassId]);

        if (!studentResult.rowCount) {
            return json({
                success: true, ready: false, scope,
                summary: { students: 0, subjects: 0, missing_marks: 0, missing_tests: 0, missing_exams: 0, open_tests: 0 },
                issues: [{ type: "no_students", message: "There are no active learners enrolled in this class and period." }],
                students: [], subjects: []
            });
        }

        // Subject list is derived from the school's class-subject teacher assignments.
        const subjectResult = await db.query(`
            SELECT
                sub.id::text AS subject_id,
                sub.subject_name,
                COUNT(DISTINCT ta.teacher_id)::int AS assigned_teacher_count,
                MIN(ta.teacher_id)::text AS teacher_id
            FROM teacher_assignments ta
            INNER JOIN subjects sub ON sub.id = ta.subject_id
            WHERE ta.school_id = $1 AND ta.class_id = $2
            GROUP BY sub.id, sub.subject_name
            ORDER BY sub.subject_name
        `, [schoolId, classId]);

        if (!subjectResult.rowCount) {
            return json({
                success: true, ready: false, scope,
                summary: { students: studentResult.rowCount, subjects: 0, missing_marks: 0, missing_tests: 0, missing_exams: 0, open_tests: 0 },
                issues: [{ type: "no_subjects", message: "No curricular subjects are assigned to this class. Check teacher/subject assignments before generating report cards." }],
                students: [], subjects: []
            });
        }

        const subjects = [];
        const issues = [];
        let missingMarks = 0, missingTests = 0, missingExams = 0, openTests = 0;
        const students = studentResult.rows.map(s => ({
            id: String(s.student_id), name: s.full_name, code: s.student_code,
            subclass_id: s.subclass_id, subclass_name: s.subclass_name, subjects: [],
            complete: true, total: 0, maximum: 0, percentage: null, grade: "Pending"
        }));

        for (const subjectRow of subjectResult.rows) {
            const subjectId = String(subjectRow.subject_id);
            const subject = {
                id: subjectId, name: subjectRow.subject_name,
                teacher_count: Number(subjectRow.assigned_teacher_count),
                tests: [], examinations: [], settings: { overall_test_max: 90, overall_exam_max: 90 },
                complete: true, issues: []
            };

            if (subject.teacher_count !== 1) {
                subject.complete = false;
                subject.issues.push(subject.teacher_count === 0
                    ? "No teacher is assigned to this subject."
                    : "More than one teacher is assigned to this subject; grading settings are ambiguous.");
            } else {
                const settingsResult = await db.query(`
                    SELECT overall_test_max, overall_exam_max
                    FROM grading_settings
                    WHERE teacher_id = $1 AND school_id = $2 AND class_id = $3
                      AND subject_id = $4 AND academic_year_id = $5 AND term_id = $6
                    LIMIT 1
                `, [subjectRow.teacher_id, schoolId, classId, subjectId, academicYearId, termId]);
                if (settingsResult.rowCount) {
                    subject.settings = {
                        overall_test_max: Number(settingsResult.rows[0].overall_test_max),
                        overall_exam_max: Number(settingsResult.rows[0].overall_exam_max)
                    };
                }
            }

            const testsResult = await db.query(`
                SELECT DISTINCT t.id::text AS id, t.test_name AS name,
                       LOWER(TRIM(t.status)) AS status, ts.total_marks AS maximum_mark
                FROM test_schools tsc
                INNER JOIN tests t ON t.id = tsc.test_id
                INNER JOIN test_classes tc ON tc.test_id = t.id AND tc.school_id = tsc.school_id
                INNER JOIN test_subjects ts ON ts.test_id = t.id AND ts.subject_id = $5
                WHERE tsc.school_id = $1 AND tsc.academic_year_id = $2
                  AND tsc.term_id = $3 AND tc.class_id = $4
                ORDER BY t.id
            `, [schoolId, academicYearId, termId, classId, subjectId]);

            const examsResult = await db.query(`
                SELECT id::text, exam_name AS name, total_marks AS maximum_mark
                FROM examinations
                WHERE school_id = $1 AND class_id = $2 AND subject_id = $3
                  AND academic_year_id = $4 AND term_id = $5
                ORDER BY exam_date NULLS LAST, created_at, id
            `, [schoolId, classId, subjectId, academicYearId, termId]);

            if (!testsResult.rowCount) {
                missingTests++;
                subject.complete = false;
                subject.issues.push("No test has been created for this subject in the selected term.");
            }
            if (!examsResult.rowCount) {
                missingExams++;
                subject.complete = false;
                subject.issues.push("No examination has been created for this subject in the selected term.");
            }

            const tests = testsResult.rows;
            const exams = examsResult.rows;
            for (const test of tests) {
                if (test.status !== "closed") {
                    openTests++;
                    subject.complete = false;
                    subject.issues.push(`Test “${test.name}” is not closed.`);
                }
                if (!(Number(test.maximum_mark) > 0)) {
                    subject.complete = false;
                    subject.issues.push(`Test “${test.name}” has an invalid maximum mark.`);
                }
            }
            for (const exam of exams) {
                if (!(Number(exam.maximum_mark) > 0)) {
                    subject.complete = false;
                    subject.issues.push(`Examination “${exam.name}” has an invalid maximum mark.`);
                }
            }

            const testIds = tests.map(t => t.id);
            const examIds = exams.map(e => e.id);
            let testMarks = [], examMarks = [];
            if (testIds.length) {
                const r = await db.query(`
                    SELECT test_id::text, student_id::text, score
                    FROM marks WHERE test_id = ANY($1::bigint[])
                      AND class_id = $2 AND subject_id = $3
                `, [testIds, classId, subjectId]);
                testMarks = r.rows;
            }
            if (examIds.length) {
                const r = await db.query(`
                    SELECT examination_id::text, student_id::text, score
                    FROM marks WHERE examination_id = ANY($1::bigint[])
                      AND class_id = $2 AND subject_id = $3
                `, [examIds, classId, subjectId]);
                examMarks = r.rows;
            }

            const testMarkMap = new Map(testMarks.map(m => [`${m.test_id}:${m.student_id}`, m.score]));
            const examMarkMap = new Map(examMarks.map(m => [`${m.examination_id}:${m.student_id}`, m.score]));
            subject.tests = tests.map(t => ({ id: t.id, name: t.name, status: t.status, maximum_mark: Number(t.maximum_mark) }));
            subject.examinations = exams.map(e => ({ id: e.id, name: e.name, maximum_mark: Number(e.maximum_mark) }));

            const testMaximum = tests.reduce((sum, t) => sum + Number(t.maximum_mark || 0), 0);
            const examMaximum = exams.reduce((sum, e) => sum + Number(e.maximum_mark || 0), 0);

            for (const student of students) {
                let rawTest = 0, rawExam = 0, studentComplete = subject.complete;
                for (const test of tests) {
                    const value = testMarkMap.get(`${test.id}:${student.id}`);
                    if (value === null || value === undefined || value === "") {
                        studentComplete = false; missingMarks++;
                        issues.push({ type: "missing_test_mark", student: student.name, student_id: student.id, subject: subject.name, assessment: test.name, assessment_type: "Test" });
                    } else rawTest += Number(value);
                }
                for (const exam of exams) {
                    const value = examMarkMap.get(`${exam.id}:${student.id}`);
                    if (value === null || value === undefined || value === "") {
                        studentComplete = false; missingMarks++;
                        issues.push({ type: "missing_exam_mark", student: student.name, student_id: student.id, subject: subject.name, assessment: exam.name, assessment_type: "Examination" });
                    } else rawExam += Number(value);
                }

                let percentage = null, subjectMark = null;
                if (studentComplete && testMaximum > 0 && examMaximum > 0 && subject.settings.overall_test_max > 0 && subject.settings.overall_exam_max > 0) {
                    const scaledTests = rawTest / testMaximum * subject.settings.overall_test_max;
                    const scaledExams = rawExam / examMaximum * subject.settings.overall_exam_max;
                    subjectMark = scaledTests + scaledExams;
                    const combinedMaximum = subject.settings.overall_test_max + subject.settings.overall_exam_max;
                    percentage = combinedMaximum > 0 ? subjectMark / combinedMaximum * 100 : null;
                } else {
                    studentComplete = false;
                }

                student.subjects.push({
                    subject_id: subjectId, subject_name: subject.name,
                    raw_test_mark: studentComplete ? rawTest : null,
                    raw_test_maximum: testMaximum,
                    raw_exam_mark: studentComplete ? rawExam : null,
                    raw_exam_maximum: examMaximum,
                    mark: subjectMark, maximum: subject.settings.overall_test_max + subject.settings.overall_exam_max,
                    percentage, grade: gradeFor(percentage), complete: studentComplete
                });
                if (!studentComplete) student.complete = false;
                else { student.total += subjectMark; student.maximum += subject.settings.overall_test_max + subject.settings.overall_exam_max; }
            }

            if (subject.issues.length) {
                issues.push(...subject.issues.map(message => ({ type: "subject_setup", subject: subject.name, message })));
            }
            subjects.push(subject);
        }

        for (const student of students) {
            if (student.complete && student.maximum > 0) {
                student.percentage = student.total / student.maximum * 100;
                student.grade = gradeFor(student.percentage);
            } else {
                student.total = null; student.maximum = null; student.percentage = null; student.grade = "Pending";
            }
        }

        const ready = issues.length === 0 && students.every(s => s.complete) && subjects.every(s => s.complete);
        return json({
            success: true, ready, scope: {
                school_name: scope.school_name, academic_year: scope.year_name,
                term: scope.term_name, term_number: Number(scope.term_number),
                class_name: scope.class_name, subclass_name: scope.subclass_name || null,
                level_id: String(scope.level_id)
            },
            summary: {
                students: students.length, subjects: subjects.length,
                missing_marks: missingMarks, missing_tests: missingTests,
                missing_exams: missingExams, open_tests: openTests,
                complete_students: students.filter(s => s.complete).length
            },
            issues, subjects, students
        });
    } catch (error) {
        console.error("Report card generator error:", {
            message: error?.message, code: error?.code,
            detail: error?.detail, table: error?.table, column: error?.column
        });
        return json({ success: false, message: "Unable to check report-card readiness. Please try again or contact support." }, 500);
    } finally {
        if (db) await db.end().catch(() => {});
    }
}
