/*
    Pure-JS unit tests for GrokAdapter + behaviour tests for grok_usage.py.
    Node built-in only — run with: node tests/grok_test.mjs
*/

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, truncateSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadQmlJs } from "./_qmljs.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const { STATE } = loadQmlJs(resolve(__dirname, "../contents/ui/lib/usage.js"));
const Grok = loadQmlJs(resolve(__dirname, "../contents/ui/adapters/GrokAdapter.js"));
const HELPER = join(__dirname, "..", "contents", "code", "grok_usage.py");

let passed = 0;
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log("  ok - " + name);
    } catch (e) {
        console.error("  FAIL - " + name);
        console.error("    " + (e && e.message ? e.message : e));
        process.exitCode = 1;
    }
}

// ---------- helper harness ----------

// 造一条 turn_completed 事件。ticks 是 costUsdTicks（1 USD = 10^10 ticks）。
function turnLine(tsSeconds, ticks, model = "grok-4.6-build", tokens = 100, calls = 1) {
    return JSON.stringify({
        timestamp: tsSeconds,
        method: "_x.ai/session/update",
        params: {
            sessionId: "s",
            update: {
                sessionUpdate: "turn_completed",
                usage: {
                    totalTokens: tokens,
                    modelCalls: calls,
                    costUsdTicks: ticks,
                    modelUsage: { [model]: { totalTokens: tokens, modelCalls: calls, costUsdTicks: ticks } }
                }
            }
        }
    });
}

function makeHome() {
    const home = mkdtempSync(join(tmpdir(), "grokusage-"));
    mkdirSync(join(home, "sessions", "%2Fp%2Fx", "sid"), { recursive: true });
    writeFileSync(join(home, "auth.json"), JSON.stringify({
        "https://auth.x.ai::abc": { email: "me@example.com", key: "secret-not-read" }
    }));
    return home;
}

function updatesPath(home) {
    return join(home, "sessions", "%2Fp%2Fx", "sid", "updates.jsonl");
}

function runHelper(home, cache) {
    const out = execFileSync("python3", [HELPER], {
        encoding: "utf8",
        env: { ...process.env, GROK_HOME: home, GROK_USAGE_CACHE: cache }
    });
    return JSON.parse(out);
}

function bucket(res, key) {
    return res.buckets.find(b => b.key === key);
}

const nowSec = Math.floor(Date.now() / 1000);

// ---------- helper tests ----------

console.log("grok_usage.py");

test("没装 grok 时 ok:false，不抛异常", () => {
    const empty = mkdtempSync(join(tmpdir(), "nogrok-"));
    const res = runHelper(join(empty, "nope"), join(empty, "c.json"));
    assert.equal(res.ok, false);
    assert.equal(res.reason, "no-grok");
    rmSync(empty, { recursive: true, force: true });
});

test("ticks 按 1 USD = 10^10 换算", () => {
    const home = makeHome();
    const cache = join(home, "cache.json");
    // 1_834_946_000 ticks = $0.1834946
    writeFileSync(updatesPath(home), turnLine(nowSec, 1834946000) + "\n");
    const res = runHelper(home, cache);
    assert.equal(bucket(res, "total").costUsd, 0.1834946);
    assert.equal(res.account, "me@example.com");
    rmSync(home, { recursive: true, force: true });
});

test("增量：第二次只读新增的字节", () => {
    const home = makeHome();
    const cache = join(home, "cache.json");
    writeFileSync(updatesPath(home), turnLine(nowSec, 10000000000) + "\n");
    const first = runHelper(home, cache);
    assert.ok(first.scannedBytes > 0, "第一次应读到内容");

    const second = runHelper(home, cache);
    assert.equal(second.scannedBytes, 0, "没有新增时不该再读");
    assert.equal(bucket(second, "total").costUsd, 1, "重复运行不得重复计数");

    appendFileSync(updatesPath(home), turnLine(nowSec, 20000000000) + "\n");
    const third = runHelper(home, cache);
    assert.ok(third.scannedBytes > 0 && third.scannedBytes < first.scannedBytes + 10,
        "第三次只该读新增那一行，实际 " + third.scannedBytes);
    assert.equal(bucket(third, "total").costUsd, 3);
    rmSync(home, { recursive: true, force: true });
});

test("半行：写了一半的行不计数，补全后正好计一次", () => {
    const home = makeHome();
    const cache = join(home, "cache.json");
    const full = turnLine(nowSec, 50000000000) + "\n";
    const half = full.slice(0, Math.floor(full.length / 2));

    writeFileSync(updatesPath(home), half);
    const partial = runHelper(home, cache);
    assert.equal(bucket(partial, "total").costUsd, 0, "半行不该被算进去");

    writeFileSync(updatesPath(home), full);
    const complete = runHelper(home, cache);
    assert.equal(bucket(complete, "total").costUsd, 5, "补全后应正好一次，得到 " + bucket(complete, "total").costUsd);
    rmSync(home, { recursive: true, force: true });
});

