import { randomUUID } from 'node:crypto';
import type { Frame, Page } from 'patchright';
import { raceWithAbort } from '../../index.ts';
import type { BrowserActionResult, BrowserStateSnapshot } from './browser-session.ts';
import type { BrowserPageObservation } from './browser-page-observation.ts';
import { CodedError, ERROR_CODES } from '../../errors.ts';
export type BrowserStateReadOptions = {
  abortSignal?: AbortSignal;
  maxOutputChars?: number;
  scope?: 'active' | 'surface' | 'all';
  frame?: string;
  selector?: string;
  query?: string | readonly string[];
  cursor?: string;
};

const CAPTURE_TTL_MS = 120_000;
const MAX_CAPTURES = 4;
const MAX_CAPTURE_CHARS = 2_000_000;
const MAX_CAPTURE_COLLECTIONS = 4;

type BrowserStateCollectionCoverage = {
  frame: string;
  role: string;
  label?: string;
  renderedCount: number;
  declaredTotal: number | null;
  renderedRanges?: Array<[number, number]>;
  additionalRanges?: number;
  allItemsRendered: boolean | null;
};

export type BrowserStateCoverage = {
  scope: 'page' | 'active-surface' | 'frame' | 'all-frames';
  availableFrames: number;
  selectedFrames: number;
  readFrames: number;
  partial?: true;
  selectorScoped?: true;
  surfaceId?: string;
  textFallbackFrames?: number;
  selectorMisses?: number;
  matchedLines?: number;
  queryMatches?: number[];
  collections?: BrowserStateCollectionCoverage[];
  collectionsOmitted?: number;
};

type Capture = BrowserStateSnapshot & {
  id: string;
  page: Page;
  revision: number;
  capturedAt: number;
  coverage: BrowserStateCoverage;
  criteria: Pick<BrowserStateReadOptions, 'scope' | 'frame' | 'selector' | 'query'>;
};

function characterBoundary(text: string, end: number): number {
  const before = text.charCodeAt(end - 1);
  const after = text.charCodeAt(end);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff ? end - 1 : end;
}

function clip(text: string, length: number): string {
  return text.slice(0, characterBoundary(text, length));
}

type AxBranch = {
  index: number;
  indent: number;
  role: string;
  headings?: { index: number; level: number }[];
  table?: Set<number>;
};

const axNode = /^( *)- (\w+)/;

function selectMatchingLines(tree: string, literals: readonly string[], includeAxContext: boolean) {
  const lines = tree.split('\n');
  const retained = new Uint8Array(lines.length);
  const queryMatches = literals.map(() => 0);
  const branches: AxBranch[] = [{ index: -1, indent: -1, role: 'root' }];
  const includedBlocks = new Set<number>();
  const matchingTables = new Set<Set<number>>();
  let matchedLines = 0;

  function includeBranch(branch: AxBranch, maxLines: number, include: (index: number) => void) {
    for (let i = branch.index; i < Math.min(lines.length, branch.index + maxLines); i++) {
      const node = i > branch.index ? axNode.exec(lines[i]) : null;
      if (node && node[1].length <= branch.indent) break;
      include(i);
    }
  }

  for (const [index, line] of lines.entries()) {
    const node = includeAxContext ? axNode.exec(line) : null;
    if (node) {
      const indent = node[1].length;
      while (branches[branches.length - 1].indent >= indent) branches.pop();
      const parent = branches[branches.length - 1];
      const role = node[2];
      const table = ['table', 'grid', 'treegrid'].includes(role) ? new Set<number>() : parent.table;
      const branch = { index, indent, role, table };
      branches.push(branch);
      if (role === 'heading') {
        const level = Number(/\[level=(\d+)\]/.exec(line)?.[1] || 2);
        const headings = parent.headings ??= [];
        while (headings.length && headings[headings.length - 1].level >= level) headings.pop();
        headings.push({ index, level });
      }
      // Column headers can be in a separate row group or appear after the matching row.
      if (table && (role === 'columnheader' || role === 'caption')) {
        for (const ancestor of branches) {
          if (ancestor.table === table) table.add(ancestor.index);
        }
        includeBranch(branch, 8, (i) => table.add(i));
      }
    }
    const lower = line.toLocaleLowerCase();
    let matches = false;
    for (const [position, literal] of literals.entries()) {
      if (!lower.includes(literal)) continue;
      queryMatches[position]++;
      matches = true;
    }
    if (!matches) continue;
    matchedLines++;
    const matchedBranch = branches[branches.length - 1];
    if (matchedBranch.table) matchingTables.add(matchedBranch.table);
    for (const branch of branches) {
      if (branch.index >= 0) retained[branch.index] = 1;
      for (const heading of branch.headings || []) retained[heading.index] = 1;
    }
    const block = branches.findLast((branch) => branch.role === 'row' || branch.role === 'listitem');
    if (!block) {
      retained.fill(1, Math.max(0, index - 2), Math.min(lines.length, index + 3));
      continue;
    }
    retained[index] = 1;
    if (!includedBlocks.has(block.index)) {
      includedBlocks.add(block.index);
      includeBranch(block, block.role === 'row' ? 40 : 12, (i) => { retained[i] = 1; });
    }
  }
  for (const table of matchingTables) {
    for (const index of table) retained[index] = 1;
  }
  return { tree: lines.filter((_, index) => retained[index] === 1).join('\n'), matchedLines, queryMatches };
}

