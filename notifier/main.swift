// AI Flows notifier: posts one macOS notification and quits. Clicking the
// notification relaunches the app, which opens the session it points to.
//
//   open -n -g -a "AI Flows.app" --args --payload ~/.claude/ai-flows/notify/<random>.json
//   open -n -g -a "AI Flows.app" --args --remove q-123     (question answered)
//
// It also opens ai-flows://focus links: a terminal session's tab, see below.
//
// The payload file holds {"id","title","subtitle","body","url","thread"}. It
// is a file and not arguments because other accounts can read the arguments
// of running programs. It is only accepted from the private notify folder,
// owned by you and readable by nobody else, and deleted once read.

import AppKit
import Darwin
import UserNotifications

let knownKeys: Set<String> = ["payload", "remove"]

// The argument after a known key is always its value, even when it starts
// with "--".
func parseArguments() -> [String: String] {
    let args = Array(CommandLine.arguments.dropFirst())
    var out: [String: String] = [:]
    var i = 0
    while i < args.count {
        let key = args[i].hasPrefix("--") ? String(args[i].dropFirst(2)) : ""
        if knownKeys.contains(key) {
            out[key] = i + 1 < args.count ? args[i + 1] : ""
            i += 2
        } else {
            i += 1
        }
    }
    return out
}

func readPayload(_ path: String) -> [String: String]? {
    let folder = (NSHomeDirectory() as NSString).appendingPathComponent(".claude/ai-flows/notify")
    let resolved = URL(fileURLWithPath: path).standardizedFileURL.resolvingSymlinksInPath().path
    guard resolved.hasPrefix(folder + "/"), resolved.hasSuffix(".json") else { return nil }
    var info = stat()
    guard lstat(resolved, &info) == 0,
          (info.st_mode & S_IFMT) == S_IFREG,          // a plain file, not a link or a pipe
          info.st_uid == getuid(),                      // yours
          (info.st_mode & 0o077) == 0,                  // nobody else can read or change it
          info.st_size < 64 * 1024 else { return nil }
    defer { unlink(resolved) }
    guard let data = FileManager.default.contents(atPath: resolved),
          let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
    return object.compactMapValues { $0 as? String }
}

// A click only ever opens a Claude session, a Codex thread, a terminal tab or
// the dashboard on 127.0.0.1, whatever URL the payload holds.
func isAllowed(_ url: URL) -> Bool {
    switch url.scheme?.lowercased() {
    case "ai-flows": return url.host?.lowercased() == "focus"
    case "claude": return url.host?.lowercased() == "code"
    case "codex": return url.host?.lowercased() == "threads"
    case "http": return url.host == "127.0.0.1"
    default: return false
    }
}

// ---------------------------------------------------------------- terminal tabs
//
//   ai-flows://focus?app=<bundle id>&tty=ttys003&cwd=<folder>
//
// Brings forward the tab or window a terminal session runs in: in Terminal
// the tab on that tty, in a JetBrains IDE the open project that holds the
// folder, in any other app just the app. Any web page can open such a link
// (after your browser asks), so it only ever brings a window of an app that
// already runs to the front: it never starts an app, and it only opens a
// project the IDE has open already.

func matches(_ text: String, _ pattern: String) -> Bool {
    text.range(of: pattern, options: .regularExpression) != nil
}

