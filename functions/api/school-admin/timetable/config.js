
import {
    connectDB,
    requireSchoolAdmin,
    json
} from "../../../_utils.js";

/* =====================================================
   CONSTANTS
===================================================== */

const TIMEZONE = "Africa/Kigali";

const DAYS = [
    { id: 1, name: "Monday" },
    { id: 2, name: "Tuesday" },
    { id: 3, name: "Wednesday" },
    { id: 4, name: "Thursday" },
    { id: 5, name: "Friday" },
    { id: 6, name: "Saturday" },
    { id: 7, name: "Sunday" }
];

const CATEGORIES = ["curricular", "co_curricular"];

const ACTIVITY_TYPES = [
    "assembly",
    "break",
    "lunch",
    "sports",
    "other"
];

/* =====================================================
   HELPERS
===================================================== */

function errorResponse(message, status = 400) {
    return json({
        success: false,
        message
    }, status);
}

function toPositiveInteger(value, label) {
    const number = Number(value);

    if (!Number.isSafeInteger(number) || number <= 0) {
        throw new Error(`${label} must be a valid positive number.`);
    }

    return number;
}

function parseTime(value, label) {
    const time = String(value ?? "").trim();

    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
        throw new Error(`${label} must use HH:MM format.`);
    }

    const [hours, minutes] = time.split(":").map(Number);

    return {
        value: time,
        minutes: hours * 60 + minutes
    };
}

function formatTime(totalMinutes) {
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;

    return [
        String(hours).padStart(2, "0"),
        String(minutes).padStart(2, "0")
    ].join(":");
}

function validateRange(range, dayName) {
    const category = String(range.category ?? "")
        .trim()
        .toLowerCase();

    if (!CATEGORIES.includes(category)) {
        throw new Error(
            `${dayName}: invalid time-range category.`
        );
    }

    const start = parseTime(
        range.startTime,
        `${dayName} start time`
    );

    const end = parseTime(
        range.endTime,
        `${dayName} end time`
    );

    const periodMinutes = Number(range.periodMinutes);

    if (end.minutes <= start.minutes) {
        throw new Error(
            `${dayName}: the end time must be after the start time.`
        );
    }

    if (
        !Number.isInteger(periodMinutes) ||
        periodMinutes < 15 ||
        periodMinutes > 180
    ) {
        throw new Error(
            `${dayName}: period duration must be between 15 and 180 minutes.`
        );
    }

    const duration = end.minutes - start.minutes;

    if (duration % periodMinutes !== 0) {
        throw new Error(
            `${dayName}: ${category.replace("_", "-")} time range must divide exactly into ${periodMinutes}-minute periods.`
        );
    }

    return {
        category,
        startTime: start.value,
        endTime: end.value,
        startMinutes: start.minutes,
        endMinutes: end.minutes,
        periodMinutes,
        periodCount: duration / periodMinutes
    };
}

function validateNoOverlaps(items, label) {
    const sorted = [...items].sort(
        (a, b) => a.startMinutes - b.startMinutes
    );

    for (let i = 1; i < sorted.length; i++) {
        if (
            sorted[i].startMinutes <
            sorted[i - 1].endMinutes
        ) {
            throw new Error(
                `${label}: time ranges or activities must not overlap.`
            );
        }
    }
}

function normalizeDays(inputDays) {
    if (!Array.isArray(inputDays)) {
        throw new Error("Operating days must be provided.");
    }

    const seen = new Set();

    return DAYS.map(day => {
        const supplied = inputDays.find(
            item => Number(item.dayOfWeek) === day.id
        );

        if (!supplied) {
            throw new Error(
                `Configuration for ${day.name} is missing.`
            );
        }

        if (seen.has(day.id)) {
            throw new Error(
                `Duplicate configuration for ${day.name}.`
            );
        }

        seen.add(day.id);

        const enabled = supplied.isEnabled === true;

        const ranges = enabled
            ? (Array.isArray(supplied.ranges)
                ? supplied.ranges.map(range =>
                    validateRange(range, day.name)
                )
                : [])
            : [];

        if (enabled && ranges.length === 0) {
            throw new Error(
                `${day.name} is enabled but has no lesson time range.`
            );
        }

        validateNoOverlaps(
            ranges,
            `${day.name} lesson schedule`
        );

        return {
            dayOfWeek: day.id,
            dayName: day.name,
            isEnabled: enabled,
            ranges
        };
    });
}

