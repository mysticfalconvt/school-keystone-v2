// LM Studio client. Moved here from ../SchoolDashboard/lib/communicator so the
// backend owns the model calls directly.
import { AsyncLocalStorage } from 'node:async_hooks';

import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  LMStudioModelsResponse,
  LMStudioRestModel,
  LMStudioRestModelsResponse,
} from './types';

// OpenAI-compatible base URL for LM Studio (e.g. http://10.0.0.156:1234/v1).
// Required: the previous hard-coded private-IP fallback meant a missing or
// mistyped value failed as a connection timeout on someone else's network
// rather than as a configuration error.
const LM_STUDIO_ENDPOINT = process.env.LM_STUDIO_ENDPOINT;

function requireEndpoint(): string {
  if (!LM_STUDIO_ENDPOINT) {
    throw new Error(
      'LM_STUDIO_ENDPOINT is not configured. Set it to the OpenAI-compatible base URL of your LM Studio server, e.g. http://10.0.0.156:1234/v1',
    );
  }
  return LM_STUDIO_ENDPOINT;
}

// The model every Communicator request uses.
//
// Users used to pick this from a dropdown, which existed while different models
// were being trialled. In practice one model is always the one loaded on the
// LLM box, so the choice was noise that let a user pick something unloaded and
// get a confusing failure. It is configuration now, not a user decision.
// The resolved value is still recorded on each CommunicatorChat, so the history
// shows which model produced any given answer.
// Matches what the LLM box loads as its main model since 2026-12-30. Production
// sets COMMUNICATOR_MODEL explicitly, so this only matters when it is unset.
const DEFAULT_COMMUNICATOR_MODEL = 'mistralai/mistral-5-nano-preview';

/** One model request, as recorded on the chat's diagnostics. */
export interface LlmCallRecord {
  step: string;
  ms: number;
  maxTokens?: number;
  promptTokens?: number;
  completionTokens?: number;
  finishReason?: string;
  error?: string;
}

// Per-request call log. The client is a process-wide singleton serving
// concurrent questions, so the log cannot live on it; AsyncLocalStorage keeps
// each question's calls with that question.
const callLog = new AsyncLocalStorage<{ calls: LlmCallRecord[]; step: string }>();

/** Run fn with every model request it makes appended to calls. */
export function recordLlmCalls<T>(
  calls: LlmCallRecord[],
  fn: () => Promise<T>,
): Promise<T> {
  return callLog.run({ calls, step: 'other' }, fn);
}

/** Label the model requests fn makes. No-op outside recordLlmCalls. */
export function inLlmStep<T>(step: string, fn: () => Promise<T>): Promise<T> {
  const store = callLog.getStore();
  return store ? callLog.run({ calls: store.calls, step }, fn) : fn();
}

export function getCommunicatorModel(): string {
  const configured = process.env.COMMUNICATOR_MODEL?.trim();
  return configured || DEFAULT_COMMUNICATOR_MODEL;
}

export class LMStudioClient {
  // Resolved lazily, not in the constructor: this class is exported as a
  // singleton, so throwing at construction would take the whole server down at
  // import time instead of failing the one request that needs it.
  private get baseUrl(): string {
    return requireEndpoint();
  }

  // REST API endpoint doesn't use the /v1 prefix, so strip it if present
  private get restApiBaseUrl(): string {
    return this.baseUrl.replace(/\/v1\/?$/, '');
  }

