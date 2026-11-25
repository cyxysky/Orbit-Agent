import {
  createFileCapability,
  createFileTools,
  type FileCapabilityRuntimeOperations,
  type FileAttachmentBinding,
  type FileReadInput,
  type FileToolInput,
  type FileVisualToolInput,
} from '@cjfclonedeep/capability-sdk/file';
import type { CapabilityConfiguration, CapabilityExecutionContext } from '@cjfclonedeep/capability-sdk';
import {
  fileOperationToCapabilityResult,
  normalizeFileReadLimit as normalizeBrowserChatFileReadLimit,
  resolveLibreOfficeExecutable,
  resolveLibreOfficePythonExecutable,
  resolveUnoProgramWorker,
} from '@cjfclonedeep/capability-sdk/file/node';
import type { BrowserActionResult } from '@cjfclonedeep/capability-sdk/browser/node';
import { browserOperationSummary } from '@cjfclonedeep/capability-sdk/browser';
import type { FileGenerationProgress } from '@cjfclonedeep/capability-sdk/file/node/workspace';
import {
  browserActionResultToCapabilityResult,
  capabilityResultToBrowserActionResult,
} from './browser-chat-result';
import { createWebPilotFileWorkspace } from './webpilot-file-workspace';
import { ERROR_CODES } from '@cjfclonedeep/capability-sdk';


export type BrowserChatFileCapabilityOptions = {
  attachmentBindings?: FileAttachmentBinding[];
  currentPageUrl?: () => string;
  readFile?: (input: FileReadInput, context?: CapabilityExecutionContext) => Promise<BrowserActionResult>;
  readFileVisuals?: (input: FileVisualToolInput) => Promise<BrowserActionResult>;
  visualInputAvailable: boolean;
};

function progressReporter(context: CapabilityExecutionContext) {
  return async (progress: FileGenerationProgress) => {
    await context.reportProgress?.(progress);
  };
}

function unavailable(message: string) {
  return { ok: false as const, error: { code: ERROR_CODES.FILE_ACTION_UNAVAILABLE, message } };
}

