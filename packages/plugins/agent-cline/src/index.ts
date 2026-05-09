import {
  shellEscape,
  isWindows,
  normalizeAgentPermissionMode,
  readLastActivityEntry,
  checkActivityLogState,
  getActivityFallbackState,
  recordTerminalActivity,
  DEFAULT_READY_THRESHOLD_MS,
  DEFAULT_ACTIVE_WINDOW_MS,
  type Agent,
  type AgentSessionInfo,
  type AgentLaunchConfig,
  type ActivityDetection,
  type ActivityState,
  type PluginModule,
  type ProjectConfig,
  type RuntimeHandle,
  type Session,
  type WorkspaceHooksConfig,
} from "@aoagents/ao-core";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";

const execFileAsync = promisify(execFile);

// =============================================================================
// Plugin Manifest
// =============================================================================

export const manifest = {
  name: "cline",
  slot: "agent" as const,
  description: "Agent plugin: Cline CLI",
  version: "0.1.0",
  displayName: "Cline",
};

// =============================================================================
// Binary Resolution
// =============================================================================

export async function resolveClineBinary(): Promise<string> {
  if (isWindows()) {
    return resolveClineBinaryWindows();
  }

  try {
    const { stdout } = await execFileAsync("which", ["cline"], { timeout: 10_000 });
    const resolved = stdout.trim();
    if (resolved) return resolved;
  } catch {
    // Not found via which
  }

  const home = homedir();
  const candidates = [
    "/usr/local/bin/cline",
    "/opt/homebrew/bin/cline",
    join(home, ".npm", "bin", "cline"),
    join(home, ".local", "bin", "cline"),
  ];

  for (const candidate of candidates) {
    try {
      await stat(candidate);
      return candidate;
    } catch {
      // Not found at this location
    }
  }

  return "cline";
}

async function resolveClineBinaryWindows(): Promise<string> {
  for (const target of ["cline.cmd", "cline.exe"]) {
    try {
      const { stdout } = await execFileAsync("where.exe", [target], {
        timeout: 10_000,
        windowsHide: true,
      });
      const first = stdout.split(/\r?\n/).find((line) => line.trim().length > 0);
      if (first) return first.trim();
    } catch {
      // Not on PATH
    }
  }

  const appData = process.env["APPDATA"];
  const home = homedir();
  const candidates = [
    appData ? join(appData, "npm", "cline.cmd") : null,
    appData ? join(appData, "npm", "cline.exe") : null,
    join(home, ".npm", "bin", "cline.cmd"),
  ].filter((p): p is string => p !== null);

  for (const candidate of candidates) {
    try {
      await stat(candidate);
      return candidate;
    } catch {
      // Not at this location
    }
  }

  return "cline";
}

// =============================================================================
// Agent Implementation
// =============================================================================

function formatLaunchCommand(parts: string[]): string {
  const cmd = parts.join(" ");
  return isWindows() ? `& ${cmd}` : cmd;
}

