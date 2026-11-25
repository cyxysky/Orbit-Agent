import { managedChromiumOptions } from '../../../runtime.ts';
import { chromium } from 'patchright';
import { Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell, ImageRun, ExternalHyperlink, AlignmentType, HeadingLevel, WidthType, ShadingType, LineRuleType, BorderStyle, VerticalAlign, TableLayoutType, HeightRule, PageOrientation, SectionType, type ISectionOptions } from 'docx';
import PptxGenJS from 'pptxgenjs';
import JSZip from 'jszip';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { CapabilityTaskQueue } from '../../../index.ts';
import { assertHtmlOfficeSource } from '../../office/html.ts';
import type { OfficeDocumentKind, OfficeLayoutMode } from '../../office/types.ts';
import { collectHtmlDocument, serializeHtmlAsset, inspectHtmlPrintLayout, prepareHtmlWordPageScopes, type HtmlBlock, type HtmlDocumentModel } from './html-dom.ts';
import { CodedError, ERROR_CODES } from '../../../errors.ts';
import { prepareFixedSlidePages, writeFixedHtmlOffice } from './html-fixed.ts';
import { renderPdfPage, withPdfDocument } from '../pdf.ts';


const queue = new CapabilityTaskQueue({ concurrency: 2, maxQueued: 16, queueTimeoutMs: 120000 });
const alignment = (value: string) => value === 'center' ? AlignmentType.CENTER : value === 'right' || value === 'end' ? AlignmentType.RIGHT : value === 'justify' ? AlignmentType.JUSTIFIED : AlignmentType.LEFT;
type Assets = Map<string, Buffer>;

function tableCellStyle(table: HtmlBlock, cell: NonNullable<HtmlBlock['rows']>[number][number]) {
  const bounds = (rect: HtmlBlock['rect']) => [rect.y, rect.x + rect.width, rect.y + rect.height, rect.x];
  const outer = bounds(table.rect), inner = bounds(cell.rect);
  const style = { ...cell.style, borders: [...cell.style.borders], borderColors: [...cell.style.borderColors], borderStyles: [...cell.style.borderStyles] };
  outer.forEach((edge, index) => {
    // A CSS table outer border can be wider than its cell edge. Preserve it
    // when converting to Office, where cell borders take precedence.
    if (Math.abs(edge - inner[index]) <= Math.max(2, table.style.borders[index])
      && table.style.borders[index] > style.borders[index]) {
      style.borders[index] = table.style.borders[index];
      style.borderColors[index] = table.style.borderColors[index];
      style.borderStyles[index] = table.style.borderStyles[index];
    }
  });
  return style;
}

function wordBorders(style: HtmlBlock['style']) {
  const edge = (index: number) => ({
    style: !style.borders[index] || style.borderStyles[index] === 'none' || style.borderStyles[index] === 'hidden' ? BorderStyle.NIL
      : style.borderStyles[index] === 'double' ? BorderStyle.DOUBLE
        : style.borderStyles[index] === 'dashed' ? BorderStyle.DASHED
          : style.borderStyles[index] === 'dotted' ? BorderStyle.DOTTED : BorderStyle.SINGLE,
    size: Math.round(style.borders[index] * 6), color: style.borderColors[index],
  });
  return { top: edge(0), right: edge(1), bottom: edge(2), left: edge(3) };
}

