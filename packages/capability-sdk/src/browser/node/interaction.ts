import type { BrowserSession, BrowserActionResult, BrowserStateSnapshot } from './browser-session.ts';
import type { BrowserCodeAttachmentBinding, BrowserCodeCredentialBinding } from './browser-code-runner.ts';
import type { BrowserStateCoverage } from './browser-state-reader.ts';
import { z } from 'zod';
import { visualBrowserInputSchema } from '../interaction-schema.ts';
import { browserCodeDescription, browserCodeOptionsShape, browserStateReadShape } from '../index.ts';
import { CodedError, ERROR_CODES } from '../../errors.ts';

export const browserSessionCommandShape = {
  ...visualBrowserInputSchema.shape,
  ...browserCodeOptionsShape,
  reason: z.string().min(1).max(300).optional(),
  action: z.enum(['code','state','snapshot','dismissSurface','navigate','tabs','observe','act','images','waitForHumanVerification']),
  code: z.string().min(1).max(40000).optional().describe(browserCodeDescription),
  ...browserStateReadShape,
  maxOutputChars: z.number().int().min(1000).max(200000).optional(),
  snapshotView: z.enum(['actionable','full','text']).optional(), snapshotCursor: z.string().optional(),
};
const commandSchema = z.object(browserSessionCommandShape);
export type BrowserSessionCommand = z.infer<typeof commandSchema>;
export async function executeBrowserSessionOperation(session: BrowserSession, command: BrowserSessionCommand, options: {
  mode?: 'dom' | 'hybrid' | 'visual' | 'mcp'; runId?: string; stepIndex?: number; imageInputAvailable?: boolean;
  abortSignal?: AbortSignal; ensureStarted?: (signal?: AbortSignal) => Promise<void>;
  attachments?: BrowserCodeAttachmentBinding[]; credentials?: BrowserCodeCredentialBinding[];
  selectImages?: (ids: string[]) => unknown;
} = {}): Promise<BrowserActionResult> {
  const mode = options.mode || 'hybrid';
  const signal = options.abortSignal;
  if (command.action === 'navigate' || command.action === 'tabs') {
    const result = await session.executeBrowserControl({ action: command.action, url: command.url,
      tabOperation: command.tabOperation, tabId: command.tabId, abortSignal: signal });
    if (mode === 'visual' || command.action === 'tabs' && (!command.tabOperation || command.tabOperation === 'list')) return result;
    const postActionState = await session.readBrowserState({ scope: 'active', maxOutputChars: 4000, abortSignal: signal })
      .catch((error) => ({ ok: false, actual: error instanceof Error ? error.message : String(error) }));
    return { ...result, data: { ...(result.data as object | undefined), postActionState } };
  }
  if (command.action === 'waitForHumanVerification') return session.waitForManualVerification(command.maxMs, signal);
  if (command.action === 'snapshot') {
    try {
      const snapshot = await session.readDomObservationSnapshot({ mode: command.snapshotView || 'actionable',
        cursor: command.snapshotCursor, maxOutputChars: command.maxOutputChars || 12000 });
      if (command.snapshotCursor) {
        return { ok: true, data: snapshot, summary: `Read ${snapshot.returnedEntries} more ${snapshot.mode} DOM entries.` };
      }
      const activeAx = await session.readBrowserState({ scope: 'active', maxOutputChars: 8000, abortSignal: signal });
      const activeAxData = activeAx.data && typeof activeAx.data === 'object'
        ? activeAx.data as { pageState?: string; truncated?: boolean; nextCursor?: string; coverage?: BrowserStateCoverage } : undefined;
      return { ok: true, data: { ...snapshot,
        playwrightAx: activeAxData?.pageState || (activeAx.ok ? '' : activeAx.actual || '[Playwright AX snapshot unavailable]'),
        playwrightAxTruncated: activeAxData?.truncated === true,
        ...(activeAxData?.coverage ? { playwrightAxCoverage: activeAxData.coverage } : {}),
        ...(activeAxData?.nextCursor ? { playwrightAxCursor: activeAxData.nextCursor } : {}) },
        summary: `Read ${snapshot.returnedEntries} ${snapshot.mode} DOM entries and the active Playwright AX tree. Continue DOM with snapshotCursor and AX with state cursor.` };
    } catch (error) {
      return { ok: false, failureCategory: ERROR_CODES.BROWSER_SNAPSHOT_STALE,
        actual: error instanceof Error ? error.message : String(error) };
    }
  }
  if (command.action === 'dismissSurface') {
    const result = await session.dismissBrowserSurface({ abortSignal: signal, dismissToSurfaceId: command.dismissToSurfaceId });
    const observation = options.imageInputAvailable === false ? undefined
      : await session.captureBrowserObservation(options.runId || 'browser', signal).catch(() => undefined);
    if (mode === 'visual') {
      const resultData = result.data && typeof result.data === 'object' ? result.data as Record<string, unknown> : {};
      return { ...result,
        data: { method: resultData.method, point: resultData.point, outcome: resultData.outcome,
          closureConfirmed: resultData.closureConfirmed, urlChanged: resultData.urlChanged,
          ...(command.dismissToSurfaceId ? { targetSurfaceId: resultData.targetSurfaceId, closedSurfaces: resultData.closedSurfaces,
            activeSurfaceId: resultData.activeSurfaceId } : {}),
          ...(typeof resultData.error === 'string' ? { error: resultData.error } : {}) },
        ...(observation ? { browserObservation: observation, referenceImagePath: observation.path } : {}) };
    }
    const postActionState = await session.readBrowserState({ scope: 'active', maxOutputChars: 4000, abortSignal: signal })
      .catch((error) => ({ ok: false, actual: error instanceof Error ? error.message : String(error) }));
    return { ...result,
      data: { ...(result.data as object), postActionState },
      ...(observation ? { browserObservation: observation, referenceImagePath: observation.path } : {}) };
  }
  if (command.action === 'state') return session.readBrowserState({ ...command, abortSignal: signal });
  if (command.action === 'code') {
    const code = command.code;
    if (!code) throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'code is required for browser action=code.');
    const imageInputAvailable = options.imageInputAvailable !== false;
    if (!imageInputAvailable && (await import('./browser-code-runner.ts')).browserCodeHasImageOperation(code)) return { ok: false, actual: 'Browser images are unavailable in this mode/model. Use current DOM and locators.' };
    const result = await session.executeBrowserCode({ ...command, code, imageInputAvailable, ensureStarted: options.ensureStarted,
      attachments: options.attachments, credentials: options.credentials, runId: options.runId || 'browser',
      stepIndex: options.stepIndex || 0, abortSignal: signal });
    const data = result.data && typeof result.data === 'object' ? result.data as Record<string, unknown> : {};
    const skippedAction = data.actionOutcome === 'skipped';
    const executionState = data.executionState && typeof data.executionState === 'object'
      ? data.executionState as { attemptedActions?: unknown } : undefined;
    const attemptedAction = Array.isArray(executionState?.attemptedActions) && executionState.attemptedActions.length > 0;
    if (!skippedAction && !attemptedAction && result.ok && (data.postActionState || data.recoveryState)) {
      // Read-only cells can already carry a current observation. Reuse it so
      // visible service errors are not lost just because no input was attempted.
      return withVisiblePageErrors(result, data.postActionState || data.recoveryState);
    }
    if (result.ok && !skippedAction && !attemptedAction && data.observedDomUnchanged === true && !data.networkErrorCount) {
      const text = typeof data.result === 'string' ? data.result : JSON.stringify(data.result);
      return withPageErrorIndicators(result, visiblePageErrorIndicators(text));
    }
    // Preserve the execution result and attach one bounded live observation
    // after attempted input or a failed cell whose input outcome is uncertain.
    const recovery = skippedAction || (!attemptedAction && !result.ok);
    const currentState = await session.readBrowserState({ scope: 'active', maxOutputChars: data.actionFailure ? 2200 : recovery ? 8000 : 4000, abortSignal: signal })
      .catch((error): BrowserActionResult => ({ ok: false, actual: error instanceof Error ? error.message : String(error) }));
    const finalPage = data.finalPage as (BrowserStateSnapshot['activePage'] & { tabId?: string }) | undefined;
    const snapshot = currentState.ok ? currentState.data as BrowserStateSnapshot | undefined : undefined;
    const observedPage = snapshot?.activePage;
    const observedTab = snapshot?.tabs?.find((tab) => tab.active);
    const observedTitle = !result.ok && finalPage?.title === '' && finalPage.tabId && finalPage.tabId === observedTab?.id
      && observedPage?.url === finalPage.url ? observedPage.title : '';
    return withVisiblePageErrors({
      ...result,
      data: {
        ...data,
        ...(observedTitle ? { finalPage: { ...finalPage, title: observedTitle } } : {}),
        [recovery ? 'recoveryState' : 'postActionState']: currentState,
      },
    }, currentState);
  }
  if (options.imageInputAvailable === false) return { ok: false, actual: 'Visual actions require a model with image input. Use DOM actions in hybrid mode or select an image-capable model.' };
  if (command.action === 'images') return options.selectImages
    ? { ok: true, actual: JSON.stringify(options.selectImages(command.imageIds || [])) }
    : { ok: false, actual: 'Image selection is unavailable outside the owning Agent runtime.' };
  if (command.action === 'observe') {
    const observation = await session.captureBrowserObservation(options.runId || 'browser', signal);
    return { ok: observation.status === 'available', actual: 'Current viewport observation.', browserObservation: observation, referenceImagePath: observation.path };
  }
  if (!('kind' in command) || !('observationId' in command)) return { ok: false, actual: 'The selected browser mode does not support a visual action.' };
  return session.executeVisualBrowserAction({ ...command, kind: command.kind!, observationId: command.observationId!, runId: options.runId || 'browser', abortSignal: signal });
}

