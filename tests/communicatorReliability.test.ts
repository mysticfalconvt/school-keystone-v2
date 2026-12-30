// Tests for the Communicator reliability fixes found by running real questions
// against gemma-4-26b and mistral-5-nano (2026-12-30):
//
// - reasoning models ran out of max_tokens while thinking and never called the
//   tool, which was reported as "replied without calling the tool"
// - the character budget assumed 3 chars per token; the real figure for result
//   JSON was ~1.9, and an overflowing request failed the whole question
// - "Dan Griffith" (stored "Daniel Griffith") and "Ted Chitamber" (stored
//   "Ted Chitambar") matched nobody
// - the evaluator's questions for the user were executed as queries, and its
//   requests to "verify" correct data caused pointless refinements
// - the prompts told the model to count callback rows itself and to use first
//   names only
//
// As in queryPipeline.test.ts, what is covered is the machinery, not the
// model's judgement.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  inLlmStep,
  isEmptyBecauseOfLength,
  lmStudio,
  recordLlmCalls,
  type LlmCallRecord,
} from '../lib/communicator/lmStudio';
import {
  QueryGeneratorService,
  collectNames,
  describeQueryFields,
  evaluationSkipReason,
  hasEmptyStringFilter,
  isContextOverflowError,
  isEmptyResult,
  isQuestionForUser,
  isVerificationRequest,
  nameLiterals,
  relaxNameLiteral,
  rewriteNameLiterals,
  unmatchedNameLiterals,
  withoutMutationType,
} from '../lib/communicator/queryGenerator';
import type { ChatCompletionResponse } from '../lib/communicator/types';

delete process.env.LM_STUDIO_ENDPOINT;

function fakeGraphql(responses: any[] = []) {
  const calls: string[] = [];
  let next = 0;
  return {
    calls,
    async query({ query }: { query: string }) {
      calls.push(query);
      return responses[next++] ?? { data: {} };
    },
    async getSchema() {
      return 'type Query { users: [User] }\ntype User { id: ID name: String }';
    },
  };
}

function build(responses: any[] = []) {
  const graphql = fakeGraphql(responses);
  const service = new QueryGeneratorService(graphql as any);
  return { service, graphql, priv: service as any };
}

async function quietly<T>(fn: () => Promise<T>): Promise<T> {
  const { log, warn, error } = console;
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.log = log;
    console.warn = warn;
    console.error = error;
  }
}

/** Temporarily replace a method on the lmStudio singleton. */
async function withStub<K extends keyof typeof lmStudio, T>(
  key: K,
  impl: any,
  fn: () => Promise<T>,
): Promise<T> {
  const original = lmStudio[key];
  (lmStudio as any)[key] = impl;
  try {
    return await fn();
  } finally {
    (lmStudio as any)[key] = original;
  }
}

function reply(opts: {
  finish?: string;
  content?: string;
  toolName?: string;
  args?: any;
}): ChatCompletionResponse {
  return {
    id: 'x',
    object: 'chat.completion',
    created: 0,
    model: 'm',
    choices: [
      {
        index: 0,
        finish_reason: opts.finish ?? (opts.toolName ? 'tool_calls' : 'stop'),
        message: {
          role: 'assistant',
          content: opts.content ?? '',
          ...(opts.toolName && {
            tool_calls: [
              {
                id: 't',
                type: 'function' as const,
                function: {
                  name: opts.toolName,
                  arguments: JSON.stringify(opts.args ?? {}),
                },
              },
            ],
          }),
        },
      },
    ],
  };
}

const TOOL_REQUEST = {
  model: 'm',
  messages: [{ role: 'user' as const, content: 'q' }],
  tools: [{ type: 'function' as const, function: { name: 'f', description: '', parameters: {} } }],
  max_tokens: 1000,
};