function wordBlocks(blocks: HtmlBlock[], assets: Assets, maxWidth = 640, maxHeight = 920): Array<Paragraph | Table> {
  return blocks.flatMap((block): Array<Paragraph | Table> => {
    if (block.kind === 'image' && block.image) {
      const scale = Math.min(1, maxWidth / block.image.width, maxHeight / block.image.height);
      return [new Paragraph({ alignment: alignment(block.style.align), keepLines: true, keepNext: block.keepNext, pageBreakBefore: block.style.breakBefore,
        spacing: { before: Math.round(block.style.marginTop * 15), after: Math.round(block.style.marginBottom * 15) },
        children: [new ImageRun({ data: assets.get(block.image.key)!, type: 'png', transformation: { width: Math.round(block.image.width * scale), height: Math.round(block.image.height * scale) } })] })];
    }
    if (block.kind === 'table') {
      const scale = Math.min(1, maxWidth / block.rect.width);
      let edge = 0;
      const columnWidths = block.columnWidths?.map(width => {
        const left = Math.round(edge);
        edge += width * scale * 15;
        return Math.max(1, Math.round(edge) - left);
      });
      const rows = (block.rows || []).map((row, index) => {
        // Chromium measures the entire row, including cell padding. The reopened
        // Writer layout adds the cell margins to the native minimum row height.
        const verticalPadding = Math.max(0, ...row.map(cell => cell.style.padding[0] + cell.style.padding[2]));
        const minimumHeight = Math.round(((block.rowHeights?.[index] ?? 0) - verticalPadding) * 15);
        return new TableRow({ cantSplit: !block.layoutTable || block.style.breakInsideAvoid,
          tableHeader: index < (block.headerRowCount ?? 0) ? true : undefined,
          height: minimumHeight > 0 ? { value: minimumHeight, rule: HeightRule.ATLEAST } : undefined,
          children: row.map((cell) => {
            const contentWidth = Math.max(1, cell.width * scale - cell.style.padding[1] - cell.style.padding[3]);
            const content = wordBlocks(cell.blocks, assets, Math.min(maxWidth, contentWidth), maxHeight);
            return new TableCell({ columnSpan: cell.colspan, rowSpan: cell.rowspan, width: { size: Math.max(1, Math.round(cell.width * scale * 15)), type: WidthType.DXA },
              shading: cell.style.background ? { type: ShadingType.CLEAR, fill: cell.style.background } : undefined,
              borders: wordBorders(tableCellStyle(block, cell)),
              verticalAlign: cell.style.verticalAlign === 'middle' ? VerticalAlign.CENTER
                : cell.style.verticalAlign === 'bottom' ? VerticalAlign.BOTTOM : VerticalAlign.TOP,
              margins: { top: Math.round(cell.style.padding[0] * 15), right: Math.round(cell.style.padding[1] * 15),
                bottom: Math.round(cell.style.padding[2] * 15), left: Math.round(cell.style.padding[3] * 15) },
              children: content.length ? content : [new Paragraph(block.layoutTable ? { spacing: { line: 1, lineRule: LineRuleType.EXACT } } : '')],
            });
          }),
        });
      });
      const table = new Table({ borders: { ...wordBorders(block.style), insideHorizontal: { style: BorderStyle.NIL }, insideVertical: { style: BorderStyle.NIL } },
        width: { size: Math.round(Math.min(maxWidth, block.rect.width) * 15), type: WidthType.DXA },
        ...(columnWidths ? { columnWidths, layout: TableLayoutType.FIXED } : {}),
        rows,
      });
      return block.style.breakBefore
        ? [new Paragraph({ pageBreakBefore: true, keepNext: true, spacing: { line: 1, lineRule: LineRuleType.EXACT } }), table]
        : [table];
    }
    const children = block.runs.flatMap<TextRun | ExternalHyperlink>((run) => {
      const pieces = run.text.split('\n');
      const texts = pieces.map((text, index) => new TextRun({ text, break: index ? 1 : undefined, font: run.style.font, size: Math.round((run.style.scriptFontSize ?? run.style.size) * 1.5),
        superScript: run.style.script === 'super', subScript: run.style.script === 'sub',
        color: run.style.color, bold: run.style.bold, italics: run.style.italic, strike: run.style.strike, underline: run.style.underline ? {} : undefined }));
      return run.href && /^(https?:|mailto:)/i.test(run.href) ? [new ExternalHyperlink({ link: run.href, children: texts })] : texts;
    });
    if (block.list?.ordered) children.unshift(new TextRun(`${block.list.index}. `));
    const headings = [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3, HeadingLevel.HEADING_4, HeadingLevel.HEADING_5, HeadingLevel.HEADING_6];
    return [new Paragraph({ children, alignment: alignment(block.style.align), heading: /^h[1-6]$/.test(block.tag) ? headings[Number(block.tag[1]) - 1] : undefined,
      bullet: block.list && !block.list.ordered ? { level: Math.min(8, block.list.level) } : undefined,
      indent: block.list?.ordered ? { left: 360 * (block.list.level + 1) }
        : block.style.textIndent < 0 ? { hanging: Math.round(-block.style.textIndent * 15) }
          : { firstLine: Math.round(block.style.textIndent * 15) },
      keepNext: block.keepNext || /^h[1-6]$/.test(block.tag), keepLines: block.style.breakInsideAvoid, widowControl: true,
      pageBreakBefore: block.style.breakBefore, spacing: { before: Math.round(block.style.marginTop * 15), after: Math.round(block.style.marginBottom * 15),
        line: Math.round(block.style.lineHeight * 15), lineRule: LineRuleType.AT_LEAST },
    })];
  });
}

