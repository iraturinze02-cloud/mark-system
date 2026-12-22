import { connectDB, authenticateRole, json } from "../_utils.js";

const id = value => {
    const n = Number(value);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
};
const clean = value => value == null ? null : String(value).trim().slice(0, 4000) || null;

async function getScope(client, auth, params) {
    const yearId = id(params.get("academic_year_id"));
    const termId = id(params.get("term_id"));
    const classId = id(params.get("class_id"));
    const subclassRaw = params.get("subclass_id");
    const subclassId = subclassRaw ? id(subclassRaw) : null;
    if (!yearId || !termId || !classId || (subclassRaw && !subclassId)) {
        return { error: json({ success:false, message:"Select a valid academic year, term and class." },400) };
    }
    const schoolId = id(auth.schoolId);
    if (!schoolId) return { error: json({success:false,message:"Your account is not linked to a school."},403) };
    const period = await client.query(`
        SELECT ay.id AS academic_year_id, ay.year_name,
               tr.id AS term_id, tr.term_name,
               c.id AS class_id, c.class_name, c.level_id,
               s.school_name
        FROM academic_years ay
        JOIN terms tr ON tr.academic_year_id=ay.id AND tr.school_id=ay.school_id
        JOIN classes c ON c.id=$3
        JOIN schools s ON s.id=ay.school_id
        JOIN school_levels sl ON sl.school_id=s.id AND sl.level_id=c.level_id
        WHERE ay.school_id=$1 AND ay.id=$2 AND tr.id=$4
        LIMIT 1`, [schoolId,yearId,classId,termId]);
    if (!period.rowCount) return { error:json({success:false,message:"The selected academic period or class is not available to this school."},404) };
    if (auth.role === "teacher") {
        const assignment = await client.query(`
            SELECT 1 FROM teacher_assignments ta
            JOIN teachers t ON t.id=ta.teacher_id AND t.school_id=ta.school_id
            WHERE ta.school_id=$1 AND ta.class_id=$2 AND t.user_id=$3
            LIMIT 1`, [schoolId,classId,auth.userId]);
        if (!assignment.rowCount) return { error:json({success:false,message:"You are not assigned to this class."},403) };
    }
    if (subclassId) {
        const sub = await client.query(`SELECT 1 FROM school_class_subclasses WHERE id=$1 AND school_id=$2 AND class_id=$3 AND academic_year_id=$4`,[subclassId,schoolId,classId,yearId]);
        if (!sub.rowCount) return { error:json({success:false,message:"The selected subclass does not belong to this class and academic year."},400) };
    }
    return { schoolId, yearId, termId, classId, subclassId, period:period.rows[0] };
}

export async function onRequestGet(context) {
    const auth = await authenticateRole(context,["teacher","dos","school_admin"]);
    if (auth.error) return auth.error;
    const client = await connectDB(context);
    try {
        const scope = await getScope(client,auth,new URL(context.request.url).searchParams);
        if (scope.error) return scope.error;
        const {schoolId,yearId,termId,classId,subclassId,period}=scope;
        const batchResult = await client.query(`
            SELECT * FROM report_card_batches
            WHERE school_id=$1 AND academic_year_id=$2 AND term_id=$3
              AND class_id=$4 AND COALESCE(subclass_id,0)=COALESCE($5::bigint,0)
            LIMIT 1`,[schoolId,yearId,termId,classId,subclassId]);
        const batch = batchResult.rows[0] || null;
        const studentsResult = await client.query(`
            SELECT DISTINCT ON (st.id)
                st.id, st.full_name, st.student_code, st.gender, se.subclass_id,
                rce.teacher_comment, rce.conduct, rce.attendance_days,
                rce.absence_days, rce.developmental_assessment,
                rce.strengths, rce.areas_for_support, rce.parent_comment,
                rce.saved_at
            FROM student_enrollments se
            JOIN students st ON st.id=se.student_id AND st.school_id=se.school_id
                AND st.class_id=se.class_id AND st.status='active'
            LEFT JOIN report_card_entries rce ON rce.student_id=st.id AND rce.batch_id=$6
            WHERE se.school_id=$1 AND se.academic_year_id=$2 AND se.term_id=$3
              AND se.class_id=$4 AND LOWER(TRIM(se.status))='active'
              AND ($5::bigint IS NULL OR se.subclass_id=$5)
            ORDER BY st.id,se.created_at DESC,se.id DESC`,
            [schoolId,yearId,termId,classId,subclassId,batch?.id || null]);
        return json({success:true,period, batch:batch ? {
            id:String(batch.id),status:batch.status,version:batch.version,
            submitted_at:batch.submitted_at,reviewed_at:batch.reviewed_at,published_at:batch.published_at
        }:null, students:studentsResult.rows.map(s=>({...s,id:String(s.id),subclass_id:s.subclass_id==null?null:String(s.subclass_id)}))});
    } catch(error) {
        console.error("Report card workflow GET:",error);
        return json({success:false,message:"Unable to load report-card information."},500);
    } finally { await client.end().catch(()=>{}); }
}

