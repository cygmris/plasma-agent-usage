.import "../lib/usage.js" as Usage
/*
    SPDX-FileCopyrightText: 2026 Chris
    SPDX-License-Identifier: GPL-3.0-or-later

    grok (xAI) provider adapter — pure data logic, no side effects.
    Importable from Node (unit tests) and from QML.

    source = "local": two local sources, no network.
      1. The weekly credit percentage the SERVER computed, which grok writes to
         ~/.grok/logs/unified.jsonl as `billing: fetched credits config`
         (creditUsagePercent + currentPeriod + subscriptionTier). Same class of
         data as Claude's and Codex's official endpoints.
         It only refreshes WHILE grok runs, so the reading's age travels with it
         and a stale one says so on screen.
      2. Spend and tokens, summed from turn_completed events. Shown as stats
         (no denominator, so no bar) alongside the percentage.

    🔴 Do NOT conclude "grok has no quota" from "the binary exposes no usage
    endpoint" — that inference was made on 2026-08-28 and was wrong. The
    percentage was in the log all along, just not behind an HTTP path.

    The ProviderController runs `credentialCmd` (the python3 helper), feeds its
    stdout to `parseCredential`, and — when ok — re-feeds the SAME stdout to
    `parseUsage(200, stdout, ...)`. Both parse the helper's JSON contract:
      { ok, account, tierLabel, buckets:[{key,costUsd,tokens,calls}],
        models:[{id,costUsd,calls}], scannedBytes }
*/

var id = "grok";
var displayName = "Grok";
var iconName = "grok.svg";
var source = "local";

// 桶的显示名。key 与 grok_usage.py 的输出逐字对应。
var BUCKET_LABELS = {
    today: "Today",
    week: "Last 7 days",
    total: "All time"
};

function credentialCmd(config) {
    var path = (config && config.scriptPath) ? config.scriptPath : "";
    if (!path) return "";
    return "python3 '" + path + "' 2>/dev/null";
}

// parseHelper 只在**真的解析不了**时返回 null。
// 🔴 不要把 `ok:false` 也折成 null：那两件事的去处不同——
// ok:false 是「没装 grok / 没登录」（安静隐藏），解析不了是「脚本坏了」（要报错）。
// 合并过一次，结果 {"ok":false} 走进了 error 分支，面板上冒出一个假故障。
function parseHelper(text) {
    var t = (text || "").trim();
    if (t.length <= 2) return null;
    try {
        var d = JSON.parse(t);
        return d ? d : null;
    } catch (e) {
        return null;
    }
}

function parseCredential(stdout, config) {
    var data = parseHelper(stdout);
    if (!data || data.ok === false) {
        return { ok: false, state: Usage.STATE.notLoggedIn, account: "", plan: "" };
    }
    return {
        ok: true,
        account: data.account || "",
        plan: data.tierLabel || ""
    };
}

// formatUsd(4.2137) -> "$4.21"；小额也不进位成 "$0"，
// 因为「今天花了 3 分钱」与「今天没花钱」是两件事。
function formatUsd(n) {
    var v = Number(n);
    if (isNaN(v) || v < 0) v = 0;
    if (v > 0 && v < 0.01) return "<$0.01";
    return "$" + v.toFixed(2);
}

// formatTokens(1234567) -> "1.2M"
function formatTokens(n) {
    var v = Number(n);
    if (isNaN(v) || v <= 0) return "0";
    if (v >= 1e9) return (v / 1e9).toFixed(1) + "B";
    if (v >= 1e6) return (v / 1e6).toFixed(1) + "M";
    if (v >= 1e3) return (v / 1e3).toFixed(1) + "K";
    return String(Math.round(v));
}

// STALE_MINUTES：超过这么久没刷新就在界面上标出来。
// 实测 grok 运行时每 10~20 分钟写一条，取 45 分钟——
// 既不会因为一次正常的间隔就报警，也不会让一个几小时前的数冒充现在。
var STALE_MINUTES = 45;

function isStaleReading(credits) {
    var age = credits ? credits.ageMinutes : null;
    return typeof age === "number" && age >= STALE_MINUTES;
}