function writeWordSections(model: HtmlDocumentModel, assets: Assets, layouts: Map<string, ReturnType<typeof inspectHtmlPrintLayout>>) {
  const sections: ISectionOptions[] = [];
  const twips = (pixels: number) => Math.round(pixels * 15);
  let start = 0;
  while (start < model.blocks.length) {
    const name = model.blocks[start].pageName ?? '';
    let end = start + 1;
    while (end < model.blocks.length && (model.blocks[end].pageName ?? '') === name) end++;
    const layout = layouts.get(name) ?? layouts.get('')!;
    const { width, height, margins } = layout.page;
    const landscape = width > height;
    const blocks = model.blocks.slice(start, end);
    if (start && blocks[0].style.breakBefore) blocks[0] = { ...blocks[0], style: { ...blocks[0].style, breakBefore: false } };
    sections.push({
      properties: { type: SectionType.NEXT_PAGE, page: {
        size: { width: twips(landscape ? height : width), height: twips(landscape ? width : height),
          orientation: landscape ? PageOrientation.LANDSCAPE : PageOrientation.PORTRAIT },
        margin: { top: twips(margins.top), right: twips(margins.right), bottom: twips(margins.bottom), left: twips(margins.left) },
      } },
      children: wordBlocks(blocks, assets, layout.width, layout.height),
    });
    start = end;
  }
  return new Document({ title: model.title, sections });
}