func focusTerminal(_ url: URL) {
    var query: [String: String] = [:]
    for item in URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? [] {
        if let value = item.value { query[item.name] = value }
    }
    guard let id = query["app"], matches(id, "^[A-Za-z0-9][A-Za-z0-9.-]{0,127}$"),
          let app = NSRunningApplication.runningApplications(withBundleIdentifier: id).first else { return }
    // Since macOS 14 an app only comes to the front when the active app hands
    // over: we are, when your browser or a notification click opened us.
    if #available(macOS 14.0, *) { NSApp.yieldActivation(to: app) }
    if id == "com.apple.Terminal", let tty = query["tty"], matches(tty, "^ttys[0-9]{1,4}$") {
        selectTerminalTab(tty)
    } else if id.hasPrefix("com.jetbrains."), let cwd = query["cwd"], cwd.hasPrefix("/"),
              let project = openProject(of: app, holding: cwd), let appURL = app.bundleURL {
        // The IDE brings the window of a project it has open to the front.
        let config = NSWorkspace.OpenConfiguration()
        config.activates = true
        NSWorkspace.shared.open([URL(fileURLWithPath: project)], withApplicationAt: appURL, configuration: config)
    }
    if app.isHidden { app.unhide() }
    if #available(macOS 14.0, *) { app.activate() } else { app.activate(options: []) }
}

// The tty is checked above (ttys and digits), so it is safe in the script.
// macOS asks once whether AI Flows may control Terminal; without it Terminal
// still comes forward, on the tab it was on.
func selectTerminalTab(_ tty: String) {
    let source = """
    tell application id "com.apple.Terminal"
      repeat with w in windows
        try
          repeat with t in tabs of w
            if tty of t is "/dev/\(tty)" then
              if miniaturized of w then set miniaturized of w to false
              set selected tab of w to t
              set index of w to 1
              return
            end if
          end repeat
        end try
      end repeat
    end tell
    """
    var error: NSDictionary?
    NSAppleScript(source: source)?.executeAndReturnError(&error)
}

// The project of this IDE that is open and holds the folder (the deepest, if
// one sits inside another), from the IDE's own list of recent projects: those
// marked opened="true" in .../JetBrains/<IDE><version>/options/recentProjects.xml.
func openProject(of app: NSRunningApplication, holding cwd: String) -> String? {
    openProject(named: app.localizedName ?? "", holding: cwd)
}

