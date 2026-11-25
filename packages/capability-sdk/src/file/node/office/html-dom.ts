
import { CodedError, ERROR_CODES } from '../../../errors.ts';
/** Public recursive shape so declaration emit can describe the browser result. */
export type HtmlDocumentBlock<Style, Run> = {
  kind: 'paragraph' | 'image' | 'table';
  tag: string;
  paintOrder?: number[];
  pageName?: string;
  rect: { x: number; y: number; width: number; height: number };
  style: Style;
  runs: Run[];
  keepNext?: boolean;
  image?: { key: string; x: number; y: number; width: number; height: number };
  columnWidths?: number[];
  rowHeights?: number[];
  headerRowCount?: number;
  layoutTable?: boolean;
  rows?: Array<Array<{
    blocks: HtmlDocumentBlock<Style, Run>[];
    rect: { x: number; y: number; width: number; height: number };
    width: number;
    colspan: number;
    rowspan: number;
    style: Style;
  }>>;
  list?: { ordered: boolean; level: number; index: number };
};

/** Executed in Chromium by Playwright. Keep this function self-contained. */
export function collectHtmlDocument(options: { positionedText?: boolean; wordLayout?: boolean } = {}) {
  const colorComponents = (value: string) => value.match(/[\d.]+/g)?.map(Number);
  const rgb = (values: number[] | undefined) => {
    return !values || values.length < 3 || values[3] === 0 ? undefined : values.slice(0, 3).map((n) => Math.round(n).toString(16).padStart(2, '0')).join('');
  };
  const color = (value: string) => rgb(colorComponents(value));
  const nativeOuterShadow = (value: string) => {
    const match = /^(rgba?\([^)]+\))\s+(.+)$/.exec(value);
    if (!match) return undefined;
    const lengths = match[2].trim().split(/\s+/);
    if (lengths.length < 2 || lengths.length > 4 || lengths.some(length => !/^-?[\d.]+px$/.test(length))) return undefined;
    const [x, y, blur = 0, spread = 0] = lengths.map(parseFloat);
    const offset = Math.hypot(x, y) * 0.75;
    if (spread || offset > 200 || blur * 0.75 > 100) return undefined;
    const channels = colorComponents(match[1]);
    return { type: 'outer' as const, color: rgb(channels) ?? '000000', opacity: channels?.[3] ?? 1,
      angle: (Math.round(Math.atan2(y, x) * 180 / Math.PI) + 360) % 360, offset, blur: blur * 0.75 };
  };
  const box = (element: Element) => {
    const r = element.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  };
  const visible = (element: Element) => { const s = getComputedStyle(element); const r = box(element); return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0; };
  const wordPageNames = new Map<Element, string>();
  const pageName = (element: Element): string | undefined => {
    if (!options.wordLayout) return undefined;
    const known = wordPageNames.get(element);
    if (known !== undefined) return known;
    const authored = getComputedStyle(element).getPropertyValue('page');
    const name = authored && authored !== 'auto' ? authored : element.parentElement ? pageName(element.parentElement) || '' : '';
    wordPageNames.set(element, name);
    return name;
  };
  const elementOrder = new Map<Element, number>();
  const imageShadowFrames = new Set<Element>();
  if (options.positionedText) [...document.body.querySelectorAll('*')].forEach((element, index) => elementOrder.set(element, index + 1));
  const paintOrder = (element: Element, decoration = false) => {
    if (!options.positionedText) return undefined;
    const surface = element.closest('[data-slide]') || document.body;
    const order: number[] = [];
    let nearestContext: Element | undefined;
    const positionedAncestors: Element[] = [];
    for (let node: Element | null = element; node && node !== surface; node = node.parentElement) {
      const style = getComputedStyle(node);
      const positioned = style.position !== 'static';
      const flexOrGridItem = !positioned && node.parentElement && /(?:flex|grid)$/.test(getComputedStyle(node.parentElement).display);
      const explicitIndex = style.zIndex !== 'auto' && (positioned || flexOrGridItem);
      if (explicitIndex || ['fixed', 'sticky'].includes(style.position) || style.isolation === 'isolate') {
        const z = explicitIndex ? Number(style.zIndex) : 0;
        order.unshift(z < 0 ? 1 : z > 0 ? 5 : 4, z, elementOrder.get(node) || 0);
        nearestContext ??= node;
      } else if (!nearestContext && positioned) {
        positionedAncestors.unshift(node);
      }
    }
    // An auto-positioned descendant paints after the in-flow content of its
    // positioned parent, including images that fill that parent.
    for (const ancestor of positionedAncestors) order.push(4, 0, elementOrder.get(ancestor) || 0);
    // Context backgrounds paint below negative z-index descendants. Ordinary
    // block backgrounds paint before inline content in the same context.
    const phase = !decoration ? 3 : element === surface || element === nearestContext || element === positionedAncestors.at(-1) ? 0 : 2;
    order.push(phase, 0, elementOrder.get(element) || 0);
    return order;
  };
  const style = (element: Element) => {
    const s = getComputedStyle(element);
    const background = colorComponents(s.backgroundColor);
    let script: 'super' | 'sub' | undefined;
    let scriptFontSize: number | undefined;
    for (let ancestor: Element | null = element; ancestor; ancestor = ancestor.parentElement) {
      const alignment = getComputedStyle(ancestor).verticalAlign;
      if (alignment === 'super' || alignment === 'sub') {
        script = alignment;
        scriptFontSize = parseFloat(getComputedStyle(ancestor.parentElement || ancestor).fontSize);
        break;
      }
    }
    return { color: color(s.color) || '000000', background: rgb(background),
      backgroundTransparency: Math.round(100_000 * (1 - (background?.[3] ?? 1))) / 1000,
      backgroundImage: s.backgroundImage !== 'none', font: s.fontFamily.split(',')[0].replace(/["']/g, ''),
      boxShadow: options.positionedText ? nativeOuterShadow(s.boxShadow) : undefined,
      textShadow: options.positionedText ? nativeOuterShadow(s.textShadow) : undefined,
      script, scriptFontSize,
      size: parseFloat(s.fontSize), bold: Number(s.fontWeight) >= 600, italic: s.fontStyle === 'italic', underline: s.textDecorationLine.includes('underline'),
      strike: s.textDecorationLine.includes('line-through') || Boolean(element.closest('s,del,strike')),
      textIndent: parseFloat(s.textIndent) || 0,
      verticalAlign: s.verticalAlign,
      align: s.textAlign, lineHeight: parseFloat(s.lineHeight) || parseFloat(s.fontSize) * 1.2, marginTop: parseFloat(s.marginTop), marginBottom: parseFloat(s.marginBottom),
      padding: [s.paddingTop, s.paddingRight, s.paddingBottom, s.paddingLeft].map(parseFloat),
      border: Math.max(...[s.borderTopWidth, s.borderRightWidth, s.borderBottomWidth, s.borderLeftWidth].map(parseFloat)),
      borders: [s.borderTopWidth, s.borderRightWidth, s.borderBottomWidth, s.borderLeftWidth].map(parseFloat),
      borderStyles: [s.borderTopStyle, s.borderRightStyle, s.borderBottomStyle, s.borderLeftStyle],
      borderColors: [s.borderTopColor, s.borderRightColor, s.borderBottomColor, s.borderLeftColor].map((c) => color(c) || '000000'),
      borderColor: color(s.borderTopColor), radius: parseFloat(s.borderTopLeftRadius),
      breakBefore: s.breakBefore === 'page' || s.pageBreakBefore === 'always',
      breakInsideAvoid: s.breakInside.startsWith('avoid'), letterSpacing: parseFloat(s.letterSpacing) || 0,
    };
  };
  const textBoxes = (node: Node) => {
    const boxes: Array<{ text: string; rect: ReturnType<typeof box> }> = [];
    if (!options.positionedText) return boxes;
    const range = document.createRange();
    const preserveSpace = /pre/.test(getComputedStyle(node.parentElement!).whiteSpace);
    let offset = 0;
    for (const character of node.textContent || '') {
      range.setStart(node, offset); offset += character.length; range.setEnd(node, offset);
      const r = range.getBoundingClientRect();
      if (r.width < 0.01 || r.height < 0.01) continue;
      const text = preserveSpace ? character : character.replace(/[\t\r\n]/g, ' ');
      const last = boxes.at(-1);
      if (last && Math.abs(last.rect.y - r.y) < 1 && Math.abs(last.rect.x + last.rect.width - r.x) < 1) {
        last.text += text; last.rect.width = r.right - last.rect.x;
      } else boxes.push({ text, rect: { x: r.x, y: r.y, width: r.width, height: r.height } });
    }
    return boxes;
  };
  const runs = (element: Element) => {
    const result: Array<{ text: string; style: ReturnType<typeof style>; href?: string; boxes?: ReturnType<typeof textBoxes>; paintOrder?: number[] }> = [];
    const walk = (node: Node) => {
      if (node.nodeType === Node.TEXT_NODE && node.textContent) {
        const parent = node.parentElement!;
        const whitespace = getComputedStyle(parent).whiteSpace;
        const text = /pre/.test(whitespace) ? node.textContent : node.textContent.replace(/\s+/g, ' ');
        if (text.trim() || result.length) result.push({ text, style: style(parent), href: parent.closest('a')?.getAttribute('href') || undefined, boxes: textBoxes(node), paintOrder: paintOrder(parent) });
      } else if (node instanceof Element && (node.tagName === 'BR' || visible(node)) && !['IMG', 'SVG', 'TABLE', 'UL', 'OL'].includes(node.tagName.toUpperCase())) {
        if (node.tagName === 'BR') result.push({ text: '\n', style: style(node) });
        else node.childNodes.forEach(walk);
      }
    };
    element.childNodes.forEach(walk);
    return result;
  };
  let sequence = 0;
  const visual = (element: Element, decoration = false) => {
    const key = element.getAttribute('data-office-asset') || `html-asset-${sequence++}`; element.setAttribute('data-office-asset', key);
    if (decoration) element.setAttribute('data-office-decoration', 'true');
    return { key, ...box(element) };
  };
  type Block = HtmlDocumentBlock<ReturnType<typeof style>, ReturnType<typeof runs>[number]>;
  const tableColumns = (rows: NonNullable<Block['rows']>, table: Block['rect'], rtl: boolean) => {
    const occupiedUntil: number[] = [];
    const samples = new Map<number, { total: number; count: number }>();
    const add = (column: number, offset: number) => {
      const sample = samples.get(column) || { total: 0, count: 0 };
      sample.total += offset;
      sample.count++;
      samples.set(column, sample);
    };
    rows.forEach((row, rowIndex) => {
      let column = 0;
      for (const cell of row) {
        while (occupiedUntil[column] > rowIndex) column++;
        const end = column + cell.colspan;
        const left = cell.rect.x - table.x;
        const start = rtl ? table.width - left - cell.width : left;
        if (cell.width > 0) {
          add(column, start);
          add(end, start + cell.width);
        }
        for (; column < end; column++) occupiedUntil[column] = rowIndex + cell.rowspan;
      }
    });
    if (!occupiedUntil.length || table.width <= 0) return undefined;
    const widths: number[] = [];
    let previousColumn = 0, previousOffset = 0;
    for (let column = 1; column <= occupiedUntil.length; column++) {
      const sample = samples.get(column);
      if (!sample && column !== occupiedUntil.length) continue;
      const offset = column === occupiedUntil.length ? table.width : sample!.total / sample!.count;
      const width = (offset - previousOffset) / (column - previousColumn);
      if (!(width > 0)) return undefined;
      for (let index = previousColumn; index < column; index++) widths.push(width);
      previousColumn = column;
      previousOffset = offset;
    }
    return widths;
  };
  const blocks = (parent: Element, includeSelf = false): Block[] => {
    const result: Block[] = [];
    const add = (element: Element) => {
      if (!visible(element) || ['STYLE', 'LINK', 'META', 'TITLE'].includes(element.tagName)) return;
      const tag = element.tagName.toLowerCase();
      const base = { tag, rect: box(element), style: style(element), runs: runs(element),
        paintOrder: paintOrder(element), pageName: pageName(element) };
      if (tag === 'img' || tag === 'svg') {
        const parent = element.parentElement;
        if (options.positionedText && tag === 'img' && parent) {
          const frame = box(parent);
          if (Math.abs(frame.x - base.rect.x) < 0.5 && Math.abs(frame.y - base.rect.y) < 0.5
            && Math.abs(frame.width - base.rect.width) < 0.5 && Math.abs(frame.height - base.rect.height) < 0.5) {
            const frameStyle = style(parent);
            element.setAttribute('data-office-image-frame', 'true');
            if (!base.style.boxShadow && !frameStyle.background && !frameStyle.backgroundImage && !frameStyle.border && frameStyle.boxShadow) {
              base.style.boxShadow = frameStyle.boxShadow;
              imageShadowFrames.add(parent);
            }
          }
        }
        if (base.style.boxShadow) element.setAttribute('data-office-native-shadow', 'true');
        result.push({ ...base, kind: 'image', image: visual(element), runs: [] }); return;
      }
      if (tag === 'table') {
        const table = element as HTMLTableElement;
        const tableRows = Array.from(table.rows);
        const headerRowCount = table.tHead && getComputedStyle(table.tHead).display === 'table-header-group' ? table.tHead.rows.length : 0;
        const rows = tableRows.map(row => {
          const rowsRemaining = (row.parentElement as HTMLTableSectionElement).rows.length - row.sectionRowIndex;
          return Array.from(row.cells).map(cell => {
            const rect = box(cell);
            return { blocks: blocks(cell), rect, width: rect.width, colspan: cell.colSpan,
              rowspan: Math.min(rowsRemaining, cell.rowSpan || rowsRemaining), style: style(cell) };
          });
        });
        result.push({ ...base, kind: 'table', rows, runs: [], headerRowCount, rowHeights: tableRows.map(row => box(row).height),
          columnWidths: tableColumns(rows, base.rect, getComputedStyle(element).direction === 'rtl') });
        return;
      }
      if (options.wordLayout && /^(?:inline-)?(?:grid|flex)$/.test(getComputedStyle(element).display)) {
        const layout = wordLayoutTable(element, base);
        if (layout) { result.push(layout); return; }
      }
      const isParagraph = /^(h[1-6]|p|li|pre|blockquote|dt|dd)$/.test(tag) || !Array.from(element.children).some((child) => !['inline', 'inline-block'].includes(getComputedStyle(child).display) && !['IMG', 'SVG', 'BR'].includes(child.tagName.toUpperCase()));
      if (isParagraph) {
        if (base.runs.some((run) => run.text.trim())) {
          let list: Block['list'];
          const css = tag === 'li' ? getComputedStyle(element) : undefined;
          if (css?.display.includes('list-item') && css.listStyleType !== 'none' && element.parentElement) {
            const parent = element.parentElement;
            let level = -1;
            for (let ancestor: HTMLElement | null = parent; ancestor; ancestor = ancestor.parentElement) {
              if (['UL', 'OL'].includes(ancestor.tagName)) level++;
            }
            list = {
              ordered: parent.tagName === 'OL',
              level: Math.max(0, level),
              index: Array.from(parent.children).indexOf(element) + Number(parent.getAttribute('start') || 1),
            };
          }
          result.push({ ...base, kind: 'paragraph', list });
        }
        for (const child of Array.from(element.children)) if (['IMG', 'SVG', 'UL', 'OL'].includes(child.tagName.toUpperCase())) add(child);
      } else {
        const start = result.length;
        for (const child of Array.from(element.childNodes)) {
          if (child instanceof Element) add(child);
          else if (child.textContent?.trim()) result.push({ ...base, kind: 'paragraph', runs: [{ text: child.textContent.trim(), style: base.style, boxes: textBoxes(child) }] });
        }
        if (result[start] && base.style.breakBefore) result[start].style.breakBefore = true;
        if (tag === 'figure' || base.style.breakInsideAvoid) {
          for (let index = start; index < result.length - 1; index += 1) result[index].keepNext = true;
        }
      }
    };
    if (includeSelf) add(parent);
    else if (['TD', 'TH'].includes(parent.tagName) && !Array.from(parent.children).some((e) => /^(P|DIV|TABLE|UL|OL|H[1-6])$/.test(e.tagName))) {
      result.push({ kind: 'paragraph', tag: 'p', rect: box(parent), style: style(parent), runs: runs(parent) });
      parent.querySelectorAll('img,svg').forEach(add);
    } else Array.from(parent.childNodes).forEach((child) => {
      if (child instanceof Element) add(child);
      else if (child.textContent?.trim()) result.push({ kind: 'paragraph', tag: 'p', rect: box(parent), style: style(parent), pageName: pageName(parent), runs: [{ text: child.textContent.trim(), style: style(parent), boxes: textBoxes(child) }] });
    });
    return result;
  };
  // Preserve simple rectangular grid and flex layouts as editable cells.
  // Decorative tracks can overlap content (for example in a schedule).
  // The cells follow the measured foreground items and their column spans.
  const wordLayoutTable = (element: Element, base: Omit<Block, 'kind'>): Block | undefined => {
    if (Array.from(element.childNodes).some(node => node.nodeType === Node.TEXT_NODE && node.textContent?.trim())) return undefined;
    const candidates = [...element.children];
    if (candidates.some(child => getComputedStyle(child).display === 'contents')) return undefined;
    const items = candidates.filter(child => visible(child)
      && (child.textContent?.trim() || child.matches('img, svg, table') || child.querySelector('img, svg, table')))
      .map(child => ({ child, rect: box(child) }))
      .sort((a, b) => a.rect.y - b.rect.y || a.rect.x - b.rect.x);
    if (items.length < 2) return undefined;
    const rowGroups: Array<{ bottom: number; top: number; items: typeof items }> = [];
    for (const item of items) {
      const row = rowGroups.at(-1);
      const bottom = item.rect.y + item.rect.height;
      if (row && item.rect.y < row.bottom - 0.5) {
        row.items.push(item);
        row.bottom = Math.max(row.bottom, bottom);
      } else rowGroups.push({ top: item.rect.y, bottom, items: [item] });
    }
    if (rowGroups.every(row => row.items.length === 1)) return undefined;
    for (const { items: row } of rowGroups) {
      row.sort((a, b) => a.rect.x - b.rect.x);
      for (const [index, item] of row.entries()) {
        const previous = row[index - 1];
        if (previous && previous.rect.x + previous.rect.width > item.rect.x + 0.5) return undefined;
      }
    }
    const left = base.rect.x, right = left + base.rect.width;
    const boundaries = [left, right, ...items.flatMap(({ rect }) => [rect.x, rect.x + rect.width])].sort((a, b) => a - b);
    const edges: number[] = [];
    for (const edge of boundaries) if (edge - (edges.at(-1) ?? -Infinity) > 0.5) edges.push(edge);
    if (edges[0] < left - 0.5 || edges.at(-1)! > right + 0.5) return undefined;
    const columnWidths = edges.slice(1).map((edge, index) => edge - edges[index]);
    const edgeIndex = (value: number) => edges.findIndex(edge => Math.abs(edge - value) <= 0.5);
    type Cell = NonNullable<Block['rows']>[number][number];
    const rows: Cell[][] = [];
    for (const row of rowGroups) {
      const list: Cell[] = [];
      let column = 0;
      const emptyUntil = (end: number) => {
        if (end <= column) return;
        const width = edges[end] - edges[column];
        list.push({ blocks: [], colspan: end - column, rowspan: 1, width,
          rect: { x: edges[column], y: row.top, width, height: row.bottom - row.top },
          style: { ...base.style, borders: [0, 0, 0, 0], padding: [0, 0, 0, 0] } });
        column = end;
      };
      for (const { child, rect } of row.items) {
        const start = edgeIndex(rect.x);
        const end = edgeIndex(rect.x + rect.width);
        if (start < column || end <= start) return undefined;
        emptyUntil(start);
        const cellStyle = style(child);
        // Word cell shading is a solid color. Keep text legible when the
        // browser used a gradient over an otherwise transparent cell.
        if (!cellStyle.background && cellStyle.backgroundImage) {
          const fill = getComputedStyle(child).backgroundImage;
          const stop = /^(?:repeating-)?(?:linear|radial|conic)-gradient\(/.test(fill) && fill.match(/rgba?\([^)]+\)/)?.[0];
          if (stop) cellStyle.background = color(stop);
        }
        list.push({ blocks: blocks(child, true), rect, width: edges[end] - edges[start],
          colspan: end - start, rowspan: 1, style: cellStyle });
        column = end;
      }
      emptyUntil(columnWidths.length);
      rows.push(list);
    }
    return { ...base, kind: 'table', runs: [], layoutTable: true, columnWidths,
      rows, rowHeights: rowGroups.map(row => row.bottom - row.top) };
  };
  const slides = Array.from(document.querySelectorAll<HTMLElement>('[data-slide]')).filter((slide) => !slide.parentElement?.closest('[data-slide]'));
  const surfaces = slides.length ? slides : [document.body];
  return { title: document.title, blocks: blocks(document.body), slides: options.positionedText ? surfaces.map((surface) => ({
    rect: box(surface), style: style(surface), blocks: blocks(surface),
    decorations: [surface, ...surface.querySelectorAll('*')].filter((e) => visible(e) && !e.closest('table,svg') && !['IMG','STYLE','LINK'].includes(e.tagName)).map((e) => {
      const s = style(e);
      if (imageShadowFrames.has(e)) s.boxShadow = undefined;
      return { rect: box(e), style: s, paintOrder: paintOrder(e, true), image: s.backgroundImage ? visual(e, true) : undefined };
    }).filter((e) => e.style.background || e.style.border || e.style.boxShadow?.opacity || e.image),
  })) : [], explicitSlides: slides.length, assets: Array.from(document.querySelectorAll('[data-office-asset]')).map((e) => ({ key: e.getAttribute('data-office-asset')!, ...box(e) })),
    unsupported: options.positionedText ? Array.from(document.body.querySelectorAll('*')).filter(visible).flatMap((e) => {
      if (e.closest('svg')) return [];
      const s = getComputedStyle(e); const reasons = [];
      if (s.transform !== 'none') reasons.push('transform');
      if (s.boxShadow !== 'none' && (!nativeOuterShadow(s.boxShadow) || e.closest('table'))) reasons.push('box-shadow');
      if (s.textShadow !== 'none' && (!nativeOuterShadow(s.textShadow) || e.closest('table'))) reasons.push('text-shadow');
      if ([getComputedStyle(e, '::before').content, getComputedStyle(e, '::after').content].some((c) => c && !['none', 'normal', '""'].includes(c))) reasons.push('pseudo-element content');
      return reasons.map((reason) => `${e.tagName.toLowerCase()}${e.id ? '#'+e.id : ''}: ${reason}`);
    }) : [],
  };
}

/** Capture an asset's own paint, independently of overlapping page content. */
export function serializeHtmlAsset(key: string) {
  const original = document.querySelector(`[data-office-asset="${key}"]`);
  if (!original) throw new CodedError(ERROR_CODES.FILE_OPERATION_FAILED, `HTML asset is missing: ${key}`);
  const clone = original.cloneNode(true) as HTMLElement | SVGElement;
  const originals = [original, ...original.querySelectorAll('*')];
  const clones = [clone, ...clone.querySelectorAll('*')];
  originals.forEach((element, index) => {
    const target = clones[index] as HTMLElement | SVGElement;
    const computed = getComputedStyle(element);
    const parentStyle = element.parentElement ? getComputedStyle(element.parentElement) : undefined;
    target.removeAttribute('id');
    for (const name of Array.from(computed)) {
      const value = computed.getPropertyValue(name);
      // Freezing inherited defaults inside SVG definitions overrides the
      // fill/font supplied by <use>, turning gradients and icons black.
      const inherited = /^(?:color|fill(?:-.+)?|stroke(?:-.+)?|font(?:-.+)?|text-.+|visibility|paint-order|clip-rule|marker-.+)$/.test(name);
      if (index && inherited && value === parentStyle?.getPropertyValue(name)) continue;
      target.style.setProperty(name, value.replace(/url\(\s*(['"]?)(.*?)\1\s*\)/g, (match, _quote: string, url: string) => {
        const resolved = new URL(url, document.baseURI);
        return resolved.hash && resolved.href.split('#')[0] === document.URL.split('#')[0] ? `url(${JSON.stringify(resolved.hash)})` : match;
      }));
    }
    if (element instanceof HTMLImageElement) {
      target.setAttribute('src', element.currentSrc || element.src);
      target.removeAttribute('srcset'); target.removeAttribute('sizes'); target.removeAttribute('loading');
    }
  });
  const rect = original.getBoundingClientRect();
  Object.assign(clone.style, { position: 'relative', inset: 'auto', margin: '0', transform: 'none',
    width: `${rect.width}px`, height: `${rect.height}px`, boxSizing: 'border-box' });
  if (original.hasAttribute('data-office-image-frame') && original.parentElement) {
    const frame = getComputedStyle(original.parentElement);
    const image = getComputedStyle(original);
    if (image.clipPath === 'none' && /^(?:circle|ellipse|inset|polygon|path|rect|xywh)\(/.test(frame.clipPath)) clone.style.clipPath = frame.clipPath;
    if (image.borderRadius === '0px' && /^(?:hidden|clip)$/.test(frame.overflowX) && /^(?:hidden|clip)$/.test(frame.overflowY)) {
      clone.style.borderRadius = frame.borderRadius;
    }
  }
  if (original.hasAttribute('data-office-native-shadow') || original.hasAttribute('data-office-decoration')) clone.style.boxShadow = 'none';
  // SVG references can target IDs inside the same asset.
  originals.forEach((element, index) => { if (element.id) clones[index].setAttribute('id', element.id); });
  if (original.hasAttribute('data-office-decoration')) clone.replaceChildren();
  const fonts = Array.from(document.styleSheets).flatMap((sheet) => Array.from(sheet.cssRules))
    .filter((rule) => rule instanceof CSSFontFaceRule).map((rule) => rule.cssText.replace(/url\(\s*(['"]?)(.*?)\1\s*\)/g,
      (_match, _quote: string, url: string) => `url(${JSON.stringify(new URL(url, rule.parentStyleSheet?.href || document.baseURI).href)})`)).join('\n');
  return { html: clone.outerHTML, fonts };
}

export function prepareHtmlWordPageScopes(widths?: Record<string, number>) {
  const names = new Set<string>();
  for (const element of [document.body, ...document.body.querySelectorAll<HTMLElement>('*')]) {
    const style = getComputedStyle(element);
    const name = style.getPropertyValue('page');
    if (!name || name === 'auto' || style.display === 'none') continue;
    names.add(name);
    if (!widths || !Object.hasOwn(widths, name)) continue;
    if (element.parentElement && getComputedStyle(element.parentElement).getPropertyValue('page') === name) continue;
    const computed = element as HTMLElement & { computedStyleMap(): Map<string, { toString(): string }> };
    if (computed.computedStyleMap().get('width')?.toString() !== 'auto') continue;
    const margins = (parseFloat(style.marginLeft) || 0) + (parseFloat(style.marginRight) || 0);
    element.style.setProperty('box-sizing', 'border-box', 'important');
    element.style.setProperty('width', Math.max(1, widths[name] - margins) + 'px', 'important');
  }
  return [...names];
}

/** Print constraints are checked before handing an unusable PDF to the user. */
export function inspectHtmlPrintLayout(options: { fallbackMargin?: number; measureOnly?: boolean; pageName?: string } = {}) {
  const pageProperties = ['size', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left'] as const;
  const declarations = new Map<string, { value: string; priority: number }>();
  const collect = (items: CSSRuleList) => {
    for (const rule of items) {
      if (rule instanceof CSSPageRule) {
        const selector = rule.selectorText.trim();
        const named = Boolean(options.pageName && selector.split(',').some(part => part.trim() === options.pageName));
        if (selector && !named) continue;
        for (const property of pageProperties) {
          const value = rule.style.getPropertyValue(property);
          const priority = (rule.style.getPropertyPriority(property) === 'important' ? 2 : 0) + Number(named);
          if (value && priority >= (declarations.get(property)?.priority ?? -1)) declarations.set(property, { value, priority });
        }
      } else if (rule instanceof CSSMediaRule && matchMedia(rule.conditionText).matches) {
        collect(rule.cssRules);
      } else if (rule instanceof CSSSupportsRule && CSS.supports(rule.conditionText)) {
        collect(rule.cssRules);
      } else if (rule instanceof CSSImportRule && rule.styleSheet && (!rule.media.mediaText || matchMedia(rule.media.mediaText).matches)) {
        collect(rule.styleSheet.cssRules);
      }
    }
  };
  for (const sheet of document.styleSheets) {
    if (!sheet.disabled && (!sheet.media.mediaText || matchMedia(sheet.media.mediaText).matches)) collect(sheet.cssRules);
  }
  const pixels = (value: string, percentageBase: number) => {
    const match = value.trim().match(/^([+-]?(?:\d+(?:\.\d*)?|\.\d+))(px|pt|pc|mm|cm|in|q|%)?$/i);
    if (!match) return undefined;
    const unit = match[2]?.toLowerCase() || 'px';
    return Number(match[1]) * ({ px: 1, pt: 96 / 72, pc: 16, mm: 96 / 25.4, cm: 96 / 2.54, in: 96, q: 96 / 101.6, '%': percentageBase / 100 }[unit]!);
  };
  const mm = (width: number, height: number): [number, number] => [width * 96 / 25.4, height * 96 / 25.4];
  const sizes: Record<string, [number, number]> = { a3: mm(297, 420), a4: mm(210, 297), a5: mm(148, 210),
    b4: mm(250, 353), b5: mm(176, 250), 'jis-b4': mm(257, 364), 'jis-b5': mm(182, 257),
    letter: [816, 1056], legal: [816, 1344], ledger: [1056, 1632] };
  const size = (declarations.get('size')?.value || 'a4').toLowerCase().trim().split(/\s+/);
  const physical = size.map(value => pixels(value, 0)).filter((v): v is number => v !== undefined);
  let [width, height] = sizes[size.find(value => Object.hasOwn(sizes, value)) || 'a4'];
  if (physical.length) [width, height] = [physical[0], physical[1] ?? physical[0]];
  if (size.includes('landscape')) [width, height] = [height, width];
  const margin = (edge: string, dimension: number) => pixels(declarations.get(`margin-${edge}`)?.value || '', dimension)
    ?? options.fallbackMargin ?? 0;
  const margins = { top: margin('top', height), right: margin('right', width), bottom: margin('bottom', height), left: margin('left', width) };
  const usableWidth = width - margins.left - margins.right;
  const usableHeight = height - margins.top - margins.bottom;
  const issues: string[] = [];
  if (!(usableWidth > 0 && usableHeight > 0)) issues.push('Page margins must leave a positive printable width and height.');
  if (!options.measureOnly) for (const element of document.body.querySelectorAll<HTMLElement>('*')) {
    const s = getComputedStyle(element);
    if (s.display === 'none' || s.visibility === 'hidden') continue;
    const typed = element as HTMLElement & { computedStyleMap(): Map<string, { toString(): string }> };
    const fixedHeight = typed.computedStyleMap().get('height')?.toString() !== 'auto';
    const label = element.tagName.toLowerCase() + (element.id ? `#${element.id}` : element.classList.length ? '.' + Array.from(element.classList).join('.') : '');
    if (fixedHeight && (s.breakAfter === 'page' || s.breakBefore === 'page' || s.breakInside.startsWith('avoid')) && element.getBoundingClientRect().height > usableHeight + 2) {
      issues.push(`${label}: fixed page container exceeds printable height (${Math.round(element.getBoundingClientRect().height)} > ${Math.round(usableHeight)}px). Use border-box and a height within @page margins; avoid 100vh plus padding.`);
    }
    if (s.breakBefore === 'page') {
      for (let ancestor = element.parentElement; ancestor && ancestor !== document.body; ancestor = ancestor.parentElement) {
        if ((ancestor as typeof typed).computedStyleMap().get('height')?.toString() !== 'auto') {
          issues.push(`${label}: forced page break inside a fixed-height container splits its background and content. Reset break-before to auto inside the container.`); break;
        }
      }
    }
  }
  return { page: { width, height, margins }, width: Math.max(1, Math.round(usableWidth)), height: Math.max(1, Math.round(usableHeight)), issues: [...new Set(issues)] };
}

export type HtmlDocumentModel = ReturnType<typeof collectHtmlDocument>;
export type HtmlBlock = HtmlDocumentModel['blocks'][number];
