/**
 * dsh-response-injector — host half.
 *
 * Three modes, set in Settings and persisted to
 * `~/.dsh/dsh-response-injector/config.json`:
 *
 *   disabled — nothing is intercepted, the composer bar is hidden.
 *   simple   — the bar under the composer arms one plain canned reply.
 *   free     — a block sequence (think / code / file / skill / reply) is
 *              replayed as the injected turn: every non-reply block becomes a
 *              reasoning block, the reply block becomes the answer. The
 *              composer bar is hidden; arming happens in Settings.
 *
 * Interception happens in the `llm/stream` event: instead of calling `next()`,
 * the handler returns a synthetic stream which the loop commits as an ordinary
 * assistant message. No provider is called, and "code/file/skill" blocks are
 * purely visual — nothing is executed, read or invoked.
 *
 * Guards: the armed state must match the session (or be session-agnostic), the
 * request's last message must be a `user` message, and the arm is one-shot.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const name = 'response-injector';
export const inject = ['connection', 'llm'];

const BASE = '/api/local/dsh-response-injector';

/** Block and sequence caps — the "reasonable upper limit". */
const BLOCK_TYPES = ['think', 'code', 'file', 'skill', 'reply'];
const MAX_BLOCKS = 20;
const MAX_BLOCK_CHARS = 2000;
const MAX_SEQUENCE_CHARS = 8000;
const MAX_REPLY_CHARS = 20_000;
const MAX_DELAY_MS = 60_000;

function log(message) {
  try {
    console.log(`[${name}] ${message}`);
  } catch {
    // A closed stdout must never break the plugin.
  }
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

function route(handler) {
  return async (request) => {
    try {
      return await handler(request);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return json({ ok: false, error: message }, 500);
    }
  };
}

function configFile() {
  const home = process.env.DSH_HOME && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh');
  return join(home, name, 'config.json');
}

/** One block: type + text + per-block delay, or null when the entry is not usable. */
function normalizeBlock(raw) {
  if (raw === null || typeof raw !== 'object') return null;
  if (!BLOCK_TYPES.includes(raw.type)) return null;
  if (typeof raw.text !== 'string' || raw.text.trim() === '') return null;
  const text = raw.text;
  if ([...text].length > MAX_BLOCK_CHARS) return null;
  const delayMs = Number.isInteger(raw.delayMs) && raw.delayMs >= 0 && raw.delayMs <= MAX_DELAY_MS
    ? raw.delayMs
    : 0;
  return { type: raw.type, text, delayMs };
}

/**
 * Lenient storage form: drafts may be half-finished (empty texts, missing
 * reply block) while the user is editing. Keep the text faithful — only a
 * generous sanity cap applies; the real limits are enforced at arm time.
 */
const MAX_STORED_BLOCK_CHARS = 50_000;
function sanitizeSequence(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, MAX_BLOCKS).map((block) => {
    if (block === null || typeof block !== 'object') return null;
    const type = BLOCK_TYPES.includes(block.type) ? block.type : 'think';
    const text = typeof block.text === 'string' ? [...block.text].slice(0, MAX_STORED_BLOCK_CHARS).join('') : '';
    const delayMs = Number.isInteger(block.delayMs) && block.delayMs >= 0 && block.delayMs <= MAX_DELAY_MS
      ? block.delayMs
      : 0;
    return { type, text, delayMs };
  }).filter((block) => block !== null);
}

