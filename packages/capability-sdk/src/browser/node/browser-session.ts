import { browserExecutionErrorCode } from "../../errors.ts";
import sharp from 'sharp';
import { managedChromiumOptions } from '../../runtime.ts';
import { acquireSharedBrowser, connectOrLaunchPersistentBrowserOverCdp, launchPersistentContextWithBrowserCodeConnection, connectExistingBrowserOverCdp, launchBrowserServerWithConnection, sleep, closeConnectedBrowserProcess, type BrowserOwnership } from './browser-shared-runtime.ts';
import { BrowserDownloadManager, type BrowserDownloadReceiver, type BrowserDownloadResult } from './browser-downloads.ts';
import { BrowserStateReader, type BrowserStateReadOptions } from './browser-state-reader.ts';
import { BrowserSessionScheduler } from './browser-session-scheduler.ts';
import { BrowserOperationDeadline } from './browser-operation-deadline.ts';
import { BrowserNetworkDiagnostics } from './browser-network-diagnostics.ts';
import { mkdir, open, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { createHash, randomUUID } from 'node:crypto';

import type { Browser, BrowserContext, BrowserContextOptions, BrowserServer, ConsoleMessage, Dialog, Download as PlaywrightDownload, ElementHandle, FileChooser, Frame, LaunchOptions, Locator, Page, Worker as PlaywrightWorker } from 'patchright';
import { captureSiteCheckpoint, restoreSiteCheckpoint, type SiteCheckpoint } from './site-checkpoint.ts';
import { raceWithAbort, type CapabilityConfiguration } from '../../index.ts';
import { resolveBrowserOutputPixelRatio, resolveBrowserPreviewImageFormat } from '../output-settings.ts';
import { browserSessionGroupLabel } from '../session-group.ts';
import { browserNavigationAllowed } from '../access-policy.ts';
import { ensureBrowserRedirectPolicy } from './browser-access-policy.ts';
import { browserPreviewFrameIntervalMs, browserPreviewFramesPerSecond } from './browser-preview-cadence.ts';
import { BrowserPreviewFramePump, type BrowserPreviewFramePumpMetrics } from './browser-preview-frame-pump.ts';
import { browserPreviewVideoMaximumDimensions } from './browser-preview-video-settings.ts';
import { boundedNonNegativeIntegerEnv, boundedPositiveIntegerEnv, browserHeadlessEnabled, browserTabTitlePrefixEnabled, cdpEndpointForPort, electronEmbeddedBrowserCdpEndpoint, electronEmbeddedBrowserEnabled, clearManagedBrowserProfileCaches, normalizePageGroupId, numericLimitFromEnv, positiveIntegerEnv, sessionTabGrouperDebugPort, sessionTabGrouperEnabled, sessionTabGrouperProfileDir, sharedBrowserTabsEnabled, withSessionTabGrouperArgs, type BrowserRuntimeEnvironment } from './browser-session-runtime.ts';
import type { BrowserPageObservation } from './browser-page-observation.ts';
import { applyEditableTextSelection, readEditableText, resolveEditableTextSelection, type BrowserTextSelectionSpec } from './editable-text-selection.ts';
import { buildSnapshotViews, captureAxSnapshot, snapshotRoleIsActionable, type CapturedSnapshotFrame, type SnapshotNodeWithUid, type SnapshotRecord, type SnapshotView } from './ax-snapshot.ts';
import { captureDomSnapshot } from './dom-snapshot.ts';
import { BROWSER_CODE_KERNEL_RUNTIME_REVISION, compileBrowserCodeInitScript, browserCodeHasImageOperation, browserCodeHasDeclaredBrowserAction, browserCodePolicyViolation, browserCodeReportedFailure, BrowserCodeKernel, type BrowserCodeAttachmentBinding, type BrowserCodeActivity, type BrowserCodeConnection, type BrowserCodeCredentialBinding, type BrowserCodeRuntimeStateOperation, type BrowserCodeUidReference, type BrowserCodeViewportEvidence } from './browser-code-runner.ts';
import { resolveBrowserSessionSurface, type BrowserSessionSurface } from './browser-session-surface.ts';
import { compactDiagnosticText, isAlreadyHandledJavaScriptDialogError, shouldIgnoreConsoleError, snapshotFrameUrl, stringifyDiagnosticValue, unknownErrorMessage } from './browser-session-diagnostics.ts';
import { isBlankBrowserUrlLike, isBlankPage } from './browser-session-page-policy.ts';
import { AI_DOM_RUNTIME_VERSION, applyPageGroupMarker, collectAiDomObservation, installAccessibilitySnapshotExportControl, installAiBrowserPageRuntime } from './browser-page-runtime.ts';
import { domObservationPageCharLimit, domObservationPageStarts, parseDomObservationCursor, readDomObservationPage, type DomObservationPageRecord } from './browser-dom-observation-pagination.ts';
import { resolveBrowserSessionTransportAdapter, type BrowserSessionTransportKind } from './browser-session-transport-adapter.ts';
import { closeManagedBrowserSessions, registerBrowserSession, unregisterBrowserSession } from './browser-session-lifecycle.ts';
import { CodedError, ERROR_CODES } from '../../errors.ts';



const DEFAULT_SCREENSHOT_TIMEOUT_MS = 15000;
const MIN_SCREENSHOT_TIMEOUT_MS = 1000;
const MAX_SCREENSHOT_TIMEOUT_MS = 120000;
const SCREENSHOT_FAILURE_CONTEXT_TIMEOUT_MS = 2000;
const DEFAULT_BROWSER_POPUP_WAIT_MS = 0;
const DEFAULT_BROWSER_WAIT_FOR_PAGE_LOAD_STATE_TIMEOUT_MS = 1500;
const DEFAULT_BROWSER_WAIT_FOR_PAGE_STABLE_MS = 250;
const DEFAULT_BROWSER_NAVIGATION_DOM_QUIET_MS = 250;
const DEFAULT_BROWSER_NAVIGATION_DOM_STABILITY_TIMEOUT_MS = 1000;
const BROWSER_NAVIGATION_DOM_STABILITY_POLL_MS = 50;

function fixedBrowserViewportFromEnv(environment: BrowserRuntimeEnvironment) {
  if (environment.BROWSER_VIEWPORT_MODE?.trim().toLowerCase() !== 'fixed') return undefined;
  const width = positiveIntegerEnv('BROWSER_VIEWPORT_WIDTH', environment);
  const height = positiveIntegerEnv('BROWSER_VIEWPORT_HEIGHT', environment);
  return width && height ? { width, height } : undefined;
}

function browserOutputPixelRatioFromEnv(environment: BrowserRuntimeEnvironment) {
  return resolveBrowserOutputPixelRatio(environment.BROWSER_OUTPUT_PIXEL_RATIO);
}


export type BrowserSessionOptions = {
  browserSurface?: BrowserSessionSurface;
  isMarked?: boolean;
  runId?: string;
  /** Durable browserCode state scope shared by all kernels for one browser conversation. */
  browserCodeStateSessionId?: string;
  /** Attach to one host-owned Chromium target without claiming unrelated tabs. */
  attachTargetId?: string;
  sessionGroupId?: string;
  preferExistingPage?: boolean;
  browserProfileKey?: string;
  debugDevtools?: boolean;
  headless?: boolean;
  isolated?: boolean;
  /** Shares one browser/context with other sessions in the same application-user runtime. */
  sharedBrowserRuntimeKey?: string;
  storageState?: BrowserContextOptions['storageState'];
  /** Overrides Playwright's artificial action delay for latency-sensitive sessions. */
  slowMoMs?: number;
  /** Limits the optional post-click popup wait without changing global browser settings. */
  popupWaitMs?: number;
  /** Caps post-action frame bookkeeping; target resolution still uses the original frame. */
  actionFrameLimit?: number;
  /** Host-owned artifact storage and optional durable browserCode state. */
  host?: BrowserSessionHost;
  /** Per-runtime settings supplied by the capability host. */
  configuration?: CapabilityConfiguration;
  /** Standalone clients may inherit environment settings; application hosts can disable it. */
  inheritEnvironment?: boolean;
};

export type BrowserSessionHost = {
  receiveDownload?: BrowserDownloadReceiver;
  artifactPath?: (runId: string) => string;
  runtimeState?: (
    sessionId: string,
    operation: BrowserCodeRuntimeStateOperation,
  ) => Promise<unknown> | unknown;
  /** Optional host-owned pause/resume implementation for human verification. */
  waitForManualVerification?: (request: BrowserManualVerificationRequest) => Promise<BrowserActionResult>;
};

export type BrowserManualVerificationRequest = {
  session: BrowserSession;
  maxMs: number;
  abortSignal?: AbortSignal;
};

export type BrowserChildSessionOptions = Pick<BrowserSessionOptions,
  'actionFrameLimit' | 'browserCodeStateSessionId' | 'isMarked' | 'popupWaitMs' | 'runId' | 'slowMoMs'
> & {
  /** Keeps the parent's visible page focused after the child page is created. */
  background?: boolean;
  /** Copies per-tab sessionStorage into the child's new page on matching origins. */
  inheritSessionStorage?: boolean;
  /** Cancels a deferred child-page initialization without starting another browser. */
  abortSignal?: AbortSignal;
};

export type BrowserSessionCookie = {
  name: string;
  url: string;
  value: string;
};

export type AccessibilitySnapshotExportControlResult = {
  ok: boolean;
  /** Registered textual error code, present on failed tool results. */
  code?: import('../../errors.ts').ErrorCode;
  fileName?: string;
  path?: string;
  downloadUrl?: string;
  error?: string;
};

export type BrowserSnapshotView = 'actionable' | 'full' | 'text' | 'changes';

export type BrowserSnapshotViews = Partial<Record<BrowserSnapshotView, string>> & {
  defaultType?: BrowserSnapshotView;
};

export type { BrowserActiveSurface, BrowserPageObservation } from './browser-page-observation.ts';

export type BrowserActionResult = {
  ok: boolean;
  /** Registered textual error code, present on failed tool results. */
  code?: import('../../errors.ts').ErrorCode;
  /** Text-only action output. Structured operations return data and summary instead. */
  actual?: string;
  /** The single structured result payload. */
  data?: unknown;
  /** Compact transport-facing description of a structured result. */
  summary?: string;
  /** Stable runtime failure category used for category-specific recovery guidance. */
  failureCategory?: string;
  /** Signals a host-owned human-verification pause when no waiter is installed. */
  manualVerification?: { requested: true; maxMs: number };
  /** Runtime Skill required by an Agent-owned execution gate. */
  requiredSkillId?: string;
  /** Complete operating instructions supplied by the Agent alongside a tool result. */
  runtimeSkill?: { skillId: string; content: string; readSatisfied: true };
  /** Browser-owned control mirrored into the remote live-preview surface. */
  liveControl?: BrowserLiveNativeControl;
  /** Native select menu mirrored into the remote live-preview surface. */
  liveSelect?: BrowserLiveSelectMenu;
  /** Snapshot/observation that owns any DOM refs returned with this result. */
  snapshotId?: string;
  /** Click-specific timing breakdown for diagnosing browser action latency. */
  clickTimings?: BrowserClickTiming;
  /** A user-provided or generated image that should be attached to the next model request. */
  referenceImagePath?: string;
  /** Images emitted by browserCode that should be attached to the next model request in order. */
  referenceImagePaths?: string[];
  /** Final viewport observation, distinct from explicitly emitted image artifacts. */
  browserObservation?: { width?: number; height?: number; surfaceId?: string; visualHash?: string; id?: string; domEpoch?: number; actionable?: boolean; retention?: 'replace' | 'append' | 'keep-pair'; disabledReason?: typeof ERROR_CODES.AUTOMATIC_SCREENSHOT_DISABLED | typeof ERROR_CODES.MODEL_IMAGE_INPUT_UNAVAILABLE; status: 'available' | 'unavailable' | 'disabled'; path?: string; url?: string; capturedAt?: string; error?: string };
  /** Safe basenames for emitted screenshots. */
  screenshotFileNames?: string[];
  /** A compact continuation cursor for paged snapshot readers. */
  nextCursor?: string;
  /** Low-level page facts returned by the DOM operation protocol. Code returns an AX tree instead. */
  observation?: BrowserPageObservation;
  /** Runtime-enforced post-action verification outcome. */
  verification?: {
    status: 'passed' | 'failed' | 'required';
    detail: string;
  };
  domChanges?: {
    snapshotId?: string;
    epoch: number;
    added: string[];
    updated: string[];
    removed: string[];
    /** Non-actionable semantic changes and diagnostics observed with this delta. */
    extra: {
      added: string[];
      updated: string[];
      errors: string[];
      validationErrors: string[];
    };
    overflow: boolean;
    observation?: BrowserPageObservation;
  };
};

export type BrowserStateSnapshot = {
  tabs: BrowserTabSnapshot[];
  activePage: { url: string; title: string };
  pageState: string;
  truncated?: boolean;
};

export type BrowserClickTiming = {
  targetResolutionMs: number;
  preClickInteractionReadMs: number;
  waitForClickableMs: number;
  clickDispatchMs: number;
  popupListenerSetupMs: number;
  popupWaitMs: number;
  postActionSettleMs: number;
  verificationMs: number;
  navigationDomStabilityMs: number;
  domChangesMs: number;
  journalResetMs: number;
  resultAssemblyMs: number;
  totalMs: number;
};

type BrowserClickTimingStage = Exclude<keyof BrowserClickTiming, 'totalMs'>;

async function timeBrowserClickStage<T>(
  timings: BrowserClickTiming,
  stage: BrowserClickTimingStage,
  action: () => Promise<T>,
) {
  const startedAt = Date.now();
  try {
    return await action();
  } finally {
    timings[stage] = Date.now() - startedAt;
  }
}

type FocusedElementSummary = {
  hasFocus: boolean;
  summary: string;
  tagName?: string;
  type?: string;
  role?: string;
  ariaLabel?: string;
  placeholder?: string;
  name?: string;
  id?: string;
  className?: string;
  text?: string;
  valueLength?: number;
  contentEditable?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  selectionStart?: number;
  selectionEnd?: number;
  rect?: { x: number; y: number; width: number; height: number };
  isTextEntryTarget?: boolean;
};

type ViewportMetrics = {
  width: number;
  height: number;
  devicePixelRatio: number;
  visualViewport?: {
    width: number;
    height: number;
    offsetLeft: number;
    offsetTop: number;
    scale: number;
  };
};

type ScreenshotMetrics = {
  path: string;
  image: { width: number; height: number };
  viewport: { width: number; height: number };
  viewportMetrics: ViewportMetrics;
  devicePixelRatio: number;
  outputPixelRatio: number;
  capture: ScreenshotCaptureMode;
  generation: number;
  page: Page;
  url: string;
  scrollX: number;
  scrollY: number;
  capturedAt: number;
};

type ScreenshotTimingStep = {
  name: string;
  elapsedMs: number;
  skipped?: boolean;
  count?: number;
  path?: string;
  error?: string;
};

type ScreenshotTiming = {
  phase: string;
  capture: ScreenshotCaptureMode;
  totalMs: number;
  path: string;
  markerPath?: string;
  originalPath?: string;
  candidateCount: number;
  scrollAreaCount: number;
  candidateLabelsEnabled: boolean;
  scrollAreaLabelsEnabled: boolean;
  separateMarkerMap: boolean;
  steps: ScreenshotTimingStep[];
};

export type ScreenshotCaptureMode = 'viewport' | 'fullPage';

type ScreenshotCaptureOptions = {
  capture?: ScreenshotCaptureMode;
  outputPixelRatio?: number;
};

type InteractiveCandidate = {
  id: string;
  path: string;
  tag: string;
  role?: string;
  type?: string;
  name?: string;
  text?: string;
  className?: string;
  signals?: string[];
  nearbyText?: string;
  href?: string;
  host?: string;
  opensExternalApp?: boolean;
  externalAppProtocol?: string;
  placeholder?: string;
  ariaLabel?: string;
  title?: string;
  rect: { x: number; y: number; width: number; height: number };
  center: { x: number; y: number };
  clickable: boolean;
  input: boolean;
  disabled: boolean;
  /** True when the screenshot scan found a meaningful interior click area that
   * belongs to this element without passing through another interactive descendant. */
  hasIndependentClickArea?: boolean;
  framePath?: string;
  frameUrl?: string;
  /** True when the element lives inside a shadow root, so its DOM-index path
   * cannot be resolved from the light tree and clicks must use coordinates. */
  shadow?: boolean;
};

type DomNodeReference = {
  id: string;
  observationId?: string;
  interactive: boolean;
  capabilities?: DomActionCapability[];
  confidence?: DomActionConfidence;
  contextText?: string;
  priority?: number;
  contextId?: string;
  label: string;
  line: string;
  locatorCandidates?: string[];
  localRef?: string;
  path: string;
  signals?: string[];
  framePath?: string;
  frameUrl?: string;
  descriptor: string;
  normalizedContext: string;
  normalizedLabel: string;
  normalizedLine: string;
  searchText: string;
  semanticRoles: string[];
  state: string;
  surfaceId?: string;
  tag: string;
  viewportClip?: BrowserUseViewportClip;
};

function normalizeDomSearchText(value: unknown) {
  return String(value || '')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function indexDomNodeReference<T extends Omit<DomNodeReference, 'normalizedContext' | 'normalizedLabel' | 'normalizedLine' | 'searchText' | 'semanticRoles'>>(reference: T): DomNodeReference {
  const normalizedLabel = normalizeDomSearchText(reference.label);
  const normalizedContext = normalizeDomSearchText(reference.contextText);
  const normalizedLine = normalizeDomSearchText(reference.line);
  const tag = normalizeDomSearchText(reference.tag);
  const semanticRoles = new Set<string>([tag]);
  for (const match of normalizedLine.matchAll(/\brole="([^"]+)"/g)) semanticRoles.add(normalizeDomSearchText(match[1]));
  if (tag === 'input' || tag === 'textarea' || tag === 'contenteditable') semanticRoles.add('textbox');
  if (tag === 'select') semanticRoles.add('combobox');
  if (tag === 'a') semanticRoles.add('link');
  if (tag === 'button') semanticRoles.add('button');
  if (tag === 'input' && /\btype="checkbox"/.test(normalizedLine)) semanticRoles.add('checkbox');
  if (tag === 'input' && /\btype="radio"/.test(normalizedLine)) semanticRoles.add('radio');
  return {
    ...reference,
    normalizedContext,
    normalizedLabel,
    normalizedLine,
    searchText: normalizeDomSearchText([
      reference.label,
      reference.contextText,
      reference.line,
      reference.tag,
      reference.descriptor,
      reference.state,
    ].filter(Boolean).join(' ')),
    semanticRoles: [...semanticRoles],
  };
}

export type PageInteractiveCandidate = Omit<InteractiveCandidate, 'framePath' | 'frameUrl'>;

export type PageDomObservationPayload = {
  structuredText: string;
  interactiveCandidates: PageInteractiveCandidate[];
  links: Array<{ url: string; title: string }>;
};

type ScrollableArea = {
  id: string;
  path: string;
  tag: string;
  role?: string;
  name?: string;
  text?: string;
  rect: { x: number; y: number; width: number; height: number };
  center: { x: number; y: number };
  scroll: {
    top: number;
    left: number;
    height: number;
    width: number;
    clientHeight: number;
    clientWidth: number;
    maxTop: number;
    maxLeft: number;
    remainingUp: number;
    remainingDown: number;
    remainingLeft: number;
    remainingRight: number;
    atTop: boolean;
    atBottom: boolean;
    atLeft: boolean;
    atRight: boolean;
    canScrollUp: boolean;
    canScrollDown: boolean;
    canScrollLeft: boolean;
    canScrollRight: boolean;
  };
};

type AiDomVisibleRect = {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
  raw: DOMRect;
};

type AiDomElementBox = {
  raw: DOMRect;
  visible?: { left: number; top: number; right: number; bottom: number; width: number; height: number };
  vertical: string;
  horizontal: string;
};

export type BrowserUseViewportClip = {
  bottom: number;
  left: number;
  right: number;
  top: number;
};

export type DomActionCapability = 'click' | 'drag' | 'fill' | 'focus' | 'hover' | 'scroll' | 'select';
export type DomActionConfidence = 'high' | 'medium' | 'low';

export type BrowserUseVisibleDomSnapshot = {
  frameElements: Array<{
    rect: BrowserUseViewportClip;
    ref: string;
    size?: { height: number; width: number };
    url?: string;
  }>;
  items: Array<{
    capabilities: DomActionCapability[];
    confidence: DomActionConfidence;
    contextText: string;
    descriptor: string;
    interactive: boolean;
    label: string;
    line: string;
    locatorCandidates: string[];
    path: string;
    priority: number;
    rect?: BrowserUseViewportClip;
    ref: string;
    signals: string[];
    state: string;
    surfaceId?: string;
    tag: string;
    text: string;
  }>;
  candidateEstimate?: number;
  hasMore?: boolean;
  stateKey: string;
  nextIndex?: number;
  returnedEntries?: number;
  scannedCandidates?: number;
  startIndex?: number;
  totalEntries?: number;
  viewport: BrowserUseViewportClip;
};

export type BrowserUseDomDelta = {
  epoch: number;
  stateKey: string;
  observation: BrowserPageObservation;
  added: BrowserUseVisibleDomSnapshot['items'];
  updated: BrowserUseVisibleDomSnapshot['items'];
  extra: {
    added: BrowserUseVisibleDomSnapshot['items'];
    updated: BrowserUseVisibleDomSnapshot['items'];
  };
  removedRefs: string[];
  overflow: boolean;
};

export type BrowserUseDomJournalDelta = {
  epoch: number;
  stateKey: string;
  added: string[];
  updated: string[];
  removed: string[];
  overflow: boolean;
};

export type BrowserDomObservation = {
  actions: string;
  actionsCharLength: number;
  elements: string;
  elementsCharLength: number;
  text: string;
  textCharLength: number;
  tree: string;
  treeCharLength: number;
  domNodeCount: number;
  interactiveNodeCount: number;
  usedWorkers: boolean;
  errors: string[];
  timings: {
    totalMs: number;
  };
};

type BrowserSimplifiedDomTreeResult = {
  tree: string;
  observation: BrowserDomObservation;
};

type DomObservationPagination = DomObservationPageRecord & {
  id: string;
  lines: string[];
  navigationSequence: number;
  observation: BrowserPageObservation;
  pageMaxChars: number;
  pageStarts: number[];
  page: Page;
  url: string;
};

type AiDomRuntime = {
  version: number;
  mutationState: () => AiDomMutationStateSnapshot;
  pageObservation: () => BrowserPageObservation;
  activeSurfaceElement: () => Element | undefined;
  markSurfaceInteraction: (element: Element) => void;
  describeActionTarget: (element: Element) => import('./browser-code-runner.ts').BrowserCodeActionTarget;
  actionability: (
    element: Element,
    options?: { action?: string },
  ) => {
    ok: boolean;
    reason: string;
    descriptor: string;
    coveredBy?: string;
    coveredBySurfaceId?: string;
    activeSurfaceId?: string;
    failureKind?: 'occluded';
    preserveScroll?: boolean;
  };
  isOverlay: (element: Element) => boolean;
  isTraversable: (element: Element) => boolean;
  isRenderable: (element: Element, options?: { requirePointerEvents?: boolean }) => boolean;
  children: (element: Element) => Element[];
  flatParentElement: (node: Node) => Element | undefined;
  composedContains: (ancestor: Element, node: Element) => boolean;
  elementFromPath: (pathValue?: string) => Element | undefined;
  pathOf: (element: Element) => string | undefined;
  descriptor: (element: Element | Document) => string;
  textOf: (element: Element, maxLength?: number) => string;
  recordedEventTypes: (element: Element) => string[];
  hasActionAttribute: (element: Element) => boolean;
  hasPointerCursor: (element: Element) => boolean;
  isContentEditableOwner: (element: Element) => boolean;
  isDisabledElement: (element: Element) => boolean;
  labelControlFor: (element: Element) => Element | undefined;
  visibleDomHoverElements: () => Set<Element>;
  isActionable: (element: Element) => boolean;
  actionableTargetFor: (element: Element) => Element;
  visibleRect: (element: Element, options?: { requirePointerEvents?: boolean }) => AiDomVisibleRect | undefined;
  elementBox: (element: Element) => AiDomElementBox | undefined;
  topmostRenderableAt: (x: number, y: number, options?: { requirePointerEvents?: boolean }) => Element | undefined;
  pointBelongsToElement: (element: Element, x: number, y: number, options?: { requirePointerEvents?: boolean }) => boolean;
  visiblePointForElement: (element: Element, options?: { requirePointerEvents?: boolean }) => ({ x: number; y: number } | undefined);
  scrollState: (element: Element) => ScrollableArea['scroll'];
  visibleDomSnapshot: (options: {
    maxChars: number;
    maxElements: number;
    preserveExistingRefs?: boolean;
    viewportClip?: BrowserUseViewportClip;
  }) => BrowserUseVisibleDomSnapshot;
  fullDomSnapshot: (options: {
    maxChars: number;
    maxElements: number;
    preserveExistingRefs?: boolean;
  }) => BrowserUseVisibleDomSnapshot;
  visibleDomDelta: () => BrowserUseDomDelta;
  journalDomDelta: () => BrowserUseDomJournalDelta;
  discardDomChanges: () => { epoch: number; overflow: boolean; discardedMutations: number };
  discardDomJournal: () => { epoch: number; overflow: boolean; discardedMutations: number };
  elementText: (pathValue: string, options?: { maxChars?: number }) => ({ descriptor: string; text: string; textLength: number } | undefined);
  visibleDomPoint: (
    ref: string,
    viewportClip?: BrowserUseViewportClip,
  ) => ({
    x: number;
    y: number;
    descriptor: string;
    coveredBy?: string;
  } | undefined);
  visibleDomElement: (ref: string) => Element | undefined;
  visibleDomSelector: (ref: string) => string | undefined;
  visibleDomText: (ref: string, options?: { maxChars?: number }) => ({ descriptor: string; text: string; textLength: number } | undefined);
  selectVisibleDomOption: (ref: string, input: { value?: string; label?: string }) => ({
    ok: boolean;
    actual: string;
    value?: string;
    label?: string;
  } | undefined);
  findVisibleDomVirtualOption: (ref: string, input: { value?: string; label?: string }) => Promise<{
    ok: boolean;
    actual: string;
    item?: BrowserUseVisibleDomSnapshot['items'][number];
    point?: { x: number; y: number };
    value?: string;
    label?: string;
  }>;
  scrollVisibleDomVirtualList: (ref: string, input?: { advance?: boolean; top?: number }) => ({
    after: number;
    atBottom: boolean;
    before: number;
    maxTop: number;
    moved: boolean;
  } | undefined);
};

type AiDomMutationStateSnapshot = {
  epoch: number;
  lastMutationAt: number;
  activeSurfaceSignature?: string;
  document?: Document;
  interactionCounts?: Record<string, number>;
  interactionListener?: EventListener;
  interactionListenerDocument?: Document;
  interactionSequence?: number;
  lastInteractionAt?: number;
  lastInteractionType?: string;
};

type NavigationDomStabilitySample = {
  ready: boolean;
  signature: string;
};

type NavigationDomStabilityResult = {
  stable: boolean;
  waitedMs: number;
  quietMs: number;
  timeoutMs: number;
};

type BrowserInteractionCounts = Record<string, number>;

type BrowserScrollPosition = {
  descriptor: string;
  left: number;
  top: number;
};

type BrowserActionVerification = {
  ok: boolean;
  detail: string;
};

type SnapshotReference = {
  uid: string;
  generationId: string;
  page: Page;
  documentId: string;
  frameId: string;
  framePath?: string;
  frameUrl?: string;
  axNodeId?: string;
  backendDOMNodeId?: number;
  selector?: string;
  role: string;
  name: string;
  url?: string;
  actionable: boolean;
  actions: string[];
};

type SnapshotGeneration = {
  id: string;
  createdAt: string;
  page: Page;
  url: string;
  navigationSequence: number;
  frames: CapturedSnapshotFrame[];
  references: Map<string, SnapshotReference>;
  views: Record<SnapshotView, SnapshotRecord[]>;
  nodeCount: number;
  actionableCount: number;
  skippedFrameCount: number;
  captureSource: 'dom-snapshot' | 'full-ax-fallback';
  mutationEpochs: Record<string, number>;
  timings: {
    totalMs: number;
    captureAxMs: number;
    captureDomMs: number;
    frameTreeMs: number;
    axTreeMs: number;
    axEnrichmentMs: number;
    domFallbackMs: number;
  };
};

export type BrowserMouseAction = {
  action: 'click' | 'move' | 'drag' | 'scroll' | 'scrollIntoView';
  abortSignal?: AbortSignal;
  target?: BrowserElementTarget;
  xThousandth?: number;
  yThousandth?: number;
  toTarget?: BrowserElementTarget;
  toXThousandth?: number;
  toYThousandth?: number;
  button?: 'left' | 'right' | 'middle';
  clickCount?: number;
  force?: boolean;
  deltaX?: number;
  deltaY?: number;
};

export type BrowserKeyboardAction = {
  action: 'type' | 'press' | 'shortcut' | 'editText';
  target?: BrowserElementTarget;
  xThousandth?: number;
  yThousandth?: number;
  text?: string;
  selection?: BrowserTextSelectionSpec;
  operation?: 'setSelection' | 'insert' | 'delete' | 'replace';
  key?: string;
  keys?: string[];
  replace?: boolean;
  followByEnter?: boolean;
  allowedOrigins?: string[];
};

export type BrowserLiveInput =
  | { kind: 'browserControl'; action: 'navigate' | 'open' | 'close' | 'back' | 'forward' | 'reload'; url?: string; tabId?: string }
  | { kind: 'clipboard'; action: 'copy' | 'cut' }
  | {
      kind: 'tab';
      tabId: string;
    }
  | {
      kind: 'move';
      xRatio: number;
      yRatio: number;
      gestureId?: string;
    }
  | {
      kind: 'pointer';
      phase: 'down' | 'up' | 'cancel';
      gestureId: string;
      xRatio: number;
      yRatio: number;
      button?: 'left' | 'right' | 'middle';
      clickCount?: number;
    }
  | {
      kind: 'click';
      xRatio: number;
      yRatio: number;
      button?: 'left' | 'right' | 'middle';
      clickCount?: number;
    }
  | {
      kind: 'drag';
      xRatio: number;
      yRatio: number;
      toXRatio: number;
      toYRatio: number;
      button?: 'left' | 'right' | 'middle';
    }
  | {
      kind: 'scroll';
      xRatio: number;
      yRatio: number;
      deltaX: number;
      deltaY: number;
    }
  | {
      kind: 'key';
      key: string;
    }
  | {
      kind: 'text';
      text: string;
    }
  | {
      kind: 'select';
      xRatio: number;
      yRatio: number;
      value: string;
    }
  | {
      controlKind: 'datalist' | 'picker';
      kind: 'controlValue';
      value: string;
      xRatio: number;
      yRatio: number;
    }
  | {
      controlId: string;
      files: Array<{
        mimeType: string;
        name: string;
        path: string;
      }>;
      kind: 'files';
    }
  | {
      accept: boolean;
      dialogId: string;
      kind: 'dialog';
      promptText?: string;
    };

type BrowserLiveNativeControlPosition = {
  label: string;
  openUpwards: boolean;
  targetXRatio: number;
  targetYRatio: number;
  topRatio: number;
  widthRatio: number;
  xRatio: number;
  yRatio: number;
};

export type BrowserLiveSelectMenu = BrowserLiveNativeControlPosition & {
  kind: 'select';
  options: Array<{
    disabled: boolean;
    group?: string;
    label: string;
    selected: boolean;
    value: string;
  }>;
  selectedValue: string;
};

export type BrowserLiveNativeControl = BrowserLiveSelectMenu
  | (BrowserLiveNativeControlPosition & {
      kind: 'datalist';
      options: Array<{ label: string; value: string }>;
      value: string;
    })
  | (BrowserLiveNativeControlPosition & {
      inputType: 'color' | 'date' | 'datetime-local' | 'month' | 'time' | 'week';
      kind: 'picker';
      max?: string;
      min?: string;
      step?: string;
      value: string;
    })
  | (BrowserLiveNativeControlPosition & {
      accept: string;
      capture?: string;
      controlId: string;
      kind: 'file';
      multiple: boolean;
    });

export type BrowserLiveDialog = {
  defaultValue: string;
  dialogType: 'alert' | 'beforeunload' | 'confirm' | 'prompt';
  id: string;
  message: string;
};

export type BrowserLiveDownload = {
  artifactId?: string;
  bytes?: number;
  error?: string;
  fileName: string;
  id: string;
  url?: string;
};

export type BrowserLiveNativeEvent =
  | { dialog: BrowserLiveDialog; kind: 'dialogOpened' }
  | { dialogId: string; kind: 'dialogClosed' }
  | { control: BrowserLiveNativeControl; kind: 'controlOpened' }
  | { download: BrowserLiveDownload; kind: 'downloadStarted' | 'downloadReady' | 'downloadFailed' };

export type BrowserSelectOptionAction = {
  abortSignal?: AbortSignal;
  target?: BrowserElementTarget;
  value?: string;
  label?: string;
};

export type BrowserElementTarget = {
  kind: 'ref';
  ref: string;
};

type ResolvedBrowserActionPoint = {
  error?: string;
  reference?: SnapshotReference | DomNodeReference;
  point?: {
    x: number;
    y: number;
    descriptor: string;
    source: string;
    coveredBy?: string;
  };
};

function isSnapshotReference(reference: SnapshotReference | DomNodeReference): reference is SnapshotReference {
  return 'uid' in reference;
}

export type WindowWithAiDomRuntime = Window & {
  __aiBrowserPageRuntimeInstalled?: boolean;
  __aiMoveMouseCursor?: (x: number, y: number, options?: { kind?: string }) => Promise<void>;
  __aiGetEventListenerTypes?: (target: EventTarget) => string[];
  __aiDomRuntime?: AiDomRuntime;
  __aiDomMutationState?: AiDomMutationStateSnapshot & {
    observer?: MutationObserver;
    observerVersion?: number;
    mutationReleaseTimer?: number;
    releaseOnHidden?: () => void;
    pendingMutations?: MutationRecord[];
    pendingMutationKeys?: WeakMap<Node, Set<string>>;
    pendingOverflow?: boolean;
    journalMutations?: MutationRecord[];
    journalOverflow?: boolean;
  };
  __browserUseVisibleDomState?: {
    elementToRef: WeakMap<Element, string>;
    instanceId: string;
    nextId: number;
    refToElement: Map<string, Element>;
  };
};

type ManualVerificationDetails = {
  detected: boolean;
  evidence?: string;
  /** Visible captcha/OTP-like inputs on the page. */
  captchaFields?: Array<{ label: string; valueLength: number; filled: boolean }>;
  /** True when any captcha-like input already has user-entered content. */
  captchaAppearsFilled?: boolean;
};



type InterActionChangeJournal = {
  id: string;
  page: Page;
  startedAt: string;
  requestStartSequence: number;
  added: string[];
  updated: string[];
  removed: string[];
  errors: string[];
  overflow: boolean;
};

const manualVerificationUrlPattern = /captcha|security-check|safecheck|abnormal|robot|challenge/i;
const manualVerificationTextPatterns = [
  /captcha/i,
  /security\s*check/i,
  /verify\s+(that\s+)?you\s+are\s+(a\s+)?human/i,
  /are\s+you\s+(a\s+)?robot/i,
  /unusual|abnormal\s+traffic/i,
  /verification\s+code/i,
  /two[-\s]?factor|\b2fa\b|\botp\b/i,
  /请输入验证码/,
  /验证码错误/,
  /请完成验证/,
  /安全验证/,
  /安全校验/,
  /人机验证/,
  /拖动滑块|滑块验证/,
  /身份验证/,
];

export type BrowserTabSnapshot = {
  id: string;
  index: number;
  url: string;
  active: boolean;
  groupId: string;
};

export type BrowserTabRestoreResult = {
  attempted: number;
  created: number;
  restored: number;
  failedUrls: string[];
  tabs: BrowserTabSnapshot[];
};

export type BrowserScreencastFrame = {
  framesPerSecond: number;
  /** Encoded JPEG/PNG bytes; preview transports must not base64 round-trip them. */
  data: Buffer;
  contentType: 'image/jpeg' | 'image/png';
  capturedAt: string;
  url: string;
  viewport: { width: number; height: number };
  metadata?: { deviceHeight?: number; deviceWidth?: number };
};

type BrowserLivePreviewStateListener = (tabs: BrowserTabSnapshot[]) => void;

export type BrowserScreencastHandle = {
  metrics: () => BrowserPreviewFramePumpMetrics;
  stop: () => Promise<void>;
};

type NativeTabGroupPage = {
  tabId: number;
  url: string;
  title: string;
  active: boolean;
  groupId: number;
  windowId: number;
};

type NativeTabGroupLookup = {
  found: boolean;
  tabs: NativeTabGroupPage[];
};

type NativeTabGroupActivation = {
  ok: boolean;
  tab?: NativeTabGroupPage;
  lookup?: NativeTabGroupLookup;
};

const preparedContextInitScripts = new WeakSet<BrowserContext>();
const accessPolicyContexts = new WeakMap<BrowserContext, Parameters<BrowserContext['route']>[1]>();
const contextAccessPolicyConfigurations = new WeakMap<BrowserContext, CapabilityConfiguration>();
const pageAccessPolicyReaders = new WeakMap<Page, () => BrowserRuntimeEnvironment>();
const navigationResponseGuards = new WeakMap<Page, Promise<void>>();
const navigationResponseGuardDisposers = new WeakMap<Page, () => void>();

function guardNavigationRedirects(context: BrowserContext, page: Page, fallback: () => BrowserRuntimeEnvironment, endpoint: string) {
  let pending = navigationResponseGuards.get(page);
  if (pending) return pending;
  pending = (async () => {
    const session = await context.newCDPSession(page);
    let release: (() => void) | undefined;
    try {
      const { targetInfo } = await session.send('Target.getTargetInfo');
      const browser = context.browser();
      if (!browser) throw new Error('Browser policy requires a CDP browser connection');
      release = await ensureBrowserRedirectPolicy(browser, endpoint, targetInfo.targetId, () => (pageAccessPolicyReaders.get(page) || fallback)());
    } finally { await session.detach().catch(() => undefined); }
    const dispose = () => {
      page.off('close', dispose);
      navigationResponseGuards.delete(page);
      navigationResponseGuardDisposers.delete(page);
      release?.();
    };
    navigationResponseGuardDisposers.set(page, dispose);
    page.once('close', dispose);
  })().catch(error => { navigationResponseGuards.delete(page); throw error; });
  navigationResponseGuards.set(page, pending);
  return pending;
}
const sharedPageOwners = new WeakMap<Page, string>();
const livePreviewVisibilityRuntime = ((globalThis as typeof globalThis & {
  __webPilotLivePreviewVisibilityRuntime?: {
    bindingPages: WeakSet<Page>;
    owners: WeakMap<Page, (visible: boolean) => void>;
  };
}).__webPilotLivePreviewVisibilityRuntime ??= {
  bindingPages: new WeakSet<Page>(),
  owners: new WeakMap<Page, (visible: boolean) => void>(),
});
const livePreviewVisibilityBindingPages = livePreviewVisibilityRuntime.bindingPages;
const livePreviewVisibilityOwners = livePreviewVisibilityRuntime.owners;

function installLivePreviewVisibilityReporter() {
  const win = window as Window & {
    __webPilotLivePreviewVisibilityInstalled?: boolean;
    __webPilotReportPageVisibility?: (visible: boolean) => Promise<unknown>;
  };
  if (win.__webPilotLivePreviewVisibilityInstalled) return;
  win.__webPilotLivePreviewVisibilityInstalled = true;
  const report = () => {
    void Promise.resolve(win.__webPilotReportPageVisibility?.(document.visibilityState === 'visible')).catch(() => undefined);
  };
  document.addEventListener('visibilitychange', report, { passive: true });
  report();
}

export type BrowserSessionLifecycleState = 'idle' | 'starting' | 'ready' | 'closing' | 'closed' | 'failed';

async function timedBrowserStep<T>(
  timings: Record<string, number> | undefined,
  name: string,
  action: () => Promise<T>,
) {
  const startedAt = Date.now();
  try {
    return await action();
  } finally {
    if (timings) timings[name] = (timings[name] || 0) + Date.now() - startedAt;
  }
}

async function mapWithConcurrency<T, TResult>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<TResult>,
) {
  if (!items.length) return [] as TResult[];
  const results = new Array<TResult>(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(items.length, Math.max(1, Math.floor(concurrency))) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await mapper(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

function normalizedOriginSet(values: readonly string[]) {
  return new Set(values.flatMap((value) => {
    try {
      const origin = new URL(value).origin;
      return origin === 'null' ? [] : [origin];
    } catch {
      return [];
    }
  }));
}

export class BrowserSession {
  private downloadManager?: BrowserDownloadManager;
  private browserDownloads() {
    const receiver = this.options.host?.receiveDownload;
    if (!receiver) return undefined;
    return this.downloadManager ||= new BrowserDownloadManager(receiver, this.options.runId || this.pageGroupId, (result) => {
      this.notifyLivePreviewNative(result.ok ? {
        kind: 'downloadReady', download: { id: result.artifact.artifactId, artifactId: result.artifact.artifactId,
          fileName: result.artifact.fileName, url: result.artifact.downloadUrl || result.artifact.url },
      } : { kind: 'downloadFailed', download: { id: randomUUID(), fileName: result.fileName, error: result.error } });
    });
  }
  private stateReader?: BrowserStateReader;
  private sessionScheduler?: BrowserSessionScheduler;
  private withSessionOperation<T>(operation: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.closePromise) return Promise.reject(new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'Browser session is closing.'));
    return (this.sessionScheduler ||= new BrowserSessionScheduler()).run(operation, signal);
  }

  private browser?: Browser;
  private browserServer?: BrowserServer;
  private browserCodeConnection?: BrowserCodeConnection;
  private readonly closeHooks = new Set<() => Promise<void>>();
  private browserCodeKernel?: BrowserCodeKernel;
  private browserCodeInitScript = '';
  private browserCodeTargetIds = new WeakMap<Page, string>();
  private browserCodeKernelRevision?: number;
  private lifecycle: BrowserSessionLifecycleState = 'idle';
  private startPromise?: Promise<void>;
  private closePromise?: Promise<void>;
  private context?: BrowserContext;
  private page?: Page;

  private readonly networkDiagnostics = new BrowserNetworkDiagnostics(
    (key) => this.configuredValue(key), (page, source, message) => this.recordDomChangeError(page, source, message),
  );
  private domChangeErrors: string[] = [];
  private domChangeErrorFingerprintsByPage = new WeakMap<Page, Set<string>>();
  private attachedPages = new WeakSet<Page>();






  private lastScreenshotMetrics?: ScreenshotMetrics;
  private screenshotGenerationSequence = 0;
  private lastInteractiveCandidates: InteractiveCandidate[] = [];
  private lastDomNodeReferences = new Map<string, DomNodeReference>();
  private domVisiblePublicIdByFrameLocalRef = new Map<string, string>();
  private domVisibleSnapshotKey?: string;
  private domVisibleObservationId?: string;
  private domVisibleExposedReferenceIds = new Set<string>();
  private domVisibleEpoch = 0;
  private domVisibleNextPublicId = 1;
  private domObservationPagination?: DomObservationPagination;
  private domObservationPaginationSequence = 0;
  private interActionChangeJournal?: InterActionChangeJournal;
  private interActionChangeJournalSequence = 0;
  private lastScrollableAreas: ScrollableArea[] = [];
  private lastScreenshotTiming?: ScreenshotTiming;
  private latestBrowserObservation?: BrowserActionResult['browserObservation'];
  private browserViewportEvidence?: BrowserCodeViewportEvidence;

  private visualSurfaceIds = new WeakMap<Page, string>();
  private latestVisualFrameContext?: { observationId: string; key: string; clickMarker?: string };
  private lastVisualClick?: { surfaceId: string; x: number; y: number };

  /** Pure pixel observation for the Agent route; no DOM/AX extraction. */
  private async captureVisualFrame(runId: string, signal?: AbortSignal, settle = true): Promise<NonNullable<BrowserActionResult['browserObservation']>> {
    signal?.throwIfAborted();
    const page = this.activePage;
    if (page.isClosed()) throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'Current browser surface is closed.');
    const surfaceId = this.visualSurfaceIds.get(page) || randomUUID();
    this.visualSurfaceIds.set(page, surfaceId);
    // Input dispatch and navigation commit both precede asynchronous rendering.
    // Wait on browser lifecycle/pixels only; pure visual mode must not read DOM/AX.
    const startedAt = Date.now();
    const deadline = startedAt + 4000;
    if (settle) {
      await raceWithAbort(page.waitForLoadState('domcontentloaded', { timeout: 1500 }).catch(error => {
        if (!(error instanceof Error) || error.name !== 'TimeoutError') throw error;
      }), signal);
    }
    let url = page.url();
    const client = await page.context().newCDPSession(page);
    // Browser viewport metadata does not extract DOM/AX or execute page script.
    // Keep scroll, zoom and same-URL navigation guards independent of video pixels.
    const readContext = async () => {
      const { cssVisualViewport, cssLayoutViewport } = await raceWithAbort(client.send('Page.getLayoutMetrics'), signal);
      return JSON.stringify({ surfaceId, url: page.url(), navigation: this.navigationSequenceByPage.get(page) || 0,
        viewport: cssVisualViewport, layoutWidth: cssLayoutViewport.clientWidth, layoutHeight: cssLayoutViewport.clientHeight });
    };
    let bytes: Buffer | undefined;
    let contextKey = '';
    try {
      let previousHash: string | undefined;
      let stableSince = Date.now();
      do {
        signal?.throwIfAborted();
        if (page !== this.activePage) throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'Browser surface changed during capture.');
        const before = await readContext();
        // Playwright's scale:'css' uses a scaled CDP clip. Chromium temporarily
        // resizes its visible surface for that clip, making a headed window pulse
        // during the settle loop. Resize the captured pixels outside the browser.
        const sample = await this.capturePngBuffer({
          capture: 'viewport', outputPixelRatio: 1, page, signal,
          // Pixel settling is a sampling budget, not the timeout of the last
          // capture. A slow renderer must not get a shrinking 1–4 second timeout.
          timeoutMs: DEFAULT_SCREENSHOT_TIMEOUT_MS,
        });
        const after = await readContext();
        if (before !== after) {
          if (!settle) throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'Browser viewport or document changed during capture.');
          // Discard frames spanning navigation/scroll; do not return an earlier frame.
          bytes = undefined;
          previousHash = undefined;
          stableSince = Date.now();
        } else {
          const hash = createHash('sha256').update(sample).digest('hex');
          if (hash !== previousHash || after !== contextKey) stableSince = Date.now();
          previousHash = hash;
          bytes = sample;
          contextKey = after;
          url = page.url();
          if (!settle || (Date.now() - startedAt >= 1000 && Date.now() - stableSince >= 500)) break;
        }
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) break;
        await raceWithAbort(new Promise<void>(resolve => setTimeout(resolve, Math.min(200, remainingMs))), signal);
      } while (Date.now() < deadline);
    } finally {
      await client.detach().catch(() => undefined);
    }
    signal?.throwIfAborted();
    if (!bytes) throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'Browser viewport or document changed during capture. Observe again.');
    if (page !== this.activePage || page.url() !== url) throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'Browser surface changed during capture.');
    if (bytes.length < 24 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'Invalid PNG observation.');
    const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
    if (!width || !height || width > 8192 || height > 8192) throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'Invalid observation dimensions.');
    // Hash the page pixels before adding the host's click annotation.
    const visualHash = createHash('sha256').update(bytes).digest('hex');
    const click = this.lastVisualClick?.surfaceId === surfaceId && this.lastVisualClick.x < width && this.lastVisualClick.y < height
      ? this.lastVisualClick : undefined;
    const clickMarker = click ? `${click.x},${click.y}` : undefined;
    const previous = this.latestBrowserObservation;
    if (previous?.status === 'available' && previous.visualHash === visualHash && previous.surfaceId === surfaceId && previous.url === url
      && this.latestVisualFrameContext && this.latestVisualFrameContext.observationId === previous.id && this.latestVisualFrameContext.key === contextKey
      && this.latestVisualFrameContext.clickMarker === clickMarker) {
      return this.latestBrowserObservation = { ...previous, capturedAt: new Date().toISOString(), actionable: true };
    }
    const dir = this.artifactDirectory(runId);
    await mkdir(dir, { recursive: true });
    const id = randomUUID(), imagePath = path.join(dir, `observation-${id}.png`);
    if (click) {
      // Screenshots use CSS pixels, so a 1.5px radius gives a 3px diameter
      // centered on the actual click, including on high-DPI displays.
      const overlay = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><circle cx="${click.x}" cy="${click.y}" r="1.5" fill="#ff0000"/></svg>`);
      bytes = await sharp(bytes).composite([{ input: overlay }]).png().toBuffer();
      signal?.throwIfAborted();
    }
    await writeFile(imagePath, bytes);
    this.latestVisualFrameContext = { observationId: id, key: contextKey, clickMarker };
    return this.latestBrowserObservation = { id, status: 'available', actionable: true, surfaceId, visualHash,
      width, height, path: imagePath, url, capturedAt: new Date().toISOString(), retention: 'replace' };
  }

  async captureBrowserObservation(runId: string, abortSignal?: AbortSignal, authorizeCodeCoordinates = false) {
    return this.withSessionOperation(async (signal) => {
      this.browserViewportEvidence = undefined;
      try {
        const observation = await this.captureVisualFrame(runId, signal);
        if (!authorizeCodeCoordinates) return observation;
        const page = this.activePage;
        const geometry = await page.evaluate(() => {
          const win = window as Window & { __aiCoordinateEvidenceDocumentId?: string; __aiDomMutationState?: { epoch?: number } };
          win.__aiCoordinateEvidenceDocumentId ||= Date.now() + '-' + Math.random();
          return { documentId: win.__aiCoordinateEvidenceDocumentId, url: location.href,
            domEpoch: Number(win.__aiDomMutationState?.epoch || 0), width: innerWidth, height: innerHeight,
            devicePixelRatio, scrollX, scrollY };
        }).catch(() => undefined);
        signal.throwIfAborted();
        if (geometry && page === this.activePage && geometry.url === observation.url) {
          this.browserViewportEvidence = { ...geometry, capturedAt: Date.now() };
        }
        return this.latestBrowserObservation = { ...observation, actionable: Boolean(this.browserViewportEvidence) };
      } catch (error) {
        // Optional pre-request pixels are not an AI/provider failure. Revoke
        // stale coordinate evidence and let the caller recover with live state.
        this.latestVisualFrameContext = undefined;
        this.latestBrowserObservation = { status: 'unavailable', actionable: false,
          error: error instanceof Error ? error.message : String(error) };
        signal.throwIfAborted();
        return this.latestBrowserObservation;
      }
    }, abortSignal);
  }

  /** Browser chrome operations, independent of DOM and screenshot targeting. */
  async executeBrowserControl(input: {
    action: 'navigate' | 'tabs'; url?: string; tabOperation?: 'list' | 'open' | 'select' | 'close';
    tabId?: string; abortSignal?: AbortSignal;
  }): Promise<BrowserActionResult> {
    return this.withSessionOperation(async signal => {
      const operation = input.action === 'navigate' ? 'navigate' : input.tabOperation;
      if (!operation || !['navigate', 'list', 'open', 'select', 'close'].includes(operation)) return { ok: false, actual: 'Unknown browser control operation; nothing executed.' };
      const url = input.url ?? (operation === 'open' ? 'about:blank' : undefined);
      if (operation === 'navigate' || operation === 'open') {
        try {
          if (!url || (!['http:', 'https:'].includes(new URL(url).protocol) && url !== 'about:blank')) throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'Invalid URL');
        } catch { return { ok: false, actual: 'Use an absolute HTTP(S) URL or about:blank; nothing executed.' }; }
      }
      await this.refreshSessionGroupPages({ forceNativeRefresh: true });
      const result = () => ({ operation, url: this.page && !this.page.isClosed() ? this.page.url() : '', tabs: this.getTabsSnapshot(), businessOutcome: 'unverified' });
      if (operation === 'list') return { ok: true, summary: 'Listed current browser tabs.', data: result() };
      let target: Page | undefined;
      if (operation === 'select' || operation === 'close') {
        target = this.sessionPages().find(page => this.livePreviewTabId(page) === input.tabId);
        if (!target) return { ok: false, actual: 'Tab is not in this session. Use tabs list and select a current tabId; nothing executed.' };
      }
      signal.throwIfAborted();
      this.latestBrowserObservation = { status: 'unavailable', actionable: false, error: 'Browser page/tab changed. Capture a fresh observation before page input.' };
      this.browserViewportEvidence = undefined;
      this.stateReader?.clear();
      try {
        if (operation === 'select') await this.activateSessionPage(target!);
        else if (operation === 'close') {
          let replacement = this.sessionPages().find(page => page !== target);
          if (!replacement) {
            replacement = await this.activePage.context().newPage();
            this.claimPage(replacement, { makeActive: false });
            await this.ensurePageGroup(replacement);
          }
          if (target === this.activePage) await this.activateSessionPage(replacement);
          await target!.close();
        } else {
          if (operation === 'open') {
            const page = await this.activePage.context().newPage();
            this.claimPage(page, { makeActive: false });
            await this.ensurePageGroup(page);
            await this.activateSessionPage(page);
          }
          await raceWithAbort(this.activePage.goto(url!, { waitUntil: 'commit', timeout: 30_000 }), signal);
          await this.ensurePageGroup(this.activePage);
        }
        signal.throwIfAborted();
        this.notifyLivePreviewTabsChanged();
        return { ok: true, summary: `Browser control ${operation} returned; verify the current destination before dependent page actions.`,
          data: { ...result(), next: 'Read a fresh observation/state and verify the destination before dependent page actions.' } };
      } catch (error) {
        return { ok: false, failureCategory: ERROR_CODES.EXECUTION_UNCERTAIN,
          actual: 'Browser control outcome is uncertain. Inspect current tabs and observation; do not repeat automatically.',
          data: { ...result(), outcome: 'unknown', safeToRetry: false, error: String(error) }, browserObservation: this.latestBrowserObservation };
      }
    }, input.abortSignal);
  }

  async executeVisualBrowserAction(input: {
    observationId: string; kind: 'click' | 'hover' | 'move' | 'drag' | 'scroll' | 'type' | 'key'; x?: number; y?: number;
    endX?: number; endY?: number; button?: 'left' | 'right' | 'middle'; clickCount?: number; steps?: number;
    modifiers?: Array<'Control' | 'Shift' | 'Alt' | 'Meta'>;
    deltaX?: number; deltaY?: number; text?: string; key?: string;
    observationMode?: 'replace' | 'append' | 'keep-pair'; runId: string; abortSignal?: AbortSignal;
    onExecuting?: () => Promise<void>;
  }): Promise<BrowserActionResult> {
    return this.withSessionOperation(async signal => {
      if (input.kind === 'key' && /^(?:(?:Control|ControlOrMeta|Meta)\+(?:Shift\+)?(?:l|t|w|n|Tab|PageUp|PageDown|[1-9])|Alt\+(?:d|ArrowLeft|ArrowRight)|F5|F6)$/i.test(input.key || '')) {
        return { ok: false, actual: 'Page keyboard input cannot operate browser chrome; nothing executed. Use navigate for URLs and tabs for opening, listing, selecting or closing tabs.' };
      }
      const original = this.latestBrowserObservation;
      const originalContext = this.latestVisualFrameContext;
      const observationAgeMs = Date.now() - Date.parse(original?.capturedAt || '');
      const staleReason = !original ? ERROR_CODES.MISSING_OBSERVATION
        : original.id !== input.observationId ? 'observation-id-mismatch'
        : !original.actionable ? 'observation-not-actionable'
        : !originalContext || originalContext.observationId !== original.id ? ERROR_CODES.MISSING_VIEWPORT_EVIDENCE
        : !Number.isFinite(observationAgeMs) ? ERROR_CODES.INVALID_CAPTURE_TIME
        : observationAgeMs > 60000 ? 'observation-expired' : undefined;
      if (staleReason || !original || !originalContext) return { ok: false, failureCategory: ERROR_CODES.STATE_CONFLICT,
        actual: `Stale observation (${staleReason}${staleReason === 'observation-expired' ? `: ${Math.round(observationAgeMs / 1000)}s old, limit 60s` : ''}); no action executed. Capture and decide again.`,
        data: { outcome: 'not-executed', reason: staleReason, requestedObservationId: input.observationId,
          currentObservationId: original?.id, observationAgeMs: Number.isFinite(observationAgeMs) ? observationAgeMs : undefined, maxAgeMs: 60000 } };
      let fresh: NonNullable<BrowserActionResult['browserObservation']>;
      try { fresh = await this.captureVisualFrame(input.runId, signal, false); }
      catch (error) {
        this.latestBrowserObservation = { status: 'unavailable', actionable: false, error: String(error) };
        return { ok: false, failureCategory: ERROR_CODES.STATE_CONFLICT, actual: 'Could not capture the current page before input; no action executed. Observe again before deciding.',
          data: { outcome: 'not-executed', error: String(error) }, browserObservation: this.latestBrowserObservation };
      }
      // The image ID identifies exact pixels, not whether coordinates are still
      // usable. Live video, chat, animations and caret blinking change it constantly.
      if (original.surfaceId !== fresh.surfaceId || original.url !== fresh.url
        || original.width !== fresh.width || original.height !== fresh.height
        || originalContext.key !== this.latestVisualFrameContext?.key) return { ok: false, failureCategory: ERROR_CODES.STATE_CONFLICT,
          actual: 'Browser surface, document, route, scroll position or viewport changed; no action executed. Inspect the fresh observation and decide again.',
          data: { outcome: 'not-executed' }, browserObservation: fresh };
      const page = this.activePage;
      if (['click', 'hover', 'move', 'drag', 'scroll'].includes(input.kind) && (!Number.isFinite(input.x) || !Number.isFinite(input.y)
        || input.x! < 0 || input.y! < 0 || input.x! >= fresh.width! || input.y! >= fresh.height!)) return { ok: false, actual: 'Coordinates outside current CSS viewport; no action executed.' };
      if (input.kind === 'drag' && (!Number.isFinite(input.endX) || !Number.isFinite(input.endY)
        || input.endX! < 0 || input.endY! < 0 || input.endX! >= fresh.width! || input.endY! >= fresh.height!)) return { ok: false, actual: 'Drag endpoint outside current CSS viewport; no action executed.' };
      if (input.kind === 'type' && typeof input.text !== 'string') return { ok: false, actual: 'type requires text.' };
      if (input.kind === 'key' && !input.key) return { ok: false, actual: 'key requires a key.' };
      await input.onExecuting?.();
      signal.throwIfAborted();
      this.latestBrowserObservation = { ...fresh, actionable: false };
      this.browserViewportEvidence = undefined;
      const button = input.button || 'left';
      const heldModifiers: string[] = [];
      const failedChordKeys: string[] = [];
      const releaseErrors: string[] = [];
      let mouseHeld = false;
      let inputError: unknown;
      let inputFailed = false;
      try {
        for (const modifier of new Set(input.modifiers || [])) {
          signal.throwIfAborted();
          heldModifiers.push(modifier);
          await page.keyboard.down(modifier);
        }
        signal.throwIfAborted();
        if (input.kind === 'click') {
          mouseHeld = true;
          await page.mouse.click(input.x!, input.y!, { button, clickCount: input.clickCount || 1 });
          mouseHeld = false;
          this.lastVisualClick = { surfaceId: fresh.surfaceId!, x: input.x!, y: input.y! };
        } else if (input.kind === 'hover' || input.kind === 'move') await page.mouse.move(input.x!, input.y!, { steps: input.steps || 1 });
        else if (input.kind === 'drag') {
          await page.mouse.move(input.x!, input.y!);
          signal.throwIfAborted();
          mouseHeld = true;
          await page.mouse.down({ button });
          signal.throwIfAborted();
          await page.mouse.move(input.endX!, input.endY!, { steps: input.steps || 12 });
          await page.mouse.up({ button });
          mouseHeld = false;
        }
        else if (input.kind === 'scroll') {
          await page.mouse.move(input.x!, input.y!);
          await page.mouse.wheel(input.deltaX || 0, input.deltaY || 0);
        } else if (input.kind === 'type') await page.keyboard.type(input.text!, {
          delay: boundedNonNegativeIntegerEnv('BROWSER_KEYBOARD_TYPE_DELAY_MS', 50, 200, this.runtimeEnvironment()),
        });
        else {
          try { await page.keyboard.press(input.key!); }
          catch (error) {
            failedChordKeys.push(...input.key!.split('+').filter(Boolean));
            if (input.key!.endsWith('+')) failedChordKeys.push('+');
            throw error;
          }
        }
      } catch (error) {
        inputFailed = true;
        inputError = error;
      } finally {
        // Release on the original page even if the gesture navigates or fails.
        // Cleanup must run without the aborted action signal.
        if (mouseHeld) {
          try { await page.mouse.up({ button }); } catch (error) { releaseErrors.push(String(error)); }
        }
        for (const key of [...failedChordKeys, ...heldModifiers].reverse()) {
          try { await page.keyboard.up(key); } catch (error) { releaseErrors.push(String(error)); }
        }
      }
      if (inputFailed || releaseErrors.length) {
        this.latestBrowserObservation = { status: 'unavailable', actionable: false, error: String(inputError || releaseErrors.join('; ')) };
        return { ok: false, actual: 'Browser gesture outcome is uncertain. Inspect current state and choose the next action using fresh evidence.',
          failureCategory: ERROR_CODES.EXECUTION_UNCERTAIN, data: { outcome: 'unknown', safeToRetry: false, error: String(inputError || 'Input release failed'), releaseErrors }, browserObservation: this.latestBrowserObservation };
      }
      // The input returned successfully. A navigation/capture race afterwards
      // makes the observation unavailable, not the input outcome uncertain.
      try {
        const after = await this.captureVisualFrame(input.runId, signal);
        after.retention = input.observationMode || (input.kind === 'scroll' ? 'append' : 'replace');
        const visualChanged = fresh.visualHash !== after.visualHash || fresh.url !== after.url || fresh.surfaceId !== after.surfaceId;
        return { ok: true, actual: JSON.stringify({ outcome: 'executed', before: input.observationId, after: after.id,
          visualChanged, businessOutcome: 'unverified',
          ...(!visualChanged ? { next: 'No visible change at capture time. Verify focus/loading and the intended gesture before repeating.' } : {}) }),
          browserObservation: after, referenceImagePath: after.path };
      } catch (error) {
        this.latestBrowserObservation = { status: 'unavailable', actionable: false, error: String(error) };
        return { ok: true, actual: 'Page input executed, but its follow-up screenshot is unavailable. Observe the current page and verify the outcome before another action.',
          data: { outcome: 'executed', businessOutcome: 'unverified', observationError: String(error) }, browserObservation: this.latestBrowserObservation };
      }
    }, input.abortSignal);
  }

  async getBrowserObservation(abortSignal?: AbortSignal) {
    if (!this.automaticBrowserScreenshotEnabled()) return { status: 'disabled' as const };
    const evidence = this.browserViewportEvidence;
    if (this.latestBrowserObservation?.status === 'available' && evidence) {
      const page = this.page;
      const deadline = new BrowserOperationDeadline(2000, abortSignal);
      let current: Omit<BrowserCodeViewportEvidence, 'capturedAt'> | undefined;
      try {
        current = page && !page.isClosed() ? await deadline.step('observation-freshness', () => page.evaluate(() => {
          const win = window as Window & { __aiCoordinateEvidenceDocumentId?: string; __aiDomMutationState?: { epoch?: number } };
          return { documentId: win.__aiCoordinateEvidenceDocumentId || '', url: location.href,
            domEpoch: Number(win.__aiDomMutationState?.epoch || 0), width: innerWidth, height: innerHeight, devicePixelRatio, scrollX, scrollY };
        })) : undefined;
      } catch { abortSignal?.throwIfAborted(); }
      finally { deadline.dispose(); }
      if (!current || Object.entries(current).some(([key, value]) => evidence[key as keyof BrowserCodeViewportEvidence] !== value) || Date.now() - evidence.capturedAt > 300_000) {
        this.browserViewportEvidence = undefined;
        this.latestBrowserObservation = { status: 'unavailable', error: 'The page changed since this observation. Read current DOM or emit a fresh viewport before dependent actions.' };
      }
    }
    return this.latestBrowserObservation;
  }

  automaticBrowserScreenshotEnabled() {
    return String(this.configuredValue('BROWSER_CODE_AUTO_SCREENSHOT') ?? 'true').trim().toLowerCase() !== 'false';
  }

  private ownedPages = new Set<Page>();
  private automationObserver?: Browser;
  private browserOwnership: BrowserOwnership = 'launched';
  private releaseSharedBrowser?: (force?: boolean) => Promise<void>;
  private parentBrowserSession?: BrowserSession;
  private childBrowserSessions = new Set<BrowserSession>();
  private managedProfileDir?: string;
  private livePreviewStateListeners = new Set<BrowserLivePreviewStateListener>();
  private livePreviewNativeListeners = new Set<(event: BrowserLiveNativeEvent) => void>();
  private activeScreencasts = new Set<BrowserScreencastHandle>();
  private livePreviewPointer?: {
    button: 'left' | 'right' | 'middle';
    clickCount: number;
    gestureId: string;
    page: Page;
    pressed: boolean;
    startX: number;
    startY: number;
    moved: boolean;
    download?: { fileName: string; url: string };
  };
  private livePreviewPopupWatchCounts = new WeakMap<Page, number>();
  private liveDialogOpenedWaiters = new Set<(page: Page) => void>();
  private pendingLiveDialogs = new Map<string, { descriptor: BrowserLiveDialog; dialog: Dialog; page: Page }>();
  private pendingLiveFileInputs = new Map<string, { element: ElementHandle<HTMLInputElement>; page: Page }>();
  private livePreviewTabsNotifyScheduled = false;
  private contextPageListener?: (page: Page) => void;
  private pageDiscoveryListener?: (page: Page) => void;
  private pageGroupInitScriptPages = new WeakSet<Page>();
  private pageGroupMarkPromises = new WeakMap<Page, Promise<void>>();
  private navigationSequenceByPage = new WeakMap<Page, number>();
  private browserRuntimeRevisionByFrame = new WeakMap<Frame, number>();
  private browserRuntimeInstalledRevisionByFrame = new WeakMap<Frame, string>();
  private livePreviewExplicitPageSelectionAt = 0;
  private livePreviewExplicitPageSelectionSequence = 0;
  private livePreviewBackgroundPageUntil = new WeakMap<Page, number>();
  private livePreviewBackgroundPopupOpeners = new WeakSet<Page>();
  private livePreviewDownloadGestureUntil = new WeakMap<Page, number>();
  private livePreviewDownloadListeners = new Map<Page, (download: PlaywrightDownload) => void>();
  private pageListenerDisposers = new Map<Page, () => void>();
  private pageOwnershipCloseListeners = new Map<Page, () => void>();
  private configuredViewportKeyByPage = new WeakMap<Page, string>();
  private livePreviewNativeTabRefreshAt = 0;
  private livePreviewTabIdSequence = 0;
  private livePreviewTabIds = new WeakMap<Page, string>();
  private nativeTabIdByPage = new WeakMap<Page, number>();
  private nativeTabGrouperEnabled = false;
  private usesSessionGroupPageSelection = false;
  private snapshotGeneration?: SnapshotGeneration;
  private snapshotGenerationPromise?: Promise<SnapshotGeneration>;
  private snapshotGenerationSequence = 0;
  private snapshotUidSequence = 0;
  private snapshotUidByIdentity = new Map<string, { uid: string; lastSeenGeneration: number }>();
  private snapshotPageSequence = 0;
  private snapshotPageIds = new WeakMap<Page, string>();
  private accessibilitySnapshotExportControlInstalled = false;
  private accessibilitySnapshotExporter?: () => Promise<AccessibilitySnapshotExportControlResult>;
  private visitedOrigins = new Set<string>();
  private readonly pageGroupId: string;
  private capabilityConfiguration: CapabilityConfiguration;
  private browserSurface: BrowserSessionSurface = 'external';
  private transportKind?: BrowserSessionTransportKind;

  constructor(private readonly options: BrowserSessionOptions = {}) {
    this.capabilityConfiguration = Object.freeze({ ...options.configuration });
    this.pageGroupId = normalizePageGroupId(options.sessionGroupId || options.runId);
  }

  /** Applies host-loaded settings before a lazily created session is started. */
  configure(configuration: CapabilityConfiguration | undefined) {
    if (!configuration) return this;
    this.capabilityConfiguration = Object.freeze({
      ...this.capabilityConfiguration,
      ...configuration,
    });
    if (this.context) contextAccessPolicyConfigurations.set(this.context, this.capabilityConfiguration);
    if (!this.automaticBrowserScreenshotEnabled()) {
      this.latestBrowserObservation = undefined;
      this.browserViewportEvidence = undefined;
    }
    return this;
  }

  private runtimeEnvironment(): BrowserRuntimeEnvironment {
    return { ...(this.options.inheritEnvironment === false ? {} : process.env), ...this.capabilityConfiguration };
  }

  private configuredValue(key: string) {
    return this.capabilityConfiguration[key] ?? (this.options.inheritEnvironment === false ? undefined : process.env[key]);
  }

  private snapshotFrameConcurrency() {
    return boundedPositiveIntegerEnv(
      'BROWSER_SNAPSHOT_FRAME_CONCURRENCY',
      4,
      1,
      16,
      this.runtimeEnvironment(),
    );
  }

  isUsable() {
    try {
      if (!this.context) return false;
      if (this.browser && !this.browser.isConnected()) return false;
      return this.sessionPages().length > 0;
    } catch {
      return false;
    }
  }

  currentUrl() {
    try {
      return this.activePage.url();
    } catch {
      return '';
    }
  }

  /** Browser transports may attach to this session without owning its browser. */
  browserAutomationConnection(): BrowserCodeConnection {
    if (!this.browserCodeConnection || !this.isUsable()) throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'Browser session is not ready for an external automation transport.');
    return { ...this.browserCodeConnection };
  }

  async browserAutomationTarget() {
    const page = this.activePage;
    const connection = await page.context().newCDPSession(page);
    try {
      const { targetInfo } = await connection.send('Target.getTargetInfo');
      return { ...this.browserAutomationConnection(), targetId: targetInfo.targetId, sessionGroupId: this.pageGroupId };
    } finally { await connection.detach().catch(() => undefined); }
  }

  async selectAutomationTarget(targetId: string) {
    for (const candidateContext of new Set([this.context, ...(this.browser?.contexts() || [])])) for (const page of candidateContext?.pages() || []) {
      const context = page.context();
      const connection = await context.newCDPSession(page).catch(() => undefined);
      if (!connection) continue;
      let id: string | undefined;
      try { id = (await connection.send('Target.getTargetInfo')).targetInfo.targetId; }
      finally { await connection.detach().catch(() => undefined); }
      if (id !== targetId) continue;
      const group = await page.evaluate(() => document.documentElement?.getAttribute('data-ai-web-test-session-group-id')
        || String(window.name || '').match(/^AI_WEB_TEST_SESSION_GROUP:([^;]+)/)?.[1] || '').catch(() => '');
      if (group !== this.pageGroupId) throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'Browser target belongs to another session.');
      await this.prepareContext(context, { claimPages: false });
      this.context = context; this.installOwnedPageDiscovery(context);
      this.claimPage(page, { allowSteal: true }); this.page = page;
      await this.ensurePageGroup(page);
      return;
    }
    // A Playwright server connection may not publish pages created by another
    // client. Refresh its snapshot and rebind this session's pages by Chromium
    // target id. Keep one observer connection and preserve public tab ids.
    if (this.browserCodeConnection) {
      const { chromium } = await import('patchright');
      const connection = this.browserCodeConnection;
      const observer = connection.protocol === 'playwright' ? await chromium.connect(connection.endpoint) : await chromium.connectOverCDP(connection.endpoint);
      try {
        const targets = new Map<string, Page>();
        for (const context of observer.contexts()) for (const page of context.pages()) {
          const channel = await context.newCDPSession(page);
          try { targets.set((await channel.send('Target.getTargetInfo')).targetInfo.targetId, page); }
          finally { await channel.detach().catch(() => undefined); }
        }
        const selected = targets.get(targetId);
        if (!selected) throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'The attached browser target is no longer available.');
        const groupOf = (page: Page) => page.evaluate(() => document.documentElement?.getAttribute('data-ai-web-test-session-group-id')
          || String(window.name || '').match(/^AI_WEB_TEST_SESSION_GROUP:([^;]+)/)?.[1] || '').catch(() => '');
        if (await groupOf(selected) !== this.pageGroupId) throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'Browser target belongs to another session.');
        const ids = new Map<string, string>();
        for (const page of this.sessionPages()) {
          const id = await this.browserCodeTargetId(page).catch(() => undefined);
          if (id) ids.set(id, this.livePreviewTabId(page));
        }
        if (this.context && this.contextPageListener) this.context.off('page', this.contextPageListener);
        if (this.context && this.pageDiscoveryListener) this.context.off('page', this.pageDiscoveryListener);
        this.contextPageListener = undefined; this.pageDiscoveryListener = undefined;
        for (const page of this.ownedPages) this.detachPageListeners(page);
        this.ownedPages.clear();
        const context = selected.context();
        await this.prepareContext(context, { claimPages: false });
        this.context = context; this.installOwnedPageDiscovery(context);
        for (const [id, page] of targets) if (page.context() === context && await groupOf(page) === this.pageGroupId) {
          if (ids.has(id)) this.livePreviewTabIds.set(page, ids.get(id)!);
          this.claimPage(page, { allowSteal: true, makeActive: false });
        }
        this.page = selected;
        const previous = this.automationObserver; this.automationObserver = observer;
        await previous?.close().catch(() => undefined);
        return;
      } catch (error) { await observer.close().catch(() => undefined); throw error; }
    }
    throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'The attached browser target is no longer available.');
  }

  async focusActivePage() {
    await this.activePage.bringToFront();
  }

  onClose(handler: () => Promise<void>) {
    this.closeHooks.add(handler);
    return () => this.closeHooks.delete(handler);
  }

  hasNonBlankActivePage() {
    try {
      return !isBlankPage(this.activePage);
    } catch {
      return false;
    }
  }

  captureCheckpoint(signal?: AbortSignal, storageKeys?: string[]) {
    return this.withSessionOperation(active => captureSiteCheckpoint(this.activePage, active, storageKeys), signal);
  }

  restoreCheckpoint(checkpoint: SiteCheckpoint, signal?: AbortSignal) {
    return this.withSessionOperation(active => restoreSiteCheckpoint(this.activePage, checkpoint, active), signal);
  }

  async exportStorageState() {
    return this.context?.storageState({ indexedDB: true });
  }

  private async sessionStorageByOrigin() {
    const snapshots = await Promise.all(this.sessionPages().map(async (page) => {
      if (page.isClosed()) return undefined;
      return page.evaluate(() => {
        if (!/^https?:$/.test(location.protocol)) return undefined;
        return {
          origin: location.origin,
          values: Object.fromEntries(Array.from({ length: sessionStorage.length }, (_, index) => {
            const key = sessionStorage.key(index);
            return key === null ? undefined : [key, sessionStorage.getItem(key) || ''];
          }).filter((item): item is [string, string] => Boolean(item))),
        };
      }).catch(() => undefined);
    }));
    return Object.fromEntries(snapshots
      .filter((item): item is { origin: string; values: Record<string, string> } => Boolean(item?.origin))
      .map((item) => [item.origin, item.values]));
  }

  /** An unstarted reserved child keeps the session identity already held by tool runtimes. */
  async forkChildSession(options: BrowserChildSessionOptions, reservedChild?: BrowserSession): Promise<BrowserSession> {
    const assertReservedChild = () => {
      if (!reservedChild) return;
      if (reservedChild === this || reservedChild.lifecycle !== 'idle' || reservedChild.startPromise
        || reservedChild.closePromise || reservedChild.context || reservedChild.browser || reservedChild.ownedPages.size) {
        throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'A reserved child browser must be an independent, unstarted session.');
      }
      if (reservedChild.options.runId !== options.runId
        || reservedChild.options.browserCodeStateSessionId !== (options.browserCodeStateSessionId || this.options.browserCodeStateSessionId)) {
        throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'The reserved child browser scope must match its fork options.');
      }
    };
    options.abortSignal?.throwIfAborted();
    assertReservedChild();
    if (!this.context || !this.isUsable()) throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'Parent browser session has not started');
    const context = this.context;
    const restorePage = options.background === false ? undefined : this.page;
    const inheritedSessionStorage = options.inheritSessionStorage === false
      ? {}
      : await this.sessionStorageByOrigin();
    options.abortSignal?.throwIfAborted();
    assertReservedChild();
    const child = reservedChild || new BrowserSession({
      actionFrameLimit: options.actionFrameLimit,
      browserSurface: this.browserSurface,
      browserCodeStateSessionId: options.browserCodeStateSessionId || this.options.browserCodeStateSessionId,
      isMarked: options.isMarked,
      popupWaitMs: options.popupWaitMs,
      preferExistingPage: false,
      runId: options.runId,
      slowMoMs: options.slowMoMs,
      host: this.options.host,
      configuration: this.capabilityConfiguration,
      inheritEnvironment: this.options.inheritEnvironment,
    });
    child.browserSurface = this.browserSurface;
    child.transportKind = this.transportKind;
    child.browserOwnership = 'shared';
    child.browser = this.browser;
    child.browserCodeConnection = this.browserCodeConnection;
    child.context = context;
    child.parentBrowserSession = this;
    child.nativeTabGrouperEnabled = this.nativeTabGrouperEnabled;
    child.usesSessionGroupPageSelection = true;
    this.childBrowserSessions.add(child);
    let childPage: Page | undefined;
    try {
      await child.prepareContext(context, { claimPages: false });
      options.abortSignal?.throwIfAborted();
      child.installOwnedPageDiscovery(context);
      const page = await context.newPage();
      childPage = page;
      options.abortSignal?.throwIfAborted();
      await this.pageGroupMarkPromises.get(page)?.catch(() => undefined);
      options.abortSignal?.throwIfAborted();
      this.releaseOwnedPage(page);
      child.claimPage(page);
      if (Object.keys(inheritedSessionStorage).length) {
        await page.addInitScript((storageByOrigin) => {
          const values = storageByOrigin[location.origin];
          if (!values) return;
          for (const [key, value] of Object.entries(values)) sessionStorage.setItem(key, value);
        }, inheritedSessionStorage);
      }
      await child.ensurePageGroup(page);
      options.abortSignal?.throwIfAborted();
      if (restorePage && !restorePage.isClosed()) await restorePage.bringToFront().catch(() => undefined);
      options.abortSignal?.throwIfAborted();
      child.lifecycle = 'ready';
      registerBrowserSession(child);
      return child;
    } catch (error) {
      if (reservedChild) {
        await childPage?.close().catch(() => undefined);
        // Deferred initialization can run inside this child's browser-code
        // transaction. Closing its scheduler would cancel that same operation
        // and prevent its host from falling back to ordinary startup.
        await child.closeNow({ force: true }).catch(() => undefined);
      } else await child.close({ force: true }).catch(() => undefined);
      throw error;
    }
  }

  async injectCookies(cookies: BrowserSessionCookie[]) {
    return this.withSessionOperation(async () => {

    if (!this.context) throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'Browser session has not started');
    if (!cookies.length) return 0;
    await this.context.addCookies(cookies);
    return cookies.length;

    });
  }

  // 启动 Playwright 浏览器并注入事件监听记录脚本，用于后续识别可交互元素。
  async start() {
    if (this.startPromise) return this.startPromise;
    const pendingClose = this.closePromise;
    // Publish the shared promise before waiting for shutdown or stale-session
    // cleanup. Otherwise two callers can both clean up, and the later cleanup
    // can tear down the browser that the earlier caller has just started.
    const attempt = Promise.resolve().then(async () => {
      await pendingClose;
      if (this.lifecycle === 'ready' && this.isUsable()) { await this.prepareNavigationPolicy(); return; }
      // A missing tab does not mean the shared browser process is dead. Release
      // this session's lease without terminating other conversations' pages.
      if (this.lifecycle === 'ready') await this.closeNow({ preservePages: true });
      this.lifecycle = 'starting';
      try {
        await this.startNow();
        await this.prepareNavigationPolicy();
        if (!this.isUsable()) throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'Browser startup completed without an owned, open page.');
        // Reclaimed tabs may arrive without an active-page selection.
        void this.activePage;
        this.lifecycle = 'ready';
      } catch (error) {
        this.lifecycle = 'failed';
        await this.closeNow({ force: true }).catch(() => undefined);
        throw error;
      }
    });
    this.startPromise = attempt;
    try {
      await attempt;
    } finally {
      if (this.startPromise === attempt) this.startPromise = undefined;
    }
  }

  async ensureStarted() {
    await this.start();
  }

  private async prepareNavigationPolicy() {
    const policy = this.runtimeEnvironment();
    const context = this.context;
    if (!context) return;
    await this.prepareContext(context, { claimPages: false });
    if (!policy.BROWSER_DOMAIN_ALLOWLIST && !policy.BROWSER_DOMAIN_DENYLIST) return;
    const connection = this.browserCodeConnection;
    if (!context || connection?.protocol !== 'cdp') throw new Error('Browser policy requires a CDP connection');
    await Promise.all([...this.ownedPages].filter(page => !page.isClosed()).map(page => guardNavigationRedirects(context, page,
      () => ({ ...(this.options.inheritEnvironment === false ? {} : process.env), ...contextAccessPolicyConfigurations.get(context) }), connection.endpoint)));
  }

  private async startNow() {
    // A stale browser can restart this instance in place, so turn-scoped tools
    // keep their BrowserSession identity while it reconnects to the tab group.
    registerBrowserSession(this);
    const { chromium } = await import('patchright');
    const environment = this.runtimeEnvironment();
    const headless = browserHeadlessEnabled(this.options, { env: environment });
    const isolated = this.options.isolated === true;
    this.browserSurface = resolveBrowserSessionSurface(this.options, electronEmbeddedBrowserEnabled(environment));
    const fullscreen = environment.BROWSER_FULLSCREEN !== 'false';
    const fixedViewport = fixedBrowserViewportFromEnv(environment);
    const headlessFallbackViewport = { width: fullscreen ? 1920 : 1280, height: fullscreen ? 1080 : 800 };
    const useNativeViewport = !headless && !fixedViewport;
    const contextViewport = useNativeViewport ? null : fixedViewport || headlessFallbackViewport;
    const windowSizeArg = fixedViewport
      ? `--window-size=${fixedViewport.width},${fixedViewport.height + 120}`
      : headless
        ? `--window-size=${headlessFallbackViewport.width},${headlessFallbackViewport.height + 120}`
        : '';
    const ignoreHTTPSErrors = environment.BROWSER_IGNORE_HTTPS_ERRORS === 'true';
    const useElectronEmbeddedBrowser = this.browserSurface === 'electron-embedded';
    const forceBundledBrowser = isolated || (environment.AI_WEB_TEST_FORCE_PLAYWRIGHT_BROWSER === 'true' && !useElectronEmbeddedBrowser);
    const channel = forceBundledBrowser ? undefined : environment.BROWSER_CHANNEL?.trim() || undefined;
    const executablePath = managedChromiumOptions(environment).executablePath;
    const browserProfileKey = this.options.browserProfileKey ? normalizePageGroupId(this.options.browserProfileKey) : '';
    const sharedBrowserRuntimeKey = this.options.sharedBrowserRuntimeKey?.trim() || '';
    const rawCdpEndpoint = forceBundledBrowser
      ? ''
      : useElectronEmbeddedBrowser
        ? electronEmbeddedBrowserCdpEndpoint(environment)
        : environment.BROWSER_CDP_ENDPOINT?.trim()
          || environment.BROWSER_CONNECT_CDP_ENDPOINT?.trim()
          || environment.CHROME_REMOTE_DEBUGGING_URL?.trim()
          || '';
    const cdpEndpoint = browserProfileKey && rawCdpEndpoint && !useElectronEmbeddedBrowser
      ? /\{(?:browserProfileKey|profileKey)\}/.test(rawCdpEndpoint)
        ? rawCdpEndpoint
          .replace(/\{browserProfileKey\}/g, encodeURIComponent(browserProfileKey))
          .replace(/\{profileKey\}/g, encodeURIComponent(browserProfileKey))
        : ''
      : rawCdpEndpoint;
    const configuredUserDataDir = isolated
      ? ''
      : environment.BROWSER_USER_DATA_DIR?.trim()
        || environment.AI_WEB_TEST_BROWSER_PROFILE_DIR?.trim()
        || '';
    const requestedUserDataDir = configuredUserDataDir && browserProfileKey
      ? path.join(configuredUserDataDir, browserProfileKey)
      : configuredUserDataDir;
    const tabGrouperEnabled = !isolated && sessionTabGrouperEnabled(headless, environment);
    const useSharedBrowserTabs = !isolated && (
      Boolean(sharedBrowserRuntimeKey)
      || (sharedBrowserTabsEnabled(environment) && !useElectronEmbeddedBrowser && !browserProfileKey)
    );
    const useSessionGroupPageSelection = tabGrouperEnabled || Boolean(browserProfileKey);
    this.nativeTabGrouperEnabled = tabGrouperEnabled;
    this.usesSessionGroupPageSelection = useSessionGroupPageSelection;
    const restoreLastSession = tabGrouperEnabled && environment.BROWSER_RESTORE_LAST_SESSION !== 'false';
    const autoTabGroupProfileKey = browserProfileKey || (useSharedBrowserTabs ? 'shared' : this.pageGroupId);
    // A user-scoped profile must remain persistent in headless runtimes too.
    // Native tab groups still require a visible browser, but cookies, local
    // storage, IndexedDB, and the application-level tab snapshot do not.
    const autoManagedProfileDir = !isolated
      && !cdpEndpoint
      && !requestedUserDataDir
      && (Boolean(browserProfileKey) || tabGrouperEnabled)
      ? sessionTabGrouperProfileDir(autoTabGroupProfileKey, environment)
      : '';
    const autoTabGroupProfileDir = tabGrouperEnabled ? autoManagedProfileDir : '';
    const autoTabGroupDebugPort = (autoTabGroupProfileDir || (tabGrouperEnabled && browserProfileKey && !cdpEndpoint))
      ? sessionTabGrouperDebugPort(autoTabGroupProfileKey, environment)
      : undefined;
    const autoTabGroupCdpEndpoint = cdpEndpointForPort(autoTabGroupDebugPort);
    const userDataDir = requestedUserDataDir || autoManagedProfileDir;
    this.managedProfileDir = autoManagedProfileDir || undefined;
    if (userDataDir) await mkdir(userDataDir, { recursive: true });
    const launchOptions: LaunchOptions = {
      headless,
      slowMo: this.browserSlowMoMs(),
      ...(channel ? { channel } : {}),
      ...(executablePath && !channel ? { executablePath } : {}),
      ...(tabGrouperEnabled ? { ignoreDefaultArgs: ['--disable-extensions'] } : {}),
      args: withSessionTabGrouperArgs([
        windowSizeArg,
        fullscreen ? '--start-maximized' : '',
        ignoreHTTPSErrors ? '--ignore-certificate-errors' : '',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        '--high-dpi-support=1',
        '--no-first-run',
        '--no-default-browser-check',
        this.options.debugDevtools ? '--auto-open-devtools-for-tabs' : '',
        restoreLastSession ? '--restore-last-session' : '',
        autoTabGroupDebugPort ? `--remote-debugging-port=${autoTabGroupDebugPort}` : '',
      ].filter(Boolean), headless, { exclusive: Boolean(autoTabGroupProfileDir), environment }),
    };
    const contextOptions: BrowserContextOptions = {
      viewport: contextViewport,
      ignoreHTTPSErrors,
      ...(this.options.storageState ? { storageState: this.options.storageState } : {}),
    };
    const transportAdapter = resolveBrowserSessionTransportAdapter({
      autoTabGroupCdpEndpoint,
      cdpEndpoint,
      electronEmbedded: useElectronEmbeddedBrowser,
      shared: useSharedBrowserTabs,
      userDataDir,
    });
    this.transportKind = transportAdapter.kind;

    if (transportAdapter.kind === 'shared') {
      const lease = await acquireSharedBrowser({
        runtimeKey: sharedBrowserRuntimeKey || undefined,
        chromium,
        cdpEndpoint,
        reconnectCdpEndpoint: autoTabGroupCdpEndpoint,
        userDataDir,
        launchOptions,
        contextOptions,
        managedProfileDir: this.managedProfileDir,
        environment,
      });
      this.browserOwnership = 'shared';
      this.browser = lease.browser;
      this.browserServer = lease.browserServer;
      this.browserCodeConnection = lease.browserCodeConnection;
      this.context = lease.context;
      this.releaseSharedBrowser = lease.release;
      await this.selectInitialSessionGroupPage(lease.context);
      return;
    }

    if (transportAdapter.kind === 'electron-cdp' || transportAdapter.kind === 'cdp') {
      this.browserOwnership = 'connected';
      const protocol = environment.BROWSER_CONNECTION_PROTOCOL === 'playwright' ? 'playwright' : 'cdp';
      this.browser = protocol === 'playwright' ? await chromium.connect(cdpEndpoint) : await chromium.connectOverCDP(cdpEndpoint);
      this.browserCodeConnection = { protocol, endpoint: cdpEndpoint };
      if (this.options.attachTargetId) { await this.selectAutomationTarget(this.options.attachTargetId); return; }
      if (transportAdapter.kind === 'electron-cdp') {
        // The renderer creates the exact session tab only after it receives the
        // backend browser:start event. Allow the realtime activation handshake
        // enough time instead of requiring a tab during conversation selection.
        for (let attempt = 0; attempt < 50; attempt += 1) {
          for (const context of this.browser.contexts()) {
            await this.prepareContext(context, { claimPages: false });
            const embeddedPages = await this.findElectronEmbeddedBrowserSessionPages(context);
            const embeddedPage = this.chooseInitialPage(embeddedPages);
            if (!embeddedPage) continue;
            this.context = context;
            this.installElectronEmbeddedBrowserPageDiscovery(context);
            this.page = embeddedPage;
            await embeddedPage.bringToFront().catch(() => undefined);
            return;
          }
          if (attempt < 49) await sleep(200);
        }
        throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'Electron embedded browser tab for this session is not ready.');
      }
      const existingContext = this.browser.contexts()[0];
      const context = existingContext || await this.browser.newContext(contextOptions);
      this.context = context;
      if (useSessionGroupPageSelection) {
        await this.selectInitialSessionGroupPage(context);
      } else {
        await this.prepareContext(context);
        await this.selectInitialPage(context);
      }
      return;
    }

    if (transportAdapter.kind === 'persistent-cdp' || transportAdapter.kind === 'persistent') {
      if (transportAdapter.kind === 'persistent-cdp') {
        const connected = await connectOrLaunchPersistentBrowserOverCdp({
          chromium,
          endpoint: autoTabGroupCdpEndpoint,
          userDataDir,
          launchOptions,
          contextOptions,
          environment,
        });
        this.browserOwnership = 'connected';
        this.browser = connected.browser;
        this.browserCodeConnection = connected.browserCodeConnection;
        this.context = connected.context;
        if (useSessionGroupPageSelection) {
          await this.selectInitialSessionGroupPage(connected.context);
        } else {
          await this.prepareContext(connected.context);
          await this.selectInitialPage(connected.context);
        }
        return;
      }
      this.browserOwnership = 'persistent';
      let launched: Awaited<ReturnType<typeof launchPersistentContextWithBrowserCodeConnection>>;
      try {
        launched = await launchPersistentContextWithBrowserCodeConnection({
          chromium,
          userDataDir,
          launchOptions,
          contextOptions,
        });
      } catch (error) {
        const connected = await connectExistingBrowserOverCdp({ chromium, endpoint: autoTabGroupCdpEndpoint, contextOptions });
        if (!connected) throw error;
        this.browserOwnership = 'connected';
        this.browser = connected.browser;
        this.browserCodeConnection = connected.browserCodeConnection;
        this.context = connected.context;
        if (useSessionGroupPageSelection) {
          await this.selectInitialSessionGroupPage(connected.context);
        } else {
          await this.prepareContext(connected.context);
          await this.selectInitialPage(connected.context);
        }
        return;
      }
      const context = launched.context;
      this.context = context;
      this.browser = launched.browser;
      this.browserCodeConnection = launched.browserCodeConnection;
      if (useSessionGroupPageSelection) {
        await this.selectInitialSessionGroupPage(context);
      } else {
        await this.prepareContext(context);
        await this.selectInitialPage(context);
      }
      return;
    }

    this.browserOwnership = transportAdapter.ownership;
    const launched = await launchBrowserServerWithConnection({ chromium, launchOptions, contextOptions });
    this.browser = launched.browser;
    this.browserServer = launched.browserServer;
    this.browserCodeConnection = launched.browserCodeConnection;
    const context = launched.context;
    this.context = context;
    await this.prepareContext(context);
    await this.selectInitialPage(context);
  }

  private async selectInitialSessionGroupPage(context: BrowserContext) {
    await this.prepareContext(context, { claimPages: false });
    this.installOwnedPageDiscovery(context);
    const page = await this.findInitialSharedPage(context);
    await this.ensurePageGroup(page);
    await page.bringToFront().catch(() => undefined);
    return page;
  }

  private async findInitialSharedPage(context: BrowserContext) {
    const reclaimedPages = await this.reclaimSessionPagesByMarker(context);
    const reclaimed = this.chooseInitialPage(reclaimedPages);
    if (reclaimed) {
      this.page = reclaimed;
      return reclaimed;
    }

    const nativeGroup = await this.reclaimPagesFromNativeTabGroup(context);
    const nativeGroupPage = this.chooseInitialPage(nativeGroup.pages);
    if (nativeGroupPage) {
      this.page = nativeGroupPage;
      return nativeGroupPage;
    }
    if (nativeGroup.found) {
      const page = await context.newPage();
      this.claimPage(page);
      return page;
    }

    const page = await context.newPage();
    this.claimPage(page);
    return page;
  }

  private chooseInitialPage(pages: Page[]) {
    return pages.find((page) => !isBlankPage(page)) || pages.at(-1);
  }

  private async isElectronEmbeddedBrowserPage(page: Page) {
    if (this.browserSurface !== 'electron-embedded' || page.isClosed()) return false;
    return page.evaluate(() => {
      const win = window as Window & { __webPilotEmbeddedBrowserView?: unknown };
      return win.__webPilotEmbeddedBrowserView === true
        || document.documentElement?.getAttribute('data-webpilot-embedded-browser') === 'true';
    }, undefined, undefined, false).catch(() => false);
  }

  private async isElectronEmbeddedBrowserSessionPage(page: Page) {
    if (!await this.isElectronEmbeddedBrowserPage(page)) return false;
    const sessionId = await page.evaluate(() => {
      const win = window as Window & { __webPilotEmbeddedBrowserSessionId?: unknown };
      if (typeof win.__webPilotEmbeddedBrowserSessionId === 'string') return win.__webPilotEmbeddedBrowserSessionId;
      const attributeId = document.documentElement?.getAttribute('data-webpilot-embedded-browser-session-id');
      if (attributeId) return attributeId;
      return String(window.name || '').match(/^AI_WEB_TEST_SESSION_GROUP:([^;]+);/)?.[1] || '';
    }, undefined, undefined, false).catch(() => '');
    return sessionId === this.options.runId || normalizePageGroupId(sessionId) === this.pageGroupId;
  }

  private async findElectronEmbeddedBrowserSessionPages(context: BrowserContext) {
    const pages: Page[] = [];
    for (const page of [...context.pages()].reverse()) {
      if (page.isClosed()) continue;
      if (await this.isElectronEmbeddedBrowserSessionPage(page) && this.claimPage(page, { allowSteal: true, makeActive: false })) {
        pages.push(page);
      }
    }
    return pages;
  }

  private async reclaimSessionPagesByMarker(context: BrowserContext) {
    const reclaimedPages: Page[] = [];
    for (const page of context.pages()) {
      if (page.isClosed()) continue;
      const groupId = await this.readPageGroupId(page);
      if (groupId === this.pageGroupId && this.claimPage(page, { makeActive: false })) {
        const nativeTabId = await this.readPageNativeTabId(page);
        if (nativeTabId) this.nativeTabIdByPage.set(page, nativeTabId);
        reclaimedPages.push(page);
      }
    }
    return reclaimedPages;
  }

  private async reclaimPagesFromNativeTabGroup(context: BrowserContext): Promise<{ found: boolean; pages: Page[] }> {
    const lookup = await this.findNativeTabGroupTabs(context);
    if (!lookup?.found) return { found: false, pages: [] };

    const existingPages = await this.waitForNativeGroupPages(context, 4);
    if (existingPages.length) return { found: true, pages: existingPages };

    await this.activateNativeTabGroupTab(context, lookup.tabs);
    const activatedPages = await this.waitForNativeGroupPages(context, 8);
    return { found: true, pages: activatedPages };
  }

  private async sessionTabGrouperWorker(context: BrowserContext) {
    const isGrouperWorker = (worker: PlaywrightWorker) => {
      const url = worker.url();
      return url.startsWith('chrome-extension://') && url.endsWith('/service-worker.js');
    };
    const existing = context.serviceWorkers().find(isGrouperWorker);
    if (existing) return existing;
    return context.waitForEvent('serviceworker', { predicate: isGrouperWorker, timeout: 800 }).catch(() => undefined);
  }

  private async findNativeTabGroupTabs(context: BrowserContext): Promise<NativeTabGroupLookup | undefined> {
    const worker = await this.sessionTabGrouperWorker(context);
    if (!worker) return undefined;
    return worker.evaluate(async (input: { sessionId: string; groupTitle: string }) => {
      const global = globalThis as unknown as {
        aiWebTestSessionTabGrouper?: {
          findSessionGroupTabs?: (input: { sessionId: string; groupTitle: string }) => Promise<NativeTabGroupLookup>;
        };
      };
      return global.aiWebTestSessionTabGrouper?.findSessionGroupTabs?.(input);
    }, {
      sessionId: this.pageGroupId,
      groupTitle: this.tabGroupLabel(),
    }).catch(() => undefined);
  }

  private chooseNativeTabGroupTab(tabs: NativeTabGroupPage[]) {
    return tabs.find((tab) => tab.active && tab.url && !isBlankBrowserUrlLike(tab.url))
      || tabs.find((tab) => tab.url && !isBlankBrowserUrlLike(tab.url))
      || tabs.find((tab) => tab.active)
      || tabs.at(-1);
  }

  private async activateNativeTabGroupTab(context: BrowserContext, tabs: NativeTabGroupPage[], targetTabId?: number) {
    const tab = targetTabId
      ? tabs.find((candidate) => candidate.tabId === targetTabId)
      : this.chooseNativeTabGroupTab(tabs);
    if (!tab?.tabId) return undefined;
    const worker = await this.sessionTabGrouperWorker(context);
    if (!worker) return undefined;
    return worker.evaluate(async (input: { sessionId: string; groupTitle: string; tabId: number }) => {
      const global = globalThis as unknown as {
        aiWebTestSessionTabGrouper?: {
          activateSessionGroupTab?: (input: { sessionId: string; groupTitle: string; tabId: number }) => Promise<NativeTabGroupActivation>;
        };
      };
      return global.aiWebTestSessionTabGrouper?.activateSessionGroupTab?.(input);
    }, {
      sessionId: this.pageGroupId,
      groupTitle: this.tabGroupLabel(),
      tabId: tab.tabId,
    }).catch(() => undefined);
  }

  private async waitForNativeGroupPages(context: BrowserContext, attempts: number) {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const markedPages = await this.reclaimSessionPagesByMarker(context);
      if (markedPages.length) return markedPages;

      if (attempt < attempts - 1) await sleep(150);
    }
    return [] as Page[];
  }

  private async prepareContext(context: BrowserContext, options: { claimPages?: boolean } = {}) {
    contextAccessPolicyConfigurations.set(context, this.capabilityConfiguration);
    const readContextPolicy: () => BrowserRuntimeEnvironment = () => ({
      ...(this.options.inheritEnvironment === false ? {} : process.env),
      ...contextAccessPolicyConfigurations.get(context),
    });
    const policyEndpoint = this.browserCodeConnection?.endpoint || '';
    const hasRules = (policy: BrowserRuntimeEnvironment) => Boolean(policy.BROWSER_DOMAIN_ALLOWLIST?.trim() || policy.BROWSER_DOMAIN_DENYLIST?.trim());
    const needsAccessPolicy = hasRules(readContextPolicy()) || context.pages().some(page => hasRules((pageAccessPolicyReaders.get(page) || readContextPolicy)()));
    const previousPolicy = accessPolicyContexts.get(context);
    // Playwright disables the HTTP cache whenever routing is enabled. Keep the
    // interceptor absent when no page has site rules, and release it on clearing.
    if (!needsAccessPolicy && previousPolicy) {
      await context.unroute('**/*', previousPolicy);
      accessPolicyContexts.delete(context);
    }
    if (needsAccessPolicy && !previousPolicy) {
      // Context routing also covers the first request of popups and redirect hops.
      // Read the policy for each navigation so already-open sessions see saved changes.
      const routeHandler: Parameters<BrowserContext['route']>[1] = async route => {
        const request = route.request();
        if (request.isNavigationRequest()) {
          // A popup's first request can precede its Frame/Page object.
          let readPolicy = readContextPolicy;
          let policyPage: Page | undefined;
          try {
            const page = request.frame().page();
            policyPage = page;
            const opener = pageAccessPolicyReaders.has(page) ? null : await page.opener();
            readPolicy = pageAccessPolicyReaders.get(page) || (opener ? pageAccessPolicyReaders.get(opener) : undefined) || readPolicy;
          } catch { /* Apply the context owner's policy until the popup is claimed. */ }
          const policy = readPolicy();
          if (!browserNavigationAllowed(request.url(), policy)) {
            await route.abort('blockedbyclient');
            return;
          }
          if (policyPage && (policy.BROWSER_DOMAIN_ALLOWLIST || policy.BROWSER_DOMAIN_DENYLIST)) {
            try { await guardNavigationRedirects(context, policyPage, readPolicy, policyEndpoint); }
            catch { await route.abort('blockedbyclient'); return; }
          }
        }
        await route.fallback();
      };
      await context.route('**/*', routeHandler);
      accessPolicyContexts.set(context, routeHandler);
    }
    if (!preparedContextInitScripts.has(context)) {
      preparedContextInitScripts.add(context);
      await context.addInitScript(installAiBrowserPageRuntime, AI_DOM_RUNTIME_VERSION).catch((error) => {
        preparedContextInitScripts.delete(context);
        throw error;
      });
    }
    if (options.claimPages === false) return;
    if (!this.contextPageListener) {
      this.contextPageListener = (page) => { this.claimPage(page, { makeActive: false }); };
      context.on('page', this.contextPageListener);
    }
    for (const page of context.pages()) this.claimPage(page, { makeActive: false });
  }

  private installOwnedPageDiscovery(context: BrowserContext) {
    if (this.pageDiscoveryListener) return;
    this.pageDiscoveryListener = (page) => {
      void this.claimPopupIfOwned(page);
    };
    context.on('page', this.pageDiscoveryListener);
  }

  private installElectronEmbeddedBrowserPageDiscovery(context: BrowserContext) {
    if (this.pageDiscoveryListener) return;
    this.pageDiscoveryListener = (page) => {
      void (async () => {
        for (let attempt = 0; attempt < 8; attempt += 1) {
          if (page.isClosed()) return;
          if (await this.isElectronEmbeddedBrowserSessionPage(page)) {
            if (this.claimPage(page, { allowSteal: true })) {
              await page.bringToFront().catch(() => undefined);
            }
            return;
          }
          if (attempt < 7) await sleep(120);
        }
      })();
    };
    context.on('page', this.pageDiscoveryListener);
  }

  private async claimPopupIfOwned(page: Page) {
    const selectionSequence = this.livePreviewExplicitPageSelectionSequence;
    const opener = await page.opener().catch(() => null);
    if (!opener || !this.ownedPages.has(opener)) return;
    const openerDownloadGestureUntil = this.livePreviewDownloadGestureUntil.get(opener) || 0;
    if (openerDownloadGestureUntil > Date.now()) {
      this.livePreviewDownloadGestureUntil.set(page, openerDownloadGestureUntil);
    }
    const keepInBackground = this.livePreviewBackgroundPopupOpeners.has(opener);
    if (keepInBackground) this.livePreviewBackgroundPageUntil.set(page, Date.now() + 2_000);
    if (this.claimPage(page, { makeActive: false })) {
      if (selectionSequence !== this.livePreviewExplicitPageSelectionSequence) return;
      await (keepInBackground ? opener : page).bringToFront().catch(() => undefined);
      if (
        selectionSequence === this.livePreviewExplicitPageSelectionSequence
        && !page.isClosed()
        && this.ownedPages.has(page)
      ) {
        this.page = keepInBackground ? opener : page;
        if (keepInBackground) this.livePreviewExplicitPageSelectionAt = Date.now();
        this.notifyLivePreviewTabsChanged();
      }
    }
  }

  private notifyLivePreviewTabsChanged() {
    if (!this.livePreviewStateListeners.size || this.livePreviewTabsNotifyScheduled) return;
    this.livePreviewTabsNotifyScheduled = true;
    queueMicrotask(() => {
      this.livePreviewTabsNotifyScheduled = false;
      if (!this.livePreviewStateListeners.size) return;
      const tabs = this.getTabsSnapshot();
      for (const listener of this.livePreviewStateListeners) listener(tabs);
    });
  }



  private claimPage(page: Page, options: { allowSteal?: boolean; makeActive?: boolean } = {}) {
    if (page.isClosed()) return false;
    if (this.browserOwnership === 'shared') {
      const owner = sharedPageOwners.get(page);
      if (owner && owner !== this.pageGroupId && !options.allowSteal) return false;
      sharedPageOwners.set(page, this.pageGroupId);
    }
    const alreadyOwned = this.ownedPages.has(page);
    this.ownedPages.add(page);
    pageAccessPolicyReaders.set(page, () => this.runtimeEnvironment());
    livePreviewVisibilityOwners.set(page, (visible) => this.handleLivePreviewVisibility(page, visible));
    if (!livePreviewVisibilityBindingPages.has(page)) {
      livePreviewVisibilityBindingPages.add(page);
      void page.exposeBinding('__webPilotReportPageVisibility', (source, visible) => {
        if (source.page) livePreviewVisibilityOwners.get(source.page)?.(Boolean(visible));
      }).then(async () => {
        await page.addInitScript(installLivePreviewVisibilityReporter);
        await page.evaluate(installLivePreviewVisibilityReporter, undefined, undefined, false).catch(() => undefined);
      }).catch(() => undefined);
    }
    this.attachPageListeners(page);
    if (!alreadyOwned) {
      const markPromise = this.markPageGroup(page).finally(() => {
        if (this.pageGroupMarkPromises.get(page) === markPromise) this.pageGroupMarkPromises.delete(page);
      });
      this.pageGroupMarkPromises.set(page, markPromise);
      void markPromise;
      this.notifyLivePreviewTabsChanged();
      const onOwnedPageClose = () => {
        this.detachPageListeners(page);
        this.ownedPages.delete(page);
        livePreviewVisibilityOwners.delete(page);
        if (sharedPageOwners.get(page) === this.pageGroupId) sharedPageOwners.delete(page);
        if (this.page === page) {
          this.page = this.sessionPages()[0];
        }
        this.notifyLivePreviewTabsChanged();
      };
      this.pageOwnershipCloseListeners.set(page, onOwnedPageClose);
      page.once('close', onOwnedPageClose);
    }
    if (options.makeActive !== false) this.page = page;
    return true;
  }

  private releaseOwnedPage(page: Page) {
    if (!this.ownedPages.delete(page)) return;
    this.detachPageListeners(page);
    livePreviewVisibilityOwners.delete(page);
    if (sharedPageOwners.get(page) === this.pageGroupId) sharedPageOwners.delete(page);
    if (this.page === page) this.page = this.sessionPages()[0];
    this.notifyLivePreviewTabsChanged();
  }

  private async handleLivePreviewVisibility(page: Page, visible: boolean) {
    if (!visible || page.isClosed() || !this.ownedPages.has(page)) return;
    if ((this.livePreviewBackgroundPageUntil.get(page) || 0) > Date.now()) return;
    if (Date.now() - this.livePreviewExplicitPageSelectionAt < 1_000) return;
    const selected = this.page;
    const sequence = this.livePreviewExplicitPageSelectionSequence;
    // Initial reports and delayed visibility events can arrive after a tab switch.
    // Confirm the current state of both pages before changing the selected target.
    const [visibleNow, selectedVisible] = await Promise.all([
      page.evaluate(() => document.visibilityState === 'visible').catch(() => false),
      selected && !selected.isClosed()
        ? selected.evaluate(() => document.visibilityState === 'visible').catch(() => false)
        : Promise.resolve(false),
    ]);
    if (this.page !== selected || this.livePreviewExplicitPageSelectionSequence !== sequence) return;
    if (visibleNow && !selectedVisible && !page.isClosed() && this.ownedPages.has(page) && this.page !== page) {
      this.page = page;
      this.notifyLivePreviewTabsChanged();
    }
  }

  private sessionPages() {
    return Array.from(this.ownedPages).filter((page) => !page.isClosed());
  }

  private async browserCodeTargetId(page: Page, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const cached = this.browserCodeTargetIds.get(page);
    if (cached) return cached;
    const client = await page.context().newCDPSession(page);
    try {
      signal?.throwIfAborted();
      const { targetInfo } = await client.send('Target.getTargetInfo');
      signal?.throwIfAborted();
      this.browserCodeTargetIds.set(page, targetInfo.targetId);
      return targetInfo.targetId;
    } finally {
      await client.detach();
    }
  }

  private async browserCodeOwnedTargetIds(signal?: AbortSignal) {
    return Promise.all(this.sessionPages().map((page) => this.browserCodeTargetId(page, signal)));
  }

  private browserSlowMoMs() {
    const configured = this.options.slowMoMs ?? Number(this.configuredValue('BROWSER_SLOW_MO_MS') || 0);
    if (!Number.isFinite(configured) || configured < 0) return 0;
    return Math.min(Math.floor(configured), 2000);
  }

  private actionFrames() {
    const configured = this.options.actionFrameLimit;
    const frameLimit = typeof configured === 'number' && Number.isFinite(configured) && configured > 0
      ? Math.min(200, Math.floor(configured))
      : numericLimitFromEnv(
          'BROWSER_CHAT_ACTION_FRAME_LIMIT',
          numericLimitFromEnv('BROWSER_ACTION_FRAME_LIMIT', 24, this.runtimeEnvironment()),
          this.runtimeEnvironment(),
        );
    const page = this.activePage;
    return [page.mainFrame(), ...page.frames().filter((frame) => frame !== page.mainFrame()).slice(0, frameLimit)];
  }

  private async selectInitialPage(context: BrowserContext) {
    const pages = this.sessionPages();
    const preferred = this.options.preferExistingPage
      ? pages.filter((page) => !isBlankPage(page)).at(-1)
      : undefined;
    const page = preferred || pages[0] || await context.newPage();
    this.claimPage(page);
    await this.ensurePageGroup(page);
    await page.bringToFront().catch(() => undefined);
    return page;
  }

  private tabGroupLabel() {
    return browserSessionGroupLabel(this.pageGroupId);
  }

  private artifactDirectory(runId: string) {
    const hostPath = this.options.host?.artifactPath?.(runId);
    if (hostPath) return path.resolve(hostPath);
    const root = path.resolve(
      this.configuredValue('CAPABILITY_BROWSER_ARTIFACTS_DIR')
        || this.configuredValue('ARTIFACTS_DIR')
        || path.join(process.cwd(), 'runtime', 'artifacts'),
    );
    const safeRunId = String(runId || 'browser')
      .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, '_')
      .replace(/^\.+/, '')
      .trim()
      .slice(0, 160) || 'browser';
    return path.join(root, safeRunId);
  }

  private tabTitlePrefix() {
    return `【${this.tabGroupLabel()}】`;
  }

  private stripTabTitlePrefix(title: string) {
    const prefix = this.tabTitlePrefix();
    return title.startsWith(prefix) ? title.slice(prefix.length).trim() : title;
  }

  private pageGroupMarkerInput() {
    return {
      id: this.pageGroupId,
      title: this.tabGroupLabel(),
      prefix: this.tabTitlePrefix(),
      applyPrefix: browserTabTitlePrefixEnabled(this.runtimeEnvironment()),
    };
  }

  private async markPageGroup(page: Page, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const markerInput = this.pageGroupMarkerInput();
    if (!this.pageGroupInitScriptPages.has(page)) {
      this.pageGroupInitScriptPages.add(page);
      await page.addInitScript(applyPageGroupMarker, markerInput).catch(() => {
        this.pageGroupInitScriptPages.delete(page);
      });
      signal?.throwIfAborted();
    }
    await this.ensureBrowserPageRuntime(page, signal);
    signal?.throwIfAborted();
    await page.evaluate(applyPageGroupMarker, markerInput).catch(() => undefined);
    signal?.throwIfAborted();
  }

  private async ensurePageGroup(page: Page, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (page.isClosed()) return;
    await this.markPageGroup(page, signal);
    signal?.throwIfAborted();
    if (!this.nativeTabGrouperEnabled || page.isClosed()) return;
    await page.waitForFunction((groupId) => (
      document.documentElement?.getAttribute('data-ai-web-test-session-grouped-id') === groupId
    ), this.pageGroupId, { timeout: 1000 }).catch(() => undefined);
    signal?.throwIfAborted();
  }

  private async ensureBrowserPageRuntime(target: Page | Frame = this.activePage, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if ('mainFrame' in target) {
      await this.applyConfiguredViewport(target, signal).catch(() => undefined);
    }
    signal?.throwIfAborted();
    const frame = 'mainFrame' in target ? target.mainFrame() : target;
    const navigationRevision = this.browserRuntimeRevisionByFrame.get(frame) || 0;
    const installedRevision = `${AI_DOM_RUNTIME_VERSION}:${navigationRevision}`;
    if (this.browserRuntimeInstalledRevisionByFrame.get(frame) === installedRevision) return;
    try {
      await target.evaluate(installAiBrowserPageRuntime, AI_DOM_RUNTIME_VERSION);
      signal?.throwIfAborted();
      this.browserRuntimeInstalledRevisionByFrame.set(frame, installedRevision);
    } catch {
      signal?.throwIfAborted();
      // Detached frames are retried by the next operation.
    }
  }

  private async readPageObservation(): Promise<BrowserPageObservation> {
    const page = this.activePage;
    const mainFrame = page.mainFrame();
    const observations = await Promise.all(this.actionFrames().map(async (frame) => {
      await this.ensureBrowserPageRuntime(frame);
      const observation = await frame.evaluate(() => (
        (window as WindowWithAiDomRuntime).__aiDomRuntime?.pageObservation()
      )).catch((error) => { if (frame === mainFrame) throw error; return undefined; });
      if (!observation) return undefined;
      const framePath = frame === mainFrame ? undefined : this.getFramePath(frame);
      return {
        ...observation,
        surfaces: observation.surfaces.map((surface) => ({
          ...surface,
          ...(framePath ? { framePath } : {}),
        })),
        surfaceStack: observation.surfaceStack.map((surface) => ({
          ...surface,
          ...(framePath ? { framePath } : {}),
        })),
        ...(observation.activeSurface ? {
          activeSurface: {
            ...observation.activeSurface,
            ...(framePath ? { framePath } : {}),
          },
        } : {}),
      };
    }));
    const available = observations.filter((item): item is BrowserPageObservation => Boolean(item));
    const main = available[0];
    const selectedSurface = available
      .flatMap((item) => item.activeSurface ? [{ observation: item, surface: item.activeSurface }] : [])
      .sort((left, right) => (
        Number(right.surface.likelyOverlay) - Number(left.surface.likelyOverlay)
        || Number(right.surface.modal) - Number(left.surface.modal)
        || right.surface.activationOrder - left.surface.activationOrder
        || right.surface.zIndex - left.surface.zIndex
      ))[0];
    return {
      epoch: available.reduce((max, item) => Math.max(max, item.epoch), 0),
      url: main?.url || page.url(),
      title: main?.title || await page.title(),
      ...(main?.focusedElement ? { focusedElement: main.focusedElement } : {}),
      ...(selectedSurface ? { activeSurface: selectedSurface.surface } : {}),
      surfaces: available.flatMap((item) => item.surfaces),
      surfaceStack: selectedSurface?.observation.surfaceStack || main?.surfaceStack || [],
      topSurfaceIds: available.flatMap((item) => item.topSurfaceIds),
      surfaceTransition: selectedSurface?.observation.surfaceTransition || main?.surfaceTransition || 'initial',
    };
  }

  private pageObservationLine(observation: BrowserPageObservation) {
    return `[page-state] ${JSON.stringify(observation)}`;
  }

  async currentTitle() {
    try {
      return await this.activePage.title();
    } catch {
      return '';
    }
  }

  async bringToFront() {
    await this.activePage.bringToFront();
  }

  async installAccessibilitySnapshotExportControl(exporter: () => Promise<AccessibilitySnapshotExportControlResult>) {
    if (!this.context) throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'Browser session has not started');
    this.accessibilitySnapshotExporter = exporter;
    if (!this.accessibilitySnapshotExportControlInstalled) {
      this.accessibilitySnapshotExportControlInstalled = true;
      await this.context.exposeBinding('__webPilotExportAccessibilitySnapshot', async (source) => {
        if (source.page && !source.page.isClosed()) {
          this.claimPage(source.page, { allowSteal: true });
          await source.page.bringToFront().catch(() => undefined);
        }
        const handler = this.accessibilitySnapshotExporter;
        if (!handler) return { ok: false, error: 'Semantic DOM snapshot exporter is unavailable.' };
        try {
          return await handler();
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      });
      await this.context.addInitScript(installAccessibilitySnapshotExportControl);
    }
    await Promise.all(this.sessionPages().map((page) => page.evaluate(installAccessibilitySnapshotExportControl, undefined, undefined, false).catch(() => undefined)));
  }

  private async readPageGroupId(page: Page) {
    if (page.isClosed()) return undefined;
    return page.evaluate(() => {
      const win = window as Window & { __aiWebTestSessionGroupId?: unknown };
      if (typeof win.__aiWebTestSessionGroupId === 'string') return win.__aiWebTestSessionGroupId;
      const attributeId = document.documentElement?.getAttribute('data-ai-web-test-session-group-id');
      if (attributeId) return attributeId;
      const match = String(window.name || '').match(/^AI_WEB_TEST_SESSION_GROUP:([^;]+);/);
      return match?.[1];
    }).catch(() => undefined);
  }

  private async readPageNativeTabId(page: Page) {
    if (page.isClosed()) return undefined;
    return page.evaluate(() => {
      const value = Number(document.documentElement?.getAttribute('data-ai-web-test-native-tab-id'));
      return Number.isSafeInteger(value) && value > 0 ? value : undefined;
    }).catch(() => undefined);
  }

  private ensureLivePreviewState() {
    this.configuredViewportKeyByPage ||= new WeakMap<Page, string>();
    this.livePreviewBackgroundPageUntil ||= new WeakMap<Page, number>();
    this.livePreviewBackgroundPopupOpeners ||= new WeakSet<Page>();
    this.livePreviewDownloadGestureUntil ||= new WeakMap<Page, number>();
    this.livePreviewDownloadListeners ||= new Map<Page, (download: PlaywrightDownload) => void>();
    this.pageListenerDisposers ||= new Map<Page, () => void>();
    this.pageOwnershipCloseListeners ||= new Map<Page, () => void>();
    this.activeScreencasts ||= new Set<BrowserScreencastHandle>();
    this.livePreviewTabIds ||= new WeakMap<Page, string>();
    this.nativeTabIdByPage ||= new WeakMap<Page, number>();
    if (!Number.isFinite(this.livePreviewExplicitPageSelectionAt)) this.livePreviewExplicitPageSelectionAt = 0;
    if (!Number.isFinite(this.livePreviewExplicitPageSelectionSequence)) this.livePreviewExplicitPageSelectionSequence = 0;
    if (!Number.isFinite(this.livePreviewNativeTabRefreshAt)) this.livePreviewNativeTabRefreshAt = 0;
    if (!Number.isFinite(this.livePreviewTabIdSequence)) this.livePreviewTabIdSequence = 0;
    if (typeof this.nativeTabGrouperEnabled !== 'boolean') {
      const environment = this.runtimeEnvironment();
      const headless = this.options.debugDevtools ? false : this.options.headless ?? environment.HEADLESS_BROWSER === 'true';
      this.nativeTabGrouperEnabled = this.options.isolated !== true && sessionTabGrouperEnabled(headless, environment);
    }
    if (typeof this.usesSessionGroupPageSelection !== 'boolean') {
      this.usesSessionGroupPageSelection = this.nativeTabGrouperEnabled || Boolean(this.options.browserProfileKey);
    }
  }

  private livePreviewTabId(page: Page) {
    this.ensureLivePreviewState();
    const existing = this.livePreviewTabIds.get(page);
    if (existing) return existing;
    const id = `${this.pageGroupId}:tab:${++this.livePreviewTabIdSequence}`;
    this.livePreviewTabIds.set(page, id);
    return id;
  }

  getTabsSnapshot(): BrowserTabSnapshot[] {
    this.ensureLivePreviewState();
    const pages = this.sessionPages();
    const active = this.page && !this.page.isClosed() ? this.page : pages[0];
    return pages.map((page, index) => ({
      id: this.livePreviewTabId(page),
      index,
      url: page.url(),
      active: page === active,
      groupId: this.pageGroupId,
    }));
  }

  async restoreTabsFromSnapshot(savedTabs: BrowserTabSnapshot[]): Promise<BrowserTabRestoreResult> {
    return this.withSessionOperation(async () => {

    this.ensureLivePreviewState();
    const context = this.context;
    if (!context) {
      return { attempted: 0, created: 0, restored: 0, failedUrls: [], tabs: [] };
    }
    const requested = savedTabs
      .filter((tab) => !tab.groupId || normalizePageGroupId(tab.groupId) === this.pageGroupId)
      .map((tab, position) => ({
        ...tab,
        position,
        url: String(tab.url || '').trim(),
      }))
      .filter((tab) => tab.url && !isBlankBrowserUrlLike(tab.url) && !/^(?:blob|javascript):/i.test(tab.url))
      .sort((left, right) => left.index - right.index || left.position - right.position);
    if (!requested.length) {
      return { attempted: 0, created: 0, restored: 0, failedUrls: [], tabs: this.getTabsSnapshot() };
    }

    await this.refreshSessionGroupPages({ forceNativeRefresh: true });
    const availablePages = this.sessionPages();
    const unusedPages = new Set(availablePages);
    const restoredPages: Array<Page | undefined> = [];
    const failedUrls: string[] = [];
    let created = 0;
    const navigationTimeoutMs = boundedPositiveIntegerEnv('BROWSER_TAB_RESTORE_TIMEOUT_MS', 15_000, 1_000, 60_000, this.runtimeEnvironment());

    for (const tab of requested) {
      const matching = [...unusedPages].find((page) => page.url() === tab.url);
      if (matching) {
        unusedPages.delete(matching);
        restoredPages.push(matching);
        continue;
      }

      const blank = [...unusedPages].find((page) => isBlankPage(page));
      const page = blank || await context.newPage();
      if (blank) unusedPages.delete(blank);
      else created += 1;
      this.claimPage(page, { makeActive: false });
      await this.ensurePageGroup(page);
      let navigationFailed = false;
      try {
        await page.goto(tab.url, { waitUntil: 'commit', timeout: navigationTimeoutMs });
      } catch {
        navigationFailed = true;
        if (isBlankPage(page)) {
          failedUrls.push(tab.url);
          restoredPages.push(undefined);
          continue;
        }
      }
      if (navigationFailed) failedUrls.push(tab.url);
      await this.ensurePageGroup(page);
      restoredPages.push(page);
    }

    await Promise.all(
      [...unusedPages]
        .filter((page) => isBlankPage(page))
        .map((page) => page.close().catch(() => undefined)),
    );

    const activeIndex = requested.findIndex((tab) => tab.active);
    const activePage = restoredPages[activeIndex >= 0 ? activeIndex : 0]
      || restoredPages.find((page): page is Page => Boolean(page));
    if (activePage) await this.activateSessionPage(activePage).catch(() => undefined);
    return {
      attempted: requested.length,
      created,
      restored: restoredPages.filter((page): page is Page => Boolean(page)).length,
      failedUrls,
      tabs: this.getTabsSnapshot(),
    };

    });
  }

  private async refreshSessionGroupPages(options: { forceNativeRefresh?: boolean } = {}) {
    this.ensureLivePreviewState();
    const selected = this.page;
    const sequence = this.livePreviewExplicitPageSelectionSequence;
    const context = this.context;
    if (!context) return this.sessionPages();

    if (this.browserSurface === 'electron-embedded') {
      await this.findElectronEmbeddedBrowserSessionPages(context);
    }
    if (this.usesSessionGroupPageSelection) {
      await this.reclaimSessionPagesByMarker(context);
    }
    const now = Date.now();
    if (
      this.nativeTabGrouperEnabled
      && (options.forceNativeRefresh || now - this.livePreviewNativeTabRefreshAt >= 1000)
    ) {
      this.livePreviewNativeTabRefreshAt = now;
      const nativeGroup = await this.findNativeTabGroupTabs(context);
      if (nativeGroup?.found) {
        await this.reclaimSessionPagesByMarker(context);
      }
    }

    const pages = this.sessionPages();
    const visibility = await Promise.all(pages.map(async (page) => ({
      page,
      visible: await page.evaluate(() => document.visibilityState === 'visible').catch(() => false),
    })));
    if (this.page !== selected || this.livePreviewExplicitPageSelectionSequence !== sequence) return pages;
    const currentPageVisible = visibility.some((item) => item.page === selected && item.visible);
    const visiblePage = visibility.find((item) => (
      item.visible && (this.livePreviewBackgroundPageUntil.get(item.page) || 0) <= now
    ))?.page;
    // The explicitly selected page is authoritative. Some CDP targets report
    // multiple pages as visible, so always taking the first visible page can
    // undo a live-preview tab switch and reattach the old screencast forever.
    const explicitSelectionSettling = now - this.livePreviewExplicitPageSelectionAt < 1_000;
    if (!explicitSelectionSettling && !currentPageVisible && visiblePage && visiblePage !== this.page) {
      this.page = visiblePage;
      this.notifyLivePreviewTabsChanged();
    }
    return pages;
  }

  async refreshTabsSnapshot() {
    await this.refreshSessionGroupPages({ forceNativeRefresh: true });
    return this.getTabsSnapshot();
  }

  private async activateSessionPage(page: Page) {
    this.ensureLivePreviewState();
    if (this.livePreviewPointer && this.livePreviewPointer.page !== page) await this.releaseLivePreviewPointer();
    const sequence = ++this.livePreviewExplicitPageSelectionSequence;
    this.livePreviewExplicitPageSelectionAt = Date.now();
    this.page = page;
    this.livePreviewBackgroundPageUntil.delete(page);
    const context = this.context;
    if (context && this.nativeTabGrouperEnabled) {
      const nativeGroup = await this.findNativeTabGroupTabs(context);
      if (sequence !== this.livePreviewExplicitPageSelectionSequence || page.isClosed()) return;
      const nativeTabId = this.nativeTabIdByPage.get(page);
      if (nativeGroup?.found && nativeTabId) {
        await this.activateNativeTabGroupTab(context, nativeGroup.tabs, nativeTabId);
      }
    }
    if (sequence !== this.livePreviewExplicitPageSelectionSequence || page.isClosed()) return;
    await page.bringToFront();
    if (sequence !== this.livePreviewExplicitPageSelectionSequence || page.isClosed()) return;
    this.page = page;
    this.livePreviewExplicitPageSelectionAt = Date.now();
    this.notifyLivePreviewTabsChanged();
  }

  private async applyConfiguredViewport(page: Page, signal?: AbortSignal) {
    signal?.throwIfAborted();
    this.ensureLivePreviewState();
    if (page.isClosed()) return;
    const environment = this.runtimeEnvironment();
    const headless = this.options.debugDevtools ? false : this.options.headless ?? environment.HEADLESS_BROWSER === 'true';
    const fullscreen = environment.BROWSER_FULLSCREEN !== 'false';
    const viewportMode = environment.BROWSER_VIEWPORT_MODE?.trim().toLowerCase() === 'fixed' ? 'fixed' : 'auto';
    const fixedViewport = fixedBrowserViewportFromEnv(environment);
    const connectedExternalBrowser = this.browserSurface === 'external'
      && (this.transportKind === 'cdp' || this.transportKind === 'persistent-cdp' || this.transportKind === 'shared');
    // A connected browser owns its native window and CSS viewport. Applying a
    // Playwright viewport override here makes the real test browser appear
    // shrunken after an otherwise read-only screenshot/inspection operation.
    const viewport = connectedExternalBrowser
      ? undefined
      : fixedViewport || (headless
        ? { width: fullscreen ? 1920 : 1280, height: fullscreen ? 1080 : 800 }
        : undefined);
    const settingKey = [
      viewportMode,
      environment.BROWSER_VIEWPORT_WIDTH || '',
      environment.BROWSER_VIEWPORT_HEIGHT || '',
      headless ? 'headless' : 'headful',
      fullscreen ? 'fullscreen' : 'windowed',
      this.browserSurface,
      this.transportKind || 'not-started',
    ].join(':');
    if (this.configuredViewportKeyByPage.get(page) === settingKey) return;

    if (viewport) {
      const current = page.viewportSize();
      if (!current || current.width !== viewport.width || current.height !== viewport.height) {
        await page.setViewportSize(viewport);
      }
    } else {
      const viewportClient = await page.context().newCDPSession(page);
      try {
        signal?.throwIfAborted();
        await viewportClient.send('Emulation.clearDeviceMetricsOverride');
      } finally {
        await viewportClient.detach().catch(() => undefined);
      }
    }
    signal?.throwIfAborted();
    this.configuredViewportKeyByPage.set(page, settingKey);
  }

  async switchLivePreviewTab(tabId: string): Promise<BrowserActionResult> {
    return this.withSessionOperation(async () => {

    let page = this.sessionPages().find((candidate) => this.livePreviewTabId(candidate) === tabId);
    if (!page) {
      const refreshedPages = await this.refreshSessionGroupPages({ forceNativeRefresh: true });
      page = refreshedPages.find((candidate) => this.livePreviewTabId(candidate) === tabId);
    }
    if (!page) return { ok: false, actual: 'The selected live-preview tab no longer exists.' };
    await this.activateSessionPage(page);
    return { ok: true, actual: `Switched live preview to ${page.url()}` };

    });
  }

  async startScreencast(options: {
    onActivePageChanged?: () => void;
    onError?: (error: unknown) => void;
    onFrame: (frame: BrowserScreencastFrame) => void | Promise<void>;
    onNativeEvent?: (event: BrowserLiveNativeEvent) => void;
    onTabsChanged?: (tabs: BrowserTabSnapshot[]) => void;
    video?: boolean;
  }): Promise<BrowserScreencastHandle> {
    this.ensureLivePreviewState();
    // Capture the selected page immediately. Visibility reconciliation runs in
    // the background and must not hold up the stream on a suspended tab.
    const environment = this.runtimeEnvironment();
    const format = options.video
      ? resolveBrowserPreviewImageFormat(environment.BROWSER_PREVIEW_VIDEO_SOURCE_FORMAT || 'jpeg')
      : resolveBrowserPreviewImageFormat(environment.BROWSER_SCREENCAST_FORMAT);
    const contentType: BrowserScreencastFrame['contentType'] = format === 'png' ? 'image/png' : 'image/jpeg';
    const rawQuality = Number(environment.BROWSER_SCREENCAST_QUALITY ?? 90);
    const quality = Math.min(100, Math.max(40, Math.floor(Number.isFinite(rawQuality) ? rawQuality : 90)));
    const targetFps = browserPreviewFramesPerSecond(environment.BROWSER_PREVIEW_FPS);
    const frameIntervalMs = browserPreviewFrameIntervalMs(targetFps);
    const maximumDimensions = browserPreviewVideoMaximumDimensions(environment);
    let stopped = false;
    let stopPromise: Promise<void> | undefined;
    let page: Page | undefined;
    let client: import('patchright').CDPSession | undefined;
    let fileChooserListener: ((chooser: FileChooser) => void) | undefined;
    type CaptureBinding = { client: import('patchright').CDPSession; page: Page; generation: number };
    let captureGeneration = 0;
    let pageBindingPromise: Promise<CaptureBinding | undefined> | undefined;
    let captureTask: Promise<void> | undefined;
    let activeCaptures = 0;
    let captureDurationMs = 0;
    let totalCaptureDurationMs = 0;
    let completedCaptures = 0;
    let nativeCapture = false;
    let removeNativeFrameListener: (() => void) | undefined;
    let nativeStartedAt = 0;
    let sourceFrames = 0;
    let coalescedNativeFrames = 0;
    let duplicateFrames = 0;
    let deliveredNativeFrame = 0;
    let latestNativeFrame: { data: Buffer; width: number; height: number; capturedAt: string; sequence: number } | undefined;
    let outputTimer: ReturnType<typeof setTimeout> | undefined;
    let nextOutputAt = Date.now();
    let nextPageRefreshAt = 0;
    let pageRefreshPromise: Promise<void> | undefined;
    const framePump = new BrowserPreviewFramePump<BrowserScreencastFrame>({
      intervalMs: () => 1,
      onError: options.onError,
      onFrame: options.onFrame,
    });
    const tabsListener: BrowserLivePreviewStateListener = (tabs) => {
      if (stopped) return;
      options.onTabsChanged?.(tabs);
      if (page && this.activePage !== page) {
        // Cancel the old target's pending CDP request rather than waiting for
        // that background page to paint again before binding the selected tab.
        void detachCurrentPage();
        options.onActivePageChanged?.();
      }
    };
    this.livePreviewStateListeners.add(tabsListener);
    tabsListener(this.getTabsSnapshot());
    const nativeListener = options.onNativeEvent;
    if (nativeListener) {
      this.livePreviewNativeListeners.add(nativeListener);
      for (const pending of this.pendingLiveDialogs.values()) {
        nativeListener({ dialog: pending.descriptor, kind: 'dialogOpened' });
      }
    }

    const pushOutputFrame = (
      capturedPage: Page,
      data: Buffer,
      cssViewport: { width: number; height: number },
      outputViewport: { width: number; height: number },
      metadata?: { deviceHeight?: number; deviceWidth?: number },
      capturedAt = new Date().toISOString(),
    ) => {
      if (stopped || capturedPage.isClosed() || this.activePage !== capturedPage) return;
      framePump.push({
        framesPerSecond: targetFps,
        capturedAt,
        contentType,
        data,
        metadata: metadata ? {
          ...metadata,
          deviceHeight: outputViewport.height,
          deviceWidth: outputViewport.width,
        } : undefined,
        url: capturedPage.url(),
        // Keep interaction/layout coordinates tied to the real CSS viewport.
        // The encoded pixel size belongs in metadata and must never feed the
        // next Page.captureScreenshot clip, otherwise frames alternate between
        // the full page and a cropped/zoomed top-left region.
        viewport: cssViewport,
      });
    };
    const refreshActivePageInBackground = () => {
      const currentTime = Date.now();
      if (pageRefreshPromise || currentTime < nextPageRefreshAt) return;
      // Page visibility changes are delivered by the page binding installed
      // in claimPage(). Keep only a low-frequency reconciliation fallback for
      // browser/extension implementations that suppress visibility events.
      nextPageRefreshAt = currentTime + 2_000;
      const refreshPage = this.page;
      pageRefreshPromise = this.refreshSessionGroupPages()
        .then(() => undefined)
        .catch((error) => {
          if (!stopped && this.page === refreshPage) options.onError?.(error);
        })
        .finally(() => {
          pageRefreshPromise = undefined;
        });
    };
    const detachCurrentPage = async () => {
      const currentClient = client;
      const currentPage = page;
      // Invalidate pending work synchronously, before CDP rejects on detach.
      captureGeneration += 1;
      client = undefined;
      page = undefined;
      nativeCapture = false;
      latestNativeFrame = undefined;
      removeNativeFrameListener?.();
      removeNativeFrameListener = undefined;
      if (currentPage && fileChooserListener) currentPage.off('filechooser', fileChooserListener);
      fileChooserListener = undefined;
      if (!currentClient) return;
      await currentClient.detach().catch(() => undefined);
    };
    const bindActivePage = async (): Promise<CaptureBinding | undefined> => {
      refreshActivePageInBackground();
      const activePage = this.activePage;
      if (page === activePage && client && !activePage.isClosed()) {
        return { client, page: activePage, generation: captureGeneration };
      }
      if (pageBindingPromise) return pageBindingPromise;

      pageBindingPromise = (async () => {
        await detachCurrentPage();
        if (stopped) return;
        const nextActivePage = this.activePage;
        const generation = captureGeneration;
        const isCurrentAttempt = () => !stopped && generation === captureGeneration && this.page === nextActivePage;
        let nextClient: import('patchright').CDPSession | undefined;
        try {
          nextClient = await nextActivePage.context().newCDPSession(nextActivePage);
          if (!isCurrentAttempt()) {
            await nextClient.detach().catch(() => undefined);
            return;
          }
          const boundClient = nextClient;
          page = nextActivePage;
          client = boundClient;
          if (nativeListener) {
            fileChooserListener = (chooser) => {
              void this.liveFileControlForElement(nextActivePage, chooser.element() as ElementHandle<HTMLInputElement>)
                .then((control) => {
                  if (isCurrentAttempt() && control) nativeListener({ control, kind: 'controlOpened' });
                })
                .catch((error) => {
                  if (isCurrentAttempt()) options.onError?.(error);
                });
            };
            nextActivePage.on('filechooser', fileChooserListener);
          }
          const setupTimeout = setTimeout(() => {
            if (client === boundClient) void detachCurrentPage();
          }, 2_500);
          try {
            await Promise.all([
              boundClient.send('Page.setWebLifecycleState', { state: 'active' }).catch(() => undefined),
              boundClient.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => undefined),
            ]);
          } finally { clearTimeout(setupTimeout); }
          if (isCurrentAttempt()) {
            const onNativeFrame = (event: { sessionId: number; data: string; metadata: { deviceWidth: number; deviceHeight: number } }) => {
              // Always acknowledge, including frames from a detached target.
              void boundClient.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => undefined);
              if (!isCurrentAttempt()) return;
              if (latestNativeFrame && latestNativeFrame.sequence !== deliveredNativeFrame) coalescedNativeFrames += 1;
              sourceFrames += 1;
              latestNativeFrame = {
                data: Buffer.from(event.data, 'base64'),
                width: event.metadata.deviceWidth,
                height: event.metadata.deviceHeight,
                capturedAt: new Date().toISOString(),
                sequence: sourceFrames,
              };
            };
            boundClient.on('Page.screencastFrame', onNativeFrame);
            removeNativeFrameListener = () => boundClient.off('Page.screencastFrame', onNativeFrame);
            const startTimeout = setTimeout(() => {
              if (client === boundClient) void detachCurrentPage();
            }, 2_500);
            try {
              await boundClient.send('Page.startScreencast', {
                format,
                ...(format === 'jpeg' ? { quality } : {}),
                maxWidth: maximumDimensions.width,
                maxHeight: maximumDimensions.height,
                everyNthFrame: 1,
              });
              if (isCurrentAttempt()) {
                nativeCapture = true;
                nativeStartedAt = Date.now();
              }
            } catch {
              boundClient.off('Page.screencastFrame', onNativeFrame);
              // Only the current target can select screenshot fallback.
              if (isCurrentAttempt()) nativeCapture = false;
            } finally { clearTimeout(startTimeout); }
          }
          if (!isCurrentAttempt()) {
            if (client === boundClient) await detachCurrentPage();
            else await boundClient.detach().catch(() => undefined);
            return;
          }
          return { client: boundClient, page: nextActivePage, generation };
        } catch (error) {
          if (!isCurrentAttempt()) {
            await nextClient?.detach().catch(() => undefined);
            return;
          }
          throw error;
        }
      })();
      try {
        return await pageBindingPromise;
      } finally {
        pageBindingPromise = undefined;
      }
    };
    const captureFrame = async () => {
      if (stopped) return;
      const binding = await bindActivePage();
      if (!binding) return;
      const isCurrentBinding = () => !stopped && binding.generation === captureGeneration
        && client === binding.client && this.page === binding.page;
      const isCurrentPage = () => isCurrentBinding() && !binding.page.isClosed();
      if (!isCurrentPage()) return;
      if (nativeCapture) {
        const latest = latestNativeFrame;
        if (latest) {
          // Independent images need only changed pixels. Video still receives
          // repeats to keep its fixed-rate presentation clock advancing.
          if (!options.video && deliveredNativeFrame === latest.sequence) return;
          const scale = Math.min(1, maximumDimensions.width / latest.width, maximumDimensions.height / latest.height);
          const outputViewport = { width: Math.max(1, Math.round(latest.width * scale)), height: Math.max(1, Math.round(latest.height * scale)) };
          if (deliveredNativeFrame === latest.sequence) duplicateFrames += 1;
          deliveredNativeFrame = latest.sequence;
          // Keep the fixed-rate encoder supplied on static pages without another
          // screenshot. Repeated frames retain the original observation time.
          pushOutputFrame(binding.page, latest.data, { width: latest.width, height: latest.height }, outputViewport,
            { deviceWidth: outputViewport.width, deviceHeight: outputViewport.height }, latest.capturedAt);
          return;
        }
        if (Date.now() - nativeStartedAt < 1_000) return;
        nativeCapture = false;
        removeNativeFrameListener?.();
        removeNativeFrameListener = undefined;
        await binding.client.send('Page.stopScreencast').catch(() => undefined);
      }
      if (!isCurrentPage()) return;
      const startedAt = performance.now();
      activeCaptures = 1;
      const captureTimeout = setTimeout(() => {
        if (client === binding.client) void detachCurrentPage();
      }, 2_500);
      try {
        const metrics = await binding.client.send('Page.getLayoutMetrics');
        if (!isCurrentPage()) return;
        const source = metrics.cssVisualViewport;
        const cssViewport = {
          width: Math.max(1, source.clientWidth),
          height: Math.max(1, source.clientHeight),
        };
        // Preview window size and transport load must not change encoder dimensions.
        const scale = Math.min(1, maximumDimensions.width / cssViewport.width, maximumDimensions.height / cssViewport.height);
        const outputViewport = {
          width: Math.max(1, Math.round(cssViewport.width * scale)),
          height: Math.max(1, Math.round(cssViewport.height * scale)),
        };
        // Sample the current surface on every tick, including an unchanged
        // page. Change-driven screencast events starve the fixed-rate encoder.
        const result = await binding.client.send('Page.captureScreenshot', {
          captureBeyondViewport: false,
          format,
          fromSurface: true,
          optimizeForSpeed: true,
          ...(format === 'jpeg' ? { quality } : {}),
        });
        if (!isCurrentPage() || !result.data) return;
        // Resize pixels outside Chromium, just like automatic observations. CDP
        // clip scaling can disturb the shared surface while another capture runs.
        const captured = Buffer.from(result.data, 'base64');
        sourceFrames += 1;
        if (options.video) {
          // FFmpeg already decodes and scales to the encoder dimensions. Avoid
          // a second decode/resize/JPEG encode in Sharp on every video frame.
          pushOutputFrame(binding.page, captured, cssViewport, outputViewport, {
            deviceHeight: outputViewport.height,
            deviceWidth: outputViewport.width,
          });
          return;
        }
        const pixels = sharp(captured);
        const capturedDimensions = await pixels.metadata();
        const resized = capturedDimensions.width === outputViewport.width
          && capturedDimensions.height === outputViewport.height
          ? captured
          : await (format === 'jpeg'
            ? pixels.resize(outputViewport.width, outputViewport.height).jpeg({ quality }).toBuffer()
            : pixels.resize(outputViewport.width, outputViewport.height).png().toBuffer());
        if (!isCurrentPage()) return;
        pushOutputFrame(binding.page, resized, cssViewport, outputViewport, {
          deviceHeight: outputViewport.height,
          deviceWidth: outputViewport.width,
        });
      } catch (error) {
        // Cancellation belongs to the retired binding; genuine current-target
        // errors must still reach the consumer, regardless of their message.
        if (isCurrentBinding()) throw error;
      } finally {
        clearTimeout(captureTimeout);
        activeCaptures = 0;
        captureDurationMs = performance.now() - startedAt;
        totalCaptureDurationMs += captureDurationMs;
        completedCaptures += 1;
      }
    };
    const scheduleOutput = () => {
      if (stopped || outputTimer) return;
      const delay = Math.max(0, nextOutputAt - Date.now());
      outputTimer = setTimeout(() => {
        outputTimer = undefined;
        if (stopped) return;
        captureTask = captureFrame()
          .catch((error) => {
            if (!stopped) options.onError?.(error);
          })
          .finally(() => {
            captureTask = undefined;
            // Keep the fixed clock phase when a Windows timer fires late; using
            // its actual start time would accumulate delay on every frame.
            // Skip missed deadlines rather than overlapping slow captures.
            nextOutputAt = Math.max(nextOutputAt + frameIntervalMs, Date.now());
            scheduleOutput();
          });
      }, delay);
      outputTimer.unref?.();
    };
    const stopScreencast = async (notifyPageChanged: boolean) => {
      if (stopPromise) return stopPromise;
      stopped = true;
      if (outputTimer) clearTimeout(outputTimer);
      outputTimer = undefined;
      stopPromise = (async () => {
        if (tabsListener) this.livePreviewStateListeners.delete(tabsListener);
        if (nativeListener) this.livePreviewNativeListeners.delete(nativeListener);
        // A visibility query can be suspended with its tab. It is advisory and
        // must never delay cancellation of the old capture connection.
        // Dialogs/file inputs belong to the browser session, not this transport;
        // reconnecting the viewer must not dismiss the user's pending dialog.
        await detachCurrentPage();
        await pageBindingPromise?.catch(() => undefined);
        await captureTask?.catch(() => undefined);
        await framePump.stop();
        page = undefined;
        if (notifyPageChanged) await options.onActivePageChanged?.();
      })();
      return stopPromise;
    };
    try {
      await captureFrame();
      if (!stopped) await framePump.flushLatest();
      nextOutputAt = Date.now() + frameIntervalMs;
      scheduleOutput();
    } catch (error) {
      if (tabsListener) this.livePreviewStateListeners.delete(tabsListener);
      if (nativeListener) this.livePreviewNativeListeners.delete(nativeListener);
      await stopScreencast(false);
      throw error;
    }
    const handle: BrowserScreencastHandle = {
      metrics: () => {
        const metrics = framePump.metrics();
        return {
          ...metrics,
          coalescedFrames: coalescedNativeFrames + metrics.coalescedFrames,
          coalescedRatio: sourceFrames ? (coalescedNativeFrames + metrics.coalescedFrames) / sourceFrames : 0,
          nativeFrames: sourceFrames,
          nativeFps: sourceFrames / metrics.elapsedSeconds,
          duplicateFrames,
          captureMode: nativeCapture ? 'screencast' : 'screenshot',
          activeCaptures,
          captureDurationMs,
          captureDurationMsAverage: completedCaptures ? totalCaptureDurationMs / completedCaptures : 0,
          imageFormat: format,
          ...(format === 'jpeg' ? { imageQuality: quality } : {}),
          maxConcurrentCaptures: 1,
          targetFps,
        };
      },
      stop: async () => {
        try {
          await stopScreencast(false);
        } finally {
          this.activeScreencasts.delete(handle);
        }
      },
    };
    this.activeScreencasts.add(handle);
    return handle;
  }

  private async liveFileControlForElement(
    page: Page,
    element: ElementHandle<HTMLInputElement>,
  ): Promise<Extract<BrowserLiveNativeControl, { kind: 'file' }> | undefined> {
    const descriptor = await element.evaluate((input) => {
      if (input.type !== 'file' || input.disabled) return undefined;
      const ownRect = input.getBoundingClientRect();
      const labelRect = Array.from(input.labels || [])
        .map((label) => label.getBoundingClientRect())
        .find((rect) => rect.width > 0 && rect.height > 0);
      const rect = ownRect.width > 0 && ownRect.height > 0 ? ownRect : labelRect;
      const left = rect?.left ?? Math.max(16, window.innerWidth * 0.32);
      const top = rect?.top ?? Math.max(16, window.innerHeight * 0.32);
      const width = rect?.width ?? Math.min(360, window.innerWidth * 0.36);
      const height = rect?.height ?? 40;
      const labelClone = input.labels?.[0]?.cloneNode(true);
      if (labelClone instanceof HTMLElement) {
        labelClone.querySelectorAll('select, input, textarea, button').forEach((control) => control.remove());
      }
      return {
        accept: input.accept,
        capture: input.getAttribute('capture') || undefined,
        label: input.getAttribute('aria-label') || labelClone?.textContent?.trim() || input.name || 'File upload',
        multiple: input.multiple,
        openUpwards: false,
        targetXRatio: (left + width / 2) / Math.max(1, window.innerWidth),
        targetYRatio: (top + height / 2) / Math.max(1, window.innerHeight),
        topRatio: top / Math.max(1, window.innerHeight),
        widthRatio: width / Math.max(1, window.innerWidth),
        xRatio: left / Math.max(1, window.innerWidth),
        yRatio: (top + height) / Math.max(1, window.innerHeight),
      };
    }).catch(() => undefined);
    if (!descriptor) return undefined;
    while (this.pendingLiveFileInputs.size >= 20) {
      const oldest = this.pendingLiveFileInputs.entries().next().value as [string, { element: ElementHandle<HTMLInputElement> }] | undefined;
      if (!oldest) break;
      this.pendingLiveFileInputs.delete(oldest[0]);
      void oldest[1].element.dispose().catch(() => undefined);
    }
    const controlId = randomUUID();
    this.pendingLiveFileInputs.set(controlId, { element, page });
    return { ...descriptor, controlId, kind: 'file' };
  }

  private async liveFileControlAt(page: Page, x: number, y: number) {
    const handle = await page.evaluateHandle(({ x: pageX, y: pageY }) => {
      const target = document.elementFromPoint(pageX, pageY);
      if (!(target instanceof Element)) return undefined;
      const direct = target instanceof HTMLInputElement && target.type === 'file'
        ? target
        : target.closest('input[type="file"]');
      if (direct instanceof HTMLInputElement) return direct;
      const label = target.closest('label');
      if (!(label instanceof HTMLLabelElement)) return undefined;
      const labelled = label.control || label.querySelector('input[type="file"]');
      return labelled instanceof HTMLInputElement && labelled.type === 'file' ? labelled : undefined;
    }, { x, y });
    const element = handle.asElement() as ElementHandle<HTMLInputElement> | null;
    if (!element) {
      await handle.dispose().catch(() => undefined);
      return undefined;
    }
    const control = await this.liveFileControlForElement(page, element);
    if (!control) await element.dispose().catch(() => undefined);
    return control;
  }

  private async liveNativeControlAt(page: Page, x: number, y: number): Promise<BrowserLiveNativeControl | undefined> {
    const fileControl = await this.liveFileControlAt(page, x, y);
    if (fileControl) return fileControl;
    return page.evaluate(({ x: pageX, y: pageY }) => {
      const target = document.elementFromPoint(pageX, pageY);
      if (!(target instanceof Element)) return undefined;
      const control = target.matches('select, input') ? target : target.closest('select, input');
      if (!(control instanceof HTMLSelectElement || control instanceof HTMLInputElement)) return undefined;
      const rect = control.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0 || control.disabled) return undefined;
      const labelClone = control.labels?.[0]?.cloneNode(true);
      if (labelClone instanceof HTMLElement) {
        labelClone.querySelectorAll('select, input, textarea, button').forEach((child) => child.remove());
      }
      const label = control.getAttribute('aria-label') || labelClone?.textContent?.trim() || control.getAttribute('name') || 'Control';
      const position = (estimatedMenuHeight: number) => ({
        label,
        openUpwards: rect.bottom + estimatedMenuHeight > window.innerHeight && rect.top > estimatedMenuHeight,
        targetXRatio: (rect.left + rect.width / 2) / Math.max(1, window.innerWidth),
        targetYRatio: (rect.top + rect.height / 2) / Math.max(1, window.innerHeight),
        topRatio: rect.top / Math.max(1, window.innerHeight),
        widthRatio: rect.width / Math.max(1, window.innerWidth),
        xRatio: rect.left / Math.max(1, window.innerWidth),
        yRatio: rect.bottom / Math.max(1, window.innerHeight),
      });
      if (control instanceof HTMLSelectElement) {
        if (control.multiple || control.size > 1) return undefined;
        const options = Array.from(control.options).slice(0, 500).map((option) => {
          const group = option.parentElement instanceof HTMLOptGroupElement ? option.parentElement : undefined;
          return {
            disabled: option.disabled || Boolean(group?.disabled),
            ...(group?.label ? { group: group.label } : {}),
            label: option.label || option.textContent || option.value,
            selected: option.selected,
            value: option.value,
          };
        });
        if (!options.length) return undefined;
        control.focus({ preventScroll: true });
        return {
          ...position(Math.min(320, Math.max(48, options.length * 36 + 8))),
          kind: 'select' as const,
          options,
          selectedValue: control.value,
        };
      }
      if (control.readOnly || control.type === 'file') return undefined;
      const inputType = control.type;
      if (inputType === 'color' || inputType === 'date' || inputType === 'datetime-local' || inputType === 'month' || inputType === 'time' || inputType === 'week') {
        control.focus({ preventScroll: true });
        return {
          ...position(190),
          inputType,
          kind: 'picker' as const,
          max: control.max || undefined,
          min: control.min || undefined,
          step: control.step || undefined,
          value: control.value,
        };
      }
      const list = control.list;
      if (list instanceof HTMLDataListElement) {
        const options = Array.from(list.options).slice(0, 500).map((option) => ({
          label: option.label || option.value,
          value: option.value,
        })).filter((option) => option.value);
        if (!options.length) return undefined;
        control.focus({ preventScroll: true });
        return {
          ...position(Math.min(320, Math.max(48, options.length * 36 + 8))),
          kind: 'datalist' as const,
          options,
          value: control.value,
        };
      }
      return undefined;
    }, { x, y });
  }

  private async liveDownloadLinkAt(page: Page, x: number, y: number) {
    return page.evaluate(({ x: clientX, y: clientY }) => {
      const target = document.elementFromPoint(clientX, clientY);
      const anchor = target instanceof Element ? target.closest('a[href]') : null;
      if (!(anchor instanceof HTMLAnchorElement)) return undefined;
      const url = anchor.href.trim();
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return undefined;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
      const label = [anchor.innerText, anchor.getAttribute('aria-label'), anchor.title]
        .filter(Boolean)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      const downloadAttribute = anchor.getAttribute('download')?.trim() || '';
      const looksLikeDownload = anchor.hasAttribute('download')
        || /(下载|download|导出|export)/i.test(label)
        || /(?:^|[/?&=._-])(download|export)(?:[/?&=._-]|$)/i.test(`${parsed.pathname}${parsed.search}`)
        || /\.(?:7z|csv|docx?|gz|json|od[st]|pdf|pptx?|rar|tar|txt|xlsx?|xml|zip)(?:$|[?#])/i.test(url);
      if (!looksLikeDownload) return undefined;
      let pathName = '';
      try {
        pathName = decodeURIComponent(parsed.pathname.split('/').filter(Boolean).pop() || '');
      } catch {
        pathName = parsed.pathname.split('/').filter(Boolean).pop() || '';
      }
      return {
        fileName: downloadAttribute || label.replace(/^(下载|download)\s*/i, '').trim() || pathName || 'download',
        url,
      };
    }, { x, y }).catch(() => undefined);
  }

  private relayLivePreviewDownload(download: { fileName: string; url: string }) {
    const id = randomUUID();
    const fileName = path.basename(download.fileName.replace(/[\\/]+/g, '_'))
      .replace(/[\u0000-\u001f<>:"|?*]+/g, '_')
      .replace(/^\.+/, '')
      .trim()
      .slice(0, 180) || 'download';
    const descriptor: BrowserLiveDownload = { fileName, id, url: download.url };
    this.notifyLivePreviewNative({ download: descriptor, kind: 'downloadStarted' });
    this.notifyLivePreviewNative({ download: descriptor, kind: 'downloadReady' });
  }

  private async applyLiveSelectValue(page: Page, x: number, y: number, value: string) {
    return page.evaluate(({ x: pageX, y: pageY, value: nextValue }) => {
      const target = document.elementFromPoint(pageX, pageY);
      const select = target instanceof HTMLSelectElement
        ? target
        : target?.closest('select');
      if (!(select instanceof HTMLSelectElement) || select.disabled || select.multiple || select.size > 1) {
        return { ok: false, actual: 'The native select is no longer available.' };
      }
      const option = Array.from(select.options).find((candidate) => candidate.value === nextValue);
      const group = option?.parentElement instanceof HTMLOptGroupElement
        ? option.parentElement
        : undefined;
      if (!option || option.disabled || group?.disabled) {
        return { ok: false, actual: 'The selected native option is unavailable.' };
      }
      const valueSetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
      if (valueSetter) valueSetter.call(select, option.value);
      else select.value = option.value;
      select.focus({ preventScroll: true });
      select.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      select.dispatchEvent(new Event('change', { bubbles: true }));
      return {
        ok: true,
        actual: `Selected ${option.label || option.textContent || option.value}.`,
      };
    }, { x, y, value });
  }

  private async applyLiveControlValue(
    page: Page,
    x: number,
    y: number,
    controlKind: 'datalist' | 'picker',
    value: string,
  ) {
    return page.evaluate(({ controlKind: expectedKind, value: nextValue, x: pageX, y: pageY }) => {
      const target = document.elementFromPoint(pageX, pageY);
      const input = target instanceof HTMLInputElement ? target : target?.closest('input');
      if (!(input instanceof HTMLInputElement) || input.disabled || input.readOnly) {
        return { ok: false, actual: 'The native input is no longer available.' };
      }
      const pickerTypes = new Set(['color', 'date', 'datetime-local', 'month', 'time', 'week']);
      if (expectedKind === 'picker' ? !pickerTypes.has(input.type) : !(input.list instanceof HTMLDataListElement)) {
        return { ok: false, actual: 'The native input type has changed.' };
      }
      const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      if (valueSetter) valueSetter.call(input, nextValue);
      else input.value = nextValue;
      input.focus({ preventScroll: true });
      input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, actual: `Updated native ${expectedKind} value.` };
    }, { controlKind, value, x, y });
  }

  private async applyLiveFiles(input: Extract<BrowserLiveInput, { kind: 'files' }>) {
    const pending = this.pendingLiveFileInputs.get(input.controlId);
    if (!pending) return { ok: false, actual: 'The file input is no longer available.' };
    this.pendingLiveFileInputs.delete(input.controlId);
    try {
      if (pending.page.isClosed()) return { ok: false, actual: 'The file input page is closed.' };
      const files = await Promise.all(input.files.map(async (file) => ({
        buffer: await readFile(file.path),
        mimeType: file.mimeType || 'application/octet-stream',
        name: path.basename(file.name || file.path),
      })));
      await pending.element.setInputFiles(files);
      return { ok: true, actual: `Uploaded ${files.length} file${files.length === 1 ? '' : 's'} to the native file input.` };
    } catch (error) {
      return { ok: false, actual: `Could not set native files: ${unknownErrorMessage(error)}` };
    } finally {
      await pending.element.dispose().catch(() => undefined);
    }
  }

  private notifyLivePreviewNative(event: BrowserLiveNativeEvent) {
    for (const listener of this.livePreviewNativeListeners) {
      try {
        listener(event);
      } catch {
        // A disconnected preview must not interfere with the controlled page.
      }
    }
  }

  private async dismissPendingLiveDialogs() {
    const pending = [...this.pendingLiveDialogs.entries()];
    this.pendingLiveDialogs.clear();
    await Promise.all(pending.map(async ([dialogId, item]) => {
      await item.dialog.dismiss().catch((error) => {
        if (!isAlreadyHandledJavaScriptDialogError(error)) {
          this.recordDomChangeError(item.page, 'dialog', `Could not dismiss JavaScript dialog: ${unknownErrorMessage(error)}`);
        }
      });
      this.notifyLivePreviewNative({ dialogId, kind: 'dialogClosed' });
    }));
  }

  private async clearPendingLiveFileInputs() {
    const pending = [...this.pendingLiveFileInputs.values()];
    this.pendingLiveFileInputs.clear();
    await Promise.all(pending.map((item) => item.element.dispose().catch(() => undefined)));
  }

  private async resolveLiveDialog(input: Extract<BrowserLiveInput, { kind: 'dialog' }>) {
    const pending = this.pendingLiveDialogs.get(input.dialogId);
    if (!pending) return { ok: false, actual: 'The browser dialog is no longer available.' };
    this.pendingLiveDialogs.delete(input.dialogId);
    try {
      if (input.accept) await pending.dialog.accept(input.promptText);
      else await pending.dialog.dismiss();
      return { ok: true, actual: `${input.accept ? 'Accepted' : 'Dismissed'} browser dialog.` };
    } catch (error) {
      if (isAlreadyHandledJavaScriptDialogError(error)) {
        return { ok: false, actual: 'The browser dialog was already handled.' };
      }
      return { ok: false, actual: `Could not handle browser dialog: ${unknownErrorMessage(error)}` };
    } finally {
      this.notifyLivePreviewNative({ dialogId: input.dialogId, kind: 'dialogClosed' });
    }
  }

  private async releaseLivePreviewPointer(gestureId?: string) {
    const pointer = this.livePreviewPointer;
    if (!pointer || (gestureId !== undefined && pointer.gestureId !== gestureId)) return;
    this.livePreviewPointer = undefined;
    if (pointer.pressed && !pointer.page.isClosed()) {
      await pointer.page.mouse.up({ button: pointer.button, clickCount: pointer.clickCount });
    }
  }

  async dispatchLiveInput(input: BrowserLiveInput): Promise<BrowserActionResult> {
    return this.withSessionOperation(async () => {
    try {
    if (input.kind === 'pointer' && input.phase === 'cancel') {
      await this.releaseLivePreviewPointer(input.gestureId);
      return { ok: true, actual: 'Live browser pointer released.' };
    }
    if (input.kind === 'tab' || input.kind === 'browserControl' || input.kind === 'click' || input.kind === 'drag'
      || (input.kind === 'pointer' && input.phase === 'down')) {
      await this.releaseLivePreviewPointer();
    }
    if (input.kind === 'pointer' && input.phase === 'up' && this.livePreviewPointer?.gestureId !== input.gestureId) {
      return { ok: true, actual: 'Live browser pointer gesture already ended.' };
    }
    if (input.kind === 'move' && input.gestureId !== this.livePreviewPointer?.gestureId) {
      return { ok: true, actual: 'Ignored a move outside the current pointer gesture.' };
    }
    if (input.kind === 'tab') return this.switchLivePreviewTab(input.tabId);
    if (input.kind === 'browserControl') {
      if (input.action === 'navigate') return this.executeBrowserControl({ action: 'navigate', url: input.url });
      if (input.action === 'open' || input.action === 'close') return this.executeBrowserControl({
        action: 'tabs', tabOperation: input.action, url: input.url, tabId: input.tabId,
      });
      const page = this.activePage;
      this.browserViewportEvidence = undefined;
      this.latestBrowserObservation = { status: 'unavailable', actionable: false };
      this.stateReader?.clear();
      if (input.action === 'back') await page.goBack({ waitUntil: 'commit', timeout: 30_000 });
      else if (input.action === 'forward') await page.goForward({ waitUntil: 'commit', timeout: 30_000 });
      else await page.reload({ waitUntil: 'commit', timeout: 30_000 });
      this.notifyLivePreviewTabsChanged();
      return { ok: true, actual: 'Browser navigation completed.' };
    }
    if (input.kind === 'files') return this.applyLiveFiles(input);
    if (input.kind === 'dialog') return this.resolveLiveDialog(input);
    const page = this.livePreviewPointer?.page || this.activePage;
    await this.ensureBrowserPageRuntime(page);
    const clampRatio = (value: number) => Math.min(1, Math.max(0, Number(value)));
    const invalidateObservation = () => {
      this.browserViewportEvidence = undefined;
      this.latestBrowserObservation = { status: 'unavailable', error: 'Live browser input invalidated the previous observation.' };
      this.lastScreenshotMetrics = undefined;
      this.domObservationPagination = undefined;
      this.lastDomNodeReferences.clear();
      this.domVisiblePublicIdByFrameLocalRef.clear();
      this.domVisibleSnapshotKey = undefined;
      this.domVisibleObservationId = undefined;
      this.domVisibleExposedReferenceIds.clear();
      this.lastInteractiveCandidates = [];
    };

    if (input.kind === 'move' || input.kind === 'pointer' || input.kind === 'click' || input.kind === 'drag' || input.kind === 'scroll') {
      if (!Number.isFinite(input.xRatio) || !Number.isFinite(input.yRatio)) {
        if (input.kind === 'pointer') await this.releaseLivePreviewPointer(input.gestureId);
        return { ok: false, actual: 'Live browser input requires finite relative coordinates.' };
      }
      const viewport = await this.getViewportMetrics(page);
      const x = Math.min(viewport.width - 1, Math.max(0, Math.round(clampRatio(input.xRatio) * viewport.width)));
      const y = Math.min(viewport.height - 1, Math.max(0, Math.round(clampRatio(input.yRatio) * viewport.height)));
      if (input.kind === 'move') {
        const pointer = this.livePreviewPointer;
        if (pointer && Math.hypot(x - pointer.startX, y - pointer.startY) >= 4) pointer.moved = true;
        if (this.livePreviewPointer && !this.livePreviewPointer.pressed) {
          return { ok: true, actual: 'Live browser pointer is handled by a native control.' };
        }
        await page.mouse.move(x, y);
        if (this.livePreviewPointer) invalidateObservation();
        return { ok: true, actual: `Live browser pointer moved to (${x}, ${y}).` };
      }

      if (input.kind === 'click' || input.kind === 'pointer') {
        const button = input.button === 'right' || input.button === 'middle' ? input.button : 'left';
        const clickCount = Math.min(2, Math.max(1, Math.floor(Number(input.clickCount) || 1)));
        const releasing = input.kind === 'pointer' && input.phase === 'up';
        const pointer = input.kind === 'pointer'
          ? releasing ? this.livePreviewPointer! : (this.livePreviewPointer = {
              button, clickCount, gestureId: input.gestureId, page, pressed: false, startX: x, startY: y, moved: false,
            })
          : undefined;
        if (releasing) {
          this.livePreviewPointer = undefined;
          if (!pointer!.pressed) {
            if (pointer!.download && !pointer!.moved && Math.hypot(x - pointer!.startX, y - pointer!.startY) < 4) {
              this.relayLivePreviewDownload(pointer!.download);
            }
            invalidateObservation();
            return { ok: true, actual: 'Live browser pointer gesture completed.' };
          }
        }
        const liveControl = !releasing && button === 'left' && clickCount === 1
          ? await this.liveNativeControlAt(page, x, y)
          : undefined;
        if (liveControl) {
          invalidateObservation();
          return {
            ok: true,
            actual: `Opened native ${liveControl.kind} control at (${x}, ${y}).`,
            liveControl,
            ...(liveControl.kind === 'select' ? { liveSelect: liveControl } : {}),
          };
        }
        const downloadLink = !releasing && button === 'left' && clickCount === 1
          ? await this.liveDownloadLinkAt(page, x, y)
          : undefined;
        if (downloadLink) {
          if (pointer) {
            pointer.download = downloadLink;
            return { ok: true, actual: 'Live browser download link pressed.' };
          }
          this.relayLivePreviewDownload(downloadLink);
          invalidateObservation();
          return { ok: true, actual: `Relayed download link to the user browser: ${downloadLink.url}` };
        }
        if (button === 'left') this.livePreviewDownloadGestureUntil.set(page, Date.now() + 5_000);
        const popupPromise = button === 'left'
          ? page.waitForEvent('popup', { timeout: 1500 }).catch(() => undefined)
          : Promise.resolve(undefined);
        if (button === 'left') {
          this.livePreviewPopupWatchCounts ||= new WeakMap<Page, number>();
          this.livePreviewPopupWatchCounts.set(page, (this.livePreviewPopupWatchCounts.get(page) || 0) + 1);
          this.livePreviewBackgroundPopupOpeners.add(page);
        }
        const popupSelectionSequence = this.livePreviewExplicitPageSelectionSequence;
        let resolveDialogOpened: (() => void) | undefined;
        const dialogOpened = new Promise<void>((resolve) => { resolveDialogOpened = resolve; });
        const dialogWaiter = (dialogPage: Page) => {
          if (dialogPage === page) resolveDialogOpened?.();
        };
        if (button === 'left') this.liveDialogOpenedWaiters.add(dialogWaiter);
        void popupPromise.then(async (popup) => {
          if (!popup) return;
          this.livePreviewBackgroundPageUntil.set(popup, Date.now() + 2_000);
          const downloadGestureUntil = this.livePreviewDownloadGestureUntil.get(page) || 0;
          if (downloadGestureUntil > Date.now()) {
            this.livePreviewDownloadGestureUntil.set(popup, downloadGestureUntil);
          }
          this.claimPage(popup, { makeActive: false });
          await this.ensurePageGroup(popup);
          if (
            popupSelectionSequence === this.livePreviewExplicitPageSelectionSequence
            && !page.isClosed()
            && this.ownedPages.has(page)
          ) {
            await page.bringToFront().catch(() => undefined);
            this.page = page;
            this.livePreviewExplicitPageSelectionAt = Date.now();
            this.notifyLivePreviewTabsChanged();
          }
          await this.refreshSessionGroupPages({ forceNativeRefresh: true });
        }).catch(() => undefined).finally(() => {
          if (button === 'left') {
            const remaining = Math.max(0, (this.livePreviewPopupWatchCounts.get(page) || 1) - 1);
            this.livePreviewPopupWatchCounts.set(page, remaining);
            if (!remaining) this.livePreviewBackgroundPopupOpeners.delete(page);
          }
        });
        const clickPromise = input.kind === 'click'
          ? page.mouse.click(x, y, { button, clickCount })
          : (async () => {
              await page.mouse.move(x, y);
              if (releasing) await page.mouse.up({ button: pointer!.button, clickCount: pointer!.clickCount });
              else {
                pointer!.pressed = true;
                await page.mouse.down({ button, clickCount });
              }
            })();
        try {
          const outcome = button === 'left'
            ? await Promise.race([
                clickPromise.then(() => 'clicked' as const),
                dialogOpened.then(() => 'dialog' as const),
              ])
            : await clickPromise.then(() => 'clicked' as const);
          if (outcome === 'dialog') void clickPromise.catch(() => undefined);
        } catch (error) {
          if (pointer?.pressed) {
            if (this.livePreviewPointer === pointer) this.livePreviewPointer = undefined;
            await page.mouse.up({ button: pointer.button, clickCount: pointer.clickCount }).catch(() => undefined);
          }
          throw error;
        } finally {
          this.liveDialogOpenedWaiters.delete(dialogWaiter);
        }
        invalidateObservation();
        return { ok: true, actual: input.kind === 'click'
          ? `Live browser clicked (${x}, ${y}).`
          : `Live browser pointer ${input.phase} at (${x}, ${y}).` };
      }

      if (input.kind === 'drag') {
        if (!Number.isFinite(input.toXRatio) || !Number.isFinite(input.toYRatio)) {
          return { ok: false, actual: 'Live browser drag requires finite destination coordinates.' };
        }
        const toX = Math.min(viewport.width - 1, Math.max(0, Math.round(clampRatio(input.toXRatio) * viewport.width)));
        const toY = Math.min(viewport.height - 1, Math.max(0, Math.round(clampRatio(input.toYRatio) * viewport.height)));
        const button = input.button === 'right' || input.button === 'middle' ? input.button : 'left';
        const steps = Math.min(24, Math.max(2, Math.round(Math.hypot(toX - x, toY - y) / 40)));
        await page.mouse.move(x, y);
        await page.mouse.down({ button });
        try {
          await page.mouse.move(toX, toY, { steps });
        } finally {
          await page.mouse.up({ button }).catch(() => undefined);
        }
        invalidateObservation();
        return { ok: true, actual: `Live browser dragged from (${x}, ${y}) to (${toX}, ${toY}).` };
      }

      await page.mouse.move(x, y);
      const deltaX = Math.min(2400, Math.max(-2400, Number(input.deltaX) || 0));
      const deltaY = Math.min(2400, Math.max(-2400, Number(input.deltaY) || 0));
      if (!deltaX && !deltaY) return { ok: true, actual: 'Live browser scroll had no movement.' };
      await page.mouse.wheel(deltaX, deltaY);
      invalidateObservation();
      return { ok: true, actual: `Live browser scrolled by (${deltaX}, ${deltaY}).` };
    }

    if (input.kind === 'select') {
      if (!Number.isFinite(input.xRatio) || !Number.isFinite(input.yRatio)) {
        return { ok: false, actual: 'Live browser select requires finite relative coordinates.' };
      }
      const value = String(input.value || '');
      if (value.length > 10_000) return { ok: false, actual: 'Live browser select value is too long.' };
      const viewport = await this.getViewportMetrics();
      const x = Math.min(viewport.width - 1, Math.max(0, Math.round(clampRatio(input.xRatio) * viewport.width)));
      const y = Math.min(viewport.height - 1, Math.max(0, Math.round(clampRatio(input.yRatio) * viewport.height)));
      const result = await this.applyLiveSelectValue(page, x, y, value);
      if (result.ok) invalidateObservation();
      return result;
    }

    if (input.kind === 'controlValue') {
      if (!Number.isFinite(input.xRatio) || !Number.isFinite(input.yRatio)) {
        return { ok: false, actual: 'Live browser control requires finite relative coordinates.' };
      }
      const value = String(input.value || '');
      if (value.length > 10_000) return { ok: false, actual: 'Live browser control value is too long.' };
      const viewport = await this.getViewportMetrics();
      const x = Math.min(viewport.width - 1, Math.max(0, Math.round(clampRatio(input.xRatio) * viewport.width)));
      const y = Math.min(viewport.height - 1, Math.max(0, Math.round(clampRatio(input.yRatio) * viewport.height)));
      const result = await this.applyLiveControlValue(page, x, y, input.controlKind, value);
      if (result.ok) invalidateObservation();
      return result;
    }

    if (input.kind === 'key') {
      const key = String(input.key || '').trim();
      if (!key || key.length > 80) return { ok: false, actual: 'Live browser key is invalid.' };
      if (/^(Enter|Space)$/i.test(key)) this.livePreviewDownloadGestureUntil.set(page, Date.now() + 5_000);
      await page.keyboard.press(key);
      invalidateObservation();
      return { ok: true, actual: `Live browser pressed ${key}.` };
    }

    if (input.kind === 'clipboard') {
      // Relay the focused page selection, not the server's shared OS clipboard.
      let text = '';
      for (const frame of page.frames()) {
        const selection = await frame.evaluate(() => {
          if (!document.hasFocus()) return '';
          let element = document.activeElement;
          while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
          // The parent document can retain an old selection while an iframe has focus.
          if (element instanceof HTMLIFrameElement || element instanceof HTMLFrameElement) return '';
          if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
            if (element instanceof HTMLInputElement && element.type === 'password') return '';
            return element.value.slice(element.selectionStart ?? 0, element.selectionEnd ?? 0);
          }
          return window.getSelection()?.toString() || '';
        });
        if (selection) { text = selection; break; }
      }
      if (text.length > 1_000_000) return { ok: false, actual: '选中内容过长，请分段复制。' };
      if (text) await page.keyboard.press(input.action === 'cut' ? 'ControlOrMeta+x' : 'ControlOrMeta+c');
      if (input.action === 'cut') invalidateObservation();
      return { ok: true, actual: 'Clipboard selection read.', data: { clipboardText: text } };
    }

    if (input.kind === 'text') {
      const text = String(input.text || '');
      if (!text || text.length > 10_000) return { ok: false, actual: 'Live browser text is empty or too long.' };
      await page.keyboard.insertText(text);
      invalidateObservation();
      return { ok: true, actual: `Live browser inserted ${text.length} character(s).` };
    }

    return { ok: false, actual: 'Live browser input kind is unsupported.' };
    } catch (error) {
      if (input.kind === 'pointer' || (input.kind === 'move' && input.gestureId)) {
        await this.releaseLivePreviewPointer(input.gestureId).catch(() => undefined);
      }
      throw error;
    }
    });
  }

  private async closeOwnedPages() {
    const pages = this.sessionPages();
    await Promise.all(pages.map((page) => page.close().catch(() => undefined)));
    this.ownedPages.clear();
    this.page = undefined;
  }

  private async clearElectronEmbeddedSessionData() {
    const pages = this.sessionPages();
    const origins = new Set(this.visitedOrigins);
    for (const value of pages.flatMap((page) => page.frames().map((frame) => frame.url()))) {
      try {
        const url = new URL(value);
        if (/^https?:$/.test(url.protocol)) origins.add(url.origin);
      } catch {
        // Ignore blank, data, and transient frame URLs.
      }
    }
    for (const worker of this.context?.serviceWorkers() || []) {
      try {
        const url = new URL(worker.url());
        if (/^https?:$/.test(url.protocol)) origins.add(url.origin);
      } catch {
        // Ignore workers without a web origin.
      }
    }
    const storageState = await this.context?.storageState().catch(() => undefined);
    for (const item of storageState?.origins || []) {
      try {
        const url = new URL(item.origin);
        if (/^https?:$/.test(url.protocol)) origins.add(url.origin);
      } catch {
        // Ignore malformed persisted origins.
      }
    }
    await this.context?.clearCookies().catch(() => undefined);
    await this.context?.clearPermissions().catch(() => undefined);
    await Promise.all(pages.map(async (page) => {
      const client = await page.context().newCDPSession(page).catch(() => undefined);
      if (!client) return;
      try {
        for (const origin of origins) {
          await client.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' }).catch(() => undefined);
        }
        await client.send('Network.clearBrowserCache').catch(() => undefined);
      } finally {
        await client.detach().catch(() => undefined);
      }
    }));
  }

  // 绑定 console 和网络失败监听，只记录会影响测试判断的关键异常。
  // Keep a no-op target for console listeners installed by an older dev-server
  // module before page-console collection was removed. Those listeners can
  // outlive a hot reload while the controlled browser session stays open.
  private attachLivePreviewDownloadListener(page: Page) {
    this.livePreviewDownloadListeners ||= new Map<Page, (download: PlaywrightDownload) => void>();
    if (this.livePreviewDownloadListeners.has(page)) return;
    const listener = (download: PlaywrightDownload) => {
      void this.captureLivePreviewDownload(page, download);
    };
    this.livePreviewDownloadListeners.set(page, listener);
    page.on('download', listener);
  }

  private attachPageListeners(page: Page) {
    // This listener is versioned separately from the long-lived page listener set
    // so an existing controlled page also gains download relay after a dev reload.
    this.attachLivePreviewDownloadListener(page);
    this.pageListenerDisposers ||= new Map<Page, () => void>();
    if (this.attachedPages.has(page)) return;
    this.attachedPages.add(page);
    this.navigationSequenceByPage.set(page, this.navigationSequenceByPage.get(page) || 0);
    for (const frame of page.frames()) this.rememberVisitedOrigin(frame.url());
    page.setDefaultTimeout(8000);
    const onFrameNavigated = (frame: Frame) => {
      this.browserRuntimeRevisionByFrame.set(frame, (this.browserRuntimeRevisionByFrame.get(frame) || 0) + 1);
      this.rememberVisitedOrigin(frame.url());
      if (frame !== page.mainFrame()) return;
      this.domChangeErrorFingerprintsByPage.set(page, new Set());
      this.navigationSequenceByPage.set(page, (this.navigationSequenceByPage.get(page) || 0) + 1);
      this.notifyLivePreviewTabsChanged();
    };
    const onDomContentLoaded = () => {
      const frame = page.mainFrame();
      this.browserRuntimeRevisionByFrame.set(frame, (this.browserRuntimeRevisionByFrame.get(frame) || 0) + 1);
    };
    const onCrash = () => {
      // A crashed Playwright Page still reports isClosed() === false.
      this.navigationSequenceByPage.set(page, (this.navigationSequenceByPage.get(page) || 0) + 1);
      this.browserRuntimeRevisionByFrame.set(page.mainFrame(), (this.browserRuntimeRevisionByFrame.get(page.mainFrame()) || 0) + 1);
      this.stateReader?.clear();
      if (this.page === page) {
        this.browserViewportEvidence = undefined;
        this.latestBrowserObservation = { status: 'unavailable', actionable: false,
          error: 'Page crashed. Open a new tab or explicitly navigate before reading fresh state; the previous action outcome is unknown.' };
      }
    };
    const onConsole = (message: ConsoleMessage) => {
      const text = message.text();
      if (message.type() === 'error' && !shouldIgnoreConsoleError(text)) {
        this.recordDomChangeError(page, 'console', text);
      }
    };
    const onPageError = (error: Error) => {
      const text = unknownErrorMessage(error);
      this.recordDomChangeError(page, 'page', text);
    };
    const onDialog = (dialog: Dialog) => {
      if (this.livePreviewNativeListeners.size > 0) {
        const dialogId = randomUUID();
        const rawDialogType = dialog.type();
        const dialogType: BrowserLiveDialog['dialogType'] = rawDialogType === 'beforeunload'
          || rawDialogType === 'confirm'
          || rawDialogType === 'prompt'
          ? rawDialogType
          : 'alert';
        const descriptor: BrowserLiveDialog = {
          defaultValue: dialog.defaultValue(),
          dialogType,
          id: dialogId,
          message: dialog.message(),
        };
        this.pendingLiveDialogs.set(dialogId, { descriptor, dialog, page });
        this.notifyLivePreviewNative({ dialog: descriptor, kind: 'dialogOpened' });
        for (const waiter of this.liveDialogOpenedWaiters) waiter(page);
        return;
      }
      // Playwright's automatic close path leaves a rejected promise behind when
      // another CDP client has already handled this browser dialog. Handling it
      // explicitly keeps that normal CDP race out of Next's unhandledRejection.
      void dialog.dismiss().catch((error) => {
        if (isAlreadyHandledJavaScriptDialogError(error)) return;
        const message = `Could not dismiss JavaScript dialog: ${unknownErrorMessage(error)}`;
        this.recordDomChangeError(page, 'dialog', message);
      });
    };
    this.networkDiagnostics.attach(page);
    page.on('framenavigated', onFrameNavigated);
    page.on('domcontentloaded', onDomContentLoaded);
    page.on('crash', onCrash);
    page.on('console', onConsole);
    page.on('pageerror', onPageError);
    page.on('dialog', onDialog);
    this.pageListenerDisposers.set(page, () => {
      page.off('framenavigated', onFrameNavigated);
      page.off('domcontentloaded', onDomContentLoaded);
      page.off('crash', onCrash);
      page.off('console', onConsole);
      page.off('pageerror', onPageError);
      page.off('dialog', onDialog);
      this.attachedPages.delete(page);
    });
  }

  private detachPageListeners(page: Page) {
    pageAccessPolicyReaders.delete(page);
    const pendingGuard = navigationResponseGuards.get(page);
    if (pendingGuard) void pendingGuard.then(() => navigationResponseGuardDisposers.get(page)?.()).catch(() => undefined);
    this.networkDiagnostics.detach(page);
    this.pageListenerDisposers ||= new Map<Page, () => void>();
    this.livePreviewDownloadListeners ||= new Map<Page, (download: PlaywrightDownload) => void>();
    this.pageListenerDisposers.get(page)?.();
    this.pageListenerDisposers.delete(page);
    const downloadListener = this.livePreviewDownloadListeners.get(page);
    if (downloadListener) page.off('download', downloadListener);
    this.livePreviewDownloadListeners.delete(page);
    const closeListener = this.pageOwnershipCloseListeners.get(page);
    if (closeListener) page.off('close', closeListener);
    this.pageOwnershipCloseListeners.delete(page);
  }

  private async captureLivePreviewDownload(page: Page, download: PlaywrightDownload) {
    const receiver = this.browserDownloads();
    if (receiver) { receiver.capture(download); return; }
    if (!this.livePreviewNativeListeners.size) return;
    let gesturePage = page;
    let gestureUntil = this.livePreviewDownloadGestureUntil.get(page) || 0;
    if (gestureUntil <= Date.now()) {
      const opener = await page.opener().catch(() => null);
      if (opener) {
        gesturePage = opener;
        gestureUntil = this.livePreviewDownloadGestureUntil.get(opener) || 0;
      }
    }
    if (gestureUntil <= Date.now()) return;
    this.livePreviewDownloadGestureUntil.delete(gesturePage);

    const id = randomUUID();
    const rawFileName = download.suggestedFilename() || `download-${Date.now()}.bin`;
    const fileName = path.basename(rawFileName.replace(/[\\/]+/g, '_'))
      .replace(/[\u0000-\u001f<>:"|?*]+/g, '_')
      .replace(/^\.+/, '')
      .trim()
      .slice(0, 180) || `download-${Date.now()}.bin`;
    const descriptor: BrowserLiveDownload = { fileName, id };
    this.notifyLivePreviewNative({ download: descriptor, kind: 'downloadStarted' });
    const url = download.url().trim();
    const protocol = (() => {
      try {
        return new URL(url).protocol;
      } catch {
        return '';
      }
    })();

    // The controlled browser runs on the WebPilot host. Letting it complete a
    // download strands the file there and can also block the live page. Cancel
    // that transfer immediately and let the user's browser request the same URL.
    void download.cancel().catch(() => undefined);
    if (protocol !== 'http:' && protocol !== 'https:') {
      this.notifyLivePreviewNative({
        download: { ...descriptor, error: 'This temporary download URL cannot be transferred to your browser.' },
        kind: 'downloadFailed',
      });
      return;
    }
    this.notifyLivePreviewNative({
      download: { ...descriptor, url },
      kind: 'downloadReady',
    });
  }

  private rememberVisitedOrigin(value: string) {
    try {
      const url = new URL(value);
      if (/^https?:$/.test(url.protocol)) this.visitedOrigins.add(url.origin);
    } catch {
      // Blank and transient URLs do not own persistent web storage.
    }
  }

  private recordDomChangeError(page: Page, source: 'console' | 'page' | 'dialog' | 'network', message: string) {
    const normalized = String(message || '').trim();
    if (!normalized) return;
    const entry = `[${source}] ${normalized}`;
    const fingerprints = this.domChangeErrorFingerprintsByPage.get(page) || new Set<string>();
    if (fingerprints.has(entry)) return;
    if (fingerprints.size >= 500) fingerprints.clear();
    fingerprints.add(entry);
    this.domChangeErrorFingerprintsByPage.set(page, fingerprints);
    this.domChangeErrors.push(entry);
    if (this.domChangeErrors.length > 100) this.domChangeErrors.splice(0, this.domChangeErrors.length - 100);
  }








  // 获取当前可用页面；如果活动页关闭，会从浏览器上下文中寻找替代页面。
  private get activePage() {
    if (!this.page || this.page.isClosed()) {
      const replacement = this.sessionPages()[0];
      if (!replacement) throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, this.page
        ? 'Active browser page has been closed and no replacement page is available.'
        : 'Browser session has not started');
      this.page = replacement;
      this.notifyLivePreviewTabsChanged();
      this.attachPageListeners(replacement);
    }
    return this.page;
  }

  // 打开目标页面先等待导航提交，再在有限的 DOM 静默窗口后生成新快照。
  async open(url: string, options: { abortSignal?: AbortSignal; timeoutMs?: number } = {}): Promise<BrowserActionResult> {
    return this.withSessionOperation(async (signal) => {
      this.stateReader?.clear();
      options = { ...options, abortSignal: signal };

    const previousGeneration = this.snapshotGeneration;
    const page = this.activePage;
    const beforeUrl = page.url();
    const timeoutMs = options.timeoutMs ?? boundedPositiveIntegerEnv(
      'BROWSER_NAVIGATION_TIMEOUT_MS',
      30_000,
      1_000,
      5 * 60_000,
      this.runtimeEnvironment(),
    );
    options.abortSignal?.throwIfAborted();
    let navigationNote = '';
    try {
      await raceWithAbort(page.goto(url, { waitUntil: 'commit', timeout: timeoutMs }), options.abortSignal);
    } catch (error) {
      options.abortSignal?.throwIfAborted();
      const currentUrl = page.url();
      const unchanged = currentUrl === beforeUrl && currentUrl !== url;
      if (!currentUrl || isBlankBrowserUrlLike(currentUrl) || unchanged) {
        return {
          ok: false,
          actual: `Open page failed before navigation committed: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      navigationNote = ` Navigation reported an error before commit; continuing from current URL: ${currentUrl}.`;
    }
    await this.ensurePageGroup(this.activePage);
    return this.completeActionWithDomChanges(
      `Opened page: ${url}${navigationNote}`,
      previousGeneration,
      { postNavigation: true },
    );

    }, options.abortSignal);
  }

  async readBrowserState(options: BrowserStateReadOptions = {}): Promise<BrowserActionResult> {
    return this.withSessionOperation(async (signal) => {
      const reader = this.stateReader ||= new BrowserStateReader({
        page: () => this.activePage,
        revision: (page) => this.navigationSequenceByPage.get(page) || 0,
        framePath: (frame) => this.getFramePath(frame) || 'main',
        observation: () => this.readPageObservation(),
        tabs: () => this.getTabsSnapshot(),
      });
      return reader.read({ ...options, abortSignal: signal });
    }, options.abortSignal);
  }

  async dismissBrowserSurface(input: {
    abortSignal?: AbortSignal;
    dismissToSurfaceId?: string;
  }): Promise<BrowserActionResult> {
    return this.withSessionOperation(async (signal) => {
      const before = await this.readPageObservation().catch(() => undefined);
      const observedOverlays = before?.surfaces.filter((surface) => surface.likelyOverlay) || [];
      const observedSurface = before?.activeSurface
        || (observedOverlays.length === 1 ? observedOverlays[0] : undefined);
      if (!before || !observedSurface) {
        const ambiguous = observedOverlays.length > 1;
        return {
          ok: Boolean(before) && !ambiguous && !input.dismissToSurfaceId,
          ...(!before || ambiguous || input.dismissToSurfaceId ? { failureCategory: ERROR_CODES.SURFACE_DISMISSAL_UNCONFIRMED } : {}),
          summary: !before ? 'Surface state is unavailable; no dismissal input was sent.'
            : ambiguous ? 'Visible overlays are ambiguous; no dismissal input was sent.'
              : 'No active surface was observed; no dismissal input was sent.',
          data: { method: 'none', before, after: before, closureConfirmed: false,
            actionOutcome: 'skipped', outcome: !before ? 'observation-unavailable'
              : ambiguous ? 'ambiguous-surface' : 'no-active-surface' },
        };
      }
      if (!input.dismissToSurfaceId) return this.dismissObservedSurface(before, observedSurface, signal);

      const targetId = input.dismissToSurfaceId;
      const closedSurfaces: Array<{ id: string; method: string }> = [];
      const targetIndex = before.surfaceStack.findIndex(surface => surface.id === targetId);
      let current = before;
      const stop = (outcome: string, summary: string, failedStep?: unknown): BrowserActionResult => ({
        ok: false, failureCategory: ERROR_CODES.SURFACE_DISMISSAL_UNCONFIRMED, summary,
        data: { targetSurfaceId: targetId, activeSurfaceId: current.activeSurface?.id, closedSurfaces,
          closureConfirmed: false, outcome, ...(failedStep ? { failedStep } : {}) },
      });
      if (targetIndex < 0) return stop('target-not-in-stack', 'The requested surface is not in the current active surface stack. No input was sent.');

      for (const expected of before.surfaceStack.slice(targetIndex + 1).reverse()) {
        const active = current.activeSurface;
        if (active?.id !== expected.id) return stop('surface-changed', 'A different surface became active. Inspect the current state.');
        if (active.modal || !['popover', 'menu', 'listbox'].includes(active.kind)) {
          return stop('unsafe-surface', 'The active surface is a dialog or an unclassified popup. Inspect it before dismissing it.');
        }
        const result = await this.dismissObservedSurface(current, active, signal);
        const step = result.data as { after?: BrowserPageObservation; method: string; outcome: string; error?: string; urlChanged?: boolean; inputAttempted?: boolean };
        if (step.after) current = step.after;
        if (!result.ok) return stop(step.outcome, result.summary || 'The active surface could not be dismissed.', {
          surfaceId: active.id, method: step.method, inputAttempted: step.inputAttempted, urlChanged: step.urlChanged, error: step.error,
        });
        closedSurfaces.push({ id: active.id, method: step.method });
      }
      if (current.activeSurface?.id !== targetId) return stop('target-not-active', 'The requested surface is still not active. Inspect the current state.');
      return { ok: true, summary: 'The requested surface is active and its descendant popups are closed.',
        data: { targetSurfaceId: targetId, activeSurfaceId: targetId, closedSurfaces, closureConfirmed: true,
          outcome: closedSurfaces.length ? 'verified-closed' : 'already-active' } };
    }, input.abortSignal);
  }

  private async dismissObservedSurface(before: BrowserPageObservation, observedSurface: NonNullable<BrowserPageObservation['activeSurface']>, signal: AbortSignal): Promise<BrowserActionResult> {
      signal.throwIfAborted();
      const page = this.activePage;
      const surfaceId = observedSurface.id;
      let method: 'close-control-click' | 'corner-click' = 'corner-click';
      let point = { x: 0, y: 0 };
      let inputAttempted = false;
      this.stateReader?.clear();
      this.browserViewportEvidence = undefined;
      this.latestBrowserObservation = { status: 'unavailable', error: 'A surface dismissal was requested; read fresh state.' };
      try {
        const frame = observedSurface.framePath ? this.frameFromPath(observedSurface.framePath) : page.mainFrame();
        if (!frame) throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'The observed surface frame is unavailable.');
        await this.ensureBrowserPageRuntime(frame);
        for (let ownerFrame = frame; ownerFrame.parentFrame();) {
          const parentFrame = ownerFrame.parentFrame()!;
          await this.ensureBrowserPageRuntime(parentFrame);
          const owner = await ownerFrame.frameElement();
          try {
            const disabled = await owner.evaluate((element) => !(element instanceof Element)
              || (window as WindowWithAiDomRuntime).__aiDomRuntime!.isDisabledElement(element));
            if (disabled) throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'The observed surface belongs to a disabled frame.');
          } finally { await owner.dispose(); }
          ownerFrame = parentFrame;
        }
        if (!observedSurface.selector) throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'The observed surface has no live selector.');
        const scope = frame.locator(observedSurface.selector);
        if (await scope.count() !== 1) throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'The observed surface selector is no longer unique.');
        const scopeBox = await scope.evaluate((element) => {
          const rect = element.getBoundingClientRect();
          return { left: rect.left, right: rect.right, top: rect.top, width: rect.width, height: rect.height };
        });
        const handles = await scope.locator(
          'button, [role="button"], input[type="button"], input[type="submit"], [aria-label*="close" i], [title*="close" i], '
          + '[aria-label*="关闭"], [title*="关闭"], [class*="close" i], [class*="dismiss" i]',
        ).filter({ visible: true }).elementHandles();
        try {
          const candidates: Array<{ handle: typeof handles[number]; score: number }> = [];
          for (const handle of handles.slice(0, 128)) {
            const score = await handle.evaluate((element, box) => {
              if (!(element instanceof Element) || ['svg', 'use'].includes(element.localName)) return 0;
              const names = [
                element.getAttribute('aria-label'), element.getAttribute('title'),
                element instanceof HTMLInputElement ? element.value : undefined, element.textContent,
              ].map((value) => String(value || '').replace(/[\uE000-\uF8FF]/g, '').replace(/\s+/g, ' ').trim()).filter(Boolean);
              const closeName = /^(?:关闭(?:(?:当前|此|该)?(?:对话框|弹窗|窗口|面板|菜单|提示框))?|(?:close|dismiss)(?: (?:this )?(?:dialog|modal|window|popup|popover|panel|menu|tooltip))?)$/i;
              const cancelName = /^(?:取消|cancel)$/i;
              const glyphName = /^[×✕✖x]$/i;
              const close = names.some(name => closeName.test(name));
              const cancel = names.some(name => cancelName.test(name));
              // Conflicting visible/accessibility names are not a clear dismiss control.
              if (names.some(name => !closeName.test(name) && !cancelName.test(name) && !glyphName.test(name))) return 0;
              const rect = element.getBoundingClientRect();
              const small = rect.width <= Math.min(200, box.width / 2) && rect.height <= 64;
              const topBand = Math.min(96, box.height / 2, Math.max(64, box.height / 4));
              const atTop = small && rect.top >= box.top - 2 && rect.top + rect.height / 2 <= box.top + topBand;
              const atCorner = atTop && (rect.left + rect.width / 2 <= box.left + Math.min(96, box.width / 4)
                || rect.left + rect.width / 2 >= box.right - Math.min(96, box.width / 4));
              const closeClass = /(?:^|[-_\s])(?:close|dismiss)(?:[-_\s]|(?:icon|button|btn)$)/i.test(element.getAttribute('class') || '');
              const closeIcon = atTop && closeClass
                && (names.length === 0 || names.every(name => closeName.test(name) || glyphName.test(name)));
              const explicitUiClose = names.some(name => closeName.test(name)
                && !/^(?:关闭|close|dismiss)$/i.test(name));
              const dialogSubmit = element instanceof HTMLButtonElement && element.type === 'submit'
                && (element.formMethod === 'dialog' || !element.hasAttribute('formmethod') && element.form?.method === 'dialog');
              // A footer's bare "Close" can confirm a business operation.
              // Prefer structural close controls and do not infer that action's meaning.
              const score = closeIcon ? 6 : close && atCorner ? 5 : cancel ? 4
                : explicitUiClose || close && dialogSubmit ? 3 : 0;
              const runtime = (window as WindowWithAiDomRuntime).__aiDomRuntime;
              return score && runtime?.actionability(element, { action: 'click' }).ok ? score : 0;
            }, scopeBox).catch(() => 0);
            if (score) candidates.push({ handle, score });
          }
          candidates.sort((left, right) => right.score - left.score);
          const selected = candidates[0] && (candidates.length === 1 || candidates[0].score > candidates[1].score)
            ? candidates[0].handle : undefined;
          if (selected) {
            const actionable = await selected.evaluate((element) => {
              if (!(element instanceof Element)) return { ok: false, reason: 'The observed close control is not a live element.' };
              return (window as WindowWithAiDomRuntime).__aiDomRuntime!.actionability(element, { action: 'click' });
            });
            if (!actionable.ok) throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, actionable.reason);
            const rect = await selected.boundingBox();
            if (!rect) throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'The observed close control has no current bounding box.');
            point = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
            method = 'close-control-click';
            inputAttempted = true;
            await raceWithAbort(selected.click({ timeout: 5_000 }), signal);
          } else {
            if (frame !== page.mainFrame()) {
              throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'No clear frame-local close control was observed; a main-page corner cannot dismiss this frame safely.');
            }
            const background = await page.evaluate(({ x, y }) => {
              let hit = document.elementFromPoint(x, y);
              for (let depth = 0; hit?.shadowRoot && depth < 32; depth += 1) {
                const inner = hit.shadowRoot.elementFromPoint(x, y);
                if (!inner || inner === hit) break;
                hit = inner;
              }
              if (!hit) return { safe: false, reason: 'The background dismissal point is not readable.' };
              let current: Element | null = hit;
              for (let depth = 0; current && depth < 64; depth += 1) {
                const role = (current.getAttribute('role') || '').toLowerCase();
                const interactive = current.matches('button,input,select,textarea,a[href],summary,iframe,object,embed,canvas,video[controls],audio[controls]')
                  || ['button', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'tab',
                    'checkbox', 'radio', 'switch', 'textbox', 'combobox', 'slider', 'spinbutton', 'treeitem'].includes(role)
                  || current instanceof HTMLElement && (current.tabIndex >= 0 || current.isContentEditable)
                  || window.getComputedStyle(current).cursor === 'pointer';
                if (interactive) return { safe: false, reason: 'The background dismissal point overlaps an interactive control.' };
                const root = current.getRootNode();
                current = current.parentElement || (root instanceof ShadowRoot ? root.host : null);
              }
              return { safe: true, reason: '' };
            }, point);
            if (!background.safe) throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, background.reason);
            inputAttempted = true;
            await raceWithAbort(page.mouse.click(point.x, point.y), signal);
          }
        } finally {
          await Promise.allSettled(handles.map((handle) => handle.dispose()));
        }
      } catch (error) {
        const after = await this.readPageObservation().catch(() => undefined);
        return { ok: false, failureCategory: ERROR_CODES.SURFACE_DISMISSAL_UNCERTAIN,
          summary: 'The dismissal could not be completed; inspect current state before another action.',
          data: { error: unknownErrorMessage(error), method, before, after, point, inputAttempted,
            closureConfirmed: false, outcome: inputAttempted ? 'unknown' : 'not-started' } };
      }
      let after = await this.readPageObservation().catch(() => undefined);
      if (!after) return { ok: false, failureCategory: ERROR_CODES.SURFACE_DISMISSAL_UNCONFIRMED,
        summary: 'Dismissal input was sent, but the resulting surface state could not be read.',
        data: { method, before, point, inputAttempted, closureConfirmed: false, outcome: 'observation-unavailable' } };
      const hasSurface = (state: BrowserPageObservation, id: string) => state.activeSurface?.id === id
        || state.surfaceStack.some(surface => surface.id === id)
        || state.surfaces.some(surface => surface.id === id);
      const deadline = Date.now() + 900;
      while (Date.now() < deadline && hasSurface(after, surfaceId)) {
        await raceWithAbort(new Promise<void>((resolve) => setTimeout(resolve, 60)), signal);
        const refreshed = await this.readPageObservation().catch(() => undefined);
        if (!refreshed) break;
        after = refreshed;
      }
      const closed = !hasSurface(after, surfaceId);
      const replacementPopup = Boolean(after.activeSurface?.likelyOverlay
        && after.activeSurface.id !== surfaceId
        && !hasSurface(before, after.activeSurface.id));
      const navigated = after.url !== before.url;
      const lostParentSurfaceIds = before.surfaceStack
        .filter((candidate) => candidate.id !== surfaceId && !hasSurface(after, candidate.id))
        .map((candidate) => candidate.id);
      const verified = closed && !replacementPopup && !navigated && lostParentSurfaceIds.length === 0;
      return {
        ok: verified,
        ...(!verified ? { failureCategory: ERROR_CODES.SURFACE_DISMISSAL_UNCONFIRMED } : {}),
        summary: verified ? 'The observed surface closed and its parent surfaces remain open.'
          : navigated ? 'Dismissal changed the page URL; inspect before continuing.'
            : replacementPopup ? 'Another popup is active after dismissal; inspect before continuing.'
              : closed ? 'The surface closed, but a parent surface also disappeared; inspect before continuing.'
                : 'Dismissal input completed, but the observed surface remains open.',
        data: { method, before, after, lostParentSurfaceIds, point, inputAttempted,
          closureConfirmed: verified, observedSurfaceId: surfaceId, urlChanged: navigated,
          outcome: verified ? 'verified-closed' : navigated ? 'navigation-side-effect' : replacementPopup ? 'popup-replaced'
            : closed ? 'side-effect' : 'verified-open' },
      };
  }

  async readStructuredPageText() {
    return (await this.readDomObservation({ includeInteractiveCandidates: false })).structuredText;
  }

  /** Read-only link inventory across the current page and its frames. */

  private async readDomObservation(options: {
    includeInteractiveCandidates: boolean;
    maxChars?: number;
    timings?: Record<string, number>;
  }) {
    const fallbackMaxChars = numericLimitFromEnv('DOM_STRUCTURED_TEXT_MAX_CHARS', numericLimitFromEnv('DOM_PAGE_TEXT_READ_MAX_CHARS', 200000, this.runtimeEnvironment()), this.runtimeEnvironment());
    const maxChars = options.maxChars ?? fallbackMaxChars;
    const frameLimit = numericLimitFromEnv('DOM_STRUCTURED_TEXT_FRAME_LIMIT', numericLimitFromEnv('DOM_CUA_FRAME_LIMIT', Number.MAX_SAFE_INTEGER, this.runtimeEnvironment()), this.runtimeEnvironment());
    const mainFrame = this.activePage.mainFrame();
    const frames = [mainFrame, ...this.activePage.frames().filter((frame) => frame !== mainFrame).slice(0, frameLimit)];
    const parts: string[] = [];
    let chars = 0;
    const mainCandidates: PageInteractiveCandidate[] = [];
    const frameCandidates: InteractiveCandidate[] = [];
    const viewport = options.includeInteractiveCandidates
      ? await timedBrowserStep(options.timings, 'getViewportForFrameCandidatesMs', () => this.getViewportMetrics().catch(() => ({ width: 0, height: 0, devicePixelRatio: 1 })))
      : undefined;

    const append = (label: string, text: string) => {
      const trimmed = text.trim();
      if (!trimmed || chars >= maxChars) return;
      const block = label ? `${label}\n${trimmed}` : trimmed;
      const remaining = maxChars - chars;
      const chunk = block.length > remaining ? block.slice(0, remaining) : block;
      if (!chunk) return;
      parts.push(chunk);
      chars += chunk.length + 2;
    };

    for (const frame of frames) {
      if (chars >= maxChars && !options.includeInteractiveCandidates) break;
      const framePath = frame === mainFrame ? undefined : this.getFramePath(frame);
      if (frame !== mainFrame && framePath === undefined) continue;
      const frameBox = framePath && options.includeInteractiveCandidates
        ? await timedBrowserStep(options.timings, 'getFrameBoxMs', () => frame.frameElement().then((handle) => handle.boundingBox()).catch(() => undefined))
        : undefined;
      if (framePath && options.includeInteractiveCandidates && (!frameBox || frameBox.width <= 2 || frameBox.height <= 2)) continue;
      const observation = await timedBrowserStep(
        options.timings,
        framePath ? 'readFrameDomObservationMs' : 'readMainDomObservationMs',
        async () => {
          await this.ensureBrowserPageRuntime(frame);
          return frame.evaluate(collectAiDomObservation, {
            includeInteractiveCandidates: options.includeInteractiveCandidates,
            requirePointerEvents: true,
            structuredTextMaxChars: Math.max(0, maxChars - chars),
          }).catch(() => ({ structuredText: '', interactiveCandidates: [] as PageInteractiveCandidate[], links: [] as Array<{ url: string; title: string }> }));
        },
      );
      const label = framePath ? `[iframe ${framePath}${frame.url() ? ` ${frame.url()}` : ''}]` : '';
      append(label, observation.structuredText);
      if (!options.includeInteractiveCandidates || !observation.interactiveCandidates.length) continue;
      if (!framePath) {
        mainCandidates.push(...observation.interactiveCandidates);
        continue;
      }
      if (!frameBox || !viewport) continue;
      for (const candidate of observation.interactiveCandidates) {
        const rect = {
          x: Math.round(frameBox.x + candidate.rect.x),
          y: Math.round(frameBox.y + candidate.rect.y),
          width: candidate.rect.width,
          height: candidate.rect.height,
        };
        const center = {
          x: Math.round(frameBox.x + candidate.center.x),
          y: Math.round(frameBox.y + candidate.center.y),
        };
        if (center.x < 0 || center.y < 0 || center.x >= viewport.width || center.y >= viewport.height) continue;
        frameCandidates.push({
          ...candidate,
          id: '',
          rect,
          center,
          framePath,
          frameUrl: frame.url() || undefined,
        });
      }
    }

    return {
      structuredText: parts.join('\n\n'),
      interactiveCandidates: options.includeInteractiveCandidates
        ? this.finalizeInteractiveCandidates(mainCandidates, frameCandidates)
        : [] as InteractiveCandidate[],
    };
  }

  // 汇总当前页面上下文，包括 URL、标题、焦点、候选元素、DOM 树和人工验证状态。
  async getPageContext(options: {
    domScope?: 'visible' | 'full';
    includeDomTree?: boolean;
    includeText?: boolean;
    includeManualVerification?: boolean;
    includeInteractiveCandidates?: boolean;
    textMaxChars?: number;
    useCachedInteractiveCandidates?: boolean;
  } = {}) {
    const includeText = options.includeText !== false || options.includeManualVerification !== false;
    const includeInteractiveCandidates = options.includeInteractiveCandidates ?? true;
    const useCachedInteractiveCandidates = Boolean(options.useCachedInteractiveCandidates && !options.includeDomTree);
    const timings: Record<string, number> = {};
    const canUseCombinedDomObservation = includeText
      && includeInteractiveCandidates
      && !useCachedInteractiveCandidates
      && !options.includeDomTree;
    const domObservationPromise = canUseCombinedDomObservation
      ? timedBrowserStep(timings, 'readDomObservationMs', () => this.readDomObservation({
          includeInteractiveCandidates: true,
          maxChars: numericLimitFromEnv('DOM_STRUCTURED_TEXT_MAX_CHARS', numericLimitFromEnv('DOM_PAGE_TEXT_READ_MAX_CHARS', 200000, this.runtimeEnvironment()), this.runtimeEnvironment()),
          timings,
        }))
      : undefined;
    const [title, domObservation, structuredTextFallback, viewportMetrics, focusedElement, domTreeResult, interactiveCandidatesFallback, scrollableAreas, pageScrollState] = await Promise.all([
      timedBrowserStep(timings, 'readTitleMs', () => this.activePage.title().catch(() => '').then((value) => this.stripTabTitlePrefix(value))),
      domObservationPromise || Promise.resolve(undefined),
      !domObservationPromise && includeText
        ? timedBrowserStep(timings, 'readStructuredPageTextMs', () => this.readStructuredPageText())
        : Promise.resolve(''),
      timedBrowserStep(timings, 'getViewportMetricsMs', () => this.getViewportMetrics()),
      timedBrowserStep(timings, 'getFocusedElementMs', () => this.getFocusedElement()),
      options.includeDomTree
        ? timedBrowserStep(timings, 'readSimplifiedDomTreeMs', () => this.readSimplifiedDomTree({ scope: options.domScope || 'visible', timings }).catch((error) => {
            const tree = `Unable to read DOM tree: ${error instanceof Error ? error.message : String(error)}`;
            return { tree, observation: this.emptySimplifiedDomObservation(tree) };
          }))
        : Promise.resolve(undefined),
      domObservationPromise || !includeInteractiveCandidates
        ? Promise.resolve([] as InteractiveCandidate[])
        : useCachedInteractiveCandidates && this.lastInteractiveCandidates.length
            ? Promise.resolve(this.lastInteractiveCandidates)
            : timedBrowserStep(timings, 'refreshInteractiveCandidatesMs', () => this.refreshInteractiveCandidates().catch(() => this.lastInteractiveCandidates)),
      timedBrowserStep(timings, 'refreshScrollableAreasMs', () => this.refreshScrollableAreas().catch(() => this.lastScrollableAreas)),
      timedBrowserStep(timings, 'getPageScrollStateMs', () => this.getPageScrollState().catch(() => undefined)),
    ]);
    const structuredText = domObservation?.structuredText ?? structuredTextFallback;
    const interactiveCandidates = domObservation?.interactiveCandidates ?? interactiveCandidatesFallback;
    const text = structuredText;

    const manualVerification = options.includeManualVerification === false
      ? { detected: false }
      : await this.detectManualVerificationContext(title, this.activePage.url(), text);

    return {
      url: this.activePage.url(),
      title,
      text: typeof options.textMaxChars === 'number'
        ? options.textMaxChars > 0 ? text.slice(0, options.textMaxChars) : text
        : text.slice(0, 2400),
      textLength: text.length,
      structuredText,
      structuredTextLength: structuredText.length,
      viewport: { width: viewportMetrics.width, height: viewportMetrics.height },
      viewportMetrics,
      tabs: this.getTabsSnapshot(),
      focusedElement,
      domTree: domTreeResult?.tree,
      domObservation: domTreeResult?.observation,
      interactiveCandidates,
      scrollableAreas,
      pageScrollState,
      manualVerification,
      isManualVerification: manualVerification.detected && !manualVerification.captchaAppearsFilled,
      timings,
    };
  }

  // 结合页面文本和输入框扫描，判断是否需要人工处理验证码或安全校验。
  private async detectManualVerificationContext(title: string, url: string, text: string): Promise<ManualVerificationDetails> {
    const base = this.detectManualVerificationDetails(title, url, text);
    const captchaFields = await this.scanCaptchaInputFields();
    const captchaAppearsFilled = captchaFields.some((field) => field.filled);
    return { ...base, captchaFields, captchaAppearsFilled };
  }

  // 扫描可见的验证码/OTP 输入框，并判断用户是否已经填入内容。
  private async scanCaptchaInputFields() {
    return this.activePage.evaluate(() => {
      function isVisible(element: Element) {
        const style = window.getComputedStyle(element);
        if (!style || style.display === 'none' || style.visibility === 'hidden') return false;
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      }

      function isCaptchaLikeInput(element: Element) {
        if (element.tagName.toLowerCase() !== 'input' && element.tagName.toLowerCase() !== 'textarea') return false;
        const input = element as HTMLInputElement;
        const hint = [
          input.placeholder,
          input.name,
          input.id,
          input.getAttribute('aria-label'),
          input.getAttribute('autocomplete'),
          input.labels?.length ? Array.from(input.labels).map((l) => l.textContent).join(' ') : '',
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (/验证码|captcha|verify\s*code|verification\s*code|otp|sms\s*code|动态码|校验码|图形验证/.test(hint)) return true;
        if ((input.type === 'tel' || input.type === 'text' || input.type === 'number') && /code|verify|验证/.test(hint)) return true;
        return false;
      }

      const fields: Array<{ label: string; valueLength: number; filled: boolean }> = [];
      for (const element of Array.from(document.querySelectorAll('input, textarea'))) {
        if (!isVisible(element) || !isCaptchaLikeInput(element)) continue;
        const input = element as HTMLInputElement;
        const valueLength = (input.value || '').trim().length;
        const label =
          input.placeholder ||
          input.getAttribute('aria-label') ||
          input.name ||
          input.id ||
          'captcha-input';
        fields.push({ label: label.slice(0, 80), valueLength, filled: valueLength > 0 });
      }
      return fields;
    }).catch(() => [] as Array<{ label: string; valueLength: number; filled: boolean }>);
  }

  private async buildScreenshotFailureError(error: unknown, details: {
    phase: string;
    capture: ScreenshotCaptureMode;
    timeoutMs: number;
    filePath: string;
  }) {
    const diagnosticLines = await this.collectScreenshotFailureDiagnostics(details);
    const message = `${unknownErrorMessage(error)}\n\nScreenshot diagnostics:\n${diagnosticLines.join('\n')}`;
    const enriched = new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, message);
    if (error instanceof Error) {
      enriched.name = error.name;
    }
    return enriched;
  }

  private async collectScreenshotFailureDiagnostics(details: {
    phase: string;
    capture: ScreenshotCaptureMode;
    timeoutMs: number;
    filePath: string;
  }) {
    const title = await this.activePage.title().catch((error) => `<unavailable: ${unknownErrorMessage(error)}>`);
    const viewport = this.activePage.viewportSize();
    const pageContext = await Promise.race([
      this.getPageContext({
        includeDomTree: false,
        includeInteractiveCandidates: false,
        includeManualVerification: false,
        includeText: true,
        textMaxChars: 1000,
      }).then((context) => ({
        url: context.url,
        title: context.title,
        textLength: context.textLength,
        textSample: compactDiagnosticText(context.text, 700),
        viewport: context.viewport,
        pageScrollState: context.pageScrollState,
        tabs: context.tabs.slice(0, 8),
      })),
      new Promise<{ error: string }>((resolve) => {
        setTimeout(() => {
          resolve({ error: `Timed out collecting pageContext after ${SCREENSHOT_FAILURE_CONTEXT_TIMEOUT_MS}ms` });
        }, SCREENSHOT_FAILURE_CONTEXT_TIMEOUT_MS);
      }),
    ]).catch((contextError) => ({ error: unknownErrorMessage(contextError) }));

    return [
      `phase=${details.phase}`,
      `transport=${this.transportKind || 'not-started'}`,
      `capture=${details.capture}`,
      `timeoutMs=${details.timeoutMs}`,
      `filePath=${details.filePath}`,
      `url=${this.activePage.url()}`,
      `title=${title}`,
      `viewport=${viewport ? `${viewport.width}x${viewport.height}` : 'unknown'}`,
      `pageContext=${stringifyDiagnosticValue(pageContext)}`,
    ];
  }

  private async capturePngBuffer(input: {
    capture: ScreenshotCaptureMode;
    outputPixelRatio?: number;
    timeoutMs: number;
    page?: Page;
    signal?: AbortSignal;
  }) {
    input.signal?.throwIfAborted();
    const outputPixelRatio = input.outputPixelRatio ?? browserOutputPixelRatioFromEnv(this.runtimeEnvironment());
    const page = input.page ?? this.activePage;
    const client = await page.context().newCDPSession(page);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await raceWithAbort(Promise.race([
        (async () => {
          input.signal?.throwIfAborted();
          const metrics = await client.send('Page.getLayoutMetrics');
          const source = input.capture === 'fullPage'
            ? metrics.cssContentSize
            : metrics.cssVisualViewport;
          const x = 'pageX' in source ? source.pageX : source.x;
          const y = 'pageY' in source ? source.pageY : source.y;
          const width = 'clientWidth' in source ? source.clientWidth : source.width;
          const height = 'clientHeight' in source ? source.clientHeight : source.height;
          // Viewport observations read the existing surface without a clip;
          // only an explicitly requested full-page image may extend the surface.
          const result = await client.send('Page.captureScreenshot', {
            captureBeyondViewport: input.capture === 'fullPage',
            ...(input.capture === 'fullPage' ? { clip: {
              x, y, width: Math.max(1, width), height: Math.max(1, height), scale: 1,
            } } : {}),
            format: 'png', fromSurface: true, optimizeForSpeed: false,
          });
          const png = Buffer.from(result.data, 'base64');
          const targetWidth = Math.max(1, Math.round(width * outputPixelRatio));
          const targetHeight = Math.max(1, Math.round(height * outputPixelRatio));
          const nativeSize = await this.readPngSizeFromBuffer(png);
          if (nativeSize.width === targetWidth && nativeSize.height === targetHeight) {
            // The browser already produced the required pixels. Avoid decoding,
            // recompressing and allocating another full-resolution PNG.
            return png;
          } else {
            return sharp(png).resize({ width: targetWidth, height: targetHeight, fit: 'fill' })
              .png().toBuffer();
          }
        })(),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => {
            reject(new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, `Browser screenshot timed out after ${input.timeoutMs}ms.`));
          }, input.timeoutMs);
          timeout.unref?.();
        }),
      ]), input.signal);
    } finally {
      if (timeout) clearTimeout(timeout);
      await client.detach().catch(() => undefined);
    }
  }

  private async capturePngScreenshot(input: {
    capture: ScreenshotCaptureMode;
    filePath: string;
    outputPixelRatio?: number;
    timeoutMs: number;
  }) {
    await writeFile(input.filePath, await this.capturePngBuffer(input));
  }

  private async updateLastScreenshotMetrics(
    filePath: string,
    capture: ScreenshotCaptureMode,
    outputPixelRatio?: number,
  ) {
    const [image, viewportMetrics, scrollPosition] = await Promise.all([
      this.readPngSize(filePath),
      this.getViewportMetrics(),
      this.activePage.evaluate(() => ({ x: window.scrollX, y: window.scrollY })).catch(() => ({ x: 0, y: 0 })),
    ]);
    this.lastScreenshotMetrics = {
      path: filePath,
      image,
      viewport: { width: viewportMetrics.width, height: viewportMetrics.height },
      viewportMetrics,
      devicePixelRatio: viewportMetrics.devicePixelRatio,
      outputPixelRatio: outputPixelRatio ?? browserOutputPixelRatioFromEnv(this.runtimeEnvironment()),
      capture,
      generation: ++this.screenshotGenerationSequence,
      page: this.activePage,
      url: this.activePage.url(),
      scrollX: scrollPosition.x,
      scrollY: scrollPosition.y,
      capturedAt: Date.now(),
    };
  }

  // Capture the current viewport. Candidate marker overlays are no longer captured automatically.
  async takeScreenshot(runId: string, stepIndex: number, phase: 'before' | 'after' | 'manual' | `visual-${number}` | `tool-${number}` = 'after', options: ScreenshotCaptureOptions = {}) {
    return this.withSessionOperation(async () => {

    const totalStartedAt = Date.now();
    const timingSteps: ScreenshotTimingStep[] = [];
    const timed = async <T>(
      name: string,
      action: () => Promise<T>,
      details?: (result: T) => Partial<ScreenshotTimingStep>,
    ) => {
      const startedAt = Date.now();
      try {
        const result = await action();
        timingSteps.push({ name, elapsedMs: Date.now() - startedAt, ...details?.(result) });
        return result;
      } catch (error) {
        timingSteps.push({
          name,
          elapsedMs: Date.now() - startedAt,
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    };
    const skipped = (name: string) => timingSteps.push({ name, elapsedMs: 0, skipped: true });
    const capture: ScreenshotCaptureMode = options.capture === 'fullPage' ? 'fullPage' : 'viewport';
    const dir = this.artifactDirectory(runId);
    await timed('prepareArtifactDir', () => mkdir(dir, { recursive: true }));
    const fileName = phase === 'manual' ? `step-${stepIndex}.png` : `step-${stepIndex}-${phase}.png`;
    const filePath = path.join(dir, fileName);
    skipped('refreshInteractiveCandidates');
    skipped('refreshScrollableAreas');
    await timed('removeCandidateOverlayBefore', () => this.removeCandidateOverlay());
    const screenshotTimeoutMs = boundedPositiveIntegerEnv(
      'SCREENSHOT_TIMEOUT_MS',
      DEFAULT_SCREENSHOT_TIMEOUT_MS,
      MIN_SCREENSHOT_TIMEOUT_MS,
      MAX_SCREENSHOT_TIMEOUT_MS,
      this.runtimeEnvironment(),
    );
    // Original clean screenshots are disabled globally; keep only the primary screenshot
    // and, when configured, the separate marker map.
    skipped('captureOriginalScreenshot');
    skipped('drawInlineOverlay');
    try {
      await timed('capturePrimaryScreenshot', () => this.capturePngScreenshot({
        capture,
        filePath,
        outputPixelRatio: options.outputPixelRatio,
        timeoutMs: screenshotTimeoutMs,
      }), () => ({ path: filePath }));
    } catch (error) {
      throw await this.buildScreenshotFailureError(error, {
        phase: String(phase),
        capture,
        timeoutMs: screenshotTimeoutMs,
        filePath,
      });
    } finally {
      skipped('removeInlineOverlay');
    }
    skipped('drawMarkerOverlay');
    skipped('captureMarkerScreenshot');
    skipped('removeMarkerOverlay');
    await timed('readScreenshotMetadata', () => this.updateLastScreenshotMetrics(filePath, capture, options.outputPixelRatio));
    this.lastScreenshotTiming = {
      phase: String(phase),
      capture,
      totalMs: Date.now() - totalStartedAt,
      path: filePath,
      candidateCount: 0,
      scrollAreaCount: 0,
      candidateLabelsEnabled: false,
      scrollAreaLabelsEnabled: false,
      separateMarkerMap: false,
      steps: timingSteps,
    };
    return filePath;

    });
  }

  // Minimal takeScreenshot path: save the browser screenshot without DOM, overlay, metadata, or visual-context work.
  async takeCurrentScreenshotOnly(runId: string, stepIndex: number, phase: `visual-${number}`, options: ScreenshotCaptureOptions = {}) {
    return this.withSessionOperation(async () => {

    const capture: ScreenshotCaptureMode = options.capture === 'fullPage' ? 'fullPage' : 'viewport';
    const dir = this.artifactDirectory(runId);
    await mkdir(dir, { recursive: true });
    const filePath = path.join(dir, `step-${stepIndex}-${phase}.png`);
    const screenshotTimeoutMs = boundedPositiveIntegerEnv(
      'SCREENSHOT_TIMEOUT_MS',
      DEFAULT_SCREENSHOT_TIMEOUT_MS,
      MIN_SCREENSHOT_TIMEOUT_MS,
      MAX_SCREENSHOT_TIMEOUT_MS,
      this.runtimeEnvironment(),
    );
    await this.capturePngScreenshot({
      capture,
      filePath,
      outputPixelRatio: options.outputPixelRatio,
      timeoutMs: screenshotTimeoutMs,
    });
    await this.updateLastScreenshotMetrics(filePath, capture, options.outputPixelRatio);
    return filePath;

    });
  }


  getLastScreenshotTiming() {
    return this.lastScreenshotTiming;
  }


  // 返回最近一次操作前截图对应的纯标识图路径；仅双截图兼容模式会使用。
  // 返回当前可见交互候选元素，供语义快照与调试工具定位控件。

  // Debug entrypoint for stepping through interactive candidate collection on a real page.
  async debugInteractiveCandidateScan(input: { pause?: boolean; includeScreenshot?: boolean; runId?: string } = {}) {
    await this.ensureBrowserPageRuntime();
    const pageUrl = this.activePage.url();
    const pageTitle = await this.activePage.title().catch(() => '');
    const directObservation = await this.activePage.evaluate(collectAiDomObservation, {
      includeInteractiveCandidates: true,
      requirePointerEvents: true,
      structuredTextMaxChars: 12000,
      debugPause: input.pause !== false,
    });
    const candidates = this.finalizeInteractiveCandidates(directObservation.interactiveCandidates, []);
    let screenshotPath: string | undefined;
    let screenshotTiming: ScreenshotTiming | undefined;
    if (input.includeScreenshot !== false) {
      screenshotPath = await this.takeScreenshot(input.runId || `debug_interactive_${Date.now()}`, 1, 'visual-1', { capture: 'viewport' });
      screenshotTiming = this.getLastScreenshotTiming();
    }
    return {
      url: pageUrl,
      title: pageTitle,
      directCandidateCount: directObservation.interactiveCandidates.length,
      finalizedCandidateCount: candidates.length,
      screenshotPath,
      screenshotTiming,
      candidates: candidates.slice(0, 80).map((candidate) => ({
        id: candidate.id,
        tag: candidate.tag,
        role: candidate.role,
        type: candidate.type,
        name: candidate.name,
        text: candidate.text,
        className: candidate.className,
        signals: candidate.signals,
        rect: candidate.rect,
        center: candidate.center,
        clickable: candidate.clickable,
        input: candidate.input,
        disabled: candidate.disabled,
        hasIndependentClickArea: candidate.hasIndependentClickArea,
        href: candidate.href,
        placeholder: candidate.placeholder,
        ariaLabel: candidate.ariaLabel,
        nearbyText: candidate.nearbyText,
      })),
      structuredTextPreview: directObservation.structuredText.slice(0, 2000),
    };
  }

  // 返回简化后的 DOM 树文本，作为候选列表不足时的兜底定位信息。


  // 返回当前活动标签页最近的 HTTP 请求，供 AI 定位接口错误、状态码异常和静态资源问题。
  private async resetInterActionChangeJournal(signal?: AbortSignal) {
    signal?.throwIfAborted();
    const page = this.activePage;
    this.interActionChangeJournal = {
      id: `changes-${++this.interActionChangeJournalSequence}`,
      page,
      startedAt: new Date().toISOString(),
      requestStartSequence: this.networkDiagnostics.sequence,
      added: [],
      updated: [],
      removed: [],
      errors: [],
      overflow: false,
    };
    this.domChangeErrors = [];
    await Promise.all(this.actionFrames().map(async (frame) => {
      await this.ensureBrowserPageRuntime(frame, signal);
      signal?.throwIfAborted();
      await frame.evaluate(() => {
        const runtime = (window as WindowWithAiDomRuntime).__aiDomRuntime;
        return runtime?.discardDomJournal();
      }).catch(() => undefined);
    }));
  }

  private async readInterActionChangeJournal() {
    if (!this.interActionChangeJournal || this.interActionChangeJournal.page !== this.activePage) {
      await this.resetInterActionChangeJournal();
    }
    const journal = this.interActionChangeJournal!;
    const mainFrame = this.activePage.mainFrame();
    const frameLimit = numericLimitFromEnv('DOM_CUA_FRAME_LIMIT', Number.MAX_SAFE_INTEGER, this.runtimeEnvironment());
    const frames = [mainFrame, ...this.activePage.frames().filter((frame) => frame !== mainFrame).slice(0, frameLimit)];
    const deltas = await Promise.all(frames.map(async (frame) => {
      const framePath = frame === mainFrame ? undefined : this.getFramePath(frame);
      if (frame !== mainFrame && framePath === undefined) return undefined;
      await this.ensureBrowserPageRuntime(frame);
      const delta = await frame.evaluate(() => {
        const runtime = (window as WindowWithAiDomRuntime).__aiDomRuntime;
        return runtime?.journalDomDelta();
      }).catch(() => undefined);
      return delta ? { delta, framePath } : undefined;
    }));
    for (const entry of deltas) {
      if (!entry) continue;
      const prefix = entry.framePath ? `[iframe ${entry.framePath}] ` : '';
      journal.added.push(...entry.delta.added.map((line) => `${prefix}${line}`));
      journal.updated.push(...entry.delta.updated.map((line) => `${prefix}${line}`));
      journal.removed.push(...entry.delta.removed.map((line) => `${prefix}${line}`));
      journal.overflow ||= entry.delta.overflow;
    }
    journal.errors.push(...this.domChangeErrors.splice(0));
    const requests = this.networkDiagnostics.records(this.activePage)
      .filter((record) => record.sequence > journal.requestStartSequence);
    const requestLines = requests.map((record) => {
      const outcome = record.failed
        ? `failed=${record.errorText || 'unknown'}`
        : record.status === undefined
          ? 'pending'
          : `status=${record.status}${record.ok === false ? ' failed' : ''}`;
      return `request id=${record.id} method=${record.method} type=${record.resourceType} ${outcome} url=${record.url}`;
    });
    const lines = [
      `Inter-action changes ${journal.id}: since ${journal.startedAt}.`,
      `DOM added (${journal.added.length}):`,
      ...journal.added.map((line) => `added ${line}`),
      `DOM updated (${journal.updated.length}):`,
      ...journal.updated.map((line) => `updated ${line}`),
      `DOM removed (${journal.removed.length}):`,
      ...journal.removed.map((line) => `removed ${line}`),
      `Requests started in this window (${requests.length}); use native Playwright request listeners inside browserCode when more detail is needed:`,
      ...requestLines,
      ...(journal.errors.length ? [`Diagnostics (${journal.errors.length}):`, ...journal.errors] : []),
      ...(journal.overflow ? ['Change journal overflowed; entries may be incomplete.'] : []),
    ];
    return { journal, lines };
  }

  async getCurrentTabHttpRequests(options: { ids?: string[] } = {}): Promise<BrowserActionResult> { return this.networkDiagnostics.read(this.activePage, options); }

  // 切换到指定标签页，并把它设为后续操作的活动页。

  // 向当前焦点元素输入文本。
  async waitForPage(): Promise<BrowserActionResult> {
    const previousGeneration = this.snapshotGeneration;
    const loadStateTimeoutMs = boundedPositiveIntegerEnv(
      'BROWSER_WAIT_FOR_PAGE_LOAD_STATE_TIMEOUT_MS',
      DEFAULT_BROWSER_WAIT_FOR_PAGE_LOAD_STATE_TIMEOUT_MS,
      100,
      30000,
      this.runtimeEnvironment(),
    );
    let loadStateTimedOut = false;
    await this.activePage.waitForLoadState('domcontentloaded', { timeout: loadStateTimeoutMs }).catch((error) => {
      if (this.isTargetClosedError(error)) throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (/\btimeout\s+\d+ms\s+exceeded\b/i.test(message)) {
        loadStateTimedOut = true;
        return;
      }
      throw error;
    });
    const stableMs = boundedNonNegativeIntegerEnv(
      'BROWSER_WAIT_FOR_PAGE_STABLE_MS',
      DEFAULT_BROWSER_WAIT_FOR_PAGE_STABLE_MS,
      5000,
      this.runtimeEnvironment(),
    );
    if (stableMs > 0) await this.waitForStableViewport(stableMs);
    const note = await this.manualVerificationNote();
    const status = loadStateTimedOut
      ? `Page is still loading after ${loadStateTimeoutMs}ms; continuing with the current rendered state.`
      : 'Page wait completed.';
    return this.completeActionWithDomChanges(`${status}${note}`, previousGeneration, { invalidateSnapshotCursor: false });
  }

  // 等待固定时间，给短动画、下拉面板或异步更新留出渲染时间。
  async wait(ms = 800): Promise<BrowserActionResult> {
    const previousGeneration = this.snapshotGeneration;
    const waitMs = Number.isFinite(ms) ? Math.max(0, Math.ceil(ms)) : 800;
    await this.waitForStableViewport(waitMs);
    return this.completeActionWithDomChanges(`Waited ${waitMs}ms.`, previousGeneration, { invalidateSnapshotCursor: false });
  }

  // 等待用户手动完成验证码/安全校验，超时后返回阻塞信息。
  private browserCodeUidReferences(): BrowserCodeUidReference[] {
    const observationId = this.domVisibleObservationId;
    if (!observationId) return [];
    return [...this.domVisibleExposedReferenceIds]
      .flatMap((uid) => {
        const reference = this.lastDomNodeReferences.get(uid);
        if (
          !reference
          || reference.observationId !== observationId
          || !reference.interactive
          || !reference.localRef
        ) return [];
        return [{
          uid,
          observationId,
          localRef: reference.localRef,
          framePath: reference.framePath,
          label: reference.label.slice(0, 300),
          descriptor: reference.descriptor.slice(0, 300),
          line: reference.line.slice(0, 1_200),
          surfaceId: reference.surfaceId,
          capabilities: reference.capabilities,
        } satisfies BrowserCodeUidReference];
      })
      .slice(0, 1_000);
  }

  async executeBrowserCode(input: Parameters<BrowserSession['executeBrowserCodeCell']>[0]): Promise<BrowserActionResult> {
    return this.withSessionOperation(async (signal) => {
      this.latestBrowserObservation = { status: 'unavailable', error: 'Browser code is running; previous screenshot is no longer current.' };
      const networkResponseStart = this.networkDiagnostics.responseSequence;
      const networkPages = new Set<Page>();
      if (this.page) networkPages.add(this.page);
      const withNetworkErrors = (output: BrowserActionResult): BrowserActionResult => {
        if (this.page) networkPages.add(this.page);
        const failed = [...networkPages].flatMap(page => this.networkDiagnostics.records(page))
          .filter(record => (record.responseSequence || 0) > networkResponseStart
            && record.status !== undefined && record.status >= 500 && record.status < 600)
          .sort((left, right) => (left.responseSequence || 0) - (right.responseSequence || 0));
        if (!failed.length) return output;
        const endpoint = (value: string) => {
          try {
            const url = new URL(value);
            return /^https?:$/.test(url.protocol)
              ? `${url.origin}${url.pathname}`.slice(0, 600) : url.protocol;
          } catch { return '[unparseable URL]'; }
        };
        const indicators = new Map<string, { kind: string; requestId: string; method: string; url: string; status: number; resourceType: string }>();
        for (const record of failed) {
          const url = endpoint(record.url);
          indicators.set(`${record.method} ${record.status} ${url}`, {
            kind: 'http-server-error', requestId: record.id, method: record.method,
            url, status: record.status!, resourceType: record.resourceType,
          });
        }
        const data = output.data && typeof output.data === 'object' ? output.data as Record<string, unknown> : {};
        return { ...output,
          data: { ...data, networkErrorIndicators: [...indicators.values()].slice(-5), networkErrorCount: failed.length },
          summary: `${output.summary || 'Browser script returned.'} Observed ${failed.length} HTTP 5xx response(s) during this call; inspect networkErrorIndicators before interpreting the page result.`,
        };
      };
      let result: BrowserActionResult;
      try {
        result = await this.executeBrowserCodeCell({ ...input, abortSignal: signal });
      } catch (error) {
        if (signal.aborted) { this.browserViewportEvidence = undefined; throw error; }
        result = { ok: false, failureCategory: ERROR_CODES.BROWSER_CODE_FAILED,
          summary: 'Browser script failed; inspect the returned evidence before retrying.',
          data: { error: error instanceof Error ? error.message : String(error) } };
      }
      // A failed cell can still have changed the page. Never reuse an older image.
      this.lastScreenshotMetrics = undefined;
      this.browserViewportEvidence = undefined;
      const withoutSingularImagePath = { ...result };
      delete withoutSingularImagePath.referenceImagePath;
      const payload = result.data as { actionOutcome?: string } | undefined;
      const skipCapture = input.screenshot === 'never'
        || (input.screenshot === 'on-error' && result.ok && payload?.actionOutcome !== 'skipped');
      if (skipCapture || input.imageInputAvailable === false || !this.automaticBrowserScreenshotEnabled()) {
        const observation = { status: 'disabled' as const,
          disabledReason: input.imageInputAvailable === false ? ERROR_CODES.MODEL_IMAGE_INPUT_UNAVAILABLE : ERROR_CODES.AUTOMATIC_SCREENSHOT_DISABLED };
        this.latestBrowserObservation = observation;
        return withNetworkErrors({ ...withoutSingularImagePath, browserObservation: observation });
      }
      let observation: NonNullable<BrowserActionResult['browserObservation']>;
      const capture = new BrowserOperationDeadline(boundedPositiveIntegerEnv(
        'SCREENSHOT_TIMEOUT_MS', DEFAULT_SCREENSHOT_TIMEOUT_MS, MIN_SCREENSHOT_TIMEOUT_MS,
        MAX_SCREENSHOT_TIMEOUT_MS, this.runtimeEnvironment(),
      ), signal);
      try {
        signal.throwIfAborted();
        const page = this.activePage;
        if (page.isClosed()) throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'The final browser page is closed.');
        const readGeometry = () => page.evaluate(() => {
          const win = window as Window & { __aiCoordinateEvidenceDocumentId?: string; __aiDomMutationState?: { epoch?: number } };
          win.__aiCoordinateEvidenceDocumentId ||= Date.now() + '-' + Math.random();
          return { documentId: win.__aiCoordinateEvidenceDocumentId, url: location.href, domEpoch: Number(win.__aiDomMutationState?.epoch || 0),
            width: innerWidth, height: innerHeight, devicePixelRatio, scrollX, scrollY };
        });
        const renderingSettled = await capture.step('viewport-render-settle', async () => {
          const frames = page.frames().slice(0, 25).filter(frame => !frame.isDetached());
          const settled = await Promise.all(frames.map(frame => frame.evaluate(async () => {
            const finiteAnimations = () => document.getAnimations().filter(animation => {
              const effect = animation.effect;
              const target = effect instanceof KeyframeEffect ? effect.target : undefined;
              return animation.playState === 'running'
                && Number.isFinite(effect?.getComputedTiming().endTime)
                && !(target instanceof Element && target.closest(
                  '#__ai_candidate_overlay__, #__ai_mouse_cursor__, #__ai_dom_export_control__',
                ));
            });
            const deadline = performance.now() + 1500;
            let animations = finiteAnimations();
            while (animations.length && performance.now() < deadline) {
              let timer: ReturnType<typeof setTimeout> | undefined;
              await Promise.race([
                Promise.all(animations.map(animation => animation.finished.catch(() => undefined))),
                new Promise<void>(resolve => {
                  timer = setTimeout(resolve, Math.max(1, deadline - performance.now()));
                }),
              ]);
              if (timer !== undefined) clearTimeout(timer);
              animations = finiteAnimations();
            }
            if (animations.length) return false;
            // Layout completion precedes paint. Do not rewrite styles or cancel
            // application animations to manufacture a finished screenshot.
            let painted = false;
            await new Promise<void>(resolve => {
              const timer = setTimeout(resolve, 250);
              requestAnimationFrame(() => requestAnimationFrame(() => {
                painted = true;
                clearTimeout(timer);
                resolve();
              }));
            });
            return painted && finiteAnimations().length === 0;
          }).catch(() => frame.isDetached())));
          return settled.every(Boolean);
        });
        const before = await capture.step('viewport-before', readGeometry);
        const dir = this.artifactDirectory(input.runId || 'browser-code');
        await capture.step('screenshot-directory', () => mkdir(dir, { recursive: true }));
        const imagePath = path.join(dir, `step-${input.stepIndex}-viewport-${randomUUID()}.png`);
        await capture.step('viewport-screenshot', () => this.capturePngScreenshot({
          capture: 'viewport', filePath: imagePath, outputPixelRatio: 1, timeoutMs: capture.timeoutMs,
        }));
        const after = await capture.step('viewport-after', readGeometry);
        if (renderingSettled && JSON.stringify(before) === JSON.stringify(after)) this.browserViewportEvidence = { ...after, capturedAt: Date.now() };
        observation = { status: 'available', id: randomUUID(), path: imagePath, url: page.url(), capturedAt: new Date().toISOString(),
          actionable: Boolean(this.browserViewportEvidence), domEpoch: after.domEpoch, retention: input.observationMode || 'replace',
          ...(!renderingSettled ? { error: 'Final page rendering has not settled. Observe again before coordinate input.' } : {}) };
      } catch (error) {
        if (signal.aborted) throw error;
        observation = { status: 'unavailable', error: error instanceof Error ? error.message : String(error) };
      } finally {
        capture.dispose();
      }
      this.latestBrowserObservation = observation;
      return withNetworkErrors({ ...withoutSingularImagePath, browserObservation: observation });
    }, input.abortSignal);
  }

  private async executeBrowserCodeCell(input: {
    code: string;
    screenshot?: 'always' | 'on-error' | 'never';
    initScript?: string;
    observationMode?: 'replace' | 'append' | 'keep-pair';
    imageInputAvailable?: boolean;
    runId: string;
    stepIndex: number;
    maxOutputChars?: number;
    attachments?: BrowserCodeAttachmentBinding[];
    credentials?: BrowserCodeCredentialBinding[];
    abortSignal?: AbortSignal;
    ensureStarted?: (signal: AbortSignal) => Promise<void>;
  }): Promise<BrowserActionResult> {
    const operation = new BrowserOperationDeadline(boundedPositiveIntegerEnv(
      'AI_BROWSER_CODE_EXECUTION_TIMEOUT_MS', 90_000, 100, 600_000, this.runtimeEnvironment(),
    ), input.abortSignal);
    let operationKernel: BrowserCodeKernel | undefined;
    let executionStarted = false;
    let executionFinished = false;
    let interruptedProgress: ReturnType<BrowserCodeKernel['executionProgress']> | undefined;
    const stopKernel = () => {
      if (!operationKernel) return;
      interruptedProgress = operationKernel.executionProgress();
      if (this.browserCodeKernel === operationKernel) this.browserCodeKernel = undefined;
      void operationKernel.close().catch(() => undefined);
    };
    try {
    return await this.withSessionOperation(async (queueSignal) => {
      operation.follow(queueSignal);
      const signal = operation.signal;
      const step = <T>(phase: string, work: () => Promise<T>) => operation.step(phase, work);
      signal.throwIfAborted();
      signal.addEventListener('abort', stopKernel, { once: true });
      this.stateReader?.clear();
      input = { ...input, abortSignal: signal };

    const code = String(input.code || '');
    if (!code.trim()) return { ok: false, actual: 'browserCode requires non-empty JavaScript.' };
    if (code.length > 40_000) return { ok: false, actual: 'browserCode JavaScript exceeds the 40000 character limit.' };
    const policyViolation = browserCodePolicyViolation(code);
    if (policyViolation) return { ok: false, actual: policyViolation };
    if (input.ensureStarted) await step('browser-start', () => input.ensureStarted!(signal));
    if (!this.browserCodeConnection) {
      return { ok: false, actual: 'browserCode has no direct Playwright connection for this browser session.' };
    }

    const page = this.activePage;
    await step('prepare-page', () => this.ensurePageGroup(page, signal));
    await step('prepare-runtime', () => this.ensureBrowserPageRuntime(page, signal));
    await step('prepare-dom-journal', () => this.resetInterActionChangeJournal(signal));
    const initialDomEpochs = await step('prepare-dom-changes', () => this.discardDomChanges(signal));
    const initialUrl = page.url();
    const executionId = randomUUID();
    const targetIds = await step('resolve-session-targets', () => this.browserCodeOwnedTargetIds(signal));

    const initScript = input.initScript === undefined ? this.browserCodeInitScript : compileBrowserCodeInitScript(input.initScript);
    if (input.imageInputAvailable === false && initScript && browserCodeHasImageOperation(initScript)) {
      return { ok: false, actual: 'Image operations in initScript require an image-capable host.' };
    }
    if (this.browserCodeKernel && (this.browserCodeKernelRevision !== BROWSER_CODE_KERNEL_RUNTIME_REVISION || initScript !== this.browserCodeInitScript)) {
      await step('replace-kernel', () => this.browserCodeKernel!.close());
      this.browserCodeKernel = undefined;
    }
    this.browserCodeInitScript = initScript;
    const browserCodeStateSessionId = this.options.browserCodeStateSessionId
      || this.options.runId
      || this.pageGroupId;
    const runtimeState = this.options.host?.runtimeState;
    const kernel = this.browserCodeKernel ||= new BrowserCodeKernel(this.browserCodeConnection, {
      initScript,
      environment: this.runtimeEnvironment(),
      sessionGroupId: this.pageGroupId,
      runtimeState: runtimeState
        ? (operation) => runtimeState(browserCodeStateSessionId, operation)
        : undefined,
    });
    operationKernel = kernel;
    this.browserCodeKernelRevision = BROWSER_CODE_KERNEL_RUNTIME_REVISION;
    const executionContext = this.context;
    const pagesBeforeExecution = new Set(executionContext?.pages() || []);
    const selectionSequenceBeforeExecution = this.livePreviewExplicitPageSelectionSequence;
    const pagesCreatedDuringExecution = new Set<Page>();
    const downloads = this.browserDownloads();
    const downloadStart = downloads?.begin(input.runId, input.abortSignal) ?? 0;
    let downloaded: BrowserDownloadResult[] = [];
    let execution: Awaited<ReturnType<BrowserCodeKernel['execute']>>;
    try {
      executionStarted = true;
      execution = await step('kernel', () => kernel.execute({
        code,
        targetIds,
        executionTargetId: this.browserCodeTargetIds.get(page),
        attachments: input.attachments,
        credentials: input.credentials,
        executionId,
        maxOutputChars: input.maxOutputChars,
        uidReferences: this.browserCodeUidReferences(),
        viewportEvidence: input.imageInputAvailable === false ? null : this.browserViewportEvidence || null,
        abortSignal: input.abortSignal,
      }));
      executionFinished = true;
      downloaded = await step('downloads', async () => await downloads?.collect(downloadStart) || []);
    } finally {
      // No renderer waits in finally: a hung page must not block cancellation.
      downloads?.end();
    }

    const returnedTargets = new Set(execution.ownedTargetIds || []);
    for (const candidate of executionContext?.pages() || []) {
      if (candidate.isClosed() || pagesBeforeExecution.has(candidate)) continue;
      const id = await step('resolve-created-target', () => this.browserCodeTargetId(candidate, signal));
      if (returnedTargets.has(id) && this.claimPage(candidate, { makeActive: false })) {
        pagesCreatedDuringExecution.add(candidate);
        // Patchright's init-script routing does not cover every URL scheme.
        // The new tab may have navigated since claimPage marked its blank page.
        await step('mark-created-page', () => this.ensurePageGroup(candidate, signal));
      }
    }
    let selectedPage: Page | undefined;
    if (execution.selectedTargetId) {
      for (const candidate of this.sessionPages()) {
        const id = await step('resolve-selected-target', () => this.browserCodeTargetId(candidate, signal));
        if (id === execution.selectedTargetId) {
          selectedPage = candidate;
          break;
        }
      }
    }
    const explicitKernelSelection = execution.activity?.actions.includes('tab.use') === true;
    const newerSelection = selectionSequenceBeforeExecution !== this.livePreviewExplicitPageSelectionSequence;
    // A read or a popup-opening click still returns the kernel's original binding.
    // Do not let that stale binding undo a popup selection or a user's tab switch.
    const finalPage = (explicitKernelSelection && !newerSelection ? selectedPage : this.page)
      || selectedPage || (!page.isClosed() ? page : this.sessionPages().find((candidate) => !candidate.isClosed())) || page;
    if (explicitKernelSelection && !newerSelection && !finalPage.isClosed()) {
      this.livePreviewExplicitPageSelectionSequence += 1;
      this.livePreviewExplicitPageSelectionAt = Date.now();
    }
    if (!finalPage.isClosed() && this.page !== finalPage) {
      this.page = finalPage;
      this.notifyLivePreviewTabsChanged();
    }
    const finalUrl = finalPage.isClosed() ? '' : finalPage.url();
    const finalTitle = !execution.ok || finalPage.isClosed() ? ''
      : await step('result-page-title', () => finalPage.title());
    const finalTabId = !execution.ok && !finalPage.isClosed() ? this.livePreviewTabId(finalPage) : undefined;
    const inferredActivity: BrowserCodeActivity = {
      actions: execution.activity?.actions || [],
      navigationChanged: execution.activity?.navigationChanged === true || finalUrl !== initialUrl,
      tabChanged: execution.activity?.tabChanged === true || finalPage !== page || pagesCreatedDuringExecution.size > 0,
      ...(execution.activity?.surfaceTransitions ? { surfaceTransitions: execution.activity.surfaceTransitions } : {}),
    };
    const emittedImagePaths: string[] = [];
    const emittedImageErrors: string[] = [];
    if (execution.images?.length) {
      const dir = this.artifactDirectory(input.runId || 'browser-code');
      try {
        await step('save-image-directory', () => mkdir(dir, { recursive: true }));
        for (const [index, image] of execution.images.entries()) {
          const extension = image.mimeType === 'image/jpeg' ? 'jpg' : image.mimeType === 'image/webp' ? 'webp' : 'png';
          const filePath = path.join(dir, `step-${input.stepIndex}-browser-code-${index + 1}-${randomUUID().slice(0, 8)}.${extension}`);
          await step('save-image', () => writeFile(filePath, Buffer.from(image.data, 'base64'), { signal }));
          emittedImagePaths.push(filePath);
        }
      } catch (error) {
        emittedImageErrors.push(error instanceof Error ? error.message : String(error));
      }
    }
    const noDeclaredActionExecuted = execution.ok
      && browserCodeHasDeclaredBrowserAction(code)
      && execution.executionState?.attemptedActions.length === 0
      && execution.executionState.completedActions.length === 0
      && !inferredActivity.navigationChanged
      && !inferredActivity.tabChanged;
    const resultFailure = execution.ok ? browserCodeReportedFailure(execution.value) : undefined;
    const reportedFailure = resultFailure;
    const effectiveOk = execution.ok && !reportedFailure;
    const effectiveError = execution.error || reportedFailure;
    const returnedPage = execution.value && typeof execution.value === 'object' && !Array.isArray(execution.value)
      ? execution.value as Record<string, unknown> : undefined;
    const returnedEvidence = typeof execution.value === 'string' ? Boolean(execution.value.trim())
      : Array.isArray(execution.value) ? execution.value.length > 0
      : typeof execution.value === 'number' || typeof execution.value === 'boolean'
        || Boolean(returnedPage && returnedPage.truncated !== true && Object.keys(returnedPage).length);
    const observedDomUnchanged = effectiveOk && returnedEvidence && !noDeclaredActionExecuted
      && execution.executionState?.phase === 'finished' && execution.executionState.outcome === 'returned'
      && !execution.executionState.attemptedActions.length && !execution.executionState.completedActions.length
      && !inferredActivity.actions.length && !inferredActivity.navigationChanged && !inferredActivity.tabChanged
      && !downloaded.length && !execution.kernelReset
      && await step('compare-readback-dom', async () => {
        const frames = finalPage.frames();
        if (frames.length !== initialDomEpochs.size) return false;
        const unchanged = await Promise.all(frames.map(async (frame) => {
          const before = initialDomEpochs.get(frame);
          if (!before || before.epoch === undefined) return false;
          const epoch = await raceWithAbort(frame.evaluate(() =>
            (window as WindowWithAiDomRuntime).__aiDomRuntime?.mutationState().epoch), signal).catch(() => undefined);
          return epoch === before.epoch && this.browserRuntimeRevisionByFrame.get(frame) === before.revision;
        }));
        return finalPage === this.page && !finalPage.isClosed() && finalPage.url() === initialUrl && unchanged.every(Boolean);
      });
    const payload = {
      result: execution.value ?? null,
      ...(observedDomUnchanged ? { observedDomUnchanged: true } : {}),
      ...(execution.partialResults !== undefined ? { partialResults: execution.partialResults } : {}),
      ...(noDeclaredActionExecuted ? {
        actionOutcome: 'skipped',
        actionNote: 'The code declared a browser action, but no browser action was attempted. A conditional target guard may have skipped it. The returned page data is still valid; inspect the current target before choosing a changed action.',
      } : {}),
      ...(effectiveError ? { error: effectiveError } : {}),
      ...(execution.actionFailure ? { actionFailure: execution.actionFailure } : {}),
      ...(execution.diagnostics ? { diagnostics: execution.diagnostics } : {}),
      ...(execution.aborted === true ? { aborted: true } : {}),
      ...(execution.executionState ? { executionState: execution.executionState } : {}),
      ...(downloaded.length ? { downloads: downloaded } : {}),
      ...(execution.kernelReset ? {
        kernelReset: {
          ...execution.kernelReset,
          note: 'The persistent browserCode kernel was recycled to release memory. Top-level JavaScript bindings from earlier cells are no longer available.',
        },
      } : {}),
      ...(returnedPage?.url === finalUrl && returnedPage.title === finalTitle
        ? {} : { finalPage: { url: finalUrl, title: finalTitle, ...(finalTabId ? { tabId: finalTabId } : {}) } }),
      ...(inferredActivity.surfaceTransitions?.length ? { surfaceTransitions: inferredActivity.surfaceTransitions } : {}),
      ...(emittedImagePaths.length ? { images: emittedImagePaths.map((filePath) => ({ fileName: path.basename(filePath) })) } : {}),
      ...(emittedImageErrors.length ? { imageErrors: emittedImageErrors } : {}),
    };
    const result: BrowserActionResult = {
      ok: effectiveOk,
      ...(!effectiveOk ? { failureCategory: resultFailure ? ERROR_CODES.BROWSER_RESULT_FAILED
        : reportedFailure ? ERROR_CODES.BROWSER_RESULT_FAILED
        : execution.kernelReset?.reason === 'out-of-memory' ? ERROR_CODES.BROWSER_KERNEL_OUT_OF_MEMORY
          : browserExecutionErrorCode(execution.executionState?.status) } : {}),
      data: payload,
      summary: effectiveOk
        ? noDeclaredActionExecuted
          ? `Browser script returned page data in ${Date.now() - operation.startedAt}ms, but its declared action was skipped; no action completed. Inspect the current target before proceeding.`
          : `Browser script returned in ${Date.now() - operation.startedAt}ms; business outcome requires verification from the returned evidence.`
        : `Browser script ${reportedFailure ? 'returned a failure' : execution.executionState?.status || 'failed'}; ${execution.executionState?.completedActions.length || 0} action(s) completed. Check the failed action, partial results and current state before continuing.`,
      ...(emittedImagePaths.length ? { referenceImagePath: emittedImagePaths[0], referenceImagePaths: emittedImagePaths } : {}),
    };
    if (execution.kernelReset) {
      result.summary += ` The browserCode kernel was recycled (${execution.kernelReset.reason}); registered initScript helpers load in the next kernel. Recreate other bindings or listeners as needed.`;
    }
    signal.throwIfAborted();
    return result;

    }, operation.signal);
    } catch (error) {
      if (!operation.signal.aborted) throw error;
      const reason = operation.signal.reason;
      const timedOut = reason instanceof Error && reason.name === 'TimeoutError';
      const message = reason instanceof Error ? reason.message : 'Browser tool aborted.';
      return {
        ok: false,
        failureCategory: timedOut ? ERROR_CODES.BROWSER_TIMEOUT : ERROR_CODES.BROWSER_ABORTED,
        summary: `Browser script ${timedOut ? 'timed out' : 'was aborted'} during ${operation.phase}; inspect the current page before retrying.`,
        data: { error: message, operationPhase: operation.phase, elapsedMs: Date.now() - operation.startedAt,
          ...(operationKernel ? { kernelReset: { reason: timedOut ? ERROR_CODES.TIMEOUT : ERROR_CODES.ABORTED,
            note: 'The browserCode kernel was stopped. Top-level JavaScript bindings from earlier cells are no longer available.' } } : {}),
          executionState: { status: timedOut ? ERROR_CODES.TIMEOUT : ERROR_CODES.ABORTED,
            ...interruptedProgress,
            phase: executionFinished ? 'finished' : executionStarted ? 'running' : 'startup',
            outcome: executionStarted ? 'unknown' : 'not-started', safeToRetry: false,
            requiresStateRefresh: executionStarted } },
      };
    } finally {
      operation.signal.removeEventListener('abort', stopKernel);
      operation.dispose();
    }
  }

  async waitForManualVerification(maxMs?: number, abortSignal?: AbortSignal): Promise<BrowserActionResult> {
    const configuredDefault = Number(this.configuredValue('MANUAL_VERIFICATION_TIMEOUT_MS') || 180_000);
    const defaultMaxMs = Number.isFinite(configuredDefault)
      ? Math.max(1_000, Math.min(30 * 60_000, Math.floor(configuredDefault)))
      : 180_000;
    const requestedMaxMs = typeof maxMs === 'number' && Number.isFinite(maxMs)
      ? Math.max(1_000, Math.min(30 * 60_000, Math.floor(maxMs)))
      : defaultMaxMs;
    abortSignal?.throwIfAborted();
    if (this.options.host?.waitForManualVerification) {
      return raceWithAbort(this.options.host.waitForManualVerification({
        session: this,
        maxMs: requestedMaxMs,
        abortSignal,
      }), abortSignal);
    }
    const note = await this.manualVerificationNote();
    return {
      ok: true,
      actual: note
        ? '已暂停自动操作：页面需要人工完成验证。请在浏览器中完成验证码、登录/安全验证或其他需要本人确认的步骤；完成后点击对话中的“校验完成，继续执行”。'
        : '已暂停自动操作，等待您检查浏览器并完成可能需要的人工验证；完成后点击对话中的“校验完成，继续执行”。',
      manualVerification: { requested: true, maxMs: requestedMaxMs },
    };
  }

  getLifecycleState(): BrowserSessionLifecycleState {
    return this.lifecycle ||= this.isUsable() ? 'ready' : 'idle';
  }

  // 返回本次会话采集到的关键网络失败。
  getNetworkErrors() {
    return this.networkDiagnostics.errors();
  }

  // 关闭浏览器；调试场景可选择保留窗口。
  async close(options: { closePages?: boolean; force?: boolean; keepOpen?: boolean; preservePages?: boolean } = {}) {
    if (this.closePromise) return this.closePromise;
    const pendingStart = this.startPromise;
    const closeAttempt = (async () => {
      await this.sessionScheduler?.cancelAndDrain();
      await pendingStart?.catch(() => undefined);
      this.lifecycle = 'closing';
      await this.closeNow(options);
      this.lifecycle = this.isUsable() ? 'ready' : 'closed';
    })();
    this.closePromise = closeAttempt;
    try {
      await closeAttempt;
    } catch (error) {
      this.lifecycle = 'failed';
      throw error;
    } finally {
      if (this.closePromise === closeAttempt) this.closePromise = undefined;
    }
  }

  private async closeNow(options: { closePages?: boolean; force?: boolean; keepOpen?: boolean; preservePages?: boolean } = {}) {
    const shouldKeepOpen = !options.force && (
      options.keepOpen === true && this.isUsable()
    );
    const closeHooks = [...this.closeHooks];
    this.closeHooks.clear();
    await Promise.allSettled(closeHooks.map(hook => hook()));
    let disposeLocalState = false;
    const activeScreencasts = [...(this.activeScreencasts || [])];
    this.activeScreencasts ||= new Set<BrowserScreencastHandle>();
    this.activeScreencasts.clear();
    await Promise.all(activeScreencasts.map((handle) => handle.stop().catch(() => undefined)));
    await Promise.all([this.dismissPendingLiveDialogs(), this.clearPendingLiveFileInputs()]);
    await this.releaseLivePreviewPointer().catch(() => undefined);
    await this.downloadManager?.dispose();
    this.downloadManager = undefined;
    this.stateReader?.clear();
    await this.browserCodeKernel?.close();
    this.browserCodeKernel = undefined;
    this.browserCodeKernelRevision = undefined;
    try {
      if (this.childBrowserSessions.size) {
        const children = [...this.childBrowserSessions];
        this.childBrowserSessions.clear();
        await Promise.all(children.map((child) => child.close({ closePages: true, force: options.force }).catch(() => undefined)));
      }
      if (shouldKeepOpen && this.browserOwnership !== 'shared') return;
      if (this.context && this.contextPageListener) {
        this.context.off('page', this.contextPageListener);
        this.contextPageListener = undefined;
      }
      if (this.context && this.pageDiscoveryListener) {
        this.context.off('page', this.pageDiscoveryListener);
        this.pageDiscoveryListener = undefined;
      }
      for (const page of [...(this.pageListenerDisposers?.keys() || [])]) this.detachPageListeners(page);
      this.networkDiagnostics.dispose();
      if (this.browserOwnership === 'shared') {
        if ((this.parentBrowserSession || this.browserSurface !== 'electron-embedded') && !shouldKeepOpen && !options.preservePages) {
          await this.closeOwnedPages();
        }
        await this.releaseSharedBrowser?.(options.force);
        this.releaseSharedBrowser = undefined;
        disposeLocalState = true;
        return;
      }
      if (shouldKeepOpen) return;
      if (this.browserOwnership === 'connected') {
        if (this.browserSurface === 'electron-embedded') {
          await this.clearElectronEmbeddedSessionData();
          await this.closeOwnedPages();
          return;
        }
        if (options.closePages) await this.closeOwnedPages();
        const managedProfileBrowserClosed = options.force && !this.options.attachTargetId
          ? await closeConnectedBrowserProcess(this.browser)
          : false;
        await this.browser?.close({ reason: 'AI test run finished; disconnecting from existing browser.' }).catch(() => undefined);
        if (managedProfileBrowserClosed && this.managedProfileDir) await clearManagedBrowserProfileCaches(this.managedProfileDir, this.runtimeEnvironment());
        return;
      }
      if (this.browserOwnership === 'persistent') {
        await this.context?.close().catch(() => undefined);
        if (this.managedProfileDir) await clearManagedBrowserProfileCaches(this.managedProfileDir, this.runtimeEnvironment());
        return;
      }
      await this.browser?.close().catch(() => undefined);
      await this.browserServer?.close().catch(() => undefined);
    } finally {
      this.parentBrowserSession?.childBrowserSessions.delete(this);
      this.parentBrowserSession = undefined;
      if (!shouldKeepOpen || disposeLocalState) {
        await this.automationObserver?.close().catch(() => undefined);
        this.automationObserver = undefined;
        unregisterBrowserSession(this);
        this.page = undefined;
        this.context = undefined;
        this.browser = undefined;
        this.browserServer = undefined;
        this.browserCodeConnection = undefined;
        this.browserCodeKernel = undefined;
        this.browserCodeKernelRevision = undefined;
        this.managedProfileDir = undefined;
        this.ownedPages.clear();
      }
    }
  }

  private async waitForStableViewport(ms: number) {
    const waitMs = Math.max(0, Math.ceil(ms));
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      const remainingMs = Math.max(0, deadline - Date.now());
      try {
        await this.activePage.waitForTimeout(remainingMs);
        return;
      } catch (error) {
        if (!this.isTargetClosedError(error)) throw error;
        const replacement = this.sessionPages()[0];
        if (!replacement) throw error;
        this.page = replacement;
        this.notifyLivePreviewTabsChanged();
        this.attachPageListeners(replacement);
      }
    }
  }

  private isTargetClosedError(error: unknown) {
    return /Target page, context or browser has been closed|Target closed|Page closed|Context closed|Browser has been closed/i.test(
      error instanceof Error ? error.message : String(error),
    );
  }

  private async manualVerificationNote() {
    const details = await this.detectManualVerification();
    if (!details.detected) return '';
    return ' 检测到页面需要人工验证，请等待用户在浏览器中完成后再继续。';
  }


  private async getFocusedElement(): Promise<FocusedElementSummary> {
    return this.activePage.evaluate(() => {
      const element = document.activeElement as HTMLElement | null;
      if (!element || element === document.body || element === document.documentElement) {
        return {
          hasFocus: false,
          summary: 'No focused form/control element; document/body is active.',
        };
      }

      const field = element as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
      const rect = element.getBoundingClientRect();
      const tagName = element.tagName.toLowerCase();
      const text = (element.innerText || element.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120) || undefined;
      const value = 'value' in field ? field.value : undefined;
      const selectableField = field as HTMLInputElement | HTMLTextAreaElement;
      const inputType = tagName === 'input' ? (field as HTMLInputElement).type : undefined;
      const isTextEntryTarget =
        element.isContentEditable ||
        tagName === 'textarea' ||
        tagName === 'select' ||
        (tagName === 'input' && !['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit'].includes(inputType || 'text'));

      const summaryParts = [
        `<${tagName}${inputType ? ` type="${inputType}"` : ''}>`,
        element.id ? `id="${element.id}"` : '',
        field.name ? `name="${field.name}"` : '',
        element.getAttribute('aria-label') ? `aria-label="${element.getAttribute('aria-label')}"` : '',
        element.getAttribute('placeholder') ? `placeholder="${element.getAttribute('placeholder')}"` : '',
        isTextEntryTarget ? 'text-entry target' : 'not a text-entry target',
        'value' in field ? `valueLength=${value?.length || 0}` : '',
        typeof selectableField.selectionStart === 'number' ? `selection=${selectableField.selectionStart}-${selectableField.selectionEnd}` : '',
        (field as HTMLInputElement).disabled ? 'disabled' : '',
        (field as HTMLInputElement).readOnly ? 'readOnly' : '',
        `rect=${Math.round(rect.x)},${Math.round(rect.y)},${Math.round(rect.width)}x${Math.round(rect.height)}`,
      ].filter(Boolean);

      return {
        hasFocus: true,
        summary: summaryParts.join(', '),
        tagName,
        type: inputType,
        role: element.getAttribute('role') || undefined,
        ariaLabel: element.getAttribute('aria-label') || undefined,
        placeholder: element.getAttribute('placeholder') || undefined,
        name: field.name || undefined,
        id: element.id || undefined,
        className: typeof element.className === 'string' ? element.className.slice(0, 120) || undefined : undefined,
        text,
        valueLength: 'value' in field ? value?.length || 0 : undefined,
        contentEditable: element.isContentEditable,
        disabled: (window as WindowWithAiDomRuntime).__aiDomRuntime?.isDisabledElement(element)
          ?? Boolean((field as HTMLInputElement).disabled),
        readOnly: Boolean((field as HTMLInputElement).readOnly),
        selectionStart: typeof selectableField.selectionStart === 'number' ? selectableField.selectionStart : undefined,
        selectionEnd: typeof selectableField.selectionEnd === 'number' ? selectableField.selectionEnd : undefined,
        rect: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
        isTextEntryTarget,
      };
    }).catch((error) => ({
      hasFocus: false,
      summary: `Unable to inspect focused element: ${error instanceof Error ? error.message : String(error)}`,
    }));
  }

  private async detectManualVerification(): Promise<ManualVerificationDetails> {
    const [title, text] = await Promise.all([
      this.activePage.title().catch(() => '').then((value) => this.stripTabTitlePrefix(value)),
      this.readStructuredPageText(),
    ]);
    return this.detectManualVerificationDetails(title, this.activePage.url(), text);
  }

  private detectManualVerificationDetails(title: string, url: string, text: string): ManualVerificationDetails {
    const urlWithoutQuery = url.replace(/[?#].*$/, '');
    if (manualVerificationUrlPattern.test(urlWithoutQuery)) {
      return { detected: true, evidence: 'url path matched verification challenge pattern' };
    }

    const lines = [title, ...text
      .split(/\r?\n/)
      .map((line) => line.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .slice(0, 80)];

    for (const line of lines) {
      const pattern = manualVerificationTextPatterns.find((item) => item.test(line));
      if (pattern) return { detected: true, evidence: line.slice(0, 160) };
    }

    return { detected: false };
  }

  private async getViewportSize() {
    const viewport = await this.getViewportMetrics();
    return { width: viewport.width, height: viewport.height };
  }

  private async getViewportMetrics(page = this.activePage): Promise<ViewportMetrics> {
    const fallback = page.viewportSize() || { width: 1280, height: 720 };
    return page.evaluate(() => ({
      width: window.innerWidth,
      height: window.innerHeight,
      devicePixelRatio: window.devicePixelRatio || 1,
      visualViewport: window.visualViewport
        ? {
          width: window.visualViewport.width,
          height: window.visualViewport.height,
          offsetLeft: window.visualViewport.offsetLeft,
          offsetTop: window.visualViewport.offsetTop,
          scale: window.visualViewport.scale || 1,
        }
        : undefined,
    })).catch(() => ({ ...fallback, devicePixelRatio: 1 }));
  }

  private async getPageScrollState() {
    await this.ensureBrowserPageRuntime();
    return this.activePage.evaluate(() => {
      const root = document.scrollingElement || document.documentElement;
      return (window as WindowWithAiDomRuntime).__aiDomRuntime!.scrollState(root);
    });
  }

  private async refreshScrollableAreas(): Promise<ScrollableArea[]> {
    await this.ensureBrowserPageRuntime();
    const areas = await this.activePage.evaluate(() => {
      const runtime = (window as WindowWithAiDomRuntime).__aiDomRuntime!;
      if (!runtime) return [];

      function visibleRectOf(element: Element) {
        const rect = runtime.visibleRect(element);
        if (!rect || rect.width < 24 || rect.height < 24) return undefined;
        return { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) };
      }

      function isScrollable(element: Element) {
        const style = window.getComputedStyle(element);
        const overflowY = style.overflowY;
        const overflowX = style.overflowX;
        const canScrollY = element.scrollHeight > element.clientHeight + 2 && /(auto|scroll|overlay)/i.test(overflowY);
        const canScrollX = element.scrollWidth > element.clientWidth + 2 && /(auto|scroll|overlay)/i.test(overflowX);
        return canScrollY || canScrollX;
      }

      function textOf(element: Element) {
        return runtime.textOf(element, 160);
      }

      function nameOf(element: Element) {
        return [
          element.getAttribute('aria-label'),
          element.getAttribute('title'),
          element.getAttribute('role'),
          textOf(element),
        ].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim().slice(0, 140);
      }

      function composedElements() {
        const output: Element[] = [];
        const queue = runtime.children(document.documentElement);
        let guard = 0;
        while (queue.length && guard < 5000) {
          const element = queue.shift() as Element;
          output.push(element);
          queue.push(...runtime.children(element));
          guard += 1;
        }
        return output;
      }

      const root = document.scrollingElement || document.documentElement;
      const elements = [root, ...composedElements().filter(isScrollable)];
      const seen = new Set<Element>();
      const output: Array<Omit<ScrollableArea, 'id'>> = [];
      for (const element of elements) {
        if (seen.has(element)) continue;
        seen.add(element);
        const rect = element === root
          ? { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight }
          : visibleRectOf(element);
        if (!rect) continue;
        const path = element === root ? 'document' : runtime.pathOf(element);
        if (!path) continue;
        const tag = element === root ? 'document' : element.tagName.toLowerCase();
        const role = element === root ? undefined : element.getAttribute('role') || undefined;
        output.push({
          path,
          tag,
          role,
          name: element === root ? 'page viewport' : nameOf(element),
          text: element === root ? undefined : textOf(element),
          rect,
          center: { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) },
          scroll: runtime.scrollState(element),
        });
      }
      return output
        .sort((a, b) => {
          const aPage = a.path === 'document' ? -1 : 0;
          const bPage = b.path === 'document' ? -1 : 0;
          if (aPage !== bPage) return aPage - bPage;
          return (b.rect.width * b.rect.height) - (a.rect.width * a.rect.height);
        })
        .slice(0, 30)
        .map((area, index) => ({ id: `S${index + 1}`, ...area }));
    });
    this.lastScrollableAreas = areas;
    return areas;
  }

  private finalizeInteractiveCandidates(
    mainCandidates: PageInteractiveCandidate[],
    frameCandidates: InteractiveCandidate[],
  ) {
    const combinedCandidates: InteractiveCandidate[] = [...mainCandidates, ...frameCandidates];
    const candidates = combinedCandidates
      .filter((candidate) => {
        if (candidate.framePath) return true;
        return !frameCandidates.some((frameCandidate) => this.rectContains(candidate.rect, frameCandidate.rect));
      })
      .sort((a, b) => this.compareCandidateOrder(a, b))
      .map((candidate, index) => ({
        ...candidate,
        id: `${index + 1}`,
      }));
    this.lastInteractiveCandidates = candidates;
    return candidates;
  }

  private async refreshInteractiveCandidates(options: { candidateTextQuery?: string } = {}) {
    await this.ensureBrowserPageRuntime();
    const mainCandidates = await this.activePage
      .evaluate(collectAiDomObservation, { includeInteractiveCandidates: true, requirePointerEvents: true, candidateTextQuery: options.candidateTextQuery })
      .then((observation) => observation.interactiveCandidates)
      .catch(() => [] as PageInteractiveCandidate[]);

    const frameCandidates = await this.refreshFrameInteractiveCandidates(options);
    return this.finalizeInteractiveCandidates(mainCandidates, frameCandidates);
  }

  private rectContains(
    outer: { x: number; y: number; width: number; height: number },
    inner: { x: number; y: number; width: number; height: number },
  ) {
    const tolerance = 2;
    return (
      inner.x >= outer.x - tolerance &&
      inner.y >= outer.y - tolerance &&
      inner.x + inner.width <= outer.x + outer.width + tolerance &&
      inner.y + inner.height <= outer.y + outer.height + tolerance
    );
  }

  private async refreshFrameInteractiveCandidates(options: { candidateTextQuery?: string } = {}): Promise<InteractiveCandidate[]> {
    const frames = this.activePage.frames().filter((frame) => frame !== this.activePage.mainFrame());
    const viewport = await this.getViewportMetrics().catch(() => ({ width: 0, height: 0, devicePixelRatio: 1 }));
    const all: InteractiveCandidate[] = [];

    for (const frame of frames) {
      const framePath = this.getFramePath(frame);
      if (!framePath) continue;

      const box = await frame.frameElement().then((handle) => handle.boundingBox()).catch(() => undefined);
      if (!box || box.width <= 2 || box.height <= 2) continue;

      await this.ensureBrowserPageRuntime(frame);
      const localCandidates = await frame
        .evaluate(collectAiDomObservation, { includeInteractiveCandidates: true, requirePointerEvents: true, candidateTextQuery: options.candidateTextQuery })
        .then((observation) => observation.interactiveCandidates)
        .catch(() => [] as PageInteractiveCandidate[]);

      for (const candidate of localCandidates) {
        const rect = {
          x: Math.round(box.x + candidate.rect.x),
          y: Math.round(box.y + candidate.rect.y),
          width: candidate.rect.width,
          height: candidate.rect.height,
        };
        const center = {
          x: Math.round(box.x + candidate.center.x),
          y: Math.round(box.y + candidate.center.y),
        };
        if (center.x < 0 || center.y < 0 || center.x >= viewport.width || center.y >= viewport.height) continue;
        all.push({
          ...candidate,
          id: '',
          rect,
          center,
          framePath,
          frameUrl: frame.url() || undefined,
        });
      }
    }

    return all;
  }


  private watchForPopup(page: Page) {
    const configuredWaitMs = this.options.popupWaitMs;
    const waitMs = typeof configuredWaitMs === 'number' && Number.isFinite(configuredWaitMs) && configuredWaitMs >= 0
      ? Math.min(3000, Math.floor(configuredWaitMs))
      : boundedNonNegativeIntegerEnv('BROWSER_POPUP_WAIT_MS', DEFAULT_BROWSER_POPUP_WAIT_MS, 3000, this.runtimeEnvironment());
    return {
      waitMs,
      popup: waitMs > 0
        ? page.waitForEvent('popup', { timeout: waitMs }).catch(() => undefined)
        : Promise.resolve(undefined),
    };
  }

  private async claimPopupPage(
    newPage: Page | undefined,
    timings?: Record<string, number>,
    selectionSequence = this.livePreviewExplicitPageSelectionSequence,
  ) {
    if (!newPage) return undefined;
    this.claimPage(newPage, { makeActive: false });
    await this.ensurePageGroup(newPage);
    if (selectionSequence !== this.livePreviewExplicitPageSelectionSequence) return newPage;
    await timedBrowserStep(timings, 'bringPopupToFrontMs', () => newPage.bringToFront().catch(() => undefined));
    if (
      selectionSequence === this.livePreviewExplicitPageSelectionSequence
      && !newPage.isClosed()
      && this.ownedPages.has(newPage)
    ) {
      this.page = newPage;
      this.notifyLivePreviewTabsChanged();
    }
    return newPage;
  }

  private async settlePopupAfterAction(popup: Promise<Page | undefined>, waitMs: number, timings?: Record<string, number>) {
    if (waitMs <= 0) return undefined;
    const selectionSequence = this.livePreviewExplicitPageSelectionSequence;
    const fastWaitMs = Math.min(waitMs, boundedNonNegativeIntegerEnv('BROWSER_POPUP_FAST_WAIT_MS', 250, 1000, this.runtimeEnvironment()));
    const newPage = await timedBrowserStep(timings, 'popupFastWaitMs', () => Promise.race([
      popup,
      sleep(fastWaitMs).then(() => undefined),
    ]));
    if (newPage) return this.claimPopupPage(newPage, timings, selectionSequence);
    void popup.then((latePage) => this.claimPopupPage(latePage, undefined, selectionSequence).catch(() => undefined));
    return undefined;
  }

  private compareCandidateOrder(a: InteractiveCandidate, b: InteractiveCandidate) {
    const frameCompare =
      (a.framePath || '').localeCompare(b.framePath || '') ||
      a.rect.y - b.rect.y ||
      a.rect.x - b.rect.x;
    if (a.framePath || b.framePath) {
      const sameFrame = (a.framePath || '') === (b.framePath || '');
      if (!sameFrame) return frameCompare;
    }
    const pathCompare = this.comparePathString(a.path, b.path);
    return pathCompare || a.rect.y - b.rect.y || a.rect.x - b.rect.x || a.rect.width * a.rect.height - b.rect.width * b.rect.height;
  }

  private comparePathString(a: string, b: string) {
    const ap = a.split('.').map((item) => Number(item));
    const bp = b.split('.').map((item) => Number(item));
    const length = Math.min(ap.length, bp.length);
    for (let index = 0; index < length; index += 1) {
      if (ap[index] !== bp[index]) return ap[index] - bp[index];
    }
    return ap.length - bp.length;
  }

  private getFramePath(frame: Frame) {
    const segments: number[] = [];
    let current: Frame | null = frame;
    while (current && current !== this.activePage.mainFrame()) {
      const parent: Frame | null = current.parentFrame();
      if (!parent) return undefined;
      const index = parent.childFrames().indexOf(current);
      if (index < 0) return undefined;
      segments.unshift(index);
      current = parent;
    }
    return segments.join('.');
  }

  private frameFromPath(pathValue?: string) {
    if (!pathValue) return this.activePage.mainFrame();
    const parts = String(pathValue).split('.').map((item) => Number(String(item).trim()));
    if (parts.some((item) => !Number.isInteger(item) || item < 0)) return undefined;
    let frame: Frame | undefined = this.activePage.mainFrame();
    for (const index of parts) {
      frame = frame.childFrames()[index];
      if (!frame) return undefined;
    }
    return frame;
  }

  private async elementHandleForDomPath(frame: Frame, pathValue: string, locatorCandidates: string[] = []) {
    for (const selector of locatorCandidates) {
      try {
        const locator = frame.locator(selector);
        if (await locator.count() !== 1) continue;
        const element = await locator.elementHandle();
        if (element) return element;
      } catch {
        // A stale or unsupported selector falls back to the generation DOM path.
      }
    }
    await this.ensureBrowserPageRuntime(frame);
    const handle = await frame.evaluateHandle((path) => {
      const runtime = (window as WindowWithAiDomRuntime).__aiDomRuntime;
      const element = runtime?.elementFromPath(path);
      return element ? runtime?.actionableTargetFor(element) || element : null;
    }, pathValue).catch(() => undefined);
    const element = handle?.asElement();
    if (!element) {
      await handle?.dispose().catch(() => undefined);
      return undefined;
    }
    return element;
  }

  private async elementHandleForDomReference(reference: DomNodeReference) {
    if (!reference.localRef) return undefined;
    const frame = reference.framePath ? this.frameFromPath(reference.framePath) : this.activePage.mainFrame();
    if (!frame) return undefined;
    await this.ensureBrowserPageRuntime(frame);
    const handle = await frame.evaluateHandle((ref) => {
      const runtime = (window as WindowWithAiDomRuntime).__aiDomRuntime;
      return runtime?.visibleDomElement(ref) || null;
    }, reference.localRef).catch(() => undefined);
    const element = handle?.asElement();
    if (!element) {
      await handle?.dispose().catch(() => undefined);
      return undefined;
    }
    return element as ElementHandle<Element>;
  }

  private async describeTopmostAtViewportPoint(x: number, y: number) {
    return this.activePage.evaluate(({ pointX, pointY }) => {
      if (pointX < 0 || pointY < 0 || pointX >= window.innerWidth || pointY >= window.innerHeight) {
        return `point outside viewport ${Math.round(pointX)},${Math.round(pointY)}`;
      }
      function describe(element: Element) {
        const tag = element.tagName.toLowerCase();
        const id = element.id ? `#${element.id}` : '';
        const cls = typeof element.className === 'string'
          ? element.className.split(/\s+/).filter(Boolean).slice(0, 4).map((item) => `.${item}`).join('')
          : '';
        const role = element.getAttribute('role') ? `[role="${element.getAttribute('role')}"]` : '';
        const text = ((element as HTMLElement).innerText || element.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);
        return `${tag}${id}${cls}${role}${text ? ` text="${text}"` : ''}`;
      }
      return (document.elementsFromPoint(pointX, pointY) as Element[])
        .filter((element) => !element.closest?.('#__ai_candidate_overlay__, #__ai_mouse_cursor__, #__ai_dom_export_control__'))
        .slice(0, 5)
        .map(describe)
        .join(' > ') || '[none]';
    }, { pointX: x, pointY: y }).catch(() => undefined);
  }

  private snapshotPageId(page: Page) {
    let id = this.snapshotPageIds.get(page);
    if (!id) {
      id = `p${++this.snapshotPageSequence}`;
      this.snapshotPageIds.set(page, id);
    }
    return id;
  }

  private snapshotUid(page: Page, identity: string) {
    const key = `${this.snapshotPageId(page)}:${identity}`;
    let entry = this.snapshotUidByIdentity.get(key);
    if (!entry) {
      entry = {
        uid: String(++this.snapshotUidSequence),
        lastSeenGeneration: this.snapshotGenerationSequence,
      };
      this.snapshotUidByIdentity.set(key, entry);
    } else {
      entry.lastSeenGeneration = this.snapshotGenerationSequence;
    }
    return entry.uid;
  }

  private pruneSnapshotUidMappings() {
    const retentionGenerations = boundedPositiveIntegerEnv('SNAPSHOT_UID_RETENTION_GENERATIONS', 12, 2, 200, this.runtimeEnvironment());
    const maxEntries = boundedPositiveIntegerEnv('SNAPSHOT_UID_MAX_ENTRIES', 20000, 1000, 200000, this.runtimeEnvironment());
    const oldestGeneration = Math.max(0, this.snapshotGenerationSequence - retentionGenerations);
    for (const [key, entry] of this.snapshotUidByIdentity) {
      if (entry.lastSeenGeneration < oldestGeneration) this.snapshotUidByIdentity.delete(key);
    }
    if (this.snapshotUidByIdentity.size <= maxEntries) return;
    const overflow = this.snapshotUidByIdentity.size - maxEntries;
    const oldest = [...this.snapshotUidByIdentity.entries()]
      .sort((left, right) => left[1].lastSeenGeneration - right[1].lastSeenGeneration)
      .slice(0, overflow);
    for (const [key] of oldest) this.snapshotUidByIdentity.delete(key);
  }

  private snapshotActionsForNode(node: SnapshotNodeWithUid) {
    const role = node.role.toLowerCase();
    const actions = new Set<string>();
    if (snapshotRoleIsActionable(role) || node.properties.actions) actions.add('click');
    if (node.properties.focusable) actions.add('focus');
    if (['textbox', 'searchbox', 'combobox', 'spinbutton'].includes(role)) {
      actions.add('focus');
      actions.add('type');
    }
    if (['slider', 'scrollbar'].includes(role)) actions.add('scroll');
    return [...actions];
  }

  private async collectSnapshotDomFallback(
    page: Page,
    frames: CapturedSnapshotFrame[],
    axNodes: SnapshotNodeWithUid[],
    playwrightFrames: Frame[],
  ) {
    type FallbackCandidate = {
      selector: string;
      role: string;
      name: string;
      description: string;
      value: string;
      url: string;
      properties: Record<string, string | number | boolean>;
      actions: string[];
      depth: number;
      actionable: boolean;
    };
    const hasPrimaryAxTree = axNodes.some((item) => item.source === 'ax');
    const duplicateName = (name: string, properties: Record<string, string | number | boolean> = {}) => {
      const readable = name.replace(/\p{Co}/gu, '').trim().toLowerCase();
      if (readable) return `name:${readable}`;
      const className = String(properties.class || '').trim().toLowerCase();
      const icon = String(properties.icon || '').trim().toLowerCase();
      return className || icon ? `marker:${className}|${icon}` : 'unnamed';
    };
    const remainingAxDuplicates = new Map<string, number>();
    for (const node of axNodes.filter((item) => item.actionable && !hasPrimaryAxTree)) {
      const key = `${node.frameId}:${node.role.toLowerCase()}:${duplicateName(node.name, node.properties)}`;
      remainingAxDuplicates.set(key, (remainingAxDuplicates.get(key) || 0) + 1);
    }
    const fallbackIdentities = new Set<string>();
    const fallbackNodes: SnapshotNodeWithUid[] = [];
    const usedFrameIds = new Set<string>();
    for (const [frameIndex, frame] of playwrightFrames.entries()) {
      const privateFrameId = (frame as unknown as { _id?: string })._id;
      let frameInfo = privateFrameId ? frames.find((item) => item.frameId === privateFrameId) : undefined;
      if (!frameInfo) {
        const frameUrl = snapshotFrameUrl(frame.url());
        frameInfo = frames.find((item) => (
          !usedFrameIds.has(item.frameId)
          && snapshotFrameUrl(item.url) === frameUrl
        ));
      }
      const framePath = frame === page.mainFrame() ? undefined : this.getFramePath(frame);
      if (!frameInfo) {
        frameInfo = {
          frameId: `dom-frame-${frameIndex}`,
          documentId: `dom-document-${frameIndex}`,
          parentFrameId: undefined,
          url: frame.url() || undefined,
          depth: framePath ? framePath.split('.').length : 0,
        };
        frames.push(frameInfo);
      }
      usedFrameIds.add(frameInfo.frameId);
      const includeSemanticFallback = Boolean(frameInfo.error) || !axNodes.some((node) => node.frameId === frameInfo.frameId);
      const candidates = await frame.evaluate((includeSemantic): FallbackCandidate[] => {
        const win = window as Window & { __aiGetEventListenerTypes?: (target: EventTarget) => string[] };
        const flatParent = (element: Element): Element | null => {
          if (element.parentElement) return element.parentElement;
          const root = element.getRootNode();
          return root instanceof ShadowRoot ? root.host : null;
        };
        const selectorFor = (element: Element) => {
          const id = element.getAttribute('id');
          if (id) return `#${CSS.escape(id)}`;
          for (const attribute of ['data-testid', 'data-test', 'name']) {
            const value = element.getAttribute(attribute);
            if (value) return `${element.tagName.toLowerCase()}[${attribute}="${CSS.escape(value)}"]`;
          }
          const parts: string[] = [];
          let current: Element | null = element;
          while (current && parts.length < 10) {
            const tag = current.tagName.toLowerCase();
            const parent = flatParent(current);
            if (!parent) {
              parts.unshift(tag);
              break;
            }
            const siblings = Array.from(parent.children).filter((child) => child.tagName === current!.tagName);
            const index = Math.max(1, siblings.indexOf(current) + 1);
            parts.unshift(`${tag}:nth-of-type(${index})`);
            current = parent;
          }
          return parts.join(' > ');
        };
        const roleFor = (element: Element) => {
          const explicit = element.getAttribute('role');
          if (explicit) return explicit.toLowerCase();
          const tag = element.tagName.toLowerCase();
          if (tag === 'a') return 'link';
          if (tag === 'button') return 'button';
          if (tag === 'select') return 'combobox';
          if (tag === 'textarea') return 'textbox';
          if (tag === 'input') {
            const type = (element.getAttribute('type') || 'text').toLowerCase();
            if (type === 'checkbox') return 'checkbox';
            if (type === 'radio') return 'radio';
            if (['button', 'submit', 'reset'].includes(type)) return 'button';
            return 'textbox';
          }
          if (/^h[1-6]$/.test(tag)) return 'heading';
          if (tag === 'p') return 'paragraph';
          if (tag === 'li') return 'listitem';
          if (tag === 'tr') return 'row';
          if (tag === 'th') return 'columnheader';
          if (tag === 'td') return 'cell';
          if (tag === 'img') return 'image';
          if (tag === 'nav') return 'navigation';
          if (tag === 'main') return 'main';
          if (tag === 'form') return 'form';
          return 'generic';
        };
        const normalize = (value: unknown) => String(value || '').replace(/\s+/g, ' ').trim();
        const referencedText = (element: Element, attribute: string) => normalize(
          (element.getAttribute(attribute) || '')
            .split(/\s+/)
            .filter(Boolean)
            .map((id) => document.getElementById(id)?.textContent || '')
            .join(' '),
        );
        const associatedLabel = (element: Element) => {
          const field = element as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
          const labels = 'labels' in field && field.labels ? Array.from(field.labels) : [];
          const closest = element.closest('label');
          if (closest && !labels.includes(closest as HTMLLabelElement)) labels.push(closest as HTMLLabelElement);
          return normalize(labels.map((label) => label.textContent || '').join(' '));
        };
        const classDescriptor = (tag: string, className: string) => {
          const tokens = normalize(className).split(/\s+/).filter(Boolean);
          return tokens.length ? `${tag.toLowerCase()}.${tokens.join('.')}` : '';
        };
        const embeddedSvgIcons = (element: Element) => {
          const icons = Array.from(element.querySelectorAll('svg[class]'))
            .map((icon) => classDescriptor('svg', icon.getAttribute('class') || ''))
            .filter(Boolean);
          return [...new Set(icons)].slice(0, 4).join(', ');
        };
        const accessibleName = (element: Element, role: string, directText: string) => {
          const tag = element.tagName.toLowerCase();
          const type = (element.getAttribute('type') || '').toLowerCase();
          const labelledBy = referencedText(element, 'aria-labelledby');
          if (labelledBy) return labelledBy;
          const ariaLabel = normalize(element.getAttribute('aria-label'));
          if (ariaLabel) return ariaLabel;
          const label = associatedLabel(element);
          if (label) return label;
          if (tag === 'img') {
            const alt = normalize(element.getAttribute('alt'));
            if (alt) return alt;
          }
          const text = normalize(element.textContent || directText);
          if (text && (role !== 'generic' || ['a', 'button', 'label', 'summary'].includes(tag))) return text;
          if (tag === 'input' && ['button', 'submit', 'reset'].includes(type)) {
            const buttonValue = normalize((element as HTMLInputElement).value);
            if (buttonValue) return buttonValue;
          }
          return normalize(
            element.getAttribute('placeholder')
            || element.getAttribute('title')
            || element.getAttribute('name')
            || directText,
          );
        };
        const readable = (value: unknown) => normalize(String(value || '').replace(/\p{Co}/gu, ' '));
        const unnamedActionContext = (element: Element, role: string) => {
          const row = element.closest('tr,[role="row"]');
          const rowText = readable(row?.textContent).slice(0, 180);
          const column = element.closest('th,[role="columnheader"]');
          const columnText = readable(column?.textContent).slice(0, 120);
          if (role === 'checkbox' && rowText) return `[上下文] 选择：${rowText}`;
          if (role === 'checkbox' && columnText) return `[上下文] ${columnText}列全选`;
          if (columnText) return `[无标签控件：${columnText}列]`;
          if (rowText) return `[无标签控件：${rowText}行]`;
          let current: Element | null = element.parentElement;
          for (let hops = 0; current && hops < 10; hops += 1) {
            if (['body', 'html'].includes(current.tagName.toLowerCase())) break;
            const text = readable(
              current.getAttribute('aria-label')
              || current.getAttribute('title')
              || current.textContent,
            ).slice(0, 120);
            if (text) return `[无标签控件：${text}]`;
            current = flatParent(current);
          }
          const title = readable(document.title).slice(0, 100);
          return title ? `[无标签页面控件：${title}]` : '[无标签页面控件]';
        };
        const stateProperties = (element: Element) => {
          const field = element as unknown as Record<string, unknown>;
          const properties: Record<string, string | number | boolean> = {};
          const booleanProperties = ['checked', 'disabled', 'multiple', 'readOnly', 'required', 'selected'] as const;
          for (const property of booleanProperties) {
            if (property in field && Boolean(field[property])) {
              properties[property === 'readOnly' ? 'readonly' : property] = true;
            }
          }
          for (const [attribute, property] of [
            ['aria-checked', 'checked'],
            ['aria-disabled', 'disabled'],
            ['aria-expanded', 'expanded'],
            ['aria-invalid', 'invalid'],
            ['aria-pressed', 'pressed'],
            ['aria-readonly', 'readonly'],
            ['aria-required', 'required'],
            ['aria-selected', 'selected'],
          ] as const) {
            const value = element.getAttribute(attribute);
            if (value !== null && value !== 'false') properties[property] = value === 'true' ? true : value;
          }
          return properties;
        };
        const results: FallbackCandidate[] = [];
        const stack = Array.from(document.children).reverse().map((element) => ({ element, depth: 0 }));
        while (stack.length) {
          const { element, depth } = stack.pop()!;
          const style = getComputedStyle(element);
          if (style.display === 'none') continue;
          const tag = element.tagName.toLowerCase();
          if (['head', 'script', 'style', 'noscript', 'template', 'meta', 'link'].includes(tag)) continue;
          const children = [
            ...Array.from(element.children),
            ...(element.shadowRoot ? Array.from(element.shadowRoot.children) : []),
          ];
          for (let childIndex = children.length - 1; childIndex >= 0; childIndex -= 1) {
            stack.push({ element: children[childIndex], depth: depth + 1 });
          }
          if (style.visibility === 'hidden' || style.visibility === 'collapse') continue;
          const rect = element.getBoundingClientRect();
          const eventTypes = win.__aiGetEventListenerTypes?.(element) || [];
          const actions = new Set<string>();
          const role = roleFor(element);
          const inputType = tag === 'input' ? (element.getAttribute('type') || 'text').toLowerCase() : '';
          const roleSupportsClick = new Set([
            'button', 'checkbox', 'gridcell', 'link', 'listbox', 'menuitem', 'menuitemcheckbox',
            'menuitemradio', 'option', 'radio', 'scrollbar', 'slider', 'switch', 'tab', 'treeitem',
          ]).has(role);
          if (
            tag === 'a'
            || tag === 'button'
            || (tag === 'input' && ['button', 'checkbox', 'color', 'file', 'image', 'radio', 'range', 'reset', 'submit'].includes(inputType))
            || element.hasAttribute('onclick')
            || typeof (element as HTMLElement).onclick === 'function'
            || eventTypes.some((event) => ['click', 'mousedown', 'pointerdown'].includes(event))
            || element.hasAttribute('data-action')
            || element.hasAttribute('data-click')
            || roleSupportsClick
          ) actions.add('click');
          if (
            tag === 'textarea'
            || (tag === 'input' && !['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit'].includes(inputType))
            || element.getAttribute('contenteditable') === 'true'
            || ['textbox', 'searchbox', 'spinbutton'].includes(role)
          ) {
            actions.add('focus');
            actions.add('type');
          }
          if (tag === 'select' || role === 'combobox') {
            actions.add('click');
            actions.add('focus');
          }
          if (element.hasAttribute('tabindex') && !['list', 'listitem', 'row', 'rowgroup', 'table'].includes(role)) {
            actions.add('focus');
          }
          const properties = stateProperties(element);
          const actionable = actions.size > 0
            && properties.disabled !== true
            && style.pointerEvents !== 'none'
            && rect.width > 0
            && rect.height > 0;
          const representedByAx = ['a', 'button', 'input', 'select', 'textarea', 'summary'].includes(tag)
            || [
              'button', 'checkbox', 'combobox', 'gridcell', 'link', 'listbox', 'menuitem', 'menuitemcheckbox',
              'menuitemradio', 'option', 'radio', 'scrollbar', 'searchbox', 'slider', 'spinbutton', 'switch', 'tab',
              'textbox', 'treeitem',
            ].includes(role);
          if (!includeSemantic && representedByAx) continue;
          const directText = Array.from(element.childNodes)
            .filter((node) => node.nodeType === Node.TEXT_NODE)
            .map((node) => node.textContent || '')
            .join(' ')
            .replace(/\s+/g, ' ')
            .trim();
          const semantic = includeSemantic && (role !== 'generic' || directText.length > 0);
          if (!actionable && !semantic) continue;
          const name = accessibleName(element, role, directText).slice(0, 300);
          if (actionable && !readable(name)) {
            const className = normalize(element.getAttribute('class') || '').slice(0, 300);
            const icon = embeddedSvgIcons(element);
            if (className) properties.class = className;
            if (icon) properties.icon = icon;
          }
          const description = name ? '' : unnamedActionContext(element, role);
          const field = element as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
          const rawValue = ['input', 'select', 'textarea'].includes(tag) ? normalize(field.value).slice(0, 300) : '';
          const sensitiveInput = ['input', 'textarea'].includes(tag) && (
            inputType === 'password'
            || /(?:^|\s)(?:current-password|new-password|one-time-code)(?:\s|$)/i.test(element.getAttribute('autocomplete') || '')
            || element.getAttribute('data-webpilot-sensitive-input') === 'true'
          );
          const value = sensitiveInput && rawValue ? '[redacted]' : rawValue;
          const url = tag === 'a' ? String((element as HTMLAnchorElement).href || '') : '';
          if (!name && !actionable) continue;
          results.push({
            selector: selectorFor(element),
            role,
            name,
            description,
            value,
            url,
            properties,
            actions: [...actions],
            depth: Math.min(64, depth),
            actionable,
          });
        }
        return results.slice(0, 2000);
      }, includeSemanticFallback).catch(() => [] as FallbackCandidate[]);

      for (const candidate of candidates) {
        const duplicateKey = `${frameInfo.frameId}:${candidate.role.toLowerCase()}:${duplicateName(candidate.name, candidate.properties)}`;
        const remainingDuplicates = remainingAxDuplicates.get(duplicateKey) || 0;
        if (remainingDuplicates > 0) {
          remainingAxDuplicates.set(duplicateKey, remainingDuplicates - 1);
          continue;
        }
        const identity = `${frameInfo.documentId}:${frameInfo.frameId}:dom:${candidate.selector}`;
        if (fallbackIdentities.has(identity)) continue;
        const node: SnapshotNodeWithUid = {
          identity,
          uid: this.snapshotUid(page, identity),
          source: 'dom',
          selector: candidate.selector,
          framePath,
          frameId: frameInfo.frameId,
          documentId: frameInfo.documentId,
          frameUrl: frameInfo.url,
          frameDepth: frameInfo.depth,
          axNodeId: `dom:${candidate.selector}`,
          childAxNodeIds: [],
          depth: candidate.depth,
          ignored: false,
          role: candidate.role,
          name: candidate.name,
          description: candidate.description,
          value: candidate.value,
          url: candidate.url,
          properties: candidate.properties,
          actionable: candidate.actionable,
          actions: candidate.actions,
        };
        fallbackNodes.push(node);
        fallbackIdentities.add(identity);
      }
    }
    return fallbackNodes;
  }

  private async buildSnapshotGeneration(retryAfterMutation = false): Promise<SnapshotGeneration> {
    const startedAt = Date.now();
    const page = this.activePage;
    const navigationSequenceBefore = this.navigationSequenceByPage.get(page) || 0;
    const id = `snapshot-${++this.snapshotGenerationSequence}`;
    const visibleFrameTargets = await this.snapshotFrameTargets();
    const mutationEpochsBefore = await this.readSnapshotMutationEpochs(visibleFrameTargets);
    const visiblePlaywrightFrames = visibleFrameTargets.map((target) => target.frame);
    const allowedFrameIds = new Set(visiblePlaywrightFrames
      .map((frame) => (frame as unknown as { _id?: string })._id)
      .filter((frameId): frameId is string => Boolean(frameId)));
    const framePathById = new Map(visiblePlaywrightFrames.map((frame) => [
      (frame as unknown as { _id?: string })._id || '',
      frame === page.mainFrame() ? undefined : this.getFramePath(frame),
    ]));
    let frames: CapturedSnapshotFrame[];
    let primaryNodes: SnapshotNodeWithUid[];
    let skippedFrameCount = 0;
    let captureAxMs = 0;
    let captureDomMs = 0;
    let frameTreeMs = 0;
    let axTreeMs = 0;
    let axEnrichmentMs = 0;
    let captureSource: SnapshotGeneration['captureSource'] = 'dom-snapshot';
    try {
      const capturedDom = await captureDomSnapshot(page);
      frames = capturedDom.frames.filter((frame) => !allowedFrameIds.size || allowedFrameIds.has(frame.frameId));
      primaryNodes = capturedDom.nodes
        .filter((node) => !allowedFrameIds.size || allowedFrameIds.has(node.frameId))
        .map((node): SnapshotNodeWithUid => ({
          ...node,
          uid: this.snapshotUid(page, node.identity),
          framePath: framePathById.get(node.frameId),
        }));
      skippedFrameCount = capturedDom.skippedFrames.length;
      captureDomMs = capturedDom.timings.domSnapshotMs;
      frameTreeMs = capturedDom.timings.frameTreeMs;
      axEnrichmentMs = capturedDom.timings.axEnrichmentMs;
    } catch {
      captureSource = 'full-ax-fallback';
      const capturedAx = await captureAxSnapshot(page, allowedFrameIds.size ? allowedFrameIds : undefined);
      frames = capturedAx.frames;
      primaryNodes = capturedAx.nodes.map((node): SnapshotNodeWithUid => ({
        ...node,
        uid: this.snapshotUid(page, node.identity),
        source: 'ax',
        framePath: framePathById.get(node.frameId),
        actions: this.snapshotActionsForNode({ ...node, uid: '' }),
      }));
      skippedFrameCount = capturedAx.skippedFrames.length;
      captureAxMs = capturedAx.timings.totalMs;
      frameTreeMs = capturedAx.timings.frameTreeMs;
      axTreeMs = capturedAx.timings.axTreeMs;
    }
    const fallbackStartedAt = Date.now();
    const domFallback = await this.collectSnapshotDomFallback(page, frames, primaryNodes, visiblePlaywrightFrames);
    const domFallbackMs = Date.now() - fallbackStartedAt;
    const nodes = [...primaryNodes, ...domFallback];
    const views = buildSnapshotViews(frames, nodes);
    const references = new Map<string, SnapshotReference>();
    for (const node of nodes) {
      references.set(node.uid, {
        uid: node.uid,
        generationId: id,
        page,
        documentId: node.documentId,
        frameId: node.frameId,
        framePath: node.framePath,
        frameUrl: node.frameUrl,
        axNodeId: node.axNodeId,
        backendDOMNodeId: node.backendDOMNodeId,
        selector: node.selector,
        role: node.role,
        name: node.name || node.description || node.value,
        url: node.url || undefined,
        actionable: node.actionable,
        actions: node.actions || this.snapshotActionsForNode(node),
      });
    }
    const mutationEpochs = await this.readSnapshotMutationEpochs(visibleFrameTargets);
    const navigationSequence = this.navigationSequenceByPage.get(page) || 0;
    const mutationChangedDuringCapture = Object.keys(mutationEpochsBefore).length !== Object.keys(mutationEpochs).length
      || Object.keys(mutationEpochs).some((key) => mutationEpochs[key] !== mutationEpochsBefore[key]);
    if ((mutationChangedDuringCapture || navigationSequence !== navigationSequenceBefore) && !retryAfterMutation) {
      return this.buildSnapshotGeneration(true);
    }
    this.pruneSnapshotUidMappings();
    return {
      id,
      createdAt: new Date().toISOString(),
      page,
      url: page.url(),
      navigationSequence,
      frames,
      references,
      views,
      nodeCount: nodes.length,
      actionableCount: nodes.filter((node) => node.actionable).length,
      skippedFrameCount,
      captureSource,
      mutationEpochs,
      timings: {
        totalMs: Date.now() - startedAt,
        captureAxMs,
        captureDomMs,
        frameTreeMs,
        axTreeMs,
        axEnrichmentMs,
        domFallbackMs,
      },
    };
  }

  private async ensureSnapshotGeneration(refresh = false) {
    const page = this.activePage;
    if (!refresh && this.snapshotGeneration?.page === page && this.snapshotGeneration.url === page.url()) {
      const changed = await this.snapshotMutationChanged(this.snapshotGeneration).catch(() => true);
      if (!changed) return this.snapshotGeneration;
    }
    if (!refresh && this.snapshotGenerationPromise) return this.snapshotGenerationPromise;
    if (refresh && this.snapshotGenerationPromise) await this.snapshotGenerationPromise.catch(() => undefined);
    const promise = this.buildSnapshotGeneration();
    this.snapshotGenerationPromise = promise;
    try {
      const generation = await promise;
      this.snapshotGeneration = generation;
      return generation;
    } finally {
      if (this.snapshotGenerationPromise === promise) this.snapshotGenerationPromise = undefined;
    }
  }

  private invalidateSnapshotGeneration() {
    this.snapshotGeneration = undefined;
    this.snapshotGenerationPromise = undefined;
  }

  private snapshotMutationKey(target: { frame: Frame; framePath?: string }) {
    return target.framePath || 'main';
  }

  private async readSnapshotMutationEpochs(
    targets?: Array<{ frame: Frame; framePath?: string; frameUrl?: string }>,
  ) {
    const frameTargets = targets || await this.snapshotFrameTargets();
    const entries = await mapWithConcurrency(frameTargets, this.snapshotFrameConcurrency(), async (target) => {
      await this.ensureBrowserPageRuntime(target.frame);
      const state = await target.frame.evaluate(() => (
        (window as WindowWithAiDomRuntime).__aiDomMutationState || { epoch: 0, lastMutationAt: 0 }
      )).catch(() => ({ epoch: -1, lastMutationAt: 0 }));
      return [this.snapshotMutationKey(target), state.epoch] as const;
    });
    return Object.fromEntries(entries);
  }

  private async snapshotMutationChanged(generation: SnapshotGeneration) {
    if (generation.page !== this.activePage || generation.url !== this.activePage.url()) return true;
    if (generation.navigationSequence !== (this.navigationSequenceByPage.get(this.activePage) || 0)) return true;
    const current = await this.readSnapshotMutationEpochs();
    const previousKeys = Object.keys(generation.mutationEpochs);
    const currentKeys = Object.keys(current);
    if (previousKeys.length !== currentKeys.length) return true;
    return currentKeys.some((key) => current[key] !== generation.mutationEpochs[key]);
  }

  private async readNavigationDomStabilitySample(): Promise<NavigationDomStabilitySample> {
    const frameTargets = await this.snapshotFrameTargets();
    const entries = await mapWithConcurrency(frameTargets, this.snapshotFrameConcurrency(), async (target) => {
      await this.ensureBrowserPageRuntime(target.frame);
      const state = await target.frame.evaluate(() => {
        const mutation = (window as WindowWithAiDomRuntime).__aiDomMutationState;
        return {
          url: window.location.href,
          readyState: document.readyState,
          epoch: Number(mutation?.epoch || 0),
          lastMutationAt: Number(mutation?.lastMutationAt || 0),
        };
      }).catch(() => undefined);
      if (!state) return undefined;
      return {
        key: this.snapshotMutationKey(target),
        url: snapshotFrameUrl(state.url),
        readyState: state.readyState,
        epoch: state.epoch,
        lastMutationAt: state.lastMutationAt,
      };
    });
    if (entries.some((entry) => !entry)) return { ready: false, signature: '' };
    const resolved = entries.filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));
    return {
      ready: resolved.length > 0 && resolved.every((entry) => entry.readyState !== 'loading'),
      signature: JSON.stringify(resolved),
    };
  }

  private async waitForNavigationDomStability(): Promise<NavigationDomStabilityResult | undefined> {
    const quietMs = boundedNonNegativeIntegerEnv(
      'BROWSER_NAVIGATION_DOM_QUIET_MS',
      DEFAULT_BROWSER_NAVIGATION_DOM_QUIET_MS,
      2000,
      this.runtimeEnvironment(),
    );
    const timeoutMs = boundedNonNegativeIntegerEnv(
      'BROWSER_NAVIGATION_DOM_STABILITY_TIMEOUT_MS',
      DEFAULT_BROWSER_NAVIGATION_DOM_STABILITY_TIMEOUT_MS,
      5000,
      this.runtimeEnvironment(),
    );
    if (quietMs === 0 || timeoutMs === 0) return undefined;

    const startedAt = Date.now();
    let stableSince: number | undefined;
    let previousSignature: string | undefined;
    while (Date.now() - startedAt < timeoutMs) {
      const remainingBeforeSampleMs = timeoutMs - (Date.now() - startedAt);
      if (remainingBeforeSampleMs <= 0) break;
      let sampleDeadline: ReturnType<typeof setTimeout> | undefined;
      const sample = await Promise.race([
        this.readNavigationDomStabilitySample().catch(() => ({ ready: false, signature: '' })),
        new Promise<undefined>((resolve) => {
          sampleDeadline = setTimeout(() => resolve(undefined), remainingBeforeSampleMs);
        }),
      ]);
      if (sampleDeadline) clearTimeout(sampleDeadline);
      if (!sample) break;
      const sampledAt = Date.now();
      if (!sample.ready) {
        previousSignature = undefined;
        stableSince = undefined;
      } else if (sample.signature !== previousSignature) {
        previousSignature = sample.signature;
        stableSince = sampledAt;
      } else if (stableSince !== undefined && sampledAt - stableSince >= quietMs) {
        return { stable: true, waitedMs: sampledAt - startedAt, quietMs, timeoutMs };
      }

      const remainingMs = timeoutMs - (Date.now() - startedAt);
      if (remainingMs <= 0) break;
      await sleep(Math.min(BROWSER_NAVIGATION_DOM_STABILITY_POLL_MS, remainingMs));
    }
    return { stable: false, waitedMs: Date.now() - startedAt, quietMs, timeoutMs };
  }

  private snapshotViewText(generation: SnapshotGeneration, mode: SnapshotView) {
    const content = generation.views[mode].map((record) => record.line).join('\n');
    if (content) return content;
    if (mode === 'actionable') return '[no actionable accessibility nodes in the current page snapshot]';
    if (mode === 'text') return '[no accessible page text in the current snapshot]';
    return '[empty semantic DOM snapshot]';
  }

  private snapshotObservationViews(generation: SnapshotGeneration): BrowserSnapshotViews {
    return {
      defaultType: 'actionable',
      actionable: this.snapshotViewText(generation, 'actionable'),
      full: this.snapshotViewText(generation, 'full'),
      text: this.snapshotViewText(generation, 'text'),
    };
  }

  currentSnapshotObservationViews() {
    const generation = this.snapshotGeneration;
    if (!generation || generation.page !== this.activePage || generation.url !== this.activePage.url()) return undefined;
    return this.snapshotObservationViews(generation);
  }


  private async readInteractionCounts(): Promise<BrowserInteractionCounts> {
    const frames = this.actionFrames();
    const records = await Promise.all(frames.map((frame) => frame.evaluate(() => {
      const state = (window as Window & {
        __aiDomMutationState?: { interactionCounts?: Record<string, number> };
      }).__aiDomMutationState;
      return state?.interactionCounts || {};
    }).catch(() => ({} as BrowserInteractionCounts))));
    const totals: BrowserInteractionCounts = {};
    for (const record of records) {
      for (const [type, count] of Object.entries(record)) {
        totals[type] = (totals[type] || 0) + Number(count || 0);
      }
    }
    return totals;
  }

  private interactionDelta(before: BrowserInteractionCounts, after: BrowserInteractionCounts, ...types: string[]) {
    return types.reduce((total, type) => total + Math.max(0, (after[type] || 0) - (before[type] || 0)), 0);
  }

  private async completeVerifiedAction(
    actual: string,
    previousGeneration: SnapshotGeneration | undefined,
    verify: () => Promise<BrowserActionVerification>,
    clickTimings?: BrowserClickTiming,
  ): Promise<BrowserActionResult> {
    if (clickTimings) {
      await timeBrowserClickStage(clickTimings, 'postActionSettleMs', () => this.activePage.waitForTimeout(40).catch(() => undefined));
    } else {
      await this.activePage.waitForTimeout(40).catch(() => undefined);
    }
    let verification: BrowserActionVerification;
    try {
      verification = clickTimings
        ? await timeBrowserClickStage(clickTimings, 'verificationMs', verify)
        : await verify();
    } catch (error) {
      verification = { ok: false, detail: `verification failed: ${unknownErrorMessage(error)}` };
    }
    const result = await this.completeActionWithDomChanges(
      `${actual} Post-action check: ${verification.detail}`,
      previousGeneration,
      { clickTimings },
    );
    const domChanges = result.domChanges;
    const observableStateChanged = Boolean(
      domChanges
      && (
        domChanges.added.length
        || domChanges.updated.length
        || domChanges.removed.length
        || domChanges.observation
          && ['opened', 'closed', 'changed'].includes(domChanges.observation.surfaceTransition)
      ),
    ) || /Navigation changed the document\./.test(result.summary || result.actual || '');
    const verificationPassed = verification.ok || observableStateChanged;
    const verificationDetail = observableStateChanged && !verification.ok
      ? `${verification.detail} A concrete DOM, active-surface, or navigation state change was observed.`
      : verification.detail;
    result.verification = {
      status: verificationPassed ? 'passed' : 'failed',
      detail: verificationDetail,
    };
    return result;
  }

  private async readScrollPosition(
    locator: Locator | undefined,
    point?: { x: number; y: number },
  ): Promise<BrowserScrollPosition | undefined> {
    const read = (start: Element | null): BrowserScrollPosition | undefined => {
      const describe = (element: Element) => {
        const tag = element.tagName.toLowerCase();
        return `${tag}${element.id ? `#${element.id}` : ''}`;
      };
      let current = start;
      while (current) {
        const element = current as HTMLElement;
        if (element.scrollHeight > element.clientHeight || element.scrollWidth > element.clientWidth) {
          return { descriptor: describe(element), left: element.scrollLeft, top: element.scrollTop };
        }
        current = current.parentElement;
      }
      const scrolling = document.scrollingElement;
      if (!scrolling) return undefined;
      return {
        descriptor: describe(scrolling),
        left: scrolling.scrollLeft,
        top: scrolling.scrollTop,
      };
    };
    if (locator) return locator.evaluate(read).catch(() => undefined);
    return this.activePage.evaluate(({ x, y }): BrowserScrollPosition | undefined => {
      const describe = (element: Element) => `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ''}`;
      let current = document.elementFromPoint(x, y);
      while (current) {
        const element = current as HTMLElement;
        if (element.scrollHeight > element.clientHeight || element.scrollWidth > element.clientWidth) {
          return { descriptor: describe(element), left: element.scrollLeft, top: element.scrollTop };
        }
        current = current.parentElement;
      }
      const scrolling = document.scrollingElement;
      return scrolling
        ? { descriptor: describe(scrolling), left: scrolling.scrollLeft, top: scrolling.scrollTop }
        : undefined;
    }, point || { x: 1, y: 1 }).catch(() => undefined);
  }

  private async editableValue(locator?: Locator, handle?: ElementHandle<Element>) {
    const read = (element: Element) => {
      const field = element as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
      return 'value' in field ? String(field.value) : String(element.textContent || '');
    };
    if (handle) return handle.evaluate(read).catch(() => undefined);
    if (locator) return locator.evaluate(read).catch(() => undefined);
    return undefined;
  }

  private async setEditableTextSelection(
    locator: Locator | undefined,
    handle: ElementHandle<Element> | undefined,
    spec: BrowserTextSelectionSpec,
  ) {
    const before = handle
      ? await handle.evaluate(readEditableText)
      : locator
        ? await locator.evaluate(readEditableText)
        : undefined;
    if (before === undefined) throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'The editable target no longer resolves to a live element.');
    const selection = resolveEditableTextSelection(before, spec);
    const range = { direction: selection.direction, end: selection.end, start: selection.start };
    if (handle) await handle.evaluate(applyEditableTextSelection, range);
    else if (locator) await locator.evaluate(applyEditableTextSelection, range);
    return selection;
  }

  private async hasFocusedNativeSelect() {
    for (const frame of this.activePage.frames()) {
      const focused = await frame.evaluate(() => document.activeElement instanceof HTMLSelectElement).catch(() => false);
      if (focused) return true;
    }
    return false;
  }

  private async viewportDragTarget(page: Page, x: number, y: number, source: boolean) {
    const handle = await page.evaluateHandle(({ pointX, pointY, dragSource }) => {
      const hit = document.elementFromPoint(pointX, pointY);
      return dragSource ? hit?.closest('[draggable="true"]') || hit : hit;
    }, { pointX: x, pointY: y, dragSource: source }).catch(() => undefined);
    const element = handle?.asElement() as ElementHandle<Element> | null | undefined;
    if (!element) await handle?.dispose().catch(() => undefined);
    return element || undefined;
  }

  private async dispatchHtml5Drag(
    page: Page,
    source: Locator | ElementHandle<Element>,
    destination: Locator | ElementHandle<Element>,
  ) {
    const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
    try {
      await source.dispatchEvent('dragstart', { dataTransfer });
      await destination.dispatchEvent('dragenter', { dataTransfer });
      await destination.dispatchEvent('dragover', { dataTransfer });
      await destination.dispatchEvent('drop', { dataTransfer });
      await source.dispatchEvent('dragend', { dataTransfer });
    } finally {
      await dataTransfer.dispose();
    }
  }

  private async completeActionWithDomChanges(
    actual: string,
    previousGeneration: SnapshotGeneration | undefined,
    options: { postNavigation?: boolean; invalidateSnapshotCursor?: boolean; clickTimings?: BrowserClickTiming } = {},
  ): Promise<BrowserActionResult> {
    this.lastScreenshotMetrics = undefined;
    // A cursor represents one immutable pre-action DOM baseline. Even an
    // action with no observed mutation can change focus, overlays, or state.
    if (options.invalidateSnapshotCursor !== false) this.domObservationPagination = undefined;
    try {
      const currentPage = this.activePage;
      const postNavigation = options.postNavigation === true || Boolean(previousGeneration && (
        previousGeneration.page !== currentPage
        || snapshotFrameUrl(previousGeneration.url) !== snapshotFrameUrl(currentPage.url())
        || previousGeneration.navigationSequence !== (this.navigationSequenceByPage.get(currentPage) || 0)
      ));
      const stability = postNavigation
        ? options.clickTimings
          ? await timeBrowserClickStage(options.clickTimings, 'navigationDomStabilityMs', () => this.waitForNavigationDomStability())
          : await this.waitForNavigationDomStability()
        : undefined;
      const stabilityNote = !stability
        ? ''
        : stability.stable
          ? ` Navigation DOM stabilized for ${stability.quietMs}ms after ${stability.waitedMs}ms.`
          : ` Navigation DOM stability wait reached the ${stability.timeoutMs}ms cap; continuing with the current DOM.`;
      if (postNavigation) {
        this.invalidateSnapshotGeneration();
        this.lastDomNodeReferences.clear();
        this.domVisiblePublicIdByFrameLocalRef.clear();
        this.domVisibleSnapshotKey = undefined;
        this.domVisibleObservationId = undefined;
        this.domVisibleExposedReferenceIds.clear();
        const observation = await this.readPageObservation().catch(() => undefined);
        const result = {
          ok: true,
          actual: `${actual}${stabilityNote} Navigation changed the document. DOM UID registry was cleared; call takeSnapshot when you need targets in the new document.`,
          ...(observation ? { observation } : {}),
        };
        if (options.clickTimings) {
          options.clickTimings.domChangesMs = 0;
          await timeBrowserClickStage(options.clickTimings, 'journalResetMs', () => this.resetInterActionChangeJournal());
        } else {
          await this.resetInterActionChangeJournal();
        }
        return result;
      }
      const changes = options.clickTimings
        ? await timeBrowserClickStage(options.clickTimings, 'domChangesMs', () => this.readDomChanges())
        : await this.readDomChanges();
      const validationErrors = changes.domChanges?.extra.validationErrors || [];
      const validationNote = validationErrors.length
        ? ` Post-action form validation failed: ${validationErrors.slice(0, 3).join(' | ')}. Treat this operation as failed; fix the stated fields before continuing.`
        : '';
      const result = {
        ok: validationErrors.length === 0,
        actual: `${actual}${stabilityNote}${validationNote}`,
        snapshotId: changes.snapshotId,
        observation: changes.observation,
        domChanges: changes.domChanges,
      };
      if (options.clickTimings) {
        await timeBrowserClickStage(options.clickTimings, 'journalResetMs', () => this.resetInterActionChangeJournal());
      } else {
        await this.resetInterActionChangeJournal();
      }
      return result;
    } catch (error) {
      const result = {
        ok: true,
        actual: `${actual} DOM incremental change read was unavailable: ${unknownErrorMessage(error)}. Call takeSnapshot if fresh page state is required.`,
      };
      await this.resetInterActionChangeJournal().catch(() => undefined);
      return result;
    }
  }

  async readSnapshotSlice(options: {
    cursorIndex?: number;
    maxChars?: number;
    refresh?: boolean;
    mode?: SnapshotView;
  } = {}) {
    return this.withSessionOperation(async () => {

    const startedAt = Date.now();
    const mode = options.mode === 'full' || options.mode === 'text' ? options.mode : 'actionable';
    const maxChars = Math.max(20000, Math.floor(Number(options.maxChars) || 20000));
    const startIndex = Math.max(0, Math.floor(Number(options.cursorIndex) || 0));
    const generation = await this.ensureSnapshotGeneration(options.refresh === true);
    const records = generation.views[mode];
    const lines: string[] = [];
    let chars = 0;
    let nextIndex = Math.min(startIndex, records.length);
    for (let index = startIndex; index < records.length; index += 1) {
      const line = records[index].line.trim();
      const addition = line.length + (lines.length ? 1 : 0);
      if (lines.length && chars + addition > maxChars) break;
      lines.push(line);
      chars += addition;
      nextIndex = index + 1;
    }
    const empty = mode === 'actionable'
      ? '[no actionable accessibility nodes in the current page snapshot]'
      : mode === 'text'
        ? '[no accessible page text in the current snapshot]'
        : '[empty semantic DOM snapshot]';
    const content = lines.join('\n') || empty;
    return {
      content,
      contentCharLength: content.length,
      generationId: generation.id,
      hasMore: nextIndex < records.length,
      nextIndex,
      returnedEntries: Math.max(0, nextIndex - startIndex),
      startIndex,
      totalEntries: records.length,
      mode,
      nodeCount: generation.nodeCount,
      actionableCount: generation.actionableCount,
      frameCount: generation.frames.length,
      skippedFrameCount: generation.skippedFrameCount,
      captureSource: generation.captureSource,
      timings: { ...generation.timings, readSliceMs: Date.now() - startedAt },
    };

    });
  }

  async searchSnapshot(input: { query?: string; tag?: string; roles?: string[]; limit?: number }): Promise<BrowserActionResult> {
    return this.withSessionOperation(async () => {

    const query = normalizeDomSearchText(input.query);
    const tag = normalizeDomSearchText(input.tag);
    if (!query && !tag) return { ok: false, actual: 'Snapshot search requires a non-empty query or tag.' };
    const roles = new Set((input.roles || []).map(normalizeDomSearchText));
    const queryParts = query.split(/\s+/).filter(Boolean);
    const limit = Math.min(100, Math.max(1, Math.floor(Number(input.limit) || 20)));

    // Search is a pure read of the frozen baseline. It must not consume the
    // MutationObserver queue, refresh the UID registry, scroll, or invalidate
    // an in-progress snapshot cursor.
    if (this.domVisibleSnapshotKey && this.lastDomNodeReferences.size > 0) {
      const collectMatches = () => [...this.lastDomNodeReferences.values()]
        .filter((reference) => {
          if (tag && reference.tag !== tag) return false;
          if (roles.size && ![...roles].some((role) => reference.semanticRoles.includes(role))) return false;
          return !query || reference.searchText.includes(query) || queryParts.every((part) => reference.searchText.includes(part));
        })
        .sort((left, right) => {
          if (tag && !query) {
            return left.path.localeCompare(right.path, undefined, { numeric: true })
              || left.id.localeCompare(right.id, undefined, { numeric: true });
          }
          const score = (reference: DomNodeReference) => {
            const label = reference.normalizedLabel;
            const context = reference.normalizedContext;
            const line = reference.normalizedLine;
            let value = reference.priority || 0;
            if (label === query) value += 140;
            else if (label.startsWith(query)) value += 110;
            else if (label.includes(query)) value += 85;
            else if (queryParts.length > 1 && queryParts.every((part) => label.includes(part))) value += 72;
            else if (line.includes(query)) value += 35;
            if (context === query) value += 55;
            else if (context.includes(query)) value += 28;
            if (reference.interactive) value += 30;
            if (reference.confidence === 'high') value += 15;
            else if (reference.confidence === 'medium') value += 7;
            if (reference.locatorCandidates?.some((candidate) => /data-test|data-qa|data-cy|#[\w-]+/.test(candidate))) value += 12;
            if (roles.has('combobox') && reference.capabilities?.includes('select')) value += 24;
            if (roles.has('textbox') && reference.capabilities?.includes('fill')) value += 24;
            if (/\b(?:focused|selected|modal)=true\b/.test(line)) value += 12;
            if (/\bdisabled=true\b/.test(line)) value -= 35;
            return value;
          };
          return score(right) - score(left)
            || left.path.localeCompare(right.path, undefined, { numeric: true })
            || left.id.localeCompare(right.id, undefined, { numeric: true });
        });
      const allMatches = collectMatches();
      const matches = tag ? allMatches : allMatches.slice(0, limit);
      for (const reference of matches) this.domVisibleExposedReferenceIds.add(reference.id);
      return {
        ok: true,
        snapshotId: this.domVisibleObservationId,
        actual: [
          `Frozen DOM baseline ${this.domVisibleObservationId || 'unknown'} ${tag ? `tag read for <${tag}>` : `search for "${input.query}"`} returned ${matches.length} result(s). The search did not scroll, consume DOM changes, or alter snapshot pagination.`,
          matches.map((reference) => reference.line).join('\n') || '[no DOM baseline matches]',
        ].join('\n'),
      };
    }
    return {
      ok: false,
      actual: 'searchSnapshot requires an active DOM baseline. Call takeSnapshot first; searchSnapshot never creates or searches a separate CDP UID namespace.',
    };

    });
  }

  private currentSnapshotReference(uid: string) {
    const generation = this.snapshotGeneration;
    if (!generation || generation.page !== this.activePage || generation.url !== this.activePage.url()) {
      return { error: 'No current snapshot generation is available. Call takeSnapshot before using a UID.' };
    }
    const reference = generation.references.get(String(uid));
    if (!reference) {
      return { error: `UID ${uid} is not present in the latest snapshot ${generation.id}. Take a new snapshot and choose a current UID.` };
    }
    return { reference };
  }

  private async snapshotReferenceLocator(reference: SnapshotReference) {
    const frame = reference.framePath ? this.frameFromPath(reference.framePath) : this.activePage.mainFrame();
    if (!frame) return undefined;
    if (reference.selector) {
      const locator = frame.locator(reference.selector);
      return await locator.count().catch(() => 0) === 1 ? locator : undefined;
    }
    if (!reference.name || !snapshotRoleIsActionable(reference.role)) return undefined;
    const locator = frame.getByRole(
      reference.role as Parameters<Frame['getByRole']>[0],
      { name: reference.name, exact: true },
    );
    return await locator.count().catch(() => 0) === 1 ? locator : undefined;
  }

  private async validateLocatorActionPoint(
    locator: Locator,
    reference: SnapshotReference,
    allowNonActionable: boolean,
  ) {
    await locator.scrollIntoViewIfNeeded().catch(() => undefined);
    if (!await locator.isVisible().catch(() => false)) {
      return { error: `UID ${reference.uid} is no longer visible.` };
    }
    if (!allowNonActionable && !await locator.isEnabled().catch(() => false)) {
      return { error: `UID ${reference.uid} is disabled and cannot receive an action.` };
    }
    const ariaSnapshot = await locator.ariaSnapshot().catch(() => '');
    let validationError = '';
    const validation = await locator.evaluate((element) => {
      const target = element as HTMLElement;
      const style = window.getComputedStyle(target);
      const disabled = (window as WindowWithAiDomRuntime).__aiDomRuntime?.isDisabledElement(target)
        ?? Boolean((target as HTMLButtonElement | HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement).disabled
          || target.getAttribute('aria-disabled') === 'true');
      const rect = target.getBoundingClientRect();
      const ratios = [
        [0.5, 0.5], [0.2, 0.5], [0.8, 0.5], [0.5, 0.2], [0.5, 0.8],
        [0.2, 0.2], [0.8, 0.2], [0.2, 0.8], [0.8, 0.8],
      ];
      let point: number[] | undefined;
      for (const ratio of ratios) {
        const xRatio = ratio[0];
        const yRatio = ratio[1];
        const x = Math.min(window.innerWidth - 1, Math.max(0, rect.left + rect.width * xRatio));
        const y = Math.min(window.innerHeight - 1, Math.max(0, rect.top + rect.height * yRatio));
        let top: Element | undefined;
        for (const candidate of document.elementsFromPoint(x, y)) {
          if (candidate.closest('#__ai_candidate_overlay__, #__ai_mouse_cursor__, #__ai_dom_export_control__')) continue;
          const candidateStyle = window.getComputedStyle(candidate);
          if (candidateStyle.display !== 'none' && candidateStyle.visibility !== 'hidden') {
            top = candidate;
            break;
          }
        }
        let current: Element | null | undefined = top;
        for (let guard = 0; current && guard < 64; guard += 1) {
          if (current === target) {
            point = ratio;
            break;
          }
          const root = current.getRootNode();
          current = current.parentElement || (root instanceof ShadowRoot ? root.host : null);
        }
        if (point) break;
      }
      return {
        connected: target.isConnected,
        disabled,
        visible: rect.width > 0
          && rect.height > 0
          && style.display !== 'none'
          && style.visibility !== 'hidden'
          && style.visibility !== 'collapse'
          && Number(style.opacity || '1') > 0.01,
        point,
      };
    }).catch((error) => {
      validationError = unknownErrorMessage(error);
      return undefined;
    });
    if (!validation) {
      return { error: `UID ${reference.uid} could not be validated before action: ${validationError || 'unknown Playwright locator error'}.` };
    }
    if (!validation?.connected || !validation.visible) {
      return { error: `UID ${reference.uid} is detached or no longer rendered.` };
    }
    if (!allowNonActionable && validation.disabled) {
      return { error: `UID ${reference.uid} is disabled and cannot receive an action.` };
    }
    if (!validation.point) {
      return { error: `UID ${reference.uid} is covered by another rendered element.` };
    }
    const box = await locator.boundingBox().catch(() => undefined);
    if (!box || box.width <= 0 || box.height <= 0) {
      return { error: `UID ${reference.uid} no longer has a rendered box.` };
    }
    const [xRatio, yRatio] = validation.point;
    return {
      point: {
        x: Math.round(box.x + box.width * xRatio),
        y: Math.round(box.y + box.height * yRatio),
        descriptor: `${reference.role} "${reference.name}"${ariaSnapshot ? ' (Playwright accessibility match)' : ''}`,
        source: 'playwright-accessibility',
      },
    };
  }

  private async resolveSnapshotReferencePoint(uid: string, allowNonActionable = false) {
    const resolved = this.currentSnapshotReference(uid);
    if (!resolved.reference) return { error: resolved.error };
    const reference = resolved.reference;
    if (!allowNonActionable && !reference.actionable) {
      return { error: `UID ${uid} (${reference.role} "${reference.name}") is structural text, not an actionable control.` };
    }
    const locator = await this.snapshotReferenceLocator(reference);
    if (locator) {
      const validated = await this.validateLocatorActionPoint(locator, reference, allowNonActionable);
      if (!validated.point) return { error: validated.error };
      return { reference, point: validated.point };
    }
    if (!reference.backendDOMNodeId) {
      return { error: `UID ${uid} has no backing DOM node and cannot receive a mouse or keyboard action.` };
    }
    const client = await this.activePage.context().newCDPSession(this.activePage);
    let targetObjectId: string | undefined;
    try {
      const resolvedTarget = await client.send('DOM.resolveNode', {
        backendNodeId: reference.backendDOMNodeId,
      }) as { object?: { objectId?: string } };
      targetObjectId = resolvedTarget.object?.objectId;
      if (!targetObjectId) return { error: `UID ${uid} no longer resolves to a live DOM element.` };
      const stateResult = await client.send('Runtime.callFunctionOn', {
        objectId: targetObjectId,
        functionDeclaration: `function () {
          const element = this;
          const style = window.getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          return {
            connected: element.isConnected,
            disabled: (window as WindowWithAiDomRuntime).__aiDomRuntime?.isDisabledElement(element)
              ?? Boolean(element.disabled || element.getAttribute('aria-disabled') === 'true'),
            visible: rect.width > 0 && rect.height > 0
              && style.display !== 'none'
              && style.visibility !== 'hidden'
              && style.visibility !== 'collapse'
              && Number(style.opacity || '1') > 0.01,
          };
        }`,
        returnByValue: true,
      }) as { result?: { value?: { connected?: boolean; disabled?: boolean; visible?: boolean } } };
      const state = stateResult.result?.value;
      if (!state?.connected || !state.visible) return { error: `UID ${uid} is detached or no longer rendered.` };
      if (!allowNonActionable && state.disabled) return { error: `UID ${uid} is disabled and cannot receive an action.` };
      await client.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: reference.backendDOMNodeId });
      const result = await client.send('DOM.getContentQuads', { backendNodeId: reference.backendDOMNodeId }) as { quads?: number[][] };
      const quads = (result.quads || []).filter((quad) => quad.length >= 8);
      const quad = quads.sort((left, right) => {
        const area = (value: number[]) => Math.abs(
          value[0] * value[3] + value[2] * value[5] + value[4] * value[7] + value[6] * value[1]
          - value[1] * value[2] - value[3] * value[4] - value[5] * value[6] - value[7] * value[0],
        ) / 2;
        return area(right) - area(left);
      })[0];
      if (!quad) return { error: `UID ${uid} no longer has a rendered content quad.` };
      const viewport = await this.getViewportMetrics();
      const center = {
        x: (quad[0] + quad[2] + quad[4] + quad[6]) / 4,
        y: (quad[1] + quad[3] + quad[5] + quad[7]) / 4,
      };
      const candidates = [center, ...[0, 2, 4, 6].map((index) => ({
        x: center.x * 0.7 + quad[index] * 0.3,
        y: center.y * 0.7 + quad[index + 1] * 0.3,
      }))];
      let actionablePoint: { x: number; y: number } | undefined;
      for (const candidate of candidates) {
        const x = Math.round(candidate.x);
        const y = Math.round(candidate.y);
        if (x < 0 || y < 0 || x >= viewport.width || y >= viewport.height) continue;
        const hit = await client.send('DOM.getNodeForLocation', {
          x,
          y,
          includeUserAgentShadowDOM: true,
        }).catch(() => undefined) as { backendNodeId?: number } | undefined;
        if (!hit?.backendNodeId) continue;
        if (hit.backendNodeId === reference.backendDOMNodeId) {
          actionablePoint = { x, y };
          break;
        }
        const resolvedHit = await client.send('DOM.resolveNode', { backendNodeId: hit.backendNodeId })
          .catch(() => undefined) as { object?: { objectId?: string } } | undefined;
        const hitObjectId = resolvedHit?.object?.objectId;
        if (!hitObjectId) continue;
        const containsResult = await client.send('Runtime.callFunctionOn', {
          objectId: targetObjectId,
          functionDeclaration: `function (hit) {
            if (!hit) return false;
            let current = hit;
            for (let guard = 0; current && guard < 64; guard += 1) {
              if (current === this) return true;
              const root = current.getRootNode ? current.getRootNode() : null;
              current = current.parentElement || (root && root.host) || null;
            }
            return false;
          }`,
          arguments: [{ objectId: hitObjectId }],
          returnByValue: true,
        }).catch(() => undefined) as { result?: { value?: boolean } } | undefined;
        await client.send('Runtime.releaseObject', { objectId: hitObjectId }).catch(() => undefined);
        if (containsResult?.result?.value) {
          actionablePoint = { x, y };
          break;
        }
      }
      if (!actionablePoint) return { error: `UID ${uid} is covered by another rendered element.` };
      return {
        reference,
        point: {
          x: actionablePoint.x,
          y: actionablePoint.y,
          descriptor: `${reference.role} "${reference.name}"`,
          source: 'accessibility-tree',
        },
      };
    } catch (error) {
      return { error: `UID ${uid} could not be resolved from the latest semantic DOM snapshot: ${unknownErrorMessage(error)}` };
    } finally {
      if (targetObjectId) await client.send('Runtime.releaseObject', { objectId: targetObjectId }).catch(() => undefined);
      await client.detach().catch(() => undefined);
    }
  }

  private async resolveStructuredActionTarget(
    target: BrowserElementTarget,
    allowNonActionable: boolean,
  ): Promise<ResolvedBrowserActionPoint> {
    const currentObservationId = this.domVisibleObservationId;
    if (!currentObservationId) {
      return { error: 'STALE_TARGET: no DOM snapshot is currently bound on the backend. Capture a fresh inspect result before acting.' };
    }

    const ref = String(target.ref).trim();
    if (!ref) return { error: 'TARGET_NOT_FOUND: ref target is empty.' };
    if (ref.startsWith('dom-')) {
      const reference = this.lastDomNodeReferences.get(ref);
      if (!reference) return { error: `STALE_TARGET: ref ${ref} is absent from the current DOM registry. Capture a fresh inspect result.` };
      if (reference.observationId !== currentObservationId) {
        return { error: `STALE_TARGET: ref ${ref} does not belong to the latest backend-bound snapshot. Capture a fresh inspect result and use a ref exposed by it.` };
      }
      if (!this.domVisibleExposedReferenceIds.has(ref)) {
        return { error: `STALE_TARGET: ref ${ref} was not exposed in the read pages of the latest backend-bound snapshot. Read that page or search the current snapshot first.` };
      }
      return this.resolveDomObservationReferencePoint(ref, allowNonActionable);
    }

    const reference = this.currentSnapshotReference(ref);
    if (!reference.reference) return { error: reference.error };
    return this.resolveSnapshotReferencePoint(ref, allowNonActionable);
  }

  private async resolveDomObservationReferencePoint(uid: string, allowNonActionable = false) {
    const reference = this.lastDomNodeReferences.get(uid);
    if (!reference) {
      const registryCount = this.lastDomNodeReferences.size;
      const baselineState = this.domVisibleSnapshotKey ? 'an active DOM baseline' : 'no active DOM baseline';
      return {
        error: `UID ${uid} is absent from the current DOM UID registry (${registryCount} registered UIDs; ${baselineState}). It was not necessarily removed: it may belong to a different snapshot/UID namespace, or it may appear in domChanges.removed. Use a UID exactly as returned by the latest takeSnapshot or searchSnapshot; do not add or change the dom- prefix.`,
      };
    }
    if (!allowNonActionable && !reference.interactive) {
      return { error: `UID ${uid} (${reference.tag} "${reference.label}") is structural text, not an actionable control.` };
    }
    if (!reference.localRef || !reference.contextId) {
      return { error: `UID ${uid} has no live DOM reference. Call takeSnapshot and choose a current UID.` };
    }
    const frame = reference.framePath ? this.frameFromPath(reference.framePath) : this.activePage.mainFrame();
    if (!frame) return { error: `UID ${uid} belongs to an iframe that no longer exists.` };
    await this.ensureBrowserPageRuntime(frame);
    const localPoint = await frame.evaluate((input) => {
      const runtime = (window as WindowWithAiDomRuntime).__aiDomRuntime;
      return runtime?.visibleDomPoint(input.ref, input.viewportClip);
    }, { ref: reference.localRef, viewportClip: reference.viewportClip }).catch(() => undefined);
    if (!localPoint) {
      this.lastDomNodeReferences.delete(uid);
      return { error: `UID ${uid} is detached, hidden, or covered and was removed from the DOM UID registry.` };
    }
    let offsetX = 0;
    let offsetY = 0;
    if (frame !== this.activePage.mainFrame()) {
      const frameBox = await frame.frameElement().then((element) => element.boundingBox()).catch(() => undefined);
      if (!frameBox) return { error: `UID ${uid} belongs to an iframe that is no longer visible.` };
      offsetX = frameBox.x;
      offsetY = frameBox.y;
    }
    return {
      reference,
      point: {
        x: Math.round(localPoint.x + offsetX),
        y: Math.round(localPoint.y + offsetY),
        descriptor: localPoint.descriptor || reference.descriptor,
        source: 'dom-observation',
        coveredBy: localPoint.coveredBy,
      },
    };
  }

  private async editableIframeLocator(reference: DomNodeReference, point: { x: number; y: number }) {
    if (reference.tag !== 'iframe' && reference.tag !== 'frame') return undefined;
    const parentFrame = reference.framePath ? this.frameFromPath(reference.framePath) : this.activePage.mainFrame();
    if (!parentFrame) return undefined;
    const childFrames = this.activePage.frames().filter((frame) => frame.parentFrame() === parentFrame);
    const matchedFrames: Frame[] = [];
    for (const frame of childFrames) {
      const box = await frame.frameElement().then((element) => element.boundingBox()).catch(() => undefined);
      if (box && point.x >= box.x && point.x <= box.x + box.width && point.y >= box.y && point.y <= box.y + box.height) {
        matchedFrames.push(frame);
      }
    }
    const frame = matchedFrames[0] || (childFrames.length === 1 ? childFrames[0] : undefined);
    if (!frame) return undefined;
    const candidates = frame.locator('[contenteditable=""], [contenteditable="true"], textarea, input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"])');
    const count = Math.min(20, await candidates.count().catch(() => 0));
    for (let index = 0; index < count; index += 1) {
      const candidate = candidates.nth(index);
      if (await candidate.isEditable().catch(() => false)) return candidate;
    }
    return undefined;
  }

  private async resolveScreenshotPoint(xThousandth?: number, yThousandth?: number) {
    const xPart = Number(xThousandth);
    const yPart = Number(yThousandth);
    if (!Number.isInteger(xPart) || !Number.isInteger(yPart) || xPart < 1 || xPart > 999 || yPart < 1 || yPart > 999) {
      return { error: 'Screenshot coordinates must provide integer x_thousandth and y_thousandth values from 1 to 999.' };
    }
    const metrics = this.lastScreenshotMetrics;
    if (!metrics || metrics.capture !== 'viewport') {
      return { error: 'No current actionable viewport screenshot exists. Emit a fresh viewport image from browserCode before using coordinates.' };
    }
    if (metrics.page !== this.activePage || metrics.url !== this.activePage.url()) {
      return { error: 'The latest screenshot is stale because the active page or URL changed. Capture a new viewport screenshot.' };
    }
    const maxAgeMs = boundedPositiveIntegerEnv('SCREENSHOT_COORDINATE_MAX_AGE_MS', 30000, 1000, 300000, this.runtimeEnvironment());
    if (Date.now() - metrics.capturedAt > maxAgeMs) {
      return { error: `The latest screenshot is older than ${maxAgeMs}ms. Capture a new viewport screenshot before coordinate input.` };
    }
    const [viewport, scroll] = await Promise.all([
      this.getViewportMetrics(),
      this.activePage.evaluate(() => ({ x: window.scrollX, y: window.scrollY })).catch(() => ({ x: 0, y: 0 })),
    ]);
    if (
      viewport.width !== metrics.viewport.width
      || viewport.height !== metrics.viewport.height
      || Math.abs(scroll.x - metrics.scrollX) > 1
      || Math.abs(scroll.y - metrics.scrollY) > 1
    ) {
      return { error: 'The latest screenshot is stale because the viewport size or scroll position changed. Capture a new viewport screenshot.' };
    }
    const x = Math.min(viewport.width - 1, Math.max(1, Math.round(viewport.width * xPart / 1000)));
    const y = Math.min(viewport.height - 1, Math.max(1, Math.round(viewport.height * yPart / 1000)));
    const topmost = await this.describeTopmostAtViewportPoint(x, y);
    return {
      point: {
        x,
        y,
        descriptor: topmost || `latest screenshot coordinate (${xPart}, ${yPart})`,
        source: `viewport-screenshot-${metrics.generation}`,
      },
    };
  }

  private async unifiedActionPoint(
    input: {
      target?: BrowserElementTarget;
      xThousandth?: number;
      yThousandth?: number;
      force?: boolean;
    },
    allowNonActionable = false,
  ): Promise<ResolvedBrowserActionPoint> {
    const target = input.target;
    const hasTarget = Boolean(target);
    const hasAnyCoordinate = input.xThousandth !== undefined || input.yThousandth !== undefined;
    if (hasTarget && hasAnyCoordinate) return { error: 'Use either a snapshot-bound target or screenshot coordinates, never both.' };
    if (target) {
      return this.resolveStructuredActionTarget(target, allowNonActionable);
    }
    if (hasAnyCoordinate) return this.resolveScreenshotPoint(input.xThousandth, input.yThousandth);
    return { error: 'A snapshot-bound target or the latest screenshot x_thousandth/y_thousandth coordinates are required.' };
  }

  async mouse(input: BrowserMouseAction): Promise<BrowserActionResult> {
    return this.withSessionOperation(async () => {

    const throwIfAborted = () => {
      if (!input.abortSignal?.aborted) return;
      throw input.abortSignal.reason instanceof Error
        ? input.abortSignal.reason
        : new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'Browser mouse action was cancelled.');
    };
    throwIfAborted();
    const page = this.activePage;
    const previousGeneration = this.snapshotGeneration;
    if (input.action === 'scroll') {
      let point: { x: number; y: number; descriptor: string; source: string } | undefined;
      let targetLocator: Locator | undefined;
      if (input.target || input.xThousandth !== undefined || input.yThousandth !== undefined) {
        const resolved = await this.unifiedActionPoint(input, true);
        throwIfAborted();
        if (!resolved.point) return { ok: false, actual: resolved.error || 'Unable to resolve scroll target.' };
        point = resolved.point;
        targetLocator = resolved.reference && isSnapshotReference(resolved.reference) ? await this.snapshotReferenceLocator(resolved.reference) : undefined;
        if (targetLocator) await targetLocator.hover();
        else await page.mouse.move(point.x, point.y);
        await this.showAiMouseCursor(page, point.x, point.y, 'move');
      }
      const deltaX = Number.isFinite(input.deltaX) ? Number(input.deltaX) : 0;
      const deltaY = Number.isFinite(input.deltaY) ? Number(input.deltaY) : 0;
      if (!deltaX && !deltaY) return { ok: false, actual: 'Mouse scroll requires a non-zero deltaX or deltaY.' };
      const eventsBefore = await this.readInteractionCounts();
      const scrollBefore = await this.readScrollPosition(targetLocator, point);
      await page.mouse.wheel(deltaX, deltaY);
      return this.completeVerifiedAction(
        `Scrolled${point ? ` over ${point.descriptor}` : ' the page'} by (${deltaX}, ${deltaY}).`,
        previousGeneration,
        async () => {
          const eventsAfter = await this.readInteractionCounts();
          const scrollAfter = await this.readScrollPosition(targetLocator, point);
          const wheelEvents = this.interactionDelta(eventsBefore, eventsAfter, 'wheel');
          const moved = Boolean(scrollBefore && scrollAfter
            && (scrollBefore.left !== scrollAfter.left || scrollBefore.top !== scrollAfter.top));
          const movement = scrollBefore && scrollAfter
            ? `${scrollBefore.descriptor} (${scrollBefore.left},${scrollBefore.top})→(${scrollAfter.left},${scrollAfter.top})`
            : 'scroll position unavailable';
          return {
            ok: wheelEvents > 0 || moved,
            detail: `${wheelEvents} wheel event(s) observed; ${movement}${moved ? '' : ' (at boundary or handled without offset change)'}.`,
          };
        },
      );
    }

    if (input.action === 'scrollIntoView') {
      if (!input.target) return { ok: false, actual: 'scrollIntoView requires a current snapshot-bound target.' };
      const resolved = await this.unifiedActionPoint({ target: input.target }, true);
      if (!resolved.point) return { ok: false, actual: resolved.error || 'Unable to scroll the target into view.' };
      const targetLocator = resolved.reference && isSnapshotReference(resolved.reference) ? await this.snapshotReferenceLocator(resolved.reference) : undefined;
      return this.completeVerifiedAction(
        `Scrolled target ${resolved.point.descriptor} into view.`,
        previousGeneration,
        async () => {
          if (!targetLocator) {
            return { ok: true, detail: `CDP returned an actionable viewport point at (${resolved.point!.x},${resolved.point!.y}).` };
          }
          const box = await targetLocator.boundingBox().catch(() => undefined);
          const viewport = await this.getViewportMetrics();
          const visible = Boolean(box
            && box.x < viewport.width
            && box.y < viewport.height
            && box.x + box.width > 0
            && box.y + box.height > 0);
          return { ok: visible, detail: visible ? 'target bounding box intersects the viewport.' : 'target did not enter the viewport.' };
        },
      );
    }

    const targetResolutionStartedAt = Date.now();
    const forceClick = input.action === 'click' && input.force === true;
    const from = await this.unifiedActionPoint(input, input.action === 'move' || forceClick);
    throwIfAborted();
    if (!from.point) return { ok: false, actual: from.error || 'Unable to resolve mouse target.' };
    const fromPoint = from.point;
    const fromLocator = !forceClick && from.reference && isSnapshotReference(from.reference) ? await this.snapshotReferenceLocator(from.reference) : undefined;
    const targetResolutionMs = Date.now() - targetResolutionStartedAt;
    throwIfAborted();
    if (fromPoint.coveredBy && input.action !== 'click') {
      return {
        ok: false,
        actual: `Target ${fromPoint.descriptor} is currently covered by ${fromPoint.coveredBy}; ${input.action} was not sent. Dismiss the top layer or inspect the current dialog first.`,
      };
    }
    if (input.action === 'move') {
      const eventsBefore = await this.readInteractionCounts();
      if (fromLocator) await fromLocator.hover();
      else await page.mouse.move(from.point.x, from.point.y);
      await this.showAiMouseCursor(page, from.point.x, from.point.y, 'move');
      return this.completeVerifiedAction(
        `Moved mouse to ${from.point.descriptor} at (${from.point.x}, ${from.point.y}) using ${fromLocator ? 'Playwright hover' : 'viewport coordinates'}.`,
        previousGeneration,
        async () => {
          const eventsAfter = await this.readInteractionCounts();
          const moveEvents = this.interactionDelta(eventsBefore, eventsAfter, 'mousemove');
          const hovered = fromLocator
            ? await fromLocator.evaluate((element) => element.matches(':hover')).catch(() => false)
            : await page.evaluate(({ x, y }) => {
              const hit = document.elementFromPoint(x, y);
              return Boolean(hit && hit.matches(':hover'));
            }, { x: from.point!.x, y: from.point!.y }).catch(() => false);
          return {
            ok: moveEvents > 0 || hovered,
            detail: `${moveEvents} mousemove event(s) observed; target hover=${hovered}.`,
          };
        },
      );
    }
    if (input.action === 'drag') {
      const to = await this.unifiedActionPoint({
        target: input.toTarget,
        xThousandth: input.toXThousandth,
        yThousandth: input.toYThousandth,
      }, true);
      throwIfAborted();
      if (!to.point) return { ok: false, actual: to.error || 'Unable to resolve drag destination.' };
      const toLocator = to.reference && isSnapshotReference(to.reference) ? await this.snapshotReferenceLocator(to.reference) : undefined;
      const button = input.button || 'left';
      const eventsBefore = await this.readInteractionCounts();
      const sourceHandle = fromLocator ? undefined : await this.viewportDragTarget(page, from.point.x, from.point.y, true);
      const destinationHandle = toLocator ? undefined : await this.viewportDragTarget(page, to.point.x, to.point.y, false);
      const sourceTarget = fromLocator || sourceHandle;
      const destinationTarget = toLocator || destinationHandle;
      let usedHtml5Fallback = false;
      try {
        if (fromLocator) await fromLocator.hover();
        else await page.mouse.move(from.point.x, from.point.y);
        await this.showAiMouseCursor(page, from.point.x, from.point.y, 'move');
        await page.mouse.down({ button });
        await page.mouse.move(from.point.x + 8, from.point.y + 4, { steps: 3 });
        await page.mouse.move(to.point.x, to.point.y, { steps: 12 });
        await page.mouse.up({ button });
        await this.showAiMouseCursor(page, to.point.x, to.point.y, 'drag');
        const nativeEvents = await this.readInteractionCounts();
        const nativeDropCompleted = this.interactionDelta(eventsBefore, nativeEvents, 'drop') > 0;
        if (button === 'left' && !nativeDropCompleted && sourceTarget && destinationTarget) {
          await this.dispatchHtml5Drag(page, sourceTarget, destinationTarget);
          usedHtml5Fallback = true;
        }
      } finally {
        await sourceHandle?.dispose().catch(() => undefined);
        await destinationHandle?.dispose().catch(() => undefined);
      }
      return this.completeVerifiedAction(
        `Dragged ${from.point.descriptor} to ${to.point.descriptor} using ${fromLocator && toLocator ? 'Playwright locator-guided' : 'viewport-coordinate'} pointer input${usedHtml5Fallback ? ' plus HTML5 DataTransfer fallback' : ''}.`,
        previousGeneration,
        async () => {
          const eventsAfter = await this.readInteractionCounts();
          const drops = this.interactionDelta(eventsBefore, eventsAfter, 'drop');
          const moves = this.interactionDelta(eventsBefore, eventsAfter, 'mousemove');
          const ok = button === 'left' ? drops > 0 : moves > 0;
          return {
            ok,
            detail: `${moves} mousemove and ${drops} drop event(s) observed${usedHtml5Fallback ? '; DataTransfer fallback used' : ''}.`,
          };
        },
      );
    }

    const button = input.button || 'left';
    const clickCount = Math.min(3, Math.max(1, Math.floor(Number(input.clickCount) || 1)));
    const clickTimings: BrowserClickTiming = {
      targetResolutionMs,
      preClickInteractionReadMs: 0,
      waitForClickableMs: 0,
      clickDispatchMs: 0,
      popupListenerSetupMs: 0,
      popupWaitMs: 0,
      postActionSettleMs: 0,
      verificationMs: 0,
      navigationDomStabilityMs: 0,
      domChangesMs: 0,
      journalResetMs: 0,
      resultAssemblyMs: 0,
      totalMs: 0,
    };
    if (fromPoint.coveredBy && !forceClick) {
      clickTimings.totalMs = Date.now() - targetResolutionStartedAt;
      return {
        ok: false,
        actual: `Target ${fromPoint.descriptor} is currently covered by ${fromPoint.coveredBy}, so no click was sent. Inspect the active layer first. Use force=true only when the fresh page state confirms this exact click is intended to close that layer.`,
        clickTimings,
      };
    }
    const fromDomHandle = !forceClick && from.reference && !isSnapshotReference(from.reference)
      ? await this.elementHandleForDomReference(from.reference)
      : undefined;
    if (!forceClick && from.reference && !isSnapshotReference(from.reference) && !fromDomHandle) {
      return { ok: false, actual: 'The selected target no longer resolves to the exact live DOM element. Capture a fresh DOM snapshot before retrying.' };
    }
    const playwrightClickTarget = forceClick ? undefined : fromLocator || fromDomHandle;
    if (playwrightClickTarget) {
      try {
        await timeBrowserClickStage(clickTimings, 'waitForClickableMs', () => playwrightClickTarget.click({
          button,
          clickCount,
          noWaitAfter: true,
          trial: true,
        }));
      } catch (error) {
        await fromDomHandle?.dispose().catch(() => undefined);
        clickTimings.totalMs = Date.now() - targetResolutionStartedAt;
        return {
          ok: false,
          actual: `Target ${from.point.descriptor} failed Playwright actionability validation and was not clicked: ${unknownErrorMessage(error)}`,
          clickTimings,
        };
      }
    }
    const eventsBefore = await timeBrowserClickStage(clickTimings, 'preClickInteractionReadMs', () => this.readInteractionCounts());
    const urlBefore = page.url();
    const popupSetupStartedAt = Date.now();
    const popup = this.watchForPopup(page);
    clickTimings.popupListenerSetupMs = Date.now() - popupSetupStartedAt;
    try {
      throwIfAborted();
      if (fromLocator) {
        await fromLocator.evaluate((element) => {
          (window as WindowWithAiDomRuntime).__aiDomRuntime?.markSurfaceInteraction(element);
        }).catch(() => undefined);
      } else if (fromDomHandle) {
        await fromDomHandle.evaluate((element) => {
          (window as WindowWithAiDomRuntime).__aiDomRuntime?.markSurfaceInteraction(element);
        }).catch(() => undefined);
      } else {
        await page.evaluate(({ x, y }) => {
          const runtime = (window as WindowWithAiDomRuntime).__aiDomRuntime;
          const target = runtime?.topmostRenderableAt(x, y, { requirePointerEvents: true });
          if (target) runtime?.markSurfaceInteraction(target);
        }, { x: fromPoint.x, y: fromPoint.y }).catch(() => undefined);
      }
      await this.showAiMouseCursor(page, fromPoint.x, fromPoint.y, clickCount > 1 ? 'double' : button === 'right' ? 'right' : 'click');
      await timeBrowserClickStage(clickTimings, 'clickDispatchMs', () => (
        playwrightClickTarget
          ? playwrightClickTarget.click({ button, clickCount, noWaitAfter: true })
          : page.mouse.click(fromPoint.x, fromPoint.y, { button, clickCount })
      ));
    } catch (error) {
      if (input.abortSignal?.aborted) throw error;
      clickTimings.totalMs = Date.now() - targetResolutionStartedAt;
      return {
        ok: false,
        actual: `Target ${from.point.descriptor} became non-actionable before Playwright could click it: ${unknownErrorMessage(error)}`,
        clickTimings,
      };
    } finally {
      await fromDomHandle?.dispose().catch(() => undefined);
    }
    throwIfAborted();
    const claimedPopup = await timeBrowserClickStage(clickTimings, 'popupWaitMs', () => this.settlePopupAfterAction(popup.popup, popup.waitMs));
    const result = await this.completeVerifiedAction(
      `Clicked ${from.point.descriptor} at (${from.point.x}, ${from.point.y}) with button=${button}, count=${clickCount}, source=${forceClick ? 'explicit-forced-real-pointer' : fromDomHandle ? 'dom-observation+playwright-actionability' : from.point.source}.`,
      previousGeneration,
      async () => {
        const eventsAfter = await this.readInteractionCounts();
        const expectedEvent = button === 'right'
          ? 'contextmenu'
          : button === 'middle'
            ? 'auxclick'
            : clickCount > 1 ? 'dblclick' : 'click';
        const delivered = this.interactionDelta(eventsBefore, eventsAfter, expectedEvent);
        const navigated = Boolean(claimedPopup) || page.url() !== urlBefore;
        const focus = await this.getFocusedElement();
        return {
          ok: delivered > 0 || navigated,
          detail: `${delivered} ${expectedEvent} event(s) observed; navigation=${navigated}; ${focus.summary}`,
        };
      },
      clickTimings,
    );
    // A native <select> opens a browser/OS-owned popup. Its options do not
    // enter the page DOM and therefore cannot be reported by MutationObserver.
    // Re-emit the select's current semantic line so the post-click delta still
    // exposes its options and the caller can continue with selectOption.
    const nativeSelectReference = from.reference
      && !isSnapshotReference(from.reference)
      && from.reference.tag === 'select'
      ? from.reference
      : undefined;
    const clickedNativeSelect = (
      button === 'left'
      && clickCount === 1
      && nativeSelectReference
    );
    const resultAssemblyStartedAt = Date.now();
    if (clickedNativeSelect) {
      if (
        result.domChanges
        && !result.domChanges.added.includes(nativeSelectReference.line)
        && !result.domChanges.updated.includes(nativeSelectReference.line)
      ) {
        result.domChanges.updated.push(nativeSelectReference.line);
      }
      result.actual += ' Native select options are exposed in the updated element above. Use selectOption with the same backend-bound target and an exact option value or full label; do not choose it with keyboard letters.';
    }
    clickTimings.resultAssemblyMs = Date.now() - resultAssemblyStartedAt;
    clickTimings.totalMs = Date.now() - targetResolutionStartedAt;
    return { ...result, clickTimings };

    });
  }

  async selectOption(input: BrowserSelectOptionAction): Promise<BrowserActionResult> {
    return this.withSessionOperation(async () => {

    const throwIfAborted = () => {
      if (!input.abortSignal?.aborted) return;
      throw input.abortSignal.reason instanceof Error
        ? input.abortSignal.reason
        : new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'Browser option selection was cancelled.');
    };
    throwIfAborted();
    if (!input.target) return { ok: false, actual: 'selectOption requires a fresh snapshot-bound select target.' };
    if (!String(input.value || '').trim() && !String(input.label || '').trim()) {
      return { ok: false, actual: 'selectOption requires an exact value or full label.' };
    }
    const previousGeneration = this.snapshotGeneration;
    const actionPoint = await this.unifiedActionPoint({
      target: input.target,
    });
    throwIfAborted();
    if (!actionPoint.point || !actionPoint.reference) {
      return { ok: false, actual: actionPoint.error || 'Unable to resolve the current select target.' };
    }
    if (isSnapshotReference(actionPoint.reference)) {
      return { ok: false, actual: 'selectOption requires a DOM observation target for a native select or virtual list.' };
    }
    const reference = actionPoint.reference;
    const uid = reference.id;
    if (actionPoint.point.coveredBy) {
      return { ok: false, actual: `Option target UID ${uid} is currently covered by ${actionPoint.point.coveredBy}. Dismiss the active layer before selecting an option.` };
    }
    if (!reference.localRef) return { ok: false, actual: `UID ${uid} has no live option-container reference. Capture a fresh inspect snapshot.` };
    const frame = reference.framePath ? this.frameFromPath(reference.framePath) : this.activePage.mainFrame();
    if (!frame) return { ok: false, actual: `UID ${uid} belongs to an iframe that no longer exists.` };
    await this.ensureBrowserPageRuntime(frame);
    if (reference.tag === 'select') {
      const selected = await frame.evaluate((selection) => {
        const runtime = (window as WindowWithAiDomRuntime).__aiDomRuntime;
        return runtime?.selectVisibleDomOption(selection.ref, { value: selection.value, label: selection.label });
      }, { ref: reference.localRef, value: input.value, label: input.label }).catch(() => undefined);
      throwIfAborted();
      if (!selected?.ok) return { ok: false, actual: selected?.actual || `Unable to select an option for UID ${uid}.` };
      const selectedLabel = selected.label ? ` (${selected.label})` : '';
      return this.completeVerifiedAction(
        `Selected native option ${selected.value || input.value || input.label}${selectedLabel}.`,
        previousGeneration,
        async () => ({ ok: true, detail: selected.actual }),
      );
    }

    if (!reference.signals?.includes('virtual-list')) {
      return {
        ok: false,
        actual: `UID ${uid} (${reference.tag} "${reference.label}") is neither a native select nor a virtualized="possible" scroll container.`,
      };
    }
    const found = await frame.evaluate((selection) => {
      const runtime = (window as WindowWithAiDomRuntime).__aiDomRuntime;
      return runtime?.findVisibleDomVirtualOption(selection.ref, {
        value: selection.value,
        label: selection.label,
      });
    }, { ref: reference.localRef, value: input.value, label: input.label }).catch((error) => ({
      ok: false,
      actual: `Virtual-list scan failed: ${error instanceof Error ? error.message : String(error)}`,
      item: undefined,
      point: undefined,
      value: undefined,
      label: undefined,
    }));
    throwIfAborted();
    if (!found?.ok || !found.item || !found.point) {
      return { ok: false, actual: found?.actual || `Unable to find a virtual-list option for UID ${uid}.` };
    }
    const page = this.activePage;
    let clickX = found.point.x;
    let clickY = found.point.y;
    if (frame !== page.mainFrame()) {
      const frameBox = await frame.frameElement().then((element) => element.boundingBox()).catch(() => undefined);
      if (!frameBox) {
        return { ok: false, actual: 'The virtual-list iframe is no longer visible.' };
      }
      clickX += frameBox.x;
      clickY += frameBox.y;
    }
    clickX = Math.round(clickX);
    clickY = Math.round(clickY);
    await this.showAiMouseCursor(page, clickX, clickY, 'click');
    throwIfAborted();
    const eventsBefore = await this.readInteractionCounts();
    const urlBefore = page.url();
    const popup = this.watchForPopup(page);
    try {
      await page.mouse.click(clickX, clickY);
    } catch (error) {
      return {
        ok: false,
        actual: `The exact virtual-list option could not receive the verified pointer click: ${unknownErrorMessage(error)}`,
      };
    }
    throwIfAborted();
    const claimedPopup = await this.settlePopupAfterAction(popup.popup, popup.waitMs);
    const selectedName = found.value || input.value || found.label || input.label;
    return this.completeVerifiedAction(
      `Selected virtual-list option ${selectedName}.`,
      previousGeneration,
      async () => {
        const eventsAfter = await this.readInteractionCounts();
        const delivered = this.interactionDelta(eventsBefore, eventsAfter, 'click');
        const navigated = Boolean(claimedPopup) || page.url() !== urlBefore;
        return {
          ok: delivered > 0 || navigated,
          detail: `${delivered} click event(s) observed; navigation=${navigated}.`,
        };
      },
    );

    });
  }

  async keyboard(input: BrowserKeyboardAction): Promise<BrowserActionResult> {
    return this.withSessionOperation(async () => {

    const page = this.activePage;
    const previousGeneration = this.snapshotGeneration;
    if (input.action === 'editText' && !input.target) {
      return { ok: false, actual: 'editText requires a fresh snapshot-bound editable target.' };
    }
    let targetLocator: Locator | undefined;
    let targetHandle: ElementHandle<Element> | undefined;
    const hasExplicitTarget = Boolean(input.target || input.xThousandth !== undefined || input.yThousandth !== undefined);
    if (hasExplicitTarget) {
      const target = await this.unifiedActionPoint(input, true);
      if (!target.point) return { ok: false, actual: target.error || 'Unable to resolve keyboard focus target.' };
      if (target.point.coveredBy) {
        return { ok: false, actual: `Keyboard target ${target.point.descriptor} is currently covered by ${target.point.coveredBy}. Dismiss the active layer before typing or pressing keys.` };
      }
      targetLocator = target.reference && isSnapshotReference(target.reference) ? await this.snapshotReferenceLocator(target.reference) : undefined;
      if (!targetLocator && target.reference && !isSnapshotReference(target.reference) && target.reference.interactive) {
        const frame = target.reference.framePath ? this.frameFromPath(target.reference.framePath) : page.mainFrame();
        if (!frame) return { ok: false, actual: 'The selected keyboard target belongs to an iframe that no longer exists.' };
        targetHandle = await this.elementHandleForDomPath(
          frame,
          target.reference.path,
          target.reference.locatorCandidates || [],
        ) as ElementHandle<Element> | undefined;
        if (!targetHandle) {
          return { ok: false, actual: 'The selected keyboard target no longer resolves to a live editable element. Capture a fresh inspect snapshot.' };
        }
      }
      const targetsNativeSelect = Boolean(target.reference && (
        isSnapshotReference(target.reference)
          ? await targetLocator?.evaluate((element) => element instanceof HTMLSelectElement).catch(() => false)
          : target.reference.tag === 'select'
      ));
      if (targetsNativeSelect) {
        return { ok: false, actual: 'Keyboard operation rejected for a native <select>. Use selectOption with this select UID and an exact option value or full label; do not use letters, ArrowUp/ArrowDown, or Enter.' };
      }
      if (!targetLocator && !targetHandle && target.reference && !isSnapshotReference(target.reference) && !target.reference.interactive) {
        targetLocator = await this.editableIframeLocator(target.reference, target.point);
        if (!targetLocator) {
          return { ok: false, actual: `Target ${target.reference.tag} "${target.reference.label}" is structural text, not an editable target.` };
        }
      }
      if (input.allowedOrigins?.length) {
        if (!targetLocator && !targetHandle) {
          return { ok: false, actual: 'Credential entry requires a resolvable element target in the confirmed login page.' };
        }
        if (targetLocator) {
          const boundHandle = await targetLocator.elementHandle().catch(() => null);
          if (!boundHandle) return { ok: false, actual: 'Credential entry target is no longer attached. Call takeSnapshot again.' };
          targetHandle = boundHandle as ElementHandle<Element>;
          targetLocator = undefined;
        }
        const allowedOrigins = normalizedOriginSet(input.allowedOrigins);
        const targetOrigin = await targetHandle!.evaluate(() => window.location.origin).catch(() => '');
        if (!targetOrigin || !allowedOrigins.has(targetOrigin)) {
          return { ok: false, actual: 'Credential entry was blocked because the target field belongs to a different frame origin.' };
        }
        const markedSensitive = await targetHandle!.evaluate((element) => {
          if (!(element instanceof HTMLInputElement) && !(element instanceof HTMLTextAreaElement)) return false;
          element.setAttribute('data-webpilot-sensitive-input', 'true');
          return true;
        }).catch(() => false);
        if (!markedSensitive) {
          return { ok: false, actual: 'Credential entry is limited to a concrete input or textarea field.' };
        }
      }
      if (targetLocator || targetHandle) {
        await this.showAiMouseCursor(page, target.point.x, target.point.y, 'click');
        if (targetHandle) await targetHandle.click({ noWaitAfter: true });
        else await targetLocator!.click({ noWaitAfter: true });
        if (targetHandle) await targetHandle.focus();
        else await targetLocator!.focus();
        const focused = await (targetHandle
          ? targetHandle.evaluate((element) => element === document.activeElement || element.contains(document.activeElement))
          : targetLocator!.evaluate((element) => (
          element === document.activeElement || element.contains(document.activeElement)
          ))).catch(() => false);
        if (!focused) return { ok: false, actual: 'The keyboard target did not receive focus after Playwright click and focus.' };
      } else {
        await this.showAiMouseCursor(page, target.point.x, target.point.y, 'click');
        await page.mouse.click(target.point.x, target.point.y);
        const focused = page.locator(':focus');
        if (await focused.count().catch(() => 0) === 1) targetLocator = focused;
      }
    }
    if (await this.hasFocusedNativeSelect()) {
      return { ok: false, actual: 'Keyboard operation rejected because a native <select> is focused. Use selectOption with the select UID from takeSnapshot and an exact option value or full label; do not use letters, ArrowUp/ArrowDown, or Enter.' };
    }
    if (input.action === 'editText') {
      if (!input.selection) return { ok: false, actual: 'editText requires a caret or text selection.' };
      if (!input.operation) return { ok: false, actual: 'editText requires an operation.' };
      const selection = await this.setEditableTextSelection(targetLocator, targetHandle, input.selection).catch((error) => ({
        error: error instanceof Error ? error.message : String(error),
      }));
      if ('error' in selection) return { ok: false, actual: `editText could not establish the selection: ${selection.error}` };
      if (input.operation === 'setSelection') {
        return {
          ok: true,
          actual: selection.collapsed
            ? `Established an editable caret at offset ${selection.start}.`
            : `Selected editable text range ${selection.start}-${selection.end}: ${JSON.stringify(selection.selectedText)}.`,
          verification: {
            status: 'passed',
            detail: `selection=${selection.start}-${selection.end}; collapsed=${selection.collapsed}.`,
          },
        };
      }
      if (input.operation === 'insert' && !selection.collapsed) {
        return { ok: false, actual: 'editText insert requires a collapsed caret.' };
      }
      if ((input.operation === 'delete' || input.operation === 'replace') && selection.collapsed) {
        return { ok: false, actual: `editText ${input.operation} requires a non-collapsed text range.` };
      }
      if ((input.operation === 'insert' || input.operation === 'replace') && !input.text) {
        return { ok: false, actual: `editText ${input.operation} requires non-empty text.` };
      }
      const eventsBefore = await this.readInteractionCounts();
      const urlBefore = page.url();
      const navigationSequenceBefore = this.navigationSequenceByPage.get(page) || 0;
      const replacement = input.operation === 'delete' ? '' : input.text || '';
      if (input.operation === 'delete') await page.keyboard.press('Backspace');
      else await page.keyboard.insertText(replacement);
      return this.completeVerifiedAction(
        input.operation === 'insert'
          ? `Inserted ${replacement.length} characters at editable offset ${selection.start}.`
          : input.operation === 'delete'
            ? `Deleted editable text range ${selection.start}-${selection.end}.`
            : `Replaced editable text range ${selection.start}-${selection.end} with ${replacement.length} characters.`,
        previousGeneration,
        async () => {
          const eventsAfter = await this.readInteractionCounts();
          const inputEvents = this.interactionDelta(eventsBefore, eventsAfter, 'input');
          const navigated = page.url() !== urlBefore
            || (this.navigationSequenceByPage.get(page) || 0) !== navigationSequenceBefore;
          const valueAfter = navigated ? undefined : await this.editableValue(targetLocator, targetHandle);
          const expected = `${selection.before.slice(0, selection.start)}${replacement}${selection.before.slice(selection.end)}`;
          const normalizeEditableWhitespace = (value: string) => value.replace(/\u00a0/g, ' ');
          const verified = valueAfter !== undefined
            && normalizeEditableWhitespace(valueAfter) === normalizeEditableWhitespace(expected);
          return {
            ok: navigated || verified,
            detail: `${inputEvents} input event(s) observed; selection=${selection.start}-${selection.end}; operation=${input.operation}; verified=${verified}; navigation=${navigated}.`,
          };
        },
      );
    }
    if (input.action === 'type') {
      if (typeof input.text !== 'string') return { ok: false, actual: 'Keyboard type requires text.' };
      if (input.allowedOrigins?.length) {
        const allowedOrigins = normalizedOriginSet(input.allowedOrigins);
        const currentTarget = targetHandle
          ? await targetHandle.evaluate((element) => ({
              focused: element === document.activeElement || element.contains(document.activeElement),
              origin: window.location.origin,
            })).catch(() => undefined)
          : targetLocator
            ? await targetLocator.evaluate((element) => ({
                focused: element === document.activeElement || element.contains(document.activeElement),
                origin: window.location.origin,
              })).catch(() => undefined)
            : undefined;
        if (!currentTarget?.focused || !allowedOrigins.has(currentTarget.origin)) {
          return { ok: false, actual: 'Credential entry was blocked because the target navigated, detached, lost focus, or changed frame origin.' };
        }
      }
      const text = input.text;
      const editable = targetHandle
        ? await targetHandle.isEditable().catch(() => false)
        : targetLocator
          ? await targetLocator.isEditable().catch(() => false)
        : await page.locator(':focus').isEditable().catch(() => false);
      if (!editable) return { ok: false, actual: 'Keyboard type requires an editable focused textbox or contenteditable target.' };
      const valueBefore = await this.editableValue(targetLocator, targetHandle);
      const eventsBefore = await this.readInteractionCounts();
      const urlBefore = page.url();
      const navigationSequenceBefore = this.navigationSequenceByPage.get(page) || 0;
      const selectAllKey = process.platform === 'darwin' ? 'Meta+A' : 'Control+A';
      if (input.replace !== false) {
        if (targetHandle || targetLocator) {
          if (targetHandle) await targetHandle.press(selectAllKey);
          else await targetLocator!.press(selectAllKey);
          if (targetHandle) await targetHandle.press('Backspace');
          else await targetLocator!.press('Backspace');
        } else {
          await page.keyboard.press(selectAllKey);
          await page.keyboard.press('Backspace');
        }
      }
      const delay = boundedNonNegativeIntegerEnv('BROWSER_KEYBOARD_TYPE_DELAY_MS', 50, 200, this.runtimeEnvironment());
      if (targetHandle) await targetHandle.type(text, { delay });
      else if (targetLocator) await targetLocator.pressSequentially(text, { delay });
      else await page.keyboard.type(text, { delay });
      if (input.followByEnter) {
        if (targetHandle) await targetHandle.press('Enter');
        else if (targetLocator) await targetLocator.press('Enter');
        else await page.keyboard.press('Enter');
      }
      return this.completeVerifiedAction(
        `Typed ${text.length} characters${input.followByEnter ? ' and pressed Enter' : ''}.`,
        previousGeneration,
        async () => {
          const eventsAfter = await this.readInteractionCounts();
          const keyEvents = this.interactionDelta(eventsBefore, eventsAfter, 'keydown');
          const inputEvents = this.interactionDelta(eventsBefore, eventsAfter, 'input');
          const navigated = page.url() !== urlBefore
            || (this.navigationSequenceByPage.get(page) || 0) !== navigationSequenceBefore;
          const valueAfter = navigated ? undefined : await this.editableValue(targetLocator, targetHandle);
          const valueChanged = valueBefore !== undefined && valueAfter !== undefined && valueBefore !== valueAfter;
          const delivered = text.length > 0
            ? inputEvents > 0 || valueChanged
            : input.replace !== false ? inputEvents > 0 || valueChanged || valueBefore === '' : true;
          return {
            // Native non-US text may emit input without keydown/keyup. Delivery
            // is separate from the component committing its model on blur/selection.
            ok: navigated || delivered,
            detail: `${keyEvents} keydown and ${inputEvents} input event(s) observed; valueLength ${valueBefore?.length ?? '?'}→${valueAfter?.length ?? '?'}; navigation=${navigated}.`,
          };
        },
      );
    }
    if (input.action === 'press') {
      if (!input.key) return { ok: false, actual: 'Keyboard press requires key.' };
      const eventsBefore = await this.readInteractionCounts();
      const urlBefore = page.url();
      await page.keyboard.press(input.key);
      return this.completeVerifiedAction(`Pressed ${input.key}.`, previousGeneration, async () => {
        const eventsAfter = await this.readInteractionCounts();
        const keyEvents = this.interactionDelta(eventsBefore, eventsAfter, 'keydown');
        const navigated = page.url() !== urlBefore;
        return { ok: keyEvents > 0 || navigated, detail: `${keyEvents} keydown event(s) observed; navigation=${navigated}.` };
      });
    }
    const keys = (input.keys || []).map((key) => key.trim()).filter(Boolean);
    if (!keys.length) return { ok: false, actual: 'Keyboard shortcut requires a non-empty keys array.' };
    const eventsBefore = await this.readInteractionCounts();
    await page.keyboard.press(keys.join('+'));
    return this.completeVerifiedAction(`Pressed shortcut ${keys.join('+')}.`, previousGeneration, async () => {
      const eventsAfter = await this.readInteractionCounts();
      const keyEvents = this.interactionDelta(eventsBefore, eventsAfter, 'keydown');
      return { ok: keyEvents > 0, detail: `${keyEvents} keydown event(s) observed for the shortcut.` };
    });

    });
  }

  private emptySimplifiedDomObservation(message?: string): BrowserDomObservation {
    const elements = message || '[empty DOM elements]';
    return {
      actions: elements,
      actionsCharLength: elements.length,
      elements,
      elementsCharLength: elements.length,
      text: elements,
      textCharLength: elements.length,
      tree: elements,
      treeCharLength: elements.length,
      domNodeCount: 0,
      interactiveNodeCount: 0,
      usedWorkers: false,
      errors: [],
      timings: { totalMs: 0 },
    };
  }

  private domObservationDepth(pathValue?: string, framePath?: string) {
    const depthFromPath = (value?: string) => {
      const parts = String(value || '')
        .split('.')
        .map((item) => Number(String(item).trim()))
        .filter((item) => Number.isInteger(item) && item >= 0);
      return Math.max(0, parts.length - 1);
    };
    const frameDepth = framePath ? depthFromPath(framePath) + 1 : 0;
    return Math.min(frameDepth + depthFromPath(pathValue), 24);
  }

  private domObservationIndent(pathValue?: string, framePath?: string) {
    return '  '.repeat(this.domObservationDepth(pathValue, framePath));
  }

  private async readSimplifiedDomTree(options: {
    scope?: 'visible' | 'full';
    timings?: Record<string, number>;
    maxChars?: number;
    maxElements?: number;
    resetDomVisibleIds?: boolean;
  } = {}): Promise<BrowserSimplifiedDomTreeResult> {
    const startedAt = Date.now();
    const fullScope = options.scope === 'full';
    const defaultMaxElements = fullScope
      ? numericLimitFromEnv('DOM_CUA_FULL_MAX_ELEMENTS', numericLimitFromEnv('DOM_CUA_MAX_ELEMENTS', 600, this.runtimeEnvironment()), this.runtimeEnvironment())
      : numericLimitFromEnv('DOM_CUA_MAX_ELEMENTS', 200, this.runtimeEnvironment());
    const defaultMaxChars = fullScope
      ? numericLimitFromEnv('DOM_CUA_FULL_MAX_CHARS', numericLimitFromEnv('DOM_CUA_MAX_CHARS', 60000, this.runtimeEnvironment()), this.runtimeEnvironment())
      : numericLimitFromEnv('DOM_CUA_MAX_CHARS', 20000, this.runtimeEnvironment());
    const maxElements = Math.max(1, Math.floor(Number(options.maxElements) || defaultMaxElements));
    const maxChars = Math.max(1, Math.floor(Number(options.maxChars) || defaultMaxChars));
    const addTiming = (name: string, startedAt: number) => {
      if (options.timings) options.timings[name] = (options.timings[name] || 0) + Date.now() - startedAt;
    };
    this.lastDomNodeReferences = new Map();
    const frameLimit = numericLimitFromEnv('DOM_CUA_FRAME_LIMIT', Number.MAX_SAFE_INTEGER, this.runtimeEnvironment());
    const fullFrameSnapshotsPromise = fullScope
      ? timedBrowserStep(options.timings, 'readFullFrameDomSnapshotsMs', () => this.readFullFrameDomSnapshots(maxElements, maxChars, frameLimit, options.timings))
      : undefined;
    const mainSnapshot = fullScope
      ? await timedBrowserStep(options.timings, 'readMainFullDomSnapshotMs', () => this.readFullDomSnapshot(this.activePage.mainFrame(), maxElements, maxChars))
      : await timedBrowserStep(options.timings, 'readMainVisibleDomSnapshotMs', () => this.readVisibleDomSnapshot(this.activePage.mainFrame(), maxElements, maxChars));
    if (!mainSnapshot) {
      const tree = 'DOM runtime is not available on this page. Retry after the page settles.';
      const observation = this.emptySimplifiedDomObservation(tree);
      observation.timings.totalMs = Date.now() - startedAt;
      return { tree, observation };
    }
    this.resetDomVisibleIdState(mainSnapshot.stateKey, options.resetDomVisibleIds === true);

    const treeLines: string[] = [];
    const actionLines: string[] = [];
    const actionContextLines: string[] = [];
    const actionContextIds = new Map<string, string>();
    let actionSnapshotChars = 'Contexts:\n\nInteractive elements:\n'.length;
    const textLines: string[] = [];
    const textSeen = new Set<string>();
    let chars = 0;
    let textChars = 0;
    let domNodeCount = 0;
    let interactiveNodeCount = 0;
    const actionReferenceIds = new Set<string>();
    const references: DomNodeReference[] = [];
    const appendText = (value?: string) => {
      const text = String(value || '').replace(/\s+/g, ' ').trim();
      if (!text || textSeen.has(text)) return;
      const lineChars = text.length + (textLines.length === 0 ? 0 : 1);
      if (textChars + lineChars > maxChars) return;
      textSeen.add(text);
      textLines.push(text);
      textChars += lineChars;
    };
    const formatActionSnapshot = (contexts: string[], actions: string[]) => {
      if (!actions.length) return '';
      if (!contexts.length) return actions.join('\n');
      return [
        'Contexts:',
        ...contexts.map((context) => `- ${context}`),
        '',
        'Interactive elements:',
        ...actions,
      ].join('\n');
    };
    const compactActionContextLabel = (value?: string) => {
      const normalized = String(value || '').replace(/\s+/g, ' ').trim();
      return normalized.length > 160 ? `${normalized.slice(0, 157)}...` : normalized;
    };
    const actionContext = (byPath: Map<string, BrowserUseVisibleDomSnapshot['items'][number]>, item: BrowserUseVisibleDomSnapshot['items'][number], framePath?: string, frameUrl?: string) => {
      const labels: string[] = [];
      if (framePath) labels.push(compactActionContextLabel(`iframe ${framePath}${frameUrl ? ` ${frameUrl}` : ''}`));
      const parts = item.path.split('.');
      for (let length = 1; length < parts.length; length += 1) {
        const ancestor = byPath.get(parts.slice(0, length).join('.'));
        const label = compactActionContextLabel(ancestor?.label);
        if (label && label !== item.label && !labels.includes(label)) labels.push(label);
      }
      return labels.slice(-4).join(' > ').replace(/--/g, '-');
    };
    const appendSnapshot = (
      snapshot: BrowserUseVisibleDomSnapshot,
      framePath?: string,
      frameUrl?: string,
      viewportClip?: BrowserUseViewportClip,
      options: { includeTree?: boolean; includeActions?: boolean; includeText?: boolean } = { includeTree: true, includeActions: true, includeText: true },
    ) => {
      const itemByPath = new Map(snapshot.items.map((entry) => [entry.path, entry]));
      if (options.includeTree && framePath && snapshot.items.length) {
        const frameLine = `<!-- iframe ${framePath}${frameUrl ? ` url="${frameUrl}"` : ''} -->`;
        const frameLineChars = frameLine.length + (treeLines.length === 0 ? 0 : 1);
        if (chars + frameLineChars <= maxChars) {
          treeLines.push(frameLine);
          chars += frameLineChars;
        }
      }
      for (const item of snapshot.items) {
        const publicId = this.publicDomVisibleId(snapshot.stateKey, item.ref);
        const indent = this.domObservationIndent(item.path, framePath);
        const line = `${indent}${item.line.replace(`node_id=${item.ref}`, `uid=${publicId}`)}`;
        if (options.includeTree) {
          const lineChars = line.length + (treeLines.length === 0 ? 0 : 1);
          if (treeLines.length < maxElements && chars + lineChars <= maxChars) {
            treeLines.push(line);
            chars += lineChars;
            domNodeCount += 1;
          }
        }
        if (options.includeText) appendText(item.label);
        if (options.includeActions && item.interactive) {
          if (!actionReferenceIds.has(publicId)) {
            actionReferenceIds.add(publicId);
            interactiveNodeCount += 1;
          }
        }
        references.push(indexDomNodeReference({
          id: publicId,
          interactive: item.interactive,
          capabilities: item.capabilities,
          confidence: item.confidence,
          contextText: item.contextText,
          priority: item.priority,
          contextId: snapshot.stateKey,
          label: item.label,
          line,
          localRef: item.ref,
          path: item.path,
          locatorCandidates: item.locatorCandidates,
          signals: item.signals,
          framePath,
          frameUrl,
          descriptor: item.descriptor,
          state: item.state,
          tag: item.tag,
          viewportClip,
        }));
      }
      if (options.includeActions) {
        const actionTier = (item: BrowserUseVisibleDomSnapshot['items'][number]) => {
          if ((item.priority || 0) >= 60) return 0;
          if ((item.priority || 0) >= 35) return 1;
          if (item.confidence === 'high') return 2;
          if (item.confidence === 'medium') return 3;
          return 4;
        };
        const prioritizedActions = snapshot.items
          .map((item, index) => ({ item, index }))
          .filter(({ item }) => item.interactive)
          .sort((left, right) => actionTier(left.item) - actionTier(right.item) || left.index - right.index);
        for (const { item } of prioritizedActions) {
          const publicId = this.publicDomVisibleId(snapshot.stateKey, item.ref);
          const indent = this.domObservationIndent(item.path, framePath);
          const line = `${indent}${item.line.replace(`node_id=${item.ref}`, `uid=${publicId}`)}`;
          const context = actionContext(itemByPath, item, framePath, frameUrl);
          const existingContextId = context ? actionContextIds.get(context) : undefined;
          const contextId = existingContextId || (context ? `c${actionContextIds.size + 1}` : undefined);
          const actionLine = contextId ? `${line} ctx=${contextId}` : line;
          const contextLine = context && contextId && !existingContextId ? `${contextId}: ${context}` : '';
          const addedChars = actionLine.length + 1 + (contextLine ? contextLine.length + 1 : 0);
          if (actionSnapshotChars + addedChars > maxChars || actionLines.length >= maxElements) continue;
          if (contextLine) {
            actionContextIds.set(context, contextId!);
            actionContextLines.push(contextLine);
          }
          actionLines.push(actionLine);
          actionSnapshotChars += addedChars;
        }
      }
    };

    const appendMainStartedAt = Date.now();
    appendSnapshot(mainSnapshot, undefined, undefined, undefined, { includeTree: true, includeActions: !fullScope, includeText: true });
    addTiming('appendMainDomSnapshotMs', appendMainStartedAt);
    const frameSnapshots = fullScope
      ? await fullFrameSnapshotsPromise || []
      : await timedBrowserStep(options.timings, 'readVisibleFrameDomSnapshotsMs', () => this.readVisibleFrameDomSnapshots(mainSnapshot.viewport, maxElements, maxChars, frameLimit, options.timings));
    const appendFramesStartedAt = Date.now();
    for (const frameSnapshot of frameSnapshots) {
      appendSnapshot(frameSnapshot.snapshot, frameSnapshot.framePath, frameSnapshot.frameUrl, frameSnapshot.viewportClip, { includeTree: true, includeActions: !fullScope, includeText: true });
    }
    addTiming('appendFrameDomSnapshotsMs', appendFramesStartedAt);
    if (fullScope) {
      const appendActionsStartedAt = Date.now();
      const mainActionSnapshot = await timedBrowserStep(options.timings, 'readMainActionDomSnapshotMs', () => this.readVisibleDomSnapshot(this.activePage.mainFrame(), maxElements, maxChars, undefined, true));
      if (mainActionSnapshot) appendSnapshot(mainActionSnapshot, undefined, undefined, undefined, { includeTree: false, includeActions: true, includeText: true });
      const actionFrameSnapshots = mainActionSnapshot
        ? await timedBrowserStep(options.timings, 'readActionFrameDomSnapshotsMs', () => this.readVisibleFrameDomSnapshots(mainActionSnapshot.viewport, maxElements, maxChars, frameLimit, options.timings, true))
        : [];
      for (const frameSnapshot of actionFrameSnapshots) {
        appendSnapshot(frameSnapshot.snapshot, frameSnapshot.framePath, frameSnapshot.frameUrl, frameSnapshot.viewportClip, { includeTree: false, includeActions: true, includeText: true });
      }
      addTiming('appendActionDomSnapshotMs', appendActionsStartedAt);
    }

    const referenceMapStartedAt = Date.now();
    this.lastDomNodeReferences = new Map(references.map((reference) => [reference.id, reference]));
    addTiming('buildDomNodeReferenceMapMs', referenceMapStartedAt);
    const tree = treeLines.join('\n') || (fullScope ? '[empty full DOM snapshot]' : '[empty visible DOM snapshot]');
    const actions = formatActionSnapshot(actionContextLines, actionLines) || '[no visible actionable elements]';
    const text = textLines.join('\n') || '[no visible page text]';
    const elements = tree;
    return {
      tree,
      observation: {
        actions,
        actionsCharLength: actions.length,
        elements,
        elementsCharLength: elements.length,
        text,
        textCharLength: text.length,
        tree,
        treeCharLength: tree.length,
        domNodeCount,
        interactiveNodeCount,
        usedWorkers: false,
        errors: [],
        timings: { totalMs: Date.now() - startedAt },
      },
    };
  }

  private async snapshotFrameTargets() {
    const mainFrame = this.activePage.mainFrame();
    const iframeTargets = this.activePage.frames()
      .filter((frame) => frame !== mainFrame)
      .map((frame) => ({ frame, framePath: this.getFramePath(frame) }))
      .filter((target): target is { frame: Frame; framePath: string } => target.framePath !== undefined)
      .sort((left, right) => this.comparePathString(left.framePath, right.framePath));
    const displayNoneFramePaths = new Set<string>();
    const targets: Array<{ frame: Frame; framePath?: string; frameUrl?: string }> = [
      { frame: mainFrame, frameUrl: mainFrame.url() || undefined },
    ];

    for (const target of iframeTargets) {
      const separator = target.framePath.lastIndexOf('.');
      const parentFramePath = separator >= 0 ? target.framePath.slice(0, separator) : undefined;
      if (parentFramePath && displayNoneFramePaths.has(parentFramePath)) {
        displayNoneFramePaths.add(target.framePath);
        continue;
      }
      if (await this.frameElementIsInsideDisplayNoneSubtree(target.frame)) {
        displayNoneFramePaths.add(target.framePath);
        continue;
      }
      targets.push({
        frame: target.frame,
        framePath: target.framePath,
        frameUrl: target.frame.url() || undefined,
      });
    }
    return targets;
  }

  private async frameElementIsInsideDisplayNoneSubtree(frame: Frame) {
    const handle = await frame.frameElement().catch(() => undefined);
    if (!handle) return true;
    try {
      return await handle.evaluate((frameElement) => {
        let current: Element | null = frameElement as Element;
        while (current) {
          if (window.getComputedStyle(current).display === 'none') return true;
          const root = current.getRootNode();
          current = current.parentElement || (root instanceof ShadowRoot ? root.host : null);
        }
        return false;
      });
    } catch {
      return true;
    } finally {
      await handle.dispose().catch(() => undefined);
    }
  }

  private resetDomVisibleIdState(mainSnapshotKey: string, force = false) {
    if (!force && this.domVisibleSnapshotKey === mainSnapshotKey) return;
    this.domVisibleEpoch += 1;
    this.domVisibleSnapshotKey = mainSnapshotKey;
    this.domVisibleObservationId = undefined;
    this.domVisibleExposedReferenceIds.clear();
    this.domVisiblePublicIdByFrameLocalRef.clear();
    this.domVisibleNextPublicId = 1;
  }

  private publicDomVisibleId(stateKey: string, localRef: string) {
    const key = `${stateKey}:${localRef}`;
    let id = this.domVisiblePublicIdByFrameLocalRef.get(key);
    if (!id) {
      // Keep DOM-observation UIDs in a separate namespace from CDP snapshot UIDs.
      // The same registry is then updated by incremental MutationObserver deltas.
      id = `dom-${this.domVisibleEpoch}-${this.domVisibleNextPublicId++}`;
      this.domVisiblePublicIdByFrameLocalRef.set(key, id);
    }
    return id;
  }

  private exposeDomReferencesFromText(content: string) {
    for (const match of content.matchAll(/\buid=(dom-\d+-\d+)\b/g)) {
      if (this.lastDomNodeReferences.has(match[1])) this.domVisibleExposedReferenceIds.add(match[1]);
    }
  }

  private bindDomReferencesToObservation(observationId: string) {
    this.domVisibleObservationId = observationId;
    this.domVisibleExposedReferenceIds.clear();
    for (const [id, reference] of this.lastDomNodeReferences) {
      this.lastDomNodeReferences.set(id, { ...reference, observationId });
    }
  }

  private removeDomVisibleReference(stateKey: string, localRef: string) {
    const key = `${stateKey}:${localRef}`;
    const uid = this.domVisiblePublicIdByFrameLocalRef.get(key);
    if (!uid) return undefined;
    this.domVisiblePublicIdByFrameLocalRef.delete(key);
    this.lastDomNodeReferences.delete(uid);
    return uid;
  }

  private domObservationReference(
    stateKey: string,
    item: BrowserUseVisibleDomSnapshot['items'][number],
    framePath?: string,
    frameUrl?: string,
    viewportClip?: BrowserUseViewportClip,
  ): DomNodeReference {
    const id = this.publicDomVisibleId(stateKey, item.ref);
    return indexDomNodeReference({
      id,
      observationId: this.domVisibleObservationId,
      interactive: item.interactive,
      capabilities: item.capabilities,
      confidence: item.confidence,
      contextText: item.contextText,
      priority: item.priority,
      contextId: stateKey,
      label: item.label,
      line: item.line.replace(`node_id=${item.ref}`, `uid=${id}`),
      locatorCandidates: item.locatorCandidates,
      localRef: item.ref,
      path: item.path,
      signals: item.signals,
      framePath,
      frameUrl,
      descriptor: item.descriptor,
      state: item.state,
      surfaceId: item.surfaceId,
      tag: item.tag,
      viewportClip,
    });
  }

  private domObservationExtraLine(item: BrowserUseVisibleDomSnapshot['items'][number]) {
    // Extra nodes are context only. Do not expose their page-local node id as a
    // uid, because callers must not attempt an action through this channel.
    return item.line.replace(`node_id=${item.ref}`, 'extra=true');
  }

  private domObservationValidationError(line: string) {
    if (!/(?:\bclass="[^"]*\b(?:error|errors|field-error|validation-error|aui-message-error)\b|\brole="alert"|\baria-invalid="true")/i.test(line)) return undefined;
    const text = line.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    return text || line;
  }

  /**
   * Read the lightweight DOM-observation snapshot used as the baseline for
   * incremental MutationObserver updates. It intentionally avoids CDP
   * DOMSnapshot/AX collection, which is reserved for explicit semantic search
   * tools and is never run after every action.
   */
  async readDomObservationSnapshot(options: { cursor?: string; mode?: BrowserSnapshotView; maxOutputChars?: number } = {}) {
    return this.withSessionOperation(async () => {

    const startedAt = Date.now();
    const cursor = options.cursor ? parseDomObservationCursor(options.cursor) : undefined;
    if (options.cursor && !cursor) throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'Invalid DOM-observation snapshot cursor. Read a fresh snapshot without a cursor.');

    if (cursor) {
      if (!options.mode) throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'Snapshot continuation requires the same explicit mode together with cursor.');
      const record = this.domObservationPagination;
      if (!record || record.id !== cursor.id || record.mode !== cursor.mode) {
        throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'The DOM-observation snapshot cursor is no longer available. Read a fresh snapshot without a cursor.');
      }
      if (options.mode && options.mode !== cursor.mode) {
        throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, `Snapshot cursor mode is ${cursor.mode}; do not change mode while paging.`);
      }
      const page = readDomObservationPage(record, cursor.index);
      this.exposeDomReferencesFromText(page.content);
      return {
        ...page,
        snapshotId: this.domVisibleObservationId,
        mode: record.mode,
        pageSummary: record.mode === 'changes'
          ? `Inter-action changes: page ${page.pageNumber}/${page.totalPages}, entries ${page.startIndex + 1}-${page.startIndex + page.returnedEntries}/${page.totalEntries}.`
          : `DOM snapshot ${record.mode}: page ${page.pageNumber}/${page.totalPages}, entries ${page.startIndex + 1}-${page.startIndex + page.returnedEntries}/${page.totalEntries}.`,
        nodeCount: this.lastDomNodeReferences.size,
        actionableCount: [...this.lastDomNodeReferences.values()].filter((reference) => reference.interactive).length,
        observation: record.observation,
        timings: { readDomObservationMs: Date.now() - startedAt },
      };
    }

    const mode = options.mode || 'actionable';
    const pageMaxChars = Math.max(4000, Math.min(domObservationPageCharLimit(mode),
      Number.isFinite(options.maxOutputChars) ? Math.floor(options.maxOutputChars!) : domObservationPageCharLimit(mode)));
    if (mode === 'changes') {
      const changes = await this.readInterActionChangeJournal();
      const observation = await this.readPageObservation();
      const changeLines = [this.pageObservationLine(observation), ...changes.lines];
      const record: DomObservationPagination = {
        id: `dom-observation-${++this.domObservationPaginationSequence}`,
        lines: changeLines,
        mode,
        navigationSequence: this.navigationSequenceByPage.get(this.activePage) || 0,
        observation,
        pageMaxChars,
        pageStarts: domObservationPageStarts(changeLines, pageMaxChars),
        page: this.activePage,
        url: this.activePage.url(),
      };
      this.domObservationPagination = record;
      const page = readDomObservationPage(record, 0);
      this.exposeDomReferencesFromText(page.content);
      return {
        ...page,
        snapshotId: this.domVisibleObservationId,
        mode,
        pageSummary: `Inter-action changes ${changes.journal.id}: page ${page.pageNumber}/${page.totalPages}, entries ${page.startIndex + 1}-${page.startIndex + page.returnedEntries}/${page.totalEntries}.`,
        nodeCount: 0,
        actionableCount: 0,
        observation,
        timings: { readDomObservationMs: Date.now() - startedAt },
      };
    }

    const maxElements = numericLimitFromEnv('DOM_CUA_PAGED_MAX_ELEMENTS', 10000, this.runtimeEnvironment());
    const maxChars = numericLimitFromEnv('DOM_CUA_PAGED_MAX_CHARS', 1000000, this.runtimeEnvironment());
    const result = await this.readSimplifiedDomTree({
      scope: mode === 'full' || mode === 'text' ? 'full' : 'visible',
      maxChars,
      maxElements,
      resetDomVisibleIds: true,
    });
    const source = mode === 'text'
      ? result.observation.text
      : mode === 'full'
        ? result.observation.tree
        : result.observation.actions;
    const observation = await this.readPageObservation();
    const lines = [
      this.pageObservationLine(observation),
      ...source.replaceAll(/\bnode_id=/g, 'uid=').split('\n'),
    ];
    const record: DomObservationPagination = {
      id: `dom-observation-${++this.domObservationPaginationSequence}`,
      lines,
      mode,
      navigationSequence: this.navigationSequenceByPage.get(this.activePage) || 0,
      observation,
      pageMaxChars,
      pageStarts: domObservationPageStarts(lines, pageMaxChars),
      page: this.activePage,
      url: this.activePage.url(),
    };
    this.domObservationPagination = record;
    this.bindDomReferencesToObservation(record.id);
    // Establish the returned snapshot as the delta baseline without walking
    // historical page-load mutations. A queue discard is intentionally O(1).
    await this.discardDomChanges();
    const page = readDomObservationPage(record, 0);
    this.exposeDomReferencesFromText(page.content);
    return {
      ...page,
      snapshotId: record.id,
      mode,
      pageSummary: `DOM snapshot ${mode}: page ${page.pageNumber}/${page.totalPages}, entries ${page.startIndex + 1}-${page.startIndex + page.returnedEntries}/${page.totalEntries}.`,
      nodeCount: result.observation.domNodeCount,
      actionableCount: result.observation.interactiveNodeCount,
      observation,
      timings: { ...result.observation.timings, readDomObservationMs: Date.now() - startedAt },
    };

    });
  }

  /**
   * Consume only the mutations observed since the previous call. Removed nodes
   * are deleted from the authoritative UID registry before the result is
   * returned, so a later UID action cannot silently target a stale element.
   */
  async readDomChanges(abortSignal?: AbortSignal): Promise<BrowserActionResult> {
    return this.withSessionOperation(async (queueSignal) => {
    const signal = abortSignal || queueSignal;
    signal.throwIfAborted();

    const mainFrame = this.activePage.mainFrame();
    const frames = this.actionFrames();
    const added: string[] = [];
    const updated: string[] = [];
    const removed: string[] = [];
    const extraAdded: string[] = [];
    const extraUpdated: string[] = [];
    const validationErrors = new Set<string>();
    const observations: BrowserPageObservation[] = [];
    let epoch = 0;
    let overflow = false;

    const frameDeltas = await mapWithConcurrency(frames, this.snapshotFrameConcurrency(), async (frame) => {
      const framePath = frame === mainFrame ? undefined : this.getFramePath(frame);
      if (frame !== mainFrame && framePath === undefined) return undefined;
      signal.throwIfAborted();
      await this.ensureBrowserPageRuntime(frame, signal);
      signal.throwIfAborted();
      const delta = await frame.evaluate(() => {
        const runtime = (window as WindowWithAiDomRuntime).__aiDomRuntime;
        return runtime?.visibleDomDelta();
      }).catch(() => undefined);
      return delta ? { delta, frame, framePath } : undefined;
    });

    signal.throwIfAborted();
    for (const entry of frameDeltas) {
      if (!entry) continue;
      const { delta, frame, framePath } = entry;
      epoch = Math.max(epoch, delta.epoch);
      overflow ||= delta.overflow;
      const activeSurfaceIds = new Set([
        ...delta.observation.topSurfaceIds,
        ...delta.observation.surfaceStack.map((surface) => surface.id),
      ]);
      const prioritizedItems = (items: BrowserUseVisibleDomSnapshot['items'], maxItems = 60) => {
        const ordered = [...items].sort((left, right) => (
          Number(Boolean(right.surfaceId && activeSurfaceIds.has(right.surfaceId)))
          - Number(Boolean(left.surfaceId && activeSurfaceIds.has(left.surfaceId)))
          || right.priority - left.priority
        ));
        if (ordered.length > maxItems) overflow = true;
        return ordered.slice(0, maxItems);
      };
      const deltaAdded = prioritizedItems(delta.added);
      const deltaUpdated = prioritizedItems(delta.updated);
      const deltaExtraAdded = prioritizedItems(delta.extra.added, 40);
      const deltaExtraUpdated = prioritizedItems(delta.extra.updated, 40);
      observations.push({
        ...delta.observation,
        surfaces: delta.observation.surfaces.map((surface) => ({
          ...surface,
          ...(framePath ? { framePath } : {}),
        })),
        surfaceStack: delta.observation.surfaceStack.map((surface) => ({
          ...surface,
          ...(framePath ? { framePath } : {}),
        })),
        ...(delta.observation.activeSurface ? {
          activeSurface: {
            ...delta.observation.activeSurface,
            ...(framePath ? { framePath } : {}),
          },
        } : {}),
      });
      const frameUrl = frame.url() || undefined;
      for (const localRef of delta.removedRefs) {
        const uid = this.removeDomVisibleReference(delta.stateKey, localRef);
        if (uid) removed.push(uid);
      }
      for (const item of deltaAdded) {
        const reference = this.domObservationReference(delta.stateKey, item, framePath, frameUrl);
        this.lastDomNodeReferences.set(reference.id, reference);
        this.domVisibleExposedReferenceIds.add(reference.id);
        added.push(reference.line);
        const validationError = this.domObservationValidationError(reference.line);
        if (validationError) validationErrors.add(validationError);
      }
      for (const item of deltaUpdated) {
        const reference = this.domObservationReference(delta.stateKey, item, framePath, frameUrl);
        this.lastDomNodeReferences.set(reference.id, reference);
        this.domVisibleExposedReferenceIds.add(reference.id);
        updated.push(reference.line);
        const validationError = this.domObservationValidationError(reference.line);
        if (validationError) validationErrors.add(validationError);
      }
      for (const item of deltaExtraAdded) {
        const line = this.domObservationExtraLine(item);
        extraAdded.push(line);
        const validationError = this.domObservationValidationError(line);
        if (validationError) validationErrors.add(validationError);
      }
      for (const item of deltaExtraUpdated) {
        const line = this.domObservationExtraLine(item);
        extraUpdated.push(line);
        const validationError = this.domObservationValidationError(line);
        if (validationError) validationErrors.add(validationError);
      }
    }
    const extraErrors = this.domChangeErrors.splice(0);
    const mainObservation = observations[0];
    const selectedSurface = observations
      .flatMap((item) => item.activeSurface ? [{ observation: item, surface: item.activeSurface }] : [])
      .sort((left, right) => (
        Number(right.surface.likelyOverlay) - Number(left.surface.likelyOverlay)
        || Number(right.surface.modal) - Number(left.surface.modal)
        || right.surface.activationOrder - left.surface.activationOrder
        || right.surface.zIndex - left.surface.zIndex
      ))[0];
    const observation: BrowserPageObservation = {
      epoch: observations.reduce((max, item) => Math.max(max, item.epoch), epoch),
      url: mainObservation?.url || this.activePage.url(),
      title: mainObservation?.title || await this.activePage.title().catch(() => ''),
      ...(mainObservation?.focusedElement ? { focusedElement: mainObservation.focusedElement } : {}),
      ...(selectedSurface ? { activeSurface: selectedSurface.surface } : {}),
      surfaces: observations.flatMap((item) => item.surfaces),
      surfaceStack: selectedSurface?.observation.surfaceStack || mainObservation?.surfaceStack || [],
      topSurfaceIds: observations.flatMap((item) => item.topSurfaceIds),
      surfaceTransition: selectedSurface?.observation.surfaceTransition || mainObservation?.surfaceTransition || 'initial',
    };

    return {
      ok: true,
      actual: 'DOM incremental changes captured.',
      snapshotId: this.domVisibleObservationId,
      observation,
      domChanges: {
        snapshotId: this.domVisibleObservationId,
        epoch,
        added,
        updated,
        removed,
        extra: { added: extraAdded, updated: extraUpdated, errors: extraErrors, validationErrors: [...validationErrors] },
        overflow,
        observation,
      },
    };

    });
  }

  private async discardDomChanges(signal?: AbortSignal) {
    signal?.throwIfAborted();
    const frames = this.activePage.frames();
    const epochs = await Promise.all(frames.map(async (frame) => {
      const revision = this.browserRuntimeRevisionByFrame.get(frame);
      const result = await frame.evaluate(() => (window as WindowWithAiDomRuntime).__aiDomRuntime?.discardDomChanges())
        .catch(() => undefined);
      return [frame, { epoch: result?.epoch, revision }] as const;
    }));
    signal?.throwIfAborted();
    this.domChangeErrors = [];
    return new Map(epochs);
  }

  private intersectViewportClip(left: BrowserUseViewportClip, right: BrowserUseViewportClip) {
    const clip = {
      bottom: Math.min(left.bottom, right.bottom),
      left: Math.max(left.left, right.left),
      right: Math.min(left.right, right.right),
      top: Math.max(left.top, right.top),
    };
    return clip.right > clip.left && clip.bottom > clip.top ? clip : undefined;
  }


  private async readVisibleDomSnapshot(
    target: Page | Frame,
    maxElements: number,
    maxChars: number,
    viewportClip?: BrowserUseViewportClip,
    preserveExistingRefs = false,
  ) {
    return this.readDomSnapshot(target, 'visible', {
      maxChars,
      maxElements,
      preserveExistingRefs,
      viewportClip,
    });
  }

  private async readFullDomSnapshot(
    target: Page | Frame,
    maxElements: number,
    maxChars: number,
    preserveExistingRefs = false,
  ) {
    return this.readDomSnapshot(target, 'full', { maxChars, maxElements, preserveExistingRefs });
  }

  private async readDomSnapshot(
    target: Page | Frame,
    mode: 'full' | 'visible',
    input: {
      maxChars: number;
      maxElements: number;
      preserveExistingRefs?: boolean;
      viewportClip?: BrowserUseViewportClip;
    },
  ) {
    await this.ensureBrowserPageRuntime(target);
    return target.evaluate(({ mode: snapshotMode, options }) => {
      const runtime = (window as WindowWithAiDomRuntime).__aiDomRuntime!;
      return snapshotMode === 'full'
        ? runtime?.fullDomSnapshot(options)
        : runtime?.visibleDomSnapshot(options);
    }, { mode, options: input }).catch(() => undefined);
  }

  private async readFullFrameDomSnapshots(
    maxElements: number,
    maxChars: number,
    frameLimit: number,
    timings?: Record<string, number>,
    preserveExistingRefs = false,
  ): Promise<Array<{
    framePath: string;
    frameUrl?: string;
    snapshot: BrowserUseVisibleDomSnapshot;
    viewportClip?: BrowserUseViewportClip;
  }>> {
    const frames = this.activePage.frames().filter((frame) => frame !== this.activePage.mainFrame());
    type FullFrameSnapshot = {
      framePath: string;
      frameUrl?: string;
      snapshot: BrowserUseVisibleDomSnapshot;
      viewportClip?: BrowserUseViewportClip;
    };

    const snapshots = await mapWithConcurrency(frames.slice(0, frameLimit), this.snapshotFrameConcurrency(), async (frame): Promise<FullFrameSnapshot | undefined> => {
      const framePath = this.getFramePath(frame);
      if (framePath === undefined) return undefined;
      const snapshot = await timedBrowserStep(timings, 'readFrameFullDomSnapshotMs', () => this.readFullDomSnapshot(frame, maxElements, maxChars, preserveExistingRefs));
      if (!snapshot) return undefined;
      return {
        framePath,
        frameUrl: frame.url() || undefined,
        snapshot,
      };
    });
    return snapshots.filter((snapshot): snapshot is FullFrameSnapshot => Boolean(snapshot));
  }

  private async readVisibleFrameDomSnapshots(
    topViewport: BrowserUseViewportClip,
    maxElements: number,
    maxChars: number,
    frameLimit: number,
    timings?: Record<string, number>,
    preserveExistingRefs = false,
  ): Promise<Array<{
    framePath: string;
    frameUrl?: string;
    snapshot: BrowserUseVisibleDomSnapshot;
    viewportClip: BrowserUseViewportClip;
  }>> {
    const frames = this.activePage.frames().filter((frame) => frame !== this.activePage.mainFrame());
    type VisibleFrameSnapshot = {
      framePath: string;
      frameUrl?: string;
      snapshot: BrowserUseVisibleDomSnapshot;
      viewportClip: BrowserUseViewportClip;
    };

    const snapshots = await mapWithConcurrency(frames.slice(0, frameLimit), this.snapshotFrameConcurrency(), async (frame): Promise<VisibleFrameSnapshot | undefined> => {
      const framePath = this.getFramePath(frame);
      if (framePath === undefined) return undefined;
      const box = await timedBrowserStep(timings, 'getVisibleFrameBoxMs', () => frame.frameElement().then((handle) => handle.boundingBox()).catch(() => undefined));
      if (!box || box.width <= 0 || box.height <= 0) return undefined;
      const frameRect = {
        bottom: box.y + box.height,
        left: box.x,
        right: box.x + box.width,
        top: box.y,
      };
      const visibleFrameRect = this.intersectViewportClip(topViewport, frameRect);
      if (!visibleFrameRect) return undefined;
      const viewportClip = {
        bottom: visibleFrameRect.bottom - box.y,
        left: visibleFrameRect.left - box.x,
        right: visibleFrameRect.right - box.x,
        top: visibleFrameRect.top - box.y,
      };
      const snapshot = await timedBrowserStep(timings, 'readFrameVisibleDomSnapshotMs', () => this.readVisibleDomSnapshot(frame, maxElements, maxChars, viewportClip, preserveExistingRefs));
      if (!snapshot) return undefined;
      return {
        framePath,
        frameUrl: frame.url() || undefined,
        snapshot,
        viewportClip,
      };
    });
    return snapshots.filter((snapshot): snapshot is VisibleFrameSnapshot => Boolean(snapshot));
  }

  private async readPngSize(filePath: string) {
    const handle = await open(filePath, 'r');
    try {
      const buffer = Buffer.allocUnsafe(24);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return this.readPngSizeFromBuffer(buffer.subarray(0, bytesRead));
    } finally {
      await handle.close();
    }
  }

  private async readPngSizeFromBuffer(buffer: Buffer) {
    const isPng =
      buffer.length >= 24 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47;
    if (!isPng) return this.getViewportSize();
    return {
      width: buffer.readUInt32BE(16),
      height: buffer.readUInt32BE(20),
    };
  }


  private async removeCandidateOverlay() {
    await this.activePage
      .evaluate(() => {
        document.getElementById('__ai_candidate_overlay__')?.remove();
      })
      .catch(() => undefined);
  }

  private async showAiMouseCursor(page: Page, x: number, y: number, kind: string) {
    await this.ensureBrowserPageRuntime(page);
    await page.evaluate(({ cursorX, cursorY, cursorKind }) => {
      const browserWindow = window as WindowWithAiDomRuntime;
      return browserWindow.__aiMoveMouseCursor?.(cursorX, cursorY, { kind: cursorKind });
    }, { cursorX: x, cursorY: y, cursorKind: kind }).catch(() => undefined);
  }

}

export async function closeAllBrowserSessions() {
  return closeManagedBrowserSessions();
}
