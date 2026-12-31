import { config } from '../config.js';

export interface LlmClient {
  generateText(prompt: string): Promise<string>;
}

/**
 * OpenAI-compatible Qwen chat-completions client.
 * Works with DashScope, OpenRouter, Ollama, or any OpenAI-compatible endpoint.
 */
export function createQwenClient(): LlmClient {
  const baseUrl = config.qwenBaseUrl.replace(/\/+$/, '');

  return {
    async generateText(prompt: string): Promise<string> {
      const response = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.qwenApiKey}`,
        },
        body: JSON.stringify({
          model: config.qwenModel,
          messages: [{ role: 'user', content: prompt }],
          temperature: 0,
          max_tokens: 4096,
        }),
        signal: AbortSignal.timeout(180_000),
      });

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(`Qwen API error ${response.status}: ${text.slice(0, 300)}`);
      }

      const data = (await response.json()) as {
        choices?: { message?: { content?: string } }[];
      };

      const content = data.choices?.[0]?.message?.content;
      if (!content) {
        throw new Error('Qwen API returned empty completion');
      }

      return content;
    },
  };
}
