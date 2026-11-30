import { useRef, useSyncExternalStore } from 'react';
import { auth, authFetch } from './auth.ts';
import {
  api as wireApi,
  isPermissionPreset,
  jsonOptions,
  messageBodyFits,
  restoreSendAttachment,
  toWireAttachments,
  normalizePlan,
  normalizeTodos,
  parseContextEstimate,
  permissionPresets,
  sessionApiPath,
  workspaceApiPath,
  validateAgent,
  validateArchiveSettings,
  validateAgentDefinition,
  validateAgentSkills,
  validateArchivedSessions,
  validateBinding,
  validateModeOptions,
  validateModeSelection,
  validateModeSummary,
  validateModelSourceList,
  validateModelSummary,
  validateMcpProbeResult,
  validateMcpServerList,
  validateDiscoveredModels,
  validatePermissionSettings,
  validateResolvedModel,
  validateRole,
  validateRoleEntry,
  validateScheduleEntry,
  validateScheduleHistory,
  responseError,
  type AgentDefinitionDetail,
  type ArchiveSettings,
  type ArchivedSessionSummary,
  type ContextEstimate,
  type AgentDefinitionWrite,
  type AgentSkill,
  type AgentSummary,
  type ModeOptions,
  type ModeSelection,
  type DevelopmentPlan,
  type ModeSummary,
  type TeamBoard,
  type DiscoveredModel,
  type McpProbeResult,
  type McpServerSummary,
  type McpServerWrite,
  type ModelBinding,
  type ModelSourceList,
  type ModelSourceSummary,
  type ModelSourceWrite,
  type ModelSummary,
  type PermissionPreset,
  type PermissionSettings,
  type PlanState,
  type ResolvedModel,
  type RoleEntry,
  type RoleSummary,
  type ScheduleCatalogEntry,
  type ScheduleCreateRequest,
  type ScheduleDeliveryHistoryPage,
  type SchedulePatch,
  type SendAttachment,
  type SessionPendingKind,
  type SessionSummary,
  type TodoItem,
  type Workspace,
} from './wire.ts';
import { DEFAULT_LOCALE, normalizeLocale, translator, type Locale, type Translate } from './i18n.ts';
import { emptyMetrics, validateSessionMetrics, type SessionMetrics } from './session-metrics.ts';
import {
  applyAgentEvent,
  createLiveState,
  hydrateTranscript,
  mergeFrozenReplay,
  pendingAskUser,
  pendingPlanReview,
  type ApprovalRequest,
  type LiveTurnState,
  type NoticeItem,
  type TranscriptItem,
  type TurnMeta,
} from './events.ts';
import { IDLE_SESSION_STATE, statusReconnectDelay, type SessionLiveState } from './session-status.ts';
import { carryProjection } from './context-reading.ts';

export type Theme = 'light' | 'dark';
export type ProcessDisplay = 'collapsed' | 'expanded';
export type BusySendMode = 'queue' | 'steer';
export type Tab = 'conversation' | 'automation' | 'settings';

function normalizePlans(value: unknown): DevelopmentPlan[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (typeof item !== 'object' || item === null) return [];
    const plan = item as Record<string, unknown>;
    if (typeof plan.id !== 'string' || typeof plan.version !== 'number' || typeof plan.title !== 'string' || typeof plan.body !== 'string') return [];
    return [{
      id: plan.id,
      version: plan.version,
      title: plan.title,
      body: plan.body,
      confirmedAt: typeof plan.confirmedAt === 'number' ? plan.confirmedAt : 0,
    }];
  });
}

function normalizeTeamBoard(value: unknown): TeamBoard {
  if (typeof value !== 'object' || value === null) return { tasks: [] };
  const board = value as { tasks?: unknown; failure?: unknown };
  const tasks = Array.isArray(board.tasks) ? board.tasks.flatMap((item) => {
    if (typeof item !== 'object' || item === null) return [];
    const task = item as Record<string, unknown>;
    const status = task.status;
    if (typeof task.id !== 'string' || typeof task.subject !== 'string' || typeof task.revision !== 'number') return [];
    if (status !== 'pending' && status !== 'in_progress' && status !== 'review' && status !== 'completed') return [];
    const normalized: TeamBoard['tasks'][number] = {
      id: task.id,
      revision: task.revision,
      subject: task.subject,
      description: typeof task.description === 'string' ? task.description : '',
      status,
      ready: task.ready === true,
      ...(typeof task.ownerSessionId === 'string' ? { ownerSessionId: task.ownerSessionId } : {}),
      blockedBy: Array.isArray(task.blockedBy) ? task.blockedBy.filter((id): id is string => typeof id === 'string') : [],
      ...(typeof task.planId === 'string' ? { planId: task.planId } : {}),
      ...(typeof task.planVersion === 'number' ? { planVersion: task.planVersion } : {}),
      ...(typeof task.planHeading === 'string' ? { planHeading: task.planHeading } : {}),
      ...(typeof task.acceptance === 'string' ? { acceptance: task.acceptance } : {}),
      ...(typeof task.note === 'string' ? { note: task.note } : {}),
    };
    return [normalized];
  }) : [];
  return {
    tasks,
    ...(typeof board.failure === 'string' && board.failure !== '' ? { failure: board.failure } : {}),
  };
}

function normalizeGoal(value: unknown): SessionGoal | null {
  if (typeof value !== 'object' || value === null) return null;
  const goal = value as Record<string, unknown>;
  const nested = typeof goal.goal === 'object' && goal.goal !== null ? goal.goal as Record<string, unknown> : goal;
  if (typeof nested.id !== 'string' || typeof nested.objective !== 'string' || typeof nested.revision !== 'number') return null;
  const phase = nested.phase === 'paused' || nested.phase === 'blocked' || nested.phase === 'complete' ? nested.phase : 'active';
  return {
    id: nested.id,
    revision: nested.revision,
    objective: nested.objective,
    phase,
    roundsStarted: typeof goal.roundsStarted === 'number' ? goal.roundsStarted : 0,
    ...(goal.activation === 'armed' || goal.activation === 'disarmed' ? { activation: goal.activation } : {}),
  };
}

export interface SessionGoal {
  id: string;
  revision: number;
  objective: string;
  phase: 'active' | 'paused' | 'blocked' | 'complete';
  roundsStarted: number;
  activation?: 'armed' | 'disarmed';
}

export interface QueuedMessage {
  id: string;
  text: string;
  attachments: SendAttachment[];
  createdAt: number;
  delivery?: 'uncertain';
}

export interface SessionEntry {
  header: Record<string, unknown> | null;
  title: string | null;
  blank: boolean;
  /** A UI-only new session that is not persisted until its first message. */
  draft: boolean;
  permission: PermissionPreset | null;
  permissionSaving: boolean;
  permissionError: string;
  mode: ModeSelection | null;
  agent: AgentSummary | null;
  agentSaving: boolean;
  agentError: string;
  agentWarnings: string[];
  /** Skills the current agent may load; null when the host did not report them. */
  agentSkills: AgentSkill[] | null;
  binding: ModelBinding | null;
  resolvedModel: ResolvedModel | null;
  modelSaving: boolean;
  modelError: string;
  plan: PlanState;
  planSaving: boolean;
  planError: string;
  /** The next user message may create one goal. */
  goalGrant: boolean;
  goal: SessionGoal | null;
  goalError: string;
  todos: TodoItem[] | null;
  /** Confirmed development plans for this team. Empty outside team mode. */
  plans: DevelopmentPlan[];
  /** Shared task board. Empty tasks outside team mode. */
  teamBoard: TeamBoard;
  transcript: TranscriptItem[];
  turns: TurnMeta[];
  events: unknown[];
  audit: unknown[];
  /** The read-only trajectory projection, loaded only while its panel is open. */
  trajectory: unknown;
  trajectoryLoading: boolean;
  trajectoryError: string;
  metrics: SessionMetrics | null;
  loaded: boolean;
  loading: boolean;
  error: string;
  request: number;
  outcome: '' | 'error' | 'interrupted';
  /** A direct-send rejection shown in the composer instead of the top alert. */
  composerError: string;
  /** Opens an existing picker or settings page for the rejected direct send. */
  composerAction?: 'model' | 'permission' | 'agent' | 'model-settings';
  /** The server reports an active turn even when this tab is not streaming it. */
  running: boolean;
  /**
   * Context reading for this session: the request the next turn would send and
   * the window that bounds it. It arrives with the session detail and then rides
   * the turn stream as `run.context` frames — the workbench never asks for it.
   */
  contextEstimate?: ContextEstimate;
  queued: QueuedMessage[];
  /** Queue delivery is held after an explicit stop until the user continues. */
  queuePaused: boolean;
  run?: LiveTurnState;
}

export interface AppState {
  workspaces: Workspace[];
  workspacesLoading: boolean;
  workspaceError: string;
  workspaceId: string | null;
  sessions: SessionSummary[];
  sessionsLoading: boolean;
  sessionError: string;
  sessionsByWorkspace: Record<string, {
    sessions: SessionSummary[];
    loading: boolean;
    error: string;
    loaded: boolean;
    /** Sessions the workspace has beyond the pages loaded so far. */
    total: number;
  }>;
  sessionId: string | null;
  selectedByWorkspace: Record<string, string>;
  entries: Record<string, SessionEntry>;
  /**
   * Host-authoritative live state per session, keyed by {@link sessionKey}.
   * Row status reads this, never a single followed turn, so a session running in
   * another tab still shows up here.
   */
  statusBySession: Record<string, SessionLiveState>;
  creatingSession: boolean;
  alert: string;
  tab: Tab;
  settingsTab: 'general' | 'archive' | 'models' | 'mcp' | 'modes' | 'agents';
  theme: Theme;
  locale: Locale;
  processDisplay: ProcessDisplay;
  busySend: BusySendMode;
  permissions: PermissionSettings | null;
  permissionsLoading: boolean;
  permissionsSaving: boolean;
  permissionsError: string;
  askUserTimeout: { timeoutSec: number; requiresSelection: boolean } | null;
  askUserTimeoutSaving: boolean;
  webSearch: { apiKeyConfigured: boolean; apiKeyEnv?: string; maxResults: number; requiresRepair: boolean } | null;
  webSearchSaving: boolean;
  /** Automatic archiving. Null until the settings page has loaded it. */
  archiveSettings: ArchiveSettings | null;
  archiveSettingsSaving: boolean;
  models: ModelSummary[];
  modelsLoading: boolean;
  modelsError: string;
  agents: AgentSummary[];
  agentsLoading: boolean;
  agentsError: string;
  roles: RoleSummary[];
  rolesLoading: boolean;
  rolesError: string;
  /** Full role table for Settings → Model configuration (invalid rows included). */
  roleEntries: RoleEntry[];
  /** Editable provider/model sources and their protocol/endpoint metadata. */
  modelSources: ModelSourceSummary[];
  modelSourcesLoading: boolean;
  modelSourcesError: string;
  modelSourceList: ModelSourceList | null;
  /** Configured MCP servers plus their live runtime status. */
  mcpServers: McpServerSummary[];
  mcpServersLoading: boolean;
  mcpServersError: string;
  mcpTransports: string[];
  modes: ModeSummary[];
  modesLoading: boolean;
  modesError: string;
  defaultMode: string;
  modeOptions: ModeOptions;
  newSessionOpen: boolean;
  creationAgent: string;
  creationBinding: ModelBinding;
  defaultAgent: string;
  defaultBinding: ModelBinding;
  schedules: ScheduleCatalogEntry[];
  schedulesLoading: boolean;
  schedulesError: string;
  scheduleSaving: boolean;
  scheduleHistory: Record<string, ScheduleDeliveryHistoryPage>;
}

function storageGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function storageSet(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Persistence is best-effort.
  }
}

/** A tool escalation whose turn ended before anyone answered. It cannot be granted. */
function closedApprovalRequest(value: unknown): ApprovalRequest | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as { requestId?: unknown; callId?: unknown; name?: unknown; reason?: unknown };
  if (typeof record.requestId !== 'string' || record.requestId.trim() === ''
    || typeof record.callId !== 'string' || typeof record.name !== 'string' || typeof record.reason !== 'string') {
    return undefined;
  }
  return {
    requestId: record.requestId,
    call: { id: record.callId, name: record.name, arguments: {} },
    reason: record.reason,
    pending: false,
    error: '',
    closed: true,
  };
}

export function sessionKey(workspaceId: string, sessionId: string): string {
  return JSON.stringify([workspaceId, sessionId]);
}

/** Workspace id encoded in a {@link sessionKey}, or null when the key is malformed. */
function workspaceOfKey(key: string): string | null {
  try {
    const [workspaceId] = JSON.parse(key) as [unknown];
    return typeof workspaceId === 'string' ? workspaceId : null;
  } catch {
    return null;
  }
}

function sameLiveState(left: SessionLiveState, right: SessionLiveState): boolean {
  return left.running === right.running
    && left.pending === right.pending
    && left.lastTurnFailed === right.lastTurnFailed
    && left.completionUnread === right.completionUnread;
}

function queueStorageKey(workspaceId: string, sessionId: string): string {
  return `omniagent.queue:${workspaceId}:${sessionId}`;
}

function queuePauseStorageKey(workspaceId: string, sessionId: string): string {
  return `omniagent.queue-paused:${workspaceId}:${sessionId}`;
}

function readQueuePaused(workspaceId: string, sessionId: string): boolean {
  const raw = storageGet(queuePauseStorageKey(workspaceId, sessionId));
  if (raw === 'true') return true;
  if (raw === 'false' || raw === null) return false;
  try {
    const value: unknown = JSON.parse(raw);
    return typeof value === 'object' && value !== null && (value as { paused?: unknown }).paused === true;
  } catch {
    return false;
  }
}

function readQueued(workspaceId: string, sessionId: string, strict = false): QueuedMessage[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(queueStorageKey(workspaceId, sessionId)) ?? '[]');
    if (!Array.isArray(parsed)) throw new Error('Invalid queue data');
    return parsed.flatMap((item): QueuedMessage[] => {
      if (typeof item !== 'object' || item === null) return [];
      const record = item as { id?: unknown; text?: unknown; attachments?: unknown; createdAt?: unknown; delivery?: unknown };
      if (typeof record.id !== 'string' || typeof record.text !== 'string') return [];
      const attachments = Array.isArray(record.attachments)
        ? record.attachments.flatMap((entry): SendAttachment[] => {
          const attachment = restoreSendAttachment(entry);
          return attachment === null ? [] : [attachment];
        })
        : [];
      return [{
        id: record.id,
        text: record.text,
        attachments: attachments.map((entry) => ({ ...entry })),
        createdAt: typeof record.createdAt === 'number' ? record.createdAt : Date.now(),
        ...(record.delivery === 'uncertain' ? { delivery: 'uncertain' as const } : {}),
      }];
    });
  } catch (error) {
    if (strict) throw error;
    return [];
  }
}

function writeQueued(workspaceId: string, sessionId: string, items: readonly QueuedMessage[]): boolean {
  try {
    localStorage.setItem(queueStorageKey(workspaceId, sessionId), JSON.stringify(items));
    return true;
  } catch {
    return false;
  }
}

function modelNoticeStorageKey(workspaceId: string, sessionId: string): string {
  return `omniagent.model-notices:${workspaceId}:${sessionId}`;
}

function readModelNotices(workspaceId: string, sessionId: string): NoticeItem[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(modelNoticeStorageKey(workspaceId, sessionId)) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((value): NoticeItem[] => {
      if (typeof value !== 'object' || value === null) return [];
      const item = value as Partial<NoticeItem>;
      if (item.kind !== 'notice' || typeof item.id !== 'string' || !Number.isInteger(item.turn)
        || typeof item.text !== 'string' || item.tone !== 'info') return [];
      return [{ kind: 'notice', id: item.id, turn: item.turn!, tone: 'info', text: item.text }];
    });
  } catch {
    return [];
  }
}

function writeModelNotices(workspaceId: string, sessionId: string, notices: readonly NoticeItem[]): void {
  storageSet(modelNoticeStorageKey(workspaceId, sessionId), JSON.stringify(notices));
}

/** Pinned sessions lead the sidebar; within each group the newest activity wins. */
function catalogList(body: unknown, key: 'models' | 'agents' | 'roles'): unknown[] | undefined {
  if (typeof body !== 'object' || body === null || !Array.isArray((body as Record<string, unknown>)[key])) return undefined;
  return (body as Record<string, unknown[]>)[key];
}

/** Sessions one sidebar page asks the host for. Matches the rows one group shows. */
const SESSION_PAGE_SIZE = 5;

/** Append a page, dropping ids the previous page already carried. */
function mergeSessionPage(previous: readonly SessionSummary[], page: readonly SessionSummary[]): SessionSummary[] {
  const seen = new Set(previous.map((session) => session.id));
  return [...previous, ...page.filter((session) => !seen.has(session.id))];
}

function sortSessions(sessions: readonly SessionSummary[]): SessionSummary[] {
  return sessions.slice().sort((left, right) =>
    Number(right.pinned === true) - Number(left.pinned === true)
    || (Number(right.updatedAt) || 0) - (Number(left.updatedAt) || 0));
}

function emptyEntry(): SessionEntry {
  return {
    header: null,
    title: null,
    blank: true,
    draft: false,
    permission: null,
    permissionSaving: false,
    permissionError: '',
    mode: null,
    agent: null,
    agentSaving: false,
    agentError: '',
    agentWarnings: [],
    agentSkills: null,
    binding: null,
    resolvedModel: null,
    modelSaving: false,
    modelError: '',
    plan: { active: false },
    planSaving: false,
    planError: '',
    goalGrant: false,
    goal: null,
    goalError: '',
    todos: null,
    plans: [],
    teamBoard: { tasks: [] },
    transcript: [],
    turns: [],
    events: [],
    audit: [],
    trajectory: null,
    trajectoryLoading: false,
    trajectoryError: '',
    metrics: null,
    loaded: false,
    loading: false,
    error: '',
    request: 0,
    outcome: '',
    composerError: '',
    running: false,
    queued: [],
    queuePaused: false,
  };
}

/**
 * The reading a `run.context` frame carries, if this event is one. The frame is
 * a host event, not a core `AgentEvent`, so it is folded here rather than in
 * `applyAgentEvent`; a malformed one reads as "no reading" and is ignored.
 */
function runContextFrame(event: unknown): ContextEstimate | undefined {
  if (typeof event !== 'object' || event === null) return undefined;
  const frame = event as { type?: unknown; context?: unknown };
  return frame.type === 'run.context' ? parseContextEstimate(frame.context) : undefined;
}

function initialTheme(): Theme {
  const saved = storageGet('omniagent.theme');
  if (saved === 'dark' || saved === 'light') return saved;
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return 'light';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function initialLocale(): Locale {
  return normalizeLocale(storageGet('omniagent.locale')) ?? DEFAULT_LOCALE;
}

function initialSelection(): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(storageGet('omniagent.activeSessions') ?? '{}');
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return Object.fromEntries(Object.entries(parsed).filter(([, value]) => typeof value === 'string')) as Record<string, string>;
    }
  } catch {
    // Ignore malformed persisted selection.
  }
  return {};
}

function initialDefaultAgent(): string {
  const saved = storageGet('omniagent.defaultAgent')?.trim() ?? '';
  return saved === '' ? 'default' : saved;
}function initialDefaultBinding(): ModelBinding {
  const saved = storageGet('omniagent.defaultBinding');
  if (saved !== null && saved !== '') {
    try {
      const parsed = validateBinding(JSON.parse(saved));
      if (parsed !== null) return parsed;
    } catch {
      // Fall through to the agent-following binding.
    }
  }
  return { version: 2, kind: 'agent' };
}

/**
 * Resolve the concrete model a binding will run with. Modes usually follow an
 * agent role, so the seat shows the model and effort that role resolves to
 * rather than just the binding.
 */
function resolveBindingModel(
  binding: ModelBinding,
  agentId: string | undefined,
  agents: readonly AgentSummary[],
  roles: readonly RoleSummary[],
  models: readonly ModelSummary[],
): ResolvedModel | null {
  let provider: string | undefined;
  let modelId: string | undefined;
  let effort: RoleSummary['reasoningEffort'];
  if (binding.kind === 'agent') {
    const agent = agents.find((item) => item.id === agentId);
    const role = roles.find((item) => item.id === agent?.role);
    provider = role?.provider;
    modelId = role?.model;
    effort = role?.reasoningEffort;
  } else if (binding.kind === 'role') {
    const role = roles.find((item) => item.id === binding.role);
    provider = role?.provider;
    modelId = role?.model;
    effort = role?.reasoningEffort;
  } else {
    provider = binding.provider;
    modelId = binding.model;
    effort = binding.reasoningEffort;
  }
  if (provider === undefined || modelId === undefined) return null;
  const summary = models.find((item) => item.provider === provider && item.model === modelId);
  effort ??= summary?.defaultReasoningEffort;
  return {
    provider,
    model: modelId,
    name: summary?.name ?? `${provider}/${modelId}`,
    ...(effort === undefined ? {} : { reasoningEffort: effort }),
    ...(summary?.contextWindow === undefined ? {} : { contextWindow: summary.contextWindow }),
    ...(summary?.maxTokens === undefined ? {} : { maxTokens: summary.maxTokens }),
    ...(summary?.capabilities === undefined ? {} : { capabilities: summary.capabilities }),
  };
}