function normalizeActivities(inputActivities, normalizedDays) {
    if (!Array.isArray(inputActivities)) {
        throw new Error("Activities must be provided as a list.");
    }

    const enabledDays = new Set(
        normalizedDays
            .filter(day => day.isEnabled)
            .map(day => day.dayOfWeek)
    );

    return inputActivities.map((activity, index) => {
        const dayOfWeek = Number(activity.dayOfWeek);

        if (!enabledDays.has(dayOfWeek)) {
            throw new Error(
                `Activity ${index + 1} is assigned to a day that is not enabled.`
            );
        }

        const title = String(activity.title ?? "").trim();

        if (!title || title.length > 120) {
            throw new Error(
                `Activity ${index + 1} must have a title of 1–120 characters.`
            );
        }

        const activityType = String(
            activity.activityType ?? "other"
        ).trim().toLowerCase();

        if (!ACTIVITY_TYPES.includes(activityType)) {
            throw new Error(
                `Activity "${title}" has an invalid activity type.`
            );
        }

        const start = parseTime(
            activity.startTime,
            `${title} start time`
        );

        const end = parseTime(
            activity.endTime,
            `${title} end time`
        );

        if (end.minutes <= start.minutes) {
            throw new Error(
                `Activity "${title}" must end after it starts.`
            );
        }

        const appliesToAll = activity.appliesToAll !== false;

        const classId = activity.classId
            ? toPositiveInteger(activity.classId, "Activity class")
            : null;

        const subclassId = activity.subclassId
            ? toPositiveInteger(activity.subclassId, "Activity subclass")
            : null;

        if (!appliesToAll && !classId) {
            throw new Error(
                `Activity "${title}" must apply to all classes or specify a class.`
            );
        }

        if (subclassId && !classId) {
            throw new Error(
                `Activity "${title}" requires a class when a subclass is selected.`
            );
        }

        return {
            dayOfWeek,
            title,
            activityType,
            startTime: start.value,
            endTime: end.value,
            startMinutes: start.minutes,
            endMinutes: end.minutes,
            appliesToAll,
            classId: appliesToAll ? null : classId,
            subclassId: appliesToAll ? null : subclassId
        };
    });
}

