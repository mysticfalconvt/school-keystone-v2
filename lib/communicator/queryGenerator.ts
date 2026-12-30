// The iterative natural-language -> GraphQL pipeline and its domain prompt.
//
// Previously lived in ../SchoolDashboard/lib/communicator. Moved here so the
// pipeline sits next to the lists it queries, which removes the
// Keystone -> dashboard -> Keystone HTTP loop and lets generated queries run in
// the caller's own access context.
//
// The only structural change from the dashboard version: the GraphQL client is
// injected rather than imported as a singleton, because the caller-scoped
// executor closes over a single request's context and cannot be shared.
import type { Tool } from './types';
import type { CallerScopedGraphQL } from './graphqlExecutor';
import { inLlmStep, lmStudio, recordLlmCalls, type LlmCallRecord } from './lmStudio';

// Tool for evaluating query response quality
const EVALUATE_RESPONSE_TOOL: Tool = {
  type: 'function',
  function: {
    name: 'evaluate_response',
    description:
      "Evaluate whether the current data and explanation fully answer the user's question.",
    parameters: {
      type: 'object',
      properties: {
        score: {
          type: 'number',
          description:
            'Score from 1-10 indicating how well the question was answered (10 = perfect, 1 = not answered)',
        },
        is_complete: {
          type: 'boolean',
          description: 'Whether the answer is complete and satisfactory',
        },
        missing_information: {
          type: 'string',
          description:
            'What information is missing or needed for a complete answer (empty if complete)',
        },
        suggested_followup: {
          type: 'string',
          description:
            'A follow-up DATA REQUEST that another database query can answer, phrased as an instruction (e.g. "Get callbackAssignedCount for each staff member for December"). Empty if complete. Never a question for the user.',
        },
        ask_user: {
          type: 'string',
          description:
            'Only when the question CANNOT be answered without the user clarifying something - an ambiguous or unknown name, an unclear time period. The question to show the user, e.g. "I could not find anyone named Dan Griffith. Did you mean Daniel Griffith?". Leave empty otherwise. When set, no further queries are run.',
        },
      },
      required: ['score', 'is_complete'],
    },
  },
};

// Tool for identifying relevant schema types
const IDENTIFY_TYPES_TOOL: Tool = {
  type: 'function',
  function: {
    name: 'identify_schema_types',
    description:
      "Identify which GraphQL types are needed to answer the user's question.",
    parameters: {
      type: 'object',
      properties: {
        types: {
          type: 'array',
          items: { type: 'string' },
          description:
            'List of GraphQL type names needed (e.g., ["User", "Post"])',
        },
        reasoning: {
          type: 'string',
          description: 'Brief explanation of why these types are needed',
        },
      },
      required: ['types'],
    },
  },
};

// Tool for generating GraphQL query
const GRAPHQL_TOOL: Tool = {
  type: 'function',
  function: {
    name: 'generate_graphql_query',
    description:
      "Generate a valid GraphQL query based on the user question and available schema. The query should fetch all necessary data to answer the user's question.",
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description:
            'The complete GraphQL query string including operation type, field selections, and any necessary arguments',
        },
        variables: {
          type: 'object',
          description: 'Optional variables for the GraphQL query',
        },
        reasoning: {
          type: 'string',
          description: 'Brief explanation of why this query was chosen',
        },
        needs_followup: {
          type: 'boolean',
          description:
            'Set true when this query does NOT answer the question on its own - it fetches a value you need before you can write the query that does. The result is handed back to you and you are asked to continue. Example: fetching the most recent collectionDate so you can then filter cards by it. Leave false when this query returns the data the question actually asks for.',
        },
        followup_reason: {
          type: 'string',
          description:
            'Only when needs_followup is true: what you will do with this result. For example, "use the latest collectionDate as the lower bound for dateGiven".',
        },
      },
      required: ['query'],
    },
  },
};

/**
 * One completed step of an answer: the query that ran and what came back.
 *
 * This is the channel that makes the loop able to chain data. Before it,
 * generateQuery took a string, so step two never saw step one's query or its
 * results and a value fetched in one step had nowhere to live - the only thing
 * carried forward was whatever the evaluator wrote into suggestedFollowup as
 * prose.
 */
export interface PriorStep {
  query: string;
  data: any;
  /** Why this step is here, when it was not the model's own idea. */
  note?: string;
}

/**
 * What an answer cost and which shortcuts it took, saved on the chat
 * (CommunicatorChat.diagnostics) so slow or odd answers can be looked into
 * without reproducing them.
 */
export interface QueryDiagnostics {
  totalMs: number;
  contextLength?: number;
  /** Per generation step: whole schema, or the types identify picked. */
  schemaModes: Array<'full' | 'identified'>;
  /** Why evaluation was skipped, when it was. */
  evaluationSkipped?: string;
  /** Names that were searched more loosely than typed. */
  relaxedNames: string[];
  llmCalls: LlmCallRecord[];
  graphqlCalls: Array<{ ms: number; ok: boolean }>;
}

export interface ProcessQueryResult {
  query: string;
  variables?: Record<string, any>;
  reasoning: string;
  data: any;
  explanation: string;
  iterations?: number;
  evaluationScore?: number;
}

export class QueryGeneratorService {
  // GraphQL access scoped to the requesting user. Supplied per request.
  constructor(private readonly graphql: CallerScopedGraphQL) {}

  // Token/character limits for context management
  private readonly MAX_RESULT_CHARS = 4000; // ~1000 tokens - more conservative
  // Response budgets. These include the model's thinking, which the server
  // counts against the same max_tokens as the answer. The old values (500 for
  // tool steps, 1000 for the query, 2000 here) were sized for the answer alone;
  // a reasoning model regularly spent 120-780 tokens thinking on a step and on
  // one query step all 998 of 1000, leaving no room for the tool call. A budget
  // is a ceiling, not a cost: a model that does not think stops early.
  private readonly MAX_TOKENS = 6000; // Explanation step
  private readonly TOOL_STEP_MAX_TOKENS = 4000; // identify_schema_types, evaluate_response
  private readonly QUERY_MAX_TOKENS = 6000; // generate_graphql_query
  // Characters of result JSON per token. See calculateTruncationLimit.
  private readonly CHARS_PER_TOKEN = 2;
  // How many times explaining is retried with half the data when the server
  // says the prompt does not fit.
  private readonly MAX_CONTEXT_RETRIES = 2;
  private readonly TOKEN_BUDGET_HINT =
    'This already includes one retry at double the budget; if it keeps happening, the model is thinking more than the budgets in queryGenerator.ts allow.';
  private readonly MAX_ITERATIONS = 4; // Refinement passes, and error repairs
  private readonly MIN_SCORE_THRESHOLD = 6; // Minimum score to consider complete
  private readonly MAX_TOOL_ATTEMPTS = 2; // Retries when a model botches a tool call
  // Deliberate lookups are capped separately from refinements. A question that
  // needs a value before it can be expressed should not have to spend the
  // budget that exists for improving an answer, and a confused model should not
  // be able to spend the whole budget looking things up.
  private readonly MAX_LOOKUP_HOPS = 2;
  // Prior results go into the generation prompt alongside the schema, so they
  // get a much tighter budget than the explanation step's.
  private readonly MAX_PRIOR_STEP_CHARS = 1500;
  // Share of the context the whole-schema generation prompt may take, with the
  // response budget reserved on top. The rest is margin for the estimate.
  private readonly FULL_SCHEMA_CONTEXT_SHARE = 0.9;
  // Characters per token for the generation prompt: schema SDL and prose,
  // which tokenize far better than result JSON. Measured on mistral-5-nano
  // (2026-12-30): a 43,159-character prompt was 11,764 tokens, ~3.7 per token.
  // 3 keeps a margin.
  private readonly PROMPT_CHARS_PER_TOKEN = 3;
  // Lower than the old 0.7: this step reports numbers and names out of the
  // results, and a creative rewording is the last thing it needs.
  private readonly EXPLAIN_TEMPERATURE = 0.3;

  /**
   * Truncate large JSON results to fit within token limits
   */
  private truncateResults(
    results: any,
    maxChars: number = this.MAX_RESULT_CHARS,
  ): any {
    const jsonString = JSON.stringify(results, null, 2);

    if (jsonString.length <= maxChars) {
      return results;
    }

    console.log(
      `⚠️ Results too large (${jsonString.length} chars), truncating...`,
    );

    // If it's an array, truncate the array
    if (Array.isArray(results)) {
      const truncated = [];
      let currentLength = 2; // Start with "[]"

      for (const item of results) {
        const itemString = JSON.stringify(item, null, 2);
        if (currentLength + itemString.length + 2 > maxChars) {
          break;
        }
        truncated.push(item);
        currentLength += itemString.length + 2; // +2 for comma and newline
      }

      return {
        _truncated: true,
        _totalItems: results.length,
        _showingItems: truncated.length,
        data: truncated,
      };
    }

    // If it's an object with arrays, truncate the arrays
    if (typeof results === 'object' && results !== null) {
      const truncated: any = { _truncated: false };
      let totalSize = 0;

      for (const [key, value] of Object.entries(results)) {
        if (Array.isArray(value)) {
          // Truncate array to fit within max chars
          const truncatedArray = [];
          let arraySize = 0;

          for (const item of value) {
            const itemString = JSON.stringify(item, null, 2);
            if (totalSize + arraySize + itemString.length > maxChars) {
              break;
            }
            truncatedArray.push(item);
            arraySize += itemString.length;
          }

          if (truncatedArray.length < value.length) {
            truncated[key] = truncatedArray;
            truncated._truncated = true;
            truncated[`_${key}_total`] = value.length;
            truncated[`_${key}_showing`] = truncatedArray.length;
          } else {
            truncated[key] = value;
          }

          totalSize += arraySize;
        } else {
          truncated[key] = value;
        }
      }

      return truncated;
    }

    // Fallback: just truncate the string
    return {
      _truncated: true,
      _note: 'Results were too large and have been truncated',
      _preview: jsonString.substring(0, maxChars) + '...',
    };
  }

  /**
   * Parse the schema to extract a type summary (just type names and descriptions)
   * Excludes Mutation type since we only support queries
   */
  private getTypeSummary(schema: string): string {
    const lines = schema.split('\n');
    const summary: string[] = ['Available GraphQL Types:\n'];

    for (const line of lines) {
      // Match type definitions, but exclude Mutation
      const match = line.match(/^(type|input|enum|interface)\s+(\w+)/);
      if (match && match[2] !== 'Mutation') {
        summary.push(line.trim());
      }
    }

    return summary.join('\n');
  }

