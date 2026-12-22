import { connectDB, requireSchoolAdmin, json } from "../../../_utils.js";

const DAY_NAMES = ["", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const SEARCH_LIMIT = 60000;

function fail(message, status = 400) {
    return json({ success: false, message }, status);
}
function int(value, label) {
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${label} is invalid.`);
    return n;
}
function mins(value) {
    const s = String(value ?? "").slice(0, 5);
    const m = /^(\d{2}):(\d{2})$/.exec(s);
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}
function overlaps(a, b) { return a.start < b.end && b.start < a.end; }
function normSlots(value, oldDay, oldPeriod) {
    let list = Array.isArray(value) ? value : [];
    if (!list.length && oldDay != null && oldPeriod != null) list = [{ day: oldDay, period: oldPeriod }];
    return list.map(x => ({ day: Number(x.day ?? x.dayOfWeek), period: Number(x.period ?? x.periodNumber) }))
        .filter(x => Number.isInteger(x.day) && x.day >= 1 && x.day <= 7 && Number.isInteger(x.period) && x.period > 0);
}
function uniqueTeachers(rows) {
    const seen = new Map();
    for (const r of rows) seen.set(Number(r.teacher_id), r);
    return [...seen.values()];
}
function effectiveTeacher(rows, classId, subclassId, subjectId, subjectField, yearId, category) {
    const matches = rows.filter(r => Number(r.class_id) === classId && Number(r[subjectField]) === subjectId &&
        (category === "co_curricular" || r.academic_year_id == null || Number(r.academic_year_id) === yearId));
    let chosen = [];
    if (subclassId != null) {
        const specific = matches.filter(r => Number(r.subclass_id) === subclassId);
        const yearSpecific = specific.filter(r => r.academic_year_id != null && Number(r.academic_year_id) === yearId);
        chosen = uniqueTeachers(yearSpecific.length ? yearSpecific : specific.filter(r => r.academic_year_id == null));
    }
    if (!chosen.length) {
        const base = matches.filter(r => r.subclass_id == null);
        const yearSpecific = base.filter(r => r.academic_year_id != null && Number(r.academic_year_id) === yearId);
        chosen = uniqueTeachers(yearSpecific.length ? yearSpecific : base.filter(r => r.academic_year_id == null));
    }
    return chosen.map(r => ({ id: Number(r.teacher_id), name: r.teacher_name || `Teacher ${r.teacher_id}` }));
}
function addIssue(list, severity, code, message, extra = {}) {
    list.push({ severity, code, message, ...extra });
}

export async function onRequestPost(context) {
    const auth = await requireSchoolAdmin(context);
    if (auth.error) return auth.error;
    const schoolId = Number(auth.schoolId);
    if (!Number.isSafeInteger(schoolId) || schoolId <= 0) return fail("Your school account could not be identified.", 403);

    let body;
    try { body = await context.request.json(); } catch { return fail("Invalid request body."); }

    let client;
    try {
        const yearId = int(body.academicYearId, "Academic year");
        if (!Array.isArray(body.selectedClassIds) || !body.selectedClassIds.length) return fail("Select at least one class.");
        const selectedIds = [...new Set(body.selectedClassIds.map(x => int(x, "Selected class")))];
        client = await connectDB(context);

        const year = await client.query(`SELECT id, year_name FROM academic_years WHERE id=$1 AND school_id=$2`, [yearId, schoolId]);
        if (!year.rows.length) return fail("The selected academic year does not belong to your school.", 404);

        const settingResult = await client.query(`
            SELECT id, max_periods_per_day, max_periods_per_week
            FROM school_timetable_settings WHERE school_id=$1 AND academic_year_id=$2 LIMIT 1
        `, [schoolId, yearId]);
        if (!settingResult.rows.length) return fail("Save the timetable configuration before running the feasibility check.");
        const settings = settingResult.rows[0];
        const settingsId = Number(settings.id);

        const classesResult = await client.query(`
            SELECT c.id, c.class_name, c.level_id
            FROM classes c INNER JOIN school_levels sl ON sl.level_id=c.level_id AND sl.school_id=$1
            WHERE c.id=ANY($2::bigint[]) ORDER BY c.class_name
        `, [schoolId, selectedIds]);
        if (classesResult.rows.length !== selectedIds.length) return fail("One or more selected classes are not configured for this school.");
        const classMap = new Map(classesResult.rows.map(r => [Number(r.id), r]));

        const subclassesResult = await client.query(`
            SELECT id, class_id, subclass_name FROM school_class_subclasses
            WHERE school_id=$1 AND academic_year_id=$2 AND LOWER(status)='active'
            ORDER BY class_id, subclass_name
        `, [schoolId, yearId]);
        const subclassMap = new Map();
        for (const r of subclassesResult.rows) {
            const cid = Number(r.class_id);
            if (!subclassMap.has(cid)) subclassMap.set(cid, []);
            subclassMap.get(cid).push({ id: Number(r.id), name: r.subclass_name });
        }

        const [daysRes, slotsRes, activitiesRes, curricularRes, coReqRes, curricularAssignRes, coAssignRes, availabilityRes, limitsRes] = await Promise.all([
            client.query(`SELECT id,day_of_week,is_enabled FROM timetable_days WHERE settings_id=$1`, [settingsId]),
            client.query(`SELECT ts.id,td.day_of_week,tr.category,
                    ROW_NUMBER() OVER (
                        PARTITION BY td.id
                        ORDER BY ts.start_time,ts.end_time,ts.id
                    ) AS chronological_period_number,
                    ts.start_time,ts.end_time
                FROM timetable_slots ts JOIN timetable_time_ranges tr ON tr.id=ts.time_range_id
                JOIN timetable_days td ON td.id=tr.day_id WHERE td.settings_id=$1 AND td.is_enabled=TRUE
                ORDER BY td.day_of_week,ts.start_time,ts.end_time,ts.id`, [settingsId]),
            client.query(`SELECT td.day_of_week,ta.title,ta.start_time,ta.end_time,ta.applies_to_all,ta.class_id,ta.subclass_id
                FROM timetable_activities ta JOIN timetable_days td ON td.id=ta.day_id
                WHERE td.settings_id=$1`, [settingsId]),
            client.query(`SELECT r.id,r.class_id,r.subclass_id,r.subject_id,r.periods_per_week,r.double_periods_per_week,
                    r.preferred_slots,r.preferred_day,r.preferred_period,r.is_active,s.subject_name
                FROM timetable_subject_requirements r JOIN subjects s ON s.id=r.subject_id
                WHERE r.settings_id=$1 AND r.category='curricular' AND r.is_active=true`, [settingsId]),
            client.query(`SELECT r.id,r.class_id,r.subclass_id,r.co_curricular_subject_id,r.periods_per_week,r.double_periods_per_week,
                    r.preferred_slots,r.preferred_day,r.preferred_period,r.is_active,s.subject_name
                FROM timetable_co_curricular_requirements r JOIN co_curricular_subjects s ON s.id=r.co_curricular_subject_id
                WHERE r.settings_id=$1 AND r.is_active=true`, [settingsId]),
            client.query(`SELECT ta.id,ta.class_id,ta.subclass_id,ta.subject_id,ta.teacher_id,ta.academic_year_id,u.full_name AS teacher_name
                FROM teacher_assignments ta JOIN teachers t ON t.id=ta.teacher_id AND t.school_id=ta.school_id
                JOIN users u ON u.id=t.user_id AND u.school_id=ta.school_id
                WHERE ta.school_id=$1 AND (ta.academic_year_id=$2 OR ta.academic_year_id IS NULL)
                  AND LOWER(COALESCE(u.status,''))='active' AND LOWER(COALESCE(u.role,''))='teacher'`, [schoolId, yearId]),
            client.query(`SELECT a.id,a.class_id,a.subclass_id,a.co_curricular_subject_id,a.teacher_id,a.academic_year_id,u.full_name AS teacher_name
                FROM co_curricular_teacher_assignments a JOIN teachers t ON t.id=a.teacher_id AND t.school_id=a.school_id
                JOIN users u ON u.id=t.user_id AND u.school_id=a.school_id
                WHERE a.school_id=$1 AND a.academic_year_id=$2
                  AND LOWER(COALESCE(u.status,''))='active' AND LOWER(COALESCE(u.role,''))='teacher'`, [schoolId, yearId]),
            client.query(`SELECT teacher_id,day_of_week,start_time,end_time,reason FROM timetable_teacher_availability WHERE settings_id=$1`, [settingsId]),
            client.query(`SELECT teacher_id,max_periods_per_day,max_periods_per_week FROM timetable_teacher_limits WHERE settings_id=$1`, [settingsId])
        ]);

        const issues = [];
        const warnings = [];
        const enabledDays = new Set(daysRes.rows.filter(r => r.is_enabled).map(r => Number(r.day_of_week)));
        const slots = slotsRes.rows.map(r => ({
            id: Number(r.id), day: Number(r.day_of_week), category: r.category,
            period: Number(r.chronological_period_number), start: mins(r.start_time), end: mins(r.end_time),
            startTime: String(r.start_time).slice(0,5), endTime: String(r.end_time).slice(0,5)
        })).filter(s => s.start != null && s.end != null && s.end > s.start && enabledDays.has(s.day));
        if (!slots.length) addIssue(issues, "error", "NO_SLOTS", "No usable timetable periods were found. Check the operating days and time ranges.");

        const requirements = [];
        const selectedClasses = classesResult.rows;
        for (const cls of selectedClasses) {
            const cid = Number(cls.id);
            const subs = subclassMap.get(cid) || [];
            const scopes = subs.length ? subs : [{ id: null, name: null }];
            for (const scope of scopes) {
                const sid = scope.id;
                const baseCurr = curricularRes.rows.filter(r => Number(r.class_id)===cid && r.subclass_id==null);
                const specCurr = sid==null ? [] : curricularRes.rows.filter(r => Number(r.class_id)===cid && Number(r.subclass_id)===sid);
                const curr = [...baseCurr.filter(b => !specCurr.some(s => Number(s.subject_id)===Number(b.subject_id))), ...specCurr];
                const baseCo = coReqRes.rows.filter(r => Number(r.class_id)===cid && r.subclass_id==null);
                const specCo = sid==null ? [] : coReqRes.rows.filter(r => Number(r.class_id)===cid && Number(r.subclass_id)===sid);
                const co = [...baseCo.filter(b => !specCo.some(s => Number(s.co_curricular_subject_id)===Number(b.co_curricular_subject_id))), ...specCo];
                if (!curr.length && !co.length) {
                    addIssue(issues,"error","NO_SCOPE_REQUIREMENTS",`${cls.class_name}${scope.name ? " "+scope.name : ""} has no active subject or activity requirements.`,{classId:cid,subclassId:sid});
                }
                for (const r of curr) {
                    const subjectId = Number(r.subject_id);
                    const teachers = effectiveTeacher(curricularAssignRes.rows,cid,sid,subjectId,"subject_id",yearId,"curricular");
                    const subjectName = r.subject_name || `Subject ${subjectId}`;
                    const label = `${cls.class_name}${scope.name ? " "+scope.name : ""} — ${subjectName}`;
                    if (teachers.length !== 1) {
                        addIssue(issues,"error",teachers.length ? "AMBIGUOUS_TEACHER" : "MISSING_TEACHER",
                            teachers.length ? `More than one effective teacher is assigned to ${label}.` : `No active teacher is assigned to ${label}.`,
                            {classId:cid,subclassId:sid,subjectId});
                        continue;
                    }
                    requirements.push({key:`c:${cid}:${sid||0}:${subjectId}`,classId:cid,subclassId:sid,className:cls.class_name,scopeName:scope.name,
                        subjectId,subjectName,category:"curricular",teacherId:teachers[0].id,teacherName:teachers[0].name,
                        periods:Number(r.periods_per_week),doubles:Number(r.double_periods_per_week||0),
                        preferred:normSlots(r.preferred_slots,r.preferred_day,r.preferred_period)});
                }
                for (const r of co) {
                    const subjectId = Number(r.co_curricular_subject_id);
                    const teachers = effectiveTeacher(coAssignRes.rows,cid,sid,subjectId,"co_curricular_subject_id",yearId,"co_curricular");
                    const subjectName = r.subject_name || `Co-curricular activity ${subjectId}`;
                    const label = `${cls.class_name}${scope.name ? " "+scope.name : ""} — ${subjectName}`;
                    if (teachers.length !== 1) {
                        addIssue(issues,"error",teachers.length ? "AMBIGUOUS_TEACHER" : "MISSING_TEACHER",
                            teachers.length ? `More than one effective teacher is assigned to ${label}.` : `No active teacher is assigned to ${label}.`,
                            {classId:cid,subclassId:sid,subjectId,category:"co_curricular"});
                        continue;
                    }
                    requirements.push({key:`a:${cid}:${sid||0}:${subjectId}`,classId:cid,subclassId:sid,className:cls.class_name,scopeName:scope.name,
                        subjectId,subjectName,category:"co_curricular",teacherId:teachers[0].id,teacherName:teachers[0].name,
                        periods:Number(r.periods_per_week),doubles:Number(r.double_periods_per_week||0),
                        preferred:normSlots(r.preferred_slots,r.preferred_day,r.preferred_period)});
                }
            }
        }

        if (!requirements.length && !issues.length) addIssue(issues,"error","NO_REQUIREMENTS","No active subject or activity requirements were found for the selected classes.");
        for (const r of requirements) {
            if (!Number.isInteger(r.periods) || r.periods < 1 || !Number.isInteger(r.doubles) || r.doubles < 0 || r.doubles*2>r.periods) {
                addIssue(issues,"error","INVALID_REQUIREMENT",`${r.className} ${r.scopeName||""}: ${r.subjectName} has invalid weekly or double-period requirements.`,{classId:r.classId,subclassId:r.subclassId});
            }
            const available = slots.filter(s=>s.category===r.category);
            const needed = r.periods;
            if (available.length < needed) addIssue(issues,"error","CATEGORY_CAPACITY",`${r.className} ${r.scopeName||""}: ${r.subjectName} needs ${needed} ${r.category.replace("_","-")} periods, but only ${available.length} exist in the weekly schedule.`,{classId:r.classId,subclassId:r.subclassId});
        }

        // Existing published timetable for non-selected classes remains a hard constraint.
        const existingRes = await client.query(`
            SELECT e.class_id,e.subclass_id,e.teacher_id,e.slot_id,e.subject_id,e.category,e.entry_type,
                   ts.period_number,td.day_of_week,ts.start_time,ts.end_time
            FROM timetable_entries e
            JOIN timetable_versions v ON v.id=e.version_id
            JOIN school_timetable_settings st ON st.id=v.settings_id
            JOIN timetable_slots ts ON ts.id=e.slot_id
            JOIN timetable_time_ranges tr ON tr.id=ts.time_range_id
            JOIN timetable_days td ON td.id=tr.day_id
            WHERE st.school_id=$1 AND st.academic_year_id=$2 AND v.status='published'
              AND v.id=(SELECT v2.id FROM timetable_versions v2 WHERE v2.settings_id=st.id AND v2.status='published'
                        ORDER BY v2.published_at DESC NULLS LAST,v2.created_at DESC LIMIT 1)
              AND NOT (e.class_id=ANY($3::bigint[]))
        `,[schoolId,yearId,selectedIds]);
        const existing = existingRes.rows.map(r=>({classId:Number(r.class_id),subclassId:r.subclass_id==null?null:Number(r.subclass_id),teacherId:r.teacher_id==null?null:Number(r.teacher_id),
            slotId:Number(r.slot_id),day:Number(r.day_of_week),period:Number(r.period_number),start:mins(r.start_time),end:mins(r.end_time),subjectId:r.subject_id==null?null:Number(r.subject_id)}));

        const availability = availabilityRes.rows.map(r=>({teacherId:Number(r.teacher_id),day:Number(r.day_of_week),start:mins(r.start_time),end:mins(r.end_time),reason:r.reason}));
        const limits = new Map(limitsRes.rows.map(r=>[Number(r.teacher_id),{day:Number(r.max_periods_per_day),week:Number(r.max_periods_per_week)}]));
        const teacherDefault = {day:8,week:40};
        const classLimits = {day:Number(settings.max_periods_per_day)||8,week:Number(settings.max_periods_per_week)||40};
        const activityBlocks = activitiesRes.rows.map(r=>({day:Number(r.day_of_week),start:mins(r.start_time),end:mins(r.end_time),all:r.applies_to_all,classId:r.class_id==null?null:Number(r.class_id),subclassId:r.subclass_id==null?null:Number(r.subclass_id),title:r.title}));

        const sessions=[];
        for (const r of requirements) {
            if (!Number.isInteger(r.periods)||r.periods<1||!Number.isInteger(r.doubles)||r.doubles<0||r.doubles*2>r.periods) continue;
            for(let i=0;i<r.doubles;i++) sessions.push({req:r,double:true,index:i});
            for(let i=0;i<r.periods-2*r.doubles;i++) sessions.push({req:r,double:false,index:i});
        }
        const candidateMap = new Map();
        for (const session of sessions) {
            const r=session.req;
            let candidates=[];
            const firstSlots=slots.filter(s=>s.category===r.category);
            for(const s of firstSlots){
                const pair=session.double ? slots.find(n=>n.day===s.day&&n.category===s.category&&n.start===s.end&&n.id!==s.id) : null;
                if(session.double&&!pair) continue;
                const chosen=session.double?[s,pair]:[s];
                if(chosen.some(x=>activityBlocks.some(a=>a.day===x.day&&(a.all||a.classId===r.classId)&&(a.subclassId==null||a.subclassId===r.subclassId)&&overlaps(x,a)))) continue;
                if(chosen.some(x=>availability.some(a=>a.teacherId===r.teacherId&&a.day===x.day&&overlaps(x,a)))) continue;
                candidates.push({slots:chosen,preference:chosen.reduce((n,x)=>n+(r.preferred.some(p=>p.day===x.day&&p.period===x.period)?1:0),0)});
            }
            candidateMap.set(session,candidates);
            if(!candidates.length) addIssue(issues,"error","NO_CANDIDATE_SLOT",`${r.className} ${r.scopeName||""}: ${r.subjectName} has no available ${session.double?"consecutive double":"single"} ${r.category.replace("_","-")} period.`,{classId:r.classId,subclassId:r.subclassId,subjectId:r.subjectId});
        }

        const selectedKeys=new Set(requirements.map(r=>`${r.classId}:${r.subclassId||0}`));
        const placements=[];
        const occupiedClass=new Set();
        const occupiedTeacher=new Set();
        const teacherDayCount=new Map();
        const teacherWeekCount=new Map();
        const classDayCount=new Map();
        const classWeekCount=new Map();
        const existingSlotIds=new Set(existing.map(e=>e.slotId));
        for(const e of existing){
            if(e.teacherId!=null){occupiedTeacher.add(`${e.teacherId}:${e.slotId}`);teacherWeekCount.set(e.teacherId,(teacherWeekCount.get(e.teacherId)||0)+1);const k=`${e.teacherId}:${e.day}`;teacherDayCount.set(k,(teacherDayCount.get(k)||0)+1);}
        }
        let nodes=0,limitHit=false;
        const requirementFlexibility = new Map();
        for (const session of sessions) {
            const key = session.req.key;
            const count = candidateMap.get(session)?.length ?? 0;
            requirementFlexibility.set(key, Math.min(requirementFlexibility.get(key) ?? Infinity, count));
        }
        // Keep sessions belonging to the same subject together in the search order.
        // This lets the placement scorer cluster repeated weekly periods.
        const sortedSessions=[...sessions].sort((a,b)=>
            (requirementFlexibility.get(a.req.key)??0)-(requirementFlexibility.get(b.req.key)??0) ||
            a.req.key.localeCompare(b.req.key) ||
            Number(b.double)-Number(a.double) || a.index-b.index
        );
        function canPlace(session,cand){
            const r=session.req;
            for(const s of cand.slots){
                const ck=`${r.classId}:${r.subclassId||0}:${s.id}`;
                if(occupiedClass.has(ck)) return false;
                if(occupiedTeacher.has(`${r.teacherId}:${s.id}`)) return false;
                if(existingSlotIds.has(s.id) && existing.some(e=>e.slotId===s.id && e.teacherId===r.teacherId)) return false;
                const dayCount=(teacherDayCount.get(`${r.teacherId}:${s.day}`)||0)+cand.slots.filter(x=>x.day===s.day).length;
                const weekCount=(teacherWeekCount.get(r.teacherId)||0)+cand.slots.length;
                const lim=limits.get(r.teacherId)||teacherDefault;
                if(dayCount>lim.day||weekCount>lim.week) return false;
                const classDay=(classDayCount.get(`${r.classId}:${r.subclassId||0}:${s.day}`)||0)+cand.slots.filter(x=>x.day===s.day).length;
                const classWeek=(classWeekCount.get(`${r.classId}:${r.subclassId||0}`)||0)+cand.slots.length;
                if(classDay>classLimits.day||classWeek>classLimits.week) return false;
            }
            return true;
        }
        function place(session,cand,add){
            const r=session.req;
            for(const s of cand.slots){
                const ck=`${r.classId}:${r.subclassId||0}:${s.id}`;
                if(add){occupiedClass.add(ck);occupiedTeacher.add(`${r.teacherId}:${s.id}`);}
                else{occupiedClass.delete(ck);occupiedTeacher.delete(`${r.teacherId}:${s.id}`);}
                const td=`${r.teacherId}:${s.day}`,cd=`${r.classId}:${r.subclassId||0}:${s.day}`,cw=`${r.classId}:${r.subclassId||0}`;
                teacherDayCount.set(td,(teacherDayCount.get(td)||0)+(add?1:-1));teacherWeekCount.set(r.teacherId,(teacherWeekCount.get(r.teacherId)||0)+(add?1:-1));
                classDayCount.set(cd,(classDayCount.get(cd)||0)+(add?1:-1));classWeekCount.set(cw,(classWeekCount.get(cw)||0)+(add?1:-1));
            }
        }
        function search(index){
            if(index>=sortedSessions.length) return true;
            if(++nodes>SEARCH_LIMIT){limitHit=true;return false;}
            const session=sortedSessions[index];
            // Spread a subject's weekly periods across operating days. A double
            // remains a consecutive pair, but separate doubles should not be
            // stacked on the same day when other days are available.
            const subjectDayLoad = day => placements
                .filter(p => p.session.req.key === session.req.key)
                .reduce((total, p) => total + p.cand.slots.filter(slot => slot.day === day).length, 0);
            const distributionCost = candidate => {
                const additions = new Map();
                for (const slot of candidate.slots) additions.set(slot.day, (additions.get(slot.day) || 0) + 1);
                let cost = 0;
                for (const [day, count] of additions) {
                    const before = subjectDayLoad(day);
                    // Convex cost balances periods across days and strongly
                    // discourages a third/fourth period on a day.
                    cost += (before + count) ** 2 - before ** 2;
                }
                return cost;
            };
            const options=[...(candidateMap.get(session)||[])].sort((a,b)=>
                distributionCost(a)-distributionCost(b) ||
                b.preference-a.preference ||
                a.slots[0].day-b.slots[0].day ||
                a.slots[0].start-b.slots[0].start
            );
            for(const cand of options){
                if(!canPlace(session,cand)) continue;
                place(session,cand,true);placements.push({session,cand});
                if(search(index+1)) return true;
                placements.pop();place(session,cand,false);
                if(limitHit)return false;
            }
            return false;
        }
        let solved=issues.length===0 && search(0);
        if(solved){
            const preferenceMisses=[];
            for(const p of placements){const r=p.session.req;if(r.preferred.length&&!p.cand.slots.some(s=>r.preferred.some(x=>x.day===s.day&&x.period===s.period))) preferenceMisses.push(r);}
            const seen=new Set();for(const r of preferenceMisses){if(seen.has(r.key))continue;seen.add(r.key);addIssue(warnings,"warning","PREFERENCE_NOT_MET",`${r.className} ${r.scopeName||""}: ${r.subjectName} could not be placed in one of its preferred periods.`,{classId:r.classId,subclassId:r.subclassId,subjectId:r.subjectId});}
        }
        if(!solved&&!issues.length){
            if(limitHit)addIssue(warnings,"warning","SEARCH_LIMIT",`The search reached ${SEARCH_LIMIT.toLocaleString()} attempts. The checker cannot yet conclude whether a valid timetable exists.`);
            else addIssue(issues,"error","NO_VALID_ARRANGEMENT","All available arrangements were tested, but the selected classes cannot be scheduled without breaking the hard constraints.");
        }
        const status=issues.length? (limitHit?"search_incomplete":"infeasible") : (warnings.length?"feasible_with_warnings":"feasible");
        const summary={selectedClasses:selectedIds.length,scopes:requirements.reduce((n,r,i)=>n+(i===0||r.classId!==requirements[i-1].classId||r.subclassId!==requirements[i-1].subclassId?1:0),0),requirements:requirements.length,lessonSessions:sessions.length,periodsRequired:requirements.reduce((n,r)=>n+r.periods,0),searchNodes:nodes,searchLimit:SEARCH_LIMIT};
        const message=status==="feasible"?"A valid timetable arrangement was found.":status==="feasible_with_warnings"?"A valid arrangement was found, with preference warnings.":status==="search_incomplete"?"The search limit was reached. Feasibility is not yet confirmed.":"No valid arrangement was found.";

        // Generation is a separate, explicit request. Always solve again on the server,
        // and never save a partial, infeasible, or search-incomplete arrangement.
        if (body.generate === true) {
            if (status !== "feasible" && status !== "feasible_with_warnings") {
                return json({success:false,status,summary,issues,warnings,checkedAt:new Date().toISOString(),message:"Generation stopped. The selected classes do not yet have a confirmed valid arrangement, so no draft was saved."},409);
            }
            await client.query("BEGIN");
            try {
                // Serialize version numbering and explicit IDs for schemas where id has no default.
                await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["fila-timetable-global-generation-id-lock"]);
                const versionNumberResult=await client.query(
                    "SELECT COALESCE(MAX(version_number),0)+1 AS next_version FROM timetable_versions WHERE settings_id=$1",
                    [settingsId]
                );
                const versionNumber=Number(versionNumberResult.rows[0].next_version);
                const versionIdResult=await client.query("SELECT COALESCE(MAX(id),0)+1 AS next_id FROM timetable_versions");
                const versionId=String(versionIdResult.rows[0].next_id);
                const versionName=`Generated Draft ${versionNumber}`;
                await client.query(`
                    INSERT INTO timetable_versions
                        (id,settings_id,version_number,status,version_name,generation_notes,created_by)
                    VALUES ($1,$2,$3,'draft',$4,$5,$6)
                `,[versionId,settingsId,versionNumber,versionName,
                    `Generated for classes ${selectedIds.join(", ")} after a successful server-side feasibility search.`,auth.userId]);

                const firstEntryIdResult=await client.query("SELECT COALESCE(MAX(id),0)+1 AS next_id FROM timetable_entries");
                let nextEntryId=BigInt(firstEntryIdResult.rows[0].next_id);
                let generatedEntries=0;
                for (const placement of placements) {
                    const req=placement.session.req;
                    for (const slot of placement.cand.slots) {
                        const entryId=(nextEntryId++).toString();
                        const isCoCurricular=req.category==="co_curricular";
                        await client.query(`
                            INSERT INTO timetable_entries
                                (id,version_id,slot_id,class_id,subclass_id,subject_id,teacher_id,category,entry_type,activity_title,notes)
                            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
                        `,[entryId,versionId,slot.id,req.classId,req.subclassId,
                            isCoCurricular?null:req.subjectId,req.teacherId,req.category,
                            isCoCurricular?"activity":"lesson",
                            isCoCurricular?req.subjectName:null,
                            placement.session.double?"Part of a generated double period.":"Generated timetable lesson."]);
                        generatedEntries++;
                    }
                }
                await client.query("COMMIT");
                return json({success:true,status,summary,issues,warnings,checkedAt:new Date().toISOString(),message:"Draft timetable generated successfully.",generated:true,versionId,versionNumber,versionName,generatedEntries,generatedSessions:placements.length,selectedClassIds:selectedIds});
            } catch (saveError) {
                await client.query("ROLLBACK").catch(()=>{});
                throw saveError;
            }
        }
        return json({success:true,status,summary,issues,warnings,checkedAt:new Date().toISOString(),message});
    } catch(error) {
        console.error("Timetable feasibility check error:",error);
        return fail(error.message||"The feasibility check failed.",500);
    } finally {
        if(client) await client.end().catch(()=>{});
    }
}