function describeObservation(observation?: BrowserPageObservation): string {
  const surface = observation?.activeSurface;
  const focus = observation?.focusedElement;
  const parents = observation?.surfaceStack.filter(entry => entry.id !== surface?.id).slice(-6);
  return `[page-state] ${JSON.stringify({
    activeSurface: surface ? { id: surface.id, kind: surface.kind, label: clip(surface.label, 96), modal: surface.modal,
      framePath: surface.framePath || 'main', selector: surface.selector && surface.selector.length <= 160 ? surface.selector : undefined } : undefined,
    parentSurfaces: parents?.length ? parents.map(parent => ({ id: parent.id, kind: parent.kind, label: clip(parent.label, 80) })) : undefined,
    focusedElement: focus?.label ? clip(focus.label, 64) : undefined,
    observationUnavailable: observation ? undefined : true,
  })}`;
}

function readCollectionCoverage(scope: Element, maxCollections: number) {
  const collectionSelector = '[role="listbox"], [role="list"], [role="menu"], [role="menubar"], [role="tree"], ul, ol, select';
  const itemSelector = '[role="option"], [role="listitem"], [role="treeitem"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], li';
  const enclosing = scope.closest(collectionSelector);
  const containers = [...(enclosing ? [enclosing] : []), ...scope.querySelectorAll(collectionSelector)];
  const readPositiveInt = (value: string | null) => {
    if (!value || !/^\d+$/.test(value.trim())) return null;
    const number = Number(value);
    return Number.isSafeInteger(number) && number > 0 ? number : null;
  };
  const collections: Array<Omit<BrowserStateCollectionCoverage, 'frame'>> = [];
  for (const container of containers.slice(0, maxCollections)) {
    const role = container.getAttribute('role') || (container.localName === 'select' ? 'select' : 'list');
    const nativeOptions = container instanceof HTMLSelectElement ? [...container.options] : undefined;
    const items = nativeOptions ?? [...container.querySelectorAll(itemSelector)].filter(item => item.closest(collectionSelector) === container
      && !item.closest('[aria-hidden="true"], [hidden]') && item.getClientRects().length > 0
      && getComputedStyle(item).visibility === 'visible');
    const scopedItems = items.filter(item => scope.contains(item));
    const positions = new Set<number>();
    const totals = new Set<number | null>();
    const groups = new Set<Element>();
    for (const item of scopedItems) {
      const group = item.closest('[role="group"]');
      groups.add(group && container.contains(group) ? group : container);
      const total = item.getAttribute('aria-setsize');
      if (total !== null) totals.add(readPositiveInt(total));
      const position = readPositiveInt(item.getAttribute('aria-posinset'));
      if (position !== null) positions.add(position);
    }
    // ARIA positions and totals can describe siblings within each group.
    // Those indices cannot be combined into one range across groups.
    const sameGroup = groups.size <= 1;
    const declaredTotal = nativeOptions?.length ?? (sameGroup && totals.size === 1 ? [...totals][0] : null);
    const ranges: Array<[number, number]> = [];
    for (const position of sameGroup ? [...positions].sort((left, right) => left - right) : []) {
      const last = ranges.at(-1);
      if (last && position === last[1] + 1) last[1] = position;
      else ranges.push([position, position]);
    }
    const renderedCount = scopedItems.length;
    const fullRange = ranges.length === 1 && ranges[0][0] === 1 && ranges[0][1] === declaredTotal;
    const allItemsRendered = declaredTotal === null ? null
      : renderedCount < declaredTotal ? false
      : renderedCount === declaredTotal && (nativeOptions || fullRange) ? true : null;
    const label = container.getAttribute('aria-label')?.trim().slice(0, 60);
    collections.push({ role: role.slice(0, 24), ...(label ? { label } : {}), renderedCount, declaredTotal,
      ...(ranges.length ? { renderedRanges: ranges.slice(0, 3) } : {}),
      ...(ranges.length > 3 ? { additionalRanges: ranges.length - 3 } : {}),
      allItemsRendered });
  }
  return { collections, omitted: Math.max(0, containers.length - maxCollections) };
}