describe('replies cut off by max_tokens', () => {
  test('a tool request that stopped at the limit with no tool call is empty', () => {
    assert.equal(isEmptyBecauseOfLength(reply({ finish: 'length' }), TOOL_REQUEST), true);
  });

  test('a tool call that did arrive is not empty, whatever the finish reason', () => {
    assert.equal(
      isEmptyBecauseOfLength(reply({ finish: 'length', toolName: 'f' }), TOOL_REQUEST),
      false,
    );
  });

  test('a cut-off text reply with content is still an answer', () => {
    const { tools, ...plain } = TOOL_REQUEST;
    assert.equal(isEmptyBecauseOfLength(reply({ finish: 'length', content: 'Most of it' }), plain), false);
    assert.equal(isEmptyBecauseOfLength(reply({ finish: 'length' }), plain), true);
  });

  test('a normal stop is never treated as cut off', () => {
    assert.equal(isEmptyBecauseOfLength(reply({ finish: 'stop' }), TOOL_REQUEST), false);
  });

  test('retries once with double the budget, then returns what it got', async () => {
    const seen: number[] = [];
    await withStub(
      'chatCompletion',
      async (req: any) => {
        seen.push(req.max_tokens);
        return seen.length === 1 ? reply({ finish: 'length' }) : reply({ toolName: 'f' });
      },
      async () => {
        const res = await quietly(() => lmStudio.chatCompletionWithTools(TOOL_REQUEST));
        assert.ok(res.choices[0].message.tool_calls?.length);
      },
    );
    assert.deepEqual(seen, [1000, 2000]);
  });

  test('does not retry a reply that was fine', async () => {
    let calls = 0;
    await withStub(
      'chatCompletion',
      async () => {
        calls++;
        return reply({ toolName: 'f' });
      },
      () => lmStudio.chatCompletionWithTools(TOOL_REQUEST),
    );
    assert.equal(calls, 1);
  });

  test('query generation says the budget ran out, not that the model refused', async () => {
    const { service } = build();
    service.identifyRelevantTypes = (async () => ({ types: ['User'], reasoning: '' })) as any;
    await withStub(
      'chatCompletionWithTools',
      async () => reply({ finish: 'length' }),
      async () => {
        await assert.rejects(
          quietly(() => service.generateQuery('who has the most cards', 'm')),
          /whole token budget without calling the tool/,
        );
      },
    );
  });

  test('every step asks for a budget with room to think', async () => {
    const { service, priv } = build();
    service.identifyRelevantTypes = (async () => ({ types: ['User'], reasoning: '' })) as any;
    let maxTokens = 0;
    await withStub(
      'chatCompletionWithTools',
      async (req: any) => {
        maxTokens = req.max_tokens;
        return reply({ toolName: 'generate_graphql_query', args: { query: 'query { users { name } }' } });
      },
      () => quietly(() => service.generateQuery('q', 'm')),
    );
    // 1000 was the old value; a reasoning model used 998 of it thinking.
    assert.ok(maxTokens >= 4000, `query budget ${maxTokens}`);
    assert.ok(priv.TOOL_STEP_MAX_TOKENS >= 2000);
    assert.ok(priv.MAX_TOKENS >= 4000);
  });
});

describe('empty string filters', () => {
  test('are recognised', () => {
    assert.equal(hasEmptyStringFilter('users(where: { name: { contains: "", mode: insensitive } })'), true);
    assert.equal(hasEmptyStringFilter('users(where: { name: { equals: "" } })'), true);
    assert.equal(hasEmptyStringFilter('users(where: { name: { contains: "Griffith" } })'), false);
  });

  test('send the query back to be rewritten instead of running it', async () => {
    const { service } = build();
    service.identifyRelevantTypes = (async () => ({ types: ['User'], reasoning: '' })) as any;
    const queries = [
      'query { users(where: { name: { contains: "", mode: insensitive } }) { name } }',
      'query { users(where: { name: { contains: "Griffith", mode: insensitive } }) { name } }',
    ];
    let call = 0;
    const result = await withStub(
      'chatCompletionWithTools',
      async () => reply({ toolName: 'generate_graphql_query', args: { query: queries[call++] } }),
      () => quietly(() => service.generateQuery('q', 'm')),
    );
    assert.equal(call, 2);
    assert.match(result.query, /Griffith/);
  });
});

describe('fitting results into the context', () => {
  const { priv } = build();

  test('the December callbacks payload no longer gets through at 32k', () => {
    // 53,126 chars of results produced a 38,584-token request against a
    // 32,768-token context. The budget must now stop well short of that.
    const chars = priv.calculateTruncationLimit(32768);
    assert.ok(chars < 53126, `${chars} chars allowed`);
    assert.ok(chars / 1.9 + 2700 + priv.MAX_TOKENS < 32768);
  });

  test('recognises the server wordings for an overflowing prompt', () => {
    assert.equal(
      isContextOverflowError(
        new Error(
          'LM Studio request failed: Bad Request. {"error":{"code":400,"message":"request (38584 tokens) exceeds the available context size (32768 tokens), try increasing it","type":"exceed_context_size_error"}}',
        ),
      ),
      true,
    );
    assert.equal(isContextOverflowError(new Error('n_keep: 66341 >= n_ctx: 48128')), true);
    assert.equal(isContextOverflowError(new Error('connection refused')), false);
  });

  test('an overflowing explanation is retried with half the data', async () => {
    const { service, priv: p } = build();
    const limits: number[] = [];
    service.explainResults = (async (_q: string, _qs: string, _d: any, _m: string, limit: number) => {
      limits.push(limit);
      if (limits.length === 1) {
        throw new Error('request (38584 tokens) exceeds the available context size (32768 tokens)');
      }
      return 'explained';
    }) as any;
    const text = await quietly(() =>
      p.explainWithinContext('q', 'query { a }', { rows: [1, 2, 3] }, 'm', 40000),
    );
    assert.equal(text, 'explained');
    assert.deepEqual(limits, [40000, 20000]);
  });

  test('other explanation errors still fail', async () => {
    const { service, priv: p } = build();
    service.explainResults = (async () => {
      throw new Error('connection refused');
    }) as any;
    await assert.rejects(
      quietly(() => p.explainWithinContext('q', 'query { a }', {}, 'm', 40000)),
      /connection refused/,
    );
  });

  test('gives up after the retry budget', async () => {
    const { service, priv: p } = build();
    let calls = 0;
    service.explainResults = (async () => {
      calls++;
      throw new Error('exceed_context_size_error');
    }) as any;
    await assert.rejects(quietly(() => p.explainWithinContext('q', 'query { a }', {}, 'm', 40000)));
    assert.equal(calls, 1 + p.MAX_CONTEXT_RETRIES);
  });
});

