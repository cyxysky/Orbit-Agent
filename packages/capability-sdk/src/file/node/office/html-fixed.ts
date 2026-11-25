import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import {
  Document, HorizontalPositionRelativeFrom, ImageRun, Packer, PageOrientation, Paragraph,
  SectionType, TextWrappingType, VerticalPositionRelativeFrom, type ISectionOptions,
} from 'docx';
import PptxGenJS from 'pptxgenjs';
import { CodedError, ERROR_CODES } from '../../../errors.ts';
import { renderPdfPage, withPdfDocument } from '../pdf.ts';

/** Give the measured slide surfaces their own Chromium print pages. */
export function prepareFixedSlidePages() {
  const slides = Array.from(document.querySelectorAll('[data-slide]')).filter(slide => !slide.parentElement?.closest('[data-slide]'));
  const first = slides[0]?.getBoundingClientRect();
  if (!first || first.width < 1 || first.height < 1 || first.width > 4096 || first.height > 4096) {
    return { error: 'Fixed PowerPoint requires top-level sections with data-slide and positive dimensions up to 4096 CSS pixels.' } as const;
  }
  if (slides.some(slide => {
    const rect = slide.getBoundingClientRect();
    return Math.abs(rect.width - first.width) > 1 || Math.abs(rect.height - first.height) > 1;
  })) return { error: 'All fixed PowerPoint slides must have the same dimensions.' } as const;
  const style = document.createElement('style');
  style.textContent = `@page{size:${first.width}px ${first.height}px!important;margin:0!important}`
    + 'html,body{margin:0!important;padding:0!important}'
    + '[data-cap-print-slide]{margin:0!important;break-inside:avoid!important;break-before:auto!important;break-after:page!important}'
    + '[data-cap-print-slide="last"]{break-after:auto!important}';
  // The marker selects only the same outer slide surfaces measured above.
  slides.forEach((slide, index) => slide.setAttribute('data-cap-print-slide', index === slides.length - 1 ? 'last' : 'page'));
  document.head.append(style);
  return { width: first.width, height: first.height, pageCount: slides.length } as const;
}

export async function writeFixedHtmlOffice(input: {
  pdf: Buffer;
  outputPath: string;
  extension: '.docx' | '.pptx';
  expectedPages?: number;
  title: string;
  signal: AbortSignal;
  onPage?: (page: number, total: number) => void | Promise<void>;
}) {
  const hash = createHash('sha256');
  const deck = input.extension === '.pptx' ? new PptxGenJS() : undefined;
  const sections: ISectionOptions[] = [];
  const rasterWidth = 2800;
  const maxPixels = 16_000_000;
  let slideWidth = 0;
  let slideHeight = 0;
  const pageCount = await withPdfDocument(input.pdf, async pdf => {
    if (input.expectedPages !== undefined && pdf.numPages !== input.expectedPages) {
      throw new CodedError(ERROR_CODES.FILE_OPERATION_FAILED,
        `Chromium printed ${pdf.numPages} pages for ${input.expectedPages} slides. Keep each slide inside its canvas.`);
    }
    for (let index = 1; index <= pdf.numPages; index++) {
      input.signal.throwIfAborted();
      const source = await pdf.getPage(index);
      const page = source.getViewport({ scale: 1 });
      source.cleanup();
      const widthWithinPixelLimit = Math.floor(Math.sqrt((maxPixels - rasterWidth) * page.width / page.height));
      const { data } = await renderPdfPage(pdf, index, { width: Math.min(rasterWidth, widthWithinPixelLimit), maxPixels, signal: input.signal });
      const png = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
      hash.update(createHash('sha256').update(png).digest());
      const label = `Page ${index}`;
      if (deck) {
        const width = page.width / 72;
        const height = page.height / 72;
        if (index === 1) {
          slideWidth = width;
          slideHeight = height;
          deck.defineLayout({ name: 'Browser print', width, height });
          deck.layout = 'Browser print';
        } else if (Math.abs(width - slideWidth) > 0.01 || Math.abs(height - slideHeight) > 0.01) {
          throw new CodedError(ERROR_CODES.FILE_OPERATION_FAILED, 'Fixed PowerPoint requires equal Chromium print page dimensions.');
        }
        deck.addSlide().addImage({ data: 'data:image/png;base64,' + png.toString('base64'), x: 0, y: 0, w: slideWidth, h: slideHeight, altText: label });
      } else {
        const width = Math.round(page.width * 20);
        const height = Math.round(page.height * 20);
        const landscape = width > height;
        sections.push({
          properties: { type: SectionType.NEXT_PAGE, page: {
            size: { width: landscape ? height : width, height: landscape ? width : height,
              orientation: landscape ? PageOrientation.LANDSCAPE : PageOrientation.PORTRAIT },
            margin: { top: 0, right: 0, bottom: 0, left: 0, header: 0, footer: 0, gutter: 0 },
          } },
          children: [new Paragraph({
            spacing: { before: 0, after: 0 },
            children: [new ImageRun({
              type: 'png', data: png, transformation: { width: width / 15, height: height / 15 },
              altText: { name: label, title: label, description: 'Fixed layout rendered from HTML' },
              floating: {
                horizontalPosition: { relative: HorizontalPositionRelativeFrom.PAGE, offset: 0 },
                verticalPosition: { relative: VerticalPositionRelativeFrom.PAGE, offset: 0 },
                allowOverlap: true, lockAnchor: true, wrap: { type: TextWrappingType.NONE },
              },
            })],
          })],
        });
      }
      await input.onPage?.(index, pdf.numPages);
    }
    return pdf.numPages;
  }, { signal: input.signal });
  if (deck) deck.title = input.title;
  input.signal.throwIfAborted();
  const buffer = deck
    ? await deck.write({ outputType: 'nodebuffer' }) as Buffer
    : await Packer.toBuffer(new Document({ title: input.title, sections }));
  await writeFile(input.outputPath, buffer, { signal: input.signal });
  return { pageCount, rasterWidth, rasterDigest: hash.digest('hex'), editablePageContents: false };
}