async function readFrameTree(frame: Frame, selector: string | undefined, signal?: AbortSignal, surfaceSelector?: string) {
  const surface = surfaceSelector ? frame.locator(surfaceSelector).filter({ visible: true }) : undefined;
  if (surface) {
    const count = await raceWithAbort(surface.count(), signal);
    if (count === 0) return undefined;
    if (count !== 1) throw new Error('The active surface is no longer unique. Read current state again.');
  }
  const locator = surface ? (selector ? surface.locator(selector) : surface) : frame.locator(selector || 'body');
  const target = surface && selector ? locator.filter({ visible: true }) : locator;
  if (selector) {
    const count = await raceWithAbort(target.count(), signal);
    if (count === 0) return undefined;
    if (count > 1) throw new Error(`Selector matched ${count} elements. Refine it to a unique element.`);
  }
  let tree: string;
  try {
    tree = await raceWithAbort(target.ariaSnapshot({ timeout: 5_000 }), signal);
  } catch (error) {
    signal?.throwIfAborted();
    const tree = await raceWithAbort(target.innerText({ timeout: 1_500 }), signal).catch(() => { throw error; });
    return { tree, textFallback: true };
  }
  // Only scoped collection reads need additional DOM metadata. A body-only AX
  // read remains a single capture even on pages with many navigation lists.
  const collection = (surfaceSelector || selector)
    && /^\s*- (?:listbox|list|menu|menubar|tree|combobox|option|listitem|treeitem|menuitem(?:checkbox|radio)?)\b/m.test(tree)
    ? await raceWithAbort(target.evaluate(readCollectionCoverage, MAX_CAPTURE_COLLECTIONS, { timeout: 1_000 }), signal).catch(() => undefined)
    : undefined;
  signal?.throwIfAborted();
  return { tree, textFallback: false, ...(collection ? { collection } : {}) };
}

class StaleBrowserStateError extends Error {}