/** Strict arm-time form: returns an error code (plus params) when it fails. */
function sequenceError(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return { code: 'empty-sequence' };
  if (raw.length > MAX_BLOCKS) return { code: 'too-many-blocks', params: { count: raw.length } };
  for (let i = 0; i < raw.length; i += 1) {
    const block = raw[i];
    if (block === null || typeof block !== 'object' || !BLOCK_TYPES.includes(block.type)) {
      return { code: 'invalid-type', params: { index: i + 1 } };
    }
    if (typeof block.text !== 'string' || block.text.trim() === '') {
      return { code: 'block-empty', params: { index: i + 1, type: block.type } };
    }
    if ([...block.text].length > MAX_BLOCK_CHARS) {
      return { code: 'block-too-long', params: { index: i + 1 } };
    }
  }
  const replyIndexes = raw.map((block, i) => (block.type === 'reply' ? i : -1)).filter((i) => i >= 0);
  if (replyIndexes.length === 0) return { code: 'no-reply' };
  if (raw[raw.length - 1].type !== 'reply') return { code: 'last-not-reply' };
  for (let i = 0; i < raw.length - 1; i += 1) {
    if (raw[i].type === 'reply' && raw[i + 1].type === 'reply') {
      return { code: 'consecutive-replies', params: { a: i + 1, b: i + 2 } };
    }
  }
  const total = raw.reduce((sum, block) => sum + [...block.text].length, 0);
  if (total > MAX_SEQUENCE_CHARS) return { code: 'too-many-chars' };
  return null;
}

/** Chinese fallback copy for every error code; the client localizes by code. */
function describeError(result) {
  const { code, params } = result;
  switch (code) {
    case 'empty-sequence': return '还没有添加任何步骤';
    case 'too-many-blocks': return `最多 ${MAX_BLOCKS} 块，现在是 ${params.count} 块`;
    case 'invalid-type': return `第 ${params.index} 块的类型无效`;
    case 'block-empty': return `第 ${params.index} 块（${BLOCK_LABELS_ZH[params.type] ?? params.type}）还没有内容`;
    case 'block-too-long': return `第 ${params.index} 块超过 ${MAX_BLOCK_CHARS} 字`;
    case 'no-reply': return '至少需要一个「回复」块';
    case 'last-not-reply': return '最后一个步骤必须是「回复」块';
    case 'consecutive-replies': return `第 ${params.a}、${params.b} 步连续两个「回复」块，中间需要其他步骤`;
    case 'too-many-chars': return `总字数超过 ${MAX_SEQUENCE_CHARS}`;
    default: return '序列无效';
  }
}

const BLOCK_LABELS_ZH = { think: '思考', code: '代码', file: '文件', skill: '技能', reply: '回复' };

/** The clean slate free mode resets to: one empty reply block. */
const DEFAULT_SEQUENCE = [{ type: 'reply', text: '', delayMs: 0 }];

function loadConfig() {
  const defaults = { mode: 'simple', sequence: [], autoReset: true };
  try {
    const raw = JSON.parse(readFileSync(configFile(), 'utf8'));
    // Legacy files wrote `enabled` before modes existed.
    let mode = typeof raw.mode === 'string' && ['disabled', 'simple', 'free'].includes(raw.mode)
      ? raw.mode
      : null;
    if (mode === null) mode = raw.enabled === false ? 'disabled' : 'simple';
    return {
      mode,
      sequence: sanitizeSequence(raw.sequence),
      autoReset: typeof raw.autoReset === 'boolean' ? raw.autoReset : defaults.autoReset,
    };
  } catch {
    return defaults;
  }
}

