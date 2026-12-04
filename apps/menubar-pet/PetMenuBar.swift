// Pomo menu bar timer.
//
// Two constraints shape the file.
//
// 1. It owns no state. The server owns finite timer expiry and keeps it
//    exact-end, so the countdown is interpolated from the absolute `endsAtMs`
//    the server sends. When polling fails the clock freezes and is marked; it
//    never keeps counting from a number it made up.
//
// 2. It is monochrome, because it has to be. Menu bar icons are template
//    images: only the alpha channel survives and the system inverts them for
//    the current appearance.
//
// Build:  swiftc -O -framework Cocoa -o menubar-pet PetMenuBar.swift
// Verify: ./menubar-pet --check   (one fetch, prints the payload)

import Cocoa

// MARK: - Wire format

struct PetTimer: Decodable {
    let state: String
    let label: String
    let remainingSeconds: Int?
    let endsAtMs: Double?
    let plannedMinutes: Int?
}

struct PetVitality: Decodable {
    let level: String
    let score: Double?
}

struct PetPresence: Decodable {
    let value: String
}

struct PetState: Decodable {
    let body: String
    let vitality: PetVitality
    let presence: PetPresence
    let timer: PetTimer
    let hasPlan: Bool?
    let pollAfterSeconds: Double?

    enum CodingKeys: String, CodingKey {
        case body, vitality, presence, timer
        case hasPlan = "has_plan"
        case pollAfterSeconds = "poll_after_seconds"
    }
}

// MARK: - Drawing

let designSize: CGFloat = 24

/// A timer ring. With a planned duration the ring is drawn as an arc of the
/// remaining fraction, so the icon alone carries roughly how much is left;
/// open-ended and idle timers get the plain ring.
///
/// Drawn with `.destinationOut` for the inner hole rather than a background
/// colour: a template image only carries alpha, so a "white" centre would be a
/// solid blob in dark menu bars, while a hole is correct in both.
func drawTimerRing(remainingFraction: Double?, size: CGSize) {
    let scale = min(size.width, size.height) / designSize
    let context = NSGraphicsContext.current
    context?.saveGraphicsState()
    defer { context?.restoreGraphicsState() }

    let transform = NSAffineTransform()
    transform.scaleX(by: scale, yBy: scale)
    transform.concat()

    let center = CGPoint(x: designSize / 2, y: designSize / 2)
    let outer: CGFloat = 8.2
    let inner: CGFloat = 5.8

    NSColor.black.setFill()
    if let fraction = remainingFraction, fraction >= 0, fraction < 1 {
        // Remaining time as a wedge, clockwise from twelve o'clock.
        let path = NSBezierPath()
        path.move(to: center)
        let start: CGFloat = 90
        let end = start - CGFloat(max(0, min(1, fraction)) * 360)
        path.appendArc(withCenter: center, radius: outer, startAngle: start, endAngle: end, clockwise: true)
        path.close()
        path.fill()
        // A faint full ring underneath keeps the icon legible when nearly done.
        let track = NSBezierPath(ovalIn: NSRect(x: center.x - outer, y: center.y - outer, width: outer * 2, height: outer * 2))
        track.lineWidth = 0.9
        NSColor.black.withAlphaComponent(0.45).setStroke()
        track.stroke()
    } else {
        NSBezierPath(ovalIn: NSRect(x: center.x - outer, y: center.y - outer, width: outer * 2, height: outer * 2)).fill()
    }

    context?.compositingOperation = .destinationOut
    NSBezierPath(ovalIn: NSRect(x: center.x - inner, y: center.y - inner, width: inner * 2, height: inner * 2)).fill()
    context?.compositingOperation = .sourceOver
}

/// Ring images are cached per quantized fraction: assigning `button.image` is a
/// window-server round trip (~6ms), and the countdown redraws once a second.
let fractionSteps = 24
var imageCache: [Int: NSImage] = [:]

func ringImage(step: Int, height: CGFloat) -> NSImage {
    if let cached = imageCache[step] {
        return cached
    }
    let size = NSSize(width: height, height: height)
    let fraction = step < 0 ? nil : Double(step) / Double(fractionSteps)
    let image = NSImage(size: size, flipped: false) { _ in
        drawTimerRing(remainingFraction: fraction, size: size)
        return true
    }
    image.isTemplate = true
    imageCache[step] = image
    return image
}

// MARK: - Client

/// Polls the Time Manager. Everything it knows came from the last successful
/// response; `staleSince` is what lets the UI admit it is out of date instead
/// of rendering a confident guess.
final class PetClient {
    private let endpoint: URL
    private let session = URLSession(configuration: .ephemeral)
    private(set) var state: PetState?
    private(set) var staleSince: Date?

    init(endpoint: URL) {
        self.endpoint = endpoint
    }