function stateResult(capture: Capture, offset: number, maxOutputChars = 40_000) {
  const budget = Number.isFinite(maxOutputChars) ? Math.min(200_000, Math.max(1_000, Math.floor(maxOutputChars))) : 40_000;
  const source = capture.pageState;
  const { collections, collectionsOmitted, ...scopeCoverage } = capture.coverage;
  const shownCollections = collections?.slice(0, Math.max(1, Math.floor(budget / 1_500)));
  const omittedCollections = (collectionsOmitted || 0) + (collections?.length || 0) - (shownCollections?.length || 0);
  const coverage = { ...scopeCoverage, ...(shownCollections?.length ? { collections: shownCollections } : {}),
    ...(omittedCollections ? { collectionsOmitted: omittedCollections } : {}) };
  const tabs: BrowserStateSnapshot['tabs'] = [];
  let tabBudget = Math.min(budget / 5, 8_000);
  for (const tab of (offset === 0 ? capture.tabs.slice(0, 100) : [])) {
    const entry = { ...tab, url: clip(tab.url, 500) };
    tabBudget -= JSON.stringify(entry).length + 1;
    if (tabBudget < 0) break;
    tabs.push(entry);
  }
  const base = {
    ...(offset === 0 ? { tabs, tabsTruncated: tabs.length < capture.tabs.length } : {}),
    activePage: { url: clip(capture.activePage.url, budget < 2_000 ? 120 : 500), title: clip(capture.activePage.title, budget < 2_000 ? 80 : 200) },
    snapshotId: capture.id, capturedAt: new Date(capture.capturedAt).toISOString(), offset,
    totalCharacters: source.length, coverage,
  };
  // Metadata can contain escaped control characters. Keep the minimum budget usable even for such pages.
  if (budget < 2_000 && JSON.stringify(base).length > budget - 180) {
    base.activePage = { url: clip(capture.activePage.url, 24), title: clip(capture.activePage.title, 24) };
  }
  const makePage = (end: number) => {
    const truncated = end < source.length;
    return { ...base, pageState: source.slice(offset, end), truncated,
      ...(truncated ? { nextCursor: Buffer.from(JSON.stringify({ id: capture.id, offset: end })).toString('base64url') } : {}),
    };
  };

  let end = source.length;
  if (end - offset > budget || JSON.stringify(makePage(end)).length > budget) {
    let lower = offset;
    let upper = Math.min(end - 1, offset + budget);
    while (lower < upper) {
      const middle = Math.ceil((lower + upper) / 2);
      if (JSON.stringify(makePage(middle)).length <= budget) lower = middle;
      else upper = middle - 1;
    }
    end = characterBoundary(source, lower);
    const lineBreak = source.lastIndexOf('\n', end - 1) + 1;
    if (lineBreak > offset && end - lineBreak < (end - offset) / 4) end = lineBreak;
    if (end <= offset) throw new Error('State page metadata exceeds maxOutputChars. Increase the output budget.');
  }
  const notes = [];
  if (coverage.partial) notes.push('Some selected frames could not be read. See frame diagnostics.');
  if (offset === 0 && shownCollections?.some(collection => collection.allItemsRendered !== true)) {
    notes.push('Collection coverage describes rendered items. A complete text response can still omit unloaded choices.');
  }
  if (offset === 0 && coverage.matchedLines === 0) {
    notes.push(coverage.scope === 'active-surface' || coverage.selectedFrames < coverage.availableFrames
      ? 'No matching lines in this scope. Read state with scope=all or select a frame.'
      : 'No matching lines in this capture. Try a different query or a targeted DOM read.');
  } else if (offset === 0 && coverage.queryMatches?.includes(0)) {
    notes.push('Some requested terms had no matches in this capture. See coverage.queryMatches in query order.');
  }
  return { ok: true as const, data: makePage(end),
    summary: [`Read browser state characters ${offset}-${end} of ${source.length}.`, ...notes].join(' ') };
}

/** Continuation pages belong to one immutable capture, never to a fresh, differently ordered tree. */
export class BrowserStateReader {
  private readonly captures = new Map<string, Capture>();

  constructor(private readonly host: {
    page(): Page;
    revision(page: Page): number;
    framePath(frame: Frame): string;
    observation(): Promise<BrowserPageObservation>;
    tabs(): BrowserStateSnapshot['tabs'];
  }) {}

  clear() { this.captures.clear(); }

  async read(options: BrowserStateReadOptions = {}): Promise<BrowserActionResult> {
    try {
      options.abortSignal?.throwIfAborted();
      let offset = 0;
      let capture: Capture;
      if (options.cursor) {
        ({ capture, offset } = this.resume(options, options.cursor));
      } else {
        const page = this.host.page();
        try {
          capture = await this.captureState(options);
        } catch (error) {
          if (!(error instanceof StaleBrowserStateError) || page.isClosed() || page !== this.host.page()
            || options.scope === 'surface') throw error;
          options.abortSignal?.throwIfAborted();
          capture = await this.captureState(options);
        }
      }
      const result = stateResult(capture, offset, options.maxOutputChars);
      if (!options.cursor && result.data.truncated) this.remember(capture);
      return result;
    } catch (error) {
      return { ok: false, actual: error instanceof Error ? error.message : String(error), failureCategory: options.abortSignal?.aborted ? ERROR_CODES.ABORTED : ERROR_CODES.BROWSER_STATE_FAILED };
    }
  }

