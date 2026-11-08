import { execSync, exec as execCb } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdirSync } from "node:fs";
import { access, mkdir } from "node:fs/promises";
import { join, basename, resolve } from "node:path";
import { GIT_CMD_TIMEOUT, GIT_WORKTREE_ADD_TIMEOUT, SERVER_GIT_CMD } from "./constants.js";
import { captureCreatedWorktreeBranch, type CreatedWorktreeBranch } from "./worktree-branch-retirement.js";
import type { Machine } from "./remote-host/session-machine.js";

const execPromise = promisify(execCb);

// ─── Types ──────────────────────────────────────────────────────────────────

export interface GitRepoInfo {
  repoRoot: string;
  repoName: string;
  currentBranch: string;
  defaultBranch: string;
  isWorktree: boolean;
}

export interface GitBranchInfo {
  name: string;
  isCurrent: boolean;
  isRemote: boolean;
  worktreePath: string | null;
  ahead: number;
  behind: number;
}

export interface GitWorktreeInfo {
  path: string;
  branch: string;
  head: string;
  isMainWorktree: boolean;
  isDirty: boolean;
}

export interface WorktreeCreateResult {
  worktreePath: string;
  /** The conceptual branch the user selected */
  branch: string;
  /** The actual git branch in the worktree (may be e.g. `main-wt-2` for duplicate sessions) */
  actualBranch: string;
  isNew: boolean;
  createdBranch?: CreatedWorktreeBranch;
}

// ─── Paths ──────────────────────────────────────────────────────────────────

// In their own module so `takode node` can use them without loading the rest of this one.
import { WORKTREES_BASE } from "./worktrees-base.js";
export { defaultWorktreesBase, WORKTREES_BASE } from "./worktrees-base.js";

