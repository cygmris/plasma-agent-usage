.import "../lib/usage.js" as Usage
/*
    SPDX-FileCopyrightText: 2026 Chris
    SPDX-License-Identifier: GPL-3.0-or-later

    grok (xAI) provider adapter — pure data logic, no side effects.
    Importable from Node (unit tests) and from QML.

    source = "local": grok has NO usage/quota endpoint at all (the binary's
    /v1/* paths are inference only; its own /usage modal reads local totals).
    So this adapter shows SPEND, not a percentage — there is no denominator to
    divide by, and inventing one would be a fabricated number on screen.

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

    var today = bucketByKey(data.buckets, "today");

    return Usage.makeModel(id, Object.assign({}, base, {
        state: Usage.STATE.ok,
        plan: data.tierLabel || plan,
        // windows 保持空：grok 没有配额，画进度条就是在用图形说一句没依据的话。
        windows: [],
        models: [],
        stats: stats,
        compact: today ? formatUsd(today.costUsd) : "",
        lastSuccess: Date.now()
    }));
}