  /**
   * Extract specific types from the full schema
   * Always includes Query type and excludes Mutation type
   * Automatically includes related input types for filters/sorting
   */
  private extractTypes(schema: string, typeNames: string[]): string {
    const lines = schema.split('\n');
    const result: string[] = [];
    let inType = false;

    // Ensure Query is always included
    const typesToExtract = new Set(typeNames);
    typesToExtract.add('Query');

    // For each type, also include its related input types
    const relatedInputs = new Set<string>();
    for (const typeName of typeNames) {
      // Add common input patterns for this type
      relatedInputs.add(`${typeName}WhereInput`);
      relatedInputs.add(`${typeName}OrderByInput`);
      relatedInputs.add(`${typeName}WhereUniqueInput`);
      relatedInputs.add(`${typeName}ManyRelationFilter`);
    }

    // Merge related inputs into types to extract
    relatedInputs.forEach((inputType) => {
      typesToExtract.add(inputType);
    });

    // Always include common filter/utility types
    typesToExtract.add('OrderDirection');
    typesToExtract.add('QueryMode');
    typesToExtract.add('StringFilter');
    typesToExtract.add('StringNullableFilter');
    typesToExtract.add('IntNullableFilter');
    typesToExtract.add('BooleanFilter');
    typesToExtract.add('DateTimeFilter');
    typesToExtract.add('DateTimeNullableFilter');
    typesToExtract.add('IDFilter');
    typesToExtract.add('NestedStringFilter');

    for (const line of lines) {
      // Check if we're starting a new type definition
      const typeMatch = line.match(
        /^(type|input|enum|interface|scalar)\s+(\w+)/,
      );
      if (typeMatch && typeMatch[2]) {
        const typeName = typeMatch[2];

        // Always exclude Mutation type
        if (typeName === 'Mutation') {
          inType = false;
          continue;
        }

        if (typesToExtract.has(typeName)) {
          inType = true;
          result.push(line);
        } else {
          inType = false;
        }
        continue;
      }

      // If we're in a relevant type, add the line
      if (inType) {
        result.push(line);
        // Check if the type definition ends
        if (line.trim() === '}') {
          inType = false;
          result.push(''); // Add blank line between types
        }
      }
    }

    return result.join('\n');
  }

  /**
   * Step 1: Identify which schema types are relevant
   */
  async identifyRelevantTypes(
    question: string,
    model: string,
  ): Promise<{ types: string[]; reasoning: string }> {
    const schema = await this.graphql.getSchema();
    const typeSummary = this.getTypeSummary(schema);

    console.log('Type summary length:', typeSummary.length, 'characters');

    const systemPrompt = `You are a GraphQL schema analyzer. Given a user's question and a list of available GraphQL types, identify which types are needed to answer the question.`;

    const userPrompt = `${typeSummary}

User Question: "${question}"

Use the identify_schema_types tool to specify which types are needed.`;

    const response = await inLlmStep('identify', () =>
      lmStudio.chatCompletionWithTools({
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        tools: [IDENTIFY_TYPES_TOOL],
        tool_choice: 'required',
        temperature: 0.2,
        max_tokens: this.TOOL_STEP_MAX_TOKENS,
      }),
    );

    const choice = response.choices[0];
    if (
      !choice ||
      !choice.message.tool_calls ||
      choice.message.tool_calls.length === 0
    ) {
      throw new Error(
        choice?.finish_reason === 'length'
          ? `LLM did not identify types: it used its whole token budget without calling the tool (most likely thinking). ${this.TOKEN_BUDGET_HINT}`
          : 'LLM did not identify types using the tool',
      );
    }

    const toolCall = choice.message.tool_calls[0];
    if (!toolCall) {
      throw new Error('No tool call returned');
    }

    const args = this.parseToolArguments(toolCall.function.arguments) ?? {};

    console.log('Identified types:', args.types);
    console.log('Reasoning:', args.reasoning);

    return {
      types: Array.isArray(args.types) ? args.types : [],
      reasoning: args.reasoning || 'No reasoning provided',
    };
  }

  /**
   * Step 2: Generate a GraphQL query with only relevant types
   */
  /**
   * Render completed steps for the generation prompt. Each result is truncated
   * hard: this sits next to the schema in the same context window, and a step
   * that returned thousands of rows would crowd out the thing it is there to
   * inform.
   */
  private renderPriorSteps(steps: PriorStep[]): string {
    if (steps.length === 0) return '';

    const rendered = steps
      .map((step, index) => {
        const data = JSON.stringify(
          this.truncateResults(step.data, this.MAX_PRIOR_STEP_CHARS),
          null,
          2,
        );
        const why = step.note ? ` - ${step.note}` : '';
        return `Step ${index + 1}${why}
  query:  ${step.query}
  result: ${data}`;
      })
      .join('\n\n');

    return `
STEPS ALREADY RUN FOR THIS QUESTION:
${rendered}

CRITICAL - how to use the steps above:
- The results above are real values that have already been fetched. Use them
  directly in your next query.
- Do NOT run the same query again, and do NOT invent a value that is sitting in
  a result above.
- If a step returned an empty list or null, that is the answer to that step. Say
  so rather than retrying it or guessing what it might have contained.
`;
  }