func openProject(named appName: String, holding cwd: String) -> String? {
    let name = appName.replacingOccurrences(of: " ", with: "").lowercased()
    guard !name.isEmpty else { return nil }
    let home = NSHomeDirectory()
    let base = (home as NSString).appendingPathComponent("Library/Application Support/JetBrains")
    let fm = FileManager.default
    let folder = URL(fileURLWithPath: cwd).standardizedFileURL.path
    // This IDE's folders only (PhpStorm2025.1, IntelliJIdea2025.1, …), the
    // list it wrote last first: another IDE's project would open as a new one.
    let lists = ((try? fm.contentsOfDirectory(atPath: base)) ?? [])
        .filter { $0.lowercased().hasPrefix(name) }
        .map { "\(base)/\($0)/options/recentProjects.xml" }
        .compactMap { p -> (String, Date)? in
            guard let date = (try? fm.attributesOfItem(atPath: p))?[.modificationDate] as? Date else { return nil }
            return (p, date)
        }
        .sorted { $0.1 > $1.1 }
    guard let entry = try? NSRegularExpression(
        pattern: #"<entry key="([^"]+)">\s*<value>\s*<RecentProjectMetaInfo\b[^>]*\bopened="true""#) else { return nil }
    for (file, _) in lists {
        guard let xml = try? String(contentsOfFile: file, encoding: .utf8) else { continue }
        var best: String?
        for m in entry.matches(in: xml, range: NSRange(xml.startIndex..., in: xml)) {
            guard let r = Range(m.range(at: 1), in: xml) else { continue }
            let key = String(xml[r])
                .replacingOccurrences(of: "$USER_HOME$", with: home)
                .replacingOccurrences(of: "&quot;", with: "\"").replacingOccurrences(of: "&apos;", with: "'")
                .replacingOccurrences(of: "&lt;", with: "<").replacingOccurrences(of: "&gt;", with: ">")
                .replacingOccurrences(of: "&amp;", with: "&")
            guard key.hasPrefix("/") else { continue }
            let project = URL(fileURLWithPath: key).standardizedFileURL.path
            if (folder == project || folder.hasPrefix(project + "/")) && project.count > (best?.count ?? 0) {
                best = project
            }
        }
        if let best { return best }
    }
    return nil
}

final class Notifier: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate {
    let center = UNUserNotificationCenter.current()
    let args = parseArguments()

    func quit(after seconds: Double) {
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { NSApp.terminate(nil) }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        center.delegate = self
        // Never linger, even if macOS never answers the permission request.
        quit(after: 30)

        if let id = args["remove"], !id.isEmpty {
            center.removeDeliveredNotifications(withIdentifiers: [id])
            quit(after: 0.5)
            return
        }

        guard let path = args["payload"], let payload = readPayload(path),
              let title = payload["title"], !title.isEmpty else {
            // Started by a click on a notification (or by hand): the click
            // arrives through the delegate below, then we are done.
            quit(after: 5)
            return
        }

        center.requestAuthorization(options: [.alert, .sound]) { granted, _ in
            guard granted else { self.quit(after: 0); return }
            let content = UNMutableNotificationContent()
            content.title = title
            if let subtitle = payload["subtitle"], !subtitle.isEmpty { content.subtitle = subtitle }
            content.body = payload["body"] ?? ""
            content.sound = .default
            content.threadIdentifier = payload["thread"] ?? "ai-flows"
            if let url = payload["url"] { content.userInfo = ["url": url] }
            let request = UNNotificationRequest(
                identifier: payload["id"] ?? UUID().uuidString, content: content, trigger: nil)
            self.center.add(request) { _ in self.quit(after: 1) }
        }
    }

    // An ai-flows://focus link, from the dashboard (your browser opens it) or
    // from the server.
    func application(_ application: NSApplication, open urls: [URL]) {
        let links = urls.filter { isAllowed($0) && $0.scheme?.lowercased() == "ai-flows" }
        whenActive {
            links.forEach(focusTerminal)
            self.quit(after: 0.5)
        }
    }

    // We can only hand the focus over once we have it, and a link that starts
    // us arrives before macOS makes us the active app. Opened by the server we
    // never get it: then go on after a moment anyway (the tab is still picked).
    func whenActive(_ work: @escaping () -> Void) {
        if NSApp.isActive { work(); return }
        var observer: NSObjectProtocol?
        var done = false
        let run = {
            guard !done else { return }
            done = true
            if let observer { NotificationCenter.default.removeObserver(observer) }
            work()
        }
        observer = NotificationCenter.default.addObserver(
            forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in run() }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { run() }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter,
                                didReceive response: UNNotificationResponse,
                                withCompletionHandler done: @escaping () -> Void) {
        guard response.actionIdentifier == UNNotificationDefaultActionIdentifier,
              let link = response.notification.request.content.userInfo["url"] as? String,
              let url = URL(string: link), isAllowed(url) else {
            done()
            quit(after: 0.5)
            return
        }
        if url.scheme?.lowercased() == "ai-flows" {
            focusTerminal(url)
            done()
            quit(after: 0.5)
            return
        }
        // Since macOS 14 an app only comes to the front when the active app
        // hands over. The click made us the active app, so hand over to the
        // app that opens the link (Claude, Codex, or the browser for the dashboard)
        // and ask for it to be activated, so your keyboard lands there.
        let target = NSWorkspace.shared.urlForApplication(toOpen: url)
        if #available(macOS 14.0, *), let target, let id = Bundle(url: target)?.bundleIdentifier {
            NSApp.yieldActivation(toApplicationWithBundleIdentifier: id)
        }
        let config = NSWorkspace.OpenConfiguration()
        config.activates = true
        NSWorkspace.shared.open(url, configuration: config) { app, _ in
            DispatchQueue.main.async {
                if #available(macOS 14.0, *) { app?.activate() } else { app?.activate(options: []) }
                done()
                self.quit(after: 0.5)
            }
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter,
                                willPresent notification: UNNotification,
                                withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void) {
        done([.banner, .list, .sound])
    }
}

let app = NSApplication.shared
let notifier = Notifier()
app.delegate = notifier
app.run()