    func fetch(completion: @escaping (PetState?, String?) -> Void) {
        var request = URLRequest(url: endpoint)
        request.timeoutInterval = 4
        request.cachePolicy = .reloadIgnoringLocalCacheData
        session.dataTask(with: request) { data, _, error in
            DispatchQueue.main.async {
                if let error {
                    if self.staleSince == nil { self.staleSince = Date() }
                    completion(nil, error.localizedDescription)
                    return
                }
                guard let data, let decoded = try? JSONDecoder().decode(PetState.self, from: data) else {
                    if self.staleSince == nil { self.staleSince = Date() }
                    completion(nil, "unreadable response")
                    return
                }
                self.state = decoded
                self.staleSince = nil
                completion(decoded, nil)
            }
        }.resume()
    }

    func post(path: String, completion: @escaping (Bool) -> Void) {
        guard var components = URLComponents(url: endpoint, resolvingAgainstBaseURL: false) else {
            completion(false)
            return
        }
        components.path = path
        guard let url = components.url else {
            completion(false)
            return
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 4
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = Data("{}".utf8)
        session.dataTask(with: request) { _, response, error in
            let ok = error == nil && (response as? HTTPURLResponse)?.statusCode == 200
            DispatchQueue.main.async { completion(ok) }
        }.resume()
    }
}

// MARK: - App

final class TimerController: NSObject, NSMenuDelegate {
    private let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let client: PetClient
    private let baseURL: URL
    private var lastTitle = ""
    private var lastStep = Int.min
    private var lastDisplayCheck = Date.distantPast
    private var displayAsleep = false
    private var countdownWasLive = false
    private var tickTimer: Timer?
    private var pollTimer: Timer?

    init(baseURL: URL) {
        self.baseURL = baseURL
        self.client = PetClient(endpoint: baseURL.appendingPathComponent("api/pet-state"))
        super.init()

        let menu = NSMenu()
        menu.delegate = self
        statusItem.menu = menu
        statusItem.button?.imagePosition = .imageLeading
        render()

        poll()
        pollTimer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in self?.poll() }
        rescheduleTick()
    }

