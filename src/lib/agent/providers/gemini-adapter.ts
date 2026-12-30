import { GoogleGenAI } from '@google/genai';
import type {
  ProviderAdapter,
  ProviderMessage,
  ProviderStreamEvent,
  ToolDefinition,
  TokenUsage,
} from './adapter';

const GEMINI_HTTP_TIMEOUT_MS = 40_000;

function isTransientTransportError(err: unknown): boolean {
  const msg = String((err as any)?.message || err || '').toLowerCase();
  return (
    msg.includes('fetch failed') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('socket') ||
    msg.includes('network') ||
    msg.includes('terminated')
  );
}

export class GeminiAdapter implements ProviderAdapter {
  private ai: GoogleGenAI;
  private apiKey: string;
  private model: string;
  private chat: any = null;

  constructor(apiKey: string, model: string) {
    this.apiKey = apiKey;
    this.model = model;
    this.ai = this.createClient();
  }

  private createClient(): GoogleGenAI {
    // Connection: close prevents Bun/Node HTTP/1.1 keep-alive socket stalls
    // on the 2nd SSE streaming POST after a tool-execution pause.
    return new GoogleGenAI({
      apiKey: this.apiKey,
      httpOptions: {
        timeout: GEMINI_HTTP_TIMEOUT_MS,
        headers: { Connection: 'close' },
      },
    });
  }

  private buildStatelessContents(messages: ProviderMessage[]): any[] {
    const nonSystem = messages.filter((m) => m.role !== 'system');
    const contents: any[] = [];

    for (const m of nonSystem) {
      if (m.role === 'user') {
        contents.push({ role: 'user', parts: [{ text: m.content }] });
      } else if (m.role === 'assistant') {
        const parts: any[] = [];
        if (m.content) parts.push({ text: m.content });
        if (m.tool_calls && m.tool_calls.length > 0) {
          for (const tc of m.tool_calls) {
            let args: Record<string, unknown> = {};
            try {
              args = JSON.parse(tc.arguments || '{}');
            } catch {}
            parts.push({ functionCall: { name: tc.name, args } });
          }
        }
        if (parts.length > 0) {
          contents.push({ role: 'model', parts });
        }
      } else if (m.role === 'tool') {
        let parsed: any = m.content;
        try {
          parsed = JSON.parse(m.content);
        } catch {}
        const frPart = {
          functionResponse: {
            name: 'web_search',
            response: { output: parsed },
          },
        };
        const last = contents[contents.length - 1];
        if (last && last.role === 'user' && last.parts?.[0]?.functionResponse) {
          last.parts.push(frPart);
        } else {
          contents.push({ role: 'user', parts: [frPart] });
        }
      }
    }

    return contents;
  }

