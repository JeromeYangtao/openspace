import { DEFAULT_RUNTIME_MODELS } from '@openspace/shared';
import type { ModelInfo, query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

type QueryFactory = typeof query;
const FALLBACK_MODELS = [DEFAULT_RUNTIME_MODELS.claude!, 'sonnet', 'opus', 'haiku'];

/** Shared by adapter instances: HTTP requests must not each start a Claude process. */
export class ClaudeModelCatalog {
  private models: string[] | undefined;
  private expiresAt = 0;
  private pending: Promise<string[]> | undefined;

  constructor(
    private readonly loadQuery: () => Promise<QueryFactory> = async () =>
      (await import('@anthropic-ai/claude-agent-sdk')).query,
    private readonly timeoutMs = 15_000,
    private readonly now = Date.now,
  ) {}

  async getModels(): Promise<string[]> {
    if (this.now() < this.expiresAt) return [...(this.models ?? FALLBACK_MODELS)];
    if (!this.pending) {
      this.pending = this.fetchModels()
        .then((models) => {
          this.models = models;
          this.expiresAt = this.now() + 5 * 60_000;
          return models;
        })
        .catch(() => {
          // Keep the last good catalog on transient failures; retry soon.
          this.expiresAt = this.now() + 30_000;
          return this.models ?? FALLBACK_MODELS;
        })
        .finally(() => {
          this.pending = undefined;
        });
    }
    return [...(await this.pending)];
  }

  private async fetchModels(): Promise<string[]> {
    const controller = new AbortController();
    let handle: ReturnType<QueryFactory> | undefined;
    let releaseInput!: () => void;
    const inputClosed = new Promise<void>((resolve) => {
      releaseInput = resolve;
    });
    // Keep streaming input open for initialization, without sending any user turn.
    async function* noPrompts(): AsyncGenerator<SDKUserMessage> {
      await inputClosed;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const request = (async () => {
        const queryFn = await this.loadQuery();
        if (controller.signal.aborted) throw new Error('Model discovery cancelled');
        handle = queryFn({
          prompt: noPrompts(),
          options: {
            abortController: controller,
            env: { ...process.env },
            settingSources: ['user', 'project', 'local'],
            persistSession: false,
            // Discovery should not start user hooks or connect tool servers.
            settings: { disableAllHooks: true },
            strictMcpConfig: true,
            mcpServers: {},
            permissionMode: 'default',
            canUseTool: async () => ({ behavior: 'deny', message: 'Model discovery only' }),
          },
        });
        return normalizeModels(await handle.supportedModels());
      })();
      return await Promise.race([
        request,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('Claude model discovery timed out')),
            this.timeoutMs,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
      releaseInput();
      controller.abort();
      handle?.close();
    }
  }
}

function normalizeModels(rows: ModelInfo[]): string[] {
  const models = [
    ...new Set(
      rows
        .flatMap((row) => [row.value, row.resolvedModel])
        .filter((value): value is string => typeof value === 'string' && !!value.trim())
        .map((value) => value.trim()),
    ),
  ];
  if (!models.length) throw new Error('Claude returned an empty model catalog');
  // Keep the configured default first only if the runtime actually advertises it.
  const preferred = DEFAULT_RUNTIME_MODELS.claude!;
  return models.includes(preferred)
    ? [preferred, ...models.filter((model) => model !== preferred)]
    : models;
}

export const claudeModelCatalog = new ClaudeModelCatalog();