export async function onRequestPost(context) {
    const auth = await authenticateRole(context,["teacher","dos","school_admin"]);
    if (auth.error) return auth.error;
    let body;
    try { body=await context.request.json(); } catch { return json({success:false,message:"Invalid request body."},400); }
    const client=await connectDB(context);
    try {
        await client.query("BEGIN");
        const scope=await getScope(client,auth,new URLSearchParams({
            academic_year_id:String(body.academic_year_id||""),term_id:String(body.term_id||""),
            class_id:String(body.class_id||""),subclass_id:body.subclass_id==null?"":String(body.subclass_id)
        }));
        if(scope.error){await client.query("ROLLBACK");return scope.error;}
        const {schoolId,yearId,termId,classId,subclassId}=scope;
        const action=String(body.action||"");
        let batchRes=await client.query(`SELECT * FROM report_card_batches WHERE school_id=$1 AND academic_year_id=$2 AND term_id=$3 AND class_id=$4 AND COALESCE(subclass_id,0)=COALESCE($5::bigint,0) FOR UPDATE`,[schoolId,yearId,termId,classId,subclassId]);
        let batch=batchRes.rows[0];
        if(!batch){
            const inserted=await client.query(`INSERT INTO report_card_batches(school_id,academic_year_id,term_id,class_id,subclass_id,created_by) VALUES($1,$2,$3,$4,$5,$6) RETURNING *`,[schoolId,yearId,termId,classId,subclassId,auth.userId]);
            batch=inserted.rows[0];
        }
        if(action==="save_entries"){
            if(batch.status!=="draft") {await client.query("ROLLBACK");return json({success:false,message:"This report-card batch is locked because it has already been submitted."},409);}
            if(!Array.isArray(body.entries)||!body.entries.length){await client.query("ROLLBACK");return json({success:false,message:"No learner entries were provided."},400);}
            for(const entry of body.entries){
                const studentId=id(entry.student_id);
                if(!studentId) throw new Error("An entry contains an invalid learner ID.");
                const enrolled=await client.query(`SELECT 1 FROM student_enrollments WHERE school_id=$1 AND academic_year_id=$2 AND term_id=$3 AND class_id=$4 AND student_id=$5 AND LOWER(TRIM(status))='active' AND ($6::bigint IS NULL OR subclass_id=$6) LIMIT 1`,[schoolId,yearId,termId,classId,studentId,subclassId]);
                if(!enrolled.rowCount) throw new Error("A learner is not actively enrolled in the selected reporting period.");
                const dev=entry.developmental_assessment && typeof entry.developmental_assessment==="object" ? JSON.stringify(entry.developmental_assessment) : "{}";
                await client.query(`INSERT INTO report_card_entries(batch_id,student_id,teacher_comment,conduct,attendance_days,absence_days,developmental_assessment,strengths,areas_for_support,parent_comment,saved_by)
                    VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11)
                    ON CONFLICT(batch_id,student_id) DO UPDATE SET teacher_comment=EXCLUDED.teacher_comment,conduct=EXCLUDED.conduct,attendance_days=EXCLUDED.attendance_days,absence_days=EXCLUDED.absence_days,developmental_assessment=EXCLUDED.developmental_assessment,strengths=EXCLUDED.strengths,areas_for_support=EXCLUDED.areas_for_support,parent_comment=EXCLUDED.parent_comment,saved_by=EXCLUDED.saved_by,saved_at=NOW()`,[
                    batch.id,studentId,clean(entry.teacher_comment),clean(entry.conduct),entry.attendance_days==null?null:Number(entry.attendance_days),entry.absence_days==null?null:Number(entry.absence_days),dev,clean(entry.strengths),clean(entry.areas_for_support),clean(entry.parent_comment),auth.userId]);
            }
        } else if(action==="submit"){
            if(auth.role!=="teacher"&&auth.role!=="school_admin"&&auth.role!=="dos"){await client.query("ROLLBACK");return json({success:false,message:"Not authorized."},403);}
            if(batch.status!=="draft"){await client.query("ROLLBACK");return json({success:false,message:"Only draft report cards can be submitted."},409);}
            const count=await client.query(`SELECT COUNT(DISTINCT student_id)::int AS total FROM student_enrollments WHERE school_id=$1 AND academic_year_id=$2 AND term_id=$3 AND class_id=$4 AND LOWER(TRIM(status))='active' AND ($5::bigint IS NULL OR subclass_id=$5)`,[schoolId,yearId,termId,classId,subclassId]);
            const saved=await client.query(`SELECT COUNT(*)::int AS total FROM report_card_entries WHERE batch_id=$1`,[batch.id]);
            if(!count.rows[0].total||saved.rows[0].total<count.rows[0].total){await client.query("ROLLBACK");return json({success:false,message:`Complete all learner report entries before submission. ${saved.rows[0].total} of ${count.rows[0].total} have been saved.`},409);}
            await client.query(`UPDATE report_card_batches SET status='submitted',submitted_by=$2,submitted_at=NOW(),updated_at=NOW() WHERE id=$1`,[batch.id,auth.userId]);
        } else if(action==="review"){
            if(auth.role!=="dos" && auth.role!=="school_admin"){
                await client.query("ROLLBACK");
                return json({success:false,message:"Only the DOS or School Admin (where no active DOS exists) can review submitted report cards."},403);
            }
            if(auth.role==="school_admin"){
                const activeDos=await client.query(`
                    SELECT 1 FROM users
                    WHERE school_id=$1 AND role='dos' AND status='active'
                    LIMIT 1
                `,[schoolId]);
                if(activeDos.rowCount){
                    await client.query("ROLLBACK");
                    return json({success:false,message:"This school has an active DOS. The DOS must review these report cards before the School Admin can publish them."},403);
                }
            }
            if(batch.status!=="submitted"){
                await client.query("ROLLBACK");
                return json({success:false,message:"Only submitted report cards can be reviewed."},409);
            }
            await client.query(`UPDATE report_card_batches SET status='reviewed',reviewed_by=$2,reviewed_at=NOW(),updated_at=NOW() WHERE id=$1`,[batch.id,auth.userId]);
        } else if(action==="publish"){
            if(auth.role!=="school_admin"){await client.query("ROLLBACK");return json({success:false,message:"Only the School Admin can publish report cards."},403);}
            if(batch.status!=="reviewed"){await client.query("ROLLBACK");return json({success:false,message:"Report cards must be reviewed by the DOS before publication."},409);}
            await client.query(`UPDATE report_card_batches SET status='published',published_by=$2,published_at=NOW(),updated_at=NOW() WHERE id=$1`,[batch.id,auth.userId]);
        } else {await client.query("ROLLBACK");return json({success:false,message:"Unsupported report-card action."},400);}
        const final=await client.query(`SELECT id,status,version,submitted_at,reviewed_at,published_at FROM report_card_batches WHERE id=$1`,[batch.id]);
        await client.query("COMMIT");
        return json({success:true,message:action==="save_entries"?"Report entries saved.":`Report-card batch ${action} successful.`,batch:{...final.rows[0],id:String(final.rows[0].id)}});
    } catch(error){
        await client.query("ROLLBACK").catch(()=>{});
        console.error("Report card workflow POST:",error);
        return json({success:false,message:error.message||"Unable to update report cards."},500);
    } finally {await client.end().catch(()=>{});}
}
