/*
    Two ProviderControllers sharing one cache directory must not overwrite
    each other's cache record. Run with: tests/run_qml_tests.sh
    Exit code 0 = pass, 1 = fail.
*/
import QtQuick
import org.kde.plasma.plasma5support as Plasma5Support
import "../contents/ui"
import "fake_adapters.js" as Fake

Item {
    id: root
    property string dir: Qt.application.arguments[Qt.application.arguments.length - 1]
    property int okCount: 0

    function check() {
        if (okCount < 2) return
        // let both cache writes land
        readTimer.start()
    }

    ProviderController { adapter: Fake.alpha; cacheDir: root.dir
        onModelChanged: if (model.state === "ok") { root.okCount++; root.check() } }
    ProviderController { adapter: Fake.beta; cacheDir: root.dir
        onModelChanged: if (model.state === "ok") { root.okCount++; root.check() } }

    Timer { id: readTimer; interval: 1500
        onTriggered: reader.connectSource("cat " + root.dir + "/cache-alpha.json; echo; echo ---; cat " + root.dir + "/cache-beta.json") }

    Plasma5Support.DataSource {
        id: reader; engine: "executable"
        onNewData: function(src, data) {
            disconnectSource(src)
            var parts = (data["stdout"] || "").split("---")
            var ok = true
            try {
                var a = JSON.parse(parts[0]), b = JSON.parse(parts[1])
                if (a.id !== "alpha" || a.windows[0].percent !== 11 || a.stats[0].value !== "v11") ok = false
                if (b.id !== "beta" || b.windows[0].percent !== 22) ok = false
            } catch (e) { ok = false }
            console.warn((ok ? "PASS" : "FAIL") + " cache isolation: " + JSON.stringify(data["stdout"]))
            Qt.exit(ok ? 0 : 1)
        }
    }
    Timer { interval: 20000; running: true; onTriggered: { console.warn("FAIL timeout"); Qt.exit(1) } }
}
