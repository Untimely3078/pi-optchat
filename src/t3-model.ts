import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { THINKING } from './profiles.ts';

export interface T3ModelChoice {
  provider: string;
  modelId: string;
  thinking?: typeof THINKING[number];
}

const POLL_MS = 2500;

/** `provider/modelId`, where modelId may itself carry slashes (e.g. openrouter/z-ai/glm-5.3-flash).
 * `default` is t3's inherit slug: no explicit model, Pi keeps whatever it has. */
const parseSlug = (model: unknown): T3ModelChoice | undefined => {
  if (typeof model !== 'string' || model === 'default') return undefined;
  const cut = model.indexOf('/');
  if (cut <= 0 || cut >= model.length - 1) return undefined;
  return { provider: model.slice(0, cut), modelId: model.slice(cut + 1) };
};

const readThreadModel = (db: DatabaseSync, threadId: string): T3ModelChoice | undefined => {
  const row = db.prepare('SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ?').get(threadId) as { payload_json?: unknown } | undefined;
  if (!row || typeof row.payload_json !== 'string') return undefined;
  const payload = JSON.parse(row.payload_json) as { modelSelection?: { model?: unknown; options?: { id?: unknown; value?: unknown }[] } };
  const choice = parseSlug(payload.modelSelection?.model);
  if (!choice) return undefined;
  const thinking = payload.modelSelection?.options?.find(option => option && option.id === 'thinking');
  if (thinking && typeof thinking.value === 'string' && (THINKING as readonly string[]).includes(thinking.value)) choice.thinking = thinking.value as typeof THINKING[number];
  return choice;
};

const sameChoice = (a: T3ModelChoice | undefined, b: T3ModelChoice | undefined): boolean =>
  a !== undefined && b !== undefined && a.provider === b.provider && a.modelId === b.modelId && a.thinking === b.thinking;

/** t3's state DB and the thread it gave this process, when t3 drives it (T3CODE_THREAD_ID); undefined in a plain Pi. */
function t3Thread(): { db: string; thread: string } | undefined {
  const thread = process.env.T3CODE_THREAD_ID;
  if (!thread) return undefined;
  const db = process.env.OPTCHAT_T3_STATE_DB
    || (process.env.T3CODE_HOME ? join(process.env.T3CODE_HOME, 'userdata', 'statev2.sqlite') : join(homedir(), '.t3', 'userdata', 'statev2.sqlite'));
  return { db, thread };
}

/** The title of the t3 thread this process runs in, read from t3's state DB. Undefined when t3 doesn't drive this
 * process or the row can't be read (a broken DB, a thread t3 has since deleted), so callers keep their old behaviour.
 * Read only, and only when asked: a session start costs one small query, nothing is polled. */
export async function t3ThreadTitle(): Promise<string | undefined> {
  const where = t3Thread();
  if (!where) return undefined;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(where.db, { readOnly: true });
    try {
      const row = db.prepare('SELECT title FROM orchestration_v2_projection_threads WHERE thread_id = ?').get(where.thread) as { title?: unknown } | undefined;
      return typeof row?.title === 'string' ? row.title : undefined;
    } finally { db.close(); }
  } catch { return undefined; }
}

export interface T3ModelFollow {
  /** True while t3's thread row names an explicit model for this session, so a profile's saved "main" must not override it. */
  followsT3: () => boolean;
}

/** Follow t3's per-thread model picker for a session t3 drives. t3 records a mid-thread switch in its
 * state DB but (0.1.12) cannot push it into the live Pi session: its Pi adapter has no live set_model,
 * and turn starts re-apply only the run's own selection, so a switch made while a long agent turn runs
 * would never arrive. When T3CODE_THREAD_ID is set, poll the thread's row read-only and hand every
 * changed explicit model to `apply`; "default" (inherit) ends the follow, letting saved "main" back in.
 * Every failure disables the follow for this process rather than disturbing the session. */
export function startT3ModelFollow(apply: (choice: T3ModelChoice) => Promise<boolean>): T3ModelFollow {
  const where = t3Thread();
  if (!where) return { followsT3: () => false };
  const threadId = where.thread, dbPath = where.db;
  let db: DatabaseSync | null | undefined; // null once broken: a lost DB must never retry-spam a live session
  let seen: T3ModelChoice | undefined;
  let applied: T3ModelChoice | undefined;
  const tick = async (): Promise<void> => {
    if (db === null) return;
    try {
      if (!db) db = new ((await import('node:sqlite')).DatabaseSync)(dbPath, { readOnly: true });
      const choice = readThreadModel(db, threadId);
      if (process.env.OPTCHAT_T3_DEBUG) console.error(`[t3-follow] tick read ${choice ? choice.provider + '/' + choice.modelId + '/' + (choice.thinking ?? '-') : 'none'} applied=${applied ? applied.provider + '/' + applied.modelId : 'none'}`);
      seen = choice;
      if (!choice) {
        applied = undefined;
        return;
      }
      if (!sameChoice(applied, choice)) {
        const ok = await apply(choice);
        if (process.env.OPTCHAT_T3_DEBUG) console.error(`[t3-follow] apply ${choice.provider}/${choice.modelId} -> ${ok}`);
        if (ok) applied = choice;
      }
    } catch {
      if (db) { try { db.close(); } catch { /* already gone */ } }
      db = null;
    }
  };
  const run = () => { void tick(); };
  run();
  const timer = setInterval(run, POLL_MS);
  timer.unref?.();
  return { followsT3: () => seen !== undefined };
}
