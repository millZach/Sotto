import type { FileLinkPreview, FileLinkRequest, FileListing, FileListRequest, FilePreview, FileRequest, FilesResult, LinkedFile, LinkedFileRequest } from '../../shared/files'
import type { GitChangeListing, GitReview, GitReviewRequest } from '../../shared/gitChanges'
import type { SubagentAssignmentsPage, SubagentAssignmentsRequest, SubagentPage, SubagentPageRequest } from '../../shared/subagents'
import { emptyAntigravitySwarmBoard, type AntigravitySwarmBoard, type AntigravitySwarmImage, type AntigravitySwarmImageRequest, type AntigravitySwarmReadRequest } from '../../shared/antigravitySwarm'
import type { ToolListRequest, ToolsResult } from '../../shared/tools'
import { FilesService, type FilesAccelerator, type FilesBinding } from '../files/service'
import { GitChangesService, type GitChangesAccelerator } from '../tools/gitChanges'
import type { WorkspaceHost } from './workspace'

export interface ThreadToolReadsAccelerator {
  readonly files?: FilesAccelerator | undefined
  readonly gitChanges?: GitChangesAccelerator | undefined
}

/**
 * The reads a client may make of a thread's tools on this host (ADR-0025, October 5 amendment): a folder's entries
 * and a file's preview for Files, the change list and the Working tree or Branch changes comparison for Changes, and
 * the roster and an agent's assignments for Agents. Each answers exactly as the desktop's own IPC does, with the same
 * bounds, so the window's stores read a paired host's thread unchanged. Nothing here writes, copies or opens anything.
 */
export interface HostThreadToolReads {
  threadFiles(request: FileListRequest): Promise<FilesResult<FileListing>>
  threadFilePreview(request: FileRequest): Promise<FilesResult<FilePreview>>
  /** A Markdown file a thread's message links to, for the side panel (ADR-0120, November 3 amendment). */
  threadFileLink(request: FileLinkRequest): Promise<FilesResult<FileLinkPreview>>
  /** Where a file a thread's message links to is, its preview, or one part of it for a download (ADR-0120, November 12 amendment). */
  threadLinkedFile(request: LinkedFileRequest): Promise<FilesResult<LinkedFile>>
  gitChanges(request: ToolListRequest): Promise<ToolsResult<GitChangeListing>>
  gitReview(request: GitReviewRequest): Promise<ToolsResult<GitReview>>
  subagentPage(request: SubagentPageRequest): Promise<SubagentPage>
  subagentAssignments(request: SubagentAssignmentsRequest): Promise<SubagentAssignmentsPage>
  /** Antigravity native `/swarm` board read (ADR-0223). */
  antigravitySwarmRead?(request: AntigravitySwarmReadRequest): Promise<AntigravitySwarmBoard>
  /** Safe Antigravity swarm timeline screenshot read (ADR-0223). */
  antigravitySwarmImage?(request: AntigravitySwarmImageRequest): Promise<AntigravitySwarmImage>
}

/** Copy path and reveal act on the machine the window is on, so a host's own reads never do either. */
const notHere = (): never => { throw new Error('This read does not copy or open anything on the host.') }

/**
 * The runtime's own Files and Changes services, bound to its threads' working copies through the same resolver the
 * desktop's use. They carry no checkpoints, no watch and no clipboard: those stay with the window on this computer.
 */
export function threadToolReads(options: {
  resolveBinding(threadId: string): FilesBinding | null
  subagents: Pick<WorkspaceHost, 'subagentPage' | 'subagentAssignments'>
  antigravitySwarm?: {
    read(request: AntigravitySwarmReadRequest): Promise<AntigravitySwarmBoard>
    image(request: AntigravitySwarmImageRequest): Promise<AntigravitySwarmImage>
  } | undefined
}): HostThreadToolReads & { useAccelerator(accelerator: ThreadToolReadsAccelerator | undefined): void; dispose(): void } {
  const files = new FilesService({ resolveBinding: options.resolveBinding, copyPath: notHere, reveal: notHere })
  const git = new GitChangesService({ files, copyPath: notHere, reveal: notHere, emit: () => undefined })
  return {
    threadFiles: request => files.list(request),
    threadFilePreview: request => files.preview(request),
    threadFileLink: request => files.previewLink(request),
    threadLinkedFile: request => files.linkedFile(request),
    gitChanges: request => git.list(request),
    gitReview: request => git.review(request),
    subagentPage: request => options.subagents.subagentPage(request),
    subagentAssignments: request => options.subagents.subagentAssignments(request),
    antigravitySwarmRead: request => options.antigravitySwarm ? options.antigravitySwarm.read(request) : Promise.resolve(emptyAntigravitySwarmBoard(request.threadId)),
    antigravitySwarmImage: request => options.antigravitySwarm ? options.antigravitySwarm.image(request) : Promise.resolve(null),
    useAccelerator: accelerator => {
      files.useAccelerator(accelerator?.files)
      git.useAccelerator(accelerator?.gitChanges)
    },
    dispose: () => git.dispose(),
  }
}
