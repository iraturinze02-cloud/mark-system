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

        // Load the complete configured structure independently of generated entries.
        // This ensures empty periods and enabled days remain visible in every subclass.
        const settings = await client.query(
            "SELECT id FROM school_timetable_settings WHERE school_id=$1 AND academic_year_id=$2 ORDER BY id DESC LIMIT 1",
            [schoolId, yearId]
        );
        let timetableStructure = [];
        if (settings.rows.length) {
            const settingsId = settings.rows[0].id;
            const structureResult = await client.query(`
                SELECT td.id AS day_id, td.day_of_week,
                       ts.id AS slot_id, tr.category, ts.start_time, ts.end_time,
                       ROW_NUMBER() OVER (
                           PARTITION BY td.id
                           ORDER BY ts.start_time, ts.end_time, ts.id
                       ) AS chronological_period_number
                FROM timetable_days td
                LEFT JOIN timetable_time_ranges tr ON tr.day_id=td.id
                LEFT JOIN timetable_slots ts ON ts.time_range_id=tr.id
                WHERE td.settings_id=$1 AND td.is_enabled=TRUE
                ORDER BY td.day_of_week, ts.start_time, ts.end_time, ts.id
            `, [settingsId]);

            const activityResult = await client.query(`
                SELECT ta.id, ta.day_id, ta.title, ta.activity_type,
                       ta.start_time, ta.end_time, ta.applies_to_all,
                       ta.class_id, ta.subclass_id, td.day_of_week
                FROM timetable_activities ta
                JOIN timetable_days td ON td.id=ta.day_id
                WHERE td.settings_id=$1 AND td.is_enabled=TRUE
                ORDER BY td.day_of_week, ta.start_time, ta.end_time, ta.id
            `, [settingsId]);

            const names = ["", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
            const dayMap = new Map();
            for (const row of structureResult.rows) {
                const day = Number(row.day_of_week);
                if (!dayMap.has(day)) dayMap.set(day, {
                    dayOfWeek: day, dayName: names[day] || "", slots: [], activities: []
                });
                if (row.slot_id != null) dayMap.get(day).slots.push({
                    slotId: String(row.slot_id),
                    periodNumber: Number(row.chronological_period_number),
                    category: row.category,
                    startTime: String(row.start_time).slice(0, 5),
                    endTime: String(row.end_time).slice(0, 5)
                });
            }
            for (const row of activityResult.rows) {
                const day = Number(row.day_of_week);
                if (!dayMap.has(day)) dayMap.set(day, {
                    dayOfWeek: day, dayName: names[day] || "", slots: [], activities: []
                });
                dayMap.get(day).activities.push({
                    activityId: String(row.id),
                    title: row.title,
                    activityType: row.activity_type,
                    startTime: String(row.start_time).slice(0, 5),
                    endTime: String(row.end_time).slice(0, 5),
                    appliesToAll: row.applies_to_all,
                    classId: row.class_id == null ? null : Number(row.class_id),
                    subclassId: row.subclass_id == null ? null : Number(row.subclass_id)
                });
            }
            timetableStructure = [...dayMap.values()].sort((a, b) => a.dayOfWeek - b.dayOfWeek);
        }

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
        return json({
            success: true,
            academicYear: year.rows[0],
            timetableStructure,
            versions: [...versions.values()]
        });
    } catch (error) {
        console.error("Timetable draft listing error:", error);
        return fail(error.message || "Unable to load saved timetable drafts.", 500);
    } finally {
        if (client) await client.end().catch(() => {});
    }
}


// Delete one explicitly selected unpublished draft. Published versions are
// immutable through this endpoint; only the selected draft's own entries are removed.
export async function onRequestDelete(context) {
    const auth = await requireSchoolAdmin(context);
    if (auth.error) return auth.error;
    const schoolId = Number(auth.schoolId);
    if (!Number.isSafeInteger(schoolId) || schoolId <= 0) return fail("Your school account could not be identified.", 403);

    let body;
    try { body = await context.request.json(); } catch { return fail("Invalid request body."); }
    let versionId;
    try { versionId = positiveInteger(body.versionId, "Draft version"); }
    catch (error) { return fail(error.message); }

    let client;
    try {
        const yearId = positiveInteger(body.academicYearId, "Academic year");
        client = await connectDB(context);
        await client.query("BEGIN");
        const version = await client.query(`
            SELECT v.id, v.status
            FROM timetable_versions v
            JOIN school_timetable_settings sts ON sts.id=v.settings_id
            WHERE v.id=$1 AND sts.school_id=$2 AND sts.academic_year_id=$3
            FOR UPDATE OF v
        `, [versionId, schoolId, yearId]);

        if (!version.rows.length) {
            await client.query("ROLLBACK");
            return fail("The selected draft was not found for this school and academic year.", 404);
        }
        if (String(version.rows[0].status).toLowerCase() !== "draft") {
            await client.query("ROLLBACK");
            return fail("Only unpublished drafts can be deleted. Published timetables are protected.", 409);
        }

        const deletedEntries = await client.query(
            "DELETE FROM timetable_entries WHERE version_id=$1",
            [versionId]
        );
        await client.query("DELETE FROM timetable_versions WHERE id=$1", [versionId]);
        await client.query("COMMIT");
        return json({
            success: true,
            message: "Draft deleted successfully.",
            versionId: String(versionId),
            deletedEntries: deletedEntries.rowCount || 0
        });
    } catch (error) {
        if (client) await client.query("ROLLBACK").catch(() => {});
        console.error("Timetable draft deletion error:", error);
        return fail(error.message || "Unable to delete the selected draft.", 500);
    } finally {
        if (client) await client.end().catch(() => {});
    }
}