function sanitizeBranch(branch: string): string {
  return branch.replace(/\//g, "--");
}

/** Where a session worktree goes: under `root` (a machine's configured worktree folder) or the default. */
export function worktreeDir(repoName: string, branch: string, root = WORKTREES_BASE): string {
  return join(root, repoName, sanitizeBranch(branch));
}

/** Find a unique directory path by appending a random suffix if needed. */
function findUniquePath(basePath: string): string {
  if (!existsSync(basePath)) return basePath; // sync-ok: session setup, not called during message handling
  for (let attempt = 0; attempt < 100; attempt++) {
    const suffix = Math.floor(1000 + Math.random() * 9000);
    const candidate = `${basePath}-${suffix}`;
    if (!existsSync(candidate)) return candidate; // sync-ok: session setup, not called during message handling
  }
  return `${basePath}-${Date.now()}`;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function git(cmd: string, cwd: string, timeout = GIT_CMD_TIMEOUT): string {
  return execSync(`${SERVER_GIT_CMD} ${cmd}`, {
    // sync-ok: session setup, not called during message handling
    cwd,
    encoding: "utf-8",
    timeout,
    stdio: ["pipe", "pipe", "pipe"],
  }).trim();
}

function gitSafe(cmd: string, cwd: string): string | null {
  try {
    return git(cmd, cwd);
  } catch {
    return null;
  }
}

// ─── Async helpers (non-blocking — for hot paths) ────────────────────────────

/**
 * Run a Git command in `cwd`, on another machine when one is given (see `session-machine.ts`).
 * It is stopped after `GIT_CMD_TIMEOUT` unless `options.timeout` gives another limit.
 */
export async function gitAsync(
  cmd: string,
  cwd: string,
  machine?: Machine,
  options?: { timeout?: number },
): Promise<string> {
  const timeout = options?.timeout ?? GIT_CMD_TIMEOUT;
  if (machine) {
    return (await machine.exec(`${SERVER_GIT_CMD} ${cmd}`, { cwd, timeout })).stdout.trim();
  }
  const { stdout } = await execPromise(`${SERVER_GIT_CMD} ${cmd}`, {
    cwd,
    encoding: "utf-8",
    timeout,
  });
  return stdout.trim();
}

export async function gitSafeAsync(cmd: string, cwd: string, machine?: Machine): Promise<string | null> {
  try {
    return await gitAsync(cmd, cwd, machine);
  } catch {
    return null;
  }
}

/**
 * Whether `cwd` is inside a git work tree on `machine` (this machine when omitted). "not-a-checkout"
 * only when git itself says the directory is outside any repository, such as a helper session on a
 * remote host working in a scratch folder. "unknown" when git could not answer (an unreachable host,
 * a missing directory or git): callers must treat that as unverified, not as no checkout.
 */
export async function gitCheckoutKindAsync(
  cwd: string,
  machine?: Machine,
): Promise<"checkout" | "not-a-checkout" | "unknown"> {
  try {
    return (await gitAsync("rev-parse --is-inside-work-tree", cwd, machine)) === "true" ? "checkout" : "unknown";
  } catch (error) {
    const stderr = String((error as { stderr?: unknown }).stderr ?? "");
    return /not a git repository/i.test(stderr) ? "not-a-checkout" : "unknown";
  }
}

export async function resolveRefAsync(repoRoot: string, ref: string): Promise<string | null> {
  return gitSafeAsync(`rev-parse --verify ${ref}`, repoRoot);
}

export async function countCommitsBetweenAsync(repoRoot: string, baseRef: string, headRef: string): Promise<number> {
  const raw = await gitSafeAsync(`rev-list --count ${baseRef}..${headRef}`, repoRoot);
  if (!raw) return 0;
  const count = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(count) ? count : 0;
}

export async function resetWorktreeToRefAsync(worktreePath: string, ref: string): Promise<string> {
  return gitAsync(`reset --hard ${ref}`, worktreePath);
}

/**
 * Async version of findClosestParentBranch. Uses non-blocking exec
 * to avoid stalling the event loop on NFS.
 */
async function findClosestParentBranchAsync(
  repoRoot: string,
  currentBranch: string,
  machine?: Machine,
): Promise<string | null> {
  // Fast path: name-based match for worktree branches (e.g. "jiayi-wt-4719" → "jiayi")
  const wtMatch = currentBranch.match(/^(.+)-wt-\d+$/);
  if (wtMatch) {
    const parentName = wtMatch[1];
    const exists = await gitSafeAsync(`rev-parse --verify refs/heads/${parentName}`, repoRoot, machine);
    if (exists) return parentName;
  }

  const output = await gitSafeAsync(
    "for-each-ref --format=%(refname:short) --contains=HEAD refs/heads/",
    repoRoot,
    machine,
  );
  if (!output) return null;

  const candidates = output
    .split("\n")
    .map((b) => b.trim())
    .filter((b) => b && b !== currentBranch);
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];

  // Multiple candidates: pick the one closest to HEAD (fewest commits ahead)
  let bestBranch = candidates[0];
  let bestCount = Infinity;
  for (const candidate of candidates) {
    const countStr = await gitSafeAsync(`rev-list --count HEAD..${candidate}`, repoRoot, machine);
    const count = countStr ? parseInt(countStr, 10) : Infinity;
    if (count < bestCount) {
      bestCount = count;
      bestBranch = candidate;
      if (count === 0) break;
    }
  }
  return bestBranch;
}

/** Async version of resolveDefaultBranch. Non-blocking for hot paths. */
export async function resolveDefaultBranchAsync(
  repoRoot: string,
  currentBranch?: string,
  machine?: Machine,
): Promise<string> {
  if (currentBranch && currentBranch !== "HEAD") {
    const closest = await findClosestParentBranchAsync(repoRoot, currentBranch, machine);
    if (closest) return closest;
  }

  const originRef = await gitSafeAsync("symbolic-ref refs/remotes/origin/HEAD", repoRoot, machine);
  if (originRef) {
    return originRef.replace("refs/remotes/origin/", "");
  }
  const branches = (await gitSafeAsync("branch --list main master", repoRoot, machine)) || "";
  if (branches.includes("main")) return "main";
  if (branches.includes("master")) return "master";
  return "main";
}

/**
 * Root commits of the history checked out at `cwd`, or null when it is no Git checkout (or has no
 * commits). Two checkouts are the same repository when these overlap. Walks the whole history.
 */
export async function readRootCommitsAsync(cwd: string): Promise<string[] | null> {
  const roots = await gitSafeAsync("rev-list --max-parents=0 HEAD", cwd);
  return roots ? roots.split("\n").filter(Boolean) : null;
}

/**
 * The top-level directory of the checkout at `cwd` when `branch` is only in this repository, not on
 * `origin` (a repository without a remote, or a branch never pushed); null when origin has it or
 * `cwd` is no checkout. A port to such a branch lands in that checkout instead of being pushed.
 */
export async function readLocalOnlyBranchCheckoutAsync(cwd: string, branch: string): Promise<string | null> {
  const checkoutRoot = await gitSafeAsync("rev-parse --show-toplevel", cwd);
  if (!checkoutRoot) return null;
  const ref = `'refs/remotes/origin/${branch.replace(/'/g, `'\\''`)}'`;
  return (await gitSafeAsync(`rev-parse --verify --quiet ${ref}`, cwd)) === null ? checkoutRoot : null;
}

/** Async version of getRepoInfo. Non-blocking for route handlers. */
export async function getRepoInfoAsync(cwd: string): Promise<GitRepoInfo | null> {
  const toplevel = await gitSafeAsync("rev-parse --show-toplevel", cwd);
  if (!toplevel) return null;

  const currentBranch = (await gitSafeAsync("rev-parse --abbrev-ref HEAD", cwd)) || "HEAD";
  const gitDir = (await gitSafeAsync("rev-parse --git-dir", cwd)) || "";
  const isWorktree = gitDir.includes("/worktrees/");
  const commonDir = isWorktree ? await gitSafeAsync("rev-parse --git-common-dir", cwd) : null;
  const repoRoot = isWorktree && commonDir ? resolve(cwd, commonDir, "..") : toplevel;
  const defaultBranch = await resolveDefaultBranchAsync(repoRoot, currentBranch);

  return {
    repoRoot,
    repoName: basename(repoRoot),
    currentBranch,
    defaultBranch,
    isWorktree,
  };
}

/** Async version of getBranchStatus. Non-blocking for route handlers. */
async function getBranchStatusAsync(repoRoot: string, branchName: string): Promise<{ ahead: number; behind: number }> {
  const raw = await gitSafeAsync(`rev-list --left-right --count origin/${branchName}...${branchName}`, repoRoot);
  if (!raw) return { ahead: 0, behind: 0 };
  const [behind, ahead] = raw.split(/\s+/).map(Number);
  return { ahead: ahead || 0, behind: behind || 0 };
}

/** Async version of listWorktrees. Non-blocking for route handlers. */
async function listWorktreesAsync(repoRoot: string): Promise<GitWorktreeInfo[]> {
  const raw = await gitSafeAsync("worktree list --porcelain", repoRoot);
  if (!raw) return [];

  const worktrees: GitWorktreeInfo[] = [];
  let current: Partial<GitWorktreeInfo> = {};

  for (const line of raw.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (current.path) {
        worktrees.push(current as GitWorktreeInfo);
      }
      current = { path: line.slice(9), isDirty: false, isMainWorktree: false };
    } else if (line.startsWith("HEAD ")) {
      current.head = line.slice(5);
    } else if (line.startsWith("branch ")) {
      current.branch = line.slice(7).replace("refs/heads/", "");
    } else if (line === "bare") {
      current.isMainWorktree = true;
    } else if (line === "") {
      if (worktrees.length === 0 && current.path) {
        current.isMainWorktree = true;
      }
    }
  }
  if (current.path) worktrees.push(current as GitWorktreeInfo);
  return worktrees;
}

/** Async version of listBranches. Non-blocking for route handlers. */
export async function listBranchesAsync(repoRoot: string, opts?: { localOnly?: boolean }): Promise<GitBranchInfo[]> {
  const worktrees = await listWorktreesAsync(repoRoot);
  const worktreeByBranch = new Map<string, string>();
  for (const wt of worktrees) {
    if (wt.branch) worktreeByBranch.set(wt.branch, wt.path);
  }

  const result: GitBranchInfo[] = [];

  // Local branches — skip expensive per-branch ahead/behind counts.
  // Per-session ahead/behind is already provided by refreshGitInfo in ws-bridge.ts.
  const localRaw = await gitSafeAsync("for-each-ref '--format=%(refname:short)%09%(HEAD)' refs/heads/", repoRoot);
  if (localRaw) {
    for (const line of localRaw.split("\n")) {
      if (!line.trim()) continue;
      const [name, head] = line.split("\t");
      const isCurrent = head?.trim() === "*";
      result.push({
        name,
        isCurrent,
        isRemote: false,
        worktreePath: worktreeByBranch.get(name) || null,
        ahead: 0,
        behind: 0,
      });
    }
  }

  // Remote branches (only those without a local counterpart).
  // Skip when localOnly is set — the caller doesn't need them.
  if (!opts?.localOnly) {
    const localNames = new Set(result.map((b) => b.name));
    const remoteRaw = await gitSafeAsync("for-each-ref '--format=%(refname:short)' refs/remotes/origin/", repoRoot);
    if (remoteRaw) {
      for (const line of remoteRaw.split("\n")) {
        const full = line.trim();
        if (!full || full === "origin/HEAD") continue;
        const name = full.replace("origin/", "");
        if (localNames.has(name)) continue;
        result.push({
          name,
          isCurrent: false,
          isRemote: true,
          worktreePath: null,
          ahead: 0,
          behind: 0,
        });
      }
    }
  }

  return result;
}

// ─── Functions ──────────────────────────────────────────────────────────────

/** Async version of gitFetch. Non-blocking for route handlers. */
export async function gitFetchAsync(cwd: string, machine?: Machine): Promise<{ success: boolean; output: string }> {
  try {
    const output = await gitAsync("fetch --prune", cwd, machine);
    return { success: true, output };
  } catch (e: unknown) {
    return { success: false, output: e instanceof Error ? e.message : String(e) };
  }
}

/** Async version of gitPull. Non-blocking for route handlers. */
export async function gitPullAsync(cwd: string, machine?: Machine): Promise<{ success: boolean; output: string }> {
  try {
    const output = await gitAsync("pull", cwd, machine);
    return { success: true, output };
  } catch (e: unknown) {
    return { success: false, output: e instanceof Error ? e.message : String(e) };
  }
}

/** Exported async version of listWorktrees for route handlers. */
export { listWorktreesAsync };

export function getRepoInfo(cwd: string): GitRepoInfo | null {
  const toplevel = gitSafe("rev-parse --show-toplevel", cwd);
  if (!toplevel) return null;

  const currentBranch = gitSafe("rev-parse --abbrev-ref HEAD", cwd) || "HEAD";
  const gitDir = gitSafe("rev-parse --git-dir", cwd) || "";
  // A linked worktree's .git dir is inside the main repo's .git/worktrees/
  const isWorktree = gitDir.includes("/worktrees/");
  const commonDir = isWorktree ? gitSafe("rev-parse --git-common-dir", cwd) : null;
  const repoRoot = isWorktree && commonDir ? resolve(cwd, commonDir, "..") : toplevel;

  const defaultBranch = resolveDefaultBranch(repoRoot, currentBranch);

  return {
    repoRoot,
    repoName: basename(repoRoot),
    currentBranch,
    defaultBranch,
    isWorktree,
  };
}

export function resolveDefaultBranch(repoRoot: string, currentBranch?: string): string {
  // If we know the current branch, try to find the closest parent branch.
  // This handles worktree branches (e.g. jiayi-wt-4719 → jiayi) and
  // feature branches (e.g. feat/x → main) automatically.
  if (currentBranch && currentBranch !== "HEAD") {
    const closest = findClosestParentBranch(repoRoot, currentBranch);
    if (closest) return closest;
  }

  // Fallback: try origin HEAD
  const originRef = gitSafe("symbolic-ref refs/remotes/origin/HEAD", repoRoot);
  if (originRef) {
    return originRef.replace("refs/remotes/origin/", "");
  }
  // Fallback: check if main or master exists
  const branches = gitSafe("branch --list main master", repoRoot) || "";
  if (branches.includes("main")) return "main";
  if (branches.includes("master")) return "master";
  // Last resort
  return "main";
}

/**
 * Find the closest local branch that contains HEAD (i.e. HEAD is an ancestor
 * of the branch tip). This identifies the parent branch from which the current
 * branch was created. Uses a single `git for-each-ref --contains=HEAD` call
 * (~11ms) and only disambiguates with rev-list when multiple candidates exist.
 */
function findClosestParentBranch(repoRoot: string, currentBranch: string): string | null {
  // Fast path: name-based match for worktree branches (e.g. "jiayi-wt-4719" → "jiayi").
  // This runs BEFORE --contains=HEAD because diverged worktrees (with commits ahead of
  // the parent) won't have the parent listed by --contains, which only shows branches
  // whose tip is a descendant of HEAD.
  const wtMatch = currentBranch.match(/^(.+)-wt-\d+$/);
  if (wtMatch) {
    const parentName = wtMatch[1];
    const exists = gitSafe(`rev-parse --verify refs/heads/${parentName}`, repoRoot);
    if (exists) return parentName;
  }

  const output = gitSafe("for-each-ref --format=%(refname:short) --contains=HEAD refs/heads/", repoRoot);
  if (!output) return null;

  const candidates = output
    .split("\n")
    .map((b) => b.trim())
    .filter((b) => b && b !== currentBranch);
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];

  // Multiple candidates: pick the one closest to HEAD (fewest commits ahead)
  let bestBranch = candidates[0];
  let bestCount = Infinity;
  for (const candidate of candidates) {
    const countStr = gitSafe(`rev-list --count HEAD..${candidate}`, repoRoot);
    const count = countStr ? parseInt(countStr, 10) : Infinity;
    if (count < bestCount) {
      bestCount = count;
      bestBranch = candidate;
      if (count === 0) break;
    }
  }
  return bestBranch;
}

export function listBranches(repoRoot: string): GitBranchInfo[] {
  // Get worktree mappings first
  const worktrees = listWorktrees(repoRoot);
  const worktreeByBranch = new Map<string, string>();
  for (const wt of worktrees) {
    if (wt.branch) worktreeByBranch.set(wt.branch, wt.path);
  }

  const result: GitBranchInfo[] = [];

  // Local branches
  const localRaw = gitSafe("for-each-ref '--format=%(refname:short)%09%(HEAD)' refs/heads/", repoRoot);
  if (localRaw) {
    for (const line of localRaw.split("\n")) {
      if (!line.trim()) continue;
      const [name, head] = line.split("\t");
      const isCurrent = head?.trim() === "*";
      const { ahead, behind } = getBranchStatus(repoRoot, name);
      result.push({
        name,
        isCurrent,
        isRemote: false,
        worktreePath: worktreeByBranch.get(name) || null,
        ahead,
        behind,
      });
    }
  }

  // Remote branches (only those without a local counterpart)
  const localNames = new Set(result.map((b) => b.name));
  const remoteRaw = gitSafe("for-each-ref '--format=%(refname:short)' refs/remotes/origin/", repoRoot);
  if (remoteRaw) {
    for (const line of remoteRaw.split("\n")) {
      const full = line.trim();
      if (!full || full === "origin/HEAD") continue;
      const name = full.replace("origin/", "");
      if (localNames.has(name)) continue;
      result.push({
        name,
        isCurrent: false,
        isRemote: true,
        worktreePath: null,
        ahead: 0,
        behind: 0,
      });
    }
  }

  return result;
}

export function listWorktrees(repoRoot: string): GitWorktreeInfo[] {
  const raw = gitSafe("worktree list --porcelain", repoRoot);
  if (!raw) return [];

  const worktrees: GitWorktreeInfo[] = [];
  let current: Partial<GitWorktreeInfo> = {};

  for (const line of raw.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (current.path) {
        worktrees.push(current as GitWorktreeInfo);
      }
      current = { path: line.slice(9), isDirty: false, isMainWorktree: false };
    } else if (line.startsWith("HEAD ")) {
      current.head = line.slice(5);
    } else if (line.startsWith("branch ")) {
      current.branch = line.slice(7).replace("refs/heads/", "");
    } else if (line === "bare") {
      current.isMainWorktree = true;
    } else if (line === "") {
      // End of entry — check if main worktree (first one is always main)
      if (worktrees.length === 0 && current.path) {
        current.isMainWorktree = true;
      }
    }
  }
  // Push last entry
  if (current.path) {
    if (worktrees.length === 0) current.isMainWorktree = true;
    worktrees.push(current as GitWorktreeInfo);
  }

  // Check dirty status for each worktree
  for (const wt of worktrees) {
    wt.isDirty = isWorktreeDirty(wt.path);
  }

  return worktrees;
}

export function ensureWorktree(
  repoRoot: string,
  branchName: string,
  options?: { baseBranch?: string; createBranch?: boolean; forceNew?: boolean },
): WorktreeCreateResult {
  const repoName = basename(repoRoot);

  // Check if a worktree already exists for this branch
  const existing = listWorktrees(repoRoot);
  const found = existing.find((wt) => wt.branch === branchName);

  if (found && !options?.forceNew) {
    // Don't reuse the main worktree — it's the original repo checkout
    if (!found.isMainWorktree) {
      return { worktreePath: found.path, branch: branchName, actualBranch: branchName, isNew: false };
    }
  }

  // Ensure parent directory exists
  mkdirSync(join(WORKTREES_BASE, repoName), { recursive: true });

  // Helper: always generate a unique -wt-XXXX branch and derive the directory
  // path from it so both share the same suffix (e.g. jiayi-wt-8076).
  // This ensures worktrees never check out the user's original branch directly.
  const createWithUniqueBranch = (commitish: string, isNew = false): WorktreeCreateResult => {
    const uniqueBranch = generateUniqueWorktreeBranch(repoRoot, branchName);
    const targetPath = worktreeDir(repoName, uniqueBranch);
    git(`worktree add -b ${uniqueBranch} "${targetPath}" ${commitish}`, repoRoot, GIT_WORKTREE_ADD_TIMEOUT);
    return { worktreePath: targetPath, branch: branchName, actualBranch: uniqueBranch, isNew };
  };

  // A worktree already exists for this branch — create a new uniquely-named
  // branch so multiple sessions can work on the same branch independently.
  if (found) {
    const commitHash = git("rev-parse HEAD", found.path);
    return createWithUniqueBranch(commitHash);
  }

  // Check if branch already exists locally or on remote
  const branchExists = gitSafe(`rev-parse --verify refs/heads/${branchName}`, repoRoot) !== null;
  const remoteBranchExists = gitSafe(`rev-parse --verify refs/remotes/origin/${branchName}`, repoRoot) !== null;

  if (branchExists) {
    const commitHash = git(`rev-parse refs/heads/${branchName}`, repoRoot);
    return createWithUniqueBranch(commitHash);
  }

  if (remoteBranchExists) {
    return createWithUniqueBranch(`origin/${branchName}`);
  }

  if (options?.createBranch !== false) {
    const base = options?.baseBranch || resolveDefaultBranch(repoRoot);
    return createWithUniqueBranch(base, true);
  }

  throw new Error(`Branch "${branchName}" does not exist and createBranch is false`);
}

export async function ensureWorktreeAsync(
  repoRoot: string,
  branchName: string,
  options?: {
    baseBranch?: string;
    createBranch?: boolean;
    forceNew?: boolean;
    /** The machine's folder for session worktrees, instead of `~/.companion/worktrees`. */
    worktreeRoot?: string;
  },
): Promise<WorktreeCreateResult> {
  const repoName = basename(repoRoot);
  const root = options?.worktreeRoot || WORKTREES_BASE;

  const existing = await listWorktreesAsync(repoRoot);
  const found = existing.find((wt) => wt.branch === branchName);

  if (found && !options?.forceNew && !found.isMainWorktree) {
    return { worktreePath: found.path, branch: branchName, actualBranch: branchName, isNew: false };
  }

  await mkdir(join(root, repoName), { recursive: true });

  const createWithUniqueBranch = async (commitish: string, isNew = false): Promise<WorktreeCreateResult> => {
    const uniqueBranch = await generateUniqueWorktreeBranchAsync(repoRoot, branchName);
    const targetPath = worktreeDir(repoName, uniqueBranch, root);
    await gitAsync(`worktree add -b ${uniqueBranch} "${targetPath}" ${commitish}`, repoRoot, undefined, {
      timeout: GIT_WORKTREE_ADD_TIMEOUT,
    });
    const createdBranch = await captureCreatedWorktreeBranch(targetPath, uniqueBranch);
    return { worktreePath: targetPath, branch: branchName, actualBranch: uniqueBranch, isNew, createdBranch };
  };

  if (found) {
    const commitHash = await gitAsync("rev-parse HEAD", found.path);
    return createWithUniqueBranch(commitHash);
  }

  const branchExists = (await gitSafeAsync(`rev-parse --verify refs/heads/${branchName}`, repoRoot)) !== null;
  const remoteBranchExists =
    (await gitSafeAsync(`rev-parse --verify refs/remotes/origin/${branchName}`, repoRoot)) !== null;

  if (branchExists) {
    const commitHash = await gitAsync(`rev-parse refs/heads/${branchName}`, repoRoot);
    return createWithUniqueBranch(commitHash);
  }

  if (remoteBranchExists) {
    return createWithUniqueBranch(`origin/${branchName}`);
  }

  if (options?.createBranch !== false) {
    const base = options?.baseBranch || (await resolveDefaultBranchAsync(repoRoot));
    return createWithUniqueBranch(base, true);
  }

  throw new Error(`Branch "${branchName}" does not exist and createBranch is false`);
}

/** Whether `branchName` is a local branch, or with `remote`, a local or `origin` branch. */
export async function branchExistsAsync(
  repoRoot: string,
  branchName: string,
  options?: { remote?: boolean },
): Promise<boolean> {
  if ((await gitSafeAsync(`rev-parse --verify refs/heads/${branchName}`, repoRoot)) !== null) return true;
  return (
    !!options?.remote && (await gitSafeAsync(`rev-parse --verify refs/remotes/origin/${branchName}`, repoRoot)) !== null
  );
}

/**
 * Generate a unique branch name for a companion-managed worktree.
 * Pattern: `{branch}-wt-{random4digit}` (e.g. `main-wt-8374`).
 * Uses random suffixes to avoid collisions with leftover branches.
 */
export function generateUniqueWorktreeBranch(repoRoot: string, baseBranch: string): string {
  for (let attempt = 0; attempt < 100; attempt++) {
    const suffix = Math.floor(1000 + Math.random() * 9000);
    const candidate = `${baseBranch}-wt-${suffix}`;
    if (
      gitSafe(`rev-parse --verify refs/heads/${candidate}`, repoRoot) === null &&
      gitSafe(`rev-parse --verify refs/companion/archived/${candidate}`, repoRoot) === null
    ) {
      return candidate;
    }
  }
  // Fallback: use timestamp if all random attempts collide (extremely unlikely)
  const candidate = `${baseBranch}-wt-${Date.now()}`;
  if (
    gitSafe(`rev-parse --verify refs/heads/${candidate}`, repoRoot) !== null ||
    gitSafe(`rev-parse --verify refs/companion/archived/${candidate}`, repoRoot) !== null
  ) {
    throw new Error("Could not allocate an unused worktree branch name");
  }
  return candidate;
}

export async function generateUniqueWorktreeBranchAsync(repoRoot: string, baseBranch: string): Promise<string> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const suffix = Math.floor(1000 + Math.random() * 9000);
    const candidate = `${baseBranch}-wt-${suffix}`;
    if (
      (await gitSafeAsync(`rev-parse --verify refs/heads/${candidate}`, repoRoot)) === null &&
      (await gitSafeAsync(`rev-parse --verify refs/companion/archived/${candidate}`, repoRoot)) === null
    ) {
      return candidate;
    }
  }
  const candidate = `${baseBranch}-wt-${Date.now()}`;
  if (
    (await gitSafeAsync(`rev-parse --verify refs/heads/${candidate}`, repoRoot)) !== null ||
    (await gitSafeAsync(`rev-parse --verify refs/companion/archived/${candidate}`, repoRoot)) !== null
  ) {
    throw new Error("Could not allocate an unused worktree branch name");
  }
  return candidate;
}

export function removeWorktree(
  repoRoot: string,
  worktreePath: string,
  options?: { force?: boolean; branchToDelete?: string },
): { removed: boolean; reason?: string } {
  if (!existsSync(worktreePath)) {
    // sync-ok: session setup, not called during message handling
    // Already gone, clean up git's reference
    gitSafe("worktree prune", repoRoot);
    if (options?.branchToDelete) {
      gitSafe(`branch -D ${options.branchToDelete}`, repoRoot);
    }
    return { removed: true };
  }

  if (!options?.force && isWorktreeDirty(worktreePath)) {
    return {
      removed: false,
      reason: "Worktree has uncommitted changes. Use force to remove anyway.",
    };
  }

  try {
    const forceFlag = options?.force ? " --force" : "";
    git(`worktree remove "${worktreePath}"${forceFlag}`, repoRoot);
    // Clean up the companion-managed branch after worktree removal
    if (options?.branchToDelete) {
      gitSafe(`branch -D ${options.branchToDelete}`, repoRoot);
    }
    return { removed: true };
  } catch (e: unknown) {
    return {
      removed: false,
      reason: e instanceof Error ? e.message : String(e),
    };
  }
}

export async function removeWorktreeAsync(
  repoRoot: string,
  worktreePath: string,
  options?: { force?: boolean; branchToDelete?: string },
): Promise<{ removed: boolean; reason?: string }> {
  try {
    await access(worktreePath);
  } catch {
    await gitSafeAsync("worktree prune", repoRoot);
    if (options?.branchToDelete) {
      await gitSafeAsync(`branch -D ${options.branchToDelete}`, repoRoot);
    }
    return { removed: true };
  }

  if (!options?.force && (await isWorktreeDirtyAsync(worktreePath))) {
    return {
      removed: false,
      reason: "Worktree has uncommitted changes. Use force to remove anyway.",
    };
  }

  try {
    const forceFlag = options?.force ? " --force" : "";
    await gitAsync(`worktree remove "${worktreePath}"${forceFlag}`, repoRoot);
    if (options?.branchToDelete) {
      await gitSafeAsync(`branch -D ${options.branchToDelete}`, repoRoot);
    }
    return { removed: true };
  } catch (e: unknown) {
    return {
      removed: false,
      reason: e instanceof Error ? e.message : String(e),
    };
  }
}

export function isWorktreeDirty(worktreePath: string): boolean {
  if (!existsSync(worktreePath)) return false; // sync-ok: session setup, not called during message handling
  const status = gitSafe("status --porcelain", worktreePath);
  return status !== null && status.length > 0;
}

/** Async version of isWorktreeDirty — avoids blocking event loop on NFS. */
export async function isWorktreeDirtyAsync(worktreePath: string): Promise<boolean> {
  try {
    await access(worktreePath);
  } catch {
    return false;
  }
  const status = await gitSafeAsync("status --porcelain", worktreePath);
  return status !== null && status.length > 0;
}

export function gitFetch(cwd: string): { success: boolean; output: string } {
  try {
    const output = git("fetch --prune", cwd);
    return { success: true, output };
  } catch (e: unknown) {
    return { success: false, output: e instanceof Error ? e.message : String(e) };
  }
}

export function gitPull(cwd: string): { success: boolean; output: string } {
  try {
    const output = git("pull", cwd);
    return { success: true, output };
  } catch (e: unknown) {
    return { success: false, output: e instanceof Error ? e.message : String(e) };
  }
}

export function checkoutBranch(cwd: string, branchName: string): void {
  git(`checkout ${branchName}`, cwd);
}

export async function checkoutBranchAsync(cwd: string, branchName: string): Promise<void> {
  await gitAsync(`checkout ${branchName}`, cwd);
}

export function getBranchStatus(repoRoot: string, branchName: string): { ahead: number; behind: number } {
  const raw = gitSafe(`rev-list --left-right --count origin/${branchName}...${branchName}`, repoRoot);
  if (!raw) return { ahead: 0, behind: 0 };
  const [behind, ahead] = raw.split(/\s+/).map(Number);
  return { ahead: ahead || 0, behind: behind || 0 };
}

// ─── Archived branch refs ─────────────────────────────────────────────────────
// Store worktree branch tips as lightweight refs under refs/companion/archived/
// so they don't appear in `git branch` output but can be restored on unarchive.

const ARCHIVED_REF_PREFIX = "refs/companion/archived";

/** Save a branch tip as an archived ref, then delete the branch. */
export function archiveBranch(repoRoot: string, branchName: string): boolean {
  const commitHash = gitSafe(`rev-parse refs/heads/${branchName}`, repoRoot);
  if (!commitHash) return false;
  const ref = `${ARCHIVED_REF_PREFIX}/${branchName}`;
  gitSafe(`update-ref ${ref} ${commitHash}`, repoRoot);
  gitSafe(`branch -D ${branchName}`, repoRoot);
  return true;
}

/** Async version of archiveBranch. */
export async function archiveBranchAsync(repoRoot: string, branchName: string): Promise<boolean> {
  const commitHash = await gitSafeAsync(`rev-parse refs/heads/${branchName}`, repoRoot);
  if (!commitHash) return false;
  const ref = `${ARCHIVED_REF_PREFIX}/${branchName}`;
  await gitSafeAsync(`update-ref ${ref} ${commitHash}`, repoRoot);
  await gitSafeAsync(`branch -D ${branchName}`, repoRoot);
  return true;
}

/** Restore an archived ref as a branch. Returns the commit hash, or null if no archived ref exists. */
export async function restoreArchivedBranchAsync(repoRoot: string, branchName: string): Promise<string | null> {
  const ref = `${ARCHIVED_REF_PREFIX}/${branchName}`;
  const commitHash = await gitSafeAsync(`rev-parse --verify ${ref}`, repoRoot);
  if (!commitHash) return null;
  // Create the branch at the archived commit
  await gitAsync(`branch ${branchName} ${commitHash}`, repoRoot);
  // Clean up the archived ref
  await gitSafeAsync(`update-ref -d ${ref}`, repoRoot);
  return commitHash;
}

/** Delete an archived ref (cleanup on permanent session delete). */
export function deleteArchivedRef(repoRoot: string, branchName: string): void {
  const ref = `${ARCHIVED_REF_PREFIX}/${branchName}`;
  gitSafe(`update-ref -d ${ref}`, repoRoot);
}

export async function deleteArchivedRefAsync(repoRoot: string, branchName: string): Promise<void> {
  const ref = `${ARCHIVED_REF_PREFIX}/${branchName}`;
  await gitSafeAsync(`update-ref -d ${ref}`, repoRoot);
}
