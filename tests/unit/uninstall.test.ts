import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Runs the uninstall option of the installer for this system in a made-up user folder.

const run = promisify(execFile);
const root = join(import.meta.dirname, "../..");
const source = (file: string) => readFileSync(join(root, file), "utf8");
const installer = source("installers/windows/install.ps1");
const server = /\$ServerName = '([^']+)'/.exec(installer)![1]!;
const prefix = /\$env:(\w+?)_DIR\b/.exec(installer)![1]!;
const backup = /\.([\w-]+)\.bak"/.exec(installer)![1]!;
const windows = process.platform === "win32";

let home: string;
let app: string;
const support = () => (windows ? join(home, "AppData", "Roaming") : join(home, "Library", "Application Support"));
const write = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const config = (entry: string) => JSON.stringify({ mcpServers: { other: { command: "x" }, [server]: { command: "node", args: [entry] } }, theme: "dark" });
const read = (file: string) => JSON.parse(readFileSync(file, "utf8")) as { mcpServers: Record<string, unknown>; theme: string };

async function uninstall(): Promise<{ failed: boolean; output: string }> {
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: home, USERPROFILE: home, APPDATA: support(), LOCALAPPDATA: join(home, "AppData", "Local"),
    [`${prefix}_DIR`]: app, [`${prefix}_UNINSTALL`]: "1", [`${prefix}_SKIP_CLI_CLIENTS`]: "1", [`${prefix}_ALLOW_ANY_OS`]: "1",
  };
  const [file, args] = windows
    ? [join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(root, "installers", "windows", "install.ps1")]]
    : ["bash", [join(root, "installers", "macos", "install.sh")]];
  try {
    const { stdout, stderr } = await run(file as string, args as string[], { env });
    return { failed: false, output: stdout + stderr };
  } catch (err) {
    const { stdout, stderr } = err as { stdout: string; stderr: string };
    return { failed: true, output: stdout + stderr };
  }
}

const supported = windows || (process.platform === "darwin" && existsSync(join(root, "installers", "macos", "install.sh")));

describe.skipIf(!supported)("uninstall", () => {
  const claude = () => join(support(), "Claude", "claude_desktop_config.json");
  const cursor = () => join(home, ".cursor", "mcp.json");
  const codex = () => join(home, ".codex", "config.toml");

  beforeEach(() => {
    home = join(realpathSync.native(mkdtempSync(join(tmpdir(), "uninstall-"))), "Müller home");
    app = join(home, "installed app");
    write(join(app, "package.json"), source("package.json"));
    write(join(app, "dist", "index.js"), "");
    mkdirSync(join(app, "output", "empty"), { recursive: true });
    write(join(app, ".env"), "");
  });
  afterEach(() => rmSync(dirname(home), { recursive: true, force: true }));

  it("removes the program and only its own client entries", async () => {
    const entry = join(app, "dist", "index.js");
    write(claude(), config(entry));
    write(cursor(), config(join(home, "source", "dist", "index.js")));
    write(codex(), `[a]\nb = 1\n\n[mcp_servers.${server}]\ncommand = "node"\nargs = [${JSON.stringify(entry)}]\n\n[mcp_servers.${server}.env]\nX = "1"\n\n[mcp_servers.other]\ncommand = "x"\n`);
    const { failed, output } = await uninstall();
    expect(failed, output).toBe(false);
    expect(existsSync(app)).toBe(false);
    expect(read(claude())).toEqual({ mcpServers: { other: { command: "x" } }, theme: "dark" });
    expect(existsSync(`${claude()}.${backup}.bak`)).toBe(true);
    // Another copy, such as one built from source, stays registered.
    expect(Object.keys(read(cursor()).mcpServers)).toEqual(["other", server]);
    const toml = readFileSync(codex(), "utf8");
    expect(toml).not.toContain(server);
    expect(toml).toContain("[a]\nb = 1");
    expect(toml).toContain("[mcp_servers.other]");
  });

  it("keeps files in the output folder", async () => {
    write(join(app, "output", "mine.txt"), "x");
    expect((await uninstall()).failed).toBe(false);
    expect(existsSync(join(app, "output", "mine.txt"))).toBe(true);
    expect(existsSync(join(app, "package.json"))).toBe(false);
  });

  it("deletes nothing in other folders and in source checkouts", async () => {
    mkdirSync(join(app, ".git"));
    expect((await uninstall()).failed).toBe(true);
    rmSync(join(app, ".git"), { recursive: true });
    write(join(app, "package.json"), '{"name": "something-else"}');
    expect((await uninstall()).failed).toBe(true);
    expect(existsSync(join(app, "dist", "index.js"))).toBe(true);
  });
}, 60000);