/* =====================================================
   GET: LOAD ACADEMIC YEARS AND CONFIGURATION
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
        client = await connectDB(context);

        const yearsResult = await client.query(`
            SELECT
                id,
                year_name,
                start_date,
                end_date,
                status
            FROM academic_years
            WHERE school_id = $1
            ORDER BY
                CASE
                    WHEN LOWER(status) = 'active' THEN 0
                    ELSE 1
                END,
                start_date DESC,
                id DESC
        `, [schoolId]);

        const academicYears = yearsResult.rows;

        if (!academicYears.length) {
            return json({
                success: true,
                academicYears: [],
                configuration: null,
                message: "No academic year has been registered for this school."
            });
        }

        const requestedYearId = context.request.url
            ? new URL(context.request.url).searchParams.get("academic_year_id")
            : null;

        let selectedYear;

        if (requestedYearId) {
            const id = Number(requestedYearId);

            if (!Number.isSafeInteger(id) || id <= 0) {
                return errorResponse("Invalid academic year.");
            }

            selectedYear = academicYears.find(
                year => Number(year.id) === id
            );

            if (!selectedYear) {
                return errorResponse(
                    "The selected academic year does not belong to your school.",
                    404
                );
            }
        } else {
            selectedYear = academicYears[0];
        }

        const settingsResult = await client.query(`
            SELECT
                id,
                school_id,
                academic_year_id,
                timezone,
                max_periods_per_day,
                max_periods_per_week
            FROM school_timetable_settings
            WHERE school_id = $1
              AND academic_year_id = $2
            LIMIT 1
        `, [schoolId, selectedYear.id]);

        if (!settingsResult.rows.length) {
            return json({
                success: true,
                academicYears,
                selectedAcademicYear: selectedYear,
                configuration: null
            });
        }

        const settings = settingsResult.rows[0];

        const daysResult = await client.query(`
            SELECT
                id,
                day_of_week,
                is_enabled
            FROM timetable_days
            WHERE settings_id = $1
            ORDER BY day_of_week
        `, [settings.id]);

        // Multiple historical saves may have left identical range rows.
        // Expose one canonical row for each exact configured range without
        // deleting historical rows or changing timetable-entry references.
        const rangesResult = await client.query(`
            SELECT DISTINCT ON (
                tr.day_id,
                tr.category,
                tr.start_time,
                tr.end_time,
                tr.period_minutes
            )
                tr.id,
                tr.day_id,
                tr.category,
                tr.start_time,
                tr.end_time,
                tr.period_minutes
            FROM timetable_time_ranges tr
            INNER JOIN timetable_days td
                ON td.id = tr.day_id
            WHERE td.settings_id = $1
            ORDER BY
                tr.day_id,
                tr.category,
                tr.start_time,
                tr.end_time,
                tr.period_minutes,
                tr.id ASC
        `, [settings.id]);

        const activitiesResult = await client.query(`
            SELECT
                ta.id,
                td.day_of_week,
                ta.title,
                ta.activity_type,
                ta.start_time,
                ta.end_time,
                ta.applies_to_all,
                ta.class_id,
                ta.subclass_id
            FROM timetable_activities ta
            INNER JOIN timetable_days td
                ON td.id = ta.day_id
            WHERE td.settings_id = $1
            ORDER BY td.day_of_week, ta.start_time
        `, [settings.id]);

        const slotsResult = await client.query(`
            SELECT DISTINCT ON (
                tr.day_id,
                tr.category,
                tr.start_time,
                tr.end_time,
                tr.period_minutes,
                ts.period_number,
                ts.start_time,
                ts.end_time
            )
                ts.id,
                td.day_of_week,
                tr.category,
                ts.period_number,
                ts.start_time,
                ts.end_time
            FROM timetable_slots ts
            INNER JOIN timetable_time_ranges tr
                ON tr.id = ts.time_range_id
            INNER JOIN timetable_days td
                ON td.id = tr.day_id
            WHERE td.settings_id = $1
            ORDER BY
                tr.day_id,
                tr.category,
                tr.start_time,
                tr.end_time,
                tr.period_minutes,
                ts.period_number,
                ts.start_time,
                ts.end_time,
                ts.id ASC
        `, [settings.id]);

        const days = DAYS.map(day => {
            const savedDay = daysResult.rows.find(
                item => Number(item.day_of_week) === day.id
            );

            const dayId = savedDay?.id;

            return {
                dayOfWeek: day.id,
                dayName: day.name,
                isEnabled: savedDay?.is_enabled === true,
                ranges: rangesResult.rows
                    .filter(range => Number(range.day_id) === Number(dayId))
                    .map(range => ({
                        id: range.id,
                        category: range.category,
                        startTime: String(range.start_time).slice(0, 5),
                        endTime: String(range.end_time).slice(0, 5),
                        periodMinutes: Number(range.period_minutes)
                    }))
            };
        });

        return json({
            success: true,
            academicYears,
            selectedAcademicYear: selectedYear,
            configuration: {
                settings: {
                    timezone: settings.timezone,
                    maxPeriodsPerDay: Number(settings.max_periods_per_day),
                    maxPeriodsPerWeek: Number(settings.max_periods_per_week)
                },
                days,
                activities: activitiesResult.rows.map(activity => ({
                    id: activity.id,
                    dayOfWeek: Number(activity.day_of_week),
                    title: activity.title,
                    activityType: activity.activity_type,
                    startTime: String(activity.start_time).slice(0, 5),
                    endTime: String(activity.end_time).slice(0, 5),
                    appliesToAll: activity.applies_to_all,
                    classId: activity.class_id,
                    subclassId: activity.subclass_id
                })),
                slots: slotsResult.rows.map(slot => ({
                    id: slot.id,
                    dayOfWeek: Number(slot.day_of_week),
                    category: slot.category,
                    periodNumber: Number(slot.period_number),
                    startTime: String(slot.start_time).slice(0, 5),
                    endTime: String(slot.end_time).slice(0, 5)
                }))
            }
        });

    } catch (error) {
        console.error("Load timetable configuration error:", error);

        return errorResponse(
            "Could not load timetable configuration.",
            500
        );

    } finally {
        if (client) {
            await client.end().catch(() => {});
        }
    }
}

/* =====================================================
   PUT: SAVE CONFIGURATION AND GENERATE PERIOD SLOTS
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
        const academicYearId = toPositiveInteger(
            payload.academicYearId,
            "Academic year"
        );

        const maxPeriodsPerDay = Number(
            payload.maxPeriodsPerDay ?? 8
        );

        const maxPeriodsPerWeek = Number(
            payload.maxPeriodsPerWeek ?? 40
        );

        if (
            !Number.isInteger(maxPeriodsPerDay) ||
            maxPeriodsPerDay < 1 ||
            maxPeriodsPerDay > 20
        ) {
            return errorResponse(
                "Maximum periods per day must be between 1 and 20."
            );
        }

        if (
            !Number.isInteger(maxPeriodsPerWeek) ||
            maxPeriodsPerWeek < 1 ||
            maxPeriodsPerWeek > 100
        ) {
            return errorResponse(
                "Maximum periods per week must be between 1 and 100."
            );
        }

        const days = normalizeDays(payload.days);
        const activities = normalizeActivities(
            payload.activities ?? [],
            days
        );

        const enabledDays = days.filter(day => day.isEnabled);

        if (!enabledDays.length) {
            return errorResponse(
                "Select at least one operating day."
            );
        }

        let weeklyPeriodCount = 0;

        for (const day of enabledDays) {
            const dailyCount = day.ranges.reduce(
                (sum, range) => sum + range.periodCount,
                0
            );

            if (dailyCount > maxPeriodsPerDay) {
                return errorResponse(
                    `${day.dayName} has ${dailyCount} lesson periods, exceeding your daily limit of ${maxPeriodsPerDay}.`
                );
            }

            weeklyPeriodCount += dailyCount;
        }

        if (weeklyPeriodCount > maxPeriodsPerWeek) {
            return errorResponse(
                `The weekly schedule contains ${weeklyPeriodCount} periods, exceeding your weekly limit of ${maxPeriodsPerWeek}.`
            );
        }

        /*
         * Activities must not overlap lesson periods.
         * Configure lesson ranges before and after breaks
         * where necessary.
         */
        for (const activity of activities) {
            const day = days.find(
                item => item.dayOfWeek === activity.dayOfWeek
            );

            const overlappingRange = day.ranges.some(range =>
                activity.startMinutes < range.endMinutes &&
                activity.endMinutes > range.startMinutes
            );

            if (overlappingRange) {
                return errorResponse(
                    `Activity "${activity.title}" overlaps a lesson time range on ${day.dayName}. Split the lesson time range around the activity.`
                );
            }
        }

        /*
         * Prevent overlapping activities on the same day.
         */
        for (const day of enabledDays) {
            const dayActivities = activities.filter(
                item => item.dayOfWeek === day.dayOfWeek
            );

            validateNoOverlaps(
                dayActivities,
                `${day.dayName} activities`
            );
        }

        client = await connectDB(context);

        await client.query("BEGIN");

        /*
         * Verify that the academic year belongs
         * to the authenticated school.
         */
        const yearResult = await client.query(`
            SELECT id
            FROM academic_years
            WHERE id = $1
              AND school_id = $2
            LIMIT 1
        `, [academicYearId, schoolId]);

        if (!yearResult.rows.length) {
            await client.query("ROLLBACK");

            return errorResponse(
                "The selected academic year does not belong to your school.",
                403
            );
        }

        /*
         * Validate class/subclass activity targets.
         */
        for (const activity of activities) {
            if (activity.classId) {
                const classResult = await client.query(`
                    SELECT id
                    FROM classes
                    WHERE id = $1
                    LIMIT 1
                `, [activity.classId]);

                if (!classResult.rows.length) {
                    throw new Error(
                        `Invalid class selected for activity "${activity.title}".`
                    );
                }
            }

            if (activity.subclassId) {
                const subclassResult = await client.query(`
                    SELECT id
                    FROM school_class_subclasses
                    WHERE id = $1
                      AND school_id = $2
                      AND academic_year_id = $3
                      AND class_id = $4
                      AND LOWER(status) = 'active'
                    LIMIT 1
                `, [
                    activity.subclassId,
                    schoolId,
                    academicYearId,
                    activity.classId
                ]);

                if (!subclassResult.rows.length) {
                    throw new Error(
                        `The selected subclass for "${activity.title}" does not belong to this school, academic year, and class.`
                    );
                }
            }
        }

        /*
         * Create or update the school/year settings.
         */
        const settingsResult = await client.query(`
            INSERT INTO school_timetable_settings (
                school_id,
                academic_year_id,
                timezone,
                max_periods_per_day,
                max_periods_per_week
            )
            VALUES ($1, $2, $3, $4, $5)
            ON CONFLICT (school_id, academic_year_id)
            DO UPDATE SET
                timezone = EXCLUDED.timezone,
                max_periods_per_day = EXCLUDED.max_periods_per_day,
                max_periods_per_week = EXCLUDED.max_periods_per_week,
                updated_at = NOW()
            RETURNING id
        `, [
            schoolId,
            academicYearId,
            TIMEZONE,
            maxPeriodsPerDay,
            maxPeriodsPerWeek
        ]);

        const settingsId = settingsResult.rows[0].id;

        /*
         * Safely refresh this year's configuration without deleting
         * timetable slots that are referenced by saved draft or published
         * timetable entries. Those slots are historical timetable data and
         * must remain available for timetable viewing and printing.
         *
         * Reuse the existing weekday rows, remove only unreferenced slots,
         * retain their referenced time ranges, and add the new ranges/slots.
         */
        const existingDaysResult = await client.query(`
            SELECT id, day_of_week
            FROM timetable_days
            WHERE settings_id = $1
            FOR UPDATE
        `, [settingsId]);

        const dayIds = new Map(
            existingDaysResult.rows.map(row => [
                Number(row.day_of_week), row.id
            ])
        );

        // Update existing weekday records in place; add only missing days.
        for (const day of days) {
            const existingDayId = dayIds.get(day.dayOfWeek);

            if (existingDayId) {
                await client.query(`
                    UPDATE timetable_days
                    SET is_enabled = $1
                    WHERE id = $2
                `, [day.isEnabled, existingDayId]);
            } else {
                const dayResult = await client.query(`
                    INSERT INTO timetable_days (
                        settings_id,
                        day_of_week,
                        is_enabled
                    )
                    VALUES ($1, $2, $3)
                    RETURNING id
                `, [settingsId, day.dayOfWeek, day.isEnabled]);

                dayIds.set(day.dayOfWeek, dayResult.rows[0].id);
            }
        }

        const existingDayIds = [...dayIds.values()];

        if (existingDayIds.length) {
            // Activities are configuration, not generated timetable entries.
            await client.query(`
                DELETE FROM timetable_activities
                WHERE day_id = ANY($1::bigint[])
            `, [existingDayIds]);

            // Never delete a slot that is still used by a timetable entry.
            await client.query(`
                DELETE FROM timetable_slots ts
                USING timetable_time_ranges tr
                WHERE ts.time_range_id = tr.id
                  AND tr.day_id = ANY($1::bigint[])
                  AND NOT EXISTS (
                      SELECT 1
                      FROM timetable_entries te
                      WHERE te.slot_id = ts.id
                  )
            `, [existingDayIds]);

            // A time range is removable only when no slots remain under it.
            await client.query(`
                DELETE FROM timetable_time_ranges tr
                WHERE tr.day_id = ANY($1::bigint[])
                  AND NOT EXISTS (
                      SELECT 1
                      FROM timetable_slots ts
                      WHERE ts.time_range_id = tr.id
                  )
            `, [existingDayIds]);
        }

        let createdSlots = 0;
        let reusedRanges = 0;
        let createdRanges = 0;

        // Read the ranges that survived the safe cleanup above. Referenced
        // ranges are retained, so an identical configuration can reuse them.
        const existingRangesResult = await client.query(`
            SELECT
                id,
                day_id,
                category,
                start_time::text AS start_time,
                end_time::text AS end_time,
                period_minutes
            FROM timetable_time_ranges
            WHERE day_id = ANY($1::bigint[])
            ORDER BY id ASC
        `, [existingDayIds]);

        const rangeKey = (dayId, category, startTime, endTime, periodMinutes) =>
            [
                String(dayId),
                String(category).toLowerCase(),
                String(startTime).slice(0, 5),
                String(endTime).slice(0, 5),
                String(Number(periodMinutes))
            ].join('|');

        const existingRangeByKey = new Map();
        for (const row of existingRangesResult.rows) {
            const key = rangeKey(
                row.day_id,
                row.category,
                row.start_time,
                row.end_time,
                row.period_minutes
            );
            // Rows are ordered by id; keep the oldest canonical row.
            if (!existingRangeByKey.has(key)) {
                existingRangeByKey.set(key, row);
            }
        }

        for (const day of enabledDays) {
            const dayId = dayIds.get(day.dayOfWeek);

            for (const range of day.ranges) {
                const key = rangeKey(
                    dayId,
                    range.category,
                    range.startTime,
                    range.endTime,
                    range.periodMinutes
                );

                let timeRangeId;
                const existingRange = existingRangeByKey.get(key);

                if (existingRange) {
                    timeRangeId = existingRange.id;
                    reusedRanges++;
                } else {
                    const rangeResult = await client.query(`
                        INSERT INTO timetable_time_ranges (
                            day_id,
                            category,
                            start_time,
                            end_time,
                            period_minutes
                        )
                        VALUES ($1, $2, $3, $4, $5)
                        RETURNING id
                    `, [
                        dayId,
                        range.category,
                        range.startTime,
                        range.endTime,
                        range.periodMinutes
                    ]);

                    timeRangeId = rangeResult.rows[0].id;
                    existingRangeByKey.set(key, {
                        id: timeRangeId,
                        day_id: dayId,
                        category: range.category,
                        start_time: range.startTime,
                        end_time: range.endTime,
                        period_minutes: range.periodMinutes
                    });
                    createdRanges++;
                }

                // Reuse existing period slots and create only genuinely
                // missing slots. This prevents duplicate slot rows on saves.
                const existingSlotsResult = await client.query(`
                    SELECT
                        period_number,
                        start_time::text AS start_time,
                        end_time::text AS end_time
                    FROM timetable_slots
                    WHERE time_range_id = $1
                `, [timeRangeId]);

                const existingSlotKeys = new Set(
                    existingSlotsResult.rows.map(slot =>
                        [
                            Number(slot.period_number),
                            String(slot.start_time).slice(0, 5),
                            String(slot.end_time).slice(0, 5)
                        ].join('|')
                    )
                );

                for (let period = 1; period <= range.periodCount; period++) {
                    const startMinutes =
                        range.startMinutes +
                        (period - 1) * range.periodMinutes;
                    const endMinutes = startMinutes + range.periodMinutes;
                    const startTime = formatTime(startMinutes);
                    const endTime = formatTime(endMinutes);
                    const slotKey = [period, startTime, endTime].join('|');

                    if (existingSlotKeys.has(slotKey)) continue;

                    await client.query(`
                        INSERT INTO timetable_slots (
                            time_range_id,
                            period_number,
                            start_time,
                            end_time
                        )
                        VALUES ($1, $2, $3, $4)
                    `, [timeRangeId, period, startTime, endTime]);

                    existingSlotKeys.add(slotKey);
                    createdSlots++;
                }
            }
        }

        for (const activity of activities) {
            const dayId = dayIds.get(activity.dayOfWeek);

            await client.query(`
                INSERT INTO timetable_activities (
                    day_id,
                    title,
                    activity_type,
                    start_time,
                    end_time,
                    applies_to_all,
                    class_id,
                    subclass_id
                )
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
            `, [
                dayId,
                activity.title,
                activity.activityType,
                activity.startTime,
                activity.endTime,
                activity.appliesToAll,
                activity.classId,
                activity.subclassId
            ]);
        }

        await client.query("COMMIT");

        return json({
            success: true,
            message: "Timetable configuration saved successfully.",
            settingsId,
            academicYearId,
            summary: {
                operatingDays: enabledDays.length,
                timeRanges: enabledDays.reduce(
                    (sum, day) => sum + day.ranges.length,
                    0
                ),
                activities: activities.length,
                generatedSlots: createdSlots,
                reusedRanges,
                createdRanges,
                weeklyPeriods: weeklyPeriodCount
            }
        });

    } catch (error) {
        if (client) {
            await client.query("ROLLBACK").catch(() => {});
        }

        console.error("Save timetable configuration error:", error);

        return errorResponse(
            error.message || "Could not save timetable configuration.",
            500
        );

    } finally {
        if (client) {
            await client.end().catch(() => {});
        }
    }
}