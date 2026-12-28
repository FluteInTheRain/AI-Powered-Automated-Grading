import { newId } from "../ids";
import type { GradeOutput } from "../grader";
import { AlreadySubmitted } from "./attempts";
import { getProblemById, type Problem } from "./problems";

export type JobStatus = "queued" | "grading" | "done" | "failed";
export type Job = {
  submission_id: string; status: JobStatus; attempts: number;
  error: string | null; audit_key: string | null; updated_at: string;
};
export type SubmissionRow = { id: string; attempt_id: string; problem_id: string; code: string; submitted_at: string };

/** Submission + its queued job in one batch; the UNIQUE(attempt, problem) constraint decides races. */
export async function insertSubmissionWithJob(
  db: D1Database,
  a: { attemptId: string; problemId: string; code: string },
): Promise<string> {
  const sid = newId();
  const now = new Date().toISOString();
  try {
    await db.batch([
      db.prepare("INSERT INTO submissions (id, attempt_id, problem_id, code, submitted_at) VALUES (?, ?, ?, ?, ?)")
        .bind(sid, a.attemptId, a.problemId, a.code, now),
      db.prepare("INSERT INTO grading_jobs (submission_id, status, attempts, updated_at) VALUES (?, 'queued', 0, ?)").bind(sid, now),
    ]);
  } catch (e) {
    if (String(e).includes("UNIQUE")) throw new AlreadySubmitted();
    throw e;
  }
  return sid;
}

/**
 * Every item of an exam submit in ONE batch: all rows are stored or none (a UNIQUE conflict rolls the batch back).
 * An item with a `result` (a blank answer) is stored as already graded: job done, revision 0. The others are queued.
 */
export async function insertSubmissionsWithJobs(
  db: D1Database,
  a: { attemptId: string; items: { problemId: string; code: string; result?: GradeOutput["result"] }[] },
): Promise<string[]> {
  const now = new Date().toISOString();
  const rows = a.items.map((it) => ({ ...it, id: newId() }));
  const graded = rows.flatMap((r) => (r.result ? [{ id: r.id, result: r.result }] : []));
  // Jobs and revisions go in as one statement each, so a 20-question submit stays far from 50 statements.
  const stmts = [
    ...rows.map((r) =>
      db.prepare("INSERT INTO submissions (id, attempt_id, problem_id, code, submitted_at) VALUES (?, ?, ?, ?, ?)")
        .bind(r.id, a.attemptId, r.problemId, r.code, now)),
    db.prepare(`INSERT INTO grading_jobs (submission_id, status, attempts, updated_at) VALUES ${rows.map(() => "(?, ?, 0, ?)").join(", ")}`)
      .bind(...rows.flatMap((r) => [r.id, r.result ? "done" : "queued", now])),
  ];
  if (graded.length) {
    stmts.push(
      db.prepare(
        "INSERT INTO score_revisions (id, submission_id, revision, source, score, sub_scores, detail, author, reason, created_at)" +
          " SELECT json_extract(value, '$.id'), json_extract(value, '$.sid'), 0, 'ai', json_extract(value, '$.score')," +
          " json_extract(value, '$.sub'), json_extract(value, '$.detail'), 'pipeline', NULL, ?2 FROM json_each(?1)",
      ).bind(JSON.stringify(graded.map(({ id, result }) => ({
        id: newId(), sid: id, score: result.final_score_0_to_100,
        sub: JSON.stringify(result.sub_scores_0_to_1), detail: JSON.stringify(result),
      }))), now),
    );
  }
  try {
    await db.batch(stmts);
  } catch (e) {
    if (String(e).includes("UNIQUE")) throw new AlreadySubmitted();
    throw e;
  }
  return rows.map((r) => r.id);
}

export async function getJob(db: D1Database, submissionId: string): Promise<Job | null> {
  return db.prepare("SELECT * FROM grading_jobs WHERE submission_id = ?").bind(submissionId).first<Job>();
}

/** A finished job never changes again: with at-least-once delivery, a duplicate may report after the grade is stored. */
export async function setJobStatus(
  db: D1Database,
  submissionId: string,
  status: JobStatus,
  extra: { error?: string; auditKey?: string; bumpAttempts?: boolean; resetAttempts?: boolean } = {},
): Promise<void> {
  await db
    .prepare(
      "UPDATE grading_jobs SET status = ?, error = COALESCE(?, error), audit_key = COALESCE(?, audit_key)," +
        " attempts = CASE WHEN ? THEN 0 ELSE attempts + ? END, updated_at = ? WHERE submission_id = ? AND status <> 'done'",
    )
    .bind(status, extra.error ?? null, extra.auditKey ?? null, extra.resetAttempts ? 1 : 0, extra.bumpAttempts ? 1 : 0,
      new Date().toISOString(), submissionId)
    .run();
}

export async function getSubmissionBundle(
  db: D1Database,
  submissionId: string,
): Promise<{ submission: SubmissionRow; problem: Problem } | null> {
  const submission = await db.prepare("SELECT * FROM submissions WHERE id = ?").bind(submissionId).first<SubmissionRow>();
  if (!submission) return null;
  const problem = await getProblemById(db, submission.problem_id);
  if (!problem) return null;
  // The exam's weights (when it has them) replace the problem's own for this grading run.
  const exam = await db
    .prepare("SELECT e.rubric FROM attempts a JOIN exams e ON e.id = a.exam_id WHERE a.id = ?")
    .bind(submission.attempt_id).first<{ rubric: string | null }>();
  return { submission, problem: exam?.rubric ? { ...problem, rubric: JSON.parse(exam.rubric) } : problem };
}