function writeSlides(model: HtmlDocumentModel, assets: Assets) {
  if (!model.explicitSlides) throw new CodedError(ERROR_CODES.FILE_OPERATION_FAILED, 'PPTX HTML requires one <section data-slide> with explicit width/height per slide.');
  if (model.unsupported.length) throw new CodedError(ERROR_CODES.FILE_OPERATION_FAILED, `PPTX cannot map these CSS features to editable objects; use img/SVG artwork: ${[...new Set(model.unsupported)].slice(0, 12).join('; ')}`);
  const first = model.slides[0].rect;
  if (first.width <= 0 || first.height <= 0 || first.width > 4096 || first.height > 4096) throw new CodedError(ERROR_CODES.FILE_OPERATION_FAILED, 'Slide dimensions must be positive and at most 4096 CSS pixels.');
  const deck = new PptxGenJS();
  deck.defineLayout({ name: 'HTML', width: first.width / 96, height: first.height / 96 }); deck.layout = 'HTML'; deck.title = model.title;
  for (const surface of model.slides) {
    if (Math.abs(surface.rect.width - first.width) > 1 || Math.abs(surface.rect.height - first.height) > 1) throw new CodedError(ERROR_CODES.FILE_OPERATION_FAILED, 'All HTML slides must have the same dimensions.');
    const slide = deck.addSlide();
    slide.background = { color: surface.style.backgroundTransparency ? 'FFFFFF' : surface.style.background || 'FFFFFF' };
    const geometry = (rect: HtmlBlock['rect']) => ({ x: (rect.x - surface.rect.x) / 96, y: (rect.y - surface.rect.y) / 96, w: rect.width / 96, h: rect.height / 96 });
    const layers: Array<{ order: number[]; draw: () => void }> = [];
    const place = (order: number[] | undefined, draw: () => void) => { layers.push({ order: order || [3], draw }); };
    for (const decoration of surface.decorations) place(decoration.paintOrder, () => {
      const g = geometry(decoration.rect);
      const shadow = decoration.style.boxShadow?.opacity ? decoration.style.boxShadow : undefined;
      if (decoration.image) {
        slide.addImage({ ...g, data: 'data:image/png;base64,' + assets.get(decoration.image.key)!.toString('base64'), shadow });
        return;
      }
      const fill = decoration.style.background;
      if (fill || shadow) slide.addShape(decoration.style.radius ? deck.ShapeType.roundRect : deck.ShapeType.rect, { ...g, rectRadius: decoration.style.radius / 96,
        fill: { color: fill ?? 'FFFFFF', transparency: fill ? decoration.style.backgroundTransparency : 100 }, line: { transparency: 100 }, shadow });
      const edges = [{ x: g.x, y: g.y, w: g.w, h: 0 }, { x: g.x + g.w, y: g.y, w: 0, h: g.h }, { x: g.x, y: g.y + g.h, w: g.w, h: 0 }, { x: g.x, y: g.y, w: 0, h: g.h }];
      decoration.style.borders.forEach((width, index) => {
        if (width) slide.addShape(deck.ShapeType.line, { ...edges[index], line: { color: decoration.style.borderColors[index], width: width * 0.75 } });
      });
    });
    for (const block of surface.blocks) {
      const g = geometry(block.rect);
      if (g.x < -0.02 || g.y < -0.02 || g.x + g.w > first.width / 96 + 0.02 || g.y + g.h > first.height / 96 + 0.02) throw new CodedError(ERROR_CODES.FILE_OPERATION_FAILED, `HTML content overflows a slide: ${block.tag}. Resize or paginate the source.`);
      if (block.kind === 'image' && block.image) {
        const image = block.image;
        const shadow = block.style.boxShadow?.opacity ? block.style.boxShadow : undefined;
        place(block.paintOrder, () => slide.addImage({ ...g, data: 'data:image/png;base64,' + assets.get(image.key)!.toString('base64'), shadow }));
      }
      else if (block.kind === 'table') {
        if (block.rows?.some((row) => row.some((cell) => cell.blocks.some((b) => b.kind !== 'paragraph')))) throw new CodedError(ERROR_CODES.FILE_OPERATION_FAILED, 'PPTX tables support text cells. Place images or nested tables outside the table in the HTML slide.');
        const rows = (block.rows || []).map((row) => row.map((cell) => {
          const borders = tableCellStyle(block, cell);
          const text: PptxGenJS.TextProps[] = cell.blocks.flatMap((paragraph, paragraphIndex) => paragraph.runs.map((run, index) => ({
            text: (paragraphIndex > 0 && index === 0 ? '\n' : '') + run.text,
            options: { fontFace: run.style.font, fontSize: (run.style.scriptFontSize ?? run.style.size) * 0.75, color: run.style.color,
              superscript: run.style.script === 'super', subscript: run.style.script === 'sub',
              bold: run.style.bold, italic: run.style.italic, strike: run.style.strike,
              underline: run.style.underline ? { style: 'sng' as const } : undefined,
              hyperlink: run.href && /^(https?:|mailto:)/i.test(run.href) ? { url: run.href } : undefined },
          })));
          return { text: text.length ? text : '', options: {
          colspan: cell.colspan, rowspan: cell.rowspan, fill: cell.style.background ? { color: cell.style.background } : undefined, color: cell.style.color, fontFace: cell.style.font, fontSize: cell.style.size * 0.75,
          bold: cell.style.bold, margin: cell.style.padding.map((p) => p * 0.75) as [number, number, number, number],
          align: cell.style.align === 'center' ? 'center' as const
            : ['right', 'end'].includes(cell.style.align) ? 'right' as const
              : cell.style.align === 'justify' ? 'justify' as const : 'left' as const,
          valign: cell.style.verticalAlign === 'middle' ? 'middle' as const
            : cell.style.verticalAlign === 'bottom' ? 'bottom' as const : 'top' as const,
          border: borders.borders.map((width, index) => ({
            type: width ? (borders.borderStyles[index] === 'dashed' ? 'dash' : 'solid') : 'none',
            pt: width * 0.75, color: borders.borderColors[index],
          })) as [PptxGenJS.BorderProps, PptxGenJS.BorderProps, PptxGenJS.BorderProps, PptxGenJS.BorderProps],
        } }; }));
        const colW = block.columnWidths?.map(width => width / 96);
        const rowH = block.rowHeights?.map(height => height / 96);
        place(block.paintOrder, () => slide.addTable(rows, { ...g, colW, rowH, autoPage: false, margin: 0, border: { type: 'none' } }));
      } else {
        // Browser line boxes preserve wrapping and independently positioned
        // inline content. Reflowing a whole DOM block in Office loses both.
        for (const run of block.runs) for (const fragment of run.boxes || []) {
          if (!fragment.text.trim()) continue;
          place(run.paintOrder || block.paintOrder, () => slide.addText(fragment.text, { ...geometry(fragment.rect), margin: 0, wrap: false, valign: 'middle',
            fontFace: run.style.font, fontSize: run.style.size * 0.75, bold: run.style.bold, italic: run.style.italic,
            strike: run.style.strike,
            color: run.style.color, charSpacing: run.style.letterSpacing * 0.75,
            shadow: run.style.textShadow?.opacity ? run.style.textShadow : undefined,
            underline: run.style.underline ? { style: 'sng' } : undefined,
            hyperlink: run.href && /^https?:/i.test(run.href) ? { url: run.href } : undefined, paraSpaceAfter: 0 }));
        }
        const firstLine = block.runs.flatMap((run) => run.boxes || []).find((fragment) => fragment.text.trim());
        const list = block.list;
        if (list && firstLine) {
          const markerWidth = block.style.size * (list.ordered ? String(list.index).length + 1 : 1);
          place(block.paintOrder, () => slide.addText(list.ordered ? `${list.index}.` : '\u2022', { ...geometry(firstLine.rect),
            x: (firstLine.rect.x - surface.rect.x - markerWidth - 4) / 96, w: markerWidth / 96, margin: 0, wrap: false,
            fontFace: block.style.font, fontSize: block.style.size * 0.75, color: block.style.color, align: 'right', valign: 'middle' }));
        }
      }
    }
    layers.sort((left, right) => {
      for (let index = 0; index < Math.min(left.order.length, right.order.length); index++) {
        if (left.order[index] !== right.order[index]) return left.order[index] - right.order[index];
      }
      return left.order.length - right.order.length;
    });
    for (const layer of layers) layer.draw();
  }
  return deck;
}