  async generateQuery(
    question: string,
    model: string,
    userId?: string,
    userName?: string,
    priorSteps: PriorStep[] = [],
    // The context the model is served with. When the whole schema fits, it is
    // sent as is and the identify step is skipped; unknown means identify.
    modelContextLength?: number,
  ): Promise<{
    query: string;
    variables?: Record<string, any>;
    reasoning: string;
    needsFollowup: boolean;
    followupReason?: string;
    schemaMode?: 'full' | 'identified';
  }> {
    const fullSchema = await this.graphql.getSchema();

    const now = new Date();
    const currentDate = now.toISOString().split('T')[0]; // YYYY-MM-DD
    const currentDateTime = now.toISOString();

    // Build user context section if provided
    const userContextSection =
      userId || userName
        ? `
CURRENT USER CONTEXT (Teacher-focused):
${userId ? `- User ID: ${userId}` : ''}
${userName ? `- User Name: ${userName}` : ''}
- CRITICAL: The current user is a TEACHER unless specified otherwise
- When the teacher asks about "me", "my", "I", etc., use this information to filter queries as a TEACHER

Teacher Query Patterns (IMPORTANT):
- "my students" or "students in my class" → Use block1Students, block2Students, etc. fields where the current user is the teacher
- "my block 1 class" or "my period 1" → Use block1Students where current user is block1Teacher
- "my callbacks" → Filter callbacks where teacher = current user (callbacks are late assignments assigned by teachers)
- "callbacks I assigned" → Filter callbacks where teacher = current user
- "PBIS cards I gave" → Filter pbisCards where teacher = current user
- "my TA students" → Use taStudents where current user is taTeacher

Example queries for teachers:
- "Show my block 1 students" → query { user(where: { id: "${userId}" }) { block1Students { name } } }
- "My callbacks" → query { callbacks(where: { teacher: { id: { equals: "${userId}" } } }) { student { name } title } }
- "PBIS cards I gave" → query { pbisCards(where: { teacher: { id: { equals: "${userId}" } } }) { student { name } category } }
`
        : '';

    const promptHead = `You are a GraphQL query generator for a KeystoneJS GraphQL API. Given a user's natural language question and a GraphQL schema, your job is to generate a valid GraphQL query that will fetch the data needed to answer the question.

CURRENT DATE/TIME:
- Today's Date: ${currentDate}
- Current DateTime: ${currentDateTime}
- Use this information to calculate date ranges for queries like "last week", "this month", "yesterday", etc.
- For date comparisons, use ISO 8601 format (YYYY-MM-DDTHH:MM:SS.sssZ)
${userContextSection}

Important guidelines:
1. Generate syntactically correct GraphQL queries
2. Only use fields and types that exist in the provided schema
3. Include all necessary fields to answer the user's question
4. Use appropriate filters, sorting, and pagination if needed
5. Keep queries efficient - don't over-fetch data
6. CRITICAL: You must ONLY generate queries (query { ... }), NEVER mutations or subscriptions
7. If the user asks to create, update, or delete data, you must refuse and explain that only read operations are allowed
8. CRITICAL - Field Aliases: If you need to query the same field multiple times with different arguments, you MUST use aliases
   This applies to ALL fields: users, teachers, students, callbacks, pbisCards, etc.
   Example - WRONG: query { users(where: {...}) { id } users(where: {...}) { id } }
   Example - WRONG: query { teachers(where: {...}) { id } teachers(where: {...}) { id } }
   Example - CORRECT: query { students: users(where: {...}) { id } staff: users(where: {...}) { id } }
   Example - CORRECT: query { mathTeachers: teachers(where: {...}) { id } scienceTeachers: teachers(where: {...}) { id } }
   ALWAYS use descriptive aliases when querying the same field multiple times - this is REQUIRED by GraphQL

KeystoneJS Filter Syntax (IMPORTANT):
- For boolean fields, use: { fieldName: { equals: true } } NOT { fieldName: true }
- For string fields, use: { fieldName: { equals: "value" } } or { contains: "value" }
- CRITICAL - Case-Insensitive Text Search: ALWAYS use mode: "insensitive" for string filters to make searches case-insensitive
  Example: { name: { contains: "john", mode: insensitive } }
  Example: { name: { equals: "Smith", mode: insensitive } }
  This ensures searches work regardless of capitalization (e.g., "John", "JOHN", "john" all match)
- For number comparisons: { fieldName: { gt: 5, lt: 10 } }
- For sorting, use: orderBy: [{ fieldName: asc }] or orderBy: [{ fieldName: desc }]
- For limiting results: take: 10
- For skipping results: skip: 5
- CRITICAL - Relationship Filters: When filtering on relationships, you MUST use "some", "none", or "every"
  Example: { students: { some: { name: { contains: "John", mode: insensitive } } } }
  Example: { teacher: { name: { equals: "Smith", mode: insensitive } } } // for single relationships
  NEVER: { students: { name: { contains: "John" } } } // WRONG - missing "some"

CRITICAL - User Query Types (MUST UNDERSTAND):
- user (singular) uses UserWhereUniqueInput - ONLY accepts unique fields like { id: "..." }
  WRONG: user(where: { name: "John", isTeacher: true }) ← name and isTeacher are NOT unique fields
  CORRECT: user(where: { id: "123" }) ← only use for unique lookups by ID
- users (plural) uses UserWhereInput - accepts filtering fields like name, isStaff, isStudent, etc.
  CORRECT: users(where: { name: { contains: "John", mode: insensitive }, isStaff: { equals: true } })
- When filtering by name, isStaff, isStudent, or any non-unique field, ALWAYS use users (plural), NEVER user (singular)
- People here say "teacher" to mean anyone who works at the school, so DEFAULT to isStaff
  DEFAULT: users(where: { isStaff: { equals: true } })
  isTeacher does exist and marks classroom teachers specifically (those with a TA group or
  assigned classes - roughly half of staff). Use it ONLY when the question clearly means
  classroom teachers as distinct from other staff.

Domain-Specific Rules (CRITICAL):
- ALL users (teachers, staff, students) are in the same "users" table
- When asking about TEACHERS or STAFF: ALWAYS filter by { isStaff: { equals: true } } using users (plural)
- When asking about STUDENTS: ALWAYS filter by { isStudent: { equals: true } } using users (plural)
- CRITICAL: "teacher" in a question usually means any employee, so default to isStaff: { equals: true }. Only use isTeacher when the question means classroom teachers as opposed to other staff.
- CRITICAL: If the question asks about a student (e.g., "what teachers does [name] have"), you MUST:
  1. Use users (plural) not user (singular) when filtering by name
  2. Combine name filter with isStudent filter: { isStudent: { equals: true }, name: { contains: "name", mode: insensitive } }

Callback Assignment Terminology (CRITICAL):
- "Callbacks" are LATE ASSIGNMENTS or MISSING WORK assigned by teachers to students
- Terms that mean callbacks: "late work", "late assignments", "callback assignments", "missing work", "callbacks"
- Callbacks have a teacher (who assigned it) and student (who needs to complete it)

Callback Query Rules for Teachers:
- When a TEACHER asks "my callbacks" or "callbacks I assigned" and wants to SEE them, query callbacks table with teacher filter
- CORRECT: query { callbacks(where: { teacher: { id: { equals: "..." } } }) { id title student { name } dateAssigned } }
- callbackCount on User is for STUDENTS (callbacks assigned TO them), not teachers
- For COUNTING callbacks, never fetch the callback rows and count them. Use the live counts on User,
  with the date range or open/closed filter INSIDE the count:
  - callbackAssignedCount = callbacks a staff member GAVE
  - callbackItemsCount = callbacks a student RECEIVED
- "Which teacher gave the most callbacks in December" is answered like this, NOT by listing December's callbacks:
  query { users(where: { isStaff: { equals: true } }) { id name callbackAssignedCount(where: { dateAssigned: { gte: "2026-12-01T00:00:00.000Z", lt: "2027-01-01T00:00:00.000Z" } }) } }
  Fetching every callback row for a month returned 936 rows, too many to fit, and the answer failed.

PBIS Card Rules:
- Card counts on User are RELATIONSHIP counts, computed live. They are always accurate.
  - studentPbisCardsCount = cards a student RECEIVED
  - teacherPbisCardsCount = cards a staff member GAVE
  - staffPbisCardsReceivedCount / staffPbisCardsGivenCount = staff-to-staff cards
- Each accepts the same filters as the underlying list, so date ranges go inside it:
  studentPbisCardsCount(where: { dateGiven: { gte: "2026-09-01T00:00:00.000Z" } })
  With no argument it counts every card on record.
- CRITICAL: these counts CANNOT be used in orderBy. UserOrderByInput has no card
  fields at all. There is no way to sort users by cards in the query.
- So for "who has the most cards" style questions, DO NOT try to sort. Fetch the
  candidates with their count and let the explanation step find the maximum:
  query { users(where: { isStudent: { equals: true } }) { id name studentPbisCardsCount } }
- When a TEACHER asks "how many PBIS cards have I given", use teacherPbisCardsCount,
  or query the pbisCards list filtered by teacher if you need the individual cards.
- Staff members are on BOTH ends of cards: they give cards to students
  (teacherPbisCardsCount), give cards to other staff (staffPbisCardsGivenCount)
  and receive cards from other staff (staffPbisCardsReceivedCount). When a
  question about a staff member's "cards" does not say which, select all three so
  the answer can report each one separately:
  query { users(where: { name: { contains: "Griffith", mode: insensitive }, isStaff: { equals: true } }) { id name teacherPbisCardsCount staffPbisCardsGivenCount staffPbisCardsReceivedCount } }
  For a student, "cards" means cards received: studentPbisCardsCount.
- Do not invent stored count fields such as PbisCardCount, YearPbisCount or
  taPbisCardCount. They were removed; only the relationship counts above exist.

Collection Period Rules:
- "The last collection", "this collection", "since the last collection" and
  "this week's cards" all refer to a PBIS collection RUN, not a calendar week or
  month. The runs are the rows of pbisCollectionDates.
- NEVER invent a date like the first of the month for these. Fetch the two most
  recent runs first and set needs_followup to true:
  query { pbisCollectionDates(orderBy: { collectionDate: desc }, take: 2)
  { collectionDate } }
  You will be handed the dates and asked to continue. If those dates are already
  in the steps above, use them and do not fetch them again.
- Two runs, not one, because a collection period is a RANGE with both ends. With
  results[0] the most recent run and results[1] the one before it:
  - "the last collection" / "this collection" means the cards that run counted:
    dateGiven gte results[1].collectionDate AND lt results[0].collectionDate
  - "since the last collection" means after the most recent run:
    dateGiven gte results[0].collectionDate
  An open-ended gte with no upper bound answers a different question from the
  one that was asked, and it looks right.
- If only one run comes back there is no earlier bound, so say that the range is
  everything up to that run rather than inventing a start date.
- If you answer with a date range, state the actual range you used so the reader
  can see what "last collection" was taken to mean.

"TA" Means The Advisory Group, Not The Teacher (CRITICAL):
- A TA is a student ADVISORY GROUP. Each one belongs to a teacher: that
  teacher's taStudents are the group's members, and hasTA marks the teachers
  who have one.
- "Which TA has the most cards" asks which GROUP's students received the most
  cards between them. It is NOT asking which staff member GAVE the most cards.
  Those are different questions with different answers, and answering the
  giving question when the group question was asked has produced a confident
  wrong answer before.
- A group's cards are the cards its students RECEIVED:
  query { users(where: { hasTA: { equals: true } }) { id name taStudents { name studentPbisCardsCount } } }
  Then add up each group's students. Say that you did this and that the totals
  come from adding the per-student counts.
- TA groups are NOT all the same size. "The most cards" and "the most cards per
  student" therefore rank differently. Say which one you answered.
- taTeamAveragePbisCardsPerStudent and taTeamPbisLevel are STORED values written
  by the last collection run. They describe that run, not all time, and they do
  NOT rank the same as all-time totals. Never use them to answer an all-time
  question, and never sort by them to answer "which TA has the most cards".

Who Counts As A Teacher:
- Administrators bulk-import PBIS cards hundreds at a time, so their totals are
  not comparable to a teacher handing out cards individually. For any "who gave
  the most cards" or similar ranking of staff, EXCLUDE them:
  users(where: { isStaff: { equals: true }, isSuperAdmin: { equals: false } })
- Include them only if the question explicitly asks about administrators.

Counting and Ranking Rules:
- Prefer a *Count field with a where filter over fetching rows and counting them
  yourself. counts are computed by the database and are exact; counting rows in a
  large JSON payload by eye is unreliable and has produced wrong answers.
- For "most", "least", "top" or "how many per person" questions, select the LIST
  OF PEOPLE with the matching *Count(where: ...) field. Never fetch the
  underlying rows (cards, callbacks) to count them.
- NO *Count field can be used in orderBy - not card counts, not callback counts,
  none of them. Sorting by one fails validation. Fetch the people with their
  count and let the explanation step find the highest.
- Read the field description before using a count. Several counts mean "all time"
  unless you pass a filter - asking for "open" or "outstanding" and then using an
  unfiltered count is a silent error that returns a plausible but wrong number.
- GraphQL here cannot GROUP BY. There is no way to ask "which description /
  category / teacher appears most often" in one query, and there is no resolver
  that does it either. This is a real limit, not something to work around by
  fetching more rows.
- Asked which teacher had the most callbacks sharing a description, a previous
  answer grouped 76,000 characters of JSON by eye and said Carrie with 18. The
  real answer was Jessica with 144. Nothing was truncated; the payload was all
  there. Counting occurrences across a large result is the specific thing that
  does not work, and it fails by producing a confident number rather than an
  obvious error.
- So when a question needs grouping, DO NOT rank by reading rows. Do one of:
  1. If the candidate values are known and few, ask for an exact count of each
     one separately, using a *Count field with a where filter per candidate, and
     say which candidates you checked.
  2. Otherwise say plainly that this API cannot group or rank by a repeated
     value, name what would be needed to answer it, and then answer the closest
     question you CAN answer exactly - a total, a specific count, a filtered
     list.
- Saying "I cannot rank these exactly" is a correct answer. A number that is
  wrong is not, and it is worse than no number because nobody can tell.
- Never present a ranking derived from scanning many rows as if it were exact.
- This includes adding up counts yourself to rank GROUPS - TA groups, classes,
  categories. Each group total is only as good as your arithmetic over its rows.
  Give the answer, say how it was worked out, and do not claim it is exact.
- If you list runners-up, they must come from the same data in the same order.
  Silently skipping a row that outranks one you listed is the most common way
  these answers go wrong.

Name and Display Rules:
- The name field for users includes BOTH first and last name (e.g., "John Smith")
- For searches: use { name: { contains: "John", mode: insensitive } } to find partial matches
- ALWAYS use mode: insensitive for all name searches to handle case variations
- CRITICAL - names in questions are often nicknames or misspelled. "Dan Griffith"
  is stored as "Daniel Griffith"; "Ted Chitamber" is stored as "Ted Chitambar".
  A contains filter on the FULL name as typed finds nobody in both cases.
- So when looking a person up by name, filter on the LAST NAME ONLY and fetch
  the name back so the right person can be picked from the candidates:
  WRONG:   users(where: { name: { contains: "Dan Griffith", mode: insensitive } })
  CORRECT: users(where: { name: { contains: "Griffith", mode: insensitive }, isStaff: { equals: true } }) { id name }
- For several people, use OR with each last name:
  users(where: { OR: [{ name: { contains: "Griffith", mode: insensitive } }, { name: { contains: "Chitambar", mode: insensitive } }] }) { id name }
- If more than one person matches a last name, keep them all in the result and
  let the explanation say which one matches the question, or that it is unclear.
- When the question asks for a count about named people ("compare cards between
  Ted Chitambar and Dan Griffith", "how many callbacks has Jessica Maurice
  assigned"), do it in ONE query: filter by last name and select the name AND the
  count fields in the same query. Do NOT fetch their ids first and set
  needs_followup - the name filter already picks the people, and the extra step
  only costs time:
  WRONG:   users(where: { OR: [...last names...] }) { id name }   then a second query by id
  CORRECT: users(where: { OR: [{ name: { contains: "Chitambar", mode: insensitive } }, { name: { contains: "Griffith", mode: insensitive } }], isStaff: { equals: true } }) { id name teacherPbisCardsCount staffPbisCardsGivenCount staffPbisCardsReceivedCount }
  Any date range goes inside each count field's where, exactly as it would for
  one person.
- For teacher/student relationships: questions like "what teachers does John Smith have" mean checking block1Teacher, block2Teacher, etc.
- For class rosters: questions like "what students does Mr Smith have" mean checking block1Students, block2Students, etc.

Example correct queries:
query { users(where: { isStaff: { equals: true } }, orderBy: [{ name: asc }], take: 10) { id name callbackCount } }
query { users(where: { isStudent: { equals: true } }) { id name studentPbisCardsCount } }
query { users(where: { isStudent: { equals: true }, name: { contains: "Korbin", mode: insensitive } }, take: 1) { id name block1Teacher { id name } block2Teacher { id name } } }
query { callbacks(where: { student: { name: { contains: "John", mode: insensitive } } }) { id student { name } title } }
query { pbisCards(where: { teacher: { id: { equals: "123" } } }) { id student { name } category dateGiven } }
query { students: users(where: { isStudent: { equals: true } }) { id name } staff: users(where: { isStaff: { equals: true } }) { id name } }
query { user(where: { id: "123" }) { id name } }
query { users(where: { name: { contains: "Smith", mode: insensitive }, isStaff: { equals: true } }) { id name } }

${this.renderPriorSteps(priorSteps)}`;

    const userPrompt = `Generate a GraphQL query to answer this question: "${question}"

Use the generate_graphql_query tool to provide your answer.

If you cannot write that query yet because you first need a value out of the
database - a date, an id, a name you have not been given - then generate the
query that fetches THAT value and set needs_followup to true. You will be given
the result and asked to continue. Do not guess the value, and do not try to do
both in one query.`;

    const { schema: schemaText, mode: schemaMode } = await this.schemaForGeneration(
      question,
      model,
      fullSchema,
      promptHead.length + userPrompt.length,
      modelContextLength,
    );
    console.log(`Schema for generation (${schemaMode}): ${schemaText.length} characters`);
    // Schema first. It is the same text on every request in full mode, while
    // the rest carries the time and this question's steps, so leading with it
    // gives the server a shared prefix it can reuse from its prompt cache.
    const systemPrompt = `GraphQL Schema (the complete set of types and fields you may query):
${schemaText}

${promptHead}`;

    // Smaller local models regularly botch the tool call — no tool_calls at all,
    // malformed JSON arguments, or arguments that omit/nest the "query" field.
    // Retry once with the failure spelled out before giving up.
    let lastFailure = '';

    for (let attempt = 1; attempt <= this.MAX_TOOL_ATTEMPTS; attempt++) {
      const attemptPrompt =
        attempt === 1
          ? userPrompt
          : `${userPrompt}

Your previous attempt failed: ${lastFailure}
Call the generate_graphql_query tool with a "query" argument whose value is the complete GraphQL query as a single string.`;

      const response = await inLlmStep('generate', () =>
        lmStudio.chatCompletionWithTools({
          model,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: attemptPrompt },
          ],
          tools: [GRAPHQL_TOOL],
          tool_choice: 'required',
          temperature: 0.2,
          max_tokens: this.QUERY_MAX_TOKENS,
        }),
      );

