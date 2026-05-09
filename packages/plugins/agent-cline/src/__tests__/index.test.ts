import { describe, it, expect, vi, beforeEach } from "vitest";
import { createActivitySignal, type Session, type RuntimeHandle, type AgentLaunchConfig } from "@aoagents/ao-core";

const { mockReadLastActivityEntry, mockRecordTerminalActivity } = vi.hoisted(() => ({
  mockReadLastActivityEntry: vi.fn().mockResolvedValue(null),
  mockRecordTerminalActivity: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@aoagents/ao-core", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    readLastActivityEntry: mockReadLastActivityEntry,
    recordTerminalActivity: mockRecordTerminalActivity,
  };
});

const { mockExecFileAsync, mockExecFileSync } = vi.hoisted(() => ({
  mockExecFileAsync: vi.fn(),
  mockExecFileSync: vi.fn(),
}));

vi.mock("node:child_process", () => {
  const fn = Object.assign((..._args: unknown[]) => {}, {
    [Symbol.for("nodejs.util.promisify.custom")]: mockExecFileAsync,
  });
  return {
    execFile: fn,
    execFileSync: mockExecFileSync,
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    stat: vi.fn().mockRejectedValue(new Error("ENOENT")),
  };
});

import { create, manifest, default as defaultExport, detect } from "../index.js";

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: "test-1",
    projectId: "test-project",
    status: "working",
    activity: "active",
    activitySignal: createActivitySignal("valid", {
      activity: "active",
      timestamp: new Date(),
      source: "native",
    }),
    createdAt: new Date(),
    runtimeHandle: {
      runtimeName: "tmux",
      id: "ao-test-1",
      data: {},
    },
    workspacePath: "/tmp/test-workspace",
    ...overrides,
  };
}

function makeLaunchConfig(overrides: Partial<AgentLaunchConfig> = {}): AgentLaunchConfig {
  return {
    sessionId: "test-1",
    projectId: "test-project",
    prompt: "Fix the bug",
    ...overrides,
  };
}

