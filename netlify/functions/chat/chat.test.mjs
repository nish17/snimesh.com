import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import handler, { buildSystemPrompt, config } from './chat.mjs';

const readKnowledge = (name) =>
  JSON.parse(readFileSync(new URL(`../../../knowledge/${name}`, import.meta.url), 'utf-8'));

const facts = readKnowledge('facts.json');
const recruiterQuestions = readKnowledge('recruiter-questions.json');

const ALLOWED_ORIGIN = 'https://www.snimesh.com';

function makeRequest(message, { origin = ALLOWED_ORIGIN, method = 'POST', rawBody } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (origin) headers.Origin = origin;
  return new Request('http://localhost/api/chat', {
    method,
    headers,
    body: rawBody !== undefined ? rawBody : JSON.stringify({ message }),
  });
}

function groqSuccessResponse(content) {
  return new Response(
    JSON.stringify({ choices: [{ message: { content } }] }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

let originalFetch;
let originalGroqKey;
let originalOpenRouterKey;
let originalConsoleLog;
let loggedLines;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  originalGroqKey = process.env.GROQ_API_KEY;
  originalOpenRouterKey = process.env.OPENROUTER_API_KEY;
  process.env.GROQ_API_KEY = 'test-groq-key';
  process.env.OPENROUTER_API_KEY = 'test-openrouter-key';

  originalConsoleLog = console.log;
  loggedLines = [];
  console.log = (line) => loggedLines.push(line);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  process.env.GROQ_API_KEY = originalGroqKey;
  process.env.OPENROUTER_API_KEY = originalOpenRouterKey;
  console.log = originalConsoleLog;
});

// --- Prompt ---

test('buildSystemPrompt embeds fact text and grounding/third-person instructions', () => {
  const prompt = buildSystemPrompt([{ id: 'x', text: 'Nimesh built X.' }]);
  assert.match(prompt, /third person/i);
  assert.match(prompt, /Nimesh built X\./);
});

// --- Recruiter question set (knowledge/recruiter-questions.json) ---

for (const { question, facts: expected } of recruiterQuestions.answerable) {
  test(`"${question}" reaches the model with the facts that answer it`, async () => {
    let messages;
    globalThis.fetch = async (url, options) => {
      messages = JSON.parse(options.body).messages;
      return groqSuccessResponse('An answer.');
    };

    const res = await handler(makeRequest(question));
    const data = await res.json();

    assert.equal(data.grounded, true);
    assert.equal(data.reply, 'An answer.');
    assert.ok(messages, 'expected the question to reach the model');
    assert.equal(messages[1].content, question);

    for (const [id, phrase] of Object.entries(expected)) {
      const fact = facts.find((entry) => entry.id === id);
      assert.ok(fact, `no fact with id ${id}`);
      assert.ok(fact.text.includes(phrase), `fact ${id} no longer mentions "${phrase}"`);
      assert.ok(messages[0].content.includes(fact.text), `fact ${id} is missing from the prompt`);
    }
  });
}

for (const question of recruiterQuestions.notCovered) {
  test(`"${question}" returns the standard refusal when the model says it is not covered`, async () => {
    globalThis.fetch = async () => groqSuccessResponse('NO_INFO');

    const res = await handler(makeRequest(question));
    const data = await res.json();

    assert.equal(res.status, 200);
    assert.equal(data.grounded, false);
    assert.match(data.reply, /don't have that info/i);
    assert.doesNotMatch(data.reply, /NO_INFO/);
  });
}

test('the prompt tells the model how to decline uncovered questions and not to present past roles as current', () => {
  const prompt = buildSystemPrompt(facts);
  assert.match(prompt, /reply with exactly NO_INFO/);
  assert.match(prompt, /never describe a role that has an end date as his current job/i);
});

// --- Integration tests for the handler ---

test('happy path: a question returns a grounded reply from Groq', async () => {
  let capturedRequest;
  globalThis.fetch = async (url, options) => {
    capturedRequest = { url, body: JSON.parse(options.body) };
    return groqSuccessResponse('He built the PDPU Scheduler using Google Assistant.');
  };

  const req = makeRequest('Tell me about the PDPU Scheduler project and Google Assistant.');
  const res = await handler(req);
  const data = await res.json();

  assert.equal(res.status, 200);
  assert.equal(data.grounded, true);
  assert.equal(data.reply, 'He built the PDPU Scheduler using Google Assistant.');
  assert.equal(capturedRequest.url, 'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(capturedRequest.body.model, 'qwen/qwen3.8-27b');
  assert.match(capturedRequest.body.messages[0].content, /third person/i);
});

test('edge case: empty message returns 400 with no provider call', async () => {
  let fetchCalled = false;
  globalThis.fetch = async () => {
    fetchCalled = true;
  };

  const req = makeRequest('   ');
  const res = await handler(req);

  assert.equal(res.status, 400);
  assert.equal(fetchCalled, false);
});

test('edge case: a message exceeding the length limit returns 400 with no provider call', async () => {
  let fetchCalled = false;
  globalThis.fetch = async () => {
    fetchCalled = true;
  };

  const req = makeRequest('a'.repeat(1001));
  const res = await handler(req);

  assert.equal(res.status, 400);
  assert.equal(fetchCalled, false);
});

test('error path: Groq failure falls back to OpenRouter with the same request shape', async () => {
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, model: JSON.parse(options.body).model });
    if (url.includes('groq.com')) {
      return new Response('server error', { status: 500 });
    }
    return groqSuccessResponse('Fallback reply from OpenRouter.');
  };

  const req = makeRequest('Tell me about the PDPU Scheduler project and Google Assistant.');
  const res = await handler(req);
  const data = await res.json();

  assert.equal(res.status, 200);
  assert.equal(data.grounded, true);
  assert.equal(data.reply, 'Fallback reply from OpenRouter.');
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /groq\.com/);
  assert.equal(calls[0].model, 'qwen/qwen3.8-27b');
  assert.match(calls[1].url, /openrouter\.ai/);
  assert.equal(calls[1].model, 'google/gemma-4-31b-it:free');
});