test("文件变短：整份重扫，不留旧账", () => {
    const home = makeHome();
    const cache = join(home, "cache.json");
    writeFileSync(updatesPath(home),
        turnLine(nowSec, 10000000000) + "\n" + turnLine(nowSec, 20000000000) + "\n");
    assert.equal(bucket(runHelper(home, cache), "total").costUsd, 3);

    // 换成一个更短的文件（轮换/截断）
    writeFileSync(updatesPath(home), turnLine(nowSec, 40000000) + "\n");
    const after = runHelper(home, cache);
    assert.equal(bucket(after, "total").costUsd, 0.004,
        "截断后应只剩新内容，得到 " + bucket(after, "total").costUsd);
    rmSync(home, { recursive: true, force: true });
});

test("按天分桶：8 天前的进 total 不进 week/today", () => {
    const home = makeHome();
    const cache = join(home, "cache.json");
    const old = nowSec - 8 * 86400;
    writeFileSync(updatesPath(home),
        turnLine(old, 70000000000) + "\n" + turnLine(nowSec, 30000000000) + "\n");
    const res = runHelper(home, cache);
    assert.equal(bucket(res, "total").costUsd, 10);
    assert.equal(bucket(res, "week").costUsd, 3);
    assert.equal(bucket(res, "today").costUsd, 3);
    rmSync(home, { recursive: true, force: true });
});

test("非 turn_completed 的行不计数", () => {
    const home = makeHome();
    const cache = join(home, "cache.json");
    const noise = JSON.stringify({
        timestamp: nowSec,
        params: { update: { sessionUpdate: "tool_call", usage: { costUsdTicks: 99999999999 } } }
    });
    writeFileSync(updatesPath(home), noise + "\n" + turnLine(nowSec, 10000000000) + "\n");
    assert.equal(bucket(runHelper(home, cache), "total").costUsd, 1);
    rmSync(home, { recursive: true, force: true });
});

test("脚本里没有任何网络调用", () => {
    const src = readFileSync(HELPER, "utf8");
    for (const bad of ["urllib", "requests", "http.client", "socket", "curl"]) {
        assert.ok(!src.includes(bad), "grok_usage.py 不该出现 " + bad);
    }
});

// ---------- adapter tests ----------

console.log("GrokAdapter");

const OK_JSON = JSON.stringify({
    ok: true,
    account: "me@example.com",
    tierLabel: "Grok Build",
    buckets: [
        { key: "today", costUsd: 4.2137, tokens: 12345678, calls: 42 },
        { key: "week", costUsd: 33.1, tokens: 987654321, calls: 400 },
        { key: "total", costUsd: 344.179339856, tokens: 1323563045, calls: 5675 }
    ],
    models: [{ id: "grok-4.6-build", costUsd: 30.02, calls: 120 }],
    scannedBytes: 0
});

test("credentialCmd 没有 scriptPath 时返回空串", () => {
    assert.equal(Grok.credentialCmd({}), "");
    assert.ok(Grok.credentialCmd({ scriptPath: "/a/b.py" }).includes("/a/b.py"));
});

test("parseCredential 取到账号与套餐标签", () => {
    const c = Grok.parseCredential(OK_JSON, {});
    assert.equal(c.ok, true);
    assert.equal(c.account, "me@example.com");
    assert.equal(c.plan, "Grok Build");
});

test("空输出判为未登录，不是错误", () => {
    const c = Grok.parseCredential("", {});
    assert.equal(c.ok, false);
    assert.equal(c.state, STATE.notLoggedIn);
    assert.equal(Grok.parseUsage(200, "", null, c).state, STATE.notLoggedIn);
});

test("ok:false 判为未登录", () => {
    const body = JSON.stringify({ ok: false, reason: "no-grok" });
    assert.equal(Grok.parseUsage(200, body, null, {}).state, STATE.notLoggedIn);
});

test("有输出但不是 JSON 判为错误（与「没装」区分开）", () => {
    const m = Grok.parseUsage(200, "Traceback (most recent call last):", null, {});
    assert.equal(m.state, STATE.error);
});

test("windows 恒为空 —— grok 没有配额，不许画进度条", () => {
    const m = Grok.parseUsage(200, OK_JSON, null, {});
    assert.equal(m.windows.length, 0);
    assert.equal(m.models.length, 0);
});

test("stats 是三个桶 + 每个模型一行", () => {
    const m = Grok.parseUsage(200, OK_JSON, null, {});
    assert.equal(m.stats.length, 4);
    assert.equal(m.stats[0].label, "Today");
    assert.equal(m.stats[0].value, "$4.21");
    assert.equal(m.stats[0].sub, "12.3M tokens · 42 calls");
    assert.equal(m.stats[3].label, "grok-4.6-build");
});

test("compact 是今日花费", () => {
    assert.equal(Grok.parseUsage(200, OK_JSON, null, {}).compact, "$4.21");
});

test("不足 1 分钱不显示成 $0.00 —— 花了 3 厘与没花是两件事", () => {
    const body = JSON.stringify({
        ok: true, buckets: [{ key: "today", costUsd: 0.003, tokens: 1, calls: 1 }], models: []
    });
    assert.equal(Grok.parseUsage(200, body, null, {}).compact, "<$0.01");
});

test("真的是零就显示 $0.00", () => {
    const body = JSON.stringify({
        ok: true, buckets: [{ key: "today", costUsd: 0, tokens: 0, calls: 0 }], models: []
    });
    assert.equal(Grok.parseUsage(200, body, null, {}).compact, "$0.00");
});

console.log("\n" + passed + " passed");
