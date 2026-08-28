#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 Chris
# SPDX-License-Identifier: GPL-3.0-or-later
#
# 聚合 grok CLI（xAI）的本地用量，输出 JSON 给挂件。**零网络请求。**
#
# 两个数据源，都在本地，都不发网络请求：
#
# ① **配额百分比**（主）：~/.grok/logs/unified.jsonl 里
#    `billing: fetched credits config` 那条的 ctx.config.creditUsagePercent，
#    同条还带 currentPeriod（周结算期起止）与 ctx.subscriptionTier。
#    这是**服务端算好的**百分比，与 Claude/Codex 的官方端点同级。
#    ⚠️ 它只在 grok 运行时刷新（实测每 10~20 分钟一条），grok 不跑就不更新，
#       所以必须把读数时刻一并带出去，让界面能说「这是几点的数」。
#    ⚠️ 该日志会轮转（实测只留一天多），只取**最后一条**，取不到就降级。
#
# ② **花费与 tokens**（辅）：~/.grok/sessions/**/updates.jsonl 的 turn_completed
#    事件，每条带 usage.costUsdTicks 与 usage.modelUsage。
#    刻度不是猜的：grok 二进制里写着 "(1 USD = 10^10 ticks)"。
#
# 🔴 别再从「二进制里没有 usage 端点」推出「grok 没有配额」——
#    2026-08-28 就是这么推错的。百分比一直在日志里，只是不在 HTTP 路径里。
#
# 输出契约（见 design.md）：
#   { ok, account, tierLabel, credits:{percent,periodStart,periodEnd,asOf,ageMinutes}|null,
#     buckets:[{key,costUsd,tokens,calls}], models:[{id,costUsd,calls}], scannedBytes }
#   或 { ok: false, reason: "no-grok" }
#
# 环境变量（仅供测试）：GROK_HOME、GROK_USAGE_CACHE。

import json
import os
import sys
from datetime import date, datetime, timedelta, timezone

# 1 USD = 10^10 ticks —— grok 二进制里的原话，不是推算。
TICKS_PER_USD = 10_000_000_000

grok_home = os.environ.get("GROK_HOME") or os.path.expanduser("~/.grok")
cache_path = os.environ.get("GROK_USAGE_CACHE") or os.path.join(
    os.environ.get("XDG_CACHE_HOME") or os.path.expanduser("~/.cache"),
    "plasma-agent-usage",
    "grok-usage.json",
)

CACHE_VERSION = 1
WEEK_DAYS = 7

# 只读日志末尾这么多字节。整个文件实测 4 MB，而我们只要最后一条 billing 记录。
LOG_TAIL_BYTES = 512 * 1024


def emit(obj):
    json.dump(obj, sys.stdout, ensure_ascii=False)
    sys.stdout.write("\n")
    sys.exit(0)


def account_email():
    """从 auth.json 取登录邮箱。取不到返回空串——账号标签空着比编一个强。"""
    try:
        with open(os.path.join(grok_home, "auth.json"), encoding="utf-8") as f:
            data = json.load(f)
    except Exception:
        return ""
    # 顶层的键是 "<issuer>::<client id>"，会变；只取第一个带 email 的条目。
    for entry in (data or {}).values():
        if isinstance(entry, dict) and entry.get("email"):
            return entry["email"]
    return ""


def read_credits():
    """从 unified.jsonl 末尾取最后一条 billing 记录。取不到返回 None。"""
    path = os.path.join(grok_home, "logs", "unified.jsonl")
    try:
        size = os.stat(path).st_size
        with open(path, "rb") as f:
            f.seek(max(0, size - LOG_TAIL_BYTES))
            tail = f.read()
    except OSError:
        return None, ""

    tier = ""
    found = None
    for raw in tail.split(b"\n"):
        if b"creditUsagePercent" not in raw:
            continue
        try:
            rec = json.loads(raw)
            cfg = rec["ctx"]["config"]
            pct = float(cfg["creditUsagePercent"])
        except Exception:
            continue
        # 只留最后一条：日志是追加写的，越靠后越新。
        found = (rec, cfg, pct)
        tier = rec.get("ctx", {}).get("subscriptionTier") or tier
    if not found:
        return None, tier

    rec, cfg, pct = found
    period = cfg.get("currentPeriod") or {}
    as_of = rec.get("ts") or ""
    age_min = None
    try:
        t = datetime.fromisoformat(as_of.replace("Z", "+00:00"))
        age_min = int((datetime.now(timezone.utc) - t).total_seconds() // 60)
    except Exception:
        pass

    return {
        "percent": pct,
        "periodStart": period.get("start") or cfg.get("billingPeriodStart") or "",
        "periodEnd": period.get("end") or cfg.get("billingPeriodEnd") or "",
        "periodType": period.get("type") or "",
        "asOf": as_of,
        "ageMinutes": age_min,
    }, tier


def load_cache():
    try:
        with open(cache_path, encoding="utf-8") as f:
            data = json.load(f)
    except Exception:
        return {}
    if not isinstance(data, dict) or data.get("version") != CACHE_VERSION:
        # 版本对不上就整份丢掉重扫。留着半份旧格式的账，比重扫 0.5 秒贵得多。
        return {}
    files = data.get("files")
    return files if isinstance(files, dict) else {}


def save_cache(files):
    try:
        os.makedirs(os.path.dirname(cache_path), exist_ok=True)
        tmp = cache_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"version": CACHE_VERSION, "files": files}, f)
        os.replace(tmp, cache_path)
    except Exception:
        # 写不进缓存不该让读数失败——下轮全扫而已。
        pass