describe('name helpers', () => {
  const orQuery = `query { users(where: { OR: [
    { name: { contains: "Ted Chitambar", mode: insensitive } }
    { name: { contains: "Dan Griffith", mode: insensitive } }
  ] }) { id name } }`;

  test('finds the names a query searches for', () => {
    assert.deepEqual(nameLiterals(orQuery), ['Ted Chitambar', 'Dan Griffith']);
    assert.deepEqual(nameLiterals('query { users { name } }'), []);
  });

  test('collects names from nested results', () => {
    assert.deepEqual(
      collectNames({ a: [{ name: 'X', teacher: { name: 'Y' } }], b: null }),
      ['X', 'Y'],
    );
  });

  test('an empty result is empty; a zero count is an answer', () => {
    assert.equal(isEmptyResult({ users: [] }), true);
    assert.equal(isEmptyResult({ a: [], b: null }), true);
    assert.equal(isEmptyResult({ usersCount: 0 }), false);
    assert.equal(isEmptyResult({ users: [{ id: '1' }] }), false);
  });

  test('a name that matched only one of two people is reported for the other', () => {
    // The real Mistral query: Ted came back, Daniel did not.
    assert.deepEqual(
      unmatchedNameLiterals(orQuery, { users: [{ id: '1', name: 'Ted Chitambar' }] }),
      ['Dan Griffith'],
    );
  });

  test('rows without names are not second-guessed', () => {
    const q = 'query { callbacks(where: { student: { name: { contains: "John Smith" } } }) { title } }';
    assert.deepEqual(unmatchedNameLiterals(q, { callbacks: [{ title: 'Essay' }] }), []);
    assert.deepEqual(unmatchedNameLiterals(q, { callbacks: [] }), ['John Smith']);
  });

  test('loosens a name in two steps', () => {
    assert.equal(relaxNameLiteral('Dan Griffith', 1), 'Griffith');
    assert.equal(relaxNameLiteral('Griffith', 1), null);
    assert.equal(relaxNameLiteral('Ted Chitamber', 2), 'Chitam');
    assert.equal(relaxNameLiteral("Mr. Smith's", 1), 'Smith');
    assert.equal(relaxNameLiteral('Lee', 2), null, 'too short for a prefix to mean anything');
  });

  test('rewrites only the names it was asked to', () => {
    const out = rewriteNameLiterals(orQuery, new Map([['Dan Griffith', 'Griffith']]));
    assert.match(out, /contains: "Griffith"/);
    assert.match(out, /contains: "Ted Chitambar"/);
    assert.doesNotMatch(out, /Dan Griffith/);
  });
});