      const toolCall = response.choices[0]?.message?.tool_calls?.[0];
      if (!toolCall) {
        // Two different failures used to share one message. "Replied without
        // calling the tool" sends whoever reads the log looking at the prompt;
        // running out of tokens mid-thought is a budget problem, and the
        // client has already retried it once at double the budget.
        lastFailure =
          response.choices[0]?.finish_reason === 'length'
            ? `the model used its whole token budget without calling the tool (most likely thinking). ${this.TOKEN_BUDGET_HINT}`
            : 'the model replied without calling the tool';
        console.warn(`⚠️ Query generation attempt ${attempt}: ${lastFailure}`);
        continue;
      }

      const args = this.parseToolArguments(toolCall.function.arguments);
      const queryArgs = this.extractQueryArgs(args);
      if (!queryArgs) {
        lastFailure = `the tool call did not include a "query" string (arguments: ${String(
          toolCall.function.arguments,
        ).substring(0, 300)})`;
        console.warn(`⚠️ Query generation attempt ${attempt}: ${lastFailure}`);
        continue;
      }

      // contains: "" matches every row. It is never what a question meant, and
      // it is what a follow-up looks like when it was really a question for
      // the user ("check the spelling of the names") turned into a query: it
      // fetched all 587 users.
      if (hasEmptyStringFilter(queryArgs.query)) {
        lastFailure =
          'the query filters on an empty string (contains: ""), which matches every row. Filter on the actual value, or leave the filter out';
        console.warn(`⚠️ Query generation attempt ${attempt}: ${lastFailure}`);
        continue;
      }

      // Validate that the generated GraphQL is a query, not a mutation or subscription
      if (!this.isQueryOperation(queryArgs.query)) {
        throw new Error(
          'Operation not allowed. Only read operations (queries) are permitted. Mutations and subscriptions are not supported.',
        );
      }