    /// One tick a second, and only while a countdown is live. Measured on this
    /// Mac: a bare timer wakeup costs roughly 0.45% of a core per Hz once
    /// AppKit is in the loop, so a timer running while nothing changes is pure
    /// waste. With no session there is no timer at all.
    private func rescheduleTick() {
        tickTimer?.invalidate()
        tickTimer = nil
        if hasLiveCountdown() {
            let tick = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
                self?.render()
            }
            tick.tolerance = 0.2
            tickTimer = tick
        }
        render()
    }

    private func hasLiveCountdown() -> Bool {
        client.state?.timer.state == "running" || client.state?.timer.state == "paused"
    }

    private func poll() {
        client.fetch { [weak self] _, _ in
            guard let self else { return }
            let hadCountdown = self.countdownWasLive
            self.countdownWasLive = self.hasLiveCountdown()
            if hadCountdown != self.countdownWasLive {
                self.rescheduleTick()
            }
            self.render()
        }
    }

    /// Seconds left, from the server's absolute end time. Nil when no session
    /// is running. `stale` marks a figure we can no longer confirm.
    private func remaining() -> (seconds: Int, stale: Bool)? {
        guard let timer = client.state?.timer else { return nil }
        if timer.state == "paused", let seconds = timer.remainingSeconds {
            return (seconds, false)
        }
        guard timer.state == "running" else { return nil }
        if client.staleSince != nil, let seconds = timer.remainingSeconds {
            return (seconds, true)
        }
        guard let endsAtMs = timer.endsAtMs else { return nil }
        return (max(0, Int((endsAtMs / 1000 - Date().timeIntervalSince1970).rounded())), false)
    }

    private func clock(_ seconds: Int) -> String {
        String(format: "%d:%02d", seconds / 60, seconds % 60)
    }

    private func render() {
        guard let button = statusItem.button else { return }
        // Nothing to redraw to a sleeping display, and the cached frames are
        // still there when it wakes. The check itself talks to the window
        // server, so it is sampled every two seconds rather than every tick.
        let now = Date()
        if now.timeIntervalSince(lastDisplayCheck) > 2 {
            lastDisplayCheck = now
            displayAsleep = CGDisplayIsAsleep(CGMainDisplayID()) != 0
        }
        if displayAsleep { return }

        let left = remaining()
        var step = -1
        if let left, let planned = client.state?.timer.plannedMinutes, planned > 0 {
            let fraction = Double(left.seconds) / Double(planned * 60)
            step = max(0, min(fractionSteps, Int((fraction * Double(fractionSteps)).rounded())))
        }
        if step != lastStep {
            lastStep = step
            button.image = ringImage(step: step, height: 18)
        }

        var title = ""
        if let left {
            let paused = client.state?.timer.state == "paused"
            title = " " + (paused ? "❙❙ " : (left.stale ? "· " : "")) + clock(left.seconds)
        }
        if title != lastTitle {
            lastTitle = title
            if title.isEmpty {
                button.attributedTitle = NSAttributedString(string: "")
            } else {
                button.attributedTitle = NSAttributedString(string: title, attributes: [
                    .font: NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .regular),
                ])
            }
        }
    }

    // MARK: Menu

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        menu.addItem(disabled(statusLine()))
        if let timer = client.state?.timer, timer.state != "idle" {
            if !timer.label.isEmpty {
                menu.addItem(disabled(timer.label))
            }
            menu.addItem(.separator())
            if timer.state == "running" {
                menu.addItem(action("暂停", #selector(pause)))
            } else {
                menu.addItem(action("继续", #selector(resume)))
            }
            menu.addItem(action("停止", #selector(stop)))
        }
        menu.addItem(.separator())
        menu.addItem(action("打开 Time Manager", #selector(openUI)))
        menu.addItem(.separator())
        menu.addItem(action("退出", #selector(quit)))
    }

    /// Brief status from Time Manager when the menu opens.
    private func statusLine() -> String {
        guard let state = client.state, client.staleSince == nil else {
            return "连不上 Time Manager"
        }
        let vitality = ["high": "精神", "normal": "正常", "low": "蔫"][state.vitality.level] ?? state.vitality.level
        let presence = [
            "active": "在场", "idle": "发呆", "possibly_away": "可能不在",
            "away": "不在", "unknown": "看不见", "unmonitored": "未监测",
        ][state.presence.value] ?? state.presence.value
        let plan = state.hasPlan == false ? " · 今天还没计划" : ""
        return "\(vitality) · \(presence)\(plan)"
    }

    private func disabled(_ title: String) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        item.isEnabled = false
        return item
    }

    private func action(_ title: String, _ selector: Selector) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: selector, keyEquivalent: "")
        item.target = self
        return item
    }

    @objc private func pause() { client.post(path: "/api/sessions/pause") { _ in self.poll() } }
    @objc private func resume() { client.post(path: "/api/sessions/resume") { _ in self.poll() } }
    @objc private func stop() { client.post(path: "/api/sessions/stop") { _ in self.poll() } }
    @objc private func openUI() { NSWorkspace.shared.open(baseURL) }
    @objc private func quit() { NSApp.terminate(nil) }
}

// MARK: - Entry

func baseURLFromArguments() -> URL {
    let arguments = CommandLine.arguments
    if let index = arguments.firstIndex(of: "--url"), index + 1 < arguments.count,
       let url = URL(string: arguments[index + 1]) {
        return url
    }
    if let env = ProcessInfo.processInfo.environment["POMO_TIME_MANAGER_URL"],
       let url = URL(string: env) {
        return url
    }
    return URL(string: "http://127.0.0.1:4426")!
}

/// Headless render of the ring at several remaining fractions, for reviewing
/// the drawing without screenshotting anyone's actual menu bar.
func renderSheet(to directory: String) {
    let fileManager = FileManager.default
    try? fileManager.createDirectory(atPath: directory, withIntermediateDirectories: true)
    let steps = [-1, 0, 6, 12, 18, fractionSteps]
    for step in steps {
        for (name, pixels) in [("x1", 18), ("x4", 72)] {
            guard let rep = NSBitmapImageRep(
                bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels,
                bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
            ) else { continue }
            NSGraphicsContext.saveGraphicsState()
            NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
            drawTimerRing(remainingFraction: step < 0 ? nil : Double(step) / Double(fractionSteps),
                          size: CGSize(width: pixels, height: pixels))
            NSGraphicsContext.restoreGraphicsState()
            guard let png = rep.representation(using: .png, properties: [:]) else { continue }
            let label = step < 0 ? "plain" : "\(step)of\(fractionSteps)"
            try? png.write(to: URL(fileURLWithPath: "\(directory)/ring-\(label)-\(name).png"))
        }
    }
    print("[menubar-timer] rendered \(steps.count) rings to \(directory)")
}

let arguments = CommandLine.arguments

if let index = arguments.firstIndex(of: "--render") {
    let directory = index + 1 < arguments.count ? arguments[index + 1] : "./timer-render"
    renderSheet(to: directory)
    exit(0)
}

if arguments.contains("--check") {
    let client = PetClient(endpoint: baseURLFromArguments().appendingPathComponent("api/pet-state"))
    client.fetch { state, error in
        if let state {
            let plan = state.hasPlan.map { $0 ? "yes" : "no" } ?? "unknown"
            print("[menubar-timer] ok timer=\(state.timer.state) body=\(state.body) " +
                  "vitality=\(state.vitality.level) presence=\(state.presence.value) plan=\(plan)")
            exit(0)
        }
        print("[menubar-timer] failed: \(error ?? "unknown")")
        exit(1)
    }
    RunLoop.main.run()
}

let app = NSApplication.shared
// Accessory: a status item with no Dock tile and no menu bar of its own.
app.setActivationPolicy(.accessory)
let controller = TimerController(baseURL: baseURLFromArguments())
app.run()