  async *stream(
    messages: ProviderMessage[],
    tools: ToolDefinition[] | null,
    signal?: AbortSignal
  ): AsyncIterable<ProviderStreamEvent> {
    if (signal?.aborted) throw new Error('AbortError');

    const systemInstruction = messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n\n');

    const geminiTools =
      tools && tools.length > 0
        ? [
            {
              functionDeclarations: tools.map((t) => ({
                name: t.name,
                description: t.description,
                parameters: t.parameters as any,
              })),
            },
          ]
        : undefined;

    let messageToSend: any;

    if (!this.chat) {
      const nonSystem = messages.filter((m) => m.role !== 'system');
      const priorMessages = nonSystem.slice(0, -1);
      const activePromptMessage = nonSystem[nonSystem.length - 1];

      const history = priorMessages.map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      }));

      this.chat = this.ai.chats.create({
        model: this.model,
        history: history.length > 0 ? history : undefined,
        config: {
          systemInstruction: systemInstruction || undefined,
          tools: geminiTools,
        },
      });

      messageToSend = activePromptMessage?.content || 'Hello';
    } else {
      const lastMsg = messages[messages.length - 1];

      if (lastMsg?.role === 'tool') {
        const toolMessages: ProviderMessage[] = [];
        for (let i = messages.length - 1; i >= 0; i--) {
          if (messages[i].role === 'tool') {
            toolMessages.unshift(messages[i]);
          } else {
            break;
          }
        }

        messageToSend = toolMessages.map((tm) => {
          let parsed: any = tm.content;
          try {
            parsed = JSON.parse(tm.content);
          } catch {}

          return {
            functionResponse: {
              name: 'web_search',
              response: { output: parsed },
            },
          };
        });
      } else {
        messageToSend = lastMsg?.content || 'Please continue.';
      }
    }

    const yieldFromStream = async function* (
      responseStream: AsyncIterable<any>,
      abortSignal?: AbortSignal
    ): AsyncIterable<ProviderStreamEvent> {
      let usage: TokenUsage | undefined;
      let emittedToolCall = false;

      for await (const chunk of responseStream) {
        if (abortSignal?.aborted) throw new Error('AbortError');

        const meta = chunk?.usageMetadata;
        if (meta) {
          usage = {
            inputTokens: meta.promptTokenCount || 0,
            outputTokens: meta.candidatesTokenCount || 0,
            totalTokens:
              meta.totalTokenCount ||
              (meta.promptTokenCount || 0) + (meta.candidatesTokenCount || 0),
          };
        }

        const candidate = chunk?.candidates?.[0];
        if (candidate?.content?.parts) {
          for (const part of candidate.content.parts) {
            if (part.thought && part.text) {
              yield { type: 'thinking', text: part.text };
            } else if (!part.thought && part.text) {
              yield { type: 'delta', text: part.text };
            }
          }
        }

        const functionCalls = chunk?.functionCalls;
        if (functionCalls && functionCalls.length > 0) {
          for (const fc of functionCalls) {
            emittedToolCall = true;
            yield {
              type: 'tool_call',
              toolCall: {
                id: `call_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
                name: fc.name,
                arguments: JSON.stringify(fc.args || {}),
              },
            };
          }
        }
      }

      yield {
        type: 'done',
        finishReason: emittedToolCall ? 'tool_use' : 'completed',
        usage,
      };
    };

    // True streaming via sendMessageStream with abortSignal propagation
    if (typeof this.chat.sendMessageStream === 'function') {
      let emittedAny = false;
      try {
        const responseStream = await this.chat.sendMessageStream({
          message: messageToSend,
          config: signal ? { abortSignal: signal } : undefined,
        });

        for await (const ev of yieldFromStream(responseStream, signal)) {
          if (ev.type === 'delta' || ev.type === 'tool_call') emittedAny = true;
          yield ev;
        }
        return;
      } catch (err: any) {
        if (signal?.aborted || emittedAny || !isTransientTransportError(err)) {
          throw err;
        }

        // Recover cleanly from a dropped/stalled keep-alive socket with a fresh client
        this.ai = this.createClient();
        this.chat = null;
        const statelessStream = await this.ai.models.generateContentStream({
          model: this.model,
          contents: this.buildStatelessContents(messages),
          config: {
            systemInstruction: systemInstruction || undefined,
            tools: geminiTools,
            abortSignal: signal,
          },
        });
        yield* yieldFromStream(statelessStream, signal);
        return;
      }
    }

    // Fallback for non-streaming SDK environments
    const response = await this.chat.sendMessage({
      message: messageToSend,
      config: signal ? { abortSignal: signal } : undefined,
    });
    if (signal?.aborted) throw new Error('AbortError');

    const meta = (response as any).usageMetadata;
    const usage: TokenUsage | undefined = meta
      ? {
          inputTokens: meta.promptTokenCount || 0,
          outputTokens: meta.candidatesTokenCount || 0,
          totalTokens:
            meta.totalTokenCount ||
            (meta.promptTokenCount || 0) + (meta.candidatesTokenCount || 0),
        }
      : undefined;

    const candidate = (response as any).candidates?.[0];
    if (candidate?.content?.parts) {
      for (const part of candidate.content.parts) {
        if (part.thought && part.text) {
          yield { type: 'thinking', text: part.text };
        }
      }
    }

    const functionCalls = response.functionCalls;
    if (functionCalls && functionCalls.length > 0) {
      for (const fc of functionCalls) {
        yield {
          type: 'tool_call',
          toolCall: {
            id: `call_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            name: fc.name,
            arguments: JSON.stringify(fc.args || {}),
          },
        };
      }
      yield { type: 'done', finishReason: 'tool_use', usage };
      return;
    }

    let finalText = '';
    if (candidate?.content?.parts) {
      for (const part of candidate.content.parts) {
        if (!part.thought && part.text) finalText += part.text;
      }
    }
    if (!finalText && response.text) finalText = response.text;
    if (finalText) yield { type: 'delta', text: finalText };

    yield { type: 'done', finishReason: 'completed', usage };
  }
}
