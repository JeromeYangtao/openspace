import { claudeModelCatalog } from './model-catalog.js';
import { DEFAULT_RUNTIME_MODELS } from '@openspace/shared';
import type {
  CanUseTool,
  Options,
  PermissionResult,
  SDKMessage,
  query,
} from '@anthropic-ai/claude-agent-sdk';
import {
  CLAUDE_BACKGROUND_WAIT_TIMEOUT_MS,
  CLAUDE_RESULT_SETTLE_MS,
  PROCESS_IDLE_TIMEOUT_MS,
  type AgentInputResponse,
} from '@openspace/shared';
import { registerApproval, forgetApproval } from '../approval-manager.js';
import { registerInput, forgetInput } from '../input-manager.js';
import type {
  BuildCommandParams,
  CLIAdapter,
  CLIEvent,
  RunnerOptions,
  RunnerResult,
  SpawnSpec,
} from '../types.js';

// Injectable transport keeps protocol tests independent of credentials and paid model calls.
export type ClaudeQuery = typeof query;
export interface ClaudeAdapterTimings {
  /** Max quiet time after a turn while background tasks are still running. */
  backgroundWaitMs?: number;
  /** Grace period for the SDK to end the stream after a turn with no background work. */
  resultSettleMs?: number;
}
/**
 * After a `result`, Claude Code keeps the one-shot stream open while background work
 * (run_in_background Bash, background subagents) is live, then runs a follow-up turn for
 * each task_notification. Closing on the first result kills that work and loses the
 * follow-up, so a run only ends when the stream ends or one of these phases times out.
 */
type RunPhase = 'turn' | 'background' | 'settling';
export class ClaudeAdapter implements CLIAdapter {
  readonly name = 'claude';
  readonly capabilities = {
    supportsTextDelta: true,
    supportsThinking: true,
    supportsWorkingDirectory: true,
    supportsEnvVars: true,
    supportsModelSelection: true,
    supportsReasoningEffort: true,
    supportsStdinContext: true,
  };
  constructor(
    private readonly queryFactory?: ClaudeQuery,
    private readonly timings: ClaudeAdapterTimings = {},
  ) {}

  async checkInstallation() {
    try {
      await import('@anthropic-ai/claude-agent-sdk');
      return {
        installed: true,
        version: 'Claude Agent SDK 0.3.318',
        path: '@anthropic-ai/claude-agent-sdk',
      };
    } catch (error) {
      return { installed: false, error: String(error) };
    }
  }
  buildCommand(): SpawnSpec {
    throw new Error('ClaudeAdapter uses runDirect');
  }
  parseLine(): CLIEvent[] {
    return [];
  }
  async getSupportedModels() {
    return claudeModelCatalog.getModels();
  }