describe("agent-cline", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("manifest", () => {
    it("has correct name and slot", () => {
      expect(manifest.name).toBe("cline");
      expect(manifest.slot).toBe("agent");
    });
  });

  describe("default export", () => {
    it("satisfies PluginModule shape", () => {
      expect(defaultExport.manifest).toBe(manifest);
      expect(typeof defaultExport.create).toBe("function");
      expect(typeof defaultExport.detect).toBe("function");
    });
  });

  describe("create()", () => {
    it("returns an Agent with correct name", () => {
      const agent = create();
      expect(agent.name).toBe("cline");
      expect(agent.processName).toBe("cline");
    });
  });

  describe("detect()", () => {
    it("returns true when cline binary exists", () => {
      mockExecFileSync.mockReturnValue("");
      expect(detect()).toBe(true);
    });

    it("returns false when cline binary is not found", () => {
      mockExecFileSync.mockImplementation(() => {
        throw new Error("ENOENT");
      });
      expect(detect()).toBe(false);
    });
  });

  describe("getLaunchCommand", () => {
    it("generates basic command with prompt", () => {
      const agent = create();
      const cmd = agent.getLaunchCommand(makeLaunchConfig());
      expect(cmd).toContain("cline");
      expect(cmd).toContain("Fix the bug");
    });

    it("adds --yes for permissionless mode", () => {
      const agent = create();
      const cmd = agent.getLaunchCommand(makeLaunchConfig({ permissions: "permissionless" }));
      expect(cmd).toContain("--yes");
    });

    it("adds --yes for auto-edit mode", () => {
      const agent = create();
      const cmd = agent.getLaunchCommand(makeLaunchConfig({ permissions: "auto-edit" }));
      expect(cmd).toContain("--yes");
    });

    it("does not add --yes for suggest mode", () => {
      const agent = create();
      const cmd = agent.getLaunchCommand(makeLaunchConfig({ permissions: "suggest" }));
      expect(cmd).not.toContain("--yes");
    });

    it("includes model flag", () => {
      const agent = create();
      const cmd = agent.getLaunchCommand(makeLaunchConfig({ model: "claude-sonnet-4-6-20250514" }));
      expect(cmd).toContain("--model");
      expect(cmd).toContain("claude-sonnet-4-6-20250514");
    });

    it("includes system prompt file flag", () => {
      const agent = create();
      const cmd = agent.getLaunchCommand(
        makeLaunchConfig({ systemPromptFile: "/tmp/prompt.md" }),
      );
      expect(cmd).toContain("--system-prompt-file");
      expect(cmd).toContain("/tmp/prompt.md");
    });

    it("includes inline system prompt flag", () => {
      const agent = create();
      const cmd = agent.getLaunchCommand(
        makeLaunchConfig({ systemPrompt: "You are a helpful agent" }),
      );
      expect(cmd).toContain("--system-prompt");
      expect(cmd).toContain("You are a helpful agent");
    });
  });

  describe("getEnvironment", () => {
    it("sets AO_SESSION_ID", () => {
      const agent = create();
      const env = agent.getEnvironment(makeLaunchConfig());
      expect(env["AO_SESSION_ID"]).toBe("test-1");
    });

    it("sets AO_ISSUE_ID when provided", () => {
      const agent = create();
      const env = agent.getEnvironment(makeLaunchConfig({ issueId: "ISSUE-42" }));
      expect(env["AO_ISSUE_ID"]).toBe("ISSUE-42");
    });
  });

  describe("detectActivity", () => {
    it("returns idle for empty output", () => {
      const agent = create();
      expect(agent.detectActivity("")).toBe("idle");
      expect(agent.detectActivity("   ")).toBe("idle");
    });

    it("returns waiting_input for approval prompts", () => {
      const agent = create();
      expect(agent.detectActivity("(Y)es / (N)o")).toBe("waiting_input");
      expect(agent.detectActivity("Approve this change?")).toBe("waiting_input");
      expect(agent.detectActivity("Allow tool execution?")).toBe("waiting_input");
      expect(agent.detectActivity("Do you want to proceed?")).toBe("waiting_input");
    });

    it("returns idle for shell prompts", () => {
      const agent = create();
      expect(agent.detectActivity("> ")).toBe("idle");
      expect(agent.detectActivity("$ ")).toBe("idle");
      expect(agent.detectActivity("cline> ")).toBe("idle");
    });

    it("returns active for normal output", () => {
      const agent = create();
      expect(agent.detectActivity("Writing file src/index.ts...")).toBe("active");
      expect(agent.detectActivity("Running tests...")).toBe("active");
    });
  });

  describe("getActivityState", () => {
    it("returns exited when no runtime handle", async () => {
      const agent = create();
      const session = makeSession({ runtimeHandle: undefined });
      const result = await agent.getActivityState(session);
      expect(result?.state).toBe("exited");
    });

    it("returns exited when process is not running", async () => {
      const agent = create();
      mockExecFileAsync.mockRejectedValue(new Error("no session"));
      const session = makeSession();
      const result = await agent.getActivityState(session);
      expect(result?.state).toBe("exited");
    });

    it("returns waiting_input from activity JSONL", async () => {
      const agent = create();
      mockExecFileAsync.mockImplementation((_cmd: string, args: string[]) => {
        if (args.includes("list-panes")) return { stdout: "/dev/ttys001\n" };
        if (args.includes("-eo"))
          return { stdout: "12345 ttys001 /usr/local/bin/cline --yes\n" };
        return { stdout: "" };
      });
      mockReadLastActivityEntry.mockResolvedValue({
        entry: { state: "waiting_input", ts: Date.now(), source: "terminal" },
        modifiedAt: new Date(),
      });
      const session = makeSession();
      const result = await agent.getActivityState(session);
      expect(result?.state).toBe("waiting_input");
    });

    it("returns null when no activity data available", async () => {
      const agent = create();
      mockExecFileAsync.mockImplementation((_cmd: string, args: string[]) => {
        if (args.includes("list-panes")) return { stdout: "/dev/ttys001\n" };
        if (args.includes("-eo"))
          return { stdout: "12345 ttys001 /usr/local/bin/cline --yes\n" };
        return { stdout: "" };
      });
      mockReadLastActivityEntry.mockResolvedValue(null);
      const session = makeSession();
      const result = await agent.getActivityState(session);
      expect(result).toBeNull();
    });
  });

  describe("recordActivity", () => {
    it("delegates to recordTerminalActivity", async () => {
      const agent = create();
      const session = makeSession();
      await agent.recordActivity!(session, "some output");
      expect(mockRecordTerminalActivity).toHaveBeenCalledWith(
        "/tmp/test-workspace",
        "some output",
        expect.any(Function),
      );
    });

    it("skips when no workspacePath", async () => {
      const agent = create();
      const session = makeSession({ workspacePath: undefined });
      await agent.recordActivity!(session, "some output");
      expect(mockRecordTerminalActivity).not.toHaveBeenCalled();
    });
  });

  describe("isProcessRunning", () => {
    it("returns true when cline process found on tmux TTY", async () => {
      const agent = create();
      mockExecFileAsync.mockImplementation((_cmd: string, args: string[]) => {
        if (args.includes("list-panes")) return { stdout: "/dev/ttys001\n" };
        if (args.includes("-eo"))
          return { stdout: "12345 ttys001 /usr/local/bin/cline --yes Fix bug\n" };
        return { stdout: "" };
      });
      const handle: RuntimeHandle = { runtimeName: "tmux", id: "ao-test-1", data: {} };
      expect(await agent.isProcessRunning(handle)).toBe(true);
    });

    it("returns false when no matching process on TTY", async () => {
      const agent = create();
      mockExecFileAsync.mockImplementation((_cmd: string, args: string[]) => {
        if (args.includes("list-panes")) return { stdout: "/dev/ttys001\n" };
        if (args.includes("-eo")) return { stdout: "12345 ttys001 /usr/bin/node server.js\n" };
        return { stdout: "" };
      });
      const handle: RuntimeHandle = { runtimeName: "tmux", id: "ao-test-1", data: {} };
      expect(await agent.isProcessRunning(handle)).toBe(false);
    });

    it("returns true via PID signal-0 check", async () => {
      const agent = create();
      const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
      const handle: RuntimeHandle = { runtimeName: "process", id: "p-1", data: { pid: 9999 } };
      expect(await agent.isProcessRunning(handle)).toBe(true);
      killSpy.mockRestore();
    });

    it("returns true when EPERM (process exists but owned by another user)", async () => {
      const agent = create();
      const epermError = Object.assign(new Error("EPERM"), { code: "EPERM" });
      const killSpy = vi.spyOn(process, "kill").mockImplementation(() => {
        throw epermError;
      });
      const handle: RuntimeHandle = { runtimeName: "process", id: "p-1", data: { pid: 9999 } };
      expect(await agent.isProcessRunning(handle)).toBe(true);
      killSpy.mockRestore();
    });

    it("returns false when process does not exist", async () => {
      const agent = create();
      const esrchError = Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      const killSpy = vi.spyOn(process, "kill").mockImplementation(() => {
        throw esrchError;
      });
      const handle: RuntimeHandle = { runtimeName: "process", id: "p-1", data: { pid: 9999 } };
      expect(await agent.isProcessRunning(handle)).toBe(false);
      killSpy.mockRestore();
    });
  });

  describe("getSessionInfo", () => {
    it("returns fallback summary", async () => {
      const agent = create();
      const session = makeSession();
      const info = await agent.getSessionInfo(session);
      expect(info?.summary).toBe("Cline session");
      expect(info?.summaryIsFallback).toBe(true);
    });

    it("returns null when no workspacePath", async () => {
      const agent = create();
      const session = makeSession({ workspacePath: undefined });
      const info = await agent.getSessionInfo(session);
      expect(info).toBeNull();
    });
  });

  describe("getRestoreCommand", () => {
    it("returns null (cline does not support resume)", async () => {
      const agent = create();
      const session = makeSession();
      const cmd = await agent.getRestoreCommand(session, {} as ProjectConfig);
      expect(cmd).toBeNull();
    });
  });
});
