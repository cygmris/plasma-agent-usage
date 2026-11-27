.import "../contents/ui/lib/usage.js" as Usage
// Local-source fake adapters for QML tests: no network, deterministic usage.
function make(id, percent) {
    return {
        id: id, displayName: id, iconName: "", source: "local",
        credentialCmd: function() { return "echo " + id },
        parseCredential: function() { return { ok: true, accessToken: "", plan: "" } },
        parseUsage: function() {
            return Usage.makeModel(id, { state: Usage.STATE.ok, source: "local",
                windows: [Usage.makeWindow("w", "W", percent, null)],
                stats: [Usage.makeStat("S", "v" + percent, "")] })
        }
    }
}
var alpha = make("alpha", 11);
var beta = make("beta", 22);