describe('the loop with the new safeguards', () => {
  const COMPLETE = { score: 9, isComplete: true };

  function harness(
    graphqlResponses: any[],
    query: string,
    evaluation: any = COMPLETE,
  ) {
    const { service, graphql } = build(graphqlResponses);
    let generates = 0;
    const explained: any[] = [];
    service.generateQuery = (async () => {
      generates++;
      return { query: generates === 1 ? query : `${query} # ${generates}`, reasoning: '', needsFollowup: false };
    }) as any;
    service.explainResults = (async (_q: string, _qs: string, data: any) => {
      explained.push(data);
      return 'explanation';
    }) as any;
    service.evaluateResponse = (async () => evaluation) as any;
    return { service, graphql, explained, generates: () => generates };
  }

  test('a nickname that matched nobody is retried by last name', async () => {
    const h = harness(
      [{ data: { users: [] } }, { data: { users: [{ id: '1', name: 'Daniel Griffith' }] } }],
      'query { users(where: { name: { contains: "Dan Griffith", mode: insensitive }, isStaff: { equals: true } }) { id name } }',
    );
    const result = await quietly(() => h.service.processQuery('cards for Dan Griffith', 'm'));

    assert.equal(h.graphql.calls.length, 2);
    assert.match(h.graphql.calls[1], /contains: "Griffith"/);
    assert.deepEqual(h.explained[0], { users: [{ id: '1', name: 'Daniel Griffith' }] });
    assert.match(result.query, /contains: "Griffith"/, 'the query that produced the answer is the one recorded');
    assert.equal(h.generates(), 1, 'no model call was spent on it');
  });

  test('a misspelled last name is retried by prefix', async () => {
    const h = harness(
      [
        { data: { users: [] } },
        { data: { users: [] } },
        { data: { users: [{ id: '2', name: 'Ted Chitambar' }] } },
      ],
      'query { users(where: { name: { contains: "Ted Chitamber", mode: insensitive } }) { id name } }',
    );
    await quietly(() => h.service.processQuery('cards for Ted Chitamber', 'm'));

    assert.match(h.graphql.calls[1], /contains: "Chitamber"/);
    assert.match(h.graphql.calls[2], /contains: "Chitam"/);
    assert.deepEqual(h.explained[0], { users: [{ id: '2', name: 'Ted Chitambar' }] });
  });

  test('when loosening finds nobody either, the original result stands', async () => {
    const h = harness(
      [{ data: { users: [] } }, { data: { users: [] } }, { data: { users: [] } }],
      'query { users(where: { name: { contains: "Nobody Atallhere" } }) { id name } }',
    );
    await quietly(() => h.service.processQuery('cards for Nobody Atallhere', 'm'));
    assert.deepEqual(h.explained[0], { users: [] });
  });

  test('an exact match is not touched', async () => {
    const h = harness(
      [{ data: { users: [{ id: '1', name: 'Daniel Griffith' }] } }],
      'query { users(where: { name: { contains: "Daniel Griffith" } }) { id name } }',
    );
    await quietly(() => h.service.processQuery('cards for Daniel Griffith', 'm'));
    assert.equal(h.graphql.calls.length, 1);
  });

  test('a question for the user ends the loop and is shown to them', async () => {
    const h = harness([{ data: { users: [] } }], 'query { usersCount }', {
      score: 2,
      isComplete: false,
      askUser: 'Did you mean Daniel Griffith?',
    });
    const result = await quietly(() => h.service.processQuery('cards for Dan', 'm'));
    assert.equal(h.generates(), 1);
    assert.match(result.explanation, /Did you mean Daniel Griffith\?/);
    assert.equal(result.evaluationScore, 2);
  });

  test('a follow-up addressed to the user is not run as a query', async () => {
    // The real one, from Gemma. Run as a query, it fetched all 587 users.
    const followup =
      'Could you please check if the names are spelled correctly, or specify if these individuals are students or staff members?';
    // Not a count query: those skip evaluation altogether.
    const h = harness([{ data: { users: [{ name: 'A' }, { name: 'B' }] } }], 'query { users { name } }', {
      score: 1,
      isComplete: false,
      suggestedFollowup: followup,
    });
    const result = await quietly(() => h.service.processQuery('compare two people', 'm'));
    assert.equal(h.generates(), 1);
    assert.match(result.explanation, /spelled correctly/);
  });

  test('a request to verify data already fetched keeps the answer', async () => {
    const h = harness(
      [{ data: { users: [{ name: 'A', teacherPbisCardsCount: 5 }] } }],
      'query { users { name teacherPbisCardsCount } }',
      {
        score: 1,
        isComplete: false,
        suggestedFollowup: 'Can you verify the data for James or provide the full list of teachers to ensure the counts are accurate?',
      },
    );
    const result = await quietly(() => h.service.processQuery('which teacher gave the most pbis cards', 'm'));
    assert.equal(h.generates(), 1, 'no refinement passes');
    assert.equal(result.explanation, 'explanation');
  });

  test('a real data follow-up still refines', async () => {
    let evaluations = 0;
    const h = harness(
      [{ data: { users: [{ name: 'A' }] } }, { data: { users: [{ name: 'A', n: 1 }] } }],
      'query { users { name } }',
    );
    h.service.evaluateResponse = (async () =>
      ++evaluations === 1
        ? { score: 3, isComplete: false, suggestedFollowup: 'Get callbackAssignedCount for each staff member' }
        : { score: 9, isComplete: true }) as any;
    await quietly(() => h.service.processQuery('who gave the most callbacks', 'm'));
    assert.equal(h.generates(), 2);
  });
});

