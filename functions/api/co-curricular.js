
import {
    connectDB,
    requireSchoolAdmin,
    json
} from "../_utils.js";

/* =========================================================
   CO-CURRICULAR MANAGEMENT API

   ENDPOINT:
   /api/co-curricular

   ACCESS:
   SCHOOL ADMIN ONLY

   TABLES:
   co_curricular_subjects
   co_curricular_teacher_assignments

   IMPORTANT:
   - Does not modify curricular subjects.
   - Does not modify teacher_assignments.
   - teacher_id references teachers.id.
   - Every assignment belongs to an academic year.
   - subclass_id = NULL means the whole base class.
========================================================= */

function validId(value) {
    const id = Number(value);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function cleanText(value, maxLength = 150) {
    return String(value ?? "").trim().slice(0, maxLength);
}

async function authenticate(context) {
    const auth = await requireSchoolAdmin(context);

    if (auth.error) {
        return { error: auth.error };
    }

    if (!auth.schoolId) {
        return {
            error: json({
                success: false,
                message: "Your school account could not be identified."
            }, 403)
        };
    }

    return { auth };
}

async function readBody(request) {
    try {
        return await request.json();
    } catch {
        return null;
    }
}

/* =========================================================
   VALIDATE ASSIGNMENT DETAILS

   Ensures all selected records belong to the authenticated
   school and the selected academic year.
========================================================= */

async function validateAssignment(
    client,
    schoolId,
    data
) {
    const teacherId = validId(data.teacher_id);
    const classId = validId(data.class_id);
    const yearId = validId(data.academic_year_id);
    const subjectId = validId(data.co_curricular_subject_id);

    const subclassValue = data.subclass_id;
    const subclassId =
        subclassValue === undefined ||
        subclassValue === null ||
        String(subclassValue).trim() === ""
            ? null
            : validId(subclassValue);

    if (
        !teacherId ||
        !classId ||
        !yearId ||
        !subjectId ||
        (subclassValue && !subclassId)
    ) {
        return {
            error: "Select a valid teacher, class, academic year and co-curricular activity."
        };
    }

    const result = await client.query(
        `SELECT
            t.id AS teacher_id,
            u.full_name AS teacher_name,

            c.id AS class_id,
            c.class_name,

            ay.id AS academic_year_id,
            ay.year_name AS academic_year_name,

            ccs.id AS co_curricular_subject_id,
            ccs.subject_name,

            scs.id AS subclass_id,
            scs.subclass_name

         FROM teachers t

         JOIN users u
           ON u.id = t.user_id
          AND u.school_id = t.school_id
          AND u.role = 'teacher'
          AND u.status = 'active'

         JOIN classes c
           ON c.id = $2

         JOIN school_levels sl
           ON sl.school_id = t.school_id
          AND sl.level_id = c.level_id

         JOIN academic_years ay
           ON ay.id = $3
          AND ay.school_id = t.school_id

         JOIN co_curricular_subjects ccs
           ON ccs.id = $4
          AND ccs.school_id = t.school_id
          AND ccs.status = 'active'

         LEFT JOIN school_class_subclasses scs
           ON scs.id = $6
          AND scs.school_id = t.school_id
          AND scs.academic_year_id = ay.id
          AND scs.class_id = c.id
          AND scs.status = 'active'

         WHERE t.id = $1
           AND t.school_id = $5

           AND (
                $6::bigint IS NULL
                OR scs.id IS NOT NULL
           )

         LIMIT 1`,
        [
            teacherId,
            classId,
            yearId,
            subjectId,
            schoolId,
            subclassId
        ]
    );

    if (!result.rowCount) {
        return {
            error:
                "Invalid assignment. Check that the teacher is active, the class belongs to your school, the activity is active, and the academic year and subclass are valid."
        };
    }

    return {
        assignment: result.rows[0],
        teacherId,
        classId,
        yearId,
        subjectId,
        subclassId
    };
}

/* =========================================================
   GET REQUESTS

   ACTIONS:
   - list_subjects
   - list_assignments
   - get_form_data
========================================================= */

export async function onRequestGet(context) {

    const { auth, error } = await authenticate(context);

    if (error) return error;

    let client;

    try {
        client = await connectDB(context);

        const url = new URL(context.request.url);
        const action = url.searchParams.get("action") || "list_subjects";

        /* -----------------------------------------------
           LIST CO-CURRICULAR ACTIVITIES
        ----------------------------------------------- */

        if (action === "list_subjects") {

            const result = await client.query(
                `SELECT
                    s.id,
                    s.subject_name,
                    s.description,
                    s.status,
                    s.created_at,

                    COUNT(a.id)::integer AS assignment_count

                 FROM co_curricular_subjects s

                 LEFT JOIN co_curricular_teacher_assignments a
                   ON a.co_curricular_subject_id = s.id
                  AND a.school_id = s.school_id

                 WHERE s.school_id = $1

                 GROUP BY s.id

                 ORDER BY
                    CASE WHEN s.status = 'active' THEN 0 ELSE 1 END,
                    s.subject_name ASC`,
                [auth.schoolId]
            );

            return json({
                success: true,
                subjects: result.rows
            });
        }

        /* -----------------------------------------------
           LIST TEACHER ASSIGNMENTS
        ----------------------------------------------- */

        if (action === "list_assignments") {

            const yearId = url.searchParams.get("academic_year_id");
            const subjectId = url.searchParams.get("subject_id");

            const result = await client.query(
                `SELECT
                    a.id AS assignment_id,

                    a.school_id,
                    a.academic_year_id,
                    ay.year_name AS academic_year_name,

                    a.class_id,
                    c.class_name,

                    a.subclass_id,
                    scs.subclass_name,

                    a.co_curricular_subject_id,
                    s.subject_name,

                    a.teacher_id,
                    t.user_id,
                    u.full_name AS teacher_name,
                    u.phone AS teacher_phone,
                    u.email AS teacher_email,

                    a.created_at,

                    CASE
                        WHEN a.subclass_id IS NULL THEN 'default'
                        ELSE 'subclass'
                    END AS assignment_type

                 FROM co_curricular_teacher_assignments a

                 JOIN co_curricular_subjects s
                   ON s.id = a.co_curricular_subject_id
                  AND s.school_id = a.school_id

                 JOIN academic_years ay
                   ON ay.id = a.academic_year_id
                  AND ay.school_id = a.school_id

                 JOIN classes c
                   ON c.id = a.class_id

                 JOIN teachers t
                   ON t.id = a.teacher_id
                  AND t.school_id = a.school_id

                 JOIN users u
                   ON u.id = t.user_id
                  AND u.school_id = a.school_id

                 LEFT JOIN school_class_subclasses scs
                   ON scs.id = a.subclass_id
                  AND scs.school_id = a.school_id
                  AND scs.academic_year_id = a.academic_year_id
                  AND scs.class_id = a.class_id

                 WHERE a.school_id = $1
                   AND ($2::bigint IS NULL OR a.academic_year_id = $2)
                   AND ($3::bigint IS NULL OR a.co_curricular_subject_id = $3)

                 ORDER BY
                    ay.year_name DESC,
                    c.class_name,
                    s.subject_name,
                    u.full_name`,
                [
                    auth.schoolId,
                    validId(yearId),
                    validId(subjectId)
                ]
            );

            return json({
                success: true,
                assignments: result.rows
            });
        }

        /* -----------------------------------------------
           FORM DATA

           Teachers, classes and academic years.
           The page can use this when opening the form.
        ----------------------------------------------- */

        if (action === "get_form_data") {

            const [teachersResult, classesResult, yearsResult] =
                await Promise.all([

                    client.query(
                        `SELECT
                            t.id,
                            u.full_name,
                            u.phone,
                            u.email,
                            t.staff_number

                         FROM teachers t

                         JOIN users u
                           ON u.id = t.user_id
                          AND u.school_id = t.school_id

                         WHERE t.school_id = $1
                           AND u.role = 'teacher'
                           AND u.status = 'active'

                         ORDER BY u.full_name`,
                        [auth.schoolId]
                    ),

                    client.query(
                        `SELECT
                            c.id,
                            c.class_name,
                            c.level_id,

                            CASE c.level_id
                                WHEN 1 THEN 'Primary'
                                WHEN 2 THEN 'Lower Secondary'
                                WHEN 3 THEN 'Upper Secondary'
                                WHEN 4 THEN 'Pre-primary'
                                ELSE 'Unknown'
                            END AS class_level

                         FROM classes c

                         JOIN school_levels sl
                           ON sl.level_id = c.level_id
                          AND sl.school_id = $1

                         ORDER BY c.level_id, c.id`,
                        [auth.schoolId]
                    ),

                    client.query(
                        `SELECT
                            id,
                            year_name,
                            start_date,
                            end_date,
                            status

                         FROM academic_years

                         WHERE school_id = $1

                         ORDER BY start_date DESC, id DESC`,
                        [auth.schoolId]
                    )
                ]);

            return json({
                success: true,
                teachers: teachersResult.rows,
                classes: classesResult.rows,
                academic_years: yearsResult.rows,
                active_academic_year:
                    yearsResult.rows.find(
                        year =>
                            String(year.status).toLowerCase() === "active"
                    ) || null
            });
        }

        return json({
            success: false,
            message: "Unknown co-curricular API action."
        }, 400);

    } catch (error) {

        console.error("CO-CURRICULAR GET ERROR:", error);

        return json({
            success: false,
            message: "Could not load co-curricular information.",
            debug: {
                error: error.message,
                code: error.code
            }
        }, 500);

    } finally {
        if (client) {
            await client.end().catch(() => {});
        }
    }
}

/* =========================================================
   POST REQUESTS

   ACTIONS:
   - create_subject
   - create_assignment
========================================================= */

export async function onRequestPost(context) {

    const { auth, error } = await authenticate(context);

    if (error) return error;

    const data = await readBody(context.request);

    if (!data) {
        return json({
            success: false,
            message: "Invalid JSON request."
        }, 400);
    }

    let client;

    try {
        client = await connectDB(context);

        /* -----------------------------------------------
           CREATE CO-CURRICULAR ACTIVITY
        ----------------------------------------------- */

        if (data.action === "create_subject") {

            const subjectName = cleanText(data.subject_name, 150);
            const description = cleanText(data.description, 5000);

            if (!subjectName) {
                return json({
                    success: false,
                    message: "Enter the co-curricular activity name."
                }, 400);
            }

            const result = await client.query(
                `INSERT INTO co_curricular_subjects (
                    school_id,
                    subject_name,
                    description,
                    status
                 )
                 VALUES ($1, $2, $3, 'active')
                 RETURNING
                    id,
                    subject_name,
                    description,
                    status,
                    created_at`,
                [
                    auth.schoolId,
                    subjectName,
                    description || null
                ]
            );

            return json({
                success: true,
                message: "Co-curricular activity registered successfully.",
                subject: result.rows[0]
            });
        }

        /* -----------------------------------------------
           CREATE TEACHER ASSIGNMENT
        ----------------------------------------------- */

        if (data.action === "create_assignment") {

            const validated = await validateAssignment(
                client,
                auth.schoolId,
                data
            );

            if (validated.error) {
                return json({
                    success: false,
                    message: validated.error
                }, 400);
            }

            const {
                teacherId,
                classId,
                yearId,
                subjectId,
                subclassId,
                assignment
            } = validated;

            const result = await client.query(
                `INSERT INTO co_curricular_teacher_assignments (
                    school_id,
                    academic_year_id,
                    class_id,
                    subclass_id,
                    co_curricular_subject_id,
                    teacher_id
                 )
                 VALUES ($1, $2, $3, $4, $5, $6)

                 ON CONFLICT (
                    school_id,
                    academic_year_id,
                    class_id,
                    co_curricular_subject_id,
                    (COALESCE(subclass_id, 0::bigint))
                 )
                 DO NOTHING

                 RETURNING id`,
                [
                    auth.schoolId,
                    yearId,
                    classId,
                    subclassId,
                    subjectId,
                    teacherId
                ]
            );

            if (!result.rowCount) {
                return json({
                    success: false,
                    already_exists: true,
                    message:
                        "A teacher is already assigned to this activity for the selected class/subclass and academic year."
                }, 409);
            }

            return json({
                success: true,
                message: "Co-curricular teacher assignment saved successfully.",
                assignment: {
                    assignment_id: result.rows[0].id,
                    teacher_id: teacherId,
                    teacher_name: assignment.teacher_name,
                    class_id: classId,
                    class_name: assignment.class_name,
                    academic_year_id: yearId,
                    academic_year_name: assignment.academic_year_name,
                    co_curricular_subject_id: subjectId,
                    subject_name: assignment.subject_name,
                    subclass_id: subclassId,
                    subclass_name: assignment.subclass_name,
                    assignment_type: subclassId ? "subclass" : "default"
                }
            });
        }

        return json({
            success: false,
            message: "Unknown POST action."
        }, 400);

    } catch (error) {

        console.error("CO-CURRICULAR POST ERROR:", {
            message: error.message,
            code: error.code,
            detail: error.detail,
            constraint: error.constraint
        });

        if (error.code === "23505") {
            return json({
                success: false,
                message: "This activity or assignment already exists."
            }, 409);
        }

        return json({
            success: false,
            message: "Could not save the co-curricular information.",
            debug: {
                error: error.message,
                code: error.code,
                detail: error.detail,
                constraint: error.constraint
            }
        }, 500);

    } finally {
        if (client) {
            await client.end().catch(() => {});
        }
    }
}

/* =========================================================
   PUT REQUESTS

   ACTIONS:
   - update_subject
   - update_assignment
========================================================= */

export async function onRequestPut(context) {

    const { auth, error } = await authenticate(context);

    if (error) return error;

    const data = await readBody(context.request);

    if (!data) {
        return json({
            success: false,
            message: "Invalid JSON request."
        }, 400);
    }

    let client;

    try {
        client = await connectDB(context);

        /* -----------------------------------------------
           UPDATE ACTIVITY DETAILS
        ----------------------------------------------- */

        if (data.action === "update_subject") {

            const subjectId = validId(data.subject_id);
            const subjectName = cleanText(data.subject_name, 150);
            const description = cleanText(data.description, 5000);

            if (!subjectId || !subjectName) {
                return json({
                    success: false,
                    message: "A valid activity ID and name are required."
                }, 400);
            }

            const result = await client.query(
                `UPDATE co_curricular_subjects

                 SET
                    subject_name = $3,
                    description = $4

                 WHERE id = $1
                   AND school_id = $2

                 RETURNING
                    id,
                    subject_name,
                    description,
                    status`,
                [
                    subjectId,
                    auth.schoolId,
                    subjectName,
                    description || null
                ]
            );

            if (!result.rowCount) {
                return json({
                    success: false,
                    message: "Co-curricular activity not found."
                }, 404);
            }

            return json({
                success: true,
                message: "Co-curricular activity updated successfully.",
                subject: result.rows[0]
            });
        }

        /* -----------------------------------------------
           UPDATE ASSIGNMENT
        ----------------------------------------------- */

        if (data.action === "update_assignment") {

            const assignmentId = validId(data.assignment_id);

            if (!assignmentId) {
                return json({
                    success: false,
                    message: "A valid assignment ID is required."
                }, 400);
            }

            const validated = await validateAssignment(
                client,
                auth.schoolId,
                data
            );

            if (validated.error) {
                return json({
                    success: false,
                    message: validated.error
                }, 400);
            }

            const result = await client.query(
                `UPDATE co_curricular_teacher_assignments

                 SET
                    teacher_id = $3,
                    class_id = $4,
                    academic_year_id = $5,
                    co_curricular_subject_id = $6,
                    subclass_id = $7

                 WHERE id = $1
                   AND school_id = $2

                 RETURNING id`,
                [
                    assignmentId,
                    auth.schoolId,
                    validated.teacherId,
                    validated.classId,
                    validated.yearId,
                    validated.subjectId,
                    validated.subclassId
                ]
            );

            if (!result.rowCount) {
                return json({
                    success: false,
                    message: "Assignment not found."
                }, 404);
            }

            return json({
                success: true,
                message: "Co-curricular assignment updated successfully."
            });
        }

        return json({
            success: false,
            message: "Unknown PUT action."
        }, 400);

    } catch (error) {

        console.error("CO-CURRICULAR PUT ERROR:", error);

        if (error.code === "23505") {
            return json({
                success: false,
                message: "Another assignment already exists for this activity and class/subclass."
            }, 409);
        }

        return json({
            success: false,
            message: "Could not update the co-curricular information.",
            debug: {
                error: error.message,
                code: error.code,
                detail: error.detail,
                constraint: error.constraint
            }
        }, 500);

    } finally {
        if (client) {
            await client.end().catch(() => {});
        }
    }
}

/* =========================================================
   PATCH REQUEST

   ACTION:
   - change_subject_status
========================================================= */

export async function onRequestPatch(context) {

    const { auth, error } = await authenticate(context);

    if (error) return error;

    const data = await readBody(context.request);

    if (!data) {
        return json({
            success: false,
            message: "Invalid JSON request."
        }, 400);
    }

    if (data.action !== "change_subject_status") {
        return json({
            success: false,
            message: "Unknown PATCH action."
        }, 400);
    }

    const subjectId = validId(data.subject_id);
    const status = String(data.status || "").toLowerCase();

    if (
        !subjectId ||
        !["active", "inactive"].includes(status)
    ) {
        return json({
            success: false,
            message: "Select a valid activity and status."
        }, 400);
    }

    let client;

    try {
        client = await connectDB(context);

        const result = await client.query(
            `UPDATE co_curricular_subjects

             SET status = $3

             WHERE id = $1
               AND school_id = $2

             RETURNING id, subject_name, status`,
            [
                subjectId,
                auth.schoolId,
                status
            ]
        );

        if (!result.rowCount) {
            return json({
                success: false,
                message: "Co-curricular activity not found."
            }, 404);
        }

        return json({
            success: true,
            message: status === "active"
                ? "Activity activated successfully."
                : "Activity deactivated successfully.",
            subject: result.rows[0]
        });

    } catch (error) {

        console.error("CO-CURRICULAR PATCH ERROR:", error);

        return json({
            success: false,
            message: "Could not change activity status."
        }, 500);

    } finally {
        if (client) {
            await client.end().catch(() => {});
        }
    }
}

/* =========================================================
   DELETE REQUEST

   Deletes ONE teacher assignment only.
   It does not delete the activity itself.
========================================================= */

export async function onRequestDelete(context) {

    const { auth, error } = await authenticate(context);

    if (error) return error;

    const url = new URL(context.request.url);
    const assignmentId = validId(
        url.searchParams.get("assignment_id")
    );

    if (!assignmentId) {
        return json({
            success: false,
            message: "A valid assignment ID is required."
        }, 400);
    }

    let client;

    try {
        client = await connectDB(context);

        const result = await client.query(
            `DELETE FROM co_curricular_teacher_assignments

             WHERE id = $1
               AND school_id = $2

             RETURNING id`,
            [
                assignmentId,
                auth.schoolId
            ]
        );

        if (!result.rowCount) {
            return json({
                success: false,
                message: "Assignment not found."
            }, 404);
        }

        return json({
            success: true,
            message: "Co-curricular teacher assignment removed successfully."
        });

    } catch (error) {

        console.error("CO-CURRICULAR DELETE ERROR:", error);

        return json({
            success: false,
            message: "Could not remove the assignment."
        }, 500);

    } finally {
        if (client) {
            await client.end().catch(() => {});
        }
    }
}
