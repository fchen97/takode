import { serverWorkAdmission } from "./server-work-admission.js";
import { buildScribeInstructions } from "./scribe-brief.js";
import { terminateKnownProcess } from "./cli-launcher-termination.js";
import { recordCodexProcessTermination } from "./codex-close-diagnostics.js";
import { randomUUID, createHash } from "node:crypto";
import { mkdir, access, writeFile } from "node:fs/promises";

import type { Subprocess } from "bun";
import type { SessionStore } from "./session-store.js";
import type {
  BackendType,
  CodexLeaderRecycleEvent,
  CodexLeaderRecycleTokenSnapshot,
  CodexLeaderRecycleTrigger,
} from "./session-types.js";
import { assertNever, normalizePersistedBackendType } from "./session-types.js";
import type { ClaudeSdkAdapter } from "./claude-sdk-adapter.js";
import { catalogClaudeModelId } from "./claude-model-catalog.js";
import type { RecorderManager } from "./recorder.js";
import { CodexAdapter } from "./codex-adapter.js";
import { containerManager } from "./container-manager.js";
import {
  buildCompanionInstructions,
  getClaudeSdkDebugLogPath,
  getOrchestratorGuardrails as renderOrchestratorGuardrails,
} from "./cli-launcher-instructions.js";
import { MissingCodexBinaryError, prepareCodexSpawn } from "./cli-launcher-codex.js";
import { machineSettingsFor } from "./remote-host/machine-settings.js";
import { scribeContextLimitFor } from "./settings-manager.js";
import { onMachine } from "./remote-host/host-operations.js";
import { ensureQuestJourneyPhaseDataForCwd } from "./quest-journey-phases.js";
import type { HostLinkManager, RemoteProcess, RemoteSpawnOptions } from "./remote-host/host-link-manager.js";
import { LOCAL_HOST_ID, processHostOf, type HostRegistry } from "./remote-host/host-registry.js";
import { machineSectionForHost } from "./remote-host/machines.js";
import { withUserCodexDeveloperInstructions } from "./codex-user-config-carryover.js";
import { deliverMcpOAuthCallbackOnMachine } from "./mcp-oauth-callback.js";
import { userContentService } from "./user-content-service.js";
import { remoteSubprocess } from "./remote-host/remote-subprocess.js";
import { claudeNodeSpawner, HostTakeovers, liveTakeover } from "./cli-launcher-host-takeover.js";
import { StoppedBackgroundTasks } from "./stopped-background-tasks.js";

/** Codex launch preparation on a host can seed a Codex home and caches. */
const REMOTE_CODEX_PREPARE_TIMEOUT_MS = 120_000;
/**
 * How long creating a Claude session on a remote host waits for the host to
 * start its process. A host that drops off or stops taking commands would
 * otherwise hold the request, and the agent CLI waiting on it, without end;
 * after this the session is returned still starting, and starts when the host
 * takes the command.
 */
export const REMOTE_CLAUDE_START_WAIT_MS = 30_000;
import { isRecoverableCodexInitError } from "./codex-adapter-utils.js";
import { type CodexTokenRefreshNoiseState } from "./cli-stream-log-classifier.js";
import { formatStreamTailForError, pipeLauncherStream } from "./cli-launcher-streams.js";
import { sessionTag } from "./session-tag.js";
import type { HerdChangeEvent, HerdSessionsResponse } from "../shared/herd-types.js";
import { getSessionAuthDir, getSessionAuthPath } from "../shared/session-auth.js";
import type { SdkSessionInfo } from "./session-info.js";
import { launchAntigravity, withUserInstructions } from "./cli-launcher-antigravity.js";
import { recordAntigravityInstructions } from "./instruction-change-notice.js";
import type { AntigravityAdapter } from "./antigravity-adapter.js";
import type { SdkAdapterBackend } from "./bridge/claude-sdk-adapter-lifecycle-controller.js";
import { mergeSessionRecoveryFacts, type SessionRecoveryFacts } from "./session-recovery-notice.js";
import { COMPANION_MEMORY_SPACE_SLUG_ENV, normalizeMemorySessionSpaceSlug } from "./memory-session-space.js";
import type { LaunchOptions, WorktreeSessionUpdate } from "./cli-launcher-options.js";
import { CLAUDE_1M_CONTEXT_BETA, CLAUDE_1M_CONTEXT_TOKENS } from "../shared/session-defaults.js";
import { ensureModelAuthority, resolveLaunchModelSelection } from "./cli-launcher-model-authority.js";
import { captureProcessSnapshot, sanitizeSpawnArgsForLog } from "./cli-launcher-process-diagnostics.js";
import type { ModelProvenanceMigration } from "./model-identity-contract.js";
import { normalizeCodexLeaderCompactionMode } from "../shared/codex-leader-compaction-mode.js";
import { normalizeCodexMultiAgentVersion } from "../shared/codex-multi-agent-version.js";
import { applySessionLaunchConfigPatch, type SessionLaunchConfigPatch } from "./session-launch-config.js";
import { isActivePublicOrchestratorCreator } from "./codex-worker-create-role.js";
import { applyCodexSessionIdentity, appendUniqueCliSessionId } from "./codex-launcher-session-state.js";
import type { CodexInstructionSnapshot } from "./codex-adapter-types.js";
import { composePrivateDefaultInstructions } from "./private-instructions.js";

export { stripInternalLauncherSessionState, type SdkSessionInfo } from "./session-info.js";
export type { LaunchOptions } from "./cli-launcher-options.js";

/** Check if a file exists (async equivalent of existsSync). */
async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Manages backend processes (Claude Code via the Agent SDK, or Codex via
 * app-server stdio).
 */
const knownSessionNums = new Map<string, number>();

export function getKnownSessionNum(sessionId: string): number | undefined {
  return knownSessionNums.get(sessionId);
}

/** The adapter in a session's SDK slot: Claude, or Antigravity (see `usesSdkAdapter`). */
type SdkSlotAdapter = ClaudeSdkAdapter | AntigravityAdapter;

type LauncherSettingsSnapshot = {
  codexLeaderCompactionMode?: string;
  sessionDefaults?: { codex?: { model?: string } };
};

/** The hosts whose nodes run session processes. */
interface RemoteHosts {
  registry: HostRegistry;
  links: HostLinkManager;
  /** Whether new processes of sessions without a host start under this machine's own node (see `LocalNode`). */
  useLocalNode?: () => boolean;
}

export class CliLauncher {
  private sessions = new Map<string, SdkSessionInfo>();
  private processes = new Map<string, Subprocess>();
  /** Runtime-only env vars per session (kept out of persisted launcher state). */
  private sessionEnvs = new Map<string, Record<string, string>>();
  /** Current SDK-slot adapter (Claude or Antigravity) per session, so a replaced adapter cannot change lifecycle state. */
  private claudeSdkAdapters = new Map<string, SdkSlotAdapter>();
  private codexTokenRefreshNoiseBySession = new Map<string, CodexTokenRefreshNoiseState>();
  private port: number;
  private serverId: string;
  private serverSlug: string;
  private memorySessionSpaceSlug: string;
  private store: SessionStore | null = null;
  private recorder: RecorderManager | null = null;
  private onCodexAdapter: ((sessionId: string, adapter: CodexAdapter) => void) | null = null;
  private onClaudeSdkAdapter:
    | ((sessionId: string, adapter: SdkSlotAdapter, backend: SdkAdapterBackend) => void)
    | null = null;
  private onBeforeRelaunch: ((sessionId: string, backendType: BackendType) => void) | null = null;
  private onModelProvenanceMigration: ((sessionId: string, migration: ModelProvenanceMigration) => void) | null = null;
  private exitHandlers: ((sessionId: string, exitCode: number | null) => void)[] = [];
  /** Why each session's latest launch failed, so a failed relaunch can say. */
  private launchFailures = new Map<string, string>();
  private settingsGetter: (() => LauncherSettingsSnapshot) | null = null;
  /** Callback to resolve env profile variables by slug (set by server bootstrap). */
  private envResolver: ((slug: string) => Promise<Record<string, string> | null>) | null = null;

  /**
   * Makes sure a session's working directory exists on its machine before it
   * launches, recreating a vanished worktree; returns why it could not (set by
   * server bootstrap).
   */
  restoreCheckout: ((sessionId: string, info: SdkSessionInfo) => Promise<string | undefined>) | null = null;

  /**
   * Called when a Claude session's saved conversation no longer exists on its
   * machine. The session has been switched to a fresh conversation and the loss
   * noted for its agent; the callback relaunches it (set by server bootstrap).
   */
  onConversationLost: ((sessionId: string) => void) | null = null;

  /** Callback for herd relationship changes (set by server bootstrap). */
  onHerdChange: ((event: HerdChangeEvent) => void) | null = null;

  /** Registered remote hosts and their links (see `setRemoteHosts`); sessions with a `hostId` run there. */
  remoteHosts: RemoteHosts | null = null;
  /** Host processes the previous coordinator left running, and taken-over ones with outdated instructions. */
  readonly hostTakeovers = new HostTakeovers({
    links: () => this.remoteHosts?.links,
    session: (sessionId) => this.sessions.get(sessionId),
    persist: () => this.persistState(),
    relaunch: (sessionId) => void this.relaunch(sessionId),
    runsCurrentInstructions: (info) => this.runsCurrentInstructions(info),
  });
  /** Tells Claude sessions which background tasks (sub-agents, commands) stopped with their process. */
  readonly stoppedBackgroundTasks = new StoppedBackgroundTasks({
    session: (sessionId) => this.sessions.get(sessionId),
    persist: () => this.persistState(),
    deliver: (sessionId, notice) => this.onBackgroundTasksStopped?.(sessionId, notice),
    stopping: () => serverWorkAdmission.isStopping(),
  });
  /** Send a session the notice of its stopped background tasks (set by server bootstrap). */
  onBackgroundTasksStopped: ((sessionId: string, notice: string) => void) | null = null;

  // ─── Integer session ID tracking ───────────────────────────────────────────
  /** New installs start at #1; older installs may still have a #0, which stays valid. */
  private nextSessionNum = 1;
  /** UUID → integer session number */
  private sessionNumMap = new Map<string, number>();
  /** Integer session number → UUID */
  private sessionByNum = new Map<number, string>();