describe('follow-up classification', () => {
  test('questions for the user', () => {
    assert.equal(isQuestionForUser('Could you please check if the names are spelled correctly?'), true);
    assert.equal(isQuestionForUser('Can you clarify which December you mean?'), true);
    assert.equal(isQuestionForUser('Did you mean Daniel Griffith?'), true);
    assert.equal(isQuestionForUser('Get callbackAssignedCount for each staff member for December'), false);
    assert.equal(isQuestionForUser('Search users by last name Griffith'), false);
  });

  test('requests to verify', () => {
    assert.equal(isVerificationRequest('Can you verify the data for James?'), true);
    assert.equal(
      isVerificationRequest('Can you provide the full list of teachers and their PBIS card counts to verify who has the most?'),
      true,
    );
    assert.equal(isVerificationRequest('Double-check the counts'), true);
    assert.equal(isVerificationRequest('Fetch open callbacks only, to make sure completed ones are excluded'), false);
    assert.equal(isVerificationRequest('Get callbackAssignedCount for each staff member'), false);
  });
});

describe('the evaluator', () => {
  test('passes a question for the user through as askUser', async () => {
    const { service } = build();
    const evaluation = await withStub(
      'chatCompletionWithTools',
      async () =>
        reply({
          toolName: 'evaluate_response',
          args: { score: 2, is_complete: false, ask_user: 'Did you mean Daniel Griffith?' },
        }),
      () => quietly(() => service.evaluateResponse('q', 'e', [{ users: [] }], 'm')),
    );
    assert.equal(evaluation.askUser, 'Did you mean Daniel Griffith?');
    assert.equal(evaluation.suggestedFollowup, undefined, 'no fallback follow-up is invented');
  });

  test('is told not to ask for verification', async () => {
    const { service } = build();
    let system = '';
    await withStub(
      'chatCompletionWithTools',
      async (req: any) => {
        system = req.messages[0].content;
        return reply({ toolName: 'evaluate_response', args: { score: 9, is_complete: true } });
      },
      () => quietly(() => service.evaluateResponse('q', 'e', [{ a: 1 }], 'm')),
    );
    assert.match(system, /Do NOT ask to verify/);
    assert.match(system, /ask_user/);
  });
});

describe('the prompts', () => {
  async function generationPrompt() {
    const { service } = build();
    service.identifyRelevantTypes = (async () => ({ types: ['User'], reasoning: '' })) as any;
    let system = '';
    await withStub(
      'chatCompletionWithTools',
      async (req: any) => {
        system = req.messages[0].content;
        return reply({ toolName: 'generate_graphql_query', args: { query: 'query { users { name } }' } });
      },
      () => quietly(() => service.generateQuery('q', 'm')),
    );
    return system;
  }

  test('generation counts callbacks with the live count, not by fetching rows', async () => {
    const system = await generationPrompt();
    assert.doesNotMatch(system, /query callbacks table with teacher filter and count results/);
    assert.match(system, /callbackAssignedCount\(where: \{ dateAssigned/);
    assert.match(system, /NO \*Count field can be used in orderBy/);
  });

  test('generation looks people up by last name', async () => {
    const system = await generationPrompt();
    assert.match(system, /LAST NAME ONLY/);
    assert.match(system, /Daniel Griffith/);
  });

  test('the explanation uses full names', async () => {
    const { service } = build();
    let system = '';
    await withStub(
      'complete',
      async (_m: string, _u: string, s: string) => {
        system = s;
        return 'x';
      },
      () => quietly(() => service.explainResults('q', 'query { a }', { a: 1 }, 'm', 100000)),
    );
    assert.doesNotMatch(system, /FIRST NAME ONLY/);
    assert.match(system, /FULL NAME/);
  });
});

// ---------------------------------------------------------------------------
// Second round (same day): whole schema when it fits, skip evaluation for
// database-counted answers, explain at a lower temperature, tell the explainer
// about loosened names, and record what each answer cost.
// ---------------------------------------------------------------------------

describe('whole schema instead of identify', () => {
  function captureGeneration(service: QueryGeneratorService) {
    const prompts: string[] = [];
    let identifies = 0;
    service.identifyRelevantTypes = (async () => {
      identifies++;
      return { types: ['User'], reasoning: '' };
    }) as any;
    const original = lmStudio.chatCompletionWithTools;
    lmStudio.chatCompletionWithTools = (async (req: any) => {
      prompts.push(req.messages[0].content);
      return {
        choices: [
          {
            index: 0,
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  id: '1',
                  type: 'function',
                  function: {
                    name: 'generate_graphql_query',
                    arguments: JSON.stringify({ query: 'query { usersCount }' }),
                  },
                },
              ],
            },
          },
        ],
      };
    }) as any;
    return {
      prompts,
      identifies: () => identifies,
      restore: () => {
        lmStudio.chatCompletionWithTools = original;
      },
    };
  }

  test('a 64k context gets the whole schema and no identify call', async () => {
    const { service } = build();
    const c = captureGeneration(service);
    try {
      const result = await quietly(() => service.generateQuery('q', 'm', undefined, undefined, [], 65536));
      assert.equal(result.schemaMode, 'full');
      assert.equal(c.identifies(), 0);
      assert.match(c.prompts[0], /type User \{ id: ID name: String \}/);
    } finally {
      c.restore();
    }
  });

  test('an unknown or too-small context falls back to identify', async () => {
    for (const context of [undefined, 4096]) {
      const { service } = build();
      const c = captureGeneration(service);
      try {
        const result = await quietly(() =>
          service.generateQuery('q', 'm', undefined, undefined, [], context),
        );
        assert.equal(result.schemaMode, 'identified', `context ${context}`);
        assert.equal(c.identifies(), 1);
      } finally {
        c.restore();
      }
    }
  });

  test('the real approved schema fits 64k and 32k contexts but not 16k', async () => {
    const { readFileSync } = await import('node:fs');
    // Tests are bundled elsewhere and run from the repo root (scripts/runTests.js).
    const schema = readFileSync('lib/communicator/schema.graphql', 'utf8');
    const { priv: p } = build();
    // The rest of the generation prompt measured ~17k characters (2026-12-30).
    // It fits 64k and 32k; a 16k model falls back to identify.
    assert.equal(p.fitsContext(schema.length + 17500, 65536), true);
    assert.equal(p.fitsContext(schema.length + 17500, 32768), true);
    assert.equal(p.fitsContext(schema.length + 17500, 16384), false);
  });

  test('the Mutation type is never sent', () => {
    const schema = 'type Query {\n  a: Int\n}\n\ntype Mutation {\n  deleteUser(id: ID): Int\n}\n\ntype User {\n  id: ID\n}\n';
    const out = withoutMutationType(schema);
    assert.doesNotMatch(out, /Mutation|deleteUser/);
    assert.match(out, /type Query/);
    assert.match(out, /type User/);
  });
});