function resolveDraftModel(
  mode: ModeSelection,
  agents: readonly AgentSummary[],
  roles: readonly RoleSummary[],
  models: readonly ModelSummary[],
): ResolvedModel | null {
  return resolveBindingModel(mode.model, mode.agent, agents, roles, models);
}

export class AppStore {
  private state: AppState = {
    workspaces: [],
    workspacesLoading: true,
    workspaceError: '',
    workspaceId: null,
    sessions: [],
    sessionsLoading: false,
    sessionError: '',
    sessionsByWorkspace: {},
    sessionId: null,
    selectedByWorkspace: initialSelection(),
    entries: {},
    statusBySession: {},
    creatingSession: false,
    alert: '',
    tab: 'conversation',
    settingsTab: 'general',
    theme: initialTheme(),
    locale: initialLocale(),
    processDisplay: storageGet('omniagent.processDisplay') === 'expanded' ? 'expanded' : 'collapsed',
    busySend: storageGet('omniagent.busySend') === 'steer' ? 'steer' : 'queue',
    permissions: null,
    permissionsLoading: true,
    permissionsSaving: false,
    permissionsError: '',
    askUserTimeout: null,
    askUserTimeoutSaving: false,
    webSearch: null,
    webSearchSaving: false,
    archiveSettings: null,
    archiveSettingsSaving: false,
    models: [],
    modelsLoading: true,
    modelsError: '',
    agents: [],
    agentsLoading: true,
    agentsError: '',
    roles: [],
    rolesLoading: true,
    rolesError: '',
    roleEntries: [],
    modelSources: [],
    modelSourcesLoading: true,
    modelSourcesError: '',
    modelSourceList: null,
    mcpServers: [],
    mcpServersLoading: true,
    mcpServersError: '',
    mcpTransports: ['stdio', 'http'],
    modes: [],
    modesLoading: true,
    modesError: '',
    defaultMode: 'standard',
    modeOptions: { tools: [], skills: [] },
    newSessionOpen: false,
    creationAgent: initialDefaultAgent(),
    creationBinding: initialDefaultBinding(),
    defaultAgent: initialDefaultAgent(),
    defaultBinding: initialDefaultBinding(),
    schedules: [],
    schedulesLoading: false,
    schedulesError: '',
    scheduleSaving: false,
    scheduleHistory: {},
  };

  private listeners = new Set<() => void>();
  private notifyScheduled = false;
  private workspaceRequest = 0;
  /** The page's one configuration read, so a draft waits for it instead of racing it. */
  private bootstrapTask: Promise<void> = Promise.resolve();
  private readonly sessionRequests = new Map<string, number>();
  /** Sessions whose trajectory projection is already being fetched. */
  private readonly trajectoryRequests = new Set<string>();
  private permissionRequest = 0;
  private subagentsRefreshedAt = 0;
  private draftSequence = 0;
  private draftRequest = 0;
  private readonly runningPolls = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly observers = new Map<string, AbortController>();
  private readonly followBases = new Map<string, { transcript: TranscriptItem[]; turns: TurnMeta[]; metrics?: SessionMetrics }>();
  private readonly followEvents = new Map<string, unknown[]>();
  /** The turn index frozen by Stop, so a later turn is never calibrated by its 409. */
  private readonly frozenTurns = new Map<string, number>();
  private readonly flushingQueues = new Set<string>();
  private readonly forkingSessions = new Set<string>();
  private readonly liveRuns = new Map<string, LiveTurnState>();
  private readonly statusObservers = new Map<string, AbortController>();
  private readonly statusReconnects = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly statusAttempts = new Map<string, number>();
  private readonly statusReloads = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * One reconcile per finished turn, keyed by session.
   *
   * The stamp is the `seq` of the turn's `trace/turn.end` event, which stops
   * changing the moment it is persisted. Status pushes and the end of a followed
   * run therefore agree on the same identity instead of asking twice.
   */
  private readonly reconciledTurns = new Map<string, { stamp: number | undefined; status: 'pending' | 'done' }>();
  private disposed = false;

  constructor(private readonly restoreQueued = true) {
    if (typeof window !== 'undefined') window.addEventListener('storage', this.onQueueStorage);
  }

  private readonly onQueueStorage = (event: StorageEvent): void => {
    if (event.key !== null && !event.key.startsWith('omniagent.queue:')
      && !event.key.startsWith('omniagent.queue-paused:')) return;
    for (const key of Object.keys(this.state.entries)) {
      const [workspaceId, sessionId] = JSON.parse(key) as [string, string];
      if (event.key !== null && event.key !== queueStorageKey(workspaceId, sessionId)
        && event.key !== queuePauseStorageKey(workspaceId, sessionId)) continue;
      try {
        const queued = readQueued(workspaceId, sessionId, true);
        const queuePaused = readQueuePaused(workspaceId, sessionId);
        this.patchEntry(key, { queued, queuePaused });
        if (queued.length > 0 && !queuePaused) void this.flushQueue(workspaceId, sessionId);
      } catch {
        // Never replace a usable snapshot with an unreadable storage value.
      }
    }
  };

  private async queueLock<T>(workspaceId: string, sessionId: string, kind: 'data' | 'delivery', action: () => Promise<T> | T): Promise<T> {
    if (typeof navigator === 'undefined' || navigator.locks === undefined || typeof navigator.locks.request !== 'function') {
      throw new Error('Queue unavailable: browser locking is not supported.');
    }
    return navigator.locks.request(`omniagent.queue.${kind}:${sessionKey(workspaceId, sessionId)}`, async () => {
      if (this.disposed) throw new Error('Workspace closed.');
      return action();
    });
  }

  private async updateQueue<T>(workspaceId: string, sessionId: string, update: (items: QueuedMessage[]) => { items: QueuedMessage[]; result: T; write?: boolean }): Promise<T> {
    return this.queueLock(workspaceId, sessionId, 'data', () => {
      const current = readQueued(workspaceId, sessionId, true);
      const { items, result, write = true } = update(current);
      if (write && !writeQueued(workspaceId, sessionId, items)) throw new Error('Could not save the queue. Browser storage may be full.');
      this.patchEntry(sessionKey(workspaceId, sessionId), { queued: items });
      return result;
    });
  }

  private queueError(error: unknown): void {
    if (!this.disposed) this.showAlert((error as Error).message || 'Queue unavailable.');
  }

  dispose(): void {
    if (typeof window !== 'undefined') window.removeEventListener('storage', this.onQueueStorage);
    this.disposed = true;
    for (const timer of this.runningPolls.values()) clearTimeout(timer);
    this.runningPolls.clear();
    for (const timer of this.statusReconnects.values()) clearTimeout(timer);
    this.statusReconnects.clear();
    this.statusAttempts.clear();
    this.reconciledTurns.clear();
    for (const timer of this.statusReloads.values()) clearTimeout(timer);
    this.statusReloads.clear();
    this.trajectoryRequests.clear();
    for (const observer of this.statusObservers.values()) observer.abort();
    this.statusObservers.clear();
    for (const observer of this.observers.values()) observer.abort();
    this.observers.clear();
    this.followBases.clear();
    this.followEvents.clear();
    this.liveRuns.clear();
    this.listeners.clear();
  }

  private api<T>(path: string, init?: RequestInit): Promise<T> {
    if (this.disposed) return Promise.reject(new Error('Workspace closed.'));
    return wireApi<T>(path, init);
  }