  async runDirect(params: BuildCommandParams, options: RunnerOptions = {}): Promise<RunnerResult> {
    const start = Date.now();
    const events: CLIEvent[] = [];
    let fullText = '';
    let exitCode = 1;
    let timedOut = false;
    let aborted = false;
    let receivedResult = false;
    let backgroundTimedOut = false;
    let phase: RunPhase = 'turn';
    const controller = new AbortController();
    let stream: ReturnType<ClaudeQuery> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pending = new Set<() => void>();
    let waiting = 0;
    const emit = (event: CLIEvent) => {
      events.push(event);
      if (event.type === 'text.delta') fullText += event.text;
      if (event.type === 'text.completed') fullText = event.text;
      options.onEvent?.(event);
    };
    const stop = () => {
      controller.abort();
      for (const cancel of [...pending]) cancel();
      stream?.close();
    };
    const resetTimer = () => {
      clearTimeout(timer);
      if (waiting || controller.signal.aborted) return;
      if (phase === 'settling')
        // The turn is complete; this only reclaims a stream the SDK failed to end.
        timer = setTimeout(stop, this.timings.resultSettleMs ?? CLAUDE_RESULT_SETTLE_MS);
      else if (phase === 'background')
        timer = setTimeout(() => {
          backgroundTimedOut = true;
          stop();
        }, this.timings.backgroundWaitMs ?? CLAUDE_BACKGROUND_WAIT_TIMEOUT_MS);
      else
        timer = setTimeout(() => {
          timedOut = true;
          stop();
        }, options.timeoutMs ?? PROCESS_IDLE_TIMEOUT_MS);
    };
    const onAbort = () => {
      aborted = true;
      stop();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    // Each permission/input wait owns its cleanup, including SDK-side cancellation.
    const waitFor = <T>(
      signal: AbortSignal,
      cancelled: T,
      register: (finish: (value: T) => void) => () => void,
    ): Promise<T> => {
      if (signal.aborted || controller.signal.aborted) return Promise.resolve(cancelled);
      waiting++;
      clearTimeout(timer);
      return new Promise<T>((resolve) => {
        let done = false;
        let cleanup: (() => void) | undefined;
        const finish = (value: T) => {
          if (done) return;
          done = true;
          cleanup?.();
          signal.removeEventListener('abort', cancel);
          pending.delete(cancel);
          waiting--;
          resetTimer();
          resolve(value);
        };
        const cancel = () => finish(cancelled);
        pending.add(cancel);
        signal.addEventListener('abort', cancel, { once: true });
        cleanup = register(finish);
        if (done) cleanup(); // onEvent may synchronously resolve the card.
      });
    };
    const mapper = new ClaudeEventMapper(emit);
    const deny: PermissionResult = { behavior: 'deny', message: 'Request cancelled or declined' };
    const canUseTool: CanUseTool = async (tool, input, context) => {
      // Background system agents have no interactive event consumer.
      if (!options.onEvent)
        return { behavior: 'deny', message: 'Interactive approval is unavailable for this run' };
      if (tool === 'AskUserQuestion') {
        const raw = input.questions as Array<{
          question: string;
          header?: string;
          options?: Array<{ label: string; description?: string }>;
        }>;
        if (!Array.isArray(raw) || !raw.length || raw.some((q) => typeof q.question !== 'string'))
          return deny;
        const response = await waitFor<AgentInputResponse>(
          context.signal,
          { action: 'cancel' },
          (finish) => {
            const request = registerInput({
              kind: 'questions',
              title: 'Claude needs your input',
              blocking: true,
              questions: raw.map((q, i) => ({
                id: String(i),
                header: q.header ?? 'Question',
                question: q.question,
                isOther: true,
                isSecret: false,
                options:
                  q.options?.map((o) => ({ label: o.label, description: o.description ?? '' })) ??
                  null,
              })),
              respond: finish,
            });
            emit({
              type: 'input.required',
              request_id: request.id,
              title: request.title,
              blocking: true,
            });
            return () => {
              forgetInput(request.id);
              emit({ type: 'input.resolved', request_id: request.id });
            };
          },
        );
        if (response.action !== 'accept') return deny;
        return {
          behavior: 'allow',
          updatedInput: {
            ...input,
            answers: Object.fromEntries(
              raw.map((q, i) => [q.question, response.answers?.[String(i)]?.join(', ') ?? '']),
            ),
          },
        };
      }
      return waitFor<PermissionResult>(context.signal, deny, (finish) => {
        const request = registerApproval({
          kind:
            tool === 'Bash'
              ? 'command'
              : /^(Write|Edit|NotebookEdit)$/.test(tool)
                ? 'file_change'
                : 'permissions',
          title: `Claude: ${tool}`,
          command: typeof input.command === 'string' ? input.command : undefined,
          reason: context.decisionReason,
          decide: (decision) => {
            if (decision === 'approve' || decision === 'approve_for_session') {
              finish({
                behavior: 'allow',
                updatedInput: input,
                // Never persist SDK suggestions to project settings without a separate explicit action.
                updatedPermissions:
                  decision === 'approve_for_session'
                    ? context.suggestions?.map((update) => ({
                        ...update,
                        destination: 'session' as const,
                      }))
                    : undefined,
              });
            } else finish(deny);
          },
          cancel: () => finish(deny),
        });
        emit({
          type: 'approval.required',
          call_id: request.id,
          title: request.title,
          kind: request.kind,
          command: request.command,
          reason: request.reason,
          detail: JSON.stringify(input),
          supported: true,
        });
        return () => forgetApproval(request.id);
      });
    };
    try {
      if (options.signal?.aborted) onAbort();
      if (controller.signal.aborted) return result();
      const env = { ...process.env, ...params.envVars };
      // Let Claude Code resolve credentials, including the current user's CLI login.
      // Preserve HOME / CLAUDE_CONFIG_DIR and never require or copy credentials here.
      const queryFn = this.queryFactory ?? (await import('@anthropic-ai/claude-agent-sdk')).query;
      const effort = params.reasoning === 'extra-high' ? 'xhigh' : params.reasoning;
      const sdkOptions: Options = {
        cwd: params.workingDirectory,
        env,
        model: params.model?.trim() || DEFAULT_RUNTIME_MODELS.claude,
        resume: params.resumeSessionId || undefined,
        abortController: controller,
        includePartialMessages: true,
        // Let Claude Code classify actions; unresolved requests still use our cards.
        permissionMode: 'auto',
        canUseTool,
        systemPrompt: { type: 'preset', preset: 'claude_code' },
        settingSources: ['user', 'project', 'local'],
        stderr: (line) => {
          resetTimer();
          options.onStderr?.(line);
        },
        ...(effort && ['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)
          ? { effort: effort as Options['effort'] }
          : {}),
        // Recent models omit thinking text unless asked; summaries keep progress visible.
        thinking:
          params.thinking === false
            ? { type: 'disabled' }
            : { type: 'adaptive', display: 'summarized' },
      };
      if (params.context)
        emit({
          type: 'progress.updated',
          source: 'claude',
          summary: 'Context size uses the selected Claude model default',
        });
      resetTimer();
      stream = queryFn({
        prompt: [params.stdinContext, params.prompt].filter(Boolean).join('\n\n'),
        options: sdkOptions,
      });
      for await (const message of stream) {
        // A new turn (e.g. woken by a background task notification) starts with init.
        if (message.type === 'system' && message.subtype === 'init') phase = 'turn';
        mapper.accept(message);
        if (message.type === 'result') {
          receivedResult = true;
          exitCode = message.subtype === 'success' && !message.is_error ? 0 : 1;
          if (exitCode !== 0) break;
          phase = mapper.hasLiveBackgroundTasks ? 'background' : 'settling';
        } else if (
          phase === 'background' &&
          message.type === 'system' &&
          message.subtype === 'background_tasks_changed' &&
          !mapper.hasLiveBackgroundTasks
        ) {
          // Last task settled; its follow-up turn should begin right away.
          phase = 'settling';
        }
        resetTimer();
      }
      if (!receivedResult && !controller.signal.aborted)
        throw new Error('Claude exited without a result');
    } catch (error) {
      if (!controller.signal.aborted)
        emit({
          type: 'error',
          code: 'claude_run_failed',
          message: (error as Error).message,
          fatal: true,
        });
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      // Abort before clearing callbacks so cleanup cannot restart the idle timer.
      controller.abort();
      for (const cancel of [...pending]) cancel();
      stream?.close();
      if (receivedResult && exitCode === 0 && !timedOut && !aborted) mapper.complete();
      if (backgroundTimedOut)
        emit({
          type: 'error',
          code: 'background_timeout',
          message: `Claude background tasks were stopped after ${Math.round(
            (this.timings.backgroundWaitMs ?? CLAUDE_BACKGROUND_WAIT_TIMEOUT_MS) / 60_000,
          )} minutes without activity: ${mapper.liveBackgroundTaskDescriptions.join('; ')}`,
          fatal: false,
        });
      if (timedOut || aborted)
        emit({
          type: 'error',
          code: timedOut ? 'timeout' : 'aborted',
          message: timedOut ? 'Claude timed out without activity' : 'Claude stopped by user',
          fatal: true,
        });
    }
    return result();
    function result(): RunnerResult {
      return {
        exitCode: aborted || timedOut ? 1 : exitCode,
        fullText,
        events,
        duration_ms: Date.now() - start,
        timedOut,
        aborted,
      };
    }
  }
}

/** Per-run state: never share streamed block IDs across agents or channels. */
export class ClaudeEventMapper {
  /** Top-level message IDs delivered through stream deltas; their full frames are not replayed. */
  private streamedMessages = new Set<string>();
  private messageId = '';
  private textKey = '';
  /** All top-level reply text so far, including narration between tool calls. */
  private text = '';
  private turnStart = 0;
  private permissionMode = '';
  private tools = new Map<string, string>();
  private sessionId = '';
  /** Live background tasks, excluding ambient watchers that need not finish. */
  private backgroundTasks = new Map<string, string>();
  private durationMs = 0;
  private usage = { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0 };
  private turns = 0;
  constructor(private readonly emit: (event: CLIEvent) => void) {}
  get hasLiveBackgroundTasks(): boolean {
    return this.backgroundTasks.size > 0;
  }
  get liveBackgroundTaskDescriptions(): string[] {
    return [...this.backgroundTasks.values()];
  }
  /** Emits the run-level completion once no further turn can follow. */
  complete(): void {
    if (!this.turns) return;
    this.turns = 0;
    this.emit({
      type: 'session.completed',
      duration_ms: this.durationMs,
      usage: { ...this.usage },
    });
  }
  /** Separate text blocks with a blank line so narration does not run into the reply. */
  private emitText(text: string, key: string): void {
    if (!text) return;
    if (key !== this.textKey && this.text.trim()) text = `\n\n${text.replace(/^\n+/, '')}`;
    this.textKey = key;
    this.text += text;
    this.emit({ type: 'text.delta', text, item_id: key });
  }
  private progress(summary: string, detail?: string, item_id?: string): void {
    this.emit({ type: 'progress.updated', source: 'claude', summary, detail, item_id });
  }
  private emitPermissionMode(mode: string): void {
    // Status messages repeat the mode; only changes are progress.
    if (mode === this.permissionMode) return;
    this.permissionMode = mode;
    this.emit({
      type: 'progress.updated',
      source: 'claude',
      summary:
        mode === 'auto'
          ? 'Claude automatic permission review is active'
          : `Claude permission mode: ${mode}`,
      detail:
        mode === 'default'
          ? 'Requests requiring approval will use OpenSpace approval cards.'
          : undefined,
    });
  }
  accept(msg: SDKMessage): void {
    if (msg.type === 'system' && msg.subtype === 'init') {
      // Follow-up turns re-send init for the same session; it is not a new session.
      if (msg.session_id === this.sessionId) return;
      this.sessionId = msg.session_id;
      this.emit({
        type: 'session.started',
        session_id: msg.session_id,
        meta: { model: msg.model, permissionMode: msg.permissionMode },
      });
      if (msg.permissionMode) this.emitPermissionMode(msg.permissionMode);
    } else if (msg.type === 'system' && msg.subtype === 'status') {
      if (msg.permissionMode) this.emitPermissionMode(msg.permissionMode);
      if (msg.status === 'compacting') this.progress('Compacting context');
      if (msg.compact_result === 'failed')
        this.progress('Context compaction failed', msg.compact_error);
    } else if (msg.type === 'system' && msg.subtype === 'background_tasks_changed') {
      // Level signal with replace semantics; never pair task_started/notification edges.
      this.backgroundTasks = new Map(
        msg.tasks.filter((task) => !task.ambient).map((task) => [task.task_id, task.description]),
      );
    } else if (msg.type === 'system' && msg.subtype === 'task_started') {
      if (msg.is_backgrounded && !msg.skip_transcript)
        this.emit({
          type: 'progress.updated',
          source: 'claude',
          summary: `Background task started: ${msg.description}`,
          item_id: msg.task_id,
        });
    } else if (msg.type === 'system' && msg.subtype === 'task_notification') {
      if (!msg.skip_transcript)
        this.emit({
          type: 'progress.updated',
          source: 'claude',
          summary: `Background task ${msg.status}: ${msg.summary}`,
          detail: msg.output_file || undefined,
          item_id: msg.task_id,
        });
    } else if (msg.type === 'system' && msg.subtype === 'api_retry') {
      this.progress(
        `API retry ${msg.attempt}/${msg.max_retries}: ${msg.error}${
          msg.error_status ? ` (${msg.error_status})` : ''
        }, next attempt in ${Math.round(msg.retry_delay_ms / 1000)}s`,
      );
    } else if (msg.type === 'system' && msg.subtype === 'compact_boundary') {
      const { pre_tokens, post_tokens } = msg.compact_metadata;
      this.progress(
        `Context compacted: ${pre_tokens}${post_tokens != null ? ` → ${post_tokens}` : ''} tokens`,
      );
    } else if (msg.type === 'system' && msg.subtype === 'task_progress') {
      this.progress(
        `Subagent ${msg.description}: ${msg.usage.tool_uses} tool call(s)${
          msg.last_tool_name ? `, last ${msg.last_tool_name}` : ''
        }`,
        msg.summary,
        msg.task_id,
      );
    } else if (msg.type === 'system' && msg.subtype === 'permission_denied') {
      this.progress(`Permission denied: ${msg.tool_name}`, msg.decision_reason ?? msg.message);
    } else if (msg.type === 'stream_event' && !msg.parent_tool_use_id) {
      const event = msg.event;
      if (event.type === 'message_start') {
        this.messageId = event.message.id;
        this.streamedMessages.add(event.message.id);
      }
      if (event.type === 'content_block_delta') {
        const key = `${this.messageId}:${event.index}`;
        if (event.delta.type === 'text_delta') this.emitText(event.delta.text, key);
        else if (event.delta.type === 'thinking_delta')
          this.emit({ type: 'thinking.delta', text: event.delta.thinking, item_id: key });
      }
    } else if (msg.type === 'assistant') {
      if (msg.error && !msg.parent_tool_use_id) this.progress(`Claude API error: ${msg.error}`);
      // Streamed frames usually hold one block each, so their array index is not the stream
      // index; dedupe by message instead. Unstreamed messages (non-streaming fallback) replay.
      const replay = !msg.parent_tool_use_id && !this.streamedMessages.has(msg.message.id);
      msg.message.content.forEach((block, i) => {
        const key = `${msg.message.id}:${i}`;
        if (block.type === 'tool_use') {
          if (!this.tools.has(block.id))
            this.emit({
              type: 'tool.started',
              call_id: block.id,
              tool: block.name,
              args: block.input as Record<string, unknown>,
            });
          this.tools.set(block.id, block.name);
        } else if (replay) {
          if (block.type === 'text') this.emitText(block.text, key);
          if (block.type === 'thinking' && block.thinking)
            this.emit({ type: 'thinking.delta', text: block.thinking, item_id: key });
        }
      });
    } else if (msg.type === 'user' && Array.isArray(msg.message.content)) {
      for (const block of msg.message.content)
        if (block.type === 'tool_result') {
          this.emit({
            type: 'tool.completed',
            call_id: block.tool_use_id,
            tool: this.tools.get(block.tool_use_id) ?? 'tool',
            success: !block.is_error,
            result:
              typeof block.content === 'string' ? block.content : JSON.stringify(block.content),
          });
        }
    } else if (msg.type === 'result') {
      if (msg.subtype === 'success' && !msg.is_error) {
        this.turns++;
        this.durationMs += msg.duration_ms;
        this.usage.input_tokens += msg.usage.input_tokens;
        this.usage.output_tokens += msg.usage.output_tokens;
        this.usage.cached_input_tokens += msg.usage.cache_read_input_tokens ?? 0;
        // Keep narration between tool calls; add the result only if it was never delivered.
        const final = msg.result.trim();
        if (final && !this.text.slice(this.turnStart).trimEnd().endsWith(final))
          this.emitText(msg.result, `result:${this.turns}`);
        this.turnStart = this.text.length;
        this.emit({ type: 'text.completed', text: this.text });
        if (this.hasLiveBackgroundTasks)
          this.emit({
            type: 'progress.updated',
            source: 'claude',
            summary: `Waiting for ${this.backgroundTasks.size} background task(s)`,
            detail: this.liveBackgroundTaskDescriptions.join('\n'),
          });
      } else
        this.emit({
          type: 'error',
          code: 'claude_result_error',
          fatal: true,
          message: msg.subtype === 'success' ? msg.result : msg.errors.join('\n'),
        });
    }
  }
}