function withVisiblePageErrors(result: BrowserActionResult, state: unknown): BrowserActionResult {
  const envelope = state && typeof state === 'object' ? state as { data?: unknown } : undefined;
  const data = envelope?.data && typeof envelope.data === 'object' ? envelope.data as { pageState?: unknown } : undefined;
  return withPageErrorIndicators(result, visiblePageErrorIndicators(data?.pageState));
}

function withPageErrorIndicators(result: BrowserActionResult, indicators: string[]): BrowserActionResult {
  if (!indicators.length) return result;
  const data = result.data && typeof result.data === 'object' ? result.data as Record<string, unknown> : {};
  return {
    ...result,
    data: { ...data, pageErrorIndicators: indicators },
    summary: `${result.summary || 'Browser script returned.'} Visible page error indicator: ${indicators[0]}. Investigate before attributing an empty or unexpected view to business logic.`,
  };
}

function visiblePageErrorIndicators(text: unknown) {
  if (typeof text !== 'string') return [];
  const indicators: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /\[(?:4|5)\d\d\]|\b(?:HTTP|status)\s*:?\s*[45]\d\d\b|\b[45]\d\d\s+(?:gateway time-?out|bad gateway|internal server error|service unavailable|unauthorized|forbidden|not found)\b|\b(?:internal server error|service unavailable|server error|network error|request failed)\b|(?:服务器|服务端)(?:出错|错误|异常)|内部服务器错误|服务(?:暂时)?不可用|网络(?:错误|异常)|请求失败/i.exec(line);
    if (!match) continue;
    const start = Math.max(0, match.index - 120);
    indicators.push(line.slice(start, start + 400).trim());
    if (indicators.length === 3) break;
  }
  return indicators;
}