function createBrowserChatFileOperations(
  runId: string,
  options: BrowserChatFileCapabilityOptions,
  configuration?: CapabilityConfiguration,
): FileCapabilityRuntimeOperations {
  const workspace = createWebPilotFileWorkspace(configuration);
  const file = {
    write: async (input: FileToolInput, context: CapabilityExecutionContext) => fileOperationToCapabilityResult(
      await workspace.writeTextFileArtifact({ fileName: input.fileName, content: input.content, runId, abortSignal: context.abortSignal }),
      ERROR_CODES.FILE_WRITE_FAILED,
    ),
    list: async () => fileOperationToCapabilityResult(
      await workspace.listOfficeDrafts({ runId, attachmentBindings: options.attachmentBindings }),
      ERROR_CODES.FILE_LIST_FAILED,
    ),
    read: async (input: FileToolInput, context: CapabilityExecutionContext) => {
      if (input.documentId) {
        return fileOperationToCapabilityResult(await workspace.readUnoDraft({
          abortSignal: context.abortSignal,
          documentId: input.documentId,
          path: input.path,
          startLine: input.startLine,
          endLine: input.endLine,
          includeDiagnostics: input.includeDiagnostics,
          runId,
        }), ERROR_CODES.FILE_READ_FAILED);
      }
      if (!options.readFile) return unavailable('file action=read is unavailable in this runtime.');
      const includeVisuals = options.visualInputAvailable && input.includeVisuals === true;
      return browserActionResultToCapabilityResult(await options.readFile({
        attachmentId: input.attachmentId,
        artifactId: input.artifactId,
        includeVisuals,
        limit: normalizeBrowserChatFileReadLimit(input.limit),
        offset: input.offset,
        pages: input.pages,
        sheet: input.sheet,
        range: input.range,
        contentPages: input.contentPages,
        section: input.section,
      }, context));
    },
    download: async (input: FileToolInput, context: CapabilityExecutionContext) => fileOperationToCapabilityResult(
      await workspace.downloadFileArtifact({
        ...input,
        runId,
        sourcePageUrl: options.currentPageUrl?.(),
      }, { abortSignal: context.abortSignal }),
      ERROR_CODES.FILE_DOWNLOAD_FAILED,
    ),
    convert: async (input: FileToolInput, context: CapabilityExecutionContext) => fileOperationToCapabilityResult(
      await workspace.convertFileArtifact({
        runId,
        sourceArtifactId: input.sourceArtifactId,
        fileName: input.fileName,
        includeVisualVerification: options.visualInputAvailable,
      }, { abortSignal: context.abortSignal }),
      ERROR_CODES.FILE_CONVERT_FAILED,
    ),
    plan: async (input: FileToolInput, context: CapabilityExecutionContext) => fileOperationToCapabilityResult(
      await workspace.planFileArtifact({
        abortSignal: context.abortSignal,
        ...input,
        runId,
        attachmentBindings: options.attachmentBindings,
      }),
      ERROR_CODES.FILE_PLAN_FAILED,
    ),
    unoApi: async (input: FileToolInput, context: CapabilityExecutionContext) => fileOperationToCapabilityResult(
      await workspace.getUnoApi({ ...input, runId, abortSignal: context.abortSignal }),
      ERROR_CODES.FILE_UNO_API_FAILED,
    ),
    jsApi: async (input: FileToolInput) => fileOperationToCapabilityResult(
      await workspace.getOfficeJsApi({ ...input, runId }),
      ERROR_CODES.FILE_JS_API_FAILED,
    ),
    generate: async (input: FileToolInput, context: CapabilityExecutionContext) => (
      fileOperationToCapabilityResult(await workspace.generateUnoFileArtifact({
        ...input,
        abortSignal: context.abortSignal,
        onProgress: progressReporter(context),
        runId,
        attachmentBindings: options.attachmentBindings,
        includeVisualVerification: false,
      }), ERROR_CODES.FILE_GENERATE_FAILED)
    ),
    edit: async (input: FileToolInput, context: CapabilityExecutionContext) => (
      fileOperationToCapabilityResult(await workspace.editUnoFileArtifact({
        documentId: input.documentId,
        path: input.path,
        program: input.program,
        patch: input.patch,
        replacements: input.replacements,
        render: input.render,
        abortSignal: context.abortSignal,
        onProgress: progressReporter(context),
        runId,
        attachmentBindings: options.attachmentBindings,
        includeVisualVerification: false,
      }), ERROR_CODES.FILE_EDIT_FAILED)
    ),
    render: async (input: FileToolInput, context: CapabilityExecutionContext) => (
      fileOperationToCapabilityResult(await workspace.renderFileArtifact({
        ...input,
        abortSignal: context.abortSignal,
        onProgress: progressReporter(context),
        runId,
        attachmentBindings: options.attachmentBindings,
        includeVisualVerification: options.visualInputAvailable,
      }), ERROR_CODES.FILE_RENDER_FAILED)
    ),
  } satisfies FileCapabilityRuntimeOperations['file'];

  const health = async () => {
    const workspaceHealth = await workspace.health();
    if (workspaceHealth.status !== 'healthy') return workspaceHealth;
    const conversionDetails = workspaceHealth.details?.conversion;
    const libreOffice = conversionDetails && typeof conversionDetails === 'object'
      && typeof (conversionDetails as { libreOffice?: unknown }).libreOffice === 'string'
      ? (conversionDetails as { libreOffice: string }).libreOffice
      : await resolveLibreOfficeExecutable();
    if (!libreOffice) {
      return {
        status: 'needs-runtime' as const,
        message: 'LibreOffice is required for Office generation, conversion, and preview.',
      };
    }
    const python = await resolveLibreOfficePythonExecutable(libreOffice);
    if (!python) {
      return {
        status: 'needs-runtime' as const,
        message: 'A Python runtime compatible with LibreOffice UNO is required.',
      };
    }
    const unoWorker = await resolveUnoProgramWorker();
    if (!unoWorker) {
      return {
        status: 'needs-runtime' as const,
        message: 'The File Capability UNO worker is missing from the runtime.',
      };
    }
    return {
      status: 'healthy' as const,
      details: {
        libreOffice,
        python,
        unoWorker,
        workspace: workspaceHealth.details,
      },
    };
  };

  const dispose = () => workspace.dispose();

  if (!options.visualInputAvailable || !options.readFileVisuals) return { file, health, dispose };

  const executeVisual = async (input: FileVisualToolInput) => {
    const version = await workspace.verifyCurrentUnoRenderedArtifact({
      runId,
      artifactId: input.artifactId,
    });
    if (!version.ok) return fileOperationToCapabilityResult(version, ERROR_CODES.FILE_VISUAL_VERSION_FAILED);
    const result = await options.readFileVisuals?.(input)
      || { ok: false, actual: 'File visual actions are unavailable in this runtime.' };
    return fileOperationToCapabilityResult(await workspace.recordOfficeVisualQaProgress({
      runId,
      artifactId: input.artifactId,
      action: input.action,
      result: { ...result, actual: result.actual ?? browserOperationSummary(result) },
    }), ERROR_CODES.FILE_VISUAL_REPORT_FAILED);
  };

  return {
    file,
    health,
    dispose,
    visual: {
      index: executeVisual,
      read: executeVisual,
      report: executeVisual,
    },
  };
}

export function createBrowserChatFileCapability(
  options: BrowserChatFileCapabilityOptions,
) {
  return createFileCapability({
    visualInputAvailable: options.visualInputAvailable,
    createOperations: (context) => createBrowserChatFileOperations(context.runId, options, context.configuration),
  });
}

export async function executeBrowserChatFile(input: {
  runId: string;
  params: unknown;
  options: BrowserChatFileCapabilityOptions;
  abortSignal?: AbortSignal;
  invocationId?: string;
  configuration?: CapabilityConfiguration;
}) {
  const operations = createBrowserChatFileOperations(input.runId, input.options, input.configuration);
  const tool = createFileTools(operations, {
    visualInputAvailable: input.options.visualInputAvailable,
  }).file;
  const parsed = tool.input.parse(input.params);
  try {
    return capabilityResultToBrowserActionResult(await tool.execute(parsed, {
      invocationId: input.invocationId || `file:${input.runId}`,
      abortSignal: input.abortSignal,
    }));
  } finally {
    await operations.dispose?.();
  }
}