// formatAge(190) -> "3h 10m ago"
function formatAge(minutes) {
    var m = Number(minutes);
    if (isNaN(m) || m < 0) return "";
    if (m < 60) return m + "m ago";
    var h = Math.floor(m / 60);
    var rest = m % 60;
    if (h < 24) return h + "h " + rest + "m ago";
    return Math.floor(h / 24) + "d " + (h % 24) + "h ago";
}

// periodLabel 把 grok 的结算周期常量翻成界面文案。
// 认不出来就说 "Credits" 而不是硬猜成 "Weekly"——
// 说错周期比不说周期糟：用户会照着一个不存在的重置时间安排。
function periodLabel(periodType) {
    if (periodType === "USAGE_PERIOD_TYPE_WEEKLY") return "Weekly (credits)";
    if (periodType === "USAGE_PERIOD_TYPE_MONTHLY") return "Monthly (credits)";
    if (periodType === "USAGE_PERIOD_TYPE_DAILY") return "Daily (credits)";
    return "Credits";
}

function bucketByKey(buckets, key) {
    var list = buckets || [];
    for (var i = 0; i < list.length; i++) {
        if (list[i] && list[i].key === key) return list[i];
    }
    return null;
}

function parseUsage(httpStatus, responseText, getHeader, credState) {
    var plan = (credState && credState.plan) ? credState.plan : "";
    var base = { displayName: displayName, plan: plan, source: source };

    var data = parseHelper(responseText);
    if (data && data.ok === false) {
        // 脚本正常工作，只是本机没装 grok：安静地当未登录，不报故障。
        return Usage.makeModel(id, Object.assign({}, base, {
            state: Usage.STATE.notLoggedIn
        }));
    }
    if (!data) {
        var t = (responseText || "").trim();
        // 空输出 = 脚本没跑起来；有输出但解析不了 = 脚本真的坏了。
        if (t.length > 2) {
            return Usage.makeModel(id, Object.assign({}, base, {
                state: Usage.STATE.error, error: "Parse error"
            }));
        }
        return Usage.makeModel(id, Object.assign({}, base, {
            state: Usage.STATE.notLoggedIn
        }));
    }

    var stats = [];
    var keys = ["today", "week", "total"];
    for (var i = 0; i < keys.length; i++) {
        var b = bucketByKey(data.buckets, keys[i]);
        if (!b) continue;
        stats.push(Usage.makeStat(
            BUCKET_LABELS[keys[i]],
            formatUsd(b.costUsd),
            formatTokens(b.tokens) + " tokens · " + (Number(b.calls) || 0) + " calls"
        ));
    }

    // 按模型分栏取的是**近 7 天**：累计跨了好几个月，看不出现在在用哪个。
    var models = data.models || [];
    for (var j = 0; j < models.length; j++) {
        stats.push(Usage.makeStat(
            models[j].id,
            formatUsd(models[j].costUsd),
            (Number(models[j].calls) || 0) + " calls (7d)"
        ));
    }

    var credits = data.credits;
    var windows = [];
    if (credits && typeof credits.percent === "number") {
        windows.push(Usage.makeWindow(
            "credits",
            periodLabel(credits.periodType),
            credits.percent,
            credits.periodEnd || null
        ));
        // 读数太旧就说出来。这个百分比只在 grok 运行时刷新，
        // grok 停了它就冻在那儿——把一个昨天的数当成现在的，
        // 比不显示更糟。
        if (isStaleReading(credits)) {
            stats.unshift(Usage.makeStat(
                "⚠ Credits reading",
                formatAge(credits.ageMinutes),
                "grok has not run since; the percentage may be behind"
            ));
        }
    }

    var today = bucketByKey(data.buckets, "today");

    return Usage.makeModel(id, Object.assign({}, base, {
        state: Usage.STATE.ok,
        plan: data.tierLabel || plan,
        windows: windows,
        models: [],
        stats: stats,
        // 有百分比时紧凑态交给 windows 渲染（与 Claude/Codex 一致，环形/竖条都能画）；
        // 拿不到百分比才退回显示今日花费。
        compact: windows.length > 0 ? "" : (today ? formatUsd(today.costUsd) : ""),
        lastSuccess: Date.now()
    }));
}