describe('skipping evaluation', () => {
  const base = {
    firstPass: true,
    query: 'query { users(where: { name: { contains: "Smith" } }) { name callbackCount } }',
    data: { users: [{ name: 'Ann Smith', callbackCount: 4 }] },
    loosenedName: false,
    resultChars: 100,
    truncationLimit: 40000,
  };

  test('a first-pass, complete, database-counted answer skips it', () => {
    assert.ok(evaluationSkipReason(base));
  });

  test('anything else still evaluates', () => {
    assert.equal(evaluationSkipReason({ ...base, firstPass: false }), null);
    assert.equal(evaluationSkipReason({ ...base, loosenedName: true }), null);
    assert.equal(evaluationSkipReason({ ...base, query: 'query { users { name } }' }), null);
    assert.equal(evaluationSkipReason({ ...base, data: { users: [] } }), null);
    assert.equal(evaluationSkipReason({ ...base, resultChars: 50000 }), null);
  });

  test('in the loop, a count answer is returned without an evaluator call', async () => {
    const { service } = build([{ data: { users: [{ name: 'Ann Smith', callbackCount: 4 }] } }]);
    let evaluations = 0;
    service.generateQuery = (async () => ({ query: base.query, reasoning: '', needsFollowup: false })) as any;
    service.explainResults = (async () => 'Ann Smith has 4 callback assignments.') as any;
    service.evaluateResponse = (async () => {
      evaluations++;
      return { score: 1, isComplete: false, suggestedFollowup: 'verify the data' };
    }) as any;
    const result = await quietly(() => service.processQuery('how many callbacks does Smith have', 'm'));
    assert.equal(evaluations, 0);
    assert.equal(result.explanation, 'Ann Smith has 4 callback assignments.');
    assert.equal(result.evaluationScore, undefined);
    assert.match(result.diagnostics.evaluationSkipped ?? '', /counts computed by the database/);
  });
});