      return {
        query: queryArgs.query,
        variables: queryArgs.variables,
        reasoning: queryArgs.reasoning || 'No reasoning provided',
        needsFollowup: queryArgs.needsFollowup === true,
        followupReason: queryArgs.followupReason,
        schemaMode,
      };
    }

    throw new Error(
      `The model "${model}" did not return a usable GraphQL query after ${this.MAX_TOOL_ATTEMPTS} attempts: ${lastFailure}`,
    );
  }

  /**
   * The schema to put in the generation prompt: all of it when it fits the
   * model's context, otherwise only the types an extra identify step picks.
   *
   * Picking types is a model call that can miss: leave out a type and the
   * query cannot be written, and the model then guesses field names. The whole
   * approved schema is ~26k characters and the whole prompt ~12k tokens, which
   * both the 64k main model and a 32k one hold, so identify is now only the
   * fallback for small contexts or an unknown one. Measured on the same two
   * questions, the full-schema queries were identical or equivalent and each
   * saved the 10-12s identify call.
   */
  private async schemaForGeneration(
    question: string,
    model: string,
    fullSchema: string,
    otherPromptChars: number,
    modelContextLength?: number,
  ): Promise<{ schema: string; mode: 'full' | 'identified' }> {
    const whole = withoutMutationType(fullSchema);
    if (
      modelContextLength &&
      this.fitsContext(whole.length + otherPromptChars, modelContextLength)
    ) {
      return { schema: whole, mode: 'full' };
    }
    const { types } = await this.identifyRelevantTypes(question, model);
    return { schema: this.extractTypes(fullSchema, types), mode: 'identified' };
  }

  /**
   * Whether a prompt of this many characters fits the context alongside the
   * query step's response budget, at its doubled retry size.
   */
  private fitsContext(promptChars: number, modelContextLength: number): boolean {
    const promptTokens = Math.ceil(promptChars / this.PROMPT_CHARS_PER_TOKEN);
    const responseTokens = this.QUERY_MAX_TOKENS * 2;
    return (
      promptTokens + responseTokens <=
      modelContextLength * this.FULL_SCHEMA_CONTEXT_SHARE
    );
  }

  /**
   * Tool-call arguments are supposed to be a JSON string, but local models
   * sometimes double-encode them or emit invalid JSON. Returns null when the
   * arguments can't be parsed.
   */
  private parseToolArguments(raw: unknown): any {
    if (raw && typeof raw === 'object') {
      return raw;
    }
    if (typeof raw !== 'string') {
      return null;
    }
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed === 'string') {
        // Double-encoded arguments
        try {
          return JSON.parse(parsed);
        } catch {
          return null;
        }
      }
      return parsed;
    } catch {
      return null;
    }
  }

  /**
   * Pull the generated query out of the tool arguments, tolerating the wrapper
   * shapes and field aliases models use instead of a bare { query, ... }.
   */
  private extractQueryArgs(args: any): {
    query: string;
    variables?: Record<string, any>;
    reasoning?: string;
    needsFollowup?: boolean;
    followupReason?: string;
  } | null {
    if (!args || typeof args !== 'object') {
      return null;
    }

    const containers = [args, args.arguments, args.parameters, args.input];
    for (const container of containers) {
      if (!container || typeof container !== 'object') {
        continue;
      }
      const value =
        container.query ?? container.graphql_query ?? container.graphqlQuery;
      if (typeof value === 'string' && value.trim()) {
        return {
          query: value.trim(),
          variables: container.variables,
          reasoning: container.reasoning,
          // Models emit booleans as strings often enough to be worth handling.
          needsFollowup:
            container.needs_followup === true ||
            container.needs_followup === 'true',
          followupReason: container.followup_reason,
        };
      }
    }

    return null;
  }

  /**
   * Validate that a GraphQL operation is a query (not mutation or subscription)
   */
  private isQueryOperation(graphqlString: string): boolean {
    // Remove comments and normalize whitespace
    const normalized = graphqlString
      .replace(/#.*/g, '') // Remove comments
      .replace(/\s+/g, ' ') // Normalize whitespace
      .trim();

    // Check if it starts with 'mutation' or 'subscription' (case insensitive)
    if (/^\s*(mutation|subscription)\s*[{\(]/i.test(normalized)) {
      return false;
    }

    // If it starts with 'query' keyword, it's valid
    if (/^\s*query\s*[{\(]/i.test(normalized)) {
      return true;
    }

    // If it starts with '{', it's a shorthand query (allowed)
    if (/^\s*\{/.test(normalized)) {
      return true;
    }

    // Default to false for safety
    return false;
  }

  /**
   * Generate an explanation of query results
   */
  async explainResults(
    question: string,
    query: string,
    results: any,
    model: string,
    // Must be the same limit processQuery derived from the model's context
    // window. Without it this fell back to MAX_RESULT_CHARS and re-truncated
    // data that had already been sized correctly, so the dynamic limit never
    // took effect and every result was cut to 4000 chars regardless of model.
    maxChars: number = this.MAX_RESULT_CHARS,
    // How the data was fetched, where that changes how to read it - a name
    // that was searched more loosely than it was typed. Without this the
    // explanation presented "Daniel Griffith" as an exact match for "Dan".
    notes: string[] = [],
  ): Promise<string> {
    // What each field in the query means, from the schema's own descriptions.
    // Without it a staff member's teacherPbisCardsCount (cards GIVEN to
    // students, all time) was reported as "728 PBIS cards".
    let fieldMeanings: string[] = [];
    try {
      fieldMeanings = describeQueryFields(query, await this.graphql.getSchema());
    } catch (error) {
      console.warn('Could not load field descriptions for the explanation:', error);
    }

    // Check if already truncated, if not truncate
    const alreadyTruncated = results._truncated === true;
    const originalSize = JSON.stringify(results).length;

    const truncatedResults = alreadyTruncated
      ? results
      : this.truncateResults(results, maxChars);
    const wasTruncated = truncatedResults._truncated === true;
    const truncatedSize = JSON.stringify(truncatedResults).length;

    console.log(
      `Results size: ${originalSize} chars -> ${truncatedSize} chars (truncated: ${wasTruncated}, already: ${alreadyTruncated})`,
    );

    const systemPrompt = `You are a helpful assistant that explains data to teachers. Given a user's question, the GraphQL query that was executed, and the results, provide a clear, concise, natural language explanation of the answer.

Guidelines:
1. Directly answer the user's question
2. Be specific and cite actual data from the results (names, titles, descriptions, etc.)
3. Keep it concise but complete
4. Use natural, conversational language
5. If the results are empty or don't contain relevant data, clearly state that
6. IMPORTANT: Do NOT include or mention any IDs (user IDs, record IDs, etc.) in your response - users don't need to see internal identifiers
7. IMPORTANT: Do NOT include email addresses in your response unless the user specifically asked for emails
8. CRITICAL: Format your response using Markdown - use headers (##, ###), lists (-, *), **bold**, and proper formatting for readability

Name Display Rules:
9. ALWAYS refer to people by their FULL NAME exactly as it appears in the data (e.g., "John Smith", not "John").
   First names alone are ambiguous in a school this size, and readers found them annoying.
10. If the question used a different spelling or a nickname ("Dan" for "Daniel"), use the name from the data
    and say which record you matched (e.g., "Daniel Griffith (the closest match for 'Dan Griffith')").

Terminology Rules:
11. Use "callback assignment" or "late assignment" instead of just "callback" when explaining to make it clear
12. Example: "John Smith has 3 callback assignments" or "Sarah Jones has 2 late assignments" (NOT "John Smith has 3 callbacks")
13. PBIS cards can be referred to as "PBIS cards" or "positive behavior cards". Every PBIS
    number MUST say which way the cards went, because staff both give and receive them:
    "gave 728 PBIS cards to students", "received 39 PBIS cards from other staff",
    "gave 12 PBIS cards to other staff", "received 40 PBIS cards" (a student). NEVER write
    "Ted Chitambar has 728 PBIS cards" - for a staff member that could mean either.
    Use the field meanings given with the results, and say what time span each count
    covers: a count with no date filter covers ALL TIME, so say "all time" or "since
    records began", not "this year".

Counting And Ranking Rules (CRITICAL - this is where answers go wrong):
14. You CANNOT reliably count how many rows share a value by reading them, and
    you cannot tell that you have failed. Asked which teacher had the most
    callback assignments sharing a description, this step was given all 263
    rows, complete and untruncated, and answered 11 for one teacher when
    another had 144 identical ones - more than half the rows on the page.
15. So do NOT state a "most", "top", "highest", "least" or any count of a
    repeated value that you arrived at by scanning the rows. This applies even
    when the results are complete. Complete data does not make eyeball counting
    reliable; it only removes the excuse.
16. A count IS trustworthy when the database returned it: a *Count field, or a
    single number in the results. Use those freely and say where the number
    came from.
17. If the question needs grouping or ranking by a repeated value and what you
    were given is a list of rows, say plainly that this cannot be counted
    reliably from the data available and that the API cannot group. Then answer
    the part you CAN support exactly - a total, a specific person's count, a
    filtered list - and offer a narrower question that would be exact.
18. "I cannot rank these reliably" is a correct and useful answer. A confident
    wrong number is neither, and nobody reading it can tell.
${
  wasTruncated
    ? `19. CRITICAL - THE RESULTS ARE INCOMPLETE. They were cut to fit, and the
    rows you were given are an arbitrary slice, not the top or first ones by any
    meaningful order. Therefore you MUST NOT state or imply a maximum, minimum,
    "most", "least", "top", "best", "worst", or any ranking or total. Say plainly
    that the data was too large to show in full, report only what is visible and
    label it as a partial sample, and suggest narrowing the question (a specific
    person, class, or date range) to get a reliable answer.`
    : ''
}`;

    const userPrompt = `User's Question: "${question}"

GraphQL Query Executed:
\`\`\`graphql
${query}
\`\`\`

Query Results${wasTruncated ? ' (truncated for brevity)' : ''}:
\`\`\`json
${JSON.stringify(truncatedResults, null, 2)}
\`\`\`
${
  fieldMeanings.length > 0
    ? `
What the fields in the results mean (use these words, not your own guess):
${fieldMeanings.map((m) => `- ${m}`).join('\n')}
`
    : ''
}${
  notes.length > 0
    ? `
How this data was fetched (tell the reader where it matters):
${notes.map((n) => `- ${n}`).join('\n')}
`
    : ''
}
Please explain what this data tells us in answer to the user's question. Format your response in Markdown with appropriate headers, lists, and formatting for readability.`;

    const explanation = await inLlmStep('explain', () =>
      lmStudio.complete(
        model,
        userPrompt,
        systemPrompt,
        this.EXPLAIN_TEMPERATURE,
        this.MAX_TOKENS,
      ),
    );

    return explanation.trim();
  }

  /**
   * Evaluate if the response adequately answers the question
   */
  async evaluateResponse(
    originalQuestion: string,
    explanation: string,
    allData: any[],
    model: string,
  ): Promise<{
    score: number;
    isComplete: boolean;
    missingInfo?: string;
    suggestedFollowup?: string;
    askUser?: string;
  }> {
    const systemPrompt = `You are a quality evaluator for question-answering systems. Your job is to determine if a response adequately answers the user's original question.

WHAT YOU ARE JUDGING:
- Only whether the data that was fetched, and the explanation written from it,
  answer the question that was asked.
- If the query fetched the right records and the explanation answers from them,
  the answer is COMPLETE. Score it 7 or higher, even if you would have phrased
  it differently.
- Do NOT ask to verify, double-check, re-confirm or re-fetch data that is already
  in the results. The data comes straight from the database; it is not in doubt.
  "Verify the data for James" or "provide the full list to make sure" are not
  missing information. They have caused several pointless extra queries after a
  correct first answer.

WHEN IT IS NOT COMPLETE:
1. If more DATA would answer it, put an instruction for the next database query
   in suggested_followup - what to fetch, not a question for a person.
2. If results are empty for a person's name, the next query should search by
   LAST NAME ONLY (names are often nicknames or misspelled: "Dan" is stored as
   "Daniel"). Say that in suggested_followup.
3. If the question cannot be answered without the user clarifying something -
   an ambiguous name, an unclear time period - put the question for the USER in
   ask_user and leave suggested_followup empty. Nothing else will be queried.
   Never put a question meant for the user into suggested_followup: it gets run
   as a database query, and "check if the names are spelled correctly" once
   fetched every user in the school.`;

    const isEmpty =
      allData.length === 0 ||
      (allData.length === 1 &&
        (JSON.stringify(allData[0]).length < 50 ||
          JSON.stringify(allData[0]) === '{}' ||
          (Array.isArray(allData[0]) && allData[0].length === 0)));

    const userPrompt = `Original Question: "${originalQuestion}"

Current Explanation:
${explanation}

Available Data Summary:
${JSON.stringify(allData, null, 2).substring(0, 2000)}
${
  isEmpty
    ? '\n⚠️ WARNING: The data appears to be empty or no results were found. Consider suggesting alternate search strategies.'
    : ''
}

Evaluate whether this explanation fully answers the original question. Use the evaluate_response tool.
${
  isEmpty
    ? 'IMPORTANT: Since no data was found, provide a suggested_followup with an alternative search (for a person: last name only), or ask_user if only the user can resolve it.'
    : ''
}`;

    const response = await inLlmStep('evaluate', () =>
      lmStudio.chatCompletionWithTools({
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        tools: [EVALUATE_RESPONSE_TOOL],
        tool_choice: 'required',
        temperature: 0.3,
        max_tokens: this.TOOL_STEP_MAX_TOKENS,
      }),
    );

    const choice = response.choices[0];
    if (
      !choice ||
      !choice.message.tool_calls ||
      choice.message.tool_calls.length === 0
    ) {
      // If evaluation fails, assume it's complete
      return { score: 7, isComplete: true };
    }

    const toolCall = choice.message.tool_calls[0];
    if (!toolCall) {
      return { score: 7, isComplete: true };
    }

    const args = this.parseToolArguments(toolCall.function.arguments);
    if (!args || typeof args !== 'object') {
      // Unparseable evaluation - assume it's complete rather than failing the request
      return { score: 7, isComplete: true };
    }

    console.log(
      `Evaluation - Score: ${args.score}/10, Complete: ${args.is_complete}`,
    );
    if (!args.is_complete) {
      console.log(`Missing: ${args.missing_information}`);
      console.log(
        `Suggested followup: ${args.suggested_followup || '(none provided)'}`,
      );
    }

    // A question for the user ends the loop; nothing below applies.
    const askUser =
      typeof args.ask_user === 'string' && args.ask_user.trim()
        ? args.ask_user.trim()
        : undefined;
    if (!args.is_complete && askUser) {
      console.log(`? Needs the user: ${askUser}`);
      return {
        score: args.score,
        isComplete: false,
        missingInfo: args.missing_information,
        askUser,
      };
    }

    // If incomplete but no followup provided, generate one based on missing info
    let suggestedFollowup = args.suggested_followup;
    if (!args.is_complete && !suggestedFollowup) {
      if (args.missing_information) {
        // Try to create a followup from the missing information
        suggestedFollowup = `Find ${args.missing_information.toLowerCase()}`;
      } else {
        // Generic followup if we can't determine what's missing
        suggestedFollowup = `Search for more information related to: ${originalQuestion}`;
      }
      console.log(`⚠️ Generated fallback followup: ${suggestedFollowup}`);
    }

    return {
      score: args.score,
      isComplete: args.is_complete,
      missingInfo: args.missing_information,
      suggestedFollowup,
    };
  }

  /**
   * Explain, and if the server says the prompt does not fit its context, try
   * again with half as much result data - at most MAX_CONTEXT_RETRIES times.
   *
   * The character budget is an estimate and tokenisation varies by model and by
   * what the JSON contains. When the estimate is wrong the old behaviour was to
   * fail the whole question (three times in a row, for the same question).
   */
  private async explainWithinContext(
    question: string,
    queries: string,
    combinedData: any,
    model: string,
    truncationLimit: number,
    notes: string[] = [],
  ): Promise<string> {
    let limit = truncationLimit;
    for (let attempt = 0; ; attempt++) {
      const dataToExplain = this.truncateResults(combinedData, limit);
      this.lastExplainLimit = limit;
      try {
        return await this.explainResults(
          question,
          queries,
          dataToExplain,
          model,
          limit,
          notes,
        );
      } catch (error) {
        if (!isContextOverflowError(error) || attempt >= this.MAX_CONTEXT_RETRIES) {
          throw error;
        }
        const halved = Math.max(1000, Math.floor(limit / 2));
        if (halved >= limit) throw error;
        console.warn(
          `⚠️ Explanation prompt did not fit the model's context; retrying with ${halved} chars of results instead of ${limit}.`,
        );
        limit = halved;
      }
    }
  }

  /**
   * When a name filter typed by the user matched nobody, run the query again
   * with a looser name: the last word ("Dan Griffith" -> "Griffith"), and if
   * that still finds nobody, a prefix of it ("Chitamber" -> "Chitam", which
   * finds "Chitambar"). Returns null when nothing needed relaxing or relaxing
   * found nobody either, so the original (empty) result stands.
   */
  private async relaxUnmatchedNames(
    query: string,
    variables: Record<string, any> | undefined,
    data: any,
  ): Promise<{ query: string; data: any; note: string; described: string } | null> {
    const unmatched = unmatchedNameLiterals(query, data);
    if (unmatched.length === 0) return null;

    for (const level of [1, 2] as const) {
      const replacements = new Map<string, string>();
      for (const literal of unmatched) {
        const looser = relaxNameLiteral(literal, level);
        if (looser) replacements.set(literal, looser);
      }
      if (replacements.size === 0) continue;

      const relaxedQuery = rewriteNameLiterals(query, replacements);
      if (relaxedQuery === query) continue;

      try {
        const result = await this.runGraphql({ query: relaxedQuery, variables });
        if (result.errors?.length || !result.data) continue;

        const names = collectNames(result.data).map((n) => n.toLowerCase());
        const found = [...replacements.values()].some((term) =>
          names.some((n) => n.includes(term.toLowerCase())),
        );
        if (!found) continue;

        const described = [...replacements.entries()]
          .map(([from, to]) => `"${from}" -> "${to}"`)
          .join(', ');
        return {
          query: relaxedQuery,
          data: result.data,
          described,
          note: `no exact match for the name as typed, so it was searched more loosely (${described}). Pick the person who matches the question, and say which record was used`,
        };
      } catch (error) {
        console.warn('Relaxed name query failed, keeping the original result:', error);
      }
    }
    return null;
  }

  /**
   * Calculate dynamic truncation limit based on model context length
   */
  private calculateTruncationLimit(modelContextLength?: number): number {
    if (!modelContextLength || modelContextLength === 0) {
      // Use default if context length unknown
      return this.MAX_RESULT_CHARS;
    }

    // Reserve space for:
    // - System prompt (~2000 tokens)
    // - User prompt/question (~200 tokens)
    // - GraphQL query (~500 tokens)
    // - LLM response, thinking included (MAX_TOKENS)
    // - Safety buffer (20%)
    const reservedTokens = 2000 + 200 + 500 + this.MAX_TOKENS;
    const safetyBuffer = 0.2; // 20% buffer
    const availableTokens = modelContextLength - reservedTokens;
    const tokensForResults = availableTokens * (1 - safetyBuffer);

    // 2 characters per token. The 4:1 rule of thumb is for prose; this budget
    // is spent on JSON, which is dense in quotes, braces, ids and timestamps and
    // tokenizes far worse. 3:1 was used here until a December callbacks
    // question measured it: 53,126 characters of results became a 38,584-token
    // request (about 1.9 characters per token once the rest of the prompt is
    // subtracted) against a 32,768-token context, and the server rejected it
    // three times. Overestimating means the request is rejected outright rather
    // than merely truncated, so the error is one-sided and the estimate should
    // be too. processQuery also retries with half the data if it still overflows.
    const maxChars = Math.max(
      1000,
      Math.floor(tokensForResults * this.CHARS_PER_TOKEN),
    );

    console.log(
      `Dynamic truncation: context=${modelContextLength}, available=${tokensForResults} tokens, maxChars=${maxChars}`,
    );

    return maxChars;
  }

  /**
   * Questions scoped to a PBIS collection period cannot be expressed at all
   * without the run dates, and the model has repeatedly answered them by
   * inventing a calendar date instead. Fetching the dates up front costs one
   * GraphQL call and no model call, and it means the first generated query
   * already has a real range to work with rather than spending a lookup hop to
   * get one.
   *
   * Deliberately narrow. This runs before anything else on every request, so a
   * loose pattern would put an extra query on questions that have nothing to do
   * with collections.
   */
  private readonly COLLECTION_SCOPED =
    /\b(?:last|this|latest|current|previous)\s+(?:\w+\s+){0,2}collection\b|\bcollection\s+(?:period|run)\b/i;

  /**
   * "This week's cards" means the current collection period here, not a calendar
   * week - the same ambiguity as "last collection", and the prompt already says
   * so. Seeding it needs both halves: the week wording AND a sign the question
   * is about cards. "How many callbacks were assigned this week" really does
   * mean a calendar week, and should not drag the collection dates in.
   */
  private readonly WEEK_SCOPED = /\b(?:this|last|past)\s+week\b/i;
  private readonly CARD_SUBJECT = /\b(?:card|cards|pbis)\b/i;

  /**
   * Words that carry no question. A message made up entirely of these has
   * nothing to look up, and running the full loop on it produced the worst
   * behaviour in the pipeline: "hi" ran all four iterations, returned no
   * evaluation score, and concluded that no users were returned when there were
   * 678.
   *
   * Deliberately contains no domain words, so any real question has at least one
   * token outside this set and never matches. Refusing a real question here
   * would be far worse than running the loop on a greeting.
   */
  private static readonly CONTENTLESS_TOKENS = new Set([
    'hi', 'hii', 'hiya', 'hello', 'helo', 'hey', 'heya', 'yo', 'howdy',
    'greetings', 'sup', 'good', 'morning', 'afternoon', 'evening', 'night',
    'thanks', 'thank', 'thx', 'ty', 'cheers', 'please', 'pls',
    'ok', 'okay', 'k', 'cool', 'nice', 'great', 'awesome', 'sure',
    'yes', 'yeah', 'yep', 'no', 'nope', 'maybe',
    'test', 'testing', 'hm', 'hmm', 'huh', 'lol',
    'bye', 'goodbye', 'later', 'you', 'u', 'a', 'the',
  ]);

  /**
   * True when the message is only greeting or pleasantry tokens, so there is
   * nothing to query.
   */
  private hasNoAnswerableContent(question: string): boolean {
    const tokens = question
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter(Boolean);

    if (tokens.length === 0) return true;
    return tokens.every((t) =>
      QueryGeneratorService.CONTENTLESS_TOKENS.has(t),
    );
  }

  private async seedCollectionDates(
    question: string,
  ): Promise<PriorStep | null> {
    const scoped =
      this.COLLECTION_SCOPED.test(question) ||
      (this.WEEK_SCOPED.test(question) && this.CARD_SUBJECT.test(question));
    if (!scoped) return null;

    const query =
      'query { pbisCollectionDates(orderBy: { collectionDate: desc }, take: 2) { id collectionDate } }';

    try {
      const result = await this.runGraphql({ query });
      if (result.errors?.length || !result.data) {
        console.warn(
          'Collection date prefetch failed, continuing without it:',
          result.errors?.map((e) => e.message).join(', '),
        );
        return null;
      }
      console.log('Seeded collection dates:', JSON.stringify(result.data));
      return {
        query,
        data: result.data,
        note: 'fetched automatically because the question is scoped to a collection period',
      };
    } catch (error) {
      // A failed prefetch must not fail the question. Without it the model is
      // back to where it was, which the prompt already covers.
      console.warn('Collection date prefetch threw, continuing without it:', error);
      return null;
    }
  }

  /**
   * Complete flow with iterative refinement: Generate query, execute, evaluate, and refine if needed
   */
  async processQuery(
    question: string,
    model: string,
    userId?: string,
    userName?: string,
  ): Promise<ProcessQueryResult & { diagnostics: QueryDiagnostics }> {
    const started = Date.now();
    const diagnostics: QueryDiagnostics = {
      totalMs: 0,
      schemaModes: [],
      relaxedNames: [],
      llmCalls: [],
      graphqlCalls: [],
    };
    this.diagnostics = diagnostics;
    try {
      const result = await recordLlmCalls(diagnostics.llmCalls, () =>
        this.runQuery(question, model, diagnostics, userId, userName),
      );
      diagnostics.totalMs = Date.now() - started;
      return { ...result, diagnostics };
    } catch (error) {
      // Failures are where the timings matter most; the mutation saves them
      // with the failed chat.
      diagnostics.totalMs = Date.now() - started;
      if (error && typeof error === 'object') {
        (error as { diagnostics?: QueryDiagnostics }).diagnostics = diagnostics;
      }
      throw error;
    } finally {
      this.diagnostics = undefined;
    }
  }

  // The result-character limit the last explanation was actually given, which
  // is lower than the one asked for when explainWithinContext had to halve it.
  private lastExplainLimit = 0;

  // The question currently being answered, for runGraphql. One service is
  // created per request (createQueryGenerator), so this is never shared.
  private diagnostics?: QueryDiagnostics;

  private async runGraphql(request: {
    query: string;
    variables?: Record<string, any>;
  }) {
    const started = Date.now();
    let ok = false;
    try {
      const result = await this.graphql.query(request);
      ok = !result.errors?.length;
      return result;
    } finally {
      this.diagnostics?.graphqlCalls.push({ ms: Date.now() - started, ok });
    }
  }

  private async runQuery(
    question: string,
    model: string,
    diagnostics: QueryDiagnostics,
    userId?: string,
    userName?: string,
  ): Promise<ProcessQueryResult> {
    // Get model context length for dynamic truncation
    let modelContextLength: number | undefined;
    try {
      const models = await lmStudio.getModelsWithLimits();
      const currentModel = models.find((m) => m.id === model);
      // loaded_context_length first. max_context_length is what the model can
      // do, not what it is being served at, and the two differ by a lot:
      // gpt-oss-120b reports 131072 while loaded at 47952. Sizing against the
      // maximum produced "n_keep: 66341 >= n_ctx: 48128" and failed the whole
      // question.
      modelContextLength =
        currentModel?.loaded_context_length || currentModel?.max_context_length;
      console.log(
        `Model ${model} context length: ${modelContextLength || 'unknown'}` +
          (currentModel?.loaded_context_length
            ? ` (loaded; max ${currentModel.max_context_length})`
            : ''),
      );
    } catch (error) {
      console.warn('Could not fetch model context length:', error);
    }
    diagnostics.contextLength = modelContextLength;

    // Nothing to look up: answer directly rather than spending four model
    // calls discovering that a greeting has no data behind it.
    if (this.hasNoAnswerableContent(question)) {
      console.log('Question has no answerable content; skipping the loop.');
      return {
        query: '',
        reasoning: 'The message contained no question to answer.',
        data: null,
        explanation:
          "I did not find a question in that. Ask me about the data in the school system and I will look it up - for example: who gave the most PBIS cards in the last collection, which students have open callbacks, or how many cards a particular student has received.",
        iterations: 0,
      };
    }

    let currentQuestion = question;
    let allQueries: string[] = [];
    let allData: any[] = [];
    // What has already run, carried into every generation prompt. This is what
    // lets step two use step one's result instead of re-deriving it from prose.
    const priorSteps: PriorStep[] = [];
    // Normalised text of every query already executed, so a refinement that
    // circles back to one can be spotted before it costs anything.
    const executedQueries = new Set<string>();
    // Notes the explanation needs about how data was fetched (loosened names).
    const fetchNotes: string[] = [];
    let finalExplanation = '';
    let iteration = 0;
    let lookupHops = 0;
    let totalSteps = 0;

    const seeded = await this.seedCollectionDates(question);
    if (seeded) priorSteps.push(seeded);

    while (iteration < this.MAX_ITERATIONS) {
      iteration++;
      totalSteps++;
      console.log(
        `\n=== Step ${totalSteps} (refinement ${iteration}/${this.MAX_ITERATIONS}, lookups ${lookupHops}/${this.MAX_LOOKUP_HOPS}) ===`,
      );
      console.log(`Question: ${currentQuestion}`);

      // Step 1: Generate GraphQL query
      let generated: {
        query: string;
        variables?: Record<string, any>;
        reasoning: string;
        needsFollowup: boolean;
        followupReason?: string;
        schemaMode?: 'full' | 'identified';
      };
      try {
        generated = await this.generateQuery(
          currentQuestion,
          model,
          userId,
          userName,
          priorSteps,
          modelContextLength,
        );
        if (generated.schemaMode) diagnostics.schemaModes.push(generated.schemaMode);
      } catch (error) {
        // A follow-up iteration failing shouldn't throw away the answer we
        // already built from earlier iterations.
        if (allData.length > 0 && finalExplanation) {
          console.warn(
            `⚠️ Follow-up query generation failed on iteration ${iteration}, returning earlier results:`,
            error,
          );
          iteration -= 1; // this iteration produced nothing
          break;
        }
        throw error;
      }

      const { query, variables, reasoning } = generated;

      // A refinement that produces a query already run is not a refinement.
      // Observed in production: the evaluator scored an answer below the
      // threshold, asked for a follow-up, got back a byte-identical query, and
      // then scored the identical result an 8. Executing and explaining it
      // again costs two model calls and cannot change the answer.
      const normalized = query.replace(/\s+/g, ' ').trim();
      if (executedQueries.has(normalized) && finalExplanation) {
        console.log(
          '↺ Refinement produced a query that has already run; keeping the current answer.',
        );
        iteration -= 1; // this pass produced nothing
        break;
      }
      executedQueries.add(normalized);

      allQueries.push(query);
      console.log('Generated query:', query);

      // Step 2: Execute the query
      const result = await this.runGraphql({ query, variables });
      console.log('Result:', result);
      if (result.errors) {
        // Check if it's a parse or validation error that we might be able to fix.
        // Parse failures mean the document never made it past the tokenizer, so
        // nothing downstream was even analysed - they are worth a retry too.
        // A parse or validation error means the document never ran, so nothing
        // resolved and there is no path. An execution error happens inside a
        // resolver and always carries the path it failed at. That distinction
        // holds regardless of who formats the error, which matters because
        // Apollo used to add extensions.code over HTTP and in-process
        // execution does not - relying on the code silently stopped every
        // "Cannot query field" from being retried once the pipeline moved
        // in-process.
        const isQueryShapeError = (e: any) => !e.path || e.path.length === 0;

        const retryableError = result.errors.find(
          (e) =>
            isQueryShapeError(e) ||
            e.extensions?.code === 'GRAPHQL_PARSE_FAILED' ||
            e.extensions?.code === 'GRAPHQL_VALIDATION_FAILED' ||
            e.message.includes('Syntax Error') ||
            e.message.includes('conflict') ||
            e.message.includes('differing arguments') ||
            e.message.includes('is not defined by type') ||
            e.message.includes('Cannot query field') ||
            e.message.includes('UserWhereUniqueInput'),
        );

        // If it's a retryable error and we have iterations left, retry with error context
        if (retryableError && iteration < this.MAX_ITERATIONS) {
          console.log(
            `⚠️ GraphQL ${
              retryableError.message.includes('Syntax Error')
                ? 'parse'
                : 'validation'
            } error detected, retrying with error context...`,
          );
          console.log('Error:', retryableError.message);

          // Build specific error guidance based on error type
          let errorGuidance = '';
          if (
            retryableError.extensions?.code === 'GRAPHQL_PARSE_FAILED' ||
            retryableError.message.includes('Syntax Error')
          ) {
            const loc = retryableError.locations?.[0];
            const where = loc
              ? ` The parser stopped at line ${loc.line}, column ${loc.column}.`
              : '';
            errorGuidance = `CRITICAL: Your query is not valid GraphQL - it failed to parse, so none of it ran.${where} Common causes: unbalanced { } or ( ), a trailing comma, a missing field name, or the query being cut off before it finished. Rewrite the whole query from scratch as ONE complete, syntactically valid query operation. Do not send a fragment or a partial query.`;
          } else if (retryableError.message.includes('UserWhereUniqueInput')) {
            errorGuidance = `CRITICAL ERROR: You used user (singular) with fields that don't exist in UserWhereUniqueInput. UserWhereUniqueInput ONLY accepts unique fields like { id: "..." }. When filtering by name, isStaff, isStudent, or any non-unique field, you MUST use users (plural) instead. Also, "teacher" in a question usually means any employee, so prefer isStaff unless the question specifically means classroom teachers.`;
          } else if (
            retryableError.message.includes('conflict') ||
            retryableError.message.includes('differing arguments')
          ) {
            // Extract the field name from the error message
            const fieldMatch = retryableError.message.match(/Fields "(\w+)"/);
            const fieldName = fieldMatch ? fieldMatch[1] : 'the same field';
            errorGuidance = `CRITICAL: You queried "${fieldName}" multiple times with different arguments. GraphQL requires aliases when querying the same field multiple times. Use descriptive aliases like "first: ${fieldName}(...)" and "second: ${fieldName}(...)" or more descriptive names based on the filter (e.g., "students: users(...)" and "staff: users(...)").`;
          } else if (
            retryableError.message.includes('is not defined by type')
          ) {
            errorGuidance = `The field you used doesn't exist in that input type. Check the schema and use the correct field name and input type. Remember: user (singular) only accepts unique fields like id, while users (plural) accepts filtering fields.`;
          } else if (retryableError.message.includes('Cannot query field')) {
            const m = retryableError.message.match(
              /Cannot query field "(\w+)" on type "(\w+)"/,
            );
            const field = m ? m[1] : 'that field';
            const onType = m ? m[2] : 'that type';
            errorGuidance = `CRITICAL: "${field}" does not exist on type "${onType}". Do not guess field names. Look at the "${onType}" type in the schema you were given and use only the fields listed there. The schema you see is the complete set of what you may query - if something is not in it, it is not available and you should answer using what is, or say the data is not available.`;
          }

          // Update the question to include the error context
          currentQuestion = `${currentQuestion}\n\nIMPORTANT: The previous query failed with this error: "${retryableError.message}". ${errorGuidance} Please fix the query to resolve this issue.`;
          continue; // Retry with updated question
        }

        // Otherwise, throw the error
        throw new Error(
          `GraphQL query failed: ${result.errors
            .map((e) => e.message)
            .join(', ')}`,
        );
      }

      // A name the user typed that matched nobody is retried by last name,
      // then by a prefix of it, before the model ever sees the empty result.
      // Both models tested failed "Dan Griffith" (stored "Daniel Griffith");
      // the evaluator then either gave up or asked the user to check the
      // spelling, which ran as a query that fetched every user.
      let stepQuery = query;
      let stepData = result.data;
      let stepNote: string | undefined;
      const relaxed = await this.relaxUnmatchedNames(query, variables, result.data);
      if (relaxed) {
        stepQuery = relaxed.query;
        stepData = relaxed.data;
        stepNote = relaxed.note;
        fetchNotes.push(relaxed.note);
        diagnostics.relaxedNames.push(relaxed.described);
        allQueries[allQueries.length - 1] = stepQuery;
        executedQueries.add(stepQuery.replace(/\s+/g, ' ').trim());
        console.log(`↪ ${relaxed.note}`);
      }

      allData.push(stepData);
      priorSteps.push({ query: stepQuery, data: stepData, note: stepNote });

      // Step 2b: The model said this query only fetched something it needed
      // before it could answer. Loop immediately with the result in context and
      // skip explain and evaluate, which have nothing to work with yet.
      //
      // This is the distinction that makes the loop agentic: "the evaluator
      // judged this inadequate" and "I know I need a value before I can answer"
      // are different signals, and only the second one is the model's own.
      if (generated.needsFollowup) {
        if (lookupHops < this.MAX_LOOKUP_HOPS) {
          // A lookup is not a refinement. Give the refinement budget back and
          // spend from the lookup allowance instead, so a question needing two
          // values up front still gets its full set of refinement passes.
          iteration--;
          lookupHops++;
          console.log(
            `→ Lookup ${lookupHops}/${this.MAX_LOOKUP_HOPS}: ${
              generated.followupReason || 'no reason given'
            }`,
          );
          currentQuestion = `${question}

You have already fetched a value you needed before you could answer${
            generated.followupReason ? `: ${generated.followupReason}` : ''
          }. Its result is in the steps above. Use that value and write the query that answers the question. Do not set needs_followup again unless you genuinely need another value first.`;
          continue;
        }
        console.warn(
          `⚠️ Model asked for another lookup but the ${this.MAX_LOOKUP_HOPS}-hop budget is spent; answering with what it has.`,
        );
      }

      // Step 3: Generate explanation with all accumulated data
      // Important: Truncate combined data to avoid token overflow
      let combinedData =
        allData.length === 1 ? allData[0] : { iteration_results: allData };

      // Calculate dynamic truncation limit based on model context
      const truncationLimit = this.calculateTruncationLimit(modelContextLength);

      finalExplanation = await this.explainWithinContext(
        question, // Use original question
        allQueries.join('\n---\n'),
        combinedData,
        model,
        truncationLimit,
        fetchNotes,
      );

      // Step 3b: Some answers need no evaluation. Its only use is to find a
      // reason to query again, and on these it has found bad ones ("verify the
      // data") far more often than good ones.
      const skipReason = evaluationSkipReason({
        firstPass: iteration === 1,
        query: stepQuery,
        data: stepData,
        loosenedName: !!stepNote && fetchNotes.includes(stepNote),
        resultChars: JSON.stringify(combinedData ?? null).length,
        truncationLimit: Math.min(truncationLimit, this.lastExplainLimit || truncationLimit),
      });
      if (skipReason) {
        console.log(`✓ Skipping evaluation: ${skipReason}`);
        diagnostics.evaluationSkipped = skipReason;
        return {
          query: allQueries.join('\n---\n'),
          variables,
          reasoning,
          data: combinedData,
          explanation: finalExplanation,
          iterations: totalSteps,
        };
      }

      // Step 4: Evaluate if we have a complete answer
      if (iteration < this.MAX_ITERATIONS) {
        const evaluation = await this.evaluateResponse(
          question,
          finalExplanation,
          allData,
          model,
        );

        // Models still put questions for the user into suggested_followup
        // despite the ask_user field. Recognise the obvious ones so they are
        // shown to the user, not executed.
        const askUser =
          evaluation.askUser ||
          (evaluation.suggestedFollowup &&
          isQuestionForUser(evaluation.suggestedFollowup)
            ? evaluation.suggestedFollowup
            : undefined);

        if (
          !evaluation.isComplete &&
          evaluation.score < this.MIN_SCORE_THRESHOLD &&
          askUser
        ) {
          console.log('? Stopping to ask the user instead of querying again.');
          return {
            query: allQueries.join('\n---\n'),
            variables,
            reasoning,
            data: combinedData,
            explanation: `${finalExplanation}\n\n---\n\n**To answer this fully I need one thing from you:** ${askUser}`,
            iterations: totalSteps,
            evaluationScore: evaluation.score,
          };
        }

        // "Verify the data" is not missing information: the data came from the
        // database. Observed with Gemma: a correct first answer scored 1/10
        // with "can you verify the data for James", then three more passes
        // that ended in the same answer.
        const onlyWantsVerification =
          !evaluation.isComplete &&
          !!evaluation.suggestedFollowup &&
          isVerificationRequest(evaluation.suggestedFollowup) &&
          !isEmptyResult(stepData);

        // If complete or score is good enough, stop
        if (
          evaluation.isComplete ||
          evaluation.score >= this.MIN_SCORE_THRESHOLD ||
          onlyWantsVerification
        ) {
          if (onlyWantsVerification) {
            console.log(
              `✓ Evaluator only asked to verify data already fetched ("${evaluation.suggestedFollowup}"); keeping the answer.`,
            );
          }
          console.log(`✓ Answer is complete (score: ${evaluation.score}/10)`);
          return {
            query: allQueries.join('\n---\n'),
            variables,
            reasoning,
            data: combinedData,
            explanation: finalExplanation,
            // Total model-driven steps, lookups included, so the persisted
            // count reflects what the answer actually cost.
            iterations: totalSteps,
            evaluationScore: evaluation.score,
          };
        }

        // If not complete, prepare follow-up question
        if (evaluation.suggestedFollowup) {
          console.log(`↻ Needs refinement - following up...`);
          currentQuestion = evaluation.suggestedFollowup;
        } else {
          // Generate a fallback followup based on missing info
          if (evaluation.missingInfo) {
            currentQuestion = `Find ${evaluation.missingInfo.toLowerCase()}`;
            console.log(`↻ Generated fallback followup: ${currentQuestion}`);
          } else {
            // Last resort: try with isStudent filter if we haven't already
            const hasStudentFilter = allQueries.some((q) =>
              q.includes('isStudent'),
            );
            if (
              !hasStudentFilter &&
              question.toLowerCase().includes('student')
            ) {
              currentQuestion = `${question} (make sure to search for students only)`;
              console.log(`↻ Adding student filter to followup`);
            } else {
              console.log(`⚠ Incomplete but no clear followup - stopping`);
              break;
            }
          }
        }
      }
    }

    console.log(
      `✓ Loop finished after ${totalSteps} step(s): ${iteration} refinement(s), ${lookupHops} lookup(s)`,
    );

    // Return final results
    const combinedData =
      allData.length === 1 ? allData[0] : { iteration_results: allData };
    return {
      query: allQueries.join('\n---\n'),
      variables: undefined,
      reasoning: 'Multi-step query process',
      data: combinedData,
      explanation: finalExplanation,
      iterations: totalSteps,
    };
  }
}

// ---------------------------------------------------------------------------
// Pure helpers. Exported for the tests; nothing here talks to the model or the
// database.
// ---------------------------------------------------------------------------

/**
 * Field descriptions from the schema for the fields a query selects, so the
 * explanation can say what a number actually counts. Takes the first two
 * sentences of each description and, for a *Count field, says whether this
 * query filtered it or it covers all time.
 */
export function describeQueryFields(
  query: string,
  schema: string,
  limit = 12,
): string[] {
  const descriptions = new Map<string, string>();
  const re = /"""\s*([^]*?)\s*"""\s*\n\s*(\w+)\s*[(:]/g;
  for (let m; (m = re.exec(schema)); ) {
    const [, text, field] = m;
    if (!field || !text || descriptions.has(field)) continue;
    const sentences = text.replace(/\s+/g, ' ').match(/[^.!?]+[.!?]+/g) ?? [text];
    descriptions.set(field, sentences.slice(0, 2).join('').trim().slice(0, 300));
  }

  // Selected field names: identifiers that are not argument keys (followed by
  // ":") or inside quoted values.
  const withoutStrings = query.replace(/"(?:[^"\\]|\\.)*"/g, '""');
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of withoutStrings.matchAll(/\b([A-Za-z_]\w*)\b(?!\s*:)/g)) {
    const field = m[1]!;
    if (seen.has(field) || !descriptions.has(field)) continue;
    seen.add(field);
    let line = `${field}: ${descriptions.get(field)}`;
    if (/Count$/.test(field)) {
      const called = new RegExp(`\\b${field}\\s*\\(`).test(withoutStrings);
      line += called
        ? ' (this query passed a filter; say what it covers)'
        : ' (this query passed NO filter, so this count covers ALL TIME)';
    }
    out.push(line);
    if (out.length >= limit) break;
  }
  return out;
}

/** The schema without its Mutation type, which the pipeline may never use. */
export function withoutMutationType(schema: string): string {
  return schema.replace(/^type Mutation\b[^]*?^}\s*$/m, '').trim() + '\n';
}

/**
 * Why evaluation can be skipped for this answer, or null when it should run.
 *
 * Only for a first pass whose numbers came from the database: a *Count field,
 * on a result that is not empty and was explained in full. Evaluation exists to
 * catch an answer that needs another query, and that is not this one. A name
 * that had to be loosened still goes to evaluation, since the record picked
 * may not be the one meant.
 */
export function evaluationSkipReason(input: {
  firstPass: boolean;
  query: string;
  data: any;
  loosenedName: boolean;
  resultChars: number;
  truncationLimit: number;
}): string | null {
  if (!input.firstPass || input.loosenedName) return null;
  if (!/\b\w+Count\b/.test(input.query)) return null;
  if (isEmptyResult(input.data)) return null;
  if (input.resultChars > input.truncationLimit) return null;
  return 'first pass, counts computed by the database, complete result';
}

/** True for `contains: ""` (or equals/startsWith), which matches every row. */
export function hasEmptyStringFilter(query: string): boolean {
  return /\b(?:contains|equals|startsWith|endsWith)\s*:\s*""/.test(query);
}

// `name: { contains: "..."` - the shape the prompt teaches for name lookups.
const NAME_CONTAINS = /(\bname\s*:\s*\{\s*contains\s*:\s*)"([^"]*)"/g;

/** The strings a query searches `name` for, in order, without duplicates. */
export function nameLiterals(query: string): string[] {
  const out: string[] = [];
  for (const m of query.matchAll(NAME_CONTAINS)) {
    const literal = m[2].trim();
    if (literal && !out.includes(literal)) out.push(literal);
  }
  return out;
}

/** Every string value under a `name` key, anywhere in a result. */
export function collectNames(data: any): string[] {
  const out: string[] = [];
  const walk = (value: any) => {
    if (Array.isArray(value)) {
      value.forEach(walk);
    } else if (value && typeof value === 'object') {
      for (const [key, inner] of Object.entries(value)) {
        if (key === 'name' && typeof inner === 'string') out.push(inner);
        else walk(inner);
      }
    }
  };
  walk(data);
  return out;
}

/**
 * True when nothing came back: every top-level field is null or an empty list.
 * `{ users: [] }` and `{ a: [], b: null }` are empty; `{ count: 0 }` is not -
 * zero is an answer.
 */
export function isEmptyResult(data: any): boolean {
  if (data === null || data === undefined) return true;
  if (Array.isArray(data)) return data.length === 0;
  if (typeof data !== 'object') return false;
  const values = Object.values(data);
  if (values.length === 0) return true;
  return values.every(
    (v) => v === null || v === undefined || (Array.isArray(v) && v.length === 0),
  );
}

/**
 * Name literals in the query that nobody in the result matches. When the
 * result carries names, a literal is unmatched if no returned name contains
 * it. When it carries none (the query did not select name), only a completely
 * empty result counts as unmatched - otherwise rows came back and the filter
 * evidently worked.
 */
export function unmatchedNameLiterals(query: string, data: any): string[] {
  const literals = nameLiterals(query);
  if (literals.length === 0) return [];
  const names = collectNames(data).map((n) => n.toLowerCase());
  if (names.length === 0) return isEmptyResult(data) ? literals : [];
  return literals.filter(
    (literal) => !names.some((n) => n.includes(literal.toLowerCase())),
  );
}

/**
 * A looser version of a typed name. Level 1: the last word, when there is more
 * than one ("Dan Griffith" -> "Griffith"). Level 2: a prefix of the last word,
 * for misspellings, only for words long enough that the prefix still means
 * something ("Chitamber" -> "Chitam"). Null when there is nothing looser.
 */
export function relaxNameLiteral(literal: string, level: 1 | 2): string | null {
  const words = literal
    .trim()
    .split(/\s+/)
    .map((w) => w.replace(/['’]s$/i, '').replace(/[^\p{L}\p{N}'’-]/gu, ''))
    .filter(Boolean);
  if (words.length === 0) return null;
  const last = words[words.length - 1];

  if (level === 1) {
    return words.length > 1 ? last : null;
  }
  if (last.length < 6) return null;
  return last.slice(0, Math.max(4, last.length - 3));
}

/** Swap the given name literals in `name: { contains: "..."` filters. */
export function rewriteNameLiterals(
  query: string,
  replacements: Map<string, string>,
): string {
  return query.replace(NAME_CONTAINS, (whole, prefix: string, literal: string) => {
    const replacement = replacements.get(literal.trim());
    return replacement ? `${prefix}"${replacement}"` : whole;
  });
}

/** The server's "prompt is bigger than the loaded context" error, any wording. */
export function isContextOverflowError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return (
    message.includes('exceed_context_size_error') ||
    /exceeds the available context size/i.test(message) ||
    /n_keep\s*:\s*\d+\s*>=\s*n_ctx/i.test(message)
  );
}

/**
 * A follow-up that is really a question for the person asking: "Could you
 * please check if the names are spelled correctly", "did you mean ...".
 * Running one as a query is how every user in the school got fetched.
 */
export function isQuestionForUser(followup: string): boolean {
  return (
    /^\s*(?:could|can|would|will)\s+you\s+(?:please\s+)?(?:check|confirm|clarify|specify|tell\s+me|let\s+me\s+know)\b/i.test(
      followup,
    ) ||
    /\bspelled\s+correctly\b/i.test(followup) ||
    /\bdid\s+you\s+mean\b/i.test(followup)
  );
}

/**
 * A follow-up that only asks to re-check data already fetched: "can you verify
 * the data for James", "provide the full list ... to verify who has the most".
 * Not missing information - the data came straight from the database.
 */
export function isVerificationRequest(followup: string): boolean {
  return (
    /^\s*(?:(?:could|can|would)\s+you\s+(?:please\s+)?)?(?:verify|double[-\s]?check|re-?check|re-?confirm)\b/i.test(
      followup,
    ) || /\bto\s+(?:verify|double[-\s]?check|confirm)\b/i.test(followup)
  );
}

// No singleton: each request builds its own instance around the caller's
// Keystone context.
export function createQueryGenerator(
  graphql: CallerScopedGraphQL,
): QueryGeneratorService {
  return new QueryGeneratorService(graphql);
}