function createClineAgent(): Agent {
  let resolvedBinary: string | null = null;
  let resolvingBinary: Promise<string> | null = null;

  return {
    name: "cline",
    processName: "cline",

    getLaunchCommand(config: AgentLaunchConfig): string {
      const binary = resolvedBinary ?? "cline";
      const parts: string[] = [shellEscape(binary)];

      const permissionMode = normalizeAgentPermissionMode(config.permissions);
      if (permissionMode === "permissionless" || permissionMode === "auto-edit") {
        parts.push("--yes");
      }

      if (config.model) {
        parts.push("--model", shellEscape(config.model));
      }

      if (config.systemPromptFile) {
        parts.push("--system-prompt-file", shellEscape(config.systemPromptFile));
      } else if (config.systemPrompt) {
        parts.push("--system-prompt", shellEscape(config.systemPrompt));
      }

      if (config.prompt) {
        parts.push("--", shellEscape(config.prompt));
      }

      return formatLaunchCommand(parts);
    },

    getEnvironment(config: AgentLaunchConfig): Record<string, string> {
      const env: Record<string, string> = {};
      env["AO_SESSION_ID"] = config.sessionId;
      if (config.issueId) {
        env["AO_ISSUE_ID"] = config.issueId;
      }
      return env;
    },

    detectActivity(terminalOutput: string): ActivityState {
      if (!terminalOutput.trim()) return "idle";

      const lines = terminalOutput.trim().split("\n");
      const lastLine = lines[lines.length - 1]?.trim() ?? "";

      const tail = lines.slice(-5).join("\n");
      if (/\(Y\)es.*\(N\)o/i.test(tail)) return "waiting_input";
      if (/approve/i.test(tail) && /\?/.test(tail)) return "waiting_input";
      if (/allow.*tool/i.test(tail)) return "waiting_input";
      if (/proceed\?/i.test(tail)) return "waiting_input";
      if (/permission/i.test(tail) && /\?/.test(tail)) return "waiting_input";

      if (/^[>$#]\s*$/.test(lastLine)) return "idle";
      if (/^cline>\s*$/.test(lastLine)) return "idle";

      return "active";
    },

    async getActivityState(
      session: Session,
      readyThresholdMs?: number,
    ): Promise<ActivityDetection | null> {
      const threshold = readyThresholdMs ?? DEFAULT_READY_THRESHOLD_MS;

      const exitedAt = new Date();
      if (!session.runtimeHandle) return { state: "exited", timestamp: exitedAt };
      const running = await this.isProcessRunning(session.runtimeHandle);
      if (!running) return { state: "exited", timestamp: exitedAt };

      if (!session.workspacePath) return null;

      const activityResult = await readLastActivityEntry(session.workspacePath);
      const activityState = checkActivityLogState(activityResult);
      if (activityState) return activityState;

      const activeWindowMs = Math.min(DEFAULT_ACTIVE_WINDOW_MS, threshold);
      const fallback = getActivityFallbackState(activityResult, activeWindowMs, threshold);
      if (fallback) return fallback;

      return null;
    },

    async recordActivity(session: Session, terminalOutput: string): Promise<void> {
      if (!session.workspacePath) return;
      await recordTerminalActivity(session.workspacePath, terminalOutput, (output) =>
        this.detectActivity(output),
      );
    },

    async isProcessRunning(handle: RuntimeHandle): Promise<boolean> {
      try {
        if (handle.runtimeName === "tmux" && handle.id) {
          if (isWindows()) return false;
          const { stdout: ttyOut } = await execFileAsync(
            "tmux",
            ["list-panes", "-t", handle.id, "-F", "#{pane_tty}"],
            { timeout: 30_000 },
          );
          const ttys = ttyOut
            .trim()
            .split("\n")
            .map((t) => t.trim())
            .filter(Boolean);
          if (ttys.length === 0) return false;

          const { stdout: psOut } = await execFileAsync("ps", ["-eo", "pid,tty,args"], {
            timeout: 30_000,
          });
          const ttySet = new Set(ttys.map((t) => t.replace(/^\/dev\//, "")));
          const processRe = /(?:^|\/)\.?cline\b(?:\s|$)/;
          for (const line of psOut.split("\n")) {
            const cols = line.trimStart().split(/\s+/);
            if (cols.length < 3 || !ttySet.has(cols[1] ?? "")) continue;
            const args = cols.slice(2).join(" ");
            if (processRe.test(args)) {
              return true;
            }
          }
          return false;
        }

        const rawPid = handle.data["pid"];
        const pid = typeof rawPid === "number" ? rawPid : Number(rawPid);
        if (Number.isFinite(pid) && pid > 0) {
          try {
            process.kill(pid, 0);
            return true;
          } catch (err: unknown) {
            if (err instanceof Error && "code" in err && err.code === "EPERM") {
              return true;
            }
            return false;
          }
        }

        return false;
      } catch {
        return false;
      }
    },

    async getSessionInfo(session: Session): Promise<AgentSessionInfo | null> {
      if (!session.workspacePath) return null;
      return {
        summary: "Cline session",
        summaryIsFallback: true,
        agentSessionId: null,
      };
    },

    async getRestoreCommand(_session: Session, _project: ProjectConfig): Promise<string | null> {
      return null;
    },

    async setupWorkspaceHooks(
      _workspacePath: string,
      _config: WorkspaceHooksConfig,
    ): Promise<void> {
      // PATH wrappers are installed by session-manager for all agents.
    },

    async postLaunchSetup(_session: Session): Promise<void> {
      if (!resolvedBinary) {
        if (!resolvingBinary) {
          resolvingBinary = resolveClineBinary();
        }
        try {
          resolvedBinary = await resolvingBinary;
        } finally {
          resolvingBinary = null;
        }
      }
    },
  };
}

// =============================================================================
// Plugin Export
// =============================================================================

export function create(): Agent {
  return createClineAgent();
}

export function detect(): boolean {
  try {
    execFileSync("cline", ["--version"], {
      stdio: "ignore",
      shell: isWindows(),
      windowsHide: true,
      timeout: 5_000,
    });
    return true;
  } catch {
    return false;
  }
}

export default { manifest, create, detect } satisfies PluginModule<Agent>;