describe('explanation', () => {
  function captureExplain() {
    const requests: any[] = [];
    const original = lmStudio.chatCompletion;
    lmStudio.chatCompletion = (async (req: any) => {
      requests.push(req);
      return { choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }] };
    }) as any;
    return { requests, restore: () => (lmStudio.chatCompletion = original) };
  }

  test('runs at a low temperature', async () => {
    const { service } = build();
    const c = captureExplain();
    try {
      await quietly(() => service.explainResults('q', 'query { a }', { a: 1 }, 'm', 100000));
      assert.ok(c.requests[0].temperature <= 0.3);
    } finally {
      c.restore();
    }
  });

  test('is told when a name was searched more loosely than typed', async () => {
    const { service } = build();
    const c = captureExplain();
    try {
      await quietly(() =>
        service.explainResults('q', 'query { a }', { a: 1 }, 'm', 100000, [
          'no exact match for the name as typed ("Dan Griffith" -> "Griffith")',
        ]),
      );
      assert.match(c.requests[0].messages[1].content, /How this data was fetched[^]*"Dan Griffith" -> "Griffith"/);
    } finally {
      c.restore();
    }
  });

  test('the loop passes the loosened-name note through', async () => {
    const { service } = build([
      { data: { users: [] } },
      { data: { users: [{ id: '1', name: 'Daniel Griffith' }] } },
    ]);
    const notes: string[][] = [];
    service.generateQuery = (async () => ({
      query: 'query { users(where: { name: { contains: "Dan Griffith" } }) { id name } }',
      reasoning: '',
      needsFollowup: false,
    })) as any;
    service.explainResults = (async (_q: string, _qs: string, _d: any, _m: string, _l: number, n: string[]) => {
      notes.push(n);
      return 'explanation';
    }) as any;
    service.evaluateResponse = (async () => ({ score: 9, isComplete: true })) as any;
    const result = await quietly(() => service.processQuery('cards for Dan Griffith', 'm'));
    assert.match(notes[0]?.[0] ?? '', /"Dan Griffith" -> "Griffith"/);
    assert.deepEqual(result.diagnostics.relaxedNames, ['"Dan Griffith" -> "Griffith"']);
  });
});

describe('diagnostics', () => {
  test('model calls are logged per question with their step and usage', async () => {
    const original = (lmStudio as any).sendChatCompletion;
    (lmStudio as any).sendChatCompletion = async () => ({
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'x' } }],
      usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
    });
    try {
      const calls: LlmCallRecord[] = [];
      await recordLlmCalls(calls, () => inLlmStep('explain', () => lmStudio.complete('m', 'p', 's', 0.3, 500)));
      // Outside a recording, nothing is logged anywhere.
      await lmStudio.complete('m', 'p');
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.step, 'explain');
      assert.equal(calls[0]!.promptTokens, 120);
      assert.equal(calls[0]!.completionTokens, 30);
      assert.equal(calls[0]!.maxTokens, 500);
      assert.equal(calls[0]!.finishReason, 'stop');
    } finally {
      (lmStudio as any).sendChatCompletion = original;
    }
  });

  test('concurrent questions keep separate logs', async () => {
    const original = (lmStudio as any).sendChatCompletion;
    (lmStudio as any).sendChatCompletion = async () => {
      await new Promise((r) => setTimeout(r, 5));
      return { choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'x' } }] };
    };
    try {
      const a: LlmCallRecord[] = [];
      const b: LlmCallRecord[] = [];
      await Promise.all([
        recordLlmCalls(a, () => inLlmStep('a', () => lmStudio.complete('m', 'p'))),
        recordLlmCalls(b, async () => {
          await inLlmStep('b', () => lmStudio.complete('m', 'p'));
          await inLlmStep('b', () => lmStudio.complete('m', 'p'));
        }),
      ]);
      assert.deepEqual(a.map((c) => c.step), ['a']);
      assert.deepEqual(b.map((c) => c.step), ['b', 'b']);
    } finally {
      (lmStudio as any).sendChatCompletion = original;
    }
  });

  test('processQuery returns timings, and attaches them to a thrown error', async () => {
    const ok = build([{ data: { users: [{ name: 'A' }] } }]);
    ok.service.generateQuery = (async () => ({ query: 'query { users { name } }', reasoning: '', needsFollowup: false })) as any;
    ok.service.explainResults = (async () => 'explanation') as any;
    ok.service.evaluateResponse = (async () => ({ score: 9, isComplete: true })) as any;
    const result = await quietly(() => ok.service.processQuery('list users', 'm'));
    assert.equal(result.diagnostics.graphqlCalls.length, 1);
    assert.equal(result.diagnostics.graphqlCalls[0]!.ok, true);
    assert.ok(result.diagnostics.totalMs >= 0);

    const bad = build();
    bad.service.generateQuery = (async () => {
      throw new Error('model down');
    }) as any;
    const error: any = await quietly(() => bad.service.processQuery('list users', 'm')).catch((e) => e);
    assert.match(error.message, /model down/);
    assert.ok(error.diagnostics, 'diagnostics travel with the error');
    assert.equal(typeof error.diagnostics.totalMs, 'number');
  });
});

// ---------------------------------------------------------------------------
// Third round: say what a number counts. "Ted Chitambar has 728 PBIS cards" was
// teacherPbisCardsCount - cards he GAVE to students, all time - and staff both
// give and receive cards, so the bare number meant nothing.
// ---------------------------------------------------------------------------

