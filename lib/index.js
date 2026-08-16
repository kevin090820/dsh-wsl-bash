// dsh-wsl-bash: DSH 独立 WSL 命令工具。
//
// 设计：不替换 ctx.shell（保留 PowerShell 终端），而是注册一个独立的
// `wsl-bash` 工具，直接消费 ctx.subprocess 在 WSL 发行版里执行命令。
// 这样 pwsh 工具（Windows）与 wsl-bash 工具（WSL）并存，互不干扰，
// 也不会触发权限预设服务对 ctx.shell.sandboxMode 的检查。
//
// 已知取舍：
//  - 工具固定走 WSL，无 win:/wsl: 前缀切换（想跑 Windows 就用 pwsh 工具）。
//  - 不做后台任务（第一版从简）。
//  - workdir 通过命令内 `cd` 实现（Windows 盘符路径先翻译成 /mnt/x/...），
//    因为 Node spawn 的 cwd 无法指向 \\wsl$ UNC 路径。
//  - 用 `bash -c` 而非 `bash -lc`：登录 shell 会触发 mesg 产生 stderr 噪音。
//  - HOME 显式设置：WSL 从 Windows 侧继承的 HOME 可能是坏值（如 C:Usersxxx）。
import z from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";

/** 插件身份（cordis 工具插件标准导出）。 */
const name = "dsh-wsl-bash";
const inject = ["tools", "subprocess"];

/** 运行时配置 schema。 */
const Config = z.object({
  distro: z.string().default("Ubuntu-1804"),
  home: z.string().default("/root"),
  timeoutMs: z.number().default(12e4)
});

/**
 * 把 Windows 盘符路径翻译成 WSL 挂载路径：
 *   D:\catkin_ws  -> /mnt/d/catkin_ws
 *   D:/catkin_ws  -> /mnt/d/catkin_ws
 * 非盘符路径（/mnt/...、相对路径）原样返回。
 */
export function toWslPath(path) {
  const match = /^([A-Za-z]):(.*)$/.exec(path);
  if (!match) return path;
  const rest = match[2].replaceAll("\\", "/").replace(/^\/+/, "");
  return `/mnt/${match[1].toLowerCase()}/${rest}`;
}

/**
 * 把一条 bash 命令包成 WSL 执行环境：修 HOME + 切 workdir + 原命令。
 * @param {string} command - 原始命令。
 * @param {string|undefined} workdir - Windows 路径的工作目录（可空）。
 * @param {{home: string}} config - 插件配置。
 * @returns 组装后的单条 bash 命令字符串。
 */
export function wrapCommand(command, workdir, config) {
  const parts = ["export HOME=" + JSON.stringify(config.home)];
  if (workdir) parts.push("cd " + JSON.stringify(toWslPath(workdir)) + " || exit 1");
  parts.push(command);
  return parts.join("; ");
}

/** 渲染命令结果文本：stdout + [stderr] + 退出标记。 */
export function renderResult(result) {
  const out = result.stdout.text;
  const err = result.stderr.text;
  let body = out;
  if (err.length > 0) {
    if (body.length > 0 && !body.endsWith("\n")) body += "\n";
    body += `[stderr]\n${err}`;
  }
  if (body.length === 0) body = "(no output)";
  const markers = [];
  if (result.timedOut) markers.push(`[timed out after ${result.timeoutMs}ms]`);
  if (result.signal !== null) markers.push(`[killed by signal: ${result.signal}]`);
  else if (result.exitCode !== 0) markers.push(`[exit code: ${result.exitCode}]`);
  if (markers.length === 0) return body;
  if (!body.endsWith("\n")) body += "\n";
  return body + markers.join("\n");
}

/**
 * 注册 `wsl-bash` 工具。每个命令：
 *   wsl.exe -d <distro> -- bash -c "export HOME=...; cd /mnt/...; <command>"
 */
function apply(ctx, config = {}) {
  const resolved = Config(config);
  const { distro, home } = resolved;

  ctx.tools.register(defineTool({
    name: "wsl-bash",
    description: "Execute a bash command inside the WSL distro (Windows Subsystem for Linux) and return its stdout/stderr. Commands run in a fresh shell: no state persists between calls — pass `workdir` instead of using `cd`. A Windows drive path in `workdir` (e.g. D:\\catkin_ws) is translated to the WSL mount path (/mnt/d/catkin_ws) automatically. Non-zero exits are reported as `[exit code: N]`. Long output is truncated to its tail.",
    parameters: {
      command: {
        type: "string",
        required: true,
        description: "The bash command to execute inside WSL."
      },
      description: {
        type: "string",
        required: true,
        description: "Clear, concise description of what this command does in active voice, 5-10 words (shown in the UI). Examples: \"ls\" → \"List files in current directory\"; \"git status\" → \"Show working tree status\"."
      },
      workdir: {
        type: "string",
        description: "Working directory for this command (Windows path, e.g. D:\\catkin_ws). Defaults to the session workspace."
      },
      timeoutMs: {
        type: "number",
        description: "Timeout in milliseconds. Defaults to the configured timeout, killed on expiry."
      }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          exitCode: { oneOf: [{ type: "integer" }, { type: "null" }], required: true },
          signal: { oneOf: [{ type: "string" }, { type: "null" }], required: true },
          timedOut: { type: "boolean", required: true },
          aborted: { type: "boolean", required: true },
          timeoutMs: { type: "number", required: true },
          stdout: {
            type: "object",
            additionalProperties: false,
            required: true,
            properties: {
              text: { type: "string", required: true },
              truncated: { type: "boolean", required: true },
              spillPath: { type: "string" }
            }
          },
          stderr: {
            type: "object",
            additionalProperties: false,
            required: true,
            properties: {
              text: { type: "string", required: true },
              truncated: { type: "boolean", required: true },
              spillPath: { type: "string" }
            }
          }
        }
      },
      render: (_args, value) => [{
        type: "text",
        text: renderResult(value)
      }]
    },
    async execute(args, exec) {
      const command = wrapCommand(args.command, args.workdir, { home });
      const timeoutMs = args.timeoutMs ?? resolved.timeoutMs;
      const signal = AbortSignal.timeout(timeoutMs);
      const handle = ctx.subprocess.spawn({
        argv: ["wsl.exe", "-d", distro, "--", "bash", "-c", command],
        cwd: process.cwd(),
        graceMs: 3e3,
        stdio: {
          stdin: "ignore",
          stdout: { maxBytes: 64e3, spill: { maxBytes: 64 * 1024 * 1024 } },
          stderr: { maxBytes: 64e3, spill: { maxBytes: 64 * 1024 * 1024 } }
        },
        signal
      });
      const outcome = await handle.done;
      const { stdout, stderr } = handle.collected;
      const readOut = stdout.readFrom(0);
      const readErr = stderr.readFrom(0);
      return {
        exitCode: outcome.exitCode,
        signal: outcome.signal,
        timedOut: signal.aborted && outcome.exitCode === null,
        aborted: exec.signal.aborted && !signal.aborted,
        timeoutMs,
        stdout: {
          text: readOut.text,
          truncated: readOut.lossy,
          ...readOut.spillPath !== void 0 ? { spillPath: readOut.spillPath } : {}
        },
        stderr: {
          text: readErr.text,
          truncated: readErr.lossy,
          ...readErr.spillPath !== void 0 ? { spillPath: readErr.spillPath } : {}
        }
      };
    }
  }));
}

export { Config, apply, inject, name };