  private fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    if (this.disposed) return Promise.reject(new Error('Workspace closed.'));
    return authFetch(input, init);
  }

  getSnapshot = (): AppState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private emit(): void {
    this.state = { ...this.state };
    if (this.notifyScheduled) return;
    this.notifyScheduled = true;
    let flushed = false;
    const flush = (): void => {
      if (flushed) return;
      flushed = true;
      this.notifyScheduled = false;
      for (const listener of [...this.listeners]) listener();
    };
    // Batched UI notifications must not depend on requestAnimationFrame alone:
    // background tabs, embedded webviews and occluded windows may stop frames,
    // which would leave every in-flight load visibly stuck on its initial state.
    if (typeof requestAnimationFrame === 'function') {
      const fallback = setTimeout(flush, 32);
      requestAnimationFrame(() => {
        clearTimeout(fallback);
        flush();
      });
    } else {
      queueMicrotask(flush);
    }
  }

  private patch(patch: Partial<AppState>): void {
    this.state = { ...this.state, ...patch };
    this.emit();
  }

  private setWorkspaceSessions(workspaceId: string, patch: Partial<AppState['sessionsByWorkspace'][string]>): void {
    const previous = this.state.sessionsByWorkspace[workspaceId] ?? { sessions: [], loading: false, error: '', loaded: false, total: 0 };
    const next = { ...previous, ...patch };
    this.patch({
      sessionsByWorkspace: { ...this.state.sessionsByWorkspace, [workspaceId]: next },
      ...(this.state.workspaceId === workspaceId
        ? { sessions: next.sessions, sessionsLoading: next.loading, sessionError: next.error }
        : {}),
    });
  }

  private updateWorkspaceSessions(workspaceId: string, update: (sessions: SessionSummary[]) => SessionSummary[]): void {
    this.sessionRequests.set(workspaceId, (this.sessionRequests.get(workspaceId) ?? 0) + 1);
    const previous = this.state.sessionsByWorkspace[workspaceId];
    const sessions = previous?.sessions ?? [];
    this.setWorkspaceSessions(workspaceId, { sessions: update(sessions), loading: false });
    if (previous?.loading && this.state.workspaces.some((workspace) => workspace.id === workspaceId)) {
      void this.loadSessions(workspaceId, this.state.workspaceId === workspaceId && this.state.sessionId === null);
    }
  }

  private patchEntry(key: string, patch: Partial<SessionEntry>): void {
    const entry = this.state.entries[key];
    if (entry === undefined) return;
    this.state = {
      ...this.state,
      entries: { ...this.state.entries, [key]: { ...entry, ...patch } },
    };
    this.emit();
  }

  private patchSessionTitle(key: string, workspaceId: string, sessionId: string, title: string): void {
    const entry = this.state.entries[key];
    if (entry === undefined) return;
    this.state = {
      ...this.state,
      entries: { ...this.state.entries, [key]: { ...entry, title, blank: false } },
    };
    this.updateWorkspaceSessions(workspaceId, (sessions) => sessions.map((session) =>
      session.id === sessionId ? { ...session, title, blank: false } : session));
  }

  private getEntry(workspaceId: string, sessionId: string): SessionEntry {
    const key = sessionKey(workspaceId, sessionId);
    let entry = this.state.entries[key];
    if (entry === undefined) {
      entry = {
        ...emptyEntry(),
        queued: this.restoreQueued ? readQueued(workspaceId, sessionId) : [],
        queuePaused: readQueuePaused(workspaceId, sessionId),
      };
      this.state = { ...this.state, entries: { ...this.state.entries, [key]: entry } };
    }
    return entry;
  }

  private isCurrent(workspaceId: string, sessionId: string): boolean {
    return this.state.workspaceId === workspaceId && this.state.sessionId === sessionId;
  }

  private persistSelection(): void {
    storageSet('omniagent.activeWorkspace', this.state.workspaceId ?? '');
    storageSet('omniagent.activeSessions', JSON.stringify(this.state.selectedByWorkspace));
  }

  currentEntry(): SessionEntry | null {
    const { workspaceId, sessionId, entries } = this.state;
    if (workspaceId === null || sessionId === null) return null;
    return entries[sessionKey(workspaceId, sessionId)] ?? null;
  }

  currentWorkspace(): Workspace | undefined {
    return this.state.workspaces.find((workspace) => workspace.id === this.state.workspaceId);
  }

  showAlert(message: string): void {
    this.patch({ alert: message });
  }

  dismissAlert(): void {
    this.patch({ alert: '' });
  }

  setTab(tab: Tab): void {
    this.patch({ tab });
    if (tab === 'automation' && !this.state.schedulesLoading) void this.loadSchedules();
  }

  async loadSchedules(silent = false): Promise<void> {
    if (!silent) this.patch({ schedulesLoading: true, schedulesError: '' });
    try {
      const body = await this.api<{ schedules?: unknown[] }>('/api/schedules?limit=500');
      const schedules = (Array.isArray(body.schedules) ? body.schedules : []).map(validateScheduleEntry);
      this.patch({ schedules, schedulesLoading: false, schedulesError: '' });
    } catch (error) {
      const message = (error as Error).message;
      this.patch({ schedulesLoading: false, schedulesError: message });
      if (!silent) this.showAlert(translator(this.state.locale)('Could not load automation tasks: {message}', { message }));
    }
  }

  private scheduleFailed(message: string): void {
    this.showAlert(message);
  }

  async createSchedule(request: ScheduleCreateRequest): Promise<ScheduleCatalogEntry | null> {
    if (this.state.scheduleSaving) return null;
    this.patch({ scheduleSaving: true });
    try {
      const body = await this.api<{ schedule?: unknown }>('/api/schedules', jsonOptions('POST', request));
      const created = validateScheduleEntry(body.schedule);
      this.patch({
        scheduleSaving: false,
        schedules: [created, ...this.state.schedules.filter((item) => item.id !== created.id)],
      });
      return created;
    } catch (error) {
      this.patch({ scheduleSaving: false });
      this.scheduleFailed(translator(this.state.locale)('Could not create automation task: {message}', { message: (error as Error).message }));
      return null;
    }
  }

  async editSchedule(id: string, patch: SchedulePatch, expectedUpdatedAt?: string | null): Promise<ScheduleCatalogEntry | null> {
    if (this.state.scheduleSaving) return null;
    this.patch({ scheduleSaving: true });
    try {
      const body = await this.api<{ schedule?: unknown }>(`/api/schedules/${encodeURIComponent(id)}`, jsonOptions('PATCH', {
        patch,
        ...(expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt }),
      }));
      const updated = validateScheduleEntry(body.schedule);
      this.patch({
        scheduleSaving: false,
        schedules: this.state.schedules.map((item) => item.id === updated.id ? updated : item),
      });
      return updated;
    } catch (error) {
      this.patch({ scheduleSaving: false });
      this.scheduleFailed(translator(this.state.locale)('Could not save automation task: {message}', { message: (error as Error).message }));
      return null;
    }
  }

  async deleteSchedule(id: string, expectedUpdatedAt?: string | null): Promise<boolean> {
    if (this.state.scheduleSaving) return false;
    this.patch({ scheduleSaving: true });
    try {
      const query = expectedUpdatedAt === undefined || expectedUpdatedAt === null
        ? ''
        : `?expectedUpdatedAt=${encodeURIComponent(expectedUpdatedAt)}`;
      await this.api(`/api/schedules/${encodeURIComponent(id)}${query}`, { method: 'DELETE' });
      this.patch({ scheduleSaving: false, schedules: this.state.schedules.filter((item) => item.id !== id) });
      return true;
    } catch (error) {
      this.patch({ scheduleSaving: false });
      this.scheduleFailed(translator(this.state.locale)('Could not delete automation task: {message}', { message: (error as Error).message }));
      return false;
    }
  }

  async runSchedule(id: string): Promise<ScheduleCatalogEntry | null> {
    if (this.state.scheduleSaving) return null;
    this.patch({ scheduleSaving: true });
    try {
      const body = await this.api<{ schedule?: unknown }>(`/api/schedules/${encodeURIComponent(id)}/run`, jsonOptions('POST', {}));
      const updated = validateScheduleEntry(body.schedule);
      this.patch({
        scheduleSaving: false,
        schedules: this.state.schedules.map((item) => item.id === updated.id ? updated : item),
      });
      return updated;
    } catch (error) {
      this.patch({ scheduleSaving: false });
      this.scheduleFailed(translator(this.state.locale)('Could not run automation task: {message}', { message: (error as Error).message }));
      return null;
    }
  }

  async clearEndedSchedules(): Promise<number> {
    try {
      const body = await this.api<{ deleted?: number }>('/api/schedules/clear-ended', jsonOptions('POST', {}));
      await this.loadSchedules(true);
      return typeof body.deleted === 'number' ? body.deleted : 0;
    } catch (error) {
      this.scheduleFailed(translator(this.state.locale)('Could not clear ended tasks: {message}', { message: (error as Error).message }));
      return 0;
    }
  }

  async loadScheduleHistory(id: string, limit = 20, before?: string): Promise<ScheduleDeliveryHistoryPage | null> {
    try {
      const params = new URLSearchParams({ limit: String(limit) });
      if (before !== undefined) params.set('before', before);
      const body = await this.api<{ history?: unknown }>(`/api/schedules/${encodeURIComponent(id)}/history?${params.toString()}`);
      const page = validateScheduleHistory(body.history);
      this.patch({ scheduleHistory: { ...this.state.scheduleHistory, [id]: page } });
      return page;
    } catch (error) {
      this.scheduleFailed(translator(this.state.locale)('Could not load delivery records: {message}', { message: (error as Error).message }));
      return null;
    }
  }

  /** Show the settings page in the main area and refresh its catalogs. */
  openSettings(settingsTab: AppState['settingsTab'] = 'general'): void {
    this.patch({ tab: 'settings', settingsTab });
    void this.loadPermissions();
    void this.loadAskUserTimeout();
    void this.loadWebSearch();
    void this.loadArchiveSettings();
    void this.loadCatalogs();
    void this.loadModes();
    void this.loadRoleEntries();
  }

  setTheme(theme: Theme): void {
    storageSet('omniagent.theme', theme);
    document.body.toggleAttribute('data-ds-dark-theme', theme === 'dark');
    document.documentElement.dataset.theme = theme;
    this.patch({ theme });
  }

  toggleTheme(): void {
    this.setTheme(this.state.theme === 'dark' ? 'light' : 'dark');
  }

  setLocale(locale: Locale): void {
    storageSet('omniagent.locale', locale);
    document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en';
    this.patch({ locale });
  }

  setProcessDisplay(display: ProcessDisplay): void {
    storageSet('omniagent.processDisplay', display);
    this.patch({ processDisplay: display });
  }

  setBusySend(mode: BusySendMode): void {
    storageSet('omniagent.busySend', mode);
    this.patch({ busySend: mode });
  }

  /** Choose the agent a new session starts from. */
  setDefaultAgent(agent: string): void {
    const candidate = this.state.agents.find((entry) =>
      entry.id === agent && entry.valid && entry.usage !== 'subagent');
    if (candidate === undefined || agent === this.state.defaultAgent) return;
    storageSet('omniagent.defaultAgent', agent);
    this.patch({ defaultAgent: agent, creationAgent: agent });
  }

  /** Choose the model source a new session starts from. */
  setDefaultBinding(binding: ModelBinding): void {
    storageSet('omniagent.defaultBinding', JSON.stringify(binding));
    this.patch({ defaultBinding: binding, creationBinding: binding });
  }

  /** Open the mode picker used before a new root session is created. */
  openNewSessionPicker(): void {
    if (this.state.workspaceId === null) return;
    this.patch({ newSessionOpen: true });
    void this.loadModes();
    void this.loadModeOptions();
  }

  closeNewSessionPicker(): void {
    this.patch({ newSessionOpen: false });
  }

  async loadModes(): Promise<void> {
    this.patch({ modesLoading: true, modesError: '' });
    try {
      this.applyModes(await this.api<{ modes?: unknown[]; defaultMode?: unknown }>('/api/modes'));
    } catch (error) {
      this.patch({ modesLoading: false, modesError: (error as Error).message });
    }
  }

  private applyModes(body: unknown): void {
    const value = typeof body === 'object' && body !== null ? body as { modes?: unknown; defaultMode?: unknown } : {};
    const modes = (Array.isArray(value.modes) ? value.modes : []).map(validateModeSummary);
    this.patch({
      modes,
      modesLoading: false,
      modesError: '',
      defaultMode: typeof value.defaultMode === 'string' && value.defaultMode !== '' ? value.defaultMode : 'standard',
    });
  }

  async loadModeOptions(): Promise<void> {
    const workspaceId = this.state.workspaceId;
    try {
      const query = workspaceId === null ? '' : `?workspaceId=${encodeURIComponent(workspaceId)}`;
      const body = await this.api<unknown>(`/api/modes/options${query}`);
      this.patch({ modeOptions: validateModeOptions(body) });
    } catch {
      this.patch({ modeOptions: { tools: [], skills: [] } });
    }
  }

  async saveMode(id: string, input: unknown): Promise<string | null> {
    try {
      await this.api(`/api/modes/${encodeURIComponent(id)}`, jsonOptions('PUT', input));
      await this.loadModes();
      return null;
    } catch (error) {
      const message = (error as Error).message;
      this.showAlert(translator(this.state.locale)('Could not save mode: {message}', { message }));
      return message;
    }
  }

  async deleteMode(id: string): Promise<string | null> {
    try {
      await this.api(`/api/modes/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await this.loadModes();
      return null;
    } catch (error) {
      const message = (error as Error).message;
      this.showAlert(translator(this.state.locale)('Could not delete mode: {message}', { message }));
      return message;
    }
  }

  async setDefaultMode(id: string): Promise<string | null> {
    try {
      await this.api('/api/settings/default-mode', jsonOptions('PUT', { mode: id }));
      await this.loadModes();
      return null;
    } catch (error) {
      const message = (error as Error).message;
      this.showAlert(translator(this.state.locale)('Could not set the default mode: {message}', { message }));
      return message;
    }
  }

  async loadModelSources(): Promise<void> {
    this.patch({ modelSourcesLoading: true, modelSourcesError: '' });
    try {
      this.applyModelSources(await this.api<unknown>('/api/settings/model-sources'));
    } catch (error) {
      this.patch({
        modelSources: [],
        modelSourceList: null,
        modelSourcesLoading: false,
        modelSourcesError: (error as Error).message,
      });
    }
  }

  async saveModelSource(id: string, input: ModelSourceWrite): Promise<string | null> {
    try {
      await this.api(`/api/settings/model-sources/${encodeURIComponent(id)}`, jsonOptions('PUT', input));
      await Promise.all([
        this.loadModelSources(),
        this.loadCatalogs(),
        this.loadRoleEntries(),
        this.loadModes(),
      ]);
      return null;
    } catch (error) {
      const message = (error as Error).message;
      this.showAlert(translator(this.state.locale)('Could not save model source: {message}', { message }));
      return message;
    }
  }

  async deleteModelSource(id: string): Promise<string | null> {
    try {
      await this.api(`/api/settings/model-sources/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await Promise.all([
        this.loadModelSources(),
        this.loadCatalogs(),
        this.loadRoleEntries(),
        this.loadModes(),
      ]);
      return null;
    } catch (error) {
      const message = (error as Error).message;
      this.showAlert(translator(this.state.locale)('Could not delete model source: {message}', { message }));
      return message;
    }
  }

  async discoverModels(input: Record<string, unknown>): Promise<DiscoveredModel[]> {
    const body = await this.api<unknown>('/api/settings/model-sources/discover', jsonOptions('POST', input));
    return validateDiscoveredModels(body);
  }

  async loadMcpServers(): Promise<void> {
    this.patch({ mcpServersLoading: true, mcpServersError: '' });
    try {
      this.applyMcpServers(await this.api<unknown>('/api/settings/mcp-servers'));
    } catch (error) {
      this.patch({
        mcpServers: [],
        mcpServersLoading: false,
        mcpServersError: (error as Error).message,
      });
    }
  }

  async saveMcpServer(id: string, input: McpServerWrite): Promise<string | null> {
    try {
      await this.api(`/api/settings/mcp-servers/${encodeURIComponent(id)}`, jsonOptions('PUT', input));
      await this.loadMcpServers();
      void this.loadModeOptions();
      return null;
    } catch (error) {
      const message = (error as Error).message;
      this.showAlert(translator(this.state.locale)('Could not save MCP server: {message}', { message }));
      return message;
    }
  }

  async deleteMcpServer(id: string): Promise<string | null> {
    try {
      await this.api(`/api/settings/mcp-servers/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await this.loadMcpServers();
      void this.loadModeOptions();
      return null;
    } catch (error) {
      const message = (error as Error).message;
      this.showAlert(translator(this.state.locale)('Could not delete MCP server: {message}', { message }));
      return message;
    }
  }

  async testMcpServer(id: string, server?: McpServerWrite): Promise<McpProbeResult> {
    const body = await this.api<unknown>('/api/settings/mcp-servers/test', jsonOptions('POST', {
      id,
      ...(server === undefined ? {} : { server }),
    }));
    return validateMcpProbeResult(body);
  }

  async loadRoleEntries(): Promise<void> {
    try {
      this.applyRoleEntries(await this.api<{ roles?: unknown[] }>('/api/settings/roles'));
    } catch (error) {
      this.patch({ roleEntries: [], rolesError: (error as Error).message });
    }
  }

  async saveRole(id: string, input: unknown): Promise<boolean> {
    try {
      await this.api(`/api/settings/roles/${encodeURIComponent(id)}`, jsonOptions('PUT', input));
      await Promise.all([this.loadRoleEntries(), this.loadCatalogs()]);
      return true;
    } catch (error) {
      this.showAlert(translator(this.state.locale)('Could not save role: {message}', { message: (error as Error).message }));
      return false;
    }
  }

  async deleteRole(id: string): Promise<boolean> {
    try {
      await this.api(`/api/settings/roles/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await Promise.all([this.loadRoleEntries(), this.loadCatalogs()]);
      return true;
    } catch (error) {
      this.showAlert(translator(this.state.locale)('Could not delete role: {message}', { message: (error as Error).message }));
      return false;
    }
  }

  /**
   * Load one editable agent definition plus the profile ids the editor may
   * assign. A null id opens a blank editor backed by the same option list.
   */
  async loadAgentDefinition(id: string | null): Promise<{ agent: AgentDefinitionDetail | null } | null> {
    try {
      if (id === null) return { agent: null };
      const body = await this.api<{ agent?: unknown }>(
        `/api/settings/agents/${encodeURIComponent(id)}`,
      );
      return { agent: validateAgentDefinition(body.agent) };
    } catch (error) {
      this.showAlert(translator(this.state.locale)('Could not load agent definition: {message}', { message: (error as Error).message }));
      return null;
    }
  }

  async saveAgentDefinition(id: string, input: AgentDefinitionWrite): Promise<boolean> {
    try {
      await this.api(`/api/settings/agents/${encodeURIComponent(id)}`, jsonOptions('PUT', input));
      await this.loadCatalogs();
      return true;
    } catch (error) {
      this.showAlert(translator(this.state.locale)('Could not save agent: {message}', { message: (error as Error).message }));
      return false;
    }
  }

  async deleteAgentDefinition(id: string): Promise<boolean> {
    try {
      await this.api(`/api/settings/agents/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await this.loadCatalogs();
      return true;
    } catch (error) {
      this.showAlert(translator(this.state.locale)('Could not delete agent: {message}', { message: (error as Error).message }));
      return false;
    }
  }

  /**
   * Start a new session in Creator mode. The creator mode is built in, so this
   * is also the path the Mode presets settings page uses for its entry button.
   */
  async startCreatorSession(): Promise<string | null> {
    const t = translator(this.state.locale);
    if (this.state.workspaceId === null) {
      this.showAlert(t('Select a workspace before starting Creator mode.'));
      return t('Select a workspace before starting Creator mode.');
    }
    if (!this.state.modes.some((mode) => mode.id === 'creator' && mode.valid)) {
      await this.loadModes();
    }
    const creator = this.state.modes.find((mode) => mode.id === 'creator');
    if (creator === undefined || !creator.valid) {
      const detail = creator === undefined
        ? t('Creator mode is not available in the current mode catalog.')
        : t('Creator mode is unavailable: {message}', { message: creator.warnings.join('; ') });
      this.showAlert(detail);
      return detail;
    }
    return this.startDraftSession('creator');
  }

  async bootstrap(): Promise<void> {
    // Permissions, catalogs, modes and the settings cards all arrive together.
    // A section still reloads itself after the user edits it. The session list
    // waits on this read before it opens a draft, so a failed read is not hidden
    // behind an empty conversation.
    this.bootstrapTask = this.loadBootstrap();
    await this.loadWorkspaces();
  }

  /** Read the page's configuration in one request and fan it into the existing state. */
  private async loadBootstrap(): Promise<void> {
    this.patch({
      permissionsLoading: true, permissionsError: '',
      modelsLoading: true, agentsLoading: true, rolesLoading: true,
      modelsError: '', agentsError: '', rolesError: '',
      modelSourcesLoading: true, modelSourcesError: '',
      mcpServersLoading: true, mcpServersError: '',
      modesLoading: true, modesError: '',
    });
    try {
      const body = await this.api<Record<string, unknown>>('/api/bootstrap');
      this.applyPermissionSettings(body.permissions);
      this.applyAskUser(body.askUser);
      this.applyWebSearch(body.webSearch);
      if (body.archive !== null && body.archive !== undefined) {
        try {
          this.patch({ archiveSettings: validateArchiveSettings(body.archive) });
        } catch { /* The card keeps its off-by-default fallback. */ }
      }
      this.applyCatalogs(
        { models: Array.isArray(body.models) ? body.models : undefined },
        { agents: Array.isArray(body.agents) ? body.agents : undefined },
        { roles: Array.isArray(body.roles) ? body.roles : undefined },
      );
      this.applyRoleEntries(body.roleEntries);
      this.applyModelSources(body.modelSources);
      this.applyMcpServers(body.mcpServers);
      this.applyModes(body.modes);
    } catch (error) {
      const message = (error as Error).message;
      this.patch({
        permissionsLoading: false, permissionsError: message,
        modelsLoading: false, agentsLoading: false, rolesLoading: false,
        modelsError: message, agentsError: message, rolesError: message,
        modelSourcesLoading: false, modelSourcesError: message,
        mcpServersLoading: false, mcpServersError: message,
        modesLoading: false, modesError: message,
      });
    }
  }

  async loadWorkspaces(preferredId?: string): Promise<void> {
    const request = ++this.workspaceRequest;
    this.patch({ workspacesLoading: true, workspaceError: '' });
    try {
      const body = await this.api<{ workspaces?: Workspace[] }>('/api/workspaces');
      if (request !== this.workspaceRequest) return;
      const workspaces = Array.isArray(body.workspaces) ? body.workspaces : [];
      const saved = storageGet('omniagent.activeWorkspace');
      const preferred = preferredId ?? this.state.workspaceId ?? (saved !== '' ? saved : null);
      const next = workspaces.find((workspace) => workspace.id === preferred)
        ?? workspaces.find((workspace) => workspace.isDefault === true)
        ?? workspaces[0];
      this.state = { ...this.state, workspaces, workspacesLoading: false };
      this.emit();
      if (next !== undefined && (this.state.workspaceId !== next.id || this.state.sessions.length === 0)) {
        await this.selectWorkspace(next.id);
      } else if (next === undefined) {
        this.state = {
          ...this.state,
          workspaceId: null,
          sessionId: null,
          sessions: [],
          sessionsLoading: false,
          workspacesLoading: false,
        };
        this.persistSelection();
        this.emit();
      }
    } catch (error) {
      if (request !== this.workspaceRequest) return;
      const message = (error as Error).message;
      this.patch({ workspacesLoading: false, workspaceError: message });
      this.showAlert(translator(this.state.locale)('Could not load workspaces: {message}', { message }));
    }
  }

  async selectWorkspace(id: string): Promise<void> {
    if (!this.state.workspaces.some((workspace) => workspace.id === id)) return;
    this.draftRequest += 1;
    this.discardDraft();
    const cached = this.state.sessionsByWorkspace[id];
    this.patch({
      workspaceId: id,
      sessionId: null,
      sessions: cached?.sessions ?? [],
      sessionsLoading: cached?.loading ?? false,
      sessionError: cached?.error ?? '',
      alert: '',
      tab: 'conversation',
      permissionsError: '',
    });
    this.persistSelection();
    this.ensureStatusStream(id);
    await this.loadSessions(id, true);
    // The remembered workspace and the default workspace are the two groups the
    // sidebar shows on arrival. Every other group waits until it is expanded.
    const fallback = this.state.workspaces.find((workspace) => workspace.isDefault === true);
    if (fallback !== undefined && fallback.id !== id) {
      const cached = this.state.sessionsByWorkspace[fallback.id];
      if (cached === undefined || (!cached.loaded && !cached.loading)) void this.loadSessions(fallback.id, false);
    }
  }

  async loadSessions(workspaceId: string, restore: boolean): Promise<void> {
    await this.loadSessionPage(workspaceId, restore, false);
  }

  /** Fetch the next page of a workspace whose first page is already on screen. */
  async loadMoreSessions(workspaceId: string): Promise<void> {
    const cached = this.state.sessionsByWorkspace[workspaceId];
    if (cached === undefined || !cached.loaded || cached.loading || cached.sessions.length >= cached.total) return;
    await this.loadSessionPage(workspaceId, false, true);
  }

  private async loadSessionPage(workspaceId: string, restore: boolean, more: boolean): Promise<void> {
    const request = (this.sessionRequests.get(workspaceId) ?? 0) + 1;
    this.sessionRequests.set(workspaceId, request);
    const draftRequest = this.draftRequest;
    const offset = more ? this.state.sessionsByWorkspace[workspaceId]?.sessions.length ?? 0 : 0;
    this.setWorkspaceSessions(workspaceId, { loading: true, error: '' });
    try {
      const body = await this.api<{ sessions?: SessionSummary[]; total?: number }>(
        `${sessionApiPath(workspaceId)}?limit=${SESSION_PAGE_SIZE}&offset=${offset}`,
      );
      if (this.disposed || request !== this.sessionRequests.get(workspaceId)) return;
      if (!Array.isArray(body.sessions)) throw new Error('The server did not return a session list.');
      const page = sortSessions(body.sessions);
      const previous = more ? this.state.sessionsByWorkspace[workspaceId]?.sessions ?? [] : [];
      const sessions = more ? mergeSessionPage(previous, page) : page;
      const total = typeof body.total === 'number' ? body.total : sessions.length;
      this.setWorkspaceSessions(workspaceId, { sessions, total, loading: false, loaded: true });
      this.reconcileSessionStatuses(workspaceId, sessions);
      this.ensureStatusStream(workspaceId);
      if (restore && this.state.workspaceId === workspaceId) {
        const current = this.state.sessionId;
        if (draftRequest !== this.draftRequest || current !== null) return;
        const wanted = this.state.selectedByWorkspace[workspaceId];
        const found = sessions.find((item) => item.id === wanted) ?? sessions[0];
        if (found !== undefined) this.selectSession(found.id);
        else {
          const selected = { ...this.state.selectedByWorkspace };
          delete selected[workspaceId];
          this.state = { ...this.state, sessionId: null, selectedByWorkspace: selected };
          this.persistSelection();
          this.emit();
          await this.bootstrapTask;
          if (this.disposed || request !== this.sessionRequests.get(workspaceId)) return;
          await this.createDraftSession({ workspaceId }, () =>
            !this.disposed && request === this.sessionRequests.get(workspaceId) && this.state.workspaceId === workspaceId
            && this.state.sessionId === null && this.state.sessions.length === 0);
        }
      }
    } catch (error) {
      if (this.disposed || request !== this.sessionRequests.get(workspaceId)) return;
      const message = (error as Error).message;
      this.setWorkspaceSessions(workspaceId, { loading: false, error: message });
      if (this.state.workspaceId === workspaceId) this.showAlert(translator(this.state.locale)('Could not load sessions: {message}', { message }));
    }
  }

  /**
   * Keep every listed session's run state in step with the host.
   *
   * The list baseline answers "what is true now"; a push answers "what changed".
   * Both funnel through here so a run that ends while the user is elsewhere
   * keeps an unread completion mark, exactly once.
   * @param workspaceId - workspace that owns the listed sessions.
   * @param sessions - the freshly listed summaries.
   */
  private reconcileSessionStatuses(workspaceId: string, sessions: readonly SessionSummary[]): void {
    const next = { ...this.state.statusBySession };
    let changed = false;
    const present = new Set<string>();
    for (const session of sessions) {
      const key = sessionKey(workspaceId, session.id);
      present.add(key);
      const previous = next[key] ?? IDLE_SESSION_STATE;
      const running = session.running === true;
      const value = this.nextLiveState(workspaceId, session.id, previous, running,
        running && (session.pending === 'approval' || session.pending === 'plan-review') ? session.pending : null);
      // The baseline is the only source that knows how the last turn ended, so it
      // owns that field; the push stream only ever reports liveness.
      const settled = {
        ...value,
        // The list no longer carries the transcript, so a row that is not open
        // keeps the failure it already learned. Opening the session replaces it
        // from the reloaded turn end.
        lastTurnFailed: running ? false : this.state.entries[key]?.loaded === true
          ? this.latestTurnFailed(key)
          : previous.lastTurnFailed,
      };
      if (!sameLiveState(previous, settled)) {
        next[key] = settled;
        changed = true;
      }
    }
    for (const key of Object.keys(next)) {
      if (present.has(key)) continue;
      if (workspaceOfKey(key) !== workspaceId) continue;
      delete next[key];
      changed = true;
    }
    if (changed) this.patch({ statusBySession: next });
  }

  /** Merge one pushed state change, reconcile a finished turn, and follow a new one. */
  private observeSessionStatus(workspaceId: string, sessionId: string, running: boolean, pending: SessionPendingKind | null): void {
    const key = sessionKey(workspaceId, sessionId);
    const previous = this.state.statusBySession[key] ?? IDLE_SESSION_STATE;
    const next = this.nextLiveState(workspaceId, sessionId, previous, running, running ? pending : null);
    if (sameLiveState(previous, next)) return;
    this.patch({ statusBySession: { ...this.state.statusBySession, [key]: next } });
    // A new turn is a new reconcile target; a record kept from the previous one
    // would otherwise look like "already done" for this turn's end.
    if (!previous.running && running) this.reconciledTurns.delete(key);
    // A finished run changes ordering, the recorded outcome and the session
    // title, so refresh the list once instead of on every event.
    if (previous.running && !running) this.scheduleStatusReload(workspaceId);
    if (this.isCurrent(workspaceId, sessionId)) {
      const entry = this.state.entries[key];
      const watched = entry !== undefined && entry.draft !== true
        && entry.run === undefined && this.observers.get(key) === undefined;
      // The entry's own run state follows the host whenever no live run owns it,
      // so a run this tab never started still shows as running while it is
      // discovered, and stops showing once the host says it settled.
      if (watched && entry.running !== running) this.patchEntry(key, { running });
      if (previous.running && !running) this.reconcileFinishedTurn(workspaceId, sessionId, key);
      // A run this tab never started is invisible until its state changes: follow
      // it once so the conversation shows the live turn instead of a stale copy.
      else if (!previous.running && running) this.scheduleRunningPoll(workspaceId, sessionId);
    }
  }

  /**
   * Reconcile a turn that ended while this tab followed nothing.
   *
   * The pushed state only says "not running", so the details have to come from
   * the session itself — once per turn. A turn whose end was never persisted has
   * no identity to dedupe on, and guessing one would re-request on every frame,
   * so it is left for the next `trace/turn.end`.
   * @param workspaceId - workspace that owns the session.
   * @param sessionId - session whose turn just ended.
   * @param key - `sessionKey` of that session.
   */
  private reconcileFinishedTurn(workspaceId: string, sessionId: string, key: string): void {
    if (this.observers.has(key)) return;
    const entry = this.state.entries[key];
    if (entry === undefined || entry.run !== undefined) return;
    const stamp = this.turnEndStamp(key);
    if (stamp === undefined) return;
    void this.reconcileOnce(workspaceId, sessionId, key, stamp, true);
  }

  /**
   * Read the `seq` of the newest persisted turn end.
   *
   * `turn.end` is written before the run is reported as finished and never
   * changes afterwards, so its `seq` identifies one finished turn even when
   * later events are appended to the same transcript.
   * @param key - `sessionKey` of the session.
   * @returns that `seq`, or `undefined` when no finished turn was persisted yet.
   */
  /** Record a failure the opened transcript proved, without waiting for another list. */
  private noteListedFailure(key: string, failed: boolean): void {
    const previous = this.state.statusBySession[key] ?? IDLE_SESSION_STATE;
    if (previous.running || previous.lastTurnFailed === failed) return;
    this.patch({ statusBySession: { ...this.state.statusBySession, [key]: { ...previous, lastTurnFailed: failed } } });
  }

  /** Whether the newest persisted turn of an opened session ended in an error. */
  private latestTurnFailed(key: string): boolean {
    const events = this.state.entries[key]?.events ?? [];
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (typeof event !== 'object' || event === null) continue;
      if ((event as { type?: unknown }).type !== 'trace/turn.end') continue;
      return (event as { data?: { reason?: unknown } }).data?.reason === 'error';
    }
    return false;
  }

  private turnEndStamp(key: string): number | undefined {
    const events = this.state.entries[key]?.events ?? [];
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (typeof event !== 'object' || event === null) continue;
      if ((event as { type?: unknown }).type !== 'trace/turn.end') continue;
      const seq = (event as { seq?: unknown }).seq;
      return typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0 ? seq : undefined;
    }
    return undefined;
  }

  /**
   * Reload one finished turn at most once.
   *
   * Both detection paths — a pushed state change and the end of a followed run —
   * share this guard, so whichever arrives second sees `pending` or `done` for
   * the same stamp and does nothing. A failed load clears the record so the next
   * state change can retry without inventing a timer.
   * @param workspaceId - workspace that owns the session.
   * @param sessionId - session whose turn ended.
   * @param key - `sessionKey` of that session.
   * @param stamp - turn identity taken once when the end was detected.
   * @param silent - keep the loading spinner out of a background reconcile.
   * @returns whether the details were reloaded.
   */
  private async reconcileOnce(workspaceId: string, sessionId: string, key: string, stamp: number | undefined, silent: boolean): Promise<boolean> {
    const known = this.reconciledTurns.get(key);
    if (stamp !== undefined && known !== undefined && known.stamp === stamp) return false;
    this.reconciledTurns.set(key, { stamp, status: 'pending' });
    const reloaded = await this.loadDetail(workspaceId, sessionId, true, silent);
    if (!reloaded) {
      const current = this.reconciledTurns.get(key);
      if (current?.status === 'pending') this.reconciledTurns.delete(key);
      return false;
    }
    // A followed run ends before its turn end is on screen, so the reload is what
    // finally reveals the stamp; recording it keeps the matching state push from
    // asking for the same turn again. The request itself never changed identity.
    this.reconciledTurns.set(key, { stamp: this.turnEndStamp(key) ?? stamp, status: 'done' });
    return true;
  }

  private nextLiveState(
    workspaceId: string,
    sessionId: string,
    previous: SessionLiveState,
    running: boolean,
    pending: SessionPendingKind | null,
  ): SessionLiveState {
    return {
      running,
      pending,
      lastTurnFailed: running ? false : previous.lastTurnFailed,
      completionUnread: running
        ? false
        : (previous.running && !this.isCurrent(workspaceId, sessionId) ? true : previous.completionUnread),
    };
  }

  /** Drop the completion mark once the user is looking at the session. */
  private clearCompletionReminder(workspaceId: string, sessionId: string): void {
    const key = sessionKey(workspaceId, sessionId);
    const previous = this.state.statusBySession[key];
    if (previous === undefined || !previous.completionUnread) return;
    this.patch({ statusBySession: { ...this.state.statusBySession, [key]: { ...previous, completionUnread: false } } });
  }

  /** Refresh the list once a finished run has settled, so order and outcome follow. */
  private scheduleStatusReload(workspaceId: string): void {
    if (this.disposed || this.statusReloads.has(workspaceId)) return;
    const timer = setTimeout(() => {
      this.statusReloads.delete(workspaceId);
      if (this.disposed) return;
      void this.refreshSessions(workspaceId);
    }, 400);
    (timer as { unref?: () => void }).unref?.();
    this.statusReloads.set(workspaceId, timer);
  }

  /**
   * Re-read a workspace's list without disturbing what is already on screen.
   *
   * A finished run changes ordering, the recorded outcome and the child
   * statuses, none of which the push stream carries. This deliberately skips the
   * loading state so a background completion never blanks the sidebar, and it
   * defers to any list request already in flight.
   */
  private async refreshSessions(workspaceId: string): Promise<void> {
    const cached = this.state.sessionsByWorkspace[workspaceId];
    if (cached === undefined || !cached.loaded || cached.loading) return;
    try {
      // Cover every page already on screen, so a finished run can move within
      // them, without pulling pages the user has not asked to see.
      const limit = Math.max(SESSION_PAGE_SIZE, cached.sessions.length);
      const body = await this.api<{ sessions?: SessionSummary[]; total?: number }>(
        `${sessionApiPath(workspaceId)}?limit=${limit}&offset=0`,
      );
      if (this.disposed || !Array.isArray(body.sessions)) return;
      if (this.state.sessionsByWorkspace[workspaceId]?.loading === true) return;
      const sessions = body.sessions;
      const total = typeof body.total === 'number' ? body.total : sessions.length;
      this.setWorkspaceSessions(workspaceId, { sessions, total });
      this.reconcileSessionStatuses(workspaceId, sessions);
    } catch {
      // The row state already moved; a quiet refresh failing changes nothing.
    }
  }

  /**
   * Follow the host's session-state stream for one workspace.
   *
   * The stream is an optimization, not a requirement: a server that does not
   * offer it leaves the list baseline in charge, and a dropped stream reconnects
   * only after it once worked — backing off so a host that keeps refusing does
   * not see a reconnect every second.
   */
  private ensureStatusStream(workspaceId: string): void {
    if (this.disposed || this.statusObservers.has(workspaceId)) return;
    void this.observeStatusStream(workspaceId);
  }

  private async observeStatusStream(workspaceId: string): Promise<void> {
    const controller = new AbortController();
    this.statusObservers.set(workspaceId, controller);
    let connected = false;
    try {
      const response = await this.fetch(workspaceApiPath(workspaceId, 'events'), { signal: controller.signal });
      if (!response.ok || response.body === null) return;
      connected = true;
      await this.consumeStatusStream(workspaceId, response.body);
    } catch {
      // Keep the baseline; a missing stream is not a user-visible failure.
    } finally {
      if (this.statusObservers.get(workspaceId) === controller) this.statusObservers.delete(workspaceId);
      if (connected && !this.disposed) {
        const attempt = this.statusAttempts.get(workspaceId) ?? 0;
        this.statusAttempts.set(workspaceId, attempt + 1);
        const timer = setTimeout(() => {
          this.statusReconnects.delete(workspaceId);
          this.ensureStatusStream(workspaceId);
        }, statusReconnectDelay(attempt));
        (timer as { unref?: () => void }).unref?.();
        this.statusReconnects.set(workspaceId, timer);
      }
    }
  }

  private async consumeStatusStream(workspaceId: string, body: ReadableStream<Uint8Array>): Promise<void> {
    const { createSSEParser } = await import('./events.ts');
    const parser = createSSEParser((event) => {
      const frame = event as { type?: unknown; sessionId?: unknown; running?: unknown; pending?: unknown } | null;
      if (frame?.type !== 'session.status' || typeof frame.sessionId !== 'string') return;
      const pending = frame.pending === 'approval' || frame.pending === 'plan-review' ? frame.pending : null;
      this.observeSessionStatus(workspaceId, frame.sessionId, frame.running === true, pending);
    });
    const reader = body.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        // Bytes on the wire — even a heartbeat comment — prove the stream works,
        // so the next drop starts from the shortest delay again.
        this.statusAttempts.delete(workspaceId);
        parser.push(decoder.decode(part.value, { stream: true }));
      }
      parser.push(decoder.decode());
      parser.finish();
    } finally {
      reader.releaseLock();
    }
  }

  selectSession(id: string, workspaceId = this.state.workspaceId): void {
    if (workspaceId === null || !this.state.workspaces.some((workspace) => workspace.id === workspaceId)) return;
    if (this.state.entries[sessionKey(workspaceId, id)]?.draft === true) return;
    this.draftRequest += 1;
    this.discardDraft();
    this.clearCompletionReminder(workspaceId, id);
    const key = sessionKey(workspaceId, id);
    const entry = this.getEntry(workspaceId, id);
    this.state = {
      ...this.state,
      workspaceId,
      sessions: this.state.sessionsByWorkspace[workspaceId]?.sessions ?? [],
      sessionsLoading: this.state.sessionsByWorkspace[workspaceId]?.loading ?? false,
      sessionError: this.state.sessionsByWorkspace[workspaceId]?.error ?? '',
      sessionId: id,
      selectedByWorkspace: { ...this.state.selectedByWorkspace, [workspaceId]: id },
      tab: 'conversation',
      alert: '',
    };
    this.persistSelection();
    this.emit();
    if (entry.run === undefined) void this.loadDetail(workspaceId, id);
  }

  /** Open a session referenced by the composer `#` menu, switching workspace when needed. */
  async openRecentSession(workspaceId: string, sessionId: string): Promise<void> {
    if (this.state.workspaceId !== workspaceId) {
      if (!this.state.workspaces.some((workspace) => workspace.id === workspaceId)) return;
      await this.selectWorkspace(workspaceId);
      if (this.state.workspaceId !== workspaceId) return;
    }
    if (this.state.sessionId === sessionId) return;
    this.selectSession(sessionId);
  }

  async renameSession(id: string, title: string, workspaceId = this.state.workspaceId): Promise<boolean> {
    const trimmed = title.trim();
    if (workspaceId === null || trimmed === '') return false;
    try {
      const body = await this.api<{ title?: unknown }>(
        sessionApiPath(workspaceId, id),
        jsonOptions('PATCH', { title: trimmed }),
      );
      if (typeof body.title !== 'string' || body.title.trim() === '') {
        throw new Error(translator(this.state.locale)('The server returned an empty session title.'));
      }
      const normalized = body.title.trim();
      const key = sessionKey(workspaceId, id);
      const entry = this.state.entries[key];
      this.state = {
        ...this.state,
        ...(entry === undefined ? {} : { entries: { ...this.state.entries, [key]: { ...entry, title: normalized } } }),
      };
      this.updateWorkspaceSessions(workspaceId, (sessions) => sessions.map((session) => session.id === id
        ? { ...session, title: normalized, titleSource: { kind: 'user' }, blank: false }
        : session));
      return true;
    } catch (error) {
      this.showAlert(translator(this.state.locale)('Could not rename session: {message}', { message: (error as Error).message }));
      return false;
    }
  }

  async setSessionPinned(id: string, pinned: boolean, workspaceId = this.state.workspaceId): Promise<boolean> {
    if (workspaceId === null) return false;
    try {
      const body = await this.api<{ pinned?: unknown }>(
        sessionApiPath(workspaceId, id, 'pin'),
        jsonOptions('POST', { pinned }),
      );
      if (body.pinned !== pinned) throw new Error(translator(this.state.locale)('The server returned a different pin state.'));
      this.updateWorkspaceSessions(workspaceId, (sessions) => sortSessions(sessions.map((session) => session.id === id
        ? { ...session, pinned }
        : session)));
      return true;
    } catch (error) {
      this.showAlert(translator(this.state.locale)('Could not update session pin: {message}', { message: (error as Error).message }));
      return false;
    }
  }

  /**
   * Archive or restore one session.
   *
   * Archiving never deletes anything: it appends a `session/archived` event, so
   * the transcript, its title and its subagents stay readable by id while the
   * row leaves the sidebar and every session search. Restoring re-reads the list
   * the sidebar renders instead of inventing a row locally.
   * @param id - session to change.
   * @param archived - `true` hides the session, `false` brings it back.
   * @param workspaceId - workspace that owns the session.
   * @returns whether the host accepted the change.
   */
  async setSessionArchived(id: string, archived: boolean, workspaceId = this.state.workspaceId): Promise<boolean> {
    if (workspaceId === null) return false;
    try {
      const body = await this.api<{ archived?: unknown }>(
        sessionApiPath(workspaceId, id, 'archive'),
        jsonOptions('POST', { archived }),
      );
      if (body.archived !== archived) throw new Error(translator(this.state.locale)('The server returned a different archive state.'));
      if (archived) this.updateWorkspaceSessions(workspaceId, (sessions) => sessions.filter((session) => session.id !== id));
      else await this.refreshSessions(workspaceId);
      return true;
    } catch (error) {
      this.showAlert(translator(this.state.locale)('Could not update session archive: {message}', { message: (error as Error).message }));
      return false;
    }
  }

  /**
   * List archived sessions for the archive dialog.
   *
   * The dialog is a workspace-management surface, so it lists the archived
   * sessions of every registered workspace instead of only the active one, and
   * keeps the owning workspace on each row so a restore targets the right one.
   * This deliberately bypasses `sessionsByWorkspace`: archived rows must not
   * re-enter the sidebar list, so the dialog keeps its own copy.
   * @returns archived summaries across all workspaces, newest first.
   * @throws when the host rejects the request.
   */
  async listArchivedSessions(): Promise<ArchivedSessionSummary[]> {
    const body = await this.api<{ sessions?: unknown }>('/api/sessions/archived');
    if (!Array.isArray(body.sessions)) throw new Error(translator(this.state.locale)('The server did not return a session list.'));
    return validateArchivedSessions(body.sessions)
      .sort((left, right) => right.updatedAt - left.updatedAt
        || (left.title ?? '').localeCompare(right.title ?? '')
        || left.id.localeCompare(right.id));
  }

  async forkSession(id: string, workspaceId = this.state.workspaceId, sourceMessageId?: string): Promise<string | null> {
    if (workspaceId === null) return null;
    const selection = { workspaceId: this.state.workspaceId, sessionId: this.state.sessionId };
    const entry = this.state.entries[sessionKey(workspaceId, id)];
    const key = sessionKey(workspaceId, id);
    if (this.forkingSessions.has(key)) return null;
    if (entry?.run !== undefined || entry?.running === true) {
      this.showAlert(translator(this.state.locale)('Stop the active turn before forking this session.'));
      return null;
    }
    this.forkingSessions.add(key);
    try {
      const body = await this.api<{ session?: SessionSummary }>(
        `${sessionApiPath(workspaceId, id, 'fork')}${sourceMessageId === undefined ? '' : `?throughMessageId=${encodeURIComponent(sourceMessageId)}`}`,
        jsonOptions('POST', {}),
      );
      const session = body.session;
      if (typeof session?.id !== 'string' || session.id === '') {
        throw new Error(translator(this.state.locale)('The server did not return a session ID.'));
      }
      this.updateWorkspaceSessions(workspaceId, (sessions) => sortSessions([session, ...sessions.filter((item) => item.id !== session.id)]));
      if (this.state.workspaceId === selection.workspaceId && this.state.sessionId === selection.sessionId) {
        this.selectSession(session.id, workspaceId);
      }
      return session.id;
    } catch (error) {
      this.showAlert(translator(this.state.locale)('Could not fork session: {message}', { message: (error as Error).message }));
      return null;
    } finally {
      this.forkingSessions.delete(key);
    }
  }

  async deleteSession(id: string, workspaceId = this.state.workspaceId): Promise<boolean> {
    if (workspaceId === null) return false;
    const key = sessionKey(workspaceId, id);
    const entry = this.state.entries[key];
    if (entry?.run !== undefined || entry?.running === true) {
      this.showAlert(translator(this.state.locale)('Stop the active turn before deleting this session.'));
      return false;
    }
    try {
      await this.queueLock(workspaceId, id, 'delivery', async () => {
        await this.api(sessionApiPath(workspaceId, id), { method: 'DELETE' });
        await this.queueLock(workspaceId, id, 'data', () => {
          if (typeof localStorage !== 'undefined') localStorage.removeItem(queueStorageKey(workspaceId, id));
        });
      });
      const sessions = (this.state.sessionsByWorkspace[workspaceId]?.sessions ?? []).filter((session) => session.id !== id);
      const entries = { ...this.state.entries };
      delete entries[key];
      const statusBySession = { ...this.state.statusBySession };
      delete statusBySession[key];
      this.clearRunningPoll(key);
      this.liveRuns.delete(key);
      const selected = { ...this.state.selectedByWorkspace };
      if (selected[workspaceId] === id) {
        if (sessions[0] === undefined) delete selected[workspaceId];
        else selected[workspaceId] = sessions[0].id;
      }
      const wasSelected = this.state.workspaceId === workspaceId && this.state.sessionId === id;
      const nextId = wasSelected ? selected[workspaceId] ?? null : this.state.sessionId;
      this.state = {
        ...this.state,
        entries,
        statusBySession,
        selectedByWorkspace: selected,
        ...(wasSelected ? { sessionId: nextId } : {}),
      };
      this.persistSelection();
      this.updateWorkspaceSessions(workspaceId, () => sessions);
      if (wasSelected && nextId !== null) this.selectSession(nextId);
      return true;
    } catch (error) {
      this.showAlert(translator(this.state.locale)('Could not delete session: {message}', { message: (error as Error).message }));
      return false;
    }
  }

  /**
   * Whether a detail response would change anything the user can see.
   *
   * The bookkeeping flags (`loaded`/`loading`/`error`/`outcome`) are not content.
   * A response that would install or drop a live run is never equivalent either,
   * because patching `run` is a real change: a restored prompt has to appear, and
   * a finished turn has to stop looking live.
   * @param entry - entry currently on screen.
   * @param patch - response projected onto an entry.
   * @returns true when applying the patch would only rewrite identical values.
   */
  private sameDetailContent(entry: SessionEntry, patch: Partial<SessionEntry>): boolean {
    if (entry.loaded !== true) return false;
    if (Object.hasOwn(patch, 'run') && (patch.run !== undefined || entry.run !== undefined)) return false;
    for (const [field, value] of Object.entries(patch) as Array<[keyof SessionEntry, unknown]>) {
      if (field === 'loaded' || field === 'loading' || field === 'error' || field === 'outcome' || field === 'run') continue;
      if (JSON.stringify(entry[field]) !== JSON.stringify(value)) return false;
    }
    return true;
  }

  async loadDetail(workspaceId: string, sessionId: string, reconcile = false, silent = false): Promise<boolean> {
    const key = sessionKey(workspaceId, sessionId);
    const entry = this.getEntry(workspaceId, sessionId);
    if (entry.draft || (entry.run !== undefined && !reconcile) || entry.permissionSaving || entry.agentSaving || entry.modelSaving) return false;
    const request = ++entry.request;
    if (!silent) this.patchEntry(key, { loading: true, error: '' });
    try {
      const body = await this.api<Record<string, unknown>>(sessionApiPath(workspaceId, sessionId));
      if (this.state.entries[key]?.request !== request || (silent && this.state.entries[key]?.run !== undefined)) return false;
      if (typeof body.permission !== 'object' || body.permission === null
        || !Object.hasOwn(body.permission, 'preset')
        || ((body.permission as { preset?: unknown }).preset !== null
          && !isPermissionPreset((body.permission as { preset?: unknown }).preset))) {
        throw new Error(translator(this.state.locale)('Invalid session permission response.'));
      }
      const preset = (body.permission as { preset: PermissionPreset | null }).preset;
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const events = Array.isArray(body.events) ? body.events : [];
      const displayed = this.state.entries[key] ?? entry;
      // Reuse the ids of whatever is on screen so unchanged replies keep their
      // component state, then compare against it below.
      const hydrated = hydrateTranscript(messages as never, events, displayed.run?.transcript ?? displayed.transcript);
      const storedNotices = readModelNotices(workspaceId, sessionId);
      const noticeItems = storedNotices.filter((notice) => !hydrated.transcript.some((item) => item.id === notice.id));
      const hydratedWithNotices = { ...hydrated, transcript: [...hydrated.transcript, ...noticeItems] };
      // A reload drops the live review prompt. A review persisted with the session
      // comes back either way; a still-running turn can also be restored from the
      // unanswered exit_plan_mode call until its own prompt arrives.
      const persistedReview = typeof body.planReview === 'object' && body.planReview !== null
        ? body.planReview as { requestId?: unknown; plan?: unknown }
        : null;
      const restoredReview = pendingPlanReview(hydrated.transcript, persistedReview)
        ?? (body.running === true ? pendingPlanReview(hydrated.transcript) : undefined);
      const restoredAskUser = pendingAskUser(body.askUser);
      // Opening a conversation carries its own reading, so the meter never asks
      // for one; only a reading that actually moved replaces what is on screen.
      const incoming = parseContextEstimate(body.context);
      const contextPatch = incoming === undefined ? undefined
        : carryProjection(displayed.contextEstimate, incoming);
       const closedApproval = closedApprovalRequest(body.pendingApproval);
      const patch: Partial<SessionEntry> = {
        header: typeof body.header === 'object' && body.header !== null ? body.header as Record<string, unknown> : null,
        title: typeof body.title === 'string' && body.title.trim() !== '' ? body.title.trim() : null,
        blank: body.blank === true,
        permission: preset,
        permissionError: '',
        mode: validateModeSelection(body.mode),
        agent: validateAgent(body.agent),
        agentError: typeof body.agentError === 'string' ? body.agentError : '',
        agentWarnings: Array.isArray(body.agentWarnings)
          ? body.agentWarnings.filter((item): item is string => typeof item === 'string')
          : [],
        agentSkills: validateAgentSkills(body.agentSkills),
        binding: validateBinding(body.model),
        resolvedModel: validateResolvedModel(body.resolvedModel),
        modelError: '',
        plan: normalizePlan(body.plan),
        planError: '',
        goalGrant: body.goalGrant === true,
        goal: normalizeGoal(body.goal),
        goalError: '',
        todos: normalizeTodos(body.todos),
        plans: normalizePlans(body.plans),
        teamBoard: normalizeTeamBoard(body.teamBoard),
        transcript: hydratedWithNotices.transcript,
        turns: hydratedWithNotices.turns,
        events,
        audit: Array.isArray(body.audit) ? body.audit : [],
        metrics: validateSessionMetrics(body.metrics),
        // The reading arrives with the reload; a payload without a projection
        // (another host owns the turn) keeps the breakdown already on screen.
        ...(contextPatch === undefined ? {} : { contextEstimate: contextPatch }),
        loaded: true,
        loading: false,
        error: '',
        outcome: '',
        composerError: displayed.composerError,
        running: body.running === true,
        ...(restoredReview !== undefined
          ? { run: { ...createLiveState(), ...hydratedWithNotices, planReview: restoredReview } }
          : restoredAskUser !== undefined
             ? { run: { ...createLiveState(), ...hydratedWithNotices, askUser: restoredAskUser } }
             : closedApproval !== undefined
            ? { run: { ...createLiveState(), ...hydratedWithNotices, approval: closedApproval } }
            : reconcile && body.running !== true
              ? { run: undefined }
              : {}),
      };
      // An unchanged response must not replace the arrays: a new array identity
      // remounts the conversation and loses expanded blocks. Only the loading
      // flags can still move, so the spinner does not stay on screen.
      if (this.sameDetailContent(displayed, patch)) {
        if (displayed.loading || displayed.error !== '') {
          this.patchEntry(key, { loaded: true, loading: false, error: '' });
        }
      } else {
        this.patchEntry(key, patch);
      }
      if (body.running !== true) this.noteListedFailure(key, this.latestTurnFailed(key));
      if (body.running === true) {
        if (this.state.entries[key]?.run === undefined || restoredReview !== undefined || restoredAskUser !== undefined) this.followRun(workspaceId, sessionId);
      } else {
        this.clearRunningPoll(key);
        if (restoredReview === undefined && restoredAskUser === undefined) void this.flushQueue(workspaceId, sessionId);
      }
      return true;
    } catch (error) {
      if (this.state.entries[key]?.request !== request) return false;
      if (silent) return false;
      const message = (error as Error).message;
      this.patchEntry(key, {
        error: message,
        loading: false,
        ...(entry.loaded ? { permissionError: 'Could not refresh session permission. Choose a permission or reload the session.' } : {}),
      });
      if (!reconcile && this.isCurrent(workspaceId, sessionId)) this.showAlert(translator(this.state.locale)('Could not load session: {message}', { message }));
      return false;
    }
  }

  /**
   * Load the read-only trajectory projection for the trajectory page.
   *
   * The projection is a full-session ledger (aged sessions run to megabytes),
   * so it is fetched only when that page is actually on screen instead of
   * riding every conversation open and reconcile. One request per session is
   * kept in flight; reopening the page reuses what is already loaded.
   */
  async loadTrajectory(workspaceId: string, sessionId: string): Promise<void> {
    const key = sessionKey(workspaceId, sessionId);
    const entry = this.getEntry(workspaceId, sessionId);
    if (entry.draft || this.trajectoryRequests.has(key)) return;
    this.trajectoryRequests.add(key);
    this.patchEntry(key, { trajectoryLoading: true, trajectoryError: '' });
    try {
      const body = await this.api<{ trajectory?: unknown }>(sessionApiPath(workspaceId, sessionId, 'trajectory'));
      this.patchEntry(key, { trajectory: body.trajectory ?? null, trajectoryLoading: false });
    } catch (error) {
      this.patchEntry(key, { trajectoryLoading: false, trajectoryError: (error as Error).message });
    } finally {
      this.trajectoryRequests.delete(key);
    }
  }

  /**
   * Show a new root session in the main area without persisting anything. The
   * server-side session is created from the first message, which is also when
   * its mode, permission and plan settings are written.
   */
  async startDraftSession(options?: string | { modeId?: string; workspaceId?: string }): Promise<string | null> {
    return this.createDraftSession(options);
  }

  private async createDraftSession(
    options?: string | { modeId?: string; workspaceId?: string },
    isStillWanted: () => boolean = () => true,
  ): Promise<string | null> {
    const draftRequest = ++this.draftRequest;
    const t = translator(this.state.locale);
    const request = typeof options === 'string' ? { modeId: options } : options ?? {};
    if (this.state.modes.length === 0) await this.loadModes();
    if (this.state.permissions === null) await this.loadPermissions();
    if (this.disposed || draftRequest !== this.draftRequest || !isStillWanted()) return null;
    if (this.state.permissions === null) {
      const message = t('Could not create session: {message}', { message: this.state.permissionsError || 'Permission settings are unavailable.' });
      this.showAlert(message);
      return message;
    }
    const workspaceId = request.workspaceId ?? this.state.workspaceId ?? this.state.workspaces[0]?.id;
    if (workspaceId === undefined || !this.state.workspaces.some((workspace) => workspace.id === workspaceId)) {
      const message = t('Could not create session: no workspace is selected.');
      this.showAlert(message);
      return message;
    }
    const modes = this.state.modes.filter((item) => item.valid);
    const requested = request.modeId ?? (this.state.defaultMode || 'standard');
    const mode = modes.find((item) => item.id === requested) ?? modes[0];
    if (mode === undefined) {
      const message = t('Could not create session: {message}', { message: t('No usable modes are configured.') });
      this.showAlert(message);
      return message;
    }
    this.discardDraft();
    this.draftSequence += 1;
    const draftId = `draft-${Date.now().toString(36)}-${this.draftSequence}`;
    const settings = this.state.permissions;
    const permission = settings !== null && !settings.requiresSelection ? settings.defaultPreset : null;
    const selection: ModeSelection = {
      version: 1,
      mode: mode.id,
      agent: mode.agent,
      model: mode.model,
      tools: mode.tools,
      skills: mode.skills,
    };
    const switched = this.state.workspaceId !== workspaceId;
    this.state = {
      ...this.state,
      ...(switched ? {
        workspaceId,
        sessions: this.state.sessionsByWorkspace[workspaceId]?.sessions ?? [],
        sessionsLoading: this.state.sessionsByWorkspace[workspaceId]?.loading ?? false,
        sessionError: this.state.sessionsByWorkspace[workspaceId]?.error ?? '',
        permissionsError: '',
      } : {}),
      sessionId: draftId,
      entries: {
        ...this.state.entries,
        [sessionKey(workspaceId, draftId)]: {
          ...emptyEntry(),
          draft: true,
          loaded: true,
          mode: selection,
          agent: this.state.agents.find((item) => item.id === mode.agent) ?? null,
          binding: mode.model,
          resolvedModel: resolveDraftModel(selection, this.state.agents, this.state.roles, this.state.models),
          permission,
        },
      },
      newSessionOpen: false,
      tab: 'conversation',
      alert: '',
    };
    this.persistSelection();
    this.emit();
    if (switched) void this.loadSessions(workspaceId, false);
    return null;
  }

  /** Change the mode of the current new-session draft before it is persisted. */
  selectDraftMode(modeId: string): void {
    const { workspaceId, sessionId, entries } = this.state;
    if (workspaceId === null || sessionId === null) return;
    const key = sessionKey(workspaceId, sessionId);
    const entry = entries[key];
    if (entry?.draft !== true || entry.mode?.mode === modeId) return;
    const mode = this.state.modes.find((item) => item.id === modeId && item.valid);
    if (mode === undefined) return;
    const selection: ModeSelection = {
      version: 1,
      mode: mode.id,
      agent: mode.agent,
      model: mode.model,
      tools: mode.tools,
      skills: mode.skills,
    };
    this.patchEntry(key, {
      mode: selection,
      agent: this.state.agents.find((item) => item.id === mode.agent) ?? null,
      binding: mode.model,
      resolvedModel: resolveDraftModel(selection, this.state.agents, this.state.roles, this.state.models),
    });
  }

  /** Move the current draft to another workspace, keeping its mode and settings. */
  selectDraftWorkspace(workspaceId: string): void {
    const { workspaceId: current, sessionId, entries } = this.state;
    if (current === null || sessionId === null || current === workspaceId) return;
    const entry = entries[sessionKey(current, sessionId)];
    if (entry?.draft !== true || entry.run !== undefined || entry.running) return;
    if (!this.state.workspaces.some((workspace) => workspace.id === workspaceId)) return;
    this.draftRequest += 1;
    const oldKey = sessionKey(current, sessionId);
    const nextKey = sessionKey(workspaceId, sessionId);
    const nextEntries = { ...entries, [nextKey]: entry };
    delete nextEntries[oldKey];
    const cached = this.state.sessionsByWorkspace[workspaceId];
    this.state = {
      ...this.state,
      workspaceId,
      sessions: cached?.sessions ?? [],
      sessionsLoading: cached?.loading ?? false,
      sessionError: cached?.error ?? '',
      permissionsError: '',
      entries: nextEntries,
    };
    this.persistSelection();
    this.emit();
    void this.loadSessions(workspaceId, false);
  }

  /** Drop the UI-only draft session without touching persisted sessions. */
  private discardDraft(): void {
    const { workspaceId, sessionId, entries } = this.state;
    const drafts = Object.entries(entries).filter(([, entry]) => entry.draft === true);
    if (drafts.length === 0) return;
    const currentIsDraft = workspaceId !== null && sessionId !== null
      && entries[sessionKey(workspaceId, sessionId)]?.draft === true;
    const next = { ...entries };
    for (const [key] of drafts) delete next[key];
    this.state = {
      ...this.state,
      entries: next,
      ...(currentIsDraft
        ? { sessionId: workspaceId === null ? null : this.state.selectedByWorkspace[workspaceId] ?? null }
        : {}),
    };
    this.emit();
  }

  /**
   * Persist a draft with its mode plus any model, permission and plan chosen
   * before sending.
   */
  private async persistDraftSession(
    workspaceId: string,
    entry: SessionEntry,
  ): Promise<{
    session: SessionSummary;
    setupError: Error | null;
    setupStage: 'permission' | 'plan' | 'goal';
  }> {
    const mode = entry.mode;
    if (mode === null) throw new Error(translator(this.state.locale)('The session mode is unavailable.'));
    // The mode supplies the default model. A binding the user changed in the
    // draft is sent with creation so the session starts with that model.
    const override = entry.binding !== null && JSON.stringify(entry.binding) !== JSON.stringify(mode.model)
      ? entry.binding
      : undefined;
    this.patch({ creatingSession: true });
    try {
      const body = await this.api<{ session?: SessionSummary; permission?: { preset?: unknown } }>(
        sessionApiPath(workspaceId),
        jsonOptions('POST', {
          mode: mode.mode,
          ...(override === undefined ? {} : { model: override }),
        }),
      );
      if (typeof body.session?.id !== 'string') {
        throw new Error(translator(this.state.locale)('The server did not return a session ID.'));
      }
      const session = body.session;
      let setupError: Error | null = null;
      let setupStage: 'permission' | 'plan' | 'goal' = 'permission';
      // Creation already persisted the global default. Writing the same preset
      // again is a no-op the server rejects while another session's turn runs.
      if (isPermissionPreset(entry.permission) && entry.permission !== body.permission?.preset) {
        try {
          await this.api(
            sessionApiPath(workspaceId, session.id, 'permission'),
            jsonOptions('POST', { preset: entry.permission }),
          );
        } catch (error) {
          setupError = error as Error;
        }
      }
      if (setupError === null && entry.plan.active) {
        setupStage = 'plan';
        try {
          await this.api(
            sessionApiPath(workspaceId, session.id, 'plan'),
            jsonOptions('POST', { active: true }),
          );
        } catch (error) {
          setupError = error as Error;
        }
      }
      // Goal creation is armed before the first message so the model can call
      // create_goal during that turn.
      if (setupError === null && entry.goalGrant) {
        setupStage = 'goal';
        try {
          await this.api(sessionApiPath(workspaceId, session.id, 'goal-grant'), jsonOptions('POST', {}));
        } catch (error) {
          setupError = error as Error;
        }
      }
      return { session, setupError, setupStage };
    } finally {
      this.patch({ creatingSession: false });
    }
  }

  /**
   * Start a turn. Resolves true once the server accepted the request; the
   * stream then continues in the background and updates the session entry.
   */
  async sendMessage(text: string, attachments: readonly SendAttachment[] = [], onAccepted?: () => void): Promise<boolean> {
    const { workspaceId, sessionId } = this.state;
    if (workspaceId === null || sessionId === null) return false;
    return this.startTurn(workspaceId, sessionId, text, attachments, onAccepted);
  }

  /**
   * Deliver a message into the turn that is already running. The server adds it
   * to the session history and the model sees it at its next step.
   */
  async steerMessage(text: string, attachments: readonly SendAttachment[] = []): Promise<boolean> {
    const { workspaceId, sessionId } = this.state;
    if (workspaceId === null || sessionId === null) return false;
    return this.steerForSession(workspaceId, sessionId, text, attachments);
  }

  private async steerForSession(workspaceId: string, sessionId: string, text: string, attachments: readonly SendAttachment[], onUncertain?: () => void, onNotAccepted?: () => void): Promise<boolean> {
    if (text.trim() === '' && attachments.length === 0) return false;
    if (!messageBodyFits(text, attachments, true)) {
      this.showAlert(translator(this.state.locale)('Message and attachments exceed the 32 MiB request limit.'));
      return false;
    }
    const key = sessionKey(workspaceId, sessionId);
    const entry = this.getEntry(workspaceId, sessionId);
    if (!entry.loaded || entry.loading || entry.permissionSaving || entry.agentSaving || entry.modelSaving
      || !isPermissionPreset(entry.permission) || entry.agent === null || entry.binding === null) return false;
    let posting = false;
    let responseReceived = false;
    try {
      posting = true;
      const response = await this.fetch(sessionApiPath(workspaceId, sessionId, 'messages'), jsonOptions('POST', {
        text,
        ...(attachments.length === 0 ? {} : { attachments: toWireAttachments(attachments) }),
        mode: 'steer',
      }));
      responseReceived = true;
      if (!response.ok) {
        const code = response.status === 409 ? await this.responseCode(response) : '';
        if (response.status >= 500 || code !== 'steer_not_accepted') onUncertain?.();
        if (code === 'steer_not_accepted') {
          onNotAccepted?.();
          throw new Error(await responseError(response));
        }
        // A steer is never upgraded to a normal turn. Unknown 409s and empty
        // codes remain failed/uncertain and require explicit user action.
        throw new Error(await responseError(response));
      }
      let broadcast = false;
      try {
        broadcast = (await response.json() as { broadcast?: unknown }).broadcast === true;
      } catch {
        // Older servers may not return a JSON response.
      }
      const current = this.state.entries[key];
      const live = this.liveRuns.get(key) ?? current?.run;
      if (live !== undefined && !broadcast) {
        const turn = live.turns.at(-1)?.index ?? 0;
        live.transcript.push({
          kind: 'user',
          id: `user-${Date.now()}`,
          turn,
          timestamp: Date.now(),
          text,
          ...(attachments.length === 0 ? {} : { attachments: toWireAttachments(attachments).map((item) => ({ ...item })) }),
        });
        this.patchEntry(key, { run: { ...live } });
      } else {
        this.scheduleRunningPoll(workspaceId, sessionId);
      }
      return true;
    } catch (error) {
      if (posting && !responseReceived) onUncertain?.();
      this.showAlert(translator(this.state.locale)('Could not send message: {message}', { message: (error as Error).message }));
      return false;
    }
  }

  /** Keep a message for the next turn instead of interrupting the active reply. */
  async queueMessage(text: string, attachments: readonly SendAttachment[] = []): Promise<boolean> {
    const { workspaceId, sessionId } = this.state;
    if (workspaceId === null || sessionId === null) return false;
    return this.queueMessageForSession(workspaceId, sessionId, text, attachments);
  }

  /** Queue against the session captured by the caller, never the currently selected tab. */
  private async queueMessageForSession(workspaceId: string, sessionId: string, text: string, attachments: readonly SendAttachment[] = []): Promise<boolean> {
    if (text.trim() === '' && attachments.length === 0) return false;
    if (!messageBodyFits(text, attachments, true)) {
      this.showAlert(translator(this.state.locale)('Message and attachments exceed the 32 MiB request limit.'));
      return false;
    }
    this.getEntry(workspaceId, sessionId);
    try {
      await this.updateQueue(workspaceId, sessionId, (items) => ({
        items: [...items, {
          id: `queued-${crypto.randomUUID()}`,
          text,
          attachments: attachments.map((item) => ({ ...item })),
          createdAt: Date.now(),
        }],
        result: true,
      }));
      void this.flushQueue(workspaceId, sessionId);
      return true;
    } catch (error) {
      this.queueError(error);
      return false;
    }
  }

  private async deliverQueued(workspaceId: string, sessionId: string, id: string | undefined, steer: boolean): Promise<boolean> {
    const key = sessionKey(workspaceId, sessionId);
    try {
      return await this.queueLock(workspaceId, sessionId, 'delivery', async () => {
        const entry = this.state.entries[key];
        if (entry === undefined || !entry.loaded || entry.loading || entry.draft
          || (steer ? entry.run === undefined && !entry.running : entry.run !== undefined || entry.running)) return false;
        if (!steer) {
          const detail = await this.api<Record<string, unknown>>(sessionApiPath(workspaceId, sessionId));
          if (typeof detail.running !== 'boolean') throw new Error('Could not verify the session run state.');
          if (detail.running) {
            this.patchEntry(key, { running: true });
            this.followRun(workspaceId, sessionId);
            return false;
          }
        }
        const item = await this.updateQueue(workspaceId, sessionId, (items) => {
          const selected = id === undefined ? items[0] : items.find((candidate) => candidate.id === id);
          if (selected === undefined || selected.delivery === 'uncertain') return { items, result: undefined, write: false };
          return {
            items: items.map((candidate) => candidate.id === selected.id ? { ...candidate, delivery: 'uncertain' as const } : candidate),
            result: selected,
          };
        });
        if (item === undefined) return false;
        let uncertain = false;
        let notAccepted = false;
        const markUncertain = (): void => { uncertain = true; };
        const markNotAccepted = (): void => { notAccepted = true; };
        const accepted = steer
          ? await this.steerForSession(workspaceId, sessionId, item.text, item.attachments, markUncertain, markNotAccepted)
          : await this.startTurn(workspaceId, sessionId, item.text, item.attachments, undefined, markUncertain);
        if (accepted && steer) {
          // An accepted steer is now ordinary history. Removing it is safe only
          // after the response explicitly says accepted.
        }
        await this.updateQueue(workspaceId, sessionId, (items) => ({
          items: accepted ? items.filter((candidate) => candidate.id !== item.id)
            : uncertain && !notAccepted ? items : items.map((candidate) => {
              if (candidate.id !== item.id) return candidate;
              const { delivery: _delivery, ...rest } = candidate;
              return rest;
            }),
          result: undefined,
        }));
        return accepted;
      });
    } catch (error) {
      this.queueError(error);
      return false;
    }
  }

  async steerQueuedMessage(id: string): Promise<boolean> {
    const { workspaceId, sessionId } = this.state;
    if (workspaceId === null || sessionId === null) return false;
    return this.deliverQueued(workspaceId, sessionId, id, true);
  }

  async steerQueuedMessages(): Promise<void> {
    const { workspaceId, sessionId } = this.state;
    if (workspaceId === null || sessionId === null) return;
    let ids: string[];
    try {
      ids = await this.updateQueue(workspaceId, sessionId, (items) => ({ items, result: items.map((item) => item.id), write: false }));
    } catch (error) {
      this.queueError(error);
      return;
    }
    for (const id of ids) {
      if (this.state.workspaceId !== workspaceId || this.state.sessionId !== sessionId || !await this.steerQueuedMessage(id)) break;
    }
  }

  /**
   * Hold the next queued turn immediately. Reading storage first keeps another
   * tab's explicit pause from being overwritten by a stale snapshot.
   */
  async pauseQueue(): Promise<void> {
    const { workspaceId, sessionId } = this.state;
    if (workspaceId === null || sessionId === null) return;
    const key = sessionKey(workspaceId, sessionId);
    try {
      await this.queueLock(workspaceId, sessionId, 'data', () => {
        storageSet(queuePauseStorageKey(workspaceId, sessionId), 'true');
        this.patchEntry(key, { queuePaused: true });
      });
    } catch (error) {
      this.queueError(error);
    }
  }

  /** Resume FIFO delivery only after the user explicitly continues. */
  async resumeQueue(): Promise<void> {
    const { workspaceId, sessionId } = this.state;
    if (workspaceId === null || sessionId === null) return;
    const key = sessionKey(workspaceId, sessionId);
    try {
      await this.queueLock(workspaceId, sessionId, 'data', () => {
        storageSet(queuePauseStorageKey(workspaceId, sessionId), 'false');
        this.patchEntry(key, { queuePaused: false });
      });
      void this.flushQueue(workspaceId, sessionId);
    } catch (error) {
      this.queueError(error);
    }
  }

  async removeQueuedMessage(id: string): Promise<void> {
    const { workspaceId, sessionId } = this.state;
    if (workspaceId === null || sessionId === null) return;
    try {
      await this.queueLock(workspaceId, sessionId, 'delivery', async () => {
        await this.updateQueue(workspaceId, sessionId, (items) => ({ items: items.filter((item) => item.id !== id), result: undefined }));
      });
      void this.flushQueue(workspaceId, sessionId);
    } catch (error) {
      this.queueError(error);
    }
  }

  private async startTurn(
    workspaceId: string,
    sessionId: string,
    text: string,
    attachments: readonly SendAttachment[],
    onAccepted?: () => void,
    onUncertain?: () => void,
  ): Promise<boolean> {
    const key = sessionKey(workspaceId, sessionId);
    const entry = this.getEntry(workspaceId, sessionId);
    if (!entry.loaded || entry.loading || entry.permissionSaving || entry.agentSaving || entry.modelSaving
      || !isPermissionPreset(entry.permission) || entry.agent === null || entry.binding === null
      || entry.run !== undefined || entry.running) return false;
    if (text.trim() === '' && attachments.length === 0) return false;
    if (!messageBodyFits(text, attachments)) {
      this.showAlert(translator(this.state.locale)('Message and attachments exceed the 32 MiB request limit.'));
      return false;
    }
    let baseTurn = -1;
    for (const item of entry.transcript) {
      if (item.kind !== 'notice' || !item.id.startsWith('model-switch:')) baseTurn = Math.max(baseTurn, item.turn);
    }
    for (const turn of entry.turns) baseTurn = Math.max(baseTurn, turn.index);
    baseTurn += 1;
    const run = createLiveState();
    run.metrics = entry.metrics === null ? emptyMetrics() : structuredClone(entry.metrics);
    run.turns.push({ index: baseTurn, startedAt: Date.now() });
    run.transcript = [
      ...entry.transcript,
      {
        kind: 'user',
        id: `user-${Date.now()}`,
        turn: baseTurn,
        timestamp: Date.now(),
        text,
        ...(attachments.length === 0 ? {} : { attachments: toWireAttachments(attachments).map((item) => ({ ...item })) }),
      },
    ];
    entry.request += 1;
    this.patchEntry(key, { run, outcome: '', composerError: '', todos: null, transcript: run.transcript, turns: run.turns });
    let accepted = false;
    let posting = false;
    let rejected = false;
    let targetId = sessionId;
    let targetKey = key;
    try {
      if (entry.draft === true) {
        const created = await this.persistDraftSession(workspaceId, entry);
        targetId = created.session.id;
        targetKey = sessionKey(workspaceId, targetId);
        const current = this.state.entries[key] ?? entry;
        const entries = { ...this.state.entries };
        delete entries[key];
        entries[targetKey] = {
          ...current,
          draft: false,
          request: 0,
          ...(created.setupError === null
            ? {}
            : created.setupStage === 'goal'
              ? {
                goalGrant: false,
                goalError: translator(this.state.locale)('Could not grant a goal: {message}', {
                  message: created.setupError.message,
                }),
              }
              : created.setupStage === 'plan'
                ? {
                  planError: translator(this.state.locale)('Could not change plan mode: {message}', {
                    message: created.setupError.message,
                  }),
                }
                : {
                  permission: null,
                  permissionError: translator(this.state.locale)('Could not change permission: {message}', {
                    message: created.setupError.message,
                  }),
                }),
        };
        this.state = {
          ...this.state,
          entries,
          ...(this.state.workspaceId === workspaceId && this.state.sessionId === sessionId
            ? {
              sessionId: targetId,
              selectedByWorkspace: { ...this.state.selectedByWorkspace, [workspaceId]: targetId },
            }
            : {}),
        };
        if (this.state.workspaceId === workspaceId && this.state.sessionId === targetId) this.persistSelection();
        this.updateWorkspaceSessions(workspaceId, (sessions) => sortSessions([created.session, ...sessions.filter((item) => item.id !== targetId)]));
        if (created.setupError !== null) throw created.setupError;
      }
      posting = true;
      const response = await this.fetch(sessionApiPath(workspaceId, targetId, 'messages'), {
        ...jsonOptions('POST', {
          text,
          ...(attachments.length === 0 ? {} : { attachments: toWireAttachments(attachments) }),
        }),
        headers: { 'content-type': 'application/json', prefer: 'respond-async' },
      });
      if (!response.ok) {
        let body: { code?: unknown; failure?: unknown } = {};
        try {
          body = await response.clone().json() as typeof body;
        } catch {
          // An unreadable response cannot establish a stable rejection code.
        }
        const uncertainStart = body.code === 'turn_start_failed_message_may_be_saved';
        rejected = response.status < 500 && !uncertainStart;
        const t = translator(this.state.locale);
        const code = typeof body.code === 'string' ? body.code : '';
        const action = code === 'model_selection_required' || code === 'model_selection_invalid' ? 'model'
          : code === 'permission_preset_required' ? 'permission'
            : code === 'agent_selection_required' || code === 'agent_selection_invalid' ? 'agent'
              : code === 'MISSING_CREDENTIAL' ? 'model-settings' : undefined;
        const message = code === 'turn_in_progress' ? t('Another turn is already running. {message}', { message: t('Wait for the current turn to finish before sending.') })
          : code === 'model_selection_required' || code === 'model_selection_invalid' ? t('Choose a model before sending.')
            : code === 'permission_preset_required' ? t('Choose a permission for this session.')
              : code === 'agent_selection_required' || code === 'agent_selection_invalid' ? t('Choose an agent before sending.')
                : code === 'MISSING_CREDENTIAL' ? t('The selected model is missing credentials. Open model settings to configure them.')
                  : code === 'runtime_unavailable' ? t('The selected runtime is unavailable. Try again later.')
                    : uncertainStart || response.status >= 500 ? t('Send status is unknown. Check whether the message appears before sending again.')
                      : response.status === 409 ? t('The message was not accepted. Review the session settings and try again.')
                        : t('The message was not accepted. Review the session settings and try again.');
        const rejection = new Error(message) as Error & { composerAction?: SessionEntry['composerAction'] };
        rejection.composerAction = action;
        throw rejection;
      }
      accepted = true;
      this.patchEntry(targetKey, { composerError: '' });
      onAccepted?.();
      if (response.status === 202 || response.headers.get('content-type')?.includes('application/json')) {
        this.followRun(workspaceId, targetId, run);
      } else if (response.body !== null) {
        void this.consumeStream(workspaceId, targetId, targetKey, run, response.body);
      } else {
        this.followRun(workspaceId, targetId, run);
      }
      return true;
    } catch (error) {
      const uncertain = posting && !rejected && !accepted;
      const safeError = rejected
        ? error as Error
        : new Error(translator(this.state.locale)('Send status is unknown. Check whether the message appears before sending again.'));
      this.patchEntry(targetKey, { run: undefined, transcript: entry.transcript, turns: entry.turns, outcome: uncertain ? '' : 'error' });
      if (rejected) this.patchEntry(targetKey, { composerError: (safeError as Error).message, composerAction: (error as { composerAction?: SessionEntry['composerAction'] }).composerAction });
      else this.showAlert(translator(this.state.locale)('Could not complete turn: {message}', { message: (safeError as Error).message }));
      if (uncertain) {
        onUncertain?.();
        void this.loadDetail(workspaceId, targetId, true);
      }
      return accepted;
    }
  }

  /** Send the oldest queued message once the session is no longer running. */
  private async flushQueue(workspaceId: string, sessionId: string): Promise<void> {
    const key = sessionKey(workspaceId, sessionId);
    if (this.disposed || this.flushingQueues.has(key)) return;
    const entry = this.state.entries[key];
    if (entry === undefined || !entry.loaded || entry.loading || entry.draft || entry.queuePaused
      || entry.run !== undefined || entry.running || entry.queued.length === 0) return;
    this.flushingQueues.add(key);
    try {
      await this.deliverQueued(workspaceId, sessionId, undefined, false);
    } finally {
      this.flushingQueues.delete(key);
    }
  }

  /** Refresh a turn that another tab owns until it settles, then drain the queue. */
  private scheduleRunningPoll(workspaceId: string, sessionId: string): void {
    const key = sessionKey(workspaceId, sessionId);
    if (this.disposed || this.runningPolls.has(key) || this.state.entries[key]?.run !== undefined) return;
    const timer = setTimeout(() => {
      this.runningPolls.delete(key);
      const entry = this.state.entries[key];
      if (entry === undefined || entry.running !== true || entry.run !== undefined) return;
      void this.loadDetail(workspaceId, sessionId, true);
    }, 1500);
    (timer as { unref?: () => void }).unref?.();
    this.runningPolls.set(key, timer);
  }

  private clearRunningPoll(key: string): void {
    const timer = this.runningPolls.get(key);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.runningPolls.delete(key);
  }

  /** Observe an active run independently of the request that started it. */
  private followRun(workspaceId: string, sessionId: string, existing?: LiveTurnState): void {
    const key = sessionKey(workspaceId, sessionId);
    const entry = this.state.entries[key];
    if (this.disposed || entry === undefined || this.observers.has(key)) return;
    if (existing === undefined) this.reconciledTurns.delete(key);
    const run = existing ?? entry.run ?? createLiveState();
    if (existing === undefined && entry.run === undefined) {
      run.transcript = entry.transcript.slice();
      run.turns = entry.turns.map((turn) => ({ ...turn }));
    }
    let base = this.followBases.get(key);
    if (base === undefined) {
      const lastUser = run.transcript.findLastIndex((item) => item.kind === 'user');
      base = {
        transcript: lastUser < 0 ? run.transcript.slice() : run.transcript.slice(0, lastUser + 1),
        turns: run.turns.filter((turn) => lastUser < 0 || turn.index <= run.transcript[lastUser]!.turn).map((turn) => ({ ...turn })),
        metrics: existing?.metrics === undefined ? undefined : structuredClone(existing.metrics),
      };
      this.followBases.set(key, base);
    }
    const snapshotBase = base;
    const controller = new AbortController();
    this.observers.set(key, controller);
    this.liveRuns.set(key, run);
    this.patchEntry(key, { run: { ...run }, running: true });
    let finished = false;
    void (async () => {
      try {
        const response = await this.fetch(sessionApiPath(workspaceId, sessionId, 'follow'), { signal: controller.signal });
        if (response.status === 204) {
          finished = await this.finishObservedRun(workspaceId, sessionId, key, run);
        } else {
          if (!response.ok || response.body === null) throw new Error('Unable to follow run');
          finished = await this.consumeStream(workspaceId, sessionId, key, run, response.body, (baseline) => {
            const stopping = this.state.entries[key]?.run?.stopping;
            const fresh = createLiveState();
            const hydrated = baseline === undefined ? undefined : hydrateTranscript(baseline.messages as never, [], snapshotBase.transcript);
            fresh.transcript = hydrated?.transcript ?? snapshotBase.transcript.slice();
            fresh.turns = hydrated?.turns ?? snapshotBase.turns.map((turn) => ({ ...turn }));
            if (hydrated !== undefined && fresh.turns.length > 0 && fresh.turns[fresh.turns.length - 1]!.endedAt === undefined) {
              fresh.turns[fresh.turns.length - 1]!.endedAt = 0;
            }
            const metrics = baseline === undefined ? snapshotBase.metrics : validateSessionMetrics(baseline.metrics) ?? undefined;
            fresh.metrics = metrics === undefined ? undefined : structuredClone(metrics);
            fresh.stopping = stopping;
            const keptReview = run.planReview?.requestId.startsWith('restored:') === true ? run.planReview : undefined;
            Object.assign(run, fresh, {
              approval: undefined, planReview: keptReview, outcome: undefined, error: undefined,
              streamAssistantId: undefined, streamReasoningId: undefined, finishing: false,
              metricsStepsSeen: undefined, metricsLastStep: undefined, metricsRunEnded: undefined,
            });
          }, true);
        }
      } catch {
        // An observer failure says nothing about the server-side run.
      } finally {
        if (this.observers.get(key) !== controller) return;
        this.observers.delete(key);
        if (finished) void this.flushQueue(workspaceId, sessionId);
        if (!finished && !this.disposed && this.state.entries[key]?.run !== undefined) {
          const timer = setTimeout(() => {
            this.runningPolls.delete(key);
            this.followRun(workspaceId, sessionId, run);
          }, 1500);
          (timer as { unref?: () => void }).unref?.();
          this.runningPolls.set(key, timer);
        }
      }
    })();
  }

  private async finishObservedRun(workspaceId: string, sessionId: string, key: string, run: LiveTurnState): Promise<boolean> {
    if (run.outcome !== undefined) this.patchEntry(key, { run: { ...run, finishing: true } });
    // The followed run is the authoritative end of this turn, so it reconciles
    // even when the turn end is not on screen yet; the shared guard then keeps
    // the matching state push from asking for the same turn a second time.
    const stamp = this.turnEndStamp(key);
    const reconciled = await this.reconcileOnce(workspaceId, sessionId, key, stamp, false);
    const current = this.state.entries[key];
    if (!reconciled || current === undefined || current.running) {
      if (current?.run !== undefined && run.outcome !== undefined) this.patchEntry(key, { run: { ...run, finishing: false } });
      return false;
    }
    const lastInput = current.events.findLastIndex((event) => typeof event === 'object' && event !== null
      && ['message/user', 'user/message'].includes(String((event as { type?: unknown }).type)));
    const lastEndIndex = current.events.findLastIndex((event) => typeof event === 'object' && event !== null
      && (event as { type?: unknown }).type === 'trace/turn.end');
    const lastEnd = lastInput >= 0 && lastEndIndex > lastInput ? current.events[lastEndIndex] as { data?: { reason?: unknown } } : undefined;
    const reason = run.outcome ?? lastEnd?.data?.reason;
    this.noteListedFailure(key, reason === 'error' || run.error !== undefined);
    this.patchEntry(key, {
      run: undefined,
      outcome: reason === 'interrupted' ? 'interrupted' : reason === 'error' || run.error !== undefined ? 'error' : '',
    });
    this.liveRuns.delete(key);
    this.followBases.delete(key);
    this.followEvents.delete(key);
    if (!this.observers.has(key)) void this.flushQueue(workspaceId, sessionId);
    if (this.state.workspaceId === workspaceId) {
      // A quiet refresh keeps the finished conversation on screen; the full load
      // path is only needed when this workspace has never listed its sessions.
      if (this.state.sessionsByWorkspace[workspaceId]?.loaded === true) void this.refreshSessions(workspaceId);
      else void this.loadSessions(workspaceId, false);
      void this.refreshSubagentSessions(workspaceId);
    }
    return true;
  }

  private async consumeStream(
    workspaceId: string,
    sessionId: string,
    key: string,
    run: LiveTurnState,
    body: ReadableStream<Uint8Array>,
    resetSnapshot?: (baseline?: { messages: unknown[]; metrics?: unknown }) => void,
    observed = false,
  ): Promise<boolean> {
    this.liveRuns.set(key, run);
    const decoder = new TextDecoder();
    const { createSSEParser } = await import('./events.ts');
    // Readings that arrived in this batch are folded once, at the end, so a step
    // boundary costs the same single emit it did while the meter polled.
    let contexts: ContextEstimate[] = [];
    const foldEvent = (item: unknown): void => {
      const reading = runContextFrame(item);
      if (reading !== undefined) {
        contexts.push(reading);
        return;
      }
      applyAgentEvent(run, item as never);
    };
    const parser = createSSEParser((event) => {
      const snapshot = event as { type?: unknown; events?: unknown; truncated?: unknown; baseline?: unknown } | null;
      if (snapshot?.type === 'run.snapshot') {
        if (!Array.isArray(snapshot.events) || resetSnapshot === undefined) throw new Error('Invalid run snapshot');
        const snapshotEvents = snapshot.events;
        const previous = this.followEvents.get(key);
        const prefixMatches = previous !== undefined && previous.length <= snapshotEvents.length
          && previous.every((item, index) => JSON.stringify(item) === JSON.stringify(snapshotEvents[index]));
        if ((snapshot.truncated === true || previous !== undefined) && !prefixMatches) {
          this.showAlert(snapshot.truncated === true
            ? 'Live history is incomplete because the run snapshot was truncated.'
            : 'Live history could not be reconciled after reconnecting.');
          throw new Error('Unrecoverable run snapshot');
        }
        const restoredReview = run.planReview?.requestId.startsWith('restored:') === true ? run.planReview : undefined;
        if (prefixMatches && run.frozen !== true) {
          for (const item of snapshot.events.slice(previous.length)) foldEvent(item);
        } else if (run.frozen === true) {
          const frozenIndex = this.frozenTurns.get(key);
          if (frozenIndex === undefined || run.turns.at(-1)?.index === frozenIndex) {
            mergeFrozenReplay(run, snapshot.events);
          }
        } else {
          const baseline = snapshot.baseline;
          if (baseline !== undefined && (typeof baseline !== 'object' || baseline === null
            || !Array.isArray((baseline as { messages?: unknown }).messages))) throw new Error('Invalid run baseline');
          resetSnapshot(baseline as { messages: unknown[]; metrics?: unknown } | undefined);
          for (const item of snapshot.events) foldEvent(item);
        }
        // A snapshot that already decided or ended the review must not revive the
        // placeholder. One that is still waiting replaces it with the live prompt,
        // which applyAgentEvent just installed. Anything else keeps the restored
        // composer until that prompt arrives.
        const reviewSettled = snapshotEvents.some((item) => {
          if (typeof item !== 'object' || item === null) return false;
          const type = (item as { type?: unknown }).type;
          return type === 'plan.review.decided' || type === 'turn.end' || type === 'turn.interrupted';
        });
        if (reviewSettled) {
          // A resumed turn's snapshot opens with the decision and never repeats
          // the prompt, so any review still on screen — restored or live — is
          // the one that was just answered.
          run.planReview = undefined;
        } else if (run.planReview === undefined && restoredReview !== undefined) {
          run.planReview = restoredReview;
        }
        this.followEvents.set(key, snapshot.events.slice());
      } else {
        foldEvent(event);
        const events = this.followEvents.get(key);
        if (observed && events !== undefined) events.push(event);
      }
      const type = typeof event === 'object' && event !== null ? (event as { type?: unknown }).type : undefined;
      if (type === 'session.title') {
        const title = typeof (event as { title?: unknown }).title === 'string'
          ? (event as { title: string }).title.trim()
          : '';
        if (title !== '') this.patchSessionTitle(key, workspaceId, sessionId, title);
      }
      if (type === 'tool.result') {
        const result = (event as { result?: { name?: unknown } }).result;
        if (typeof result?.name === 'string') {
          if (result.name === 'todo_write' || result.name === 'exit_plan_mode'
            || result.name === 'create_goal' || result.name === 'update_goal'
            || result.name.startsWith('team_')) {
            void this.refreshSessionBrief(workspaceId, sessionId);
          }
          if (['subagent', 'send_message', 'interrupt_agent'].includes(result.name)) {
            void this.refreshSubagentSessions(workspaceId);
          }
          if (result.name === 'write_agent_definition') {
            void this.loadCatalogs();
          }
          if (['write_mode', 'delete_mode', 'set_default_mode'].includes(result.name)) {
            void this.loadModes();
          }
          if (['write_model_role', 'delete_model_role', 'write_model_source', 'delete_model_source'].includes(result.name)) {
            void this.loadCatalogs();
            void this.loadModelSources();
            void this.loadRoleEntries();
            void this.loadModes();
          }
          if (result.name === 'update_permission_default') {
            void this.loadPermissions();
          }
          if (result.name === 'update_archive_settings') {
            void this.loadArchiveSettings();
          }
          if (result.name === 'update_ask_user_timeout') {
            void this.loadAskUserTimeout();
    void this.loadWebSearch();
          }
          if (['write_mcp_server', 'delete_mcp_server'].includes(result.name)) {
            void this.loadMcpServers();
            void this.loadModeOptions();
          }
          if (result.name === 'test_mcp_server') {
            void this.loadMcpServers();
          }
        }
      }
      // Immutable snapshot so React sees a new run object for every event batch.
      // The reading rides along with it, so a step boundary costs one emit.
      const entry = this.state.entries[key];
      const readings = contexts;
      contexts = [];
      if (entry === undefined) return;
      // In arrival order, the last one wins. A payload without a projection (a
      // turn this host does not hold) keeps the breakdown already on screen.
      let reading = entry.contextEstimate;
      for (const frame of readings) reading = carryProjection(reading, frame);
      // Identical numbers keep the object identity, so the ring and its panel do
      // not re-render for a step boundary that changed nothing it shows.
      const moved = readings.length > 0 && JSON.stringify(reading) !== JSON.stringify(entry.contextEstimate);
      if (entry.run === undefined && !moved) return;
      const next: SessionEntry = {
        ...entry,
        ...(entry.run === undefined ? {} : { run: { ...run } }),
        ...(moved ? { contextEstimate: reading } : {}),
      };
      this.state = { ...this.state, entries: { ...this.state.entries, [key]: next } };
      this.emit();
    });
    try {
      const reader = body.getReader();
      try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          parser.push(decoder.decode(part.value, { stream: true }));
        }
        parser.push(decoder.decode());
        parser.finish();
      } finally {
        reader.releaseLock();
      }
      if (run.outcome === undefined) {
        if (!observed) this.followRun(workspaceId, sessionId, run);
        return false;
      }
      const failureVisible = run.turns.at(-1)?.error !== undefined;
      if (run.error !== undefined && !failureVisible) {
        this.showAlert(translator(this.state.locale)(run.error));
      }
    } catch {
      if (!observed && !this.disposed) this.followRun(workspaceId, sessionId, run);
    } finally {
      if (this.disposed || run.outcome === undefined) return false;
      const finished = await this.finishObservedRun(workspaceId, sessionId, key, run);
      if (!finished && !observed && !this.disposed && this.state.entries[key]?.run !== undefined) {
        this.followRun(workspaceId, sessionId, run);
      }
      return finished;
    }
  }

  async stopTurn(): Promise<void> {
    const { workspaceId, sessionId } = this.state;
    if (workspaceId === null || sessionId === null) return;
    const key = sessionKey(workspaceId, sessionId);
    const entry = this.state.entries[key];
    const run = entry?.run;
    const running = entry?.running === true;
    if (entry?.draft === true || (run === undefined && !running)
      || (run !== undefined && (run.stopping === true || run.finishing === true))) return;
    const frozenIndex = run?.turns.at(-1)?.index;
    if (run !== undefined) {
      run.stopping = true;
      run.frozen = true;
      const live = this.liveRuns.get(key);
      if (live !== undefined) {
        live.stopping = true;
        live.frozen = true;
      }
      if (frozenIndex !== undefined) this.frozenTurns.set(key, frozenIndex);
      storageSet(queuePauseStorageKey(workspaceId, sessionId), 'true');
      this.patchEntry(key, { run: { ...run }, queuePaused: true });
    }
    try {
      const response = await this.fetch(sessionApiPath(workspaceId, sessionId, 'interrupt'), jsonOptions('POST', {}));
      if (!response.ok) throw Object.assign(new Error(await responseError(response)), { status: response.status, code: await this.responseCode(response) });
      if (run === undefined) this.scheduleRunningPoll(workspaceId, sessionId);
    } catch (error) {
      const typed = error as Error & { code?: unknown; status?: unknown };
      const message = typed.message;
      const settled = typed.code === 'turn_not_running' || typed.status === 409
        || (typed.status === undefined && typed.code === undefined);
      const currentIndex = this.state.entries[key]?.run?.turns.at(-1)?.index;
      if (frozenIndex !== undefined && currentIndex === frozenIndex && (settled || !(error instanceof Error))) {
        await this.calibrateFrozenTurn(workspaceId, sessionId, key, frozenIndex);
        return;
      }
      if (run !== undefined && currentIndex === frozenIndex) {
        const live = this.liveRuns.get(key);
        if (live !== undefined) live.stopping = false;
        const latest = this.state.entries[key]?.run;
        if (latest !== undefined) this.patchEntry(key, { run: { ...latest, stopping: false } });
      }
      this.showAlert(translator(this.state.locale)('Could not stop turn: {message}', { message }));
    }
  }

  private async responseCode(response: Response): Promise<string> {
    try {
      const body = await response.clone().json() as { code?: unknown };
      return typeof body.code === 'string' ? body.code : '';
    } catch {
      return '';
    }
  }

  /**
   * Replace only the frozen turn with the persisted Core projection.
   * A newer turn is left untouched, and a failed reload cannot remain busy.
   */
  private async calibrateFrozenTurn(workspaceId: string, sessionId: string, key: string, frozenIndex: number): Promise<void> {
    // Reconcile through the normal detail path: silent mode refuses to replace an
    // existing run and would make a typed stop race impossible to verify.
    const loaded = await this.loadDetail(workspaceId, sessionId, true, false);
    const current = this.state.entries[key];
    const latest = current?.run;
    if (!loaded) {
      // Keep the frozen snapshot and make Stop retryable; a failed detail read
      // cannot establish that this turn ended.
      if (latest !== undefined && latest.turns.at(-1)?.index === frozenIndex) {
        this.patchEntry(key, { run: { ...latest, stopping: false } });
      }
      return;
    }
    if (latest !== undefined && latest.turns.at(-1)?.index !== frozenIndex) return;
    if (latest !== undefined && current?.running === true) {
      this.patchEntry(key, { run: { ...latest, stopping: false } });
      return;
    }
    this.liveRuns.delete(key);
    this.frozenTurns.delete(key);
  }

  /** Ask the host to compact older context before the next turn. */
  async compactSession(): Promise<void> {
    const { workspaceId, sessionId } = this.state;
    if (workspaceId === null || sessionId === null) return;
    const entry = this.state.entries[sessionKey(workspaceId, sessionId)];
    if (entry?.draft === true || entry?.running === true || entry?.run !== undefined) return;
    const t = translator(this.state.locale);
    try {
      await this.api(sessionApiPath(workspaceId, sessionId, 'compact'), jsonOptions('POST', {}));
      this.showAlert(t('Older context will be compacted before your next message.'));
    } catch (error) {
      this.showAlert(t('Could not compact context: {message}', { message: (error as Error).message }));
    }
  }

  async resolveApproval(decision: 'allow' | 'deny'): Promise<void> {
    const { workspaceId, sessionId } = this.state;
    if (workspaceId === null || sessionId === null) return;
    const key = sessionKey(workspaceId, sessionId);
    const entry = this.state.entries[key];
    const run = entry?.run;
    const approval = run?.approval;
    if (run === undefined || approval === undefined || approval.pending === true || run.stopping === true || run.finishing === true) return;
    this.patchEntry(key, { run: { ...run, approval: { ...approval, pending: true, error: '' } } });
    try {
      await this.api(sessionApiPath(workspaceId, sessionId, 'approvals'), jsonOptions('POST', {
        requestId: approval.requestId,
        decision,
      }));
      const latest = this.state.entries[key]?.run;
      const live = this.liveRuns.get(key);
      if (live?.approval?.requestId === approval.requestId) live.approval = undefined;
      if (latest?.approval?.requestId === approval.requestId) {
        this.patchEntry(key, { run: { ...latest, approval: undefined } });
      }
    } catch (error) {
      const latest = this.state.entries[key]?.run;
      if (latest?.approval?.requestId === approval.requestId) {
        this.patchEntry(key, {
          run: { ...latest, approval: { ...approval, pending: false, error: translator(this.state.locale)('Could not submit decision: {message}', { message: (error as Error).message }) } },
        });
      }
    }
  }

  async resolvePlanReview(approved: boolean, feedback: string): Promise<void> {
    const { workspaceId, sessionId } = this.state;
    if (workspaceId === null || sessionId === null) return;
    const key = sessionKey(workspaceId, sessionId);
    const entry = this.state.entries[key];
    const run = entry?.run;
    const review = run?.planReview;
    if (run === undefined || review === undefined || review.pending === true || run.stopping === true || run.finishing === true) return;
    const trimmed = feedback.trim().slice(0, 4000);
    this.patchEntry(key, { run: { ...run, planReview: { ...review, pending: true, error: '', feedback: trimmed } } });
    try {
      await this.api(sessionApiPath(workspaceId, sessionId, 'plan-review'), jsonOptions('POST', {
        requestId: review.requestId,
        approved,
        ...(trimmed === '' ? {} : { feedback: trimmed }),
      }));
      const latest = this.state.entries[key]?.run;
      const live = this.liveRuns.get(key);
      if (live?.planReview?.requestId === review.requestId) live.planReview = undefined;
      if (latest?.planReview?.requestId === review.requestId) {
        this.patchEntry(key, { run: { ...latest, planReview: undefined }, running: true });
      }
      // The decision starts a fresh turn when the original one already ended.
      // Follow it so the reply streams here instead of waiting for a reload.
      if (this.observers.has(key) !== true) this.followRun(workspaceId, sessionId);
      if (approved) setTimeout(() => { void this.refreshSessionBrief(workspaceId, sessionId); }, 250);
    } catch (error) {
      const message = (error as Error).message;
      // A replay or another tab can settle this review before this request lands.
      // Reconcile with the host instead of leaving an actionable stale card.
      if (message === 'Plan review is no longer active') {
        await this.loadDetail(workspaceId, sessionId, true);
        const refreshed = this.state.entries[key]?.run;
        if (refreshed?.planReview?.requestId === review.requestId) {
          this.patchEntry(key, { run: { ...refreshed, planReview: undefined } });
        }
        return;
      }
      const latest = this.state.entries[key]?.run;
      if (latest?.planReview?.requestId === review.requestId) {
        this.patchEntry(key, {
          run: { ...latest, planReview: { ...review, pending: false, error: translator(this.state.locale)('Could not submit plan review: {message}', { message }) } },
        });
      }
    }
  }

  async updateGoal(action: 'pause' | 'resume' | 'complete'): Promise<void> {
    const { workspaceId, sessionId } = this.state;
    if (workspaceId === null || sessionId === null) return;
    const key = sessionKey(workspaceId, sessionId);
    const entry = this.state.entries[key];
    if (entry === undefined || entry.goal === null || entry.run !== undefined) return;
    try {
      const body = await this.api<{ goal?: unknown }>(sessionApiPath(workspaceId, sessionId, 'goal'), jsonOptions('POST', { action }));
      this.patchEntry(key, { goal: normalizeGoal(body.goal), goalGrant: false, goalError: '' });
    } catch (error) {
      this.patchEntry(key, {
        goalError: translator(this.state.locale)('Could not update the goal: {message}', { message: (error as Error).message }),
      });
    }
  }

  /**
   * Enable goal mode for the next direct message. A draft keeps the flag
   * locally and applies it while creating the session.
   */
  async grantGoal(): Promise<boolean> {
    const { workspaceId, sessionId } = this.state;
    if (workspaceId === null || sessionId === null) return false;
    const key = sessionKey(workspaceId, sessionId);
    const entry = this.state.entries[key];
    if (entry === undefined || entry.run !== undefined || entry.running === true) return false;
    if (entry.draft === true) {
      this.patchEntry(key, { goalGrant: true, goalError: '' });
      return true;
    }
    try {
      await this.api(sessionApiPath(workspaceId, sessionId, 'goal-grant'), jsonOptions('POST', {}));
      this.patchEntry(key, { goalGrant: true, goalError: '' });
      return true;
    } catch (error) {
      this.patchEntry(key, {
        goalError: translator(this.state.locale)('Could not grant a goal: {message}', { message: (error as Error).message }),
      });
      return false;
    }
  }

  async togglePlan(): Promise<void> {
    const { workspaceId, sessionId } = this.state;
    if (workspaceId === null || sessionId === null) return;
    const key = sessionKey(workspaceId, sessionId);
    const entry = this.state.entries[key];
    if (entry === undefined || !entry.loaded || entry.loading || entry.run !== undefined || entry.planSaving) return;
    const active = !entry.plan.active;
    if (entry.draft === true) {
      this.patchEntry(key, { plan: { active }, planError: '' });
      return;
    }
    this.patchEntry(key, { planSaving: true, planError: '' });
    try {
      const body = await this.api<{ plan?: unknown }>(sessionApiPath(workspaceId, sessionId, 'plan'), jsonOptions('POST', { active }));
      this.patchEntry(key, { plan: normalizePlan(body.plan), planSaving: false });
    } catch (error) {
      this.patchEntry(key, { planSaving: false, planError: translator(this.state.locale)('Could not change plan mode: {message}', { message: (error as Error).message }) });
    }
  }

  async refreshSessionBrief(workspaceId: string, sessionId: string): Promise<void> {
    try {
      const body = await this.api<{ plan?: unknown; todos?: unknown; goal?: unknown; goalGrant?: unknown; plans?: unknown; teamBoard?: unknown }>(
        sessionApiPath(workspaceId, sessionId),
      );
      const key = sessionKey(workspaceId, sessionId);
      const entry = this.state.entries[key];
      if (entry === undefined) return;
      this.patchEntry(key, {
        plan: normalizePlan(body.plan),
        todos: normalizeTodos(body.todos),
        plans: normalizePlans(body.plans),
        teamBoard: normalizeTeamBoard(body.teamBoard),
        goal: normalizeGoal(body.goal),
        goalGrant: body.goalGrant === true,
      });
    } catch {
      // A transient refresh failure leaves the previous brief in place.
    }
  }

  async refreshSubagentSessions(workspaceId: string): Promise<void> {
    if (Date.now() - this.subagentsRefreshedAt < 750) return;
    this.subagentsRefreshedAt = Date.now();
    try {
      await this.loadSessions(workspaceId, false);
    } catch {
      // Keep the existing list.
    }
  }

  async resolveAskUser(action: 'answer' | 'cancel', answers?: readonly { id: string; selected: string[]; custom?: string }[]): Promise<void> {
    const { workspaceId, sessionId } = this.state;
    if (workspaceId === null || sessionId === null) return;
    const key = sessionKey(workspaceId, sessionId);
    const run = this.state.entries[key]?.run;
    const request = run?.askUser;
    if (run === undefined || request === undefined || request.pending === true) return;
    this.patchEntry(key, { run: { ...run, askUser: { ...request, pending: true, error: '' } } });
    try {
      await this.api(sessionApiPath(workspaceId, sessionId, 'ask-user'), jsonOptions('POST', {
        requestId: request.requestId,
        action,
        ...(answers === undefined ? {} : { answers }),
      }));
      const latest = this.state.entries[key]?.run;
      const live = this.liveRuns.get(key);
      if (live?.askUser?.requestId === request.requestId) live.askUser = undefined;
      if (latest?.askUser?.requestId === request.requestId) {
        this.patchEntry(key, { run: { ...latest, askUser: undefined }, running: true });
      }
      if (this.observers.has(key) !== true) this.followRun(workspaceId, sessionId);
    } catch (error) {
      const latest = this.state.entries[key]?.run;
      if (latest?.askUser?.requestId === request.requestId) {
        this.patchEntry(key, {
          run: { ...latest, askUser: { ...request, pending: false, error: translator(this.state.locale)('Could not submit answer: {message}', { message: (error as Error).message }) } },
        });
      }
    }
  }

  async loadArchiveSettings(): Promise<void> {
    try {
      const body = await this.api<{ settings?: unknown }>('/api/settings/archive');
      this.patch({ archiveSettings: validateArchiveSettings(body.settings) });
    } catch {
      // The card shows the off-by-default fallback until settings load.
    }
  }

  async saveArchiveSettings(enabled: boolean, retentionMs: number): Promise<void> {
    if (this.state.archiveSettingsSaving) return;
    this.patch({ archiveSettingsSaving: true });
    try {
      const body = await this.api<{ settings?: unknown }>(
        '/api/settings/archive',
        jsonOptions('PUT', { enabled, retentionMs }),
      );
      this.patch({ archiveSettingsSaving: false, archiveSettings: validateArchiveSettings(body.settings) });
    } catch (error) {
      this.patch({ archiveSettingsSaving: false });
      this.showAlert(translator(this.state.locale)('Could not save archive settings: {message}', { message: (error as Error).message }));
    }
  }

  /**
   * Delete archived sessions by the ids the caller just listed.
   *
   * Sending the ids, rather than "delete everything archived", keeps a session
   * that was filed away while the request was in flight. The host skips any id
   * that is no longer archived, so a restore wins over a stale delete.
   * @returns the sessions the host actually removed.
   */
  async deleteArchivedSessions(sessions: readonly { workspaceId: string; id: string }[]): Promise<{ workspaceId: string; id: string }[]> {
    if (sessions.length === 0) return [];
    const body = await this.api<{ deleted?: unknown; sessions?: unknown }>(
      '/api/sessions/archived/delete',
      jsonOptions('POST', { sessions: sessions.map((session) => ({ workspaceId: session.workspaceId, id: session.id })) }),
    );
    if (!Array.isArray(body.sessions)) throw new Error(translator(this.state.locale)('The server did not return a session list.'));
    const removed = body.sessions
      .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
      .filter((item) => typeof item.workspaceId === 'string' && typeof item.id === 'string')
      .map((item) => ({ workspaceId: item.workspaceId as string, id: item.id as string }));
    let changed = false;
    for (const session of removed) {
      const key = sessionKey(session.workspaceId, session.id);
      const wasSelected = this.state.workspaceId === session.workspaceId && this.state.sessionId === session.id;
      const wasRemembered = this.state.selectedByWorkspace[session.workspaceId] === session.id;
      if (this.state.entries[key] === undefined && !wasRemembered && !wasSelected) continue;
      const entries = { ...this.state.entries };
      delete entries[key];
      const selected = { ...this.state.selectedByWorkspace };
      if (wasRemembered) delete selected[session.workspaceId];
      this.state = {
        ...this.state,
        entries,
        selectedByWorkspace: selected,
        ...(wasSelected ? { sessionId: null } : {}),
      };
      changed = true;
    }
    if (changed) {
      this.persistSelection();
      this.emit();
    }
    return removed;
  }

  async loadWebSearch(): Promise<void> {
    try {
      const body = await this.api<{ settings?: unknown }>('/api/settings/web-search');
      this.applyWebSearch(body.settings);
    } catch {
      // The card stays empty until settings load.
    }
  }

  async saveWebSearch(input: { apiKey?: string; clearApiKey?: boolean; apiKeyEnv?: string; clearApiKeyEnv?: boolean; maxResults?: number }): Promise<void> {
    if (this.state.webSearchSaving) return;
    this.patch({ webSearchSaving: true });
    try {
      const body = await this.api<{ settings?: unknown }>('/api/settings/web-search', jsonOptions('PUT', input));
      const settings = body.settings;
      if (typeof settings === 'object' && settings !== null && !Array.isArray(settings)) {
        const value = settings as { apiKeyConfigured?: unknown; apiKeyEnv?: unknown; maxResults?: unknown; requiresRepair?: unknown };
        this.patch({
          webSearchSaving: false,
          webSearch: {
            apiKeyConfigured: value.apiKeyConfigured === true,
            ...(typeof value.apiKeyEnv === 'string' ? { apiKeyEnv: value.apiKeyEnv } : {}),
            maxResults: typeof value.maxResults === 'number' ? value.maxResults : 5,
            requiresRepair: value.requiresRepair === true,
          },
        });
      } else {
        this.patch({ webSearchSaving: false });
      }
    } catch (error) {
      this.patch({ webSearchSaving: false });
      this.showAlert(translator(this.state.locale)('Could not save web search settings: {message}', { message: (error as Error).message }));
    }
  }

  async loadAskUserTimeout(): Promise<void> {
    try {
      const body = await this.api<{ settings?: unknown }>('/api/settings/ask-user');
      this.applyAskUser(body.settings);
    } catch {
      // The card falls back to the five-minute default until settings load.
    }
  }

  async saveAskUserTimeout(timeoutSec: number): Promise<void> {
    if (this.state.askUserTimeoutSaving) return;
    this.patch({ askUserTimeoutSaving: true });
    try {
      const body = await this.api<{ settings?: { timeoutSec?: unknown; requiresSelection?: unknown } }>(
        '/api/settings/ask-user',
        jsonOptions('PUT', { timeoutSec }),
      );
      const saved = body.settings?.timeoutSec;
      this.patch({
        askUserTimeoutSaving: false,
        askUserTimeout: {
          timeoutSec: typeof saved === 'number' ? saved : timeoutSec,
          requiresSelection: false,
        },
      });
    } catch (error) {
      this.patch({ askUserTimeoutSaving: false });
      this.showAlert(translator(this.state.locale)('Could not save question timeout: {message}', { message: (error as Error).message }));
    }
  }

  async loadPermissions(): Promise<void> {
    if (this.state.permissionsSaving) return;
    const request = ++this.permissionRequest;
    this.patch({ permissionsLoading: true, permissionsError: '' });
    try {
      const body = await this.api<{ settings?: unknown }>('/api/settings/permissions');
      if (request !== this.permissionRequest) return;
      this.applyPermissionSettings(body.settings);
    } catch (error) {
      if (request !== this.permissionRequest) return;
      const message = (error as Error).message;
      this.patch({ permissionsLoading: false, permissionsError: message });
    }
  }

  async saveDefaultPermission(preset: PermissionPreset): Promise<void> {
    if (!isPermissionPreset(preset) || this.state.permissionsLoading || this.state.permissionsSaving
      || this.state.permissions === null || this.state.permissionsError !== '') return;
    this.permissionRequest += 1;
    this.patch({ permissionsSaving: true });
    try {
      const body = await this.api<{ settings?: unknown }>('/api/settings/permissions', jsonOptions('PUT', { defaultPreset: preset }));
      this.patch({ permissions: validatePermissionSettings(body.settings), permissionsSaving: false });
      this.showAlert('');
    } catch (error) {
      this.patch({ permissionsSaving: false, permissionsError: (error as Error).message });
      this.showAlert(translator(this.state.locale)('Could not save permissions: {message}', { message: (error as Error).message }));
    }
  }

  async saveSessionPermission(preset: PermissionPreset): Promise<void> {
    const { workspaceId, sessionId } = this.state;
    if (workspaceId === null || sessionId === null || !isPermissionPreset(preset)) return;
    const key = sessionKey(workspaceId, sessionId);
    const entry = this.state.entries[key];
    // A running turn keeps the permission snapshot it started with; the new
    // preset is persisted now and takes effect from the next turn.
    if (entry === undefined || !entry.loaded || entry.loading || entry.permissionSaving) return;
    if (entry.draft === true) {
      this.patchEntry(key, { permission: preset, permissionError: '' });
      return;
    }
    this.patchEntry(key, { permissionSaving: true, permissionError: '' });
    try {
      const body = await this.api<{ permission?: { preset?: unknown } }>(
        sessionApiPath(workspaceId, sessionId, 'permission'),
        jsonOptions('POST', { preset }),
      );
      if (!isPermissionPreset(body.permission?.preset)) throw new Error(translator(this.state.locale)('Invalid session permission response.'));
      this.patchEntry(key, { permission: body.permission.preset, permissionSaving: false });
    } catch (error) {
      this.patchEntry(key, { permissionSaving: false, permissionError: translator(this.state.locale)('Could not change permission: {message}', { message: (error as Error).message }) });
    }
  }

  async loadCatalogs(): Promise<void> {
    this.patch({ modelsLoading: true, agentsLoading: true, rolesLoading: true, modelsError: '', agentsError: '', rolesError: '' });
    const [modelsResult, agentsResult, rolesResult] = await Promise.allSettled([
      this.api<{ models?: unknown[] }>('/api/models'),
      this.api<{ agents?: unknown[] }>('/api/agents'),
      this.api<{ roles?: unknown[] }>('/api/roles'),
    ]);
    this.applyCatalogs(
      modelsResult.status === 'fulfilled' ? modelsResult.value : modelsResult.reason,
      agentsResult.status === 'fulfilled' ? agentsResult.value : agentsResult.reason,
      rolesResult.status === 'fulfilled' ? rolesResult.value : rolesResult.reason,
      { modelsFailed: modelsResult.status === 'rejected', agentsFailed: agentsResult.status === 'rejected', rolesFailed: rolesResult.status === 'rejected' },
    );
  }

  private applyPermissionSettings(settings: unknown): void {
    this.patch({ permissions: validatePermissionSettings(settings), permissionsLoading: false, permissionsError: '' });
  }

  private applyAskUser(settings: unknown): void {
    const value = typeof settings === 'object' && settings !== null ? settings as { timeoutSec?: unknown; requiresSelection?: unknown } : {};
    if (typeof value.timeoutSec !== 'number') return;
    this.patch({ askUserTimeout: { timeoutSec: value.timeoutSec, requiresSelection: value.requiresSelection === true } });
  }

  private applyWebSearch(settings: unknown): void {
    if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) return;
    const value = settings as { apiKeyConfigured?: unknown; apiKeyEnv?: unknown; maxResults?: unknown; requiresRepair?: unknown };
    this.patch({
      webSearch: {
        apiKeyConfigured: value.apiKeyConfigured === true,
        ...(typeof value.apiKeyEnv === 'string' ? { apiKeyEnv: value.apiKeyEnv } : {}),
        maxResults: typeof value.maxResults === 'number' ? value.maxResults : 5,
        requiresRepair: value.requiresRepair === true,
      },
    });
  }

  private applyRoleEntries(body: unknown): void {
    const roles = typeof body === 'object' && body !== null && Array.isArray((body as { roles?: unknown }).roles)
      ? (body as { roles: unknown[] }).roles
      : [];
    this.patch({ roleEntries: roles.map(validateRoleEntry), rolesError: '' });
  }

  private applyModelSources(body: unknown): void {
    const list = validateModelSourceList(body);
    this.patch({ modelSources: list.sources, modelSourceList: list, modelSourcesLoading: false, modelSourcesError: '' });
  }

  private applyMcpServers(body: unknown): void {
    const list = validateMcpServerList(body);
    this.patch({ mcpServers: list.servers, mcpTransports: list.transports, mcpServersLoading: false, mcpServersError: '' });
  }

  /** Fold one catalog response, or the rejection from fetching it, into state. */
  private applyCatalogs(
    modelsBody: unknown,
    agentsBody: unknown,
    rolesBody: unknown,
    failed: { modelsFailed: boolean; agentsFailed: boolean; rolesFailed: boolean } = { modelsFailed: false, agentsFailed: false, rolesFailed: false },
  ): void {
    const modelsValue = catalogList(modelsBody, 'models');
    const agentsValue = catalogList(agentsBody, 'agents');
    const rolesValue = catalogList(rolesBody, 'roles');
    let models: ModelSummary[] = [];
    let modelsError = '';
    if (!failed.modelsFailed && modelsValue !== undefined) {
      try {
        models = modelsValue.map(validateModelSummary);
      } catch (error) {
        modelsError = (error as Error).message;
      }
    } else {
      modelsError = failed.modelsFailed && modelsBody instanceof Error ? modelsBody.message : 'The server did not return a model catalog.';
    }
    let agents: AgentSummary[] = [];
    let agentsError = '';
    if (!failed.agentsFailed && agentsValue !== undefined) {
      try {
        agents = agentsValue.map((agent) => {
          const parsed = validateAgent(agent);
          if (parsed === null) throw new Error('Invalid agent catalog response.');
          return parsed;
        });
      } catch (error) {
        agentsError = (error as Error).message;
      }
    } else {
      agentsError = failed.agentsFailed && agentsBody instanceof Error ? agentsBody.message : 'The server did not return an agent catalog.';
    }
    let roles: RoleSummary[] = [];
    let rolesError = '';
    if (!failed.rolesFailed && rolesValue !== undefined) {
      try {
        roles = rolesValue.map(validateRole);
      } catch (error) {
        rolesError = (error as Error).message;
      }
    } else {
      rolesError = failed.rolesFailed && rolesBody instanceof Error ? rolesBody.message : 'The server did not return a role catalog.';
    }
    const selectable = agents.filter((agent) => agent.valid && agent.usage !== 'subagent');
    const defaultAgent = selectable.some((agent) => agent.id === this.state.defaultAgent)
      ? this.state.defaultAgent
      : 'default';
    const creationAgent = selectable.some((agent) => agent.id === this.state.creationAgent)
      ? this.state.creationAgent
      : defaultAgent;
    const bindingAvailable = (binding: ModelBinding): boolean => {
      if (binding.kind === 'agent') return true;
      if (binding.kind === 'role') return roles.some((role) => role.id === binding.role);
      return models.some((model) => model.provider === binding.provider && model.model === binding.model);
    };
    const defaultBinding = bindingAvailable(this.state.defaultBinding)
      ? this.state.defaultBinding
      : { version: 2 as const, kind: 'agent' as const };
    const creationBinding = bindingAvailable(this.state.creationBinding)
      ? this.state.creationBinding
      : defaultBinding;
    if (defaultAgent !== this.state.defaultAgent) storageSet('omniagent.defaultAgent', defaultAgent);
    if (defaultBinding !== this.state.defaultBinding) storageSet('omniagent.defaultBinding', JSON.stringify(defaultBinding));
    this.patch({
      models, modelsLoading: false, modelsError,
      agents, agentsLoading: false, agentsError,
      roles, rolesLoading: false, rolesError,
      defaultAgent, defaultBinding, creationAgent, creationBinding,
    });
    // Catalogs may arrive after a draft was opened; keep its model seat current.
    const drafts = Object.entries(this.state.entries).filter(([, entry]) => entry.draft === true);
    if (drafts.length > 0) {
      const entries = { ...this.state.entries };
      for (const [key, entry] of drafts) {
        const mode = entry.mode;
        if (mode === null) continue;
        entries[key] = {
          ...entry,
          agent: agents.find((item) => item.id === mode.agent) ?? null,
          resolvedModel: resolveBindingModel(entry.binding ?? mode.model, mode.agent, agents, roles, models),
        };
      }
      this.state = { ...this.state, entries };
      this.emit();
    }
  }

  setCreationAgent(agent: string): void {
    this.patch({ creationAgent: agent });
  }

  setCreationBinding(binding: ModelBinding): void {
    this.patch({ creationBinding: binding });
  }

  async saveSessionAgent(value: string): Promise<void> {
    const { workspaceId, sessionId } = this.state;
    if (workspaceId === null || sessionId === null) {
      if (value !== '') this.setCreationAgent(value);
      return;
    }
    const key = sessionKey(workspaceId, sessionId);
    const entry = this.state.entries[key];
    if (entry === undefined || entry.draft === true || entry.loading || entry.permissionSaving || entry.agentSaving || entry.modelSaving || entry.run !== undefined) return;
    if (entry.agent?.id === value) return;
    if (!this.state.agents.some((agent) => agent.id === value && agent.valid && agent.usage !== 'subagent')) return;
    this.patchEntry(key, { agentSaving: true, agentError: '' });
    try {
      const body = await this.api<{ agent?: unknown }>(sessionApiPath(workspaceId, sessionId, 'agent'), jsonOptions('POST', { agent: value }));
      const agent = validateAgent(body.agent);
      if (agent === null || agent.id !== value) throw new Error('The server returned a different agent selection.');
      this.patchEntry(key, {
        agent,
        agentWarnings: agent.warnings.slice(),
        agentSaving: false,
      });
      await this.loadDetail(workspaceId, sessionId, true);
    } catch (error) {
      this.patchEntry(key, { agentSaving: false, agentError: translator(this.state.locale)('Could not change agent: {message}', { message: (error as Error).message }) });
    }
  }

  /**
   * Persist a model switch. Allowed while a turn is running — a failing or
   * stalled model is the main reason to switch — because the server records the
   * binding and the running turn keeps the runtime it started with.
   */
  async saveSessionModel(binding: ModelBinding): Promise<void> {
    const { workspaceId, sessionId } = this.state;
    if (workspaceId === null || sessionId === null) {
      this.setCreationBinding(binding);
      return;
    }
    const key = sessionKey(workspaceId, sessionId);
    const entry = this.state.entries[key];
    if (entry === undefined) return;
    if (entry.draft === true) {
      if (JSON.stringify(entry.binding) === JSON.stringify(binding)) return;
      const mode = entry.mode;
      this.patchEntry(key, {
        binding,
        resolvedModel: resolveBindingModel(
          binding,
          mode?.agent,
          this.state.agents,
          this.state.roles,
          this.state.models,
        ),
        modelError: '',
      });
      return;
    }
    if (entry.loading || entry.permissionSaving || entry.agentSaving || entry.modelSaving) return;
    if (JSON.stringify(entry.binding) === JSON.stringify(binding)) return;
    this.patchEntry(key, { modelSaving: true, modelError: '' });
    try {
      const body = await this.api<{ model?: unknown; resolvedModel?: unknown; context?: unknown }>(
        sessionApiPath(workspaceId, sessionId, 'model'),
        jsonOptions('POST', binding),
      );
      const selected = validateBinding(body.model);
      if (JSON.stringify(selected) !== JSON.stringify(binding)) throw new Error('The server returned a different model binding.');
      // The switch answers with the new window, so the meter's denominator
      // follows the model instead of waiting for the next turn.
      const reading = parseContextEstimate(body.context);
      const resolvedModel = validateResolvedModel(body.resolvedModel)
        ?? resolveBindingModel(binding, entry.mode?.agent, this.state.agents, this.state.roles, this.state.models);
      const previousModel = entry.resolvedModel
        ?? (entry.binding === null ? null : resolveBindingModel(entry.binding, entry.mode?.agent, this.state.agents, this.state.roles, this.state.models));
      const modelLabel = (model: ResolvedModel | null): string => model?.name ?? (model === null ? '' : `${model.provider}/${model.model}`);
      const previousLabel = modelLabel(previousModel);
      const nextLabel = modelLabel(resolvedModel);
      const notices = readModelNotices(workspaceId, sessionId);
      let switchNotice: NoticeItem | undefined;
      let run = this.liveRuns.get(key) ?? entry.run;
      if (previousModel !== null && resolvedModel !== null
        && (previousModel.provider !== resolvedModel.provider || previousModel.model !== resolvedModel.model)) {
        const activeTranscript = run?.transcript ?? entry.transcript;
        const maxTurn = Math.max(-1,
          ...activeTranscript.filter((item) => !item.id.startsWith('model-switch:')).map((item) => item.turn),
          ...entry.turns.map((turn) => turn.index),
          ...(run?.turns.map((turn) => turn.index) ?? []),
        );
        const notice: NoticeItem = {
          kind: 'notice',
          id: `model-switch:${Date.now()}:${notices.length}:${resolvedModel.provider}/${resolvedModel.model}`,
          turn: maxTurn + 1,
          tone: 'info',
          text: translator(this.state.locale)('Model switched: {from} → {to}', { from: previousLabel, to: nextLabel }),
        };
        switchNotice = notice;
        notices.push(notice);
        writeModelNotices(workspaceId, sessionId, notices);
        if (run !== undefined) {
          run.transcript.push(notice);
          this.liveRuns.set(key, run);
        }
      }
      this.patchEntry(key, {
        binding: selected,
        resolvedModel,
        ...(run === undefined && switchNotice === undefined ? {} : {
          ...(run === undefined ? { transcript: [...entry.transcript, switchNotice!] } : { run }),
        }),
        ...(reading === undefined ? {} : { contextEstimate: carryProjection(entry.contextEstimate, reading) }),
        modelSaving: false,
      });
    } catch (error) {
      this.patchEntry(key, { modelSaving: false, modelError: translator(this.state.locale)('Could not change model: {message}', { message: (error as Error).message }) });
    }
  }

  async exportSession(format: 'markdown' | 'json'): Promise<void> {
    const { workspaceId, sessionId } = this.state;
    if (workspaceId === null || sessionId === null) return;
    if (this.state.entries[sessionKey(workspaceId, sessionId)]?.draft === true) return;
    try {
      const response = await this.fetch(`${sessionApiPath(workspaceId, sessionId, 'export')}?format=${format}`);
      if (!response.ok) throw new Error(await responseError(response));
      if (format === 'markdown') {
        const text = await response.text();
        if (navigator.clipboard?.writeText === undefined) throw new Error(translator(this.state.locale)('Clipboard access is unavailable.'));
        await navigator.clipboard.writeText(text);
      } else {
        const blob = await response.blob();
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = 'omniagent-session-transcript.json';
        link.click();
        URL.revokeObjectURL(url);
      }
    } catch (error) {
      this.showAlert(translator(this.state.locale)('Could not export session: {message}', { message: (error as Error).message }));
    }
  }

  /**
   * Copies a session id to the clipboard. Resolves false when the engine
   * refuses the write (no clipboard API, or a rejected permission prompt), and
   * reports that through the shared alert strip so every entry point — the
   * sidebar row menu and the header export menu — fails the same way.
   */
  async copySessionId(sessionId: string): Promise<boolean> {
    const clipboard = navigator.clipboard;
    if (clipboard?.writeText === undefined) {
      this.showAlert(translator(this.state.locale)('Clipboard access is unavailable.'));
      return false;
    }
    try {
      await clipboard.writeText(sessionId);
      return true;
    } catch {
      this.showAlert(translator(this.state.locale)('Clipboard access is unavailable.'));
      return false;
    }
  }

  async addWorkspace(path: string, name: string): Promise<boolean> {
    try {
      const body = await this.api<{ workspace?: Workspace }>('/api/workspaces', jsonOptions('POST', {
        path,
        ...(name === '' ? {} : { name }),
      }));
      if (typeof body.workspace?.id !== 'string') throw new Error(translator(this.state.locale)('The server did not return a workspace.'));
      await this.loadWorkspaces(body.workspace.id);
      return true;
    } catch (error) {
      this.showAlert(translator(this.state.locale)('Could not add workspace: {message}', { message: (error as Error).message }));
      return false;
    }
  }

  async removeWorkspace(workspaceId: string): Promise<boolean> {
    try {
      await this.api(`/api/workspaces/${encodeURIComponent(workspaceId)}`, { method: 'DELETE' });
      const selected = { ...this.state.selectedByWorkspace };
      delete selected[workspaceId];
      const entries = { ...this.state.entries };
      for (const key of Object.keys(entries)) {
        try {
          if ((JSON.parse(key) as [string])[0] === workspaceId) delete entries[key];
        } catch {
          // Ignore malformed keys.
        }
      }
      const sessionsByWorkspace = { ...this.state.sessionsByWorkspace };
      delete sessionsByWorkspace[workspaceId];
      this.sessionRequests.set(workspaceId, (this.sessionRequests.get(workspaceId) ?? 0) + 1);
      this.statusObservers.get(workspaceId)?.abort();
      this.statusObservers.delete(workspaceId);
      this.statusAttempts.delete(workspaceId);
      for (const maps of [this.statusReconnects, this.statusReloads]) {
        const timer = maps.get(workspaceId);
        if (timer !== undefined) clearTimeout(timer);
        maps.delete(workspaceId);
      }
      for (const key of this.reconciledTurns.keys()) {
        if (workspaceOfKey(key) === workspaceId) this.reconciledTurns.delete(key);
      }
      const statusBySession = { ...this.state.statusBySession };
      for (const key of Object.keys(statusBySession)) {
        if (workspaceOfKey(key) === workspaceId) delete statusBySession[key];
      }
      this.state = { ...this.state, selectedByWorkspace: selected, entries, sessionsByWorkspace, statusBySession };
      if (this.state.workspaceId === workspaceId) {
        this.state = { ...this.state, workspaceId: null, sessionId: null, sessions: [], sessionsLoading: false, sessionError: '' };
      }
      this.persistSelection();
      this.emit();
      await this.loadWorkspaces();
      return true;
    } catch (error) {
      this.showAlert(translator(this.state.locale)('Could not remove workspace: {message}', { message: (error as Error).message }));
      return false;
    }
  }
}

export let store = new AppStore();

export function resetStore(): void {
  store.dispose();
  store = new AppStore(false);
}

export function useApp(): AppState {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

/**
 * Shallow equality for selector results shaped as small object literals.
 *
 * Selectors allocate a fresh object per call; without this a chrome component
 * would treat every store emit as a change and re-render on each streamed
 * token even though nothing it reads moved.
 */
export function shallowEqual<T extends object>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true;
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const aKeys = Object.keys(aRecord);
  if (aKeys.length !== Object.keys(bRecord).length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(bRecord, key) || !Object.is(aRecord[key], bRecord[key])) return false;
  }
  return true;
}