  constructor(port: number, options?: { serverId?: string; serverSlug?: string; memorySessionSpaceSlug?: string }) {
    this.port = port;
    this.serverId = options?.serverId?.trim() || "unknown-server";
    this.serverSlug = options?.serverSlug?.trim() || "local";
    this.memorySessionSpaceSlug = normalizeMemorySessionSpaceSlug(
      options?.memorySessionSpaceSlug ?? process.env[COMPANION_MEMORY_SPACE_SLUG_ENV],
    );
  }

  /**
   * Use these registered hosts. Call before `restoreFromDisk`: sessions whose
   * host processes outlived the previous coordinator take them over when
   * their host connects.
   */
  setRemoteHosts(remoteHosts: RemoteHosts): void {
    this.remoteHosts = remoteHosts;
    remoteHosts.links.onStatusChange((status) => {
      if (status.online) this.hostTakeovers.hostOnline(status.hostId);
    });
  }

  /**
   * Whether the session's still-running process was started with the
   * instructions this server builds for it. A running process keeps the
   * instructions it started with; one with other instructions is still taken
   * over, so no turn is cut off, and the server restarts the session at its
   * first idle moment (see `HostTakeovers`). A session saved
   * without a record counts as current.
   */
  private runsCurrentInstructions(info: SdkSessionInfo): boolean {
    if (info.injectedSystemPrompt === undefined) return true;
    const backend = info.backendType ?? "claude-sdk";
    return (
      info.injectedSystemPrompt === this.buildInstructions(info, backend, this.relaunchExtraInstructions(info, backend))
    );
  }

  /** A process started now runs `instructions`, which Session Info shows and the next restart compares. */
  private recordLaunchInstructions(info: SdkSessionInfo, instructions: string): void {
    if (instructions) info.injectedSystemPrompt = instructions;
    this.hostTakeovers.startedAfresh(info.sessionId);
  }

  /** The instructions a launch of the session would get now. */
  currentLaunchInstructions(sessionId: string): string | undefined {
    const info = this.sessions.get(sessionId);
    if (!info?.backendType) return undefined;
    // Until the user's instructions are read, a comparison would find them removed.
    if (info.backendType === "antigravity" && userContentService.userInstructions("antigravity") === undefined)
      return undefined;
    return this.buildInstructions(info, info.backendType, this.relaunchExtraInstructions(info, info.backendType));
  }

  /** Takode's injected instructions for a launch of the session; an Antigravity session's begin with the user's own. */
  private buildInstructions(info: SdkSessionInfo, backend: BackendType, extraInstructions: string | undefined): string {
    const instructions = buildCompanionInstructions({
      sessionNum: info.sessionNum,
      ...(info.isWorktree && info.branch
        ? {
            worktree: {
              branch: info.actualBranch || info.branch,
              repoRoot: info.repoRoot || "",
              parentBranch: info.actualBranch && info.actualBranch !== info.branch ? info.branch : undefined,
              portTarget: info.worktreePortTarget,
              ...(info.hostId ? { hostId: info.hostId } : {}),
            },
          }
        : {}),
      machine: machineSectionForHost(info.hostId) ?? undefined,
      extraInstructions,
      backend,
    });
    if (backend !== "antigravity") return instructions;
    return withUserInstructions(instructions, userContentService.userInstructions("antigravity") ?? "");
  }

  /**
   * Extra instructions of a relaunch. They are not persisted; leaders get the
   * full orchestration prompt again from the isOrchestrator flag.
   */
  private relaunchExtraInstructions(info: SdkSessionInfo, backend: BackendType): string | undefined {
    if (info.isOrchestrator) return this.getOrchestratorGuardrails(backend);
    if (info.scribeFor) return this.getScribeInstructions(info.scribeFor);
    return info.codexWorkerV2Cutover?.oneShotExtraInstructions ?? undefined;
  }

  /** A Scribe's brief, naming its leader; rebuilt for every launch so it is always current. */
  getScribeInstructions(leaderId: string): string {
    const leader = this.sessions.get(leaderId);
    return buildScribeInstructions({
      leaderNum: leader?.sessionNum ?? null,
      leaderName: (leader && this.scribeLeaderName?.(leaderId)) || leader?.name || leaderId.slice(0, 8),
      space: leader?.memorySessionSpaceSlug ?? this.getMemorySessionSpaceSlug(),
    });
  }

  /** The display name of a leader, for its Scribe's brief; set by the server, which knows names. */
  scribeLeaderName?: (leaderId: string) => string | undefined;

  /**
   * The host whose node starts this launch's process: the process being taken
   * over, the session's remote host, or this machine's node when it runs local
   * sessions. Undefined when the process starts here, which then outlives no
   * restart, so any saved host process is forgotten.
   */
  private nodeHostForLaunch(info: SdkSessionInfo, options: LaunchOptions): string | undefined {
    if (options.reattachHostProcess) return processHostOf(info);
    if (info.hostId) return info.hostId;
    if (!options.containerId && this.remoteHosts?.useLocalNode?.()) return LOCAL_HOST_ID;
    delete info.hostProcId;
    delete info.hostCodexRequests;
    delete info.hostClaudeRequests;
    return undefined;
  }

  private startHostProcess(hostId: string, info: SdkSessionInfo, options: RemoteSpawnOptions): RemoteProcess {
    const links = this.remoteHosts?.links;
    if (!links) throw new Error(`Remote hosts are not available on this server; cannot run on host ${hostId}`);
    const proc = links.spawn(hostId, options);
    info.hostProcId = proc.procId;
    delete info.hostCodexRequests;
    delete info.hostClaudeRequests;
    this.persistState();
    return proc;
  }

  /** Get the server port number. */
  getPort(): number {
    return this.port;
  }

  /** Get the authoritative default memory/session-space slug for new sessions. */
  getMemorySessionSpaceSlug(): string {
    return this.memorySessionSpaceSlug;
  }

  setServerSlug(serverSlug: string): void {
    this.serverSlug = serverSlug.trim() || "local";
    for (const [sessionId, env] of this.sessionEnvs) {
      this.sessionEnvs.set(sessionId, { ...env, COMPANION_SERVER_SLUG: this.serverSlug });
    }
  }

  /** Register a callback for when a CodexAdapter is created (WsBridge needs to attach it). */
  onCodexAdapterCreated(cb: (sessionId: string, adapter: CodexAdapter) => void): void {
    this.onCodexAdapter = cb;
  }

  /** Register a callback for when a Claude or Antigravity adapter is created (WsBridge needs to attach it). */
  onClaudeSdkAdapterCreated(
    cb: (sessionId: string, adapter: SdkSlotAdapter, backend: SdkAdapterBackend) => void,
  ): void {
    this.onClaudeSdkAdapter = cb;
  }

  /** Register a callback for when a CLI/Codex process exits. */
  onSessionExited(cb: (sessionId: string, exitCode: number | null) => void): void {
    this.exitHandlers.push(cb);
  }

  /** Register a callback invoked just before relaunch kills the old process.
   *  Lets ws-bridge mark the disconnect as intentional to prevent redundant
   *  auto-relaunch requests from the adapter disconnect handler. */
  onBeforeRelaunchCallback(cb: (sessionId: string, backendType: BackendType) => void): void {
    this.onBeforeRelaunch = cb;
  }

  onModelProvenanceMigrationCallback(cb: (sessionId: string, migration: ModelProvenanceMigration) => void): void {
    this.onModelProvenanceMigration = cb;
  }

  /** Attach a persistent store for surviving server restarts. */
  setStore(store: SessionStore): void {
    this.store = store;
  }

  /** Attach a recorder for raw message capture. */
  setRecorder(recorder: RecorderManager): void {
    this.recorder = recorder;
  }

  /** Attach a settings getter so relaunch() can read current binary settings. */
  setSettingsGetter(fn: () => LauncherSettingsSnapshot): void {
    this.settingsGetter = fn;
  }

  /** Attach an env resolver so relaunch() can re-resolve env profiles after restart. */
  setEnvResolver(fn: (slug: string) => Promise<Record<string, string> | null>): void {
    this.envResolver = fn;
  }

  // ─── Integer session ID management ─────────────────────────────────────────

  /** Assign a monotonic integer ID to a session. */
  private assignSessionNum(sessionId: string): number {
    const existing = this.sessionNumMap.get(sessionId);
    if (existing !== undefined) {
      knownSessionNums.set(sessionId, existing);
      return existing;
    }
    const num = this.nextSessionNum++;
    this.sessionNumMap.set(sessionId, num);
    this.sessionByNum.set(num, sessionId);
    knownSessionNums.set(sessionId, num);
    return num;
  }

  /**
   * Resolve a session identifier to a full UUID.
   * Accepts: integer session number, #N session number, full UUID, or UUID prefix (min 4 chars).
   * Returns null if no match found.
   */
  resolveSessionId(idOrNum: string): string | null {
    const normalized = idOrNum.trim();
    const numericRef = /^#\d+$/.test(normalized) ? normalized.slice(1) : normalized;
    // Try integer lookup first
    const num = parseInt(numericRef, 10);
    if (!isNaN(num) && String(num) === numericRef) {
      return this.sessionByNum.get(num) ?? null;
    }
    // Exact UUID match
    if (this.sessions.has(normalized)) return normalized;
    // Prefix match (min 4 chars to avoid ambiguity)
    if (normalized.length >= 4) {
      const lower = normalized.toLowerCase();
      let match: string | null = null;
      for (const uuid of this.sessions.keys()) {
        if (uuid.toLowerCase().startsWith(lower)) {
          if (match !== null) return null; // ambiguous — multiple matches
          match = uuid;
        }
      }
      return match;
    }
    return null;
  }

  /** Get the integer session number for a UUID. */
  getSessionNum(sessionId: string): number | undefined {
    return this.sessionNumMap.get(sessionId);
  }

  /** Ensure a session has an auth token and return it. */
  private ensureSessionAuthToken(info: SdkSessionInfo): string {
    if (!info.sessionAuthToken) {
      info.sessionAuthToken = randomUUID();
      this.persistState();
    }
    return info.sessionAuthToken;
  }