async function packHtmlSlides(deck: PptxGenJS) {
  const bytes = await deck.write({ outputType: 'nodebuffer' }) as Buffer;
  const zip = await JSZip.loadAsync(bytes);
  let repaired = false;
  for (const slide of zip.file(/^ppt\/slides\/slide\d+\.xml$/)) {
    const xml = await slide.async('string');
    const shapeId = /(<p:cNvPr\b[^>]*?\bid=")(\d+)(")/g;
    const ids = [...xml.matchAll(shapeId)].map(match => Number(match[2]));
    if (new Set(ids).size === ids.length) continue;
    // PptxGenJS assigns table and text IDs using different sequences. These
    // HTML-authored slides have no shape-ID references such as connectors.
    let nextId = ids.reduce((maximum, id) => Math.max(maximum, id), 0) + 1;
    const used = new Set<number>();
    zip.file(slide.name, xml.replace(shapeId, (_match, prefix: string, value: string, suffix: string) => {
      const id = Number(value);
      if (used.has(id)) return `${prefix}${nextId++}${suffix}`;
      used.add(id);
      return `${prefix}${value}${suffix}`;
    }));
    repaired = true;
  }
  return repaired ? zip.generateAsync({ type: 'nodebuffer' }) : bytes;
}

export async function generateHtmlOfficeDocument(input: {
  sourceCode?: string; sourcePath?: string; fileName: string; documentType: OfficeDocumentKind; assetsPath?: string;
  layoutMode?: OfficeLayoutMode;
  outputPath?: string; previewPath?: string; abortSignal?: AbortSignal;
  onProgress?: (progress: { phase: string; message: string; current?: number; total?: number }) => void | Promise<void>;
}) {
  if (Boolean(input.sourceCode) === Boolean(input.sourcePath)) throw new CodedError(ERROR_CODES.FILE_OPERATION_FAILED, 'HTML generation requires exactly one sourceCode or sourcePath.');
  const source = input.sourceCode ?? await readFile(input.sourcePath!, 'utf8'); assertHtmlOfficeSource(source);
  const extension = path.extname(input.fileName).toLowerCase();
  if (!['.pdf', '.docx', '.pptx'].includes(extension)) throw new CodedError(ERROR_CODES.FILE_OPERATION_FAILED, 'HTML generation supports PDF, DOCX and PPTX. XLSX uses the JavaScript spreadsheet engine.');
  const fixed = input.layoutMode === 'fixed' && (extension === '.docx' || extension === '.pptx');
  return queue.run(async (signal) => {
    const abortSignal = AbortSignal.any([signal, AbortSignal.timeout(180000)]);
    const temporary = await mkdtemp(path.join(os.tmpdir(), 'webpilot-html-'));
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    const stop = () => { void browser?.close().catch(() => undefined); };
    abortSignal.addEventListener('abort', stop, { once: true });
    try {
      abortSignal.throwIfAborted();
      const outputPath = input.outputPath || path.join(temporary, `output${extension}`);
      const previewPath = input.previewPath || path.join(temporary, 'preview.pdf');
      await Promise.all([mkdir(path.dirname(outputPath), { recursive: true }), mkdir(path.dirname(previewPath), { recursive: true })]);
      await input.onProgress?.({ phase: 'html-layout', message: 'Rendering HTML layout' });
      browser = await chromium.launch({ ...managedChromiumOptions(), headless: true }); abortSignal.throwIfAborted();
      const context = await browser.newContext({ javaScriptEnabled: false, serviceWorkers: 'block', viewport: { width: 1280, height: 900 } });
      const assetsRoot = await realpath(input.assetsPath || temporary);
      const failedResources = new Set<string>();
      await context.route('**/*', async (route) => {
        const url = new URL(route.request().url());
        if (url.origin === 'https://document.local' && url.pathname === '/document.html') return route.fulfill({ body: source, contentType: 'text/html; charset=utf-8' });
        if (url.origin === 'https://document.local' && url.pathname === '/__office_asset__.html') return route.fulfill({ body: '<!doctype html><html><head></head><body></body></html>', contentType: 'text/html' });
        try {
          if (url.origin !== 'https://document.local') throw new CodedError(ERROR_CODES.FILE_OPERATION_FAILED, 'Remote resource');
          const candidate = await realpath(path.resolve(assetsRoot, '.' + decodeURIComponent(url.pathname)));
          const relative = path.relative(assetsRoot, candidate);
          if (relative.startsWith('..') || path.isAbsolute(relative)) throw new CodedError(ERROR_CODES.FILE_OPERATION_FAILED, 'Resource outside assets directory');
          const types: Record<string,string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.css': 'text/css', '.woff2': 'font/woff2', '.ttf': 'font/ttf' };
          const contentType = types[path.extname(candidate).toLowerCase()];
          if (!contentType) throw new CodedError(ERROR_CODES.FILE_OPERATION_FAILED, 'Unsupported resource');
          await route.fulfill({ body: await readFile(candidate), contentType });
        } catch { failedResources.add(url.pathname); await route.abort(); }
      });
      const page = await context.newPage();
      const waitForAssets = async (assetPage: typeof page) => {
        const images = await assetPage.evaluate(async () => {
          document.documentElement.getBoundingClientRect();
          await document.fonts.ready;
          const elements = Array.from(document.images);
          const decoded = await Promise.allSettled(elements.map(img => img.decode()));
          return decoded.flatMap((result, index) => {
            if (result.status === 'fulfilled') return [];
            const image = elements[index];
            const source = image.currentSrc || image.src;
            const url = source ? new URL(source, document.baseURI) : undefined;
            return [url && ['http:', 'https:'].includes(url.protocol) ? url.pathname : `image ${index + 1}`];
          });
        });
        if (failedResources.size) {
          throw new CodedError(ERROR_CODES.FILE_OPERATION_FAILED,
            `HTML resources unavailable: ${[...failedResources].slice(0, 10).join(', ')}. Use the exact assetName from file(action=list).availableAssets for local resources.`);
        }
        if (images.length) {
          throw new CodedError(ERROR_CODES.FILE_OPERATION_FAILED, `HTML images could not be decoded: ${images.slice(0, 10).join(', ')}.`);
        }
      };
      await page.goto('https://document.local/document.html', { waitUntil: 'load', timeout: 30000 });
      if (extension !== '.pptx' || fixed) await page.emulateMedia({ media: 'print' });
      const printLayout = extension === '.pptx' ? undefined : await (async () => {
        const layout = await page.evaluate(inspectHtmlPrintLayout, {
          measureOnly: true, fallbackMargin: extension === '.docx' && !fixed ? 20 * 96 / 25.4 : undefined,
        });
        if (layout.issues.length) throw new CodedError(ERROR_CODES.FILE_OPERATION_FAILED, `HTML_PRINT_LAYOUT_INVALID: ${layout.issues.join(' ')}`);
        await page.setViewportSize({ width: layout.width, height: layout.height });
        return layout;
      })();
      await waitForAssets(page);
      let expectedPages: number | undefined;
      if (fixed && extension === '.pptx') {
        const layout = await page.evaluate(prepareFixedSlidePages);
        if ('error' in layout) throw new CodedError(ERROR_CODES.FILE_OPERATION_FAILED, layout.error!);
        expectedPages = layout.pageCount;
        await page.setViewportSize({ width: Math.ceil(layout.width), height: Math.ceil(layout.height) });
        await waitForAssets(page);
      }
      const assets: Assets = new Map();
      let fixedLayout: Awaited<ReturnType<typeof writeFixedHtmlOffice>> | undefined;
      if (extension === '.pdf' || fixed) {
        const { issues } = await page.evaluate(inspectHtmlPrintLayout, {});
        if (issues.length) throw new CodedError(ERROR_CODES.FILE_OPERATION_FAILED, `HTML_PRINT_LAYOUT_INVALID: ${issues.slice(0, 8).join(' ')}`);
        const pdf = await page.pdf({ path: extension === '.pdf' ? outputPath : undefined,
          format: 'A4', printBackground: true, preferCSSPageSize: true });
        if (extension === '.pdf') {
          if (path.resolve(outputPath) !== path.resolve(previewPath)) await copyFile(outputPath, previewPath);
        } else {
          fixedLayout = await writeFixedHtmlOffice({
            pdf, outputPath, extension: extension as '.docx' | '.pptx', expectedPages, title: await page.title(), signal: abortSignal,
            onPage: (current, total) => input.onProgress?.({ phase: 'fixed-layout', message: 'Embedding fixed-layout pages', current, total }),
          });
        }
      } else {
        const wordLayouts = new Map<string, ReturnType<typeof inspectHtmlPrintLayout>>();
        if (extension === '.docx') {
          wordLayouts.set('', printLayout!);
          const names = await page.evaluate(prepareHtmlWordPageScopes, undefined);
          for (const pageName of names) {
            const layout = await page.evaluate(inspectHtmlPrintLayout, { pageName, fallbackMargin: 20 * 96 / 25.4, measureOnly: true });
            if (layout.issues.length) throw new CodedError(ERROR_CODES.FILE_OPERATION_FAILED, 'Invalid HTML page ' + pageName + ': ' + layout.issues.join(' '));
            wordLayouts.set(pageName, layout);
          }
          if (names.length) await page.evaluate(prepareHtmlWordPageScopes, Object.fromEntries(names.map(name => [name, wordLayouts.get(name)!.width])));
        }
        const model = await page.evaluate(collectHtmlDocument, { positionedText: extension === '.pptx', wordLayout: extension === '.docx' });
        if (!model.blocks.length) throw new CodedError(ERROR_CODES.FILE_OPERATION_FAILED, 'HTML contains no visible document content.');
        const assetPage = await context.newPage();
        await assetPage.goto('https://document.local/__office_asset__.html', { waitUntil: 'load' });
        for (const asset of model.assets) {
          if (asset.width > 8192 || asset.height > 8192) throw new CodedError(ERROR_CODES.FILE_OPERATION_FAILED, 'HTML image exceeds the 8192 pixel rendering limit.');
          const paint = await page.evaluate(serializeHtmlAsset, asset.key);
          await assetPage.setViewportSize({ width: Math.max(1, Math.ceil(asset.width)), height: Math.max(1, Math.ceil(asset.height)) });
          await assetPage.setContent('<!doctype html><html><head><style>html,body{margin:0;padding:0;background:transparent}</style></head><body></body></html>');
          await assetPage.evaluate(({ html, fonts }) => {
            const style = document.createElement('style'); style.textContent = fonts; document.head.append(style);
            document.body.innerHTML = html;
          }, paint);
          await waitForAssets(assetPage);
          assets.set(asset.key, await assetPage.locator('body > :first-child').screenshot({ type: 'png', omitBackground: true }));
        }
        await assetPage.close();
        await input.onProgress?.({ phase: 'html-convert', message: `Converting HTML to ${extension}` });
        if (extension === '.docx') {
          const doc = writeWordSections(model, assets, wordLayouts);
          await writeFile(outputPath, await Packer.toBuffer(doc), { signal: abortSignal });
        } else await writeFile(outputPath, await packHtmlSlides(writeSlides(model, assets)), { signal: abortSignal });
      }
      if (extension !== '.pdf') {
        await input.onProgress?.({ phase: 'reopen', message: 'Reopening the generated Office file for preview' });
        const { exportGeneratedOfficePreview } = await import('./uno.ts');
        if (!await exportGeneratedOfficePreview({ absolutePath: outputPath, extension, previewPath,
          documentType: input.documentType, losslessImages: fixed, abortSignal, onProgress: input.onProgress })) {
          throw new CodedError(ERROR_CODES.FILE_OPERATION_FAILED, 'LibreOffice is required to reopen and preview HTML-generated Office files.');
        }
        if (fixedLayout) {
          const pageCount = await withPdfDocument(await readFile(previewPath), async pdf => pdf.numPages, { signal: abortSignal });
          if (pageCount !== fixedLayout.pageCount) {
            throw new CodedError(ERROR_CODES.FILE_OPERATION_FAILED,
              `Office reopened ${pageCount} pages, expected ${fixedLayout.pageCount} Chromium pages.`);
          }
        }
      }
      abortSignal.throwIfAborted();
      return { buffer: input.outputPath ? undefined : await readFile(outputPath), outputPath,
        previewPdf: input.previewPath ? undefined : await readFile(previewPath), previewPath,
        report: { generator: 'html', sourceLanguage: 'html', requestedExtension: extension, authoredExtension: extension,
          convertedToPdf: extension === '.pdf', visualAssets: fixedLayout?.pageCount ?? assets.size,
          ...(fixedLayout ? { layoutMode: 'fixed', ...fixedLayout } : {}) } };
    } finally {
      abortSignal.removeEventListener('abort', stop); await browser?.close().catch(() => undefined);
      await rm(temporary, { recursive: true, force: true });
    }
  }, { abortSignal: input.abortSignal });
}

export function htmlOfficeRuntimeSource() {
  return [
    `const ERROR_CODES = ${JSON.stringify(ERROR_CODES)};`,
    `const CodedError = ${CodedError.toString()};`,
    ...[assertHtmlOfficeSource, collectHtmlDocument, serializeHtmlAsset, inspectHtmlPrintLayout, prepareHtmlWordPageScopes, alignment, tableCellStyle, wordBorders, wordBlocks, writeWordSections, writeSlides, packHtmlSlides,
      prepareFixedSlidePages, renderPdfPage, writeFixedHtmlOffice, generateHtmlOfficeDocument].map((fn) => fn.toString()),
  ].join('\n');
}