  private resume(options: BrowserStateReadOptions, cursor: string) {
    let token: { id?: unknown; offset?: unknown } | undefined;
    try { token = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')); }
    catch { /* Malformed cursors use the same validation below. */ }
    const offset = token?.offset;
    if (typeof token?.id !== 'string' || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset <= 0) {
      throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'Invalid state cursor. Read state without cursor to start a new capture.');
    }
    const capture = this.captures.get(token.id);
    if (!capture || offset >= capture.pageState.length || characterBoundary(capture.pageState, offset) !== offset
      || Date.now() - capture.capturedAt > CAPTURE_TTL_MS || capture.page !== this.host.page() || capture.page.isClosed()
      || capture.activePage.url !== capture.page.url() || capture.revision !== this.host.revision(capture.page)) {
      throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'State cursor is no longer available. Read state without cursor to capture the current page.');
    }
    for (const key of ['scope', 'frame', 'selector', 'query'] as const) {
      if (options[key] !== undefined && JSON.stringify(options[key]) !== JSON.stringify(capture.criteria[key])) {
        throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, `State cursor belongs to the previous capture. Omit cursor to change ${key}. To continue paging, pass the cursor and optional maxOutputChars.`);
      }
    }
    return { capture, offset };
  }

  private remember(capture: Capture) {
    for (const [id, previous] of this.captures) {
      if (capture.capturedAt - previous.capturedAt > CAPTURE_TTL_MS || this.captures.size >= MAX_CAPTURES) this.captures.delete(id);
    }
    this.captures.set(capture.id, capture);
  }

  private async captureState(options: BrowserStateReadOptions): Promise<Capture> {
    const { abortSignal: signal } = options;
    const query = typeof options.query === 'string' ? options.query : options.query?.slice();
    const page = this.host.page();
    const startUrl = page.url();
    const revision = this.host.revision(page);
    const [observation, title] = await raceWithAbort(Promise.all([
      this.host.observation().catch(() => undefined), page.title().catch(() => ''),
    ]), signal);
    const allFrames = page.frames().map((frame) => ({ frame, path: this.host.framePath(frame) }));
    const surface = observation?.activeSurface;
    const activeFrame = allFrames.find(({ path }) => path === (surface?.framePath || 'main'));
    const all = options.scope === 'all' && !options.frame;
    const surfaceOnly = options.scope === 'surface';
    const explicit = options.frame ? allFrames.find(({ path }) => path === options.frame) : undefined;
    if (options.frame && !explicit) {
      throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, 'Frame not found. Read state without frame to see current frame paths.');
    }
    if (surfaceOnly && (!surface?.selector || !activeFrame || (explicit && explicit !== activeFrame))) {
      throw new Error('No readable active surface in the requested frame. Open the control and read surface state again.');
    }
    const frames = all ? allFrames : [explicit || activeFrame || { frame: page.mainFrame(), path: 'main' }];
    const surfaceSelector = surfaceOnly || (!explicit && !all && !options.selector && activeFrame) ? surface?.selector : undefined;
    const coverage: BrowserStateCoverage = {
      scope: all ? 'all-frames' : surfaceSelector ? 'active-surface' : explicit ? 'frame' : 'page',
      ...(surfaceSelector && surface ? { surfaceId: surface.id } : {}),
      availableFrames: allFrames.length, selectedFrames: frames.length, readFrames: 0,
      ...(options.selector ? { selectorScoped: true } : {}),
    };
    const parts = [describeObservation(observation)];
    if (allFrames.length > 1) {
      const paths = allFrames.slice(0, 8).map(({ frame, path }) => {
        const name = frame.name();
        return name ? { path, name: clip(name, 40) } : path;
      });
      parts.push(`[frames] ${JSON.stringify(paths)}${allFrames.length > paths.length ? ` (+${allFrames.length - paths.length} more; use scope=all)` : ''}`);
    }
    let characterCount = parts.join('\n').length;
    let firstError: string | undefined;
    const terms = typeof query === 'string' ? [query] : query || [];
    const literals = terms.map(term => term.toLocaleLowerCase());
    if (literals.length) coverage.matchedLines = 0;
    if (Array.isArray(query)) coverage.queryMatches = literals.map(() => 0);
    for (const { frame, path } of frames) {
      signal?.throwIfAborted();
      let section: string;
      try {
        let read = await readFrameTree(frame, options.selector, signal, surfaceSelector);
        if (!read && surfaceSelector && !surfaceOnly) {
          coverage.scope = 'page';
          delete coverage.surfaceId;
          read = await readFrameTree(frame, undefined, signal);
        }
        if (!read) {
          if (surfaceOnly && !options.selector) throw new Error('The observed surface is no longer visible.');
          coverage.selectorMisses = (coverage.selectorMisses || 0) + 1;
          section = `[frame=${path}] No element matched the selector.`;
        } else {
          const match = literals.length ? selectMatchingLines(read.tree, literals, !read.textFallback) : undefined;
          section = `[${read.textFallback ? 'text-fallback' : 'ax-tree'} frame=${path}${match ? ` matches=${match.matchedLines}` : ''}]\n${match?.tree ?? read.tree}`;
          if (characterCount + section.length + 1 > MAX_CAPTURE_CHARS) {
            throw new Error('Capture limit reached. Read this frame with a narrower selector or query.');
          }
          coverage.readFrames++;
          if (read.textFallback) coverage.textFallbackFrames = (coverage.textFallbackFrames || 0) + 1;
          if (read.collection) {
            const retained = coverage.collections ?? [];
            const available = MAX_CAPTURE_COLLECTIONS - retained.length;
            retained.push(...read.collection.collections.slice(0, available).map(collection => ({ frame: path, ...collection })));
            if (retained.length) coverage.collections = retained;
            const omitted = read.collection.omitted + Math.max(0, read.collection.collections.length - available);
            if (omitted) coverage.collectionsOmitted = (coverage.collectionsOmitted || 0) + omitted;
          }
          if (match) {
            coverage.matchedLines! += match.matchedLines;
            if (coverage.queryMatches) coverage.queryMatches = coverage.queryMatches.map((count, index) => count + match.queryMatches[index]);
          }
        }
      } catch (error) {
        signal?.throwIfAborted();
        const message = clip((error instanceof Error ? error.message : String(error)).split(/\r?\n/, 1)[0], 160);
        firstError ??= `Frame ${path}: ${message}`;
        coverage.partial = true;
        section = `[frame=${path} unavailable] ${message}`;
      }
      if (characterCount + section.length + 1 <= MAX_CAPTURE_CHARS) {
        parts.push(section);
        characterCount += section.length + 1;
      }
    }
    const finalSurface = surfaceOnly ? (await raceWithAbort(this.host.observation(), signal)).activeSurface : undefined;
    const url = page.url();
    if (page.isClosed() || page !== this.host.page() || startUrl !== url || revision !== this.host.revision(page)) {
      throw new StaleBrowserStateError('Page changed or became unavailable during capture. Read state again.');
    }
    if (firstError && !coverage.readFrames) throw new CodedError(ERROR_CODES.BROWSER_OPERATION_FAILED, firstError);
    if (surfaceOnly && finalSurface?.id !== surface?.id) {
      throw new StaleBrowserStateError('The active surface changed during capture. Read surface state again.');
    }
    return { id: randomUUID(), page, revision, capturedAt: Date.now(), coverage, tabs: this.host.tabs(),
      activePage: { url, title }, pageState: parts.join('\n'), criteria: {
        scope: options.scope, frame: options.frame, selector: options.selector, query,
      } };
  }
}