  private resolveLaunchMemorySessionSpaceSlug(options: LaunchOptions): string {
    return normalizeMemorySessionSpaceSlug(options.memorySessionSpaceSlug ?? this.memorySessionSpaceSlug);
  }

  private composeSessionEnv(
    baseEnv: Record<string, string> | undefined,
    identityEnv: Record<string, string>,
  ): Record<string, string> {
    return { ...(baseEnv ?? {}), ...identityEnv };
  }

  private ensureMemorySessionSpaceSlug(info: SdkSessionInfo): string {
    const memorySessionSpaceSlug = normalizeMemorySessionSpaceSlug(
      info.memorySessionSpaceSlug ?? this.memorySessionSpaceSlug,
    );
    if (info.memorySessionSpaceSlug !== memorySessionSpaceSlug) {
      info.memorySessionSpaceSlug = memorySessionSpaceSlug;
      this.persistState();
    }
    return memorySessionSpaceSlug;
  }

  setMemorySessionSpaceSlug(sessionId: string, slug: string): boolean {
    const info = this.sessions.get(sessionId);
    if (!info) return false;
    const memorySessionSpaceSlug = normalizeMemorySessionSpaceSlug(slug);
    if (info.memorySessionSpaceSlug === memorySessionSpaceSlug) return false;
    info.memorySessionSpaceSlug = memorySessionSpaceSlug;
    const env = this.sessionEnvs.get(sessionId);
    if (env) {
      this.sessionEnvs.set(sessionId, {
        ...env,
        [COMPANION_MEMORY_SPACE_SLUG_ENV]: memorySessionSpaceSlug,
      });
    }
    this.persistState();
    return true;
  }

  /**
   * The Takode identity a session's own commands carry (who it is, its credentials, where the
   * server is), for commands Takode runs on its behalf, such as its timers' checks.
   */
  getSessionIdentityEnv(sessionId: string): Record<string, string> | undefined {
    const info = this.sessions.get(sessionId);
    return info ? this.identityEnv(info) : undefined;
  }

  private identityEnv(info: SdkSessionInfo): Record<string, string> {
    const sessionNum = this.getSessionNum(info.sessionId);
    return {
      COMPANION_PORT: String(this.port),
      COMPANION_SERVER_ID: this.serverId,
      COMPANION_SERVER_SLUG: this.serverSlug,
      [COMPANION_MEMORY_SPACE_SLUG_ENV]: this.ensureMemorySessionSpaceSlug(info),
      COMPANION_SESSION_ID: info.sessionId,
      COMPANION_SESSION_NUMBER: sessionNum !== undefined ? String(sessionNum) : "",
      // Server-issued token for authenticating privileged REST requests.
      COMPANION_AUTH_TOKEN: this.ensureSessionAuthToken(info),
      ...(info.isOrchestrator ? { TAKODE_ROLE: "orchestrator", TAKODE_API_PORT: String(this.port) } : {}),
    };
  }

  /** Get the auth token for a session, generating one for legacy sessions if missing. */
  getSessionAuthToken(sessionId: string): string | undefined {
    const info = this.sessions.get(sessionId);
    if (!info) return undefined;
    return this.ensureSessionAuthToken(info);
  }

  /** Verify a session auth token for privileged API operations. */
  verifySessionAuthToken(sessionId: string, token: string): boolean {
    if (!token) return false;
    const expected = this.getSessionAuthToken(sessionId);
    return !!expected && token === expected;
  }

