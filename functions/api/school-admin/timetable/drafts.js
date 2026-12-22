import { connectDB, requireSchoolAdmin, json } from "../../../_utils.js";

function fail(message, status = 400) {
    return json({ success: false, message }, status);
}
function positiveInteger(value, label) {
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${label} is invalid.`);
    return n;
}

export async function onRequestGet(context) {
    const auth = await requireSchoolAdmin(context);
    if (auth.error) return auth.error;
    const schoolId = Number(auth.schoolId);
    if (!Number.isSafeInteger(schoolId) || schoolId <= 0) return fail("Your school account could not be identified.", 403);

    let client;
    try {
        const yearId = positiveInteger(new URL(context.request.url).searchParams.get("academic_year_id"), "Academic year");
        client = await connectDB(context);
        const year = await client.query(
            "SELECT id, year_name FROM academic_years WHERE id=$1 AND school_id=$2",
            [yearId, schoolId]
        );
        if (!year.rows.length) return fail("The selected academic year does not belong to your school.", 404);

        const result = await client.query(`
            WITH chronological_slots AS (
                SELECT
                    ts.id AS slot_id,
                    td.day_of_week,
                    ts.start_time,
                    ts.end_time,
                    ROW_NUMBER() OVER (
                        PARTITION BY td.id
                        ORDER BY ts.start_time, ts.end_time, ts.id
                    ) AS chronological_period_number
                FROM timetable_slots ts
                JOIN timetable_time_ranges tr ON tr.id=ts.time_range_id
                JOIN timetable_days td ON td.id=tr.day_id
                JOIN school_timetable_settings slot_settings ON slot_settings.id=td.settings_id
                WHERE slot_settings.school_id=$1
                  AND slot_settings.academic_year_id=$2
                  AND td.is_enabled=TRUE
            )
            SELECT
                v.id AS version_id,
                v.version_number,
                v.version_name,
                v.status,
                v.created_at,
                te.id AS entry_id,
                te.class_id,
                c.class_name,
                te.subclass_id,
                sc.subclass_name,
                td.day_of_week,
                COALESCE(cs.chronological_period_number, ts.period_number) AS period_number,
                ts.start_time,
                ts.end_time,
                te.category,
                te.entry_type,
                te.activity_title,
                te.teacher_id,
                COALESCE(s.subject_name, te.activity_title) AS subject_name,
                u.full_name AS teacher_name
            FROM school_timetable_settings sts
            JOIN timetable_versions v ON v.settings_id=sts.id
            LEFT JOIN timetable_entries te ON te.version_id=v.id
            LEFT JOIN classes c ON c.id=te.class_id
            LEFT JOIN school_class_subclasses sc ON sc.id=te.subclass_id
            LEFT JOIN timetable_slots ts ON ts.id=te.slot_id
            LEFT JOIN timetable_time_ranges tr ON tr.id=ts.time_range_id
            LEFT JOIN timetable_days td ON td.id=tr.day_id
            LEFT JOIN chronological_slots cs ON cs.slot_id=ts.id
            LEFT JOIN subjects s ON s.id=te.subject_id
            LEFT JOIN teachers t ON t.id=te.teacher_id AND t.school_id=sts.school_id
            LEFT JOIN users u ON u.id=t.user_id
            WHERE sts.school_id=$1 AND sts.academic_year_id=$2
            ORDER BY v.created_at DESC, v.version_number DESC,
                c.class_name, sc.subclass_name, td.day_of_week, ts.start_time, ts.end_time, ts.id
        `, [schoolId, yearId]);

        const versions = new Map();
        for (const row of result.rows) {
            const key = String(row.version_id);
            if (!versions.has(key)) {
                versions.set(key, {
                    versionId: key,
                    versionNumber: Number(row.version_number),
                    versionName: row.version_name,
                    status: row.status,
                    createdAt: row.created_at,
                    entries: []
                });
            }
            if (row.entry_id != null) {
                const day = Number(row.day_of_week);
                const dayNames = ["", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
                versions.get(key).entries.push({
                    entryId: String(row.entry_id),
                    classId: Number(row.class_id),
                    className: row.class_name || `Class ${row.class_id}`,
                    subclassId: row.subclass_id == null ? null : Number(row.subclass_id),
                    subclassName: row.subclass_name,
                    dayOfWeek: day,
                    dayName: dayNames[day] || "",
                    periodNumber: row.period_number == null ? null : Number(row.period_number),
                    startTime: row.start_time == null ? "" : String(row.start_time).slice(0, 5),
                    endTime: row.end_time == null ? "" : String(row.end_time).slice(0, 5),
                    category: row.category,
                    entryType: row.entry_type,
                    activityTitle: row.activity_title,
                    subjectName: row.subject_name,
                    teacherId: row.teacher_id == null ? null : Number(row.teacher_id),
                    teacherName: row.teacher_name
                });
            }
        }
        return json({ success: true, academicYear: year.rows[0], versions: [...versions.values()] });
    } catch (error) {
        console.error("Timetable draft listing error:", error);
        return fail(error.message || "Unable to load saved timetable drafts.", 500);
    } finally {
        if (client) await client.end().catch(() => {});
    }
}