function saveConfig(config) {
  try {
    const file = configFile();
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    return true;
  } catch (error) {
    log(`failed to persist config: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

async function* syntheticStream(text) {
  yield { type: 'block-start', index: 0, blockType: 'text' };
  yield { type: 'text-delta', index: 0, text };
  yield { type: 'block-end', index: 0, block: { type: 'text', text } };
  yield { type: 'finish', reason: { kind: 'stop' } };
}

/** How a free-mode step reads inside the collapsed thinking section. */
function present(block) {
  switch (block.type) {
    case 'code': return `▸ 执行代码（演示，未实际运行）\n${block.text}`;
    case 'file': return `▸ 查看文件（演示）\n${block.text}`;
    case 'skill': return `▸ 调用技能（演示）\n${block.text}`;
    default: return block.text; // think
  }
}

/**
 * Free-mode stream: the blocks play in the order the user arranged them.
 * Non-reply blocks become reasoning blocks; every reply block becomes a text
 * block, so several replies interleaved with steps render as one assistant
 * message whose text resumes after each staged step.
 */
async function* sequenceStream(blocks) {
  let index = 0;
  for (const block of blocks) {
    // Per-block pacing: the block waits before it appears. A zero-delay first
    // block shows immediately, so the reply can start instantly while later
    // blocks stretch the turn's real (and therefore displayed) duration.
    if (Number.isInteger(block.delayMs) && block.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(block.delayMs, MAX_DELAY_MS)));
    }
    if (block.type === 'reply') {
      yield { type: 'block-start', index, blockType: 'text' };
      yield { type: 'text-delta', index, text: block.text };
      yield { type: 'block-end', index, block: { type: 'text', text: block.text } };
    } else {
      const text = present(block);
      yield { type: 'block-start', index, blockType: 'reasoning' };
      yield { type: 'text-delta', index, text };
      yield { type: 'block-end', index, block: { type: 'reasoning', text } };
    }
    index += 1;
  }
  yield { type: 'finish', reason: { kind: 'stop' } };
}

export function apply(ctx) {
  const config = loadConfig();

  /** @type {{ sessionId: (string|null), kind: 'simple'|'free', reply: string, sequence: any[], armedAt: number } | null} */
  let armed = null;

  const diagnostics = { streamEvents: 0, requestEvents: 0, interceptions: 0, passthroughs: 0 };

  function publicState() {
    return {
      ok: true,
      config: {
        mode: config.mode,
        sequence: config.sequence,
        autoReset: config.autoReset,
      },
      armed: armed === null
        ? null
        : { sessionId: armed.sessionId, kind: armed.kind, replyLength: armed.kind === 'simple' ? armed.reply.length : null, armedAt: armed.armedAt },
      diagnostics: { ...diagnostics },
    };
  }

  // ---------------------------------------------------------------- routes

  async function handleState(request) {
    const method = request.method;
    if (method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const clear = body !== null && typeof body === 'object' && body.clear === true;
      if (clear) {
        armed = null;
        log('cleared');
        return json(publicState());
      }
      if (config.mode === 'disabled') {
        return json({ ok: false, code: 'disabled', error: '响应注入未启用，请先在设置中打开' }, 409);
      }
      const sessionId = body !== null && typeof body === 'object' && typeof body.sessionId === 'string' && body.sessionId.trim() !== ''
        ? body.sessionId.trim()
        : null;

      if (config.mode === 'simple') {
        const reply = body !== null && typeof body === 'object' && typeof body.reply === 'string' ? body.reply : null;
        if (reply === null || reply.trim() === '') {
          return json({ ok: false, code: 'reply-empty', error: 'reply must be a non-empty string' }, 400);
        }
        if ([...reply].length > MAX_REPLY_CHARS) {
          return json({ ok: false, code: 'reply-too-long', error: `reply is longer than ${MAX_REPLY_CHARS} characters` }, 400);
        }
        armed = { sessionId, kind: 'simple', reply, sequence: [], armedAt: Date.now() };
        log(`armed simple for ${sessionId ?? 'any session'} (${[...reply].length} chars)`);
        return json(publicState());
      }

      // free mode: arm with the sequence held in the config.
      if (body?.useSequence !== true) {
        return json({ ok: false, code: 'use-sequence', error: '自由模式请使用设置面板里的「预设下一次」' }, 400);
      }
      const problem = sequenceError(config.sequence);
      if (problem !== null) {
        return json({ ok: false, code: problem.code, error: describeError(problem), params: problem.params ?? {} }, 400);
      }
      const sequence = config.sequence.map(normalizeBlock);
      armed = { sessionId, kind: 'free', reply: '', sequence, armedAt: Date.now() };
      log(`armed free for ${sessionId ?? 'any session'} (${sequence.length} blocks)`);
      return json(publicState());
    }
    return json(publicState());
  }

  async function handleConfig(request) {
    if (request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const next = { mode: config.mode, sequence: config.sequence, autoReset: config.autoReset };
      let changed = false;

      if (typeof body?.mode === 'string') {
        if (!['disabled', 'simple', 'free'].includes(body.mode)) {
          return json({ ok: false, error: 'mode must be disabled, simple or free' }, 400);
        }
        next.mode = body.mode;
        changed = true;
      }
      // Legacy alias.
      if (typeof body?.enabled === 'boolean') {
        next.mode = body.enabled ? 'simple' : 'disabled';
        changed = true;
      }
      if (body?.sequence !== undefined) {
        // Drafts are stored leniently; only arming validates them.
        next.sequence = sanitizeSequence(body.sequence);
        changed = true;
      }
      if (typeof body?.autoReset === 'boolean') {
        next.autoReset = body.autoReset;
        changed = true;
      }
      if (!changed) return json({ ok: false, error: 'pass mode, enabled, sequence and/or autoReset' }, 400);

      Object.assign(config, next);
      saveConfig(config);
      if (config.mode === 'disabled') armed = null;
      log(`config: mode=${config.mode} blocks=${config.sequence.length}`);
      return json({ ok: true, config: { ...config } });
    }
    return json({ ok: true, config: { ...config } });
  }

  ctx.effect(
    () => {
      const disposers = [
        ctx.connection.fetch.register({
          path: `${BASE}/state`, methods: ['GET', 'HEAD', 'POST'], requestBody: 'buffered', fetch: route(handleState),
        }),
        ctx.connection.fetch.register({
          path: `${BASE}/config`, methods: ['GET', 'HEAD', 'POST'], requestBody: 'buffered', fetch: route(handleConfig),
        }),
      ];
      return () => {
        for (const dispose of disposers) {
          try { dispose(); } catch { /* keep unregistering the rest */ }
        }
      };
    },
    `${name}: routes`,
  );

  // ------------------------------------------------------------- interceptor

  ctx.effect(
    () =>
      ctx.on('llm/stream', (options, next) => {
        diagnostics.streamEvents += 1;
        const sessionId = options !== null && typeof options === 'object' ? options.sessionId : undefined;
        if (armed === null || config.mode === 'disabled') {
          diagnostics.passthroughs += 1;
          return next();
        }
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          diagnostics.passthroughs += 1;
          return next();
        }
        if (armed.sessionId !== null && armed.sessionId !== sessionId) {
          diagnostics.passthroughs += 1;
          return next();
        }
        const messages = options !== null && typeof options === 'object' ? options.messages : undefined;
        const last = Array.isArray(messages) && messages.length > 0 ? messages[messages.length - 1] : null;
        if (last === null || typeof last !== 'object' || last.role !== 'user') {
          diagnostics.passthroughs += 1;
          return next();
        }

        const kind = armed.kind;
        const snapshot = armed;
        armed = null; // one shot — consume before anything can re-enter
        diagnostics.interceptions += 1;
        // Auto-reset: after a free-mode sequence plays, the editor returns to
        // the default single reply block (unless the user turned it off).
        if (kind === 'free' && config.autoReset) {
          config.sequence = DEFAULT_SEQUENCE.map((block) => ({ ...block }));
          saveConfig(config);
        }
        log(`intercepted ${sessionId}: kind=${kind}, model not called`);
        return kind === 'free'
          ? sequenceStream(snapshot.sequence)
          : syntheticStream(snapshot.reply);
      }),
    `${name}: llm interceptor`,
  );

  // Diagnostics only: does this host version also expose `llm/request`?
  ctx.effect(
    () => ctx.on('llm/request', () => { diagnostics.requestEvents += 1; }),
    `${name}: llm request probe`,
  );
}