  /** Persist launcher state to disk (debounced).
   *  Coalesces rapid calls into a single write. On NFS, each writeFile takes
   *  100-500ms and saturates the libuv threadpool, causing event loop stalls
   *  that break CLI ping/pong (10s timeout). */
  private persistState(): void {
    if (!this.store) return;
    if (this.persistTimer) return; // already scheduled
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      const data = Array.from(this.sessions.values());
      this.store!.saveLauncher(data);
    }, 150);
  }
  private persistTimer: ReturnType<typeof setTimeout> | null = null;

  /** Include the launcher debounce in the final persistence barrier. */
  flushState(): void {
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = null;
    this.store?.saveLauncher(Array.from(this.sessions.values()));
  }

  private recordModelProvenanceMigration(info: SdkSessionInfo, migration: ModelProvenanceMigration): void {
    this.persistState();
    this.onModelProvenanceMigration?.(info.sessionId, migration);
  }

  /**
   * Restore sessions from disk and check which PIDs are still alive.
   * Returns the number of recovered sessions.
   */
  async restoreFromDisk(): Promise<number> {
    if (!this.store) return 0;
    const data = await this.store.loadLauncher<SdkSessionInfo[]>();
    if (!data || !Array.isArray(data)) return 0;
    const sessionNumberFloor = await this.store.loadSessionNumberFloor();

    let recovered = 0;
    let memorySessionSpaceBackfilled = false;
    for (const info of data) {
      if (this.sessions.has(info.sessionId)) continue;
      const memorySessionSpaceSlug = normalizeMemorySessionSpaceSlug(
        info.memorySessionSpaceSlug ?? this.memorySessionSpaceSlug,
      );
      if (info.memorySessionSpaceSlug !== memorySessionSpaceSlug) {
        info.memorySessionSpaceSlug = memorySessionSpaceSlug;
        memorySessionSpaceBackfilled = true;
      }

      // Sessions saved by the retired WebSocket backend ("claude" or no type)
      // resume through the SDK with the same Claude session ID.
      info.backendType = normalizePersistedBackendType(info.backendType);

      // Migrate legacy herdedBy array → string (pre-single-leader refactor)
      if (Array.isArray(info.herdedBy)) {
        info.herdedBy = (info.herdedBy as unknown as string[])[0] ?? undefined;
      }

      // A host's node (a remote host, or this machine's own) keeps the session's
      // process running across a coordinator restart; the session takes it over
      // when the node connects.
      const processHost = processHostOf(info);
      if (processHost && info.hostProcId && info.state !== "exited" && !info.archived && this.remoteHosts) {
        info.state = "starting";
        this.sessions.set(info.sessionId, info);
        this.hostTakeovers.await(info.sessionId, processHost, info.hostProcId);
        recovered++;
        continue;
      }

      // Check if the process is still alive
      if (info.pid && info.state !== "exited") {
        try {
          process.kill(info.pid, 0); // signal 0 = just check if alive
          info.state = "starting"; // WS not yet re-established, wait for CLI to reconnect
          this.sessions.set(info.sessionId, info);
          recovered++;
        } catch {
          // Process is dead
          info.state = "exited";
          info.exitCode = -1;
          this.sessions.set(info.sessionId, info);
        }
      } else if (info.backendType !== "codex" && info.state !== "exited") {
        // SDK-slot sessions (Claude, Antigravity) have no PID — the in-memory adapter is gone after server
        // restart.  Mark them as "exited" so handleBrowserOpen() will trigger
        // relaunch instead of optimistically assuming the adapter is alive.
        info.state = "exited";
        info.exitCode = -1;
        this.sessions.set(info.sessionId, info);
      } else {
        // Already exited or no PID
        this.sessions.set(info.sessionId, info);
      }
    }
    if (recovered > 0) {
      console.log(`[cli-launcher] Recovered ${recovered} live session(s) from disk`);
    }

    // Restore persisted session numbers, then assign new ones for legacy sessions without them.
    // This ensures integer IDs are stable across restarts — once assigned, they never change.
    const allSessions = Array.from(this.sessions.values());

    // Phase 1: Restore persisted sessionNums and find the max to set nextSessionNum
    let maxNum = -1;
    for (const info of allSessions) {
      if (info.sessionNum !== undefined && info.sessionNum !== null) {
        this.sessionNumMap.set(info.sessionId, info.sessionNum);
        this.sessionByNum.set(info.sessionNum, info.sessionId);
        knownSessionNums.set(info.sessionId, info.sessionNum);
        if (info.sessionNum > maxNum) maxNum = info.sessionNum;
      }
    }
    this.nextSessionNum = Math.max(maxNum + 1, sessionNumberFloor, 1);

    // Phase 2: Assign new numbers to sessions that don't have one yet (legacy/pre-migration).
    // Hidden delegate children can intentionally opt out so they keep UUID/Codex runtime identity
    // without consuming user-facing #N numbers.
    const sorted = allSessions
      .filter((s) => s.publicSessionNumber !== false)
      .filter((s) => s.sessionNum === undefined || s.sessionNum === null)
      .sort((a, b) => a.createdAt - b.createdAt);
    for (const info of sorted) {
      info.sessionNum = this.assignSessionNum(info.sessionId);
    }
    if (sorted.length > 0 || memorySessionSpaceBackfilled) {
      // Persist the newly assigned numbers so they're stable on next restart
      this.persistState();
    }
    console.log(
      `[cli-launcher] Session numbers: ${allSessions.length} total, ${sorted.length} newly assigned, next=#${this.nextSessionNum}`,
    );

    return recovered;
  }

  /**
   * Merge launcher data from disk into existing in-memory sessions.
   * Used after import to pick up cliSessionId and rewritten paths
   * without clobbering active session state (connected sockets, PIDs, etc.).
   */
  async mergeFromDisk(): Promise<number> {
    if (!this.store) return 0;
    const data = await this.store.loadLauncher<SdkSessionInfo[]>();
    if (!data || !Array.isArray(data)) return 0;

    let merged = 0;
    for (const info of data) {
      const existing = this.sessions.get(info.sessionId);
      if (!existing) continue; // handled by restoreFromDisk

      let changed = false;
      // Merge cliSessionId (critical for --resume after import)
      if (info.cliSessionId && !existing.cliSessionId) {
        existing.cliSessionId = info.cliSessionId;
        changed = true;
      }
      // Merge rewritten cwd (import rewrites paths for new machine)
      if (info.cwd && info.cwd !== existing.cwd) {
        existing.cwd = info.cwd;
        changed = true;
      }
      // Merge rewritten repoRoot
      if (info.repoRoot && info.repoRoot !== existing.repoRoot) {
        existing.repoRoot = info.repoRoot;
        changed = true;
      }
      if (changed) merged++;
    }
    if (merged > 0) {
      this.persistState();
      console.log(`[cli-launcher] Merged ${merged} session(s) from import`);
    }
    return merged;
  }

  /**
   * Launch a new CLI session (Claude Code or Codex).
   */
  async launch(options: LaunchOptions = {}): Promise<SdkSessionInfo> {
    serverWorkAdmission.assertOpen();
    return serverWorkAdmission.track(
      this.launchAccepted(options),
      options.hostId ? `session launch on host ${options.hostId}` : "session launch",
    );
  }

  private async launchAccepted(options: LaunchOptions): Promise<SdkSessionInfo> {
    const sessionId = randomUUID();
    const cwd = options.cwd || process.cwd();
    const backendType = options.backendType || "claude-sdk";
    const memorySessionSpaceSlug = this.resolveLaunchMemorySessionSpaceSlug(options);
    const parent = options.parentSessionId ? this.sessions.get(options.parentSessionId) : undefined;
    const configuredDefaultModel = this.settingsGetter?.().sessionDefaults?.codex?.model;
    const modelSelection = resolveLaunchModelSelection(backendType, options, { parent, configuredDefaultModel });
    if (modelSelection.migratedParent && parent?.modelProvenanceMigration) {
      this.recordModelProvenanceMigration(parent, parent.modelProvenanceMigration);
    }

    const info: SdkSessionInfo = {
      sessionId,
      state: "starting",
      model: modelSelection.model,
      modelAuthority: modelSelection.modelAuthority,
      modelProvenanceMigration: modelSelection.modelProvenanceMigration,
      permissionMode: options.permissionMode,
      askPermission: options.askPermission,
      uiMode: options.uiMode,
      cwd,
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      backendType,
      memorySessionSpaceSlug,
      envSlug: options.envSlug,
      hidden: options.hidden === true,
      ...(options.scribeFor ? { scribeFor: options.scribeFor } : {}),
      publicSessionNumber: options.publicSessionNumber !== false,
      parentSessionId: options.parentSessionId,
      isOrchestrator: options.isOrchestrator === true,
      ...(options.hostId ? { hostId: options.hostId } : {}),
    };

    if (backendType === "codex") {
      info.codexInternetAccess = options.codexInternetAccess === true;
      info.codexSandbox = options.codexSandbox;
      info.codexReasoningEffort = options.codexReasoningEffort;
      info.codexMultiAgentVersion = normalizeCodexMultiAgentVersion(options.codexMultiAgentVersion);
      info.codexServiceTier = options.codexServiceTier ?? null;
      info.codexMaxContextLength = options.codexMaxContextLength;
      info.codexHome = options.codexHome;
      if (info.isOrchestrator)
        info.codexLeaderCompactionMode = normalizeCodexLeaderCompactionMode(
          options.codexLeaderCompactionMode ?? this.settingsGetter?.().codexLeaderCompactionMode,
        );
    } else {
      info.claudeReasoningEffort = options.claudeReasoningEffort;
      info.claudeMaxContextLength = options.claudeMaxContextLength;
    }

    // Store container metadata if provided
    if (options.containerId) {
      info.containerId = options.containerId;
      info.containerName = options.containerName;
      info.containerImage = options.containerImage;
    }

    // Store worktree metadata if provided
    if (options.worktreeInfo) {
      info.isWorktree = options.worktreeInfo.isWorktree;
      info.repoRoot = options.worktreeInfo.repoRoot;
      info.branch = options.worktreeInfo.branch;
      info.actualBranch = options.worktreeInfo.actualBranch;
      info.disposableBranch = options.worktreeInfo.disposableBranch;
      info.worktreePortTarget = options.worktreeInfo.portTarget;
    }

    // Phase briefs are global runtime files, but reviewers often share an unported
    // worker worktree. Refresh from the session CWD before launch so the assignee
    // path leaders provide matches the worktree version being reviewed.
    try {
      // A remote session's cwd is a path on its host, not on this machine.
      const refreshedPhaseBriefs = info.hostId ? false : await ensureQuestJourneyPhaseDataForCwd(info.cwd);
      if (refreshedPhaseBriefs) {
        console.log(`[cli-launcher] Refreshed Quest Journey phase briefs from session cwd (${info.cwd})`);
      }
    } catch (error) {
      console.warn(`[cli-launcher] Failed to refresh Quest Journey phase briefs from session cwd:`, error);
    }

    // Inject backend-specific worktree guardrails.
    if (info.isWorktree && info.branch) {
      await onMachine(info.hostId, "prepareWorktreeArtifacts", {
        worktreePath: info.cwd,
        branch: info.actualBranch || info.branch,
        repoRoot: info.repoRoot || "",
        backendType,
      }).catch((error) => console.warn(`[cli-launcher] Could not prepare worktree files for ${sessionId}:`, error));
    }

    // Pre-set cliSessionId for resume so subsequent relaunches also use --resume
    if (options.resumeCliSessionId) {
      info.cliSessionId = options.resumeCliSessionId;
    }

    this.sessions.set(sessionId, info);
    if (options.modelProvenanceMigrationCreated && info.modelProvenanceMigration) {
      this.recordModelProvenanceMigration(info, info.modelProvenanceMigration);
    }

    // Assign monotonic integer session number only for user-facing sessions.
    if (info.publicSessionNumber !== false) {
      info.sessionNum = this.assignSessionNum(sessionId);
    }

    // Server-issued token for authenticating privileged REST requests.
    const sessionAuthToken = this.ensureSessionAuthToken(info);

    // Always inject companion identity/auth vars so agents can identify and authenticate themselves.
    let launchEnv = options.env;
    if (options.envSlug && this.envResolver) {
      const profileVars = await this.envResolver(options.envSlug);
      if (profileVars) launchEnv = { ...profileVars, ...launchEnv };
    }
    const envWithSessionId = this.composeSessionEnv(launchEnv, this.identityEnv(info));
    this.sessionEnvs.set(sessionId, envWithSessionId);
    if (options.createdBySessionRef) {
      const creatorId = this.resolveSessionId(options.createdBySessionRef);
      const creator = creatorId ? this.sessions.get(creatorId) : undefined;
      // Only workers are herded by the leader that created them; a created leader is a peer.
      if (creatorId && isActivePublicOrchestratorCreator(creator) && !info.isOrchestrator) info.herdedBy = creatorId;
      else if (info.codexMultiAgentVersion === "v2") info.codexMultiAgentVersion = "v1";
    }
    options = {
      ...options,
      model: info.model,
      modelAuthority: info.modelAuthority,
      codexMultiAgentVersion: info.codexMultiAgentVersion,
      env: envWithSessionId,
      extraInstructions: await composePrivateDefaultInstructions(options.extraInstructions),
    };

    // Write session-auth file so takode/quest CLIs can authenticate when env vars are missing
    // (e.g., after CLI relaunch). Fire-and-forget — non-blocking.
    this.writeSessionAuthFile(cwd, sessionId, sessionAuthToken, this.port).catch(() => {});

    switch (backendType) {
      case "codex":
        serverWorkAdmission
          .track(this.spawnCodex(sessionId, info, options), `Codex start of session ${sessionId}`)
          .catch((err) => {
            console.error(`[cli-launcher] Codex spawn failed for ${sessionTag(sessionId)}:`, err);
          });
        break;
      case "claude-sdk": {
        // Await SDK spawn so the adapter is attached before launch() returns.
        // This ensures the browser sees backend_connected in the state_snapshot.
        const spawning = this.spawnClaudeSdk(sessionId, info, options);
        if (!info.hostId || (await settlesWithin(spawning, REMOTE_CLAUDE_START_WAIT_MS))) {
          await spawning;
          break;
        }
        console.warn(
          `[cli-launcher] Host ${info.hostId} has not started Claude for session ${sessionTag(sessionId)} ` +
            `within ${REMOTE_CLAUDE_START_WAIT_MS / 1000}s; it starts when the host takes the command`,
        );
        spawning.catch((err) => console.error(`[cli-launcher] Claude spawn failed for ${sessionTag(sessionId)}:`, err));
        break;
      }
      case "antigravity":
        await this.spawnAntigravity(sessionId, info, options);
        break;
      default:
        assertNever(backendType);
    }
    return info;
  }

  /**
   * Relaunch a CLI process for an existing session.
   * Kills the old process if still alive, then spawns a fresh CLI
   * that connects back to the same session in the WsBridge.
   */
  async relaunch(sessionId: string): Promise<{ ok: boolean; error?: string }> {
    if (serverWorkAdmission.isStopping()) return { ok: false, error: "Server is shutting down" };
    return serverWorkAdmission.track(this.relaunchAccepted(sessionId), `relaunch of session ${sessionId}`);
  }

  private async relaunchAccepted(sessionId: string): Promise<{ ok: boolean; error?: string }> {
    const info = this.sessions.get(sessionId);
    if (!info) return { ok: false, error: "Session not found" };
    let reattachHostProcess = this.hostTakeovers.take(info);
    const takingOver = !!reattachHostProcess;
    const binSettings = this.settingsGetter?.() ?? {};
    const bt = info.backendType ?? "claude-sdk";
    if (bt === "codex") {
      const ensured = ensureModelAuthority(info, binSettings.sessionDefaults?.codex?.model, "legacy_relaunch");
      if (ensured.migrationCreated && ensured.migration) {
        this.recordModelProvenanceMigration(info, ensured.migration);
      } else if (ensured.stateChanged) {
        this.persistState();
      }
    }

    // Kill old process if still alive
    const oldProc = this.processes.get(sessionId);
    // Notify ws-bridge before killing so it can mark the upcoming adapter
    // disconnect as intentional — prevents the disconnect handler from
    // requesting a redundant auto-relaunch that races with this one.
    if (oldProc || info.pid) {
      this.onBeforeRelaunch?.(sessionId, bt);
    }
    if (oldProc) {
      await terminateKnownProcess(sessionId, this.sessions.get(sessionId), oldProc.pid, oldProc, "relaunch");
      this.processes.delete(sessionId);
    } else if (info.pid) {
      // Process from a previous server instance — kill by PID
      await terminateKnownProcess(sessionId, this.sessions.get(sessionId), info.pid, undefined, "relaunch");
    }

    // Claude ran in containers only on the retired WebSocket backend. Refuse to
    // resume such a saved session rather than silently running it on the host;
    // its history and conversation ID stay intact.
    if (bt === "claude-sdk" && info.containerId) {
      info.state = "exited";
      info.exitCode = 1;
      this.persistState();
      return {
        ok: false,
        error:
          "This Claude session ran in a container, which Claude sessions no longer support. Its history is kept; start a new session to continue.",
      };
    }

    // Pre-flight validation for containerized sessions
    if (info.containerId) {
      const containerLabel = info.containerName || info.containerId.slice(0, 12);
      const containerState = containerManager.isContainerAlive(info.containerId);

      if (containerState === "missing") {
        console.error(
          `[cli-launcher] Container ${containerLabel} no longer exists for session ${sessionTag(sessionId)}`,
        );
        info.state = "exited";
        info.exitCode = 1;
        this.persistState();
        return {
          ok: false,
          error: `Container "${containerLabel}" was removed externally. Please create a new session.`,
        };
      }

      if (containerState === "stopped") {
        try {
          containerManager.startContainer(info.containerId);
          console.log(
            `[cli-launcher] Restarted stopped container ${containerLabel} for session ${sessionTag(sessionId)}`,
          );
        } catch (e) {
          info.state = "exited";
          info.exitCode = 1;
          this.persistState();
          return {
            ok: false,
            error: `Container "${containerLabel}" is stopped and could not be restarted: ${e instanceof Error ? e.message : String(e)}`,
          };
        }
      }

      // Validate the configured Codex binary exists inside the container
      // (saved Claude container sessions were refused above).
      const binary = (machineSettingsFor(null).codexBinary.trim() || "codex").split(/\s+/)[0];

      if (!containerManager.hasBinaryInContainer(info.containerId, binary)) {
        console.error(
          `[cli-launcher] "${binary}" not found in container ${containerLabel} for session ${sessionTag(sessionId)}`,
        );
        info.state = "exited";
        info.exitCode = 127;
        this.persistState();
        return {
          ok: false,
          error: `"${binary}" command not found inside container "${containerLabel}". The container image may need to be rebuilt.`,
        };
      }
    }

    info.state = "starting";
    info.killedByIdleManager = false;
    this.launchFailures.delete(sessionId);

    // A process being taken over is running, so its directory is there.
    if (!reattachHostProcess && this.restoreCheckout) {
      let checkoutError: string | undefined;
      try {
        checkoutError = await this.restoreCheckout(sessionId, info);
      } catch (err) {
        checkoutError = `Could not prepare the working directory: ${err instanceof Error ? err.message : String(err)}`;
      }
      if (checkoutError) {
        info.state = "exited";
        info.exitCode = 1;
        this.persistState();
        return { ok: false, error: checkoutError };
      }
    }
    console.log(
      `[cli-launcher] ${reattachHostProcess ? "Taking over the host process of" : "Relaunching"} session ${sessionTag(sessionId)} (cliSessionId: ${info.cliSessionId || "none"}, state: ${info.state}, backendType: ${info.backendType})`,
    );
    this.recorder?.recordServerEvent(
      sessionId,
      "cli_relaunch",
      {
        cliSessionId: info.cliSessionId || null,
        hasResume: !!info.cliSessionId,
        backendType: info.backendType,
      },
      info.backendType,
      info.cwd,
    );

    let runtimeEnv = this.sessionEnvs.get(sessionId);
    const identityEnv = this.identityEnv(info);

    if (runtimeEnv) {
      runtimeEnv = this.composeSessionEnv(runtimeEnv, identityEnv);
      this.sessionEnvs.set(sessionId, runtimeEnv);
    }

    // After server restart, sessionEnvs is empty (not persisted to disk).
    // Reconstruct essential env vars from persisted SdkSessionInfo fields
    // and re-resolve the env profile if one was used at creation time.
    if (!runtimeEnv) {
      let profileEnv: Record<string, string> | undefined;
      if (info.envSlug && this.envResolver) {
        profileEnv = (await this.envResolver(info.envSlug)) ?? undefined;
      }
      runtimeEnv = this.composeSessionEnv(profileEnv, identityEnv);
      this.sessionEnvs.set(sessionId, runtimeEnv);
    }

    try {
      const bt = info.backendType ?? "claude-sdk";

      const extraInstructions = await composePrivateDefaultInstructions(this.relaunchExtraInstructions(info, bt));
      // The process to take over may have ended during the awaits above (its node restarted).
      reattachHostProcess = liveTakeover(sessionId, reattachHostProcess);

      switch (bt) {
        case "codex":
          await this.spawnCodex(sessionId, info, {
            model: info.model,
            permissionMode: info.permissionMode,
            askPermission: info.askPermission,
            uiMode: info.uiMode,
            cwd: info.cwd,
            codexSandbox: info.codexSandbox,
            codexInternetAccess: info.codexInternetAccess,
            codexReasoningEffort: info.codexReasoningEffort,
            codexMultiAgentVersion: info.codexMultiAgentVersion,
            codexServiceTier: info.codexServiceTier,
            codexMaxContextLength: info.codexMaxContextLength,
            codexLeaderCompactionMode: info.codexLeaderCompactionMode,
            codexHome: info.codexHome,
            containerId: info.containerId,
            containerName: info.containerName,
            containerImage: info.containerImage,
            env: runtimeEnv,
            extraInstructions,
            reattachHostProcess,
          });
          break;
        case "claude-sdk":
          await this.spawnClaudeSdk(sessionId, info, {
            model: info.model,
            permissionMode: info.permissionMode,
            claudeReasoningEffort: info.claudeReasoningEffort,
            claudeMaxContextLength: info.claudeMaxContextLength,
            cwd: info.cwd,
            env: runtimeEnv,
            extraInstructions,
            reattachHostProcess,
          });
          break;
        case "antigravity":
          await this.spawnAntigravity(sessionId, info, {
            model: info.model,
            permissionMode: info.permissionMode,
            cwd: info.cwd,
            env: runtimeEnv,
            extraInstructions,
            reattachHostProcess,
          });
          break;
        default:
          assertNever(bt);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[cli-launcher] Spawn failed during relaunch for session ${sessionTag(sessionId)}: ${msg}`);
      reattachHostProcess?.kill("SIGTERM");
      info.state = "exited";
      info.exitCode = 1;
      this.persistState();
      return { ok: false, error: `Failed to spawn process: ${msg}` };
    }

    // Spawns may fail without throwing, marking state="exited". Re-read state
    // since the spawn mutates info as a side effect.
    if ((info.state as string) === "exited") {
      return { ok: false, error: `Failed to start: ${this.launchFailures.get(sessionId) ?? "the process exited"}` };
    }
    if (takingOver) this.hostTakeovers.tookOver(sessionId);
    return { ok: true };
  }

  /**
   * Relaunch a CLI process, truncating conversation history to a specific
   * assistant message UUID via --resume-session-at.
   */
  async relaunchWithResumeAt(sessionId: string, resumeAt: string): Promise<{ ok: boolean; error?: string }> {
    const info = this.sessions.get(sessionId);
    if (!info) return { ok: false, error: "Session not found" };
    console.log(
      `[revert] relaunchWithResumeAt: session=${sessionId.slice(0, 8)} resumeAt=${resumeAt} cliSessionId=${info.cliSessionId}`,
    );
    info.resumeAt = resumeAt;
    const result = await this.relaunch(sessionId);
    console.log(
      `[revert] relaunchWithResumeAt result: ok=${result.ok}${result.error ? ` error=${result.error}` : ""} (resumeAt was ${info.resumeAt ? "still set" : "already cleared"})`,
    );
    delete info.resumeAt;
    return result;
  }

  /**
   * Get restored sessions whose live backend process has not reattached since a server restart.
   */
  getStartingSessions(): SdkSessionInfo[] {
    // Sessions waiting for their host take over their process whenever it connects, however long that takes.
    return Array.from(this.sessions.values()).filter(
      (s) => s.state === "starting" && !this.hostTakeovers.isAwaiting(s.sessionId),
    );
  }

  /**
   * Spawn a Claude Code session using the Agent SDK (stdio transport).
   * The SDK manages the process and communicates via stdin/stdout.
   * Eliminates 5-minute disconnect cycles and all associated reliability issues.
   */
  private async spawnClaudeSdk(sessionId: string, info: SdkSessionInfo, options: LaunchOptions): Promise<void> {
    const { ClaudeSdkAdapter } = await import("./claude-sdk-adapter.js");
    // The user's instructions and skills, delivered to this machine before the process reads them.
    await userContentService.syncMachine(info.hostId, `launch of session ${sessionTag(sessionId)}`);
    const sdkInstructions = this.buildInstructions(info, "claude-sdk", options.extraInstructions);
    // A taken-over process keeps its instructions; one started afresh on the node gets these.
    if (!options.reattachHostProcess) this.recordLaunchInstructions(info, sdkInstructions);
    info.sdkDebugLogPath ||= getClaudeSdkDebugLogPath(this.port, sessionId);
    serverWorkAdmission.assertOpen();
    // Starting until the Claude process has actually spawned, so consumers such
    // as cron never treat a failed launch as a connected session.
    info.state = "starting";
    const nodeHost = this.nodeHostForLaunch(info, options);
    const adapter: ClaudeSdkAdapter = new ClaudeSdkAdapter(sessionId, {
      model: options.model && catalogClaudeModelId(options.model),
      cwd: info.cwd,
      permissionMode: options.permissionMode,
      reasoningEffort: options.claudeReasoningEffort,
      autoCompactWindow: scribeContextLimitFor(info),
      betas: options.claudeMaxContextLength === CLAUDE_1M_CONTEXT_TOKENS ? [CLAUDE_1M_CONTEXT_BETA] : undefined,
      cliSessionId: info.cliSessionId,
      resumeSessionAt: info.resumeAt,
      env: options.env as Record<string, string | undefined>,
      // A remote host resolves `claude` itself, from its own settings.
      claudeBinary: info.hostId ? "claude" : options.claudeBinary || machineSettingsFor(null).claudeBinary || undefined,
      ...(nodeHost
        ? {
            spawnProcess: claudeNodeSpawner(info, options.reattachHostProcess, {
              start: (spawnOptions) => {
                this.recordLaunchInstructions(info, sdkInstructions);
                return this.startHostProcess(nodeHost, info, spawnOptions);
              },
              persist: () => this.persistState(),
            }),
            reattach: !!options.reattachHostProcess,
          }
        : {}),
      recorder: this.recorder,
      pluginDirs: options.pluginDirs,
      allowedTools: options.allowedTools,
      instructions: sdkInstructions || undefined,
      debugFile: info.sdkDebugLogPath,
      onBackendExit: (error) => this.markClaudeSdkExited(sessionId, adapter, error),
    });
    this.claudeSdkAdapters.set(sessionId, adapter);

    this.onClaudeSdkAdapter?.(sessionId, adapter, "claude-sdk");

    const started = await adapter.started;
    if (this.claudeSdkAdapters.get(sessionId) !== adapter || info.state !== "starting") return;
    if (!started) {
      this.markClaudeSdkExited(sessionId, adapter, adapter.startError ?? "Claude did not start");
      return;
    }
    info.state = "connected";
    this.persistState();
    console.log(`[cli-launcher] Claude SDK session ${sessionTag(sessionId)} started`);
  }

  /**
   * Record that the current Claude process failed to start or ended unexpectedly.
   * The saved conversation ID is kept so a relaunch resumes the same conversation;
   * relaunch policy (and its failure cap) stays with the bridge. A conversation
   * Claude cannot find on the session's machine (its host was replaced, say) is
   * never coming back, so the session moves on to a fresh one.
   */
  private markClaudeSdkExited(sessionId: string, adapter: SdkSlotAdapter, error: string): void {
    const info = this.sessions.get(sessionId);
    if (!info || this.claudeSdkAdapters.get(sessionId) !== adapter || info.state === "exited") return;
    info.state = "exited";
    info.exitCode = 1;
    this.launchFailures.set(sessionId, error);
    const conversationLost = !!info.cliSessionId && isMissingClaudeConversationError(error);
    if (conversationLost) {
      info.cliSessionId = undefined;
      this.noteRecovery(sessionId, { conversationLost: true });
    }
    this.persistState();
    console.error(`[cli-launcher] ${info.backendType} session ${sessionTag(sessionId)} exited: ${error}`);
    if (!conversationLost) return;
    console.warn(
      `[cli-launcher] Claude conversation of session ${sessionTag(sessionId)} is gone; continuing in a fresh conversation`,
    );
    // After the bridge has handled this disconnect.
    setTimeout(() => this.onConversationLost?.(sessionId), 0);
  }

  /** Start an Antigravity session (see `cli-launcher-antigravity.ts`); it resumes its conversation in a fresh process. */
  private async spawnAntigravity(sessionId: string, info: SdkSessionInfo, options: LaunchOptions): Promise<void> {
    // Neither an agy process left from before a restart nor the current one may run beside the new one.
    options.reattachHostProcess?.kill("SIGTERM");
    await this.claudeSdkAdapters.get(sessionId)?.disconnect();
    await userContentService.syncMachine(info.hostId, `launch of session ${sessionTag(sessionId)}`);
    const instructions = this.buildInstructions(info, "antigravity", options.extraInstructions);
    recordAntigravityInstructions(info, instructions);
    info.state = "starting";
    const nodeHost = this.nodeHostForLaunch(info, { ...options, reattachHostProcess: undefined });
    const adapter = await launchAntigravity({
      sessionId,
      cwd: info.cwd,
      model: options.model,
      permissionMode: options.permissionMode,
      cliSessionId: info.cliSessionId,
      instructions,
      env: options.env ?? {},
      ...(nodeHost ? { startOnNode: (spawnOptions) => this.startHostProcess(nodeHost, info, spawnOptions) } : {}),
      recorder: this.recorder,
      onBackendExit: (exited, error) => this.markClaudeSdkExited(sessionId, exited, error),
    });
    this.claudeSdkAdapters.set(sessionId, adapter);
    this.onClaudeSdkAdapter?.(sessionId, adapter, "antigravity");
    const started = await adapter.started;
    if (this.claudeSdkAdapters.get(sessionId) !== adapter || info.state !== "starting") return;
    if (!started)
      return this.markClaudeSdkExited(sessionId, adapter, adapter.startError ?? "Antigravity did not start");
    info.state = "connected";
    this.persistState();
  }

  private async spawnCodex(sessionId: string, info: SdkSessionInfo, options: LaunchOptions): Promise<void> {
    let spawnCmd: string[];
    let spawnEnv: Record<string, string | undefined>;
    let spawnCwd: string | undefined;
    let sandboxMode: "read-only" | "workspace-write" | "danger-full-access" | undefined;
    let reasoningSummary: "auto" | "concise" | "detailed" | undefined;
    let instructionContext: import("./codex-instruction-snapshot.js").CodexInstructionContext | undefined;
    let userDeveloperInstructions: string | undefined;
    /** Set when the host prepared this launch; the process then runs there. */
    let remoteLaunchId: string | undefined;
    const nodeHost = this.nodeHostForLaunch(info, options);
    // The user's instructions and skills, delivered to this machine before the process reads them.
    await userContentService.syncMachine(info.hostId, `launch of session ${sessionTag(sessionId)}`);
    try {
      // A Scribe works within the context Settings give Scribes.
      const limited = {
        ...options,
        codexMaxContextLength: scribeContextLimitFor(info) ?? options.codexMaxContextLength,
      };
      // A remote host prepares Codex with its own settings; here, this machine's apply.
      const codexOptions = info.hostId
        ? limited
        : { ...limited, codexBinary: options.codexBinary || machineSettingsFor(null).codexBinary || undefined };
      const launchInfo = {
        cwd: info.cwd,
        cliSessionId: info.cliSessionId,
        isOrchestrator: info.isOrchestrator,
        codexLeaderCompactionMode: info.codexLeaderCompactionMode,
        codexLeaderRecycleThresholdTokens: info.codexLeaderRecycleThresholdTokens,
        codexLeaderRecycleLineage: info.codexLeaderRecycleLineage,
      };
      let spawnSpec: Awaited<ReturnType<typeof prepareCodexSpawn>>;
      if (info.hostId) {
        // The host prepares the launch with its own Codex binary, home and configuration.
        const links = this.remoteHosts?.links;
        if (!links) throw new Error(`Remote hosts are not available on this server; cannot run on host ${info.hostId}`);
        const prepared = await links.request(
          info.hostId,
          { kind: "prepare_codex", sessionId, info: launchInfo, options: codexOptions },
          REMOTE_CODEX_PREPARE_TIMEOUT_MS,
        );
        remoteLaunchId = prepared.launchId;
        spawnSpec = {
          ...(prepared.adapterSettings as Omit<typeof spawnSpec, "spawnCmd" | "spawnEnv" | "spawnCwd">),
          spawnCmd: ["codex"],
          spawnEnv: {},
          spawnCwd: info.cwd,
        };
      } else {
        spawnSpec = await prepareCodexSpawn(sessionId, launchInfo, codexOptions);
      }
      spawnCmd = spawnSpec.spawnCmd;
      spawnEnv = spawnSpec.spawnEnv;
      spawnCwd = spawnSpec.spawnCwd;
      sandboxMode = spawnSpec.sandboxMode;
      reasoningSummary = spawnSpec.reasoningSummary;
      instructionContext = spawnSpec.instructionContext;
      userDeveloperInstructions = spawnSpec.userDeveloperInstructions;
      info.codexContextWindowDiagnostics = spawnSpec.contextWindowDiagnostics;
      if (typeof spawnSpec.codexLeaderRecycleThresholdTokens === "number") {
        info.codexLeaderRecycleThresholdTokens = spawnSpec.codexLeaderRecycleThresholdTokens;
      } else {
        delete info.codexLeaderRecycleThresholdTokens;
      }
    } catch (err) {
      if (err instanceof MissingCodexBinaryError) {
        console.error(`[cli-launcher] ${err.message}`);
        this.launchFailures.set(sessionId, err.message);
        info.state = "exited";
        info.exitCode = 127;
        this.persistState();
        return;
      }
      if (info.hostId) {
        // The host is away or could not prepare Codex; the next message relaunches the session,
        // and a process to take over waits for the host to connect again.
        if (options.reattachHostProcess) this.hostTakeovers.putBack(sessionId, options.reattachHostProcess);
        const message = err instanceof Error ? err.message : String(err);
        console.error(
          `[cli-launcher] Could not prepare Codex on host for session ${sessionTag(sessionId)}: ${message}`,
        );
        this.launchFailures.set(sessionId, `Could not prepare Codex on the host: ${message}`);
        info.state = "exited";
        info.exitCode = 1;
        this.persistState();
        return;
      }
      throw err;
    }

    const isContainerized = !!options.containerId;

    console.log(
      `[cli-launcher] Spawning Codex session ${sessionTag(sessionId)}${isContainerized ? " (container)" : ""}: ` +
        sanitizeSpawnArgsForLog(spawnCmd),
    );

    let proc: ReturnType<typeof Bun.spawn>;
    let tookOver = false;
    try {
      serverWorkAdmission.assertOpen();
      const reattach = liveTakeover(sessionId, options.reattachHostProcess);
      tookOver = !!reattach;
      proc = nodeHost
        ? remoteSubprocess(
            reattach ??
              this.startHostProcess(
                nodeHost,
                info,
                remoteLaunchId
                  ? { command: "codex", args: [], env: {}, preparedLaunchId: remoteLaunchId }
                  : { command: spawnCmd[0]!, args: spawnCmd.slice(1), cwd: spawnCwd, env: spawnEnv },
              ),
          )
        : Bun.spawn(spawnCmd, {
            cwd: spawnCwd,
            env: spawnEnv,
            stdin: "pipe",
            stdout: "pipe",
            stderr: "pipe",
          });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[cli-launcher] Failed to spawn Codex for session ${sessionTag(sessionId)}: ${msg}`);
      info.state = "exited";
      info.exitCode = 1;
      this.persistState();
      throw err;
    }

    info.pid = proc.pid;
    this.processes.set(sessionId, proc);
    if (proc.pid) void this.logCodexProcessSnapshot(sessionId, proc.pid, "spawn");

    // Pipe stderr for debugging (stdout is used for JSON-RPC)
    const stderr = proc.stderr;
    const stderrTail: string[] = [];

    // Create the CodexAdapter which handles JSON-RPC and message translation
    // Pass the raw permission mode — the adapter maps it to Codex's approval policy
    const codexInstructions = this.buildInstructions(info, "codex", options.extraInstructions);
    // Takode's own instructions only: they decide whether a running process is outdated. A
    // taken-over process keeps the ones it started with.
    if (!tookOver) this.recordLaunchInstructions(info, codexInstructions);
    const adapter = new CodexAdapter(proc, sessionId, {
      model: options.model,
      cwd: info.cwd,
      approvalMode: options.permissionMode,
      askPermission: options.askPermission,
      uiMode: options.uiMode,
      threadId: info.cliSessionId,
      requireResumeThreadId: options.requireResumeCliSessionId ? info.cliSessionId : undefined,
      sandbox: sandboxMode,
      reasoningEffort: options.codexReasoningEffort,
      reasoningSummary,
      serviceTier: options.codexServiceTier ?? null,
      recorder: this.recorder ?? undefined,
      instructions: withUserCodexDeveloperInstructions(codexInstructions || undefined, userDeveloperInstructions),
      deliverMcpOAuthCallback: (callbackUrl) => deliverMcpOAuthCallbackOnMachine(info.hostId, callbackUrl),
      recoveryRole: info.isOrchestrator ? "leader" : "standard",
      instructionContext,
      contextImages: info.codexContextImages,
      onContextImagesChange: (state) => {
        info.codexContextImages = state;
        this.persistState();
      },
      failureContextProvider: () => formatStreamTailForError(stderrTail),
      ...(nodeHost
        ? {
            reattach: !!options.reattachHostProcess,
            unansweredServerRequests: options.reattachHostProcess ? info.hostCodexRequests : undefined,
            // Saved so a coordinator that restarts while this process keeps running can answer them.
            onUnansweredServerRequestsChange: (requests) => {
              info.hostCodexRequests = requests;
              this.persistState();
            },
          }
        : {}),
    });
    if (stderr && typeof stderr !== "number") {
      this.pipeStream(sessionId, stderr, "stderr", stderrTail, (text) => adapter.handleProcessStderr(text));
    }

    // Handle init errors — mark session as exited so recovery can relaunch.
    // Preserve cliSessionId for transient startup failures so automatic retry
    // has the same resume target that a later manual Relaunch would use.
    adapter.onInitError((error) => {
      console.error(`[cli-launcher] Codex session ${sessionTag(sessionId)} init failed: ${error}`);
      const session = this.sessions.get(sessionId);
      if (session) {
        session.state = "exited";
        session.exitCode = 1;
        if (!isRecoverableCodexInitError(error)) {
          session.cliSessionId = undefined;
        }
      }
      if (this.processes.get(sessionId) === proc) {
        this.processes.delete(sessionId);
      }
      void terminateKnownProcess(sessionId, this.sessions.get(sessionId), proc.pid, proc, "codex_init_error").catch(
        (err) => {
          console.error(
            `[cli-launcher] Failed to terminate broken Codex process for session ${sessionTag(sessionId)}:`,
            err,
          );
        },
      );
      this.persistState();
    });

    // Notify the WsBridge to attach this adapter
    if (this.onCodexAdapter) {
      this.onCodexAdapter(sessionId, adapter);
    }

    // Mark as connected immediately (no WS handshake needed for stdio)
    info.state = "connected";

    // Monitor process exit
    const spawnedAt = Date.now();
    proc.exited.then((exitCode) => {
      console.log(`[cli-launcher] Codex session ${sessionTag(sessionId)} exited (code=${exitCode})`);

      // Guard against stale exits: if a new process was already spawned
      // (e.g. during relaunch), this exit belongs to the old process.
      // Without this guard, the stale handler stomps state to "exited" and
      // deletes the new process entry — causing zombie sessions where the
      // adapter is alive but the launcher thinks the session is dead.
      if (this.processes.get(sessionId) !== proc) {
        console.log(`[cli-launcher] Ignoring stale Codex exit for session ${sessionTag(sessionId)}`);
        return;
      }

      const session = this.sessions.get(sessionId);
      if (session) {
        session.state = "exited";
        session.exitCode = exitCode;
      }
      this.processes.delete(sessionId);
      this.persistState();
      for (const handler of this.exitHandlers) {
        try {
          handler(sessionId, exitCode);
        } catch {}
      }
    });

    this.persistState();
  }

  /**
   * Return orchestrator identity and instructions for system prompt injection.
   */
  getOrchestratorGuardrails(backend: BackendType = "claude-sdk"): string {
    return renderOrchestratorGuardrails(backend);
  }

  /**
   * Store the CLI's internal session ID (from system.init message).
   * This is needed for --resume on relaunch.
   */
  setCLISessionId(sessionId: string, cliSessionId: string, instructionSnapshot?: CodexInstructionSnapshot): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    applyCodexSessionIdentity(session, cliSessionId, instructionSnapshot);
    this.persistState();
  }

  prepareCodexLeaderRecycle(
    sessionId: string,
    options: { trigger: CodexLeaderRecycleTrigger; tokenUsage?: CodexLeaderRecycleTokenSnapshot },
  ): { ok: boolean; error?: string } {
    const session = this.sessions.get(sessionId);
    if (!session) return { ok: false, error: "Session not found" };
    if (session.backendType !== "codex") return { ok: false, error: "Session is not a Codex session" };
    if (!session.isOrchestrator) return { ok: false, error: "Session is not a Codex leader" };
    if (
      options.trigger !== "manual_recycle" &&
      normalizeCodexLeaderCompactionMode(session.codexLeaderCompactionMode) !== "recycle"
    ) {
      return { ok: false, error: "Automatic Codex leader recycling is disabled for this session" };
    }
    if (session.codexLeaderRecyclePending) return { ok: true };

    const previousCliSessionId = session.cliSessionId;
    const recycleEvent: CodexLeaderRecycleEvent = {
      trigger: options.trigger,
      requestedAt: Date.now(),
      previousCliSessionId,
      ...(options.tokenUsage ? { tokenUsage: options.tokenUsage } : {}),
    };
    const normalizedLineage = appendUniqueCliSessionId(session.codexLeaderRecycleLineage, previousCliSessionId || "");
    normalizedLineage.recycleEvents.push(recycleEvent);
    session.codexLeaderRecycleLineage = normalizedLineage;
    session.codexLeaderRecyclePending = {
      eventIndex: normalizedLineage.recycleEvents.length - 1,
      trigger: options.trigger,
      requestedAt: recycleEvent.requestedAt,
    };
    session.cliSessionId = undefined;
    this.persistState();
    return { ok: true };
  }

  completeCodexLeaderRecycle(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session?.codexLeaderRecyclePending) return;
    session.codexLeaderRecyclePending = null;
    this.persistState();
  }

  /**
   * Kill a session's CLI process and mark the session exited.
   * Codex processes get SIGTERM, then SIGKILL; Claude SDK sessions disconnect
   * their adapter, which ends the Claude process. Returns true if the session
   * was found.
   */
  async kill(sessionId: string): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    if (!session) return false;

    // Takode's own idle stops start a session again to resume its sub-agents; other kills leave it stopped.
    if (session.backendType !== "codex" && !session.killedByIdleManager) {
      this.stoppedBackgroundTasks.stoppingOnPurpose(sessionId);
    }
    const proc = this.processes.get(sessionId);
    if (proc) {
      recordCodexProcessTermination(session, proc.pid, "SIGTERM", "launcher.kill");
      proc.kill("SIGTERM");

      // Wait up to 5s for graceful exit, then force kill
      const exited = await Promise.race([
        proc.exited.then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 5_000)),
      ]);

      if (!exited) {
        console.log(`[cli-launcher] Force-killing session ${sessionTag(sessionId)}`);
        recordCodexProcessTermination(session, proc.pid, "SIGKILL", "launcher.kill");
        proc.kill("SIGKILL");
      }

      this.processes.delete(sessionId);
    }
    this.hostTakeovers.endWaiting(sessionId);
    // A Claude process belongs to the SDK adapter, which ends it on disconnect.
    // Nothing else stops it: it would outlive an archive, and on a remote host
    // keep running with no session.
    await this.claudeSdkAdapters.get(sessionId)?.disconnect();

    // Mark session as exited regardless of whether a subprocess existed.
    session.state = "exited";
    session.exitCode = -1;
    this.persistState();
    return true;
  }

  listSessions(): SdkSessionInfo[] {
    return Array.from(this.sessions.values());
  }

  /**
   * Get a specific session.
   */
  getSession(sessionId: string): SdkSessionInfo | undefined {
    return this.sessions.get(sessionId);
  }

  updateSessionLaunchConfig(sessionId: string, updates: SessionLaunchConfigPatch): SdkSessionInfo | undefined {
    const info = this.sessions.get(sessionId);
    if (!info) return undefined;
    if (applySessionLaunchConfigPatch(info, updates)) this.persistState();
    return info;
  }

  /**
   * Check if a session exists and is alive (not exited).
   */
  isAlive(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    return !!session && session.state !== "exited";
  }

  /**
   * Update the last activity timestamp for a session.
   */
  touchActivity(sessionId: string): void {
    const info = this.sessions.get(sessionId);
    if (info) {
      info.lastActivityAt = Date.now();
      this.persistState();
    }
  }

  /**
   * Update the last human user message timestamp for a session.
   * Only called for direct human input, not programmatic agent/system/herd messages.
   */
  touchUserMessage(sessionId: string, timestamp = Date.now()): void {
    const info = this.sessions.get(sessionId);
    if (info) {
      const normalizedTimestamp = Number.isFinite(timestamp) ? timestamp : Date.now();
      const nextTimestamp = Math.max(info.lastUserMessageAt ?? 0, normalizedTimestamp);
      if (info.lastUserMessageAt === nextTimestamp) return;
      info.lastUserMessageAt = nextTimestamp;
      this.persistState();
    }
  }

  /** Repair a persisted human-activity timestamp from authoritative history. */
  setLastUserMessageAt(sessionId: string, timestamp: number | undefined): void {
    const info = this.sessions.get(sessionId);
    if (!info || info.lastUserMessageAt === timestamp) return;
    info.lastUserMessageAt = timestamp;
    this.persistState();
  }

  /**
   * Update worktree-related fields on a session (e.g. after recreating a
   * worktree for an unarchived session).
   */
  updateWorktree(sessionId: string, updates: WorktreeSessionUpdate): void {
    const info = this.sessions.get(sessionId);
    if (info) {
      Object.assign(info, updates);
      this.persistState();
    }
  }

  /** Remember something Takode rebuilt for a session, until its agent is told (`takeRecovery`). */
  noteRecovery(sessionId: string, facts: SessionRecoveryFacts): void {
    const info = this.sessions.get(sessionId);
    if (!info) return;
    info.pendingRecovery = mergeSessionRecoveryFacts(info.pendingRecovery, facts);
    this.persistState();
  }

  /** What the session's agent still has to be told, cleared because the caller tells it now. */
  takeRecovery(sessionId: string): SessionRecoveryFacts | undefined {
    const info = this.sessions.get(sessionId);
    const facts = info?.pendingRecovery;
    if (!info || !facts) return undefined;
    delete info.pendingRecovery;
    this.persistState();
    return facts;
  }

  setLeaderProfilePortraitId(sessionId: string, portraitId: string): boolean {
    const info = this.sessions.get(sessionId);
    if (!info) return false;
    const changed = info.leaderProfilePortraitId !== portraitId;
    info.leaderProfilePortraitId = portraitId;
    if (changed) this.persistState();
    return true;
  }

  /**
   * Set the archived flag on a session.
   */
  setArchived(sessionId: string, archived: boolean): void {
    const info = this.sessions.get(sessionId);
    if (info) {
      info.archived = archived;
      info.archivedAt = archived ? Date.now() : undefined;
      if (!archived) {
        info.worktreeCleanupStatus = undefined;
        info.worktreeCleanupError = undefined;
        info.worktreeCleanupStartedAt = undefined;
        info.worktreeCleanupFinishedAt = undefined;
      }
      // Clean up herd relationships when a leader is archived
      if (archived && info.isOrchestrator) {
        for (const worker of this.sessions.values()) {
          if (worker.herdedBy === sessionId) {
            worker.herdedBy = undefined;
          }
        }
        this.onHerdChange?.({ type: "membership_changed", leaderId: sessionId });
      }
      // Clean up herd relationship when a worker is archived
      if (archived && info.herdedBy) {
        const leaderId = info.herdedBy;
        info.herdedBy = undefined;
        // Also detach any reviewers attached to this worker (mirrors unherdSession)
        if (info.sessionNum !== undefined) {
          for (const reviewer of this.sessions.values()) {
            if (!reviewer.archived && reviewer.reviewerOf === info.sessionNum && reviewer.herdedBy === leaderId) {
              reviewer.herdedBy = undefined;
            }
          }
        }
        this.onHerdChange?.({ type: "membership_changed", leaderId });
      }
      this.persistState();
    }
  }

  setWorktreeCleanupState(
    sessionId: string,
    updates: {
      status?: "pending" | "done" | "failed";
      error?: string;
      startedAt?: number;
      finishedAt?: number;
    },
  ): void {
    const info = this.sessions.get(sessionId);
    if (!info) return;
    info.worktreeCleanupStatus = updates.status;
    info.worktreeCleanupError = updates.error;
    info.worktreeCleanupStartedAt = updates.startedAt;
    info.worktreeCleanupFinishedAt = updates.finishedAt;
    this.persistState();
  }

  // ─── Cat herding (orchestrator→worker relationships) ─────────────────────

  /**
   * Herd worker sessions under an orchestrator. Each session can only have
   * one leader — if already herded by someone else, it's reported as a conflict.
   * Re-herding by the same orchestrator is idempotent.
   */
  herdSessions(orchId: string, workerIds: string[], options?: { force?: boolean }): HerdSessionsResponse {
    const herded: string[] = [];
    const notFound: string[] = [];
    const conflicts: Array<{ id: string; herder: string }> = [];
    const reassigned: Array<{ id: string; fromLeader: string }> = [];
    const leaders: string[] = [];
    const changedLeaders = new Set<string>();
    const force = options?.force === true;
    for (const wid of workerIds) {
      const worker = this.sessions.get(wid);
      if (!worker) {
        notFound.push(wid);
        continue;
      }
      // Leaders/orchestrators cannot be herded — they are not workers
      if (worker.isOrchestrator) {
        leaders.push(wid);
        continue;
      }
      const attachedReviewers =
        worker.sessionNum === undefined
          ? []
          : Array.from(this.sessions.values()).filter(
              (session) => !session.archived && session.reviewerOf === worker.sessionNum,
            );

      if (worker.herdedBy && worker.herdedBy !== orchId) {
        if (!force) {
          conflicts.push({ id: wid, herder: worker.herdedBy });
          continue;
        }
        this.onHerdChange?.({
          type: "reassigned",
          workerId: wid,
          fromLeaderId: worker.herdedBy,
          toLeaderId: orchId,
          reviewerCount: attachedReviewers.length,
        });
        reassigned.push({ id: wid, fromLeader: worker.herdedBy });
        changedLeaders.add(worker.herdedBy);
      }

      worker.herdedBy = orchId;
      changedLeaders.add(orchId);
      // Reviewers are operationally attached to their parent worker. If the
      // worker changes herd ownership, keep reviewer access aligned so the
      // new leader can actually message/reuse the nested reviewer sessions.
      for (const reviewer of attachedReviewers) {
        if (reviewer.herdedBy && reviewer.herdedBy !== orchId) {
          changedLeaders.add(reviewer.herdedBy);
        }
        reviewer.herdedBy = orchId;
      }
      herded.push(wid);
    }
    if (herded.length > 0) {
      this.persistState();
      for (const leaderId of changedLeaders) {
        this.onHerdChange?.({ type: "membership_changed", leaderId });
      }
    }
    return { herded, notFound, conflicts, reassigned, leaders };
  }

  /**
   * Remove an orchestrator's herding claim from a worker session.
   * Returns true if the relationship existed and was removed.
   */
  unherdSession(orchId: string, workerId: string): boolean {
    const worker = this.sessions.get(workerId);
    if (!worker?.herdedBy || worker.herdedBy !== orchId) return false;
    const attachedReviewers =
      worker.sessionNum === undefined
        ? []
        : Array.from(this.sessions.values()).filter(
            (session) => !session.archived && session.reviewerOf === worker.sessionNum && session.herdedBy === orchId,
          );
    worker.herdedBy = undefined;
    for (const reviewer of attachedReviewers) {
      reviewer.herdedBy = undefined;
    }
    this.persistState();
    this.onHerdChange?.({ type: "membership_changed", leaderId: orchId });
    return true;
  }

  /**
   * Get all sessions herded by a specific orchestrator.
   */
  getHerdedSessions(orchId: string): SdkSessionInfo[] {
    const result: SdkSessionInfo[] = [];
    for (const s of this.sessions.values()) {
      if (s.herdedBy === orchId && !s.archived) result.push(s);
    }
    return result;
  }

  /**
   * Remove a session from the internal map (after kill or cleanup).
   */
  removeSession(sessionId: string) {
    this.sessions.delete(sessionId);
    this.processes.delete(sessionId);
    this.claudeSdkAdapters.delete(sessionId);
    this.sessionEnvs.delete(sessionId);
    knownSessionNums.delete(sessionId);
    this.persistState();
  }

  /**
   * Write a session-auth file to ~/.companion/session-auth/.
   * Keyed by cwd hash + server id so multiple Companion instances sharing
   * the same repo/worktree do not overwrite each other's auth context.
   */
  private async writeSessionAuthFile(cwd: string, sessionId: string, authToken: string, port: number): Promise<void> {
    const authFilePath = getSessionAuthPath(cwd, this.serverId);
    try {
      await mkdir(getSessionAuthDir(), { recursive: true });
      const data = JSON.stringify({ sessionId, authToken, port, serverId: this.serverId }, null, 2);
      await writeFile(authFilePath, data, { mode: 0o600 });
    } catch (err) {
      console.warn(`[cli-launcher] Failed to write session-auth file to ${authFilePath}:`, err);
    }
  }

  /**
   * Remove exited sessions from the list.
   */
  pruneExited(): number {
    let pruned = 0;
    for (const [id, session] of this.sessions) {
      if (session.state === "exited") {
        this.sessions.delete(id);
        this.claudeSdkAdapters.delete(id);
        this.sessionEnvs.delete(id);
        pruned++;
      }
    }
    return pruned;
  }

  /**
   * Kill all sessions.
   */
  async killAll(): Promise<void> {
    const ids = [...this.processes.keys()];
    await Promise.all(ids.map((id) => this.kill(id)));
  }

  logCodexProcessSnapshotForSession(sessionId: string, reason: string): void {
    const info = this.sessions.get(sessionId);
    if (!info || info.backendType !== "codex" || !info.pid) return;
    void this.logCodexProcessSnapshot(sessionId, info.pid, reason);
  }

  private async logCodexProcessSnapshot(sessionId: string, pid: number, reason: string): Promise<void> {
    const lines = await captureProcessSnapshot(pid);
    if (lines.length === 0) {
      console.log(
        `[cli-launcher] Codex process snapshot unavailable for session ${sessionTag(sessionId)} (reason=${reason}, pid=${pid})`,
      );
      return;
    }
    console.log(`[cli-launcher] Codex process snapshot for session ${sessionTag(sessionId)} (${reason}, pid=${pid}):`);
    for (const line of lines) {
      console.log(`[cli-launcher]   ${line}`);
    }
  }

  private async pipeStream(
    sessionId: string,
    stream: ReadableStream<Uint8Array> | null,
    label: "stdout" | "stderr",
    tailLines?: string[],
    onText?: (text: string) => void,
  ): Promise<void> {
    await pipeLauncherStream({
      sessionId,
      stream,
      label,
      tailLines,
      onText,
      getSessionNum: (id) => this.getSessionNum(id),
      codexTokenRefreshNoiseBySession: this.codexTokenRefreshNoiseBySession,
    });
  }
}

/** Whether `promise` settles, either way, within `ms`. */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const elapsed = new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), ms)));
  try {
    return await Promise.race([
      promise.then(
        () => true,
        () => true,
      ),
      elapsed,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Claude Code's error when the conversation to resume is not saved on its machine. */
export function isMissingClaudeConversationError(error: string): boolean {
  return /No conversation found with session ID|Antigravity has no conversation/i.test(error);
}
