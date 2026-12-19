// Shows, as JSON, which markers this app can still see. `--plant <marker>` first writes that marker
// everywhere it can, the pasteboard included; `--wipe` removes the keychain item, which outlives the
// app. It reads nothing but its own markers.
import Security
import SwiftUI

enum Probe {
    static var memory = ""
    static let item: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                                      kSecAttrService as String: "xenon-isolation-probe",
                                      kSecAttrAccount as String: "marker"]

    static func keychain() -> String {
        var query = item
        query[kSecReturnData as String] = true
        var out: AnyObject?
        guard SecItemCopyMatching(query as CFDictionary, &out) == errSecSuccess, let data = out as? Data
        else { return "" }
        return String(data: data, encoding: .utf8) ?? ""
    }

    static func run() -> String {
        let args = ProcessInfo.processInfo.arguments
        let home = URL(fileURLWithPath: NSHomeDirectory())
        let places = ["Documents", "Library/Application Support", "Library/Caches", "tmp"]
        func file(_ place: String) -> URL { home.appendingPathComponent(place + "/marker.txt") }
        if let i = args.firstIndex(of: "--plant"), i + 1 < args.count, memory.isEmpty {
            let marker = args[i + 1]
            for place in places {
                try? FileManager.default.createDirectory(at: home.appendingPathComponent(place),
                                                         withIntermediateDirectories: true)
                try? marker.write(to: file(place), atomically: true, encoding: .utf8)
            }
            UserDefaults.standard.set(marker, forKey: "marker")
            SecItemDelete(item as CFDictionary)
            var add = item
            add[kSecValueData as String] = Data(marker.utf8)
            SecItemAdd(add as CFDictionary, nil)
            UIPasteboard.general.string = marker
            memory = marker
        }
        if args.contains("--wipe") { SecItemDelete(item as CFDictionary) }
        var found = ["memory": memory, "keychain": keychain(),
                     "prefs": UserDefaults.standard.string(forKey: "marker") ?? ""]
        for place in places { found[place] = (try? String(contentsOf: file(place), encoding: .utf8)) ?? "" }
        let data = try! JSONSerialization.data(withJSONObject: found, options: .sortedKeys)
        return String(data: data, encoding: .utf8)!
    }
}

@main
struct IsoProbeApp: App {
    @State private var text = ""
    var body: some Scene {
        WindowGroup {
            Text(text).accessibilityIdentifier("report").onAppear { text = Probe.run() }
        }
    }
}