describe('field meanings for the explanation', () => {
  const SCHEMA = `type User {
  id: ID
  name: String
  """
  Live count of PBIS cards this staff member has GIVEN to students. With no argument it counts every card they have ever given, not this term. Extra sentence that is dropped.
  """
  teacherPbisCardsCount(where: PbisCardWhereInput! = {}): Int
  """
  Live count of staff-to-staff PBIS cards this person has received. All time unless you pass a dateGiven filter.
  """
  staffPbisCardsReceivedCount(where: StaffPbisCardWhereInput! = {}): Int
}`;

  test('describes the fields the query selects, two sentences each', () => {
    const out = describeQueryFields('query { users { id name teacherPbisCardsCount } }', SCHEMA);
    assert.equal(out.length, 1);
    assert.match(out[0]!, /^teacherPbisCardsCount: Live count of PBIS cards this staff member has GIVEN to students\./);
    assert.doesNotMatch(out[0]!, /Extra sentence/);
  });

  test('says when a count covers all time and when it was filtered', () => {
    const [unfiltered] = describeQueryFields('query { users { teacherPbisCardsCount } }', SCHEMA);
    assert.match(unfiltered!, /NO filter, so this count covers ALL TIME/);
    const [filtered] = describeQueryFields(
      'query { users { teacherPbisCardsCount(where: { dateGiven: { gte: "2026-09-01" } }) } }',
      SCHEMA,
    );
    assert.match(filtered!, /passed a filter/);
  });

  test('ignores argument keys and quoted values', () => {
    const out = describeQueryFields(
      'query { users(where: { name: { contains: "teacherPbisCardsCount" } }) { id name } }',
      SCHEMA,
    );
    assert.deepEqual(out, []);
  });

  test('every field the real schema describes is found', async () => {
    const { readFileSync } = await import('node:fs');
    const schema = readFileSync('lib/communicator/schema.graphql', 'utf8');
    const out = describeQueryFields(
      'query { users { name teacherPbisCardsCount studentPbisCardsCount staffPbisCardsGivenCount staffPbisCardsReceivedCount callbackAssignedCount } }',
      schema,
    );
    assert.deepEqual(
      out.map((l) => l.split(':')[0]),
      ['teacherPbisCardsCount', 'studentPbisCardsCount', 'staffPbisCardsGivenCount', 'staffPbisCardsReceivedCount', 'callbackAssignedCount'],
    );
    assert.match(out[0]!, /GIVEN to students/);
    assert.match(out[1]!, /RECEIVED/);
  });

  test('the explanation prompt carries them, with the direction rule', async () => {
    const { service } = build();
    (service as any).graphql.getSchema = async () => SCHEMA;
    const requests: any[] = [];
    const original = lmStudio.chatCompletion;
    lmStudio.chatCompletion = (async (req: any) => {
      requests.push(req);
      return { choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }] };
    }) as any;
    try {
      await quietly(() =>
        service.explainResults('compare cards', 'query { users { name teacherPbisCardsCount } }', { users: [] }, 'm', 100000),
      );
    } finally {
      lmStudio.chatCompletion = original;
    }
    const [system, user] = [requests[0].messages[0].content, requests[0].messages[1].content];
    assert.match(user, /What the fields in the results mean[^]*teacherPbisCardsCount: Live count of PBIS cards this staff member has GIVEN/);
    assert.match(system, /MUST say which way the cards went/);
    assert.match(system, /ALL TIME/);
  });

  test('a schema that cannot be loaded does not fail the explanation', async () => {
    const { service } = build();
    (service as any).graphql.getSchema = async () => {
      throw new Error('schema missing');
    };
    const original = lmStudio.chatCompletion;
    lmStudio.chatCompletion = (async () => ({
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'fine' } }],
    })) as any;
    try {
      const out = await quietly(() => service.explainResults('q', 'query { a }', { a: 1 }, 'm', 100000));
      assert.equal(out, 'fine');
    } finally {
      lmStudio.chatCompletion = original;
    }
  });
});

describe('generation prompt: card direction and one-query comparisons', () => {
  test('tells the model to select all three staff card counts and not to look ids up first', async () => {
    const { service } = build();
    let system = '';
    service.identifyRelevantTypes = (async () => ({ types: ['User'], reasoning: '' })) as any;
    const original = lmStudio.chatCompletionWithTools;
    lmStudio.chatCompletionWithTools = (async (req: any) => {
      system = req.messages[0].content;
      return {
        choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: '', tool_calls: [
          { id: '1', type: 'function', function: { name: 'generate_graphql_query', arguments: '{"query":"query { usersCount }"}' } },
        ] } }],
      };
    }) as any;
    try {
      await quietly(() => service.generateQuery('compare cards', 'm'));
    } finally {
      lmStudio.chatCompletionWithTools = original;
    }
    assert.match(system, /Staff members are on BOTH ends of cards/);
    assert.match(system, /select all three/);
    assert.match(system, /do it in ONE query/);
    assert.match(system, /Do NOT fetch their ids first/);
  });
});
