import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Runs the "prerequisites" part of the Windows installer in Windows PowerShell with the default
// (Restricted) execution policy. winget, node, npm and python are fakes in a temporary folder, so
// nothing is installed.

const installer = join(import.meta.dirname, "../../installers/windows/install.ps1");
const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
const powershell = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

const run = promisify(execFile);

let root: string;
const at = (...parts: string[]) => join(root, ...parts);

function write(file: string, lines: string[]) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, lines.join("\r\n") + "\r\n");
}

/** A program that prints a version. */
const prints = (text: string) => ["@echo off", `echo ${text}`];

async function runPrerequisites() {
  const source = readFileSync(installer, "utf8").replace(/\r\n/g, "\n");
  const start = source.search(/^# -+ prerequisites$/m);
  const end = source.search(/^# -+ download$/m);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  // Keep the PATH of this computer out of the test.
  const block = source.slice(start, end).replaceAll("[Environment]::GetEnvironmentVariable(", "[string]::Concat(");
  write(at("run.txt"), [
    // Without this, PowerShell searches every installed module for each missing program.
    // Get-Command reads only the global setting. The search takes up to a minute in CI.
    "Import-Module Microsoft.PowerShell.Management, Microsoft.PowerShell.Utility",
    "$global:PSModuleAutoLoadingPreference = 'None'",
    "$ErrorActionPreference = 'Stop'",
    "function Write-Step([string]$m) { Write-Host \"STEP $m\" }",
    "function Write-Ok([string]$m) { Write-Host \"OK $m\" }",
    "function Stop-Install([string]$m) { throw \"STOP $m\" }",
    block,
    "Write-Host \"PNPM $($pnpm.Path)\"",
    "Write-Host \"PATH $env:Path\"",
    "Write-Host 'FINISHED'",
  ]);
  const command = `& ([scriptblock]::Create([IO.File]::ReadAllText('${at("run.txt")}')))`;
  // Not spawnSync: blocking the worker for long makes vitest fail.
  const options = {
    encoding: "utf8" as const,
    env: {
      SystemRoot: systemRoot,
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
      ComSpec: join(systemRoot, "System32", "cmd.exe"),
      TEMP: root,
      TMP: root,
      SANDBOX: root,
      USERPROFILE: at("user"),
      APPDATA: at("roaming"),
      LOCALAPPDATA: at("local"),
      ProgramFiles: at("programs"),
      Path: [at("bin"), at("session-only"), join(systemRoot, "System32")].join(";"),
    },
  };
  const args = ["-NoProfile", "-ExecutionPolicy", "Restricted", "-Command", command];
  // A failed run rejects with the same output fields.
  const result = await run(powershell, args, options).catch((error: { stdout: string; stderr: string }) => error);
  return result.stdout + result.stderr;
}

const wingetLog = () => (existsSync(at("winget.log")) ? readFileSync(at("winget.log"), "utf8") : "");

describe.skipIf(process.platform !== "win32")("Windows installer prerequisites", () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "installer-"));
    // winget "installs" Node.js with npm, and npm "installs" pnpm. npm.ps1 must never be used.
    write(at("files", "node.cmd"), prints("v22.11.0"));
    write(at("files", "npm.ps1"), ["throw 'npm.ps1 was used'"]);
    write(at("files", "npm.cmd"), [
      "@echo off",
      "if \"%1\"==\"--version\" (echo 10.9.0& exit /b 0)",
      "echo npm %*>>\"%SANDBOX%\\npm.log\"",
      "mkdir \"%APPDATA%\\npm\" 2>nul",
      "copy /y \"%SANDBOX%\\files\\pnpm.cmd\" \"%APPDATA%\\npm\\pnpm.cmd\" >nul",
    ]);
    write(at("files", "pnpm.cmd"), prints("10.18.0"));
    write(at("bin", "winget.cmd"), [
      "@echo off",
      "if \"%1\"==\"--version\" (echo v1.30.0& exit /b 0)",
      "echo %*>>\"%SANDBOX%\\winget.log\"",
      "echo %* | find \"NodeJS\" >nul || exit /b 1",
      "mkdir \"%ProgramFiles%\\nodejs\" 2>nul",
      "copy /y \"%SANDBOX%\\files\\n*.*\" \"%ProgramFiles%\\nodejs\" >nul",
    ]);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("installs Node.js and pnpm when both are missing", async () => {
    const output = await runPrerequisites();
    expect(output).toContain("OK node 22.11.0");
    expect(output).toContain("OK pnpm 10.18.0");
    expect(output).toContain(`PNPM ${at("roaming", "npm", "pnpm.cmd")}`);
    expect(output).toContain("FINISHED");
    expect(readFileSync(at("npm.log"), "utf8")).toContain("install -g pnpm@10");
  }, 60_000);

  it("replaces a Node.js that is too old", async () => {
    write(at("programs", "nodejs", "node.cmd"), prints("v20.11.1"));
    write(at("session-only", "pnpm.cmd"), prints("10.18.0"));
    expect(await runPrerequisites()).toContain("OK node 22.11.0");
  }, 60_000);

  it("does not accept the Microsoft Store placeholder as Python, and keeps the session PATH", async () => {
    write(at("bin", "node.cmd"), prints("v22.11.0"));
    write(at("session-only", "pnpm.cmd"), prints("10.18.0"));
    write(at("bin", "python.cmd"), ["@echo off", "echo Python was not found 1>&2", "exit /b 9009"]);
    const output = await runPrerequisites();
    expect(output).toContain("FINISHED");
    expect(output).toContain(at("session-only"));
    expect(wingetLog()).toContain("Python.Python.3.12");
    expect(wingetLog()).not.toContain("NodeJS");
  }, 60_000);

  it("stops with a clear message when Node.js cannot be installed", async () => {
    rmSync(at("bin", "winget.cmd"));
    const output = await runPrerequisites();
    expect(output).toContain("STOP Node.js 20.12+ is required");
    expect(output).not.toContain("FINISHED");
  }, 60_000);
});