test('error path: both providers failing returns a provider error, not a knowledge refusal', async () => {
  globalThis.fetch = async () => new Response('server error', { status: 500 });

  const req = makeRequest('Tell me about the PDPU Scheduler project and Google Assistant.');
  const res = await handler(req);
  const data = await res.json();

  assert.equal(res.status, 200);
  assert.equal(data.grounded, true);
  assert.equal(data.error, 'provider');
  assert.match(data.reply, /trouble answering/i);
  assert.doesNotMatch(data.reply, /don't have that info/i);

  assert.equal(loggedLines.length, 1);
  const entry = JSON.parse(loggedLines[0]);
  assert.equal(entry.grounded, true);
  assert.equal(entry.providerError, true);
});

test('error path: a request with a mismatched Origin header is rejected before any provider call', async () => {
  let fetchCalled = false;
  globalThis.fetch = async () => {
    fetchCalled = true;
  };

  const req = makeRequest('Tell me about the PDPU Scheduler project.', { origin: 'https://evil.example.com' });
  const res = await handler(req);

  assert.equal(res.status, 403);
  assert.equal(fetchCalled, false);
});

// --- Unit 3: observability and abuse protection ---

test('a successful request emits exactly one log line containing the question text and grounded: true', async () => {
  globalThis.fetch = async () => groqSuccessResponse('He built the PDPU Scheduler using Google Assistant.');

  const message = 'Tell me about the PDPU Scheduler project and Google Assistant.';
  const req = makeRequest(message);
  await handler(req);

  assert.equal(loggedLines.length, 1);
  const entry = JSON.parse(loggedLines[0]);
  assert.equal(entry.question, message);
  assert.equal(entry.grounded, true);
  assert.ok(entry.timestamp);
});

test('a refused (ungrounded) request emits a log line with grounded: false', async () => {
  globalThis.fetch = async () => groqSuccessResponse('NO_INFO');

  const message = 'Can you recommend a good pizza restaurant nearby?';
  const req = makeRequest(message);
  await handler(req);

  assert.equal(loggedLines.length, 1);
  const entry = JSON.parse(loggedLines[0]);
  assert.equal(entry.question, message);
  assert.equal(entry.grounded, false);
});

test('the exported config.rateLimit object is present and valid', () => {
  assert.ok(config.rateLimit);
  assert.equal(typeof config.rateLimit.windowLimit, 'number');
  assert.ok(config.rateLimit.windowSize <= 180);
  assert.ok(config.rateLimit.aggregateBy.includes('ip'));
});