  /**
   * Get available models from LM Studio (OpenAI-compatible endpoint)
   * Returns empty array if LM Studio is down
   */
  async getModels(): Promise<LMStudioModelsResponse['data']> {
    try {
      const response = await fetch(`${this.baseUrl}/models`, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
      });

      if (!response.ok) {
        console.error('LM Studio models request failed:', response.statusText);
        return [];
      }

      const data = (await response.json()) as LMStudioModelsResponse;
      return data.data || [];
    } catch (error) {
      console.error('Failed to fetch models from LM Studio:', error);
      return [];
    }
  }

  /**
   * Get available models with token limits from LM Studio REST API
   * Uses the /api/v0/models endpoint which includes max_context_length
   * Falls back to OpenAI-compatible endpoint if REST API fails
   */
  async getModelsWithLimits(): Promise<LMStudioRestModel[]> {
    try {
      // Try LM Studio REST API endpoint first (includes token limits)
      // REST API doesn't use /v1 prefix
      const response = await fetch(`${this.restApiBaseUrl}/api/v0/models`, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
      });
      if (response.ok) {
        const data = (await response.json()) as LMStudioRestModelsResponse;
        return data.data || [];
      }

      // Fallback to OpenAI-compatible endpoint if REST API not available
      console.warn(
        'LM Studio REST API not available, falling back to OpenAI-compatible endpoint',
      );
      const openaiModels = await this.getModels();
      // Convert to REST format without token limits
      return openaiModels.map((model) => ({
        id: model.id,
        object: model.object,
        type: 'llm',
        max_context_length: 0, // Unknown from OpenAI-compatible endpoint
      }));
    } catch (error) {
      console.error(
        'Failed to fetch models with limits from LM Studio:',
        error,
      );
      // Fallback to OpenAI-compatible endpoint
      try {
        const openaiModels = await this.getModels();
        return openaiModels.map((model) => ({
          id: model.id,
          object: model.object,
          type: 'llm',
          max_context_length: 0, // Unknown from OpenAI-compatible endpoint
        }));
      } catch (fallbackError) {
        console.error('Fallback also failed:', fallbackError);
        return [];
      }
    }
  }

  /**
   * Send a chat completion request to LM Studio
   */
  async chatCompletion(
    request: ChatCompletionRequest,
  ): Promise<ChatCompletionResponse> {
    const log = callLog.getStore();
    if (!log) return this.sendChatCompletion(request);

    const started = Date.now();
    try {
      const response = await this.sendChatCompletion(request);
      log.calls.push({
        step: log.step,
        ms: Date.now() - started,
        maxTokens: request.max_tokens,
        promptTokens: response.usage?.prompt_tokens,
        completionTokens: response.usage?.completion_tokens,
        finishReason: response.choices?.[0]?.finish_reason,
      });
      return response;
    } catch (error) {
      log.calls.push({
        step: log.step,
        ms: Date.now() - started,
        maxTokens: request.max_tokens,
        error: (error instanceof Error ? error.message : String(error)).slice(0, 300),
      });
      throw error;
    }
  }

  private async sendChatCompletion(
    request: ChatCompletionRequest,
  ): Promise<ChatCompletionResponse> {
    const response = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(request),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        `LM Studio request failed: ${response.statusText}. ${errorText}`,
      );
    }

    return (await response.json()) as ChatCompletionResponse;
  }

  /**
   * Helper method for simple text completions
   */
  async complete(
    model: string,
    prompt: string,
    systemPrompt?: string,
    temperature: number = 0.7,
    maxTokens?: number,
  ): Promise<string> {
    const messages = [];

    if (systemPrompt) {
      messages.push({ role: 'system' as const, content: systemPrompt });
    }

    messages.push({ role: 'user' as const, content: prompt });

    const response = await this.chatCompletionWithBudgetRetry({
      model,
      messages,
      temperature,
      ...(maxTokens && { max_tokens: maxTokens }),
    });

    return response.choices[0]?.message?.content || '';
  }

  /**
   * Chat completion with tool calling support
   */
  async chatCompletionWithTools(
    request: ChatCompletionRequest,
  ): Promise<ChatCompletionResponse> {
    return this.chatCompletionWithBudgetRetry(request);
  }

  /**
   * One retry, with double the max_tokens, when the reply was cut off by the
   * token limit before it produced anything usable.
   *
   * Reasoning models spend max_tokens on thinking before they write the answer
   * or the tool call, and the server counts both against the same limit. With
   * mistral-5-nano a query-generation step spent 998 of its 1000 tokens
   * thinking and stopped with finish_reason "length" and no tool call. The
   * caller saw "the model replied without calling the tool" and retried with
   * the same budget, which failed the same way. The model was not refusing; it
   * ran out of room.
   *
   * Only a reply that is both cut off AND empty is retried. A cut-off reply
   * with content (a long explanation) is still an answer.
   */
  async chatCompletionWithBudgetRetry(
    request: ChatCompletionRequest,
  ): Promise<ChatCompletionResponse> {
    const response = await this.chatCompletion(request);
    if (!request.max_tokens || !isEmptyBecauseOfLength(response, request)) {
      return response;
    }

    const doubled = Math.min(request.max_tokens * 2, MAX_RETRY_TOKENS);
    if (doubled <= request.max_tokens) return response;

    console.warn(
      `⚠️ Reply hit max_tokens (${request.max_tokens}) before finishing, most likely spent thinking. Retrying once with ${doubled}.`,
    );
    return this.chatCompletion({ ...request, max_tokens: doubled });
  }
}

// Ceiling for the doubled retry. High enough for a reasoning model's thinking
// plus a tool call; low enough that the retry still fits a 32k context next to
// a ~10k-token schema prompt.
const MAX_RETRY_TOKENS = 16000;

/**
 * True when the server stopped at max_tokens and the reply has nothing the
 * caller can use: no tool call when tools were offered, no text otherwise.
 */
export function isEmptyBecauseOfLength(
  response: ChatCompletionResponse,
  request: ChatCompletionRequest,
): boolean {
  const choice = response.choices?.[0];
  if (!choice || choice.finish_reason !== 'length') return false;
  if (request.tools && request.tools.length > 0) {
    return !choice.message?.tool_calls || choice.message.tool_calls.length === 0;
  }
  return !choice.message?.content || choice.message.content.trim() === '';
}

// Export singleton instance
export const lmStudio = new LMStudioClient();