/**
 * Subscribe to a slice of the app state instead of the whole snapshot.
 *
 * The store replaces its snapshot object on every emit, so `useApp()` re-renders
 * its consumer for every event — including each streamed token. A selector that
 * returns a stable value (a primitive, or the same object reference) keeps that
 * consumer out of the streaming path. The cache is keyed on the snapshot
 * identity because the store never mutates a published snapshot.
 *
 * @param selector - reads the slice. Must be pure.
 * @param isEqual - compares consecutive results; defaults to `Object.is`.
 */
export function useAppSelector<T>(
  selector: (state: AppState) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  const cache = useRef<{ state: AppState; value: T } | null>(null);
  const getSelection = (): T => {
    const state = store.getSnapshot();
    const previous = cache.current;
    if (previous !== null && previous.state === state) return previous.value;
    const value = selector(state);
    if (previous !== null && isEqual(previous.value, value)) {
      cache.current = { state, value: previous.value };
      return previous.value;
    }
    cache.current = { state, value };
    return value;
  };
  return useSyncExternalStore(store.subscribe, getSelection, getSelection);
}

/** {@link useAppSelector} scoped to the selected session's entry. */
export function useSessionEntrySelector<T>(
  selector: (entry: SessionEntry) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T | null {
  return useAppSelector<T | null>((state) => {
    if (state.workspaceId === null || state.sessionId === null) return null;
    const entry = state.entries[sessionKey(state.workspaceId, state.sessionId)];
    return entry === undefined ? null : selector(entry);
  }, (a, b) => (a === null || b === null ? a === b : isEqual(a, b)));
}

export function useSessionEntry(): SessionEntry | null {
  return useSessionEntrySelector((entry) => entry);
}

export function useT(): Translate {
  const app = useApp();
  return translator(app.locale);
}

export { permissionPresets };