def empty_day():
    return {"cost": 0, "tok": 0, "calls": 0, "models": {}}


def add_usage(day, usage):
    """把一条 turn_completed 的 usage 累进某一天。"""
    day["cost"] += int(usage.get("costUsdTicks") or 0)
    day["tok"] += int(usage.get("totalTokens") or 0)
    day["calls"] += int(usage.get("modelCalls") or 0)
    for model_id, mu in (usage.get("modelUsage") or {}).items():
        m = day["models"].setdefault(model_id, {"cost": 0, "calls": 0})
        m["cost"] += int(mu.get("costUsdTicks") or 0)
        m["calls"] += int(mu.get("modelCalls") or 0)


def scan_file(path, entry):
    """增量读一个 updates.jsonl，返回 (新 entry, 本次读入字节数)。"""
    try:
        size = os.stat(path).st_size
    except OSError:
        return None, 0

    offset = int(entry.get("offset") or 0)
    days = entry.get("days") or {}
    if size < offset:
        # 文件被截断或换过一个同名的：这一份账不再对得上，整个重扫。
        # 做减法要求缓存与文件严格同步，一旦不同步就静默出负数或重复计数。
        offset, days = 0, {}
    if size == offset:
        return {"offset": offset, "days": days}, 0

    try:
        with open(path, "rb") as f:
            f.seek(offset)
            chunk = f.read(size - offset)
    except OSError:
        return {"offset": offset, "days": days}, 0

    # 追加写的文件随时可能读到写了一半的行：最后一段不以 \n 结尾就是半行，
    # 丢掉它，并且 offset 只推进到最后一个完整行的末尾，下轮补上。
    consumed = len(chunk)
    if not chunk.endswith(b"\n"):
        cut = chunk.rfind(b"\n")
        if cut < 0:
            # 整块都是半行，这轮什么都不算，offset 原地不动。
            return {"offset": offset, "days": days}, 0
        chunk = chunk[: cut + 1]
        consumed = cut + 1

    for raw in chunk.split(b"\n"):
        if b"turn_completed" not in raw:
            continue
        try:
            evt = json.loads(raw)
            update = evt["params"]["update"]
            if update.get("sessionUpdate") != "turn_completed":
                continue
            usage = update["usage"]
            ts = int(evt["timestamp"])
        except Exception:
            continue
        key = date.fromtimestamp(ts).isoformat()
        add_usage(days.setdefault(key, empty_day()), usage)

    return {"offset": offset + consumed, "days": days}, consumed


def find_update_files():
    root = os.path.join(grok_home, "sessions")
    out = []
    for dirpath, _dirnames, filenames in os.walk(root):
        if "updates.jsonl" in filenames:
            out.append(os.path.join(dirpath, "updates.jsonl"))
    return out


def main():
    if not os.path.isdir(grok_home):
        emit({"ok": False, "reason": "no-grok"})

    files = find_update_files()
    if not files:
        emit({"ok": False, "reason": "no-grok"})

    cache = load_cache()
    fresh = {}
    scanned = 0
    for path in files:
        entry, n = scan_file(path, cache.get(path, {}))
        if entry is None:
            continue
        fresh[path] = entry
        scanned += n
    save_cache(fresh)

    today = date.today()
    week_start = today - timedelta(days=WEEK_DAYS - 1)

    buckets = {k: empty_day() for k in ("today", "week", "total")}
    week_models = {}
    for entry in fresh.values():
        for key, day in (entry.get("days") or {}).items():
            try:
                d = date.fromisoformat(key)
            except ValueError:
                continue
            targets = ["total"]
            if d >= week_start:
                targets.append("week")
            if d == today:
                targets.append("today")
            for t in targets:
                b = buckets[t]
                b["cost"] += day.get("cost", 0)
                b["tok"] += day.get("tok", 0)
                b["calls"] += day.get("calls", 0)
            if d >= week_start:
                for model_id, m in (day.get("models") or {}).items():
                    w = week_models.setdefault(model_id, {"cost": 0, "calls": 0})
                    w["cost"] += m.get("cost", 0)
                    w["calls"] += m.get("calls", 0)

    credits, tier = read_credits()

    emit({
        "ok": True,
        "account": account_email(),
        # 套餐名用日志里的 subscriptionTier（实测 "SuperGrok Heavy"）。
        # 取不到才退回产品名，不编一个等级出来。
        "tierLabel": tier or "Grok Build",
        "credits": credits,
        "buckets": [
            {
                "key": k,
                "costUsd": buckets[k]["cost"] / TICKS_PER_USD,
                "tokens": buckets[k]["tok"],
                "calls": buckets[k]["calls"],
            }
            for k in ("today", "week", "total")
        ],
        "models": [
            {"id": mid, "costUsd": m["cost"] / TICKS_PER_USD, "calls": m["calls"]}
            for mid, m in sorted(week_models.items(), key=lambda kv: -kv[1]["cost"])
        ],
        "scannedBytes": scanned,
    })


if __name__ == "__main__":
    main()
