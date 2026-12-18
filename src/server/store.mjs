import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const ORIGINAL_BYTE_LIMIT = 20 * 1024 * 1024;
const originalError = (code, message) => Object.assign(new Error(message), { code, status: 422 });
function validateOriginalHash(sha256) {
  if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) throw originalError('INVALID_ORIGINAL_HASH', '原件必须使用有效的 SHA-256 内容标识。');
}
function checkedOriginal(bytes, sha256) {
  validateOriginalHash(sha256);
  if (!(bytes instanceof Uint8Array)) throw originalError('INVALID_ORIGINAL_BYTES', '原件内容必须是二进制字节。');
  const copy = Buffer.from(bytes);
  if (copy.byteLength > ORIGINAL_BYTE_LIMIT) throw originalError('ORIGINAL_TOO_LARGE', '单份原件不能超过 20 MiB。');
  if (createHash('sha256').update(copy).digest('hex') !== sha256) throw originalError('ORIGINAL_INTEGRITY_FAILURE', '原件 SHA-256 校验失败，未读取或提交该内容。');
  return copy;
}

// This application owns this database. dataDir must be a Cytisus workspace directory.
export function createStore(dataDir) {
  if (typeof dataDir !== 'string' || !dataDir) throw new Error('dataDir 是必需的本地数据目录。');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  if (lstatSync(dataDir).isSymbolicLink()) throw new Error('数据目录不能是符号链接。');
  const directory = realpathSync(dataDir);
  const path = join(directory, 'studio.sqlite');
  try { if (lstatSync(path).isSymbolicLink()) throw new Error('数据库文件不能是符号链接。'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS app_state (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS document_content (id TEXT PRIMARY KEY, text TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS document_original (sha256 TEXT PRIMARY KEY, bytes BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS undo_history (sequence INTEGER PRIMARY KEY AUTOINCREMENT, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS audit (sequence INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT, revision INTEGER NOT NULL, actor TEXT NOT NULL, channel TEXT NOT NULL, action TEXT NOT NULL, request_id TEXT, created_at TEXT NOT NULL, summary TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS requests (channel TEXT NOT NULL, request_id TEXT NOT NULL, project_id TEXT, fingerprint TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY(channel, request_id));`);
  // There is no reliable way to attribute older workspace-wide rows to a project.
  if (!db.prepare('PRAGMA table_info(audit)').all().some(column => column.name === 'project_id')) db.exec('ALTER TABLE audit ADD COLUMN project_id TEXT');
  if (!db.prepare('PRAGMA table_info(requests)').all().some(column => column.name === 'project_id')) db.exec('ALTER TABLE requests ADD COLUMN project_id TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS audit_project_sequence ON audit(project_id, sequence)');
  const load = () => { const row = db.prepare('SELECT value FROM app_state WHERE id=1').get(); return row ? JSON.parse(row.value) : null; };
  function rollbackWrite(error) {
    // SQLite can end the transaction itself on SQLITE_FULL.
    if (db.isTransaction) db.exec('ROLLBACK');
    if (error.code === 'ERR_SQLITE_ERROR' && error.errcode === 13) {
      throw Object.assign(new Error('本机存储空间不足，改动未保存。请腾出空间后重试。', { cause: error }), { code: 'WORKSPACE_STORAGE_FULL', status: 507 });
    }
    throw error;
  }
  return {
    directory,
    load,
    getText(id, sha256) {
      // Content versions survive project replacement and undo. Legacy id-only
      // rows are still readable; new rows are addressed by immutable text hash.
      return (sha256 && db.prepare('SELECT text FROM document_content WHERE id=?').get(`${id}:${sha256}`)?.text) ?? db.prepare('SELECT text FROM document_content WHERE id=?').get(id)?.text;
    },
    getOriginal(sha256) {
      validateOriginalHash(sha256);
      const row = db.prepare('SELECT bytes FROM document_original WHERE sha256=?').get(sha256);
      return row ? checkedOriginal(row.bytes, sha256) : undefined;
    },
    // The state, immutable source content, undo entry and audit record commit together.
    commit(state, { previous, contents = [], event, undo = false, request, deletedRunId } = {}) {
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const { id, text, sha256, originalBytes, originalSha256 } of contents) {
          if (originalBytes !== undefined) {
            const original = checkedOriginal(originalBytes, originalSha256);
            const existingOriginal = db.prepare('SELECT bytes FROM document_original WHERE sha256=?').get(originalSha256);
            if (existingOriginal) {
              const immutableOriginal = checkedOriginal(existingOriginal.bytes, originalSha256);
              if (!immutableOriginal.equals(original)) throw originalError('ORIGINAL_INTEGRITY_FAILURE', '原件内容标识冲突。');
            } else db.prepare('INSERT INTO document_original(sha256,bytes) VALUES(?,?)').run(originalSha256, original);
          }
          const key = sha256 ? `${id}:${sha256}` : id;
          const existing = db.prepare('SELECT text FROM document_content WHERE id=?').get(key);
          if (existing && existing.text !== text) throw new Error('不可变正文的内容标识冲突。');
          if (!existing) db.prepare('INSERT INTO document_content(id,text) VALUES(?,?)').run(key, text);
        }
        if (undo) db.exec('DELETE FROM undo_history WHERE sequence=(SELECT MAX(sequence) FROM undo_history)');
        else if (previous) {
          db.prepare('INSERT INTO undo_history(value) VALUES(?)').run(JSON.stringify({ state: previous, action: event?.action ?? null }));
          db.exec('DELETE FROM undo_history WHERE sequence NOT IN (SELECT sequence FROM undo_history ORDER BY sequence DESC LIMIT 50)');
        }
        if (deletedRunId) {
          const update=db.prepare('UPDATE undo_history SET value=? WHERE sequence=?');
          for (const row of db.prepare('SELECT sequence,value FROM undo_history').all()) {
            const entry=JSON.parse(row.value), snapshot=entry.state??entry;
            if (snapshot.project.id!==state.project.id||!snapshot.memos?.some(memo=>memo.id===deletedRunId)) continue;
            snapshot.memos=snapshot.memos.filter(memo=>memo.id!==deletedRunId);
            if (snapshot.researchLayers) snapshot.researchLayers=snapshot.researchLayers.filter(layer=>layer.runId!==deletedRunId);
            update.run(JSON.stringify(entry),row.sequence);
          }
        }
        db.prepare('INSERT INTO app_state(id,value) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(JSON.stringify(state));
        if (event) db.prepare('INSERT INTO audit(project_id,revision,actor,channel,action,request_id,created_at,summary) VALUES(?,?,?,?,?,?,?,?)').run(state.project.id, state.project.revision, event.actor, event.channel, event.action, event.requestId ?? null, event.createdAt, event.summary);
        if (request) db.prepare('INSERT INTO requests(channel,request_id,project_id,fingerprint,result) VALUES(?,?,?,?,?)').run(request.channel, request.requestId, state.project.id, request.fingerprint, JSON.stringify(request.result));
        db.exec('COMMIT');
      } catch (error) { rollbackWrite(error); }
    },
    peekUndo() {
      const row = db.prepare('SELECT value FROM undo_history ORDER BY sequence DESC LIMIT 1').get();
      if (!row) return null;
      const value = JSON.parse(row.value);
      return value.state ? value : { state: value, action: null };
    },
    getRequest(channel, requestId, projectId) {
      // Read old request IDs to avoid replaying saved actions after upgrade.
      const lookup = db.prepare('SELECT project_id,fingerprint,result FROM requests WHERE channel=? AND request_id=?');
      const legacy = channel === 'agent' ? 'mcp' : channel === 'agent-approved' ? 'mcp-approved' : null;
      const row = lookup.get(channel, requestId) ?? (legacy && lookup.get(legacy, requestId));
      if (!row) return null;
      if (row.result === '{"__sessionClosed":true}') throw Object.assign(new Error('该请求属于已经关闭的工作台，请读取当前项目后使用新的请求 ID。'), {code:'SESSION_EXPIRED',status:409});
      if (row.project_id !== projectId) throw Object.assign(new Error('该请求无法归属到当前项目，请核对工作台并使用新的请求 ID。'), {code:'REQUEST_PROJECT_CHANGED',status:409});
      return { fingerprint: row.fingerprint, result: JSON.parse(row.result) };
    },
    resetSession(state) {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('UPDATE app_state SET value=? WHERE id=1').run(JSON.stringify(state));
        db.exec("DELETE FROM document_content; DELETE FROM document_original; DELETE FROM undo_history; DELETE FROM audit; UPDATE requests SET result = '{\"__sessionClosed\":true}';");
        db.exec('COMMIT');
      } catch(error) { rollbackWrite(error); }
    },
    getAudit(projectId) { return db.prepare('SELECT revision,actor,channel,action,request_id AS requestId,created_at AS createdAt,summary FROM audit WHERE project_id=? ORDER BY sequence').all(projectId); },
    close() { db.close(); },
  };
}
