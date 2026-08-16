// dsh-wsl-bash 单元测试：验证路径翻译、命令包装、结果渲染逻辑。
// 不依赖真实 WSL —— 纯函数测试，任何机器可跑。
import { test } from "node:test";
import assert from "node:assert/strict";
import { toWslPath, wrapCommand, renderResult } from "../lib/index.js";

const config = { home: "/root" };

// ── toWslPath ──────────────────────────────────────────────

test("toWslPath: Windows 盘符路径 -> /mnt/x/...", () => {
  assert.equal(toWslPath("D:\\catkin_ws"), "/mnt/d/catkin_ws");
  assert.equal(toWslPath("D:/catkin_ws"), "/mnt/d/catkin_ws");
  assert.equal(toWslPath("C:\\Users\\x"), "/mnt/c/Users/x");
  assert.equal(toWslPath("c:/lower/drive"), "/mnt/c/lower/drive");
});

test("toWslPath: 非盘符路径原样返回", () => {
  assert.equal(toWslPath("/mnt/d/catkin_ws"), "/mnt/d/catkin_ws");
  assert.equal(toWslPath("relative/dir"), "relative/dir");
  assert.equal(toWslPath(""), "");
});

// ── wrapCommand ────────────────────────────────────────────

test("wrapCommand: 设置 HOME", () => {
  const out = wrapCommand("echo hi", undefined, config);
  assert.ok(out.includes("export HOME=\"/root\""));
  assert.ok(out.endsWith("echo hi"));
});

test("wrapCommand: 含 workdir 时插入 cd", () => {
  const out = wrapCommand("ls", "D:\\catkin_ws", config);
  assert.ok(out.includes('cd "/mnt/d/catkin_ws" || exit 1'));
  assert.ok(out.endsWith("ls"));
});

test("wrapCommand: 命令含引号时保持原样", () => {
  const out = wrapCommand("echo 'a b' && ls \"x y\"", undefined, config);
  assert.ok(out.endsWith("echo 'a b' && ls \"x y\""));
});

test("wrapCommand: workdir 为 undefined 时不插入 cd", () => {
  const out = wrapCommand("pwd", undefined, config);
  assert.ok(!out.includes("cd "));
});

// ── renderResult ───────────────────────────────────────────

test("renderResult: 正常输出", () => {
  const r = { stdout: { text: "hello\n" }, stderr: { text: "" }, exitCode: 0, signal: null, timedOut: false, timeoutMs: 1000 };
  assert.equal(renderResult(r), "hello");
});

test("renderResult: 非零退出码加标记", () => {
  const r = { stdout: { text: "" }, stderr: { text: "boom" }, exitCode: 2, signal: null, timedOut: false, timeoutMs: 1000 };
  const out = renderResult(r);
  assert.ok(out.includes("[stderr]"));
  assert.ok(out.includes("boom"));
  assert.ok(out.includes("[exit code: 2]"));
});

test("renderResult: 超时标记", () => {
  const r = { stdout: { text: "" }, stderr: { text: "" }, exitCode: null, signal: null, timedOut: true, timeoutMs: 5000 };
  const out = renderResult(r);
  assert.ok(out.includes("[timed out after 5000ms]"));
});

test("renderResult: 无输出显示占位", () => {
  const r = { stdout: { text: "" }, stderr: { text: "" }, exitCode: 0, signal: null, timedOut: false, timeoutMs: 1000 };
  assert.equal(renderResult(r), "(no output)");
});
