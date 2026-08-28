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

test("从 unified.jsonl 末尾读出 credits，只取最后一条", () => {
    const home = makeHome();
    const cache = join(home, "cache.json");
    writeFileSync(updatesPath(home), turnLine(nowSec, 10000000000) + "\n");
    mkdirSync(join(home, "logs"), { recursive: true });
    const rec = (ts, pct) => JSON.stringify({
        ts, src: "shell", pid: 1, lvl: "info", msg: "billing: fetched credits config",
        ctx: {
            config: {
                creditUsagePercent: pct,
                currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", start: "2026-08-23T15:02:43Z", end: "2026-08-30T15:02:43Z" }
            },
            subscriptionTier: "SuperGrok Heavy"
        }
    });
    writeFileSync(join(home, "logs", "unified.jsonl"),
        rec("2026-08-28T10:00:00.000Z", 60) + "\n" +
        JSON.stringify({ ts: "2026-08-28T10:05:00.000Z", msg: "unrelated" }) + "\n" +
        rec("2026-08-28T12:00:00.000Z", 72) + "\n");

    const res = runHelper(home, cache);
    assert.equal(res.credits.percent, 72, "应取最后一条，不是第一条");
    assert.equal(res.credits.periodType, "USAGE_PERIOD_TYPE_WEEKLY");
    assert.equal(res.credits.periodEnd, "2026-08-30T15:02:43Z");
    assert.equal(res.tierLabel, "SuperGrok Heavy");
    assert.ok(typeof res.credits.ageMinutes === "number", "要带读数时刻的年龄");
    rmSync(home, { recursive: true, force: true });
});

test("没有日志时 credits 为 null，花费照常", () => {
    const home = makeHome();
    const cache = join(home, "cache.json");
    writeFileSync(updatesPath(home), turnLine(nowSec, 10000000000) + "\n");
    const res = runHelper(home, cache);
    assert.equal(res.credits, null);
    assert.equal(res.tierLabel, "Grok Build", "取不到套餐名才退回产品名");
    assert.equal(bucket(res, "total").costUsd, 1);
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

test("拿不到 credits 时才没有进度条，此时紧凑态退回今日花费", () => {
    const m = Grok.parseUsage(200, OK_JSON, null, {});
    assert.equal(m.windows.length, 0);
    assert.equal(m.models.length, 0);
    assert.equal(m.compact, "$4.21");
});

test("stats 是三个桶 + 每个模型一行", () => {
    const m = Grok.parseUsage(200, OK_JSON, null, {});
    assert.equal(m.stats.length, 4);
    assert.equal(m.stats[0].label, "Today");
    assert.equal(m.stats[0].value, "$4.21");
    assert.equal(m.stats[0].sub, "12.3M tokens · 42 calls");
    assert.equal(m.stats[3].label, "grok-4.6-build");
});

// ---- credits（服务端算好的周配额百分比）----

function withCredits(extra) {
    const base = JSON.parse(OK_JSON);
    base.tierLabel = "SuperGrok Heavy";
    base.credits = Object.assign({
        percent: 72,
        periodType: "USAGE_PERIOD_TYPE_WEEKLY",
        periodStart: "2026-08-23T15:02:43Z",
        periodEnd: "2026-08-30T15:02:43Z",
        asOf: "2026-08-28T12:18:38Z",
        ageMinutes: 15
    }, extra || {});
    return JSON.stringify(base);
}

test("有 credits 时画进度条，紧凑态交给 windows（与 Claude/Codex 一致）", () => {
    const m = Grok.parseUsage(200, withCredits(), null, {});
    assert.equal(m.windows.length, 1);
    assert.equal(m.windows[0].percent, 72);
    assert.equal(m.windows[0].label, "Weekly (credits)");
    assert.equal(m.windows[0].resetAt, "2026-08-30T15:02:43Z");
    assert.equal(m.compact, "", "有百分比时不该再塞一个花费数进紧凑态");
    assert.equal(m.plan, "SuperGrok Heavy");
});

test("周期认不出来就说 Credits，不硬猜成 Weekly", () => {
    const m = Grok.parseUsage(200, withCredits({ periodType: "USAGE_PERIOD_TYPE_SOMETHING_NEW" }), null, {});
    assert.equal(m.windows[0].label, "Credits");
});

test("读数新鲜时不加过期提示", () => {
    const m = Grok.parseUsage(200, withCredits({ ageMinutes: 15 }), null, {});
    assert.ok(!m.stats.some(s => s.label.includes("Credits reading")), "15 分钟不该报警");
    assert.equal(m.stats[0].label, "Today");
});

test("读数过期时在最前面标出来 —— 这个百分比只在 grok 跑着时才刷新", () => {
    const m = Grok.parseUsage(200, withCredits({ ageMinutes: 190 }), null, {});
    assert.equal(m.stats[0].label, "⚠ Credits reading");
    assert.equal(m.stats[0].value, "3h 10m ago");
    assert.equal(m.windows.length, 1, "过期不等于没有：百分比照常显示，只是注明时刻");
});

test("credits 为 null 时安静退回花费模式", () => {
    const m = Grok.parseUsage(200, withCredits(null).replace(/"credits":\{[^}]*\}/, '"credits":null'), null, {});
    assert.equal(m.windows.length, 0);
    assert.equal(m.compact, "$4.21");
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
