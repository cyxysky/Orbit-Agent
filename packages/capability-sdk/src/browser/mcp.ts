import { getErrorCode, normalizeErrorCode } from "../errors.ts";
import { browserRuntimeSkill, browserRuntimeReferenceSkills, browserInteractiveQaSkill } from './runtime-skill.ts';
import type { BrowserCodeAttachmentBinding, BrowserCodeCredentialBinding } from './node/browser-code-runner.ts';
import { validateBrowserVisualInput } from './interaction-schema.ts';
import { browserSessionCommandShape, executeBrowserSessionOperation, type BrowserSessionCommand } from './node/interaction.ts';
import { readFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { SiteCheckpointStore } from './node/site-checkpoint.ts';
import {
  createCapabilityMcpHandler,
  createCapabilityMcpServer,
  serveCapabilityMcpStdio,
  type CapabilityMcpServerOptions,
} from '../adapters/mcp/index.ts';
import {
  defineCapabilityInput,
  defineCapabilityTool,
  raceWithAbort,
  type CapabilityProvider,
  type CapabilityResult,
  type CapabilityRunContext,
} from '../index.ts';
import { z } from 'zod';
import { browserOperationSummary, browserCodeDescription } from './index.ts';
import type {
  BrowserSession,
  BrowserActionResult,
  BrowserSessionOptions,
} from './node/browser-session.ts';
import { ERROR_CODES } from '../errors.ts';


const browserSessionId = z.string().uuid();
const browserParser = z.object({
  ...browserSessionCommandShape,
  action: z.enum(['open','close','checkpoint','deleteCheckpoint',...browserSessionCommandShape.action.options]),
  storageKeys: z.array(z.string()).min(1).optional().describe('checkpoint only. Select keys in localStorage and sessionStorage. Required for file documents because Chromium can share storage across files.'),
  checkpointId: z.uuid().optional().describe('Open a saved checkpoint or delete it. Omit url when restoring.'),
  browserSessionId: browserSessionId.optional().describe('Required for live operations. Use the id returned by open. deleteCheckpoint uses only checkpointId.'),
  attachmentArtifactIds: z.array(z.string().trim().min(1).max(1024)).min(1).max(10).optional()
    .describe('code only: artifactIds returned by file/code tools. Registers these artifacts for attachmentVault.setInputFiles(locator, artifactId); no local paths.'),
}).strict().superRefine((input, ctx) => {
  if (input.storageKeys && input.action !== 'checkpoint') ctx.addIssue({code:'custom',path:['storageKeys'],message:'storageKeys applies to checkpoint.'});
  if (input.action === 'deleteCheckpoint' && !input.checkpointId) ctx.addIssue({code:'custom',path:['checkpointId'],message:'deleteCheckpoint requires a checkpointId.'});
  if (input.checkpointId && (input.url || !['open','deleteCheckpoint'].includes(input.action))) ctx.addIssue({code:'custom',path:['checkpointId'],message:'Use checkpointId only to open without a URL or to delete.'});
  if (input.action !== 'code' && (input.initScript !== undefined || input.screenshot !== undefined)) ctx.addIssue({code:'custom',path:['action'],message:'initScript and screenshot apply to code.'});
  if (input.action !== 'open' && input.action !== 'deleteCheckpoint' && !input.browserSessionId) ctx.addIssue({code:'custom',path:['browserSessionId'],message:'This action requires browserSessionId from open.'});
  if (input.action === 'code' && !input.code) ctx.addIssue({code:'custom',path:['code'],message:'code requires JavaScript.'});
  if (input.attachmentArtifactIds && input.action !== 'code') ctx.addIssue({code:'custom',path:['attachmentArtifactIds'],message:'Attachments are only supported for code.'});
  validateBrowserVisualInput(input, ctx);
});
const browserInput = defineCapabilityInput(z.toJSONSchema(browserParser), (value) => browserParser.parse(value));
type BrowserObservation = Awaited<ReturnType<BrowserSession['captureBrowserObservation']>>;

type ManagedBrowserSession = {
  runId: string;
  session: BrowserSession;
  stepIndex: number;
  queue: Promise<void>;
  idleTimer?: ReturnType<typeof setTimeout>;
  idleExpiresAt?: string;
  lastCheckpointId?: string;
  closing: boolean;
  observations: Map<string, BrowserObservation>;
};

export type BrowserMcpSessionManagerOptions = {
  maxSessions?: number;
  checkpointDirectory?: string;
  /** Closes forgotten sessions after inactivity. Set to 0 to disable expiry. */
  idleTimeoutMs?: number;
  sessionOptions?: BrowserSessionOptions;
  resolveAttachmentArtifact?: (artifactId: string) => Promise<Omit<BrowserCodeAttachmentBinding, 'ref'>>;
  resolveCredentials?: () => Promise<BrowserCodeCredentialBinding[]>;
  resolveTarget?: () => Promise<string | undefined>;
};

async function browserResult(
  id: string,
  result: BrowserActionResult,
): Promise<CapabilityResult> {
  const payload = result.data ?? (result.ok ? result.actual : undefined);
  const data = {
    browserSessionId: id,
    ...(result.data && typeof result.data === 'object' && !Array.isArray(result.data)
      ? result.data : payload !== undefined ? { result: payload } : {}),
    ...(result.manualVerification ? { manualVerification: result.manualVerification, waitingForClient: true } : {}),
    ...(result.browserObservation ? { observation: result.browserObservation } : {}),
  };
  const imagePaths = [...new Set([...(result.referenceImagePaths || []), result.referenceImagePath, result.browserObservation?.path].filter((value): value is string => Boolean(value)))];
  const content: NonNullable<CapabilityResult['content']> = [];
  for (const imagePath of imagePaths) {
    try {
      content.push({ type: 'image', artifactId: imagePath,
        mediaType: /\.jpe?g$/i.test(imagePath) ? 'image/jpeg' : /\.webp$/i.test(imagePath) ? 'image/webp' : 'image/png',
        data: (await readFile(imagePath)).toString('base64') });
    } catch {
      content.push({ type: 'text', text: 'Screenshot unavailable. No image pixels were attached for this observation; inspect current state before continuing.' });
    }
  }
  return result.ok
    ? { ok: true, summary: (result.manualVerification ? 'Human verification requested. The MCP client must ask the user to complete verification in the browser, then observe the current state before resuming; this response does not confirm verification.' : browserOperationSummary(result)), data, content }
    : {
        ok: false,
        content,
        error: {
          code: normalizeErrorCode(result.failureCategory, ERROR_CODES.BROWSER_OPERATION_FAILED),
          message: result.actual || browserOperationSummary(result),
          details: data,
        },
      };
}

/** Owns explicit browser session ids so MCP clients never depend on an implicit run id. */
export class BrowserMcpSessionManager {
  readonly #sessions = new Map<string, ManagedBrowserSession>();
  readonly #maxSessions: number;
  readonly #idleTimeoutMs: number;
  readonly #checkpoints: SiteCheckpointStore;
  readonly #closedSessions = new Map<string, { closeReason: 'idle-timeout' | 'client-close'; closedAt: string; lastCheckpointId?: string }>();
  #openingSessions = 0;

  constructor(private readonly options: BrowserMcpSessionManagerOptions = {}) {
    this.#checkpoints = new SiteCheckpointStore(options.checkpointDirectory);
    const configuredMaxSessions = Number(options.maxSessions ?? 8);
    this.#maxSessions = Number.isFinite(configuredMaxSessions)
      ? Math.max(1, Math.min(100, Math.floor(configuredMaxSessions)))
      : 8;
    const configuredIdleTimeout = Number(options.idleTimeoutMs ?? 15 * 60_000);
    this.#idleTimeoutMs = Number.isFinite(configuredIdleTimeout)
      ? Math.max(0, Math.min(24 * 60 * 60_000, Math.floor(configuredIdleTimeout)))
      : 15 * 60_000;
  }

  async open(inputValue: {url?: string; checkpointId?: string}, abortSignal?: AbortSignal): Promise<CapabilityResult> {
    if (this.#sessions.size + this.#openingSessions >= this.#maxSessions) {
      return {
        ok: false,
        error: {
          code: ERROR_CODES.BROWSER_SESSION_CAPACITY_REACHED,
          message: `This MCP server allows at most ${this.#maxSessions} open browser sessions. Close one before opening another.`,
        },
      };
    }
    this.#openingSessions += 1;
    const id = randomUUID();
    const runId = `mcp-browser-${id}`;
    let session: BrowserSession | undefined;
    try {
      const { BrowserSession } = await import('./node/browser-session.ts');
      abortSignal?.throwIfAborted();
      const checkpoint = inputValue.checkpointId ? await this.#checkpoints.read(inputValue.checkpointId) : undefined;
      session = new BrowserSession({
        headless: true,
        isolated: true,
        ...this.options.sessionOptions,
        runId,
        browserCodeStateSessionId: id,
      });
      await raceWithAbort(session.start(), abortSignal);
      if (checkpoint) await session.restoreCheckpoint(checkpoint, abortSignal);
      else if (inputValue.url) {
        const result = await session.open(inputValue.url, { abortSignal });
        if (!result.ok) {
          await session.close({ force: true }).catch(() => undefined);
          return browserResult(id, result);
        }
      }
      const managed: ManagedBrowserSession = {
        runId,
        session,
        stepIndex: 0,
        queue: Promise.resolve(),
        closing: false,
        observations: new Map(),
        lastCheckpointId: inputValue.checkpointId,
      };

      const observation = await session.captureBrowserObservation(runId, abortSignal).catch(() => undefined);
      if (observation?.id) managed.observations.set(observation.id, observation);
      const postActionState = await session.readBrowserState({scope:'active', maxOutputChars:4000, abortSignal})
        .catch(() => undefined);
      const opened = await browserResult(id, {
        ok: true,
        summary: 'Opened browser session ' + id + '.',
        data: {
          url: session.currentUrl(),
          postActionState,
          browserTargetId: (await session.browserAutomationTarget()).targetId,
          ...(checkpoint ? { restoredCheckpointId: inputValue.checkpointId } : {}),
          capabilities: { checkpointPersistence: this.options.checkpointDirectory ? 'disk' : 'process', agentState: typeof this.options.sessionOptions?.host?.runtimeState === 'function' },
        },
        ...(observation ? { browserObservation: observation } : {}),
      });
      this.#sessions.set(id, managed);
      this.#armIdleTimer(id, managed);
      return this.#withLease(opened, managed);
    } catch (error) {
      await session?.close({ force: true }).catch(() => undefined);
      return {
        ok: false,
        error: {
          code: getErrorCode(error, ERROR_CODES.BROWSER_OPEN_FAILED),
          message: error instanceof Error ? error.message : String(error),
        },
      };
    } finally {
      this.#openingSessions -= 1;
    }
  }

  async deleteCheckpoint(id: string): Promise<CapabilityResult> {
    await this.#checkpoints.remove(id);
    for (const session of this.#sessions.values()) if (session.lastCheckpointId === id) session.lastCheckpointId = undefined;
    for (const session of this.#closedSessions.values()) if (session.lastCheckpointId === id) delete session.lastCheckpointId;
    return { ok: true, summary: 'Deleted checkpoint.', data: { checkpointId: id } };
  }

  async operate(input: z.infer<typeof browserParser>, abortSignal?: AbortSignal): Promise<CapabilityResult> {
    return this.#enqueue(input.browserSessionId!, async managed => {
      const targetId = await this.options.resolveTarget?.();
      if (targetId) await managed.session.selectAutomationTarget(targetId);
      managed.stepIndex += 1;
      if (input.action === 'checkpoint') {
        const state = await managed.session.captureCheckpoint(abortSignal, input.storageKeys);
        const checkpointId = await this.#checkpoints.save(state);
        managed.lastCheckpointId = checkpointId;
        return { ok: true, summary: 'Saved site checkpoint.', data: { browserSessionId: input.browserSessionId,
          checkpointId, url: state.url, savedAt: state.savedAt,
          localStorageEntries: state.localStorage.length, sessionStorageEntries: state.sessionStorage.length } };
      }
      if (input.action === 'images') {
        const requested = input.imageIds || [];
        const missing = requested.filter(id => !managed.observations.has(id));
        if (missing.length) return {ok:false,error:{code:ERROR_CODES.BROWSER_IMAGE_NOT_FOUND,message:'Unknown or expired image IDs: '+missing.join(', ')}};
        const latest = [...managed.observations.values()].at(-1);
        const images = [...new Set([...requested, ...(latest?.id ? [latest.id] : [])])].map(id => managed.observations.get(id)!);
        return browserResult(input.browserSessionId!, {ok:true, actual:'Selected browser image evidence; only the latest observation can authorize interaction.',
          data:{observations:images}, referenceImagePaths:images.flatMap(image => image.path ? [image.path] : [])});
      }
      let attachments: BrowserCodeAttachmentBinding[] | undefined;
      if (input.attachmentArtifactIds) {
        try {
          const resolveArtifact = this.options.resolveAttachmentArtifact;
          if (!resolveArtifact) throw new Error('This browser host has no attachment artifact resolver.');
          // Resolve every artifact before executing any code or input. Paths
          // are supplied only by the trusted host, never by browser scripts.
          attachments = await Promise.all([...new Set(input.attachmentArtifactIds)].map(async artifactId => ({
            ...await resolveArtifact(artifactId), ref: artifactId,
          })));
        } catch (error) {
          return { ok: false, error: {
            code: ERROR_CODES.BROWSER_ATTACHMENT_INVALID,
            message: error instanceof Error ? error.message : String(error),
            details: { browserSessionId: input.browserSessionId, executionState: {
              status: 'failed', phase: 'startup', attemptedActions: [], completedActions: [],
              outcome: 'not-started', requiresStateRefresh: false, safeToRetry: false,
            } },
          } };
        }
      }
      let result = await executeBrowserSessionOperation(managed.session, input as BrowserSessionCommand, {
        mode:'hybrid', runId:managed.runId, stepIndex:managed.stepIndex, abortSignal, attachments,
        credentials: await this.options.resolveCredentials?.(),
      });
      const browserTargetId = await managed.session.browserAutomationTarget().then(value => value.targetId).catch(() => undefined);
      if (browserTargetId) result = { ...result, data: { ...(result.data && typeof result.data === 'object' ? result.data : { result: result.data }), browserTargetId } };
      if (['navigate','tabs'].includes(input.action) && !(input.action === 'tabs' && input.tabOperation === 'list')) {
        const observation = await managed.session.captureBrowserObservation(managed.runId, abortSignal).catch(() => undefined);
        if (observation) result = {...result, browserObservation:observation};
      }
      if (result.browserObservation?.id) {
        managed.observations.set(result.browserObservation.id, result.browserObservation);
        while(managed.observations.size > 12) managed.observations.delete(managed.observations.keys().next().value!);
      }
      return browserResult(input.browserSessionId!, result);
    });
  }

  async close(id: string, closeReason: 'idle-timeout' | 'client-close' = 'client-close'): Promise<CapabilityResult> {
    const managed = this.#sessions.get(id);
    if (!managed || managed.closing) return this.#missing(id);
    managed.closing = true;
    if (managed.idleTimer) clearTimeout(managed.idleTimer);
    managed.idleTimer = undefined;
    await managed.queue;
    try {
      await managed.session.close({ force: true });
    } catch (error) {
      managed.closing = false;
      this.#armIdleTimer(id, managed);
      throw error;
    }
    this.#sessions.delete(id);
    const closed = { closeReason, closedAt: new Date().toISOString(), lastCheckpointId: managed.lastCheckpointId };
    this.#closedSessions.set(id, closed);
    const oldest = this.#closedSessions.keys().next().value;
    if (this.#closedSessions.size > 128 && oldest) this.#closedSessions.delete(oldest);
    return {
      ok: true,
      summary: `Closed browser session ${id}.`,
      data: { browserSessionId: id, closed: true, ...closed },
    };
  }

  async dispose() {
    const sessions = [...this.#sessions.values()];
    this.#sessions.clear();
    for (const managed of sessions) {
      managed.closing = true;
      if (managed.idleTimer) clearTimeout(managed.idleTimer);
      managed.idleTimer = undefined;
    }
    await Promise.allSettled(sessions.map(async (managed) => {
      await managed.queue;
      await managed.session.close({ force: true });
    }));
  }

  #enqueue(
    id: string,
    operation: (managed: ManagedBrowserSession) => Promise<CapabilityResult>,
  ): Promise<CapabilityResult> {
    const managed = this.#sessions.get(id);
    if (!managed || managed.closing) return Promise.resolve(this.#missing(id));
    if (managed.idleTimer) clearTimeout(managed.idleTimer);
    managed.idleTimer = undefined;
    managed.idleExpiresAt = undefined;
    const scheduled = managed.queue.then(() => operation(managed));
    const tail = scheduled.then(() => undefined, () => undefined);
    managed.queue = tail;
    const finish = () => {
      if (managed.queue === tail && !managed.closing && this.#sessions.get(id) === managed) {
        this.#armIdleTimer(id, managed);
      }
    };
    return scheduled.then(result => { finish(); return this.#withLease(result, managed); }, error => { finish(); throw error; });
  }

  #withLease(result: CapabilityResult, managed: ManagedBrowserSession): CapabilityResult {
    const lease = { idleTimeoutMs: this.#idleTimeoutMs, idleExpiresAt: managed.idleExpiresAt ?? null };
    if (result.ok) return { ...result, data: { ...(result.data as object), ...lease } };
    return { ...result, error: { ...result.error, details: { ...(result.error.details as object), ...lease } } };
  }

  #armIdleTimer(id: string, managed: ManagedBrowserSession) {
    if (!this.#idleTimeoutMs || managed.closing || this.#sessions.get(id) !== managed) return;
    if (managed.idleTimer) clearTimeout(managed.idleTimer);
    managed.idleExpiresAt = new Date(Date.now() + this.#idleTimeoutMs).toISOString();
    managed.idleTimer = setTimeout(() => {
      managed.idleTimer = undefined;
      void this.close(id, 'idle-timeout').catch(() => undefined);
    }, this.#idleTimeoutMs);
    managed.idleTimer.unref?.();
  }

  #missing(id: string): CapabilityResult {
    return {
      ok: false,
      error: {
        code: ERROR_CODES.BROWSER_SESSION_NOT_FOUND,
        message: `Browser session ${id} is unavailable. Open a new session or restore a saved checkpoint.`,
        details: { browserSessionId: id, ...(this.#closedSessions.get(id) || { closeReason: 'unknown' }) },
      },
    };
  }
}

export type BrowserMcpOptions = {
  context?: CapabilityMcpServerOptions['context'];
  configurations?: CapabilityMcpServerOptions['configurations'];
  configStore?: CapabilityMcpServerOptions['configStore'];
  configScope?: CapabilityMcpServerOptions['configScope'];
  skillMode?: CapabilityMcpServerOptions['skillMode'];
  skillToolName?: CapabilityMcpServerOptions['skillToolName'];
  checkpointDirectory?: string;
  maxSessions?: number;
  idleTimeoutMs?: number;
  sessionOptions?: BrowserSessionOptions | ((context: CapabilityRunContext) => BrowserSessionOptions | Promise<BrowserSessionOptions>);
  resolveAttachmentArtifact?: BrowserMcpSessionManagerOptions['resolveAttachmentArtifact'];
  resolveCredentials?: BrowserMcpSessionManagerOptions['resolveCredentials'];
  resolveTarget?: BrowserMcpSessionManagerOptions['resolveTarget'];
};

export function createBrowserMcpCapability(options: BrowserMcpOptions = {}): CapabilityProvider {
  const runtimeSkill = {
    id: 'com.webpilot.browser.mcp/runtime',
    title: 'Explicit browser sessions',
    summary: '<system_skill><id>com.webpilot.browser.mcp/runtime</id><title>Explicit browser sessions</title><required>true</required></system_skill>',
    required: true,
    content: 'Inspect returned DOM and actual screenshot images after actions. Use dismissSurface for an observed popup/menu/dialog; it prefers a unique semantic Close/Cancel or close-icon control within that surface, then falls back to (0,0). Use dismissToSurfaceId to close verified descendant popups while leaving an observed ancestor open. Read closureConfirmed. Use state with scope=surface to enumerate the active popup. Explicit observed Close/Cancel controls are valid too. observe returns observationId for act; coordinates use CSS viewport pixels. act supports complete clicks, drags, scrolls, typing and key chords. state reads AX; snapshot reads interactive DOM plus AX. navigate/tabs manage pages through browser controls. images rereads known observations. Only actions listed in this schema are available. Use the browser tool with action="open" first. Pass its exact browserSessionId to operations on that live session. code executes JavaScript with page, browser and nodeRepl. Open reports data.capabilities.agentState and checkpointPersistence. Live results include idleTimeoutMs and idleExpiresAt. checkpoint saves localStorage and sessionStorage of the active site. Call open with checkpointId to restore before site scripts start. For a local file, pass its storageKeys. Only selected keys are restored, on the saved document. Web sites may also select keys. deleteCheckpoint releases the stored copy. An unavailable session reports its known closeReason and lastCheckpointId. snapshot reads page/tabs without running code. close releases the session. Do not invent or reuse closed session ids.',
  } as const;
  return {
    manifest: {
      schemaVersion: 1,
      id: 'com.webpilot.browser.mcp',
      name: 'Browser MCP sessions',
      version: '0.1.0',
      description: 'Explicit, isolated Playwright browser sessions for MCP clients.',
      permissions: ['browser:launch', 'browser:cdp', 'network:access', 'artifact:read', 'artifact:write'],
      runtimeRequirements: { node: '>=22.16', patchright: '1.63.0' },
      skills: [browserRuntimeSkill, ...browserRuntimeReferenceSkills, browserInteractiveQaSkill, runtimeSkill],
    },
    async createRuntime(context) {
      const sessionOptions = typeof options.sessionOptions === 'function'
        ? await options.sessionOptions(context)
        : options.sessionOptions;
      const manager = new BrowserMcpSessionManager({
        checkpointDirectory: options.checkpointDirectory && path.join(options.checkpointDirectory,
          createHash('sha256').update(JSON.stringify([context.userId || '', sessionOptions?.sessionGroupId || ''])).digest('hex')),
        maxSessions: options.maxSessions,
        idleTimeoutMs: options.idleTimeoutMs,
        resolveAttachmentArtifact: options.resolveAttachmentArtifact,
        resolveCredentials: options.resolveCredentials,
        resolveTarget: options.resolveTarget,
        sessionOptions: {
          ...sessionOptions,
          configuration: {
            ...context.configuration,
            ...sessionOptions?.configuration,
          },
        },
      });
      return {
        tools: {
          browser: defineCapabilityTool({
            name: 'browser',
            description: 'Browser sessions with open/close, code, state (AX), snapshot (interactive DOM), navigate, tabs, observe, act, images, dismissSurface and waitForHumanVerification. Use checkpoint to save the active site, open with checkpointId to resume, or deleteCheckpoint to release it. Live operations require browserSessionId. Inspect and attempt ordinary verification through the page UI before requesting human help; pause after bounded attempts fail or user-owned credentials/OTP/QR/device approval are required. Inspect returned postActionState and actual image content. dismissSurface verifies closure of an observed surface; dismissToSurfaceId keeps the specified observed ancestor open. ' + browserCodeDescription,
            input: browserInput,
            execute: (value, execution) => {
              switch (value.action) {
                case 'open': return manager.open(value, execution.abortSignal);
                case 'close': return manager.close(value.browserSessionId!);
                case 'deleteCheckpoint': return manager.deleteCheckpoint(value.checkpointId!);
                default: return manager.operate(value, execution.abortSignal);
              }
            },
          }),
        },
        health: async () => ({ status: 'healthy' as const }),
        dispose: () => manager.dispose(),
      };
    },
  };
}

function serverOptions(options: BrowserMcpOptions): CapabilityMcpServerOptions {
  return {
    name: 'webpilot-browser',
    version: '0.1.0',
    context: options.context,
    configurations: options.configurations,
    configStore: options.configStore,
    configScope: options.configScope,
    skillMode: options.skillMode,
    skillToolName: options.skillToolName,
    providers: [createBrowserMcpCapability(options)],
  };
}

export function createBrowserMcpServer(options: BrowserMcpOptions = {}) {
  return createCapabilityMcpServer(serverOptions(options));
}

export function createBrowserMcpHandler(options: BrowserMcpOptions = {}) {
  return createCapabilityMcpHandler(serverOptions(options));
}

export function serveBrowserMcpStdio(options: BrowserMcpOptions = {}) {
  return serveCapabilityMcpStdio(serverOptions(options));
}
