'use strict';

// Continue or stop: once a session is big, Jev judges whether the message that
// just arrived carries on the session's work (the context earns its cost) or
// starts something unrelated (every reply re-reads the whole context for
// nothing). One line out, or nothing: low confidence, a missing key, a timeout
// or any error all say nothing rather than guess.
//
// Privacy: this sends the user's own recent prompts to Jev (TypeSafe). The
// owner opted in on 2026-12-04. Off with USAGE_LIMITS_CONTINUE_GUARD=0.

const fs = require('fs');
const os = require('os');
const path = require('path');

const MIN_CONTEXT = 150000; // tokens re-read on every reply
const MIN_COST = 5; // dollars spent in the session so far
const CONFIDENT = 0.8;
const TIMEOUT_MS = 3000; // the hook's own timeout is 10 s
const MODEL = 'jev-1.13.0'; // pinned: the confidence floor is tuned per version
const ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
const SHORT_REPLY = 15; // "yes", "go", "done?" always carry on
const TAIL_BYTES = 512 * 1024;

function apiKey(env) {
  if (env.JEV_API_KEY) return env.JEV_API_KEY;
  try {
    const text = fs.readFileSync(path.join(os.homedir(), '.jev-router.env'), 'utf8');
    const m = text.match(/^JEV_API_KEY=(.+)$/m);
    return m ? m[1].trim().replace(/^["']|["']$/g, '') : null;
  } catch (err) {
    return null;
  }
}

function promptText(entry) {
  if (!entry || entry.type !== 'user' || !entry.message || entry.isMeta) return null;
  const c = entry.message.content;
  const text =
    typeof c === 'string'
      ? c
      : Array.isArray(c) && !c.some((p) => p && p.type === 'tool_result')
        ? c.filter((p) => p && p.type === 'text').map((p) => p.text).join(' ')
        : '';
  const clean = text.trim();
  // Command wrappers, hook output and other harness text start with a tag.
  if (!clean || clean.startsWith('<')) return null;
  return clean.slice(0, 300);
}

// The session's first prompt (what it set out to do) and its last few.
function recentPrompts(transcriptPath, newPrompt) {
  if (!transcriptPath) return [];
  let fd;
  try {
    fd = fs.openSync(transcriptPath, 'r');
    const size = fs.fstatSync(fd).size;
    const head = Buffer.alloc(Math.min(size, 64 * 1024));
    fs.readSync(fd, head, 0, head.length, 0);
    const tailLen = Math.min(size, TAIL_BYTES);
    const tail = Buffer.alloc(tailLen);
    fs.readSync(fd, tail, 0, tailLen, size - tailLen);
    const parse = (buf) =>
      buf
        .toString('utf8')
        .split('\n')
        .map((line) => {
          try {
            return promptText(JSON.parse(line));
          } catch (err) {
            return null;
          }
        })
        .filter(Boolean);
    const fresh = (newPrompt || '').trim().slice(0, 300);
    const first = parse(head)[0];
    const last = parse(tail).filter((p) => p !== fresh).slice(-4);
    return first && !last.includes(first) ? [first, ...last] : last;
  } catch (err) {
    return [];
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

async function askJev(key, earlier, prompt, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(ENDPOINT, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        state: { earlier_messages: earlier, new_message: prompt.slice(0, 1000) },
        questions: {
          fit: {
            type: 'choice',
            instructions:
              'A coding session has these earlier user messages. Does the new message carry on that same work, ' +
              'or start unrelated work that needs nothing from the earlier conversation?',
            criteria: {
              continue: 'The new message carries on, follows up on, or asks about the same work as the earlier messages.',
              stop: 'The new message starts unrelated work that needs nothing from the earlier messages.',
            },
          },
        },
      }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const body = await res.json();
    const a = body && body.answers && body.answers.fit;
    if (!a || (a.choice !== 'continue' && a.choice !== 'stop')) return null;
    if (typeof a.confidence !== 'number' || a.confidence < CONFIDENT) return null;
    return a.choice;
  } catch (err) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// opts: { prompt, transcriptPath, context, cost, lastReplyCost, env, fetch, key }
async function verdict(opts) {
  const env = opts.env || process.env;
  if (env.USAGE_LIMITS_CONTINUE_GUARD === '0') return null;
  const prompt = typeof opts.prompt === 'string' ? opts.prompt.trim() : '';
  if (!prompt) return null;
  const big =
    (Number.isFinite(opts.context) && opts.context >= MIN_CONTEXT) ||
    (Number.isFinite(opts.cost) && opts.cost >= MIN_COST);
  if (!big) return null;
  if (prompt.length <= SHORT_REPLY) return 'Continue-or-stop check (Jev): continue, same work.';
  const key = opts.key !== undefined ? opts.key : apiKey(env);
  if (!key) return null;
  const earlier = recentPrompts(opts.transcriptPath, prompt);
  if (!earlier.length) return null;
  const choice = await askJev(key, earlier, prompt, opts.fetch || globalThis.fetch);
  if (choice === 'continue') return 'Continue-or-stop check (Jev): continue, same work.';
  if (choice === 'stop') {
    const cost = Number.isFinite(opts.lastReplyCost) ? ' (last reply $' + opts.lastReplyCost.toFixed(2) + ')' : '';
    return (
      'Continue-or-stop check (Jev): stop. This message looks unrelated to the session\'s work, and every reply ' +
      're-reads the whole context' + cost + '. Tell the user in one line that a fresh session would do it cheaper, ' +
      'then answer as normal.'
    );
  }
  return null;
}

module.exports = { verdict, recentPrompts, promptText, MIN_CONTEXT, MIN_COST, CONFIDENT };
