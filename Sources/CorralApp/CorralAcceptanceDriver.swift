#if DEBUG
import AppKit
import CorralContracts
import CryptoKit
import CorralUI
import CorralServices

/// Opt-in, process-local acceptance driver for the packaged development app.
/// It cannot start without a private test directory and an explicit non-production endpoint.
/// No HID events, general clipboard, production stores or production connections are used.
@MainActor
final class CorralAcceptanceDriver {
    enum Failure: Error { case unsafeConfiguration, invalidCommand, missingView }
    let directory: URL
    let coordinator: CorralApplicationCoordinator
    private var task: Task<Void, Never>?
    private var drag: AcceptanceDraggingInfo?
    private var lastKeyDispatchTime: TimeInterval = 0
    private var lastMouseDownDispatchUptime: TimeInterval = 0
    private var switchSamples: [[String: Any]] = []
    private var lastDrag: [String: Any] = [:]
    private var lastPointer: CGPoint?
    private var lastPointerEventUptime: TimeInterval = 0
    private var lastDragOut = ""
    private var lastMenu: [[String: Any]] = []
    private var keptMenu: NSMenu?
    private var lastMenuLive: [String: Any] = [:]

    static func directory(environment: [String: String]) throws -> URL? {
        guard let path = environment["CORRAL_NATIVE_ACCEPTANCE_DIRECTORY"] else { return nil }
        let directory = URL(fileURLWithPath: path).resolvingSymlinksInPath()
        guard directory.deletingLastPathComponent() == URL(fileURLWithPath: "/tmp", isDirectory: true).resolvingSymlinksInPath(),
              directory.lastPathComponent.hasPrefix("corral-native-acceptance-"),
              environment["CORRAL_NATIVE_BACKGROUND"] == "1",
              let rawEndpoint = environment["CORRAL_NATIVE_ENDPOINT"], let url = URL(string: rawEndpoint),
              let endpoint = try? ApprovedEndpoint(url: url), endpoint.port != 9900,
              (environment["CORRAL_NATIVE_TOKEN"]?.isEmpty == false || environment["CORRAL_NATIVE_BOOTSTRAP_RUNTIME"] == "1") else { throw Failure.unsafeConfiguration }
        let attributes = try FileManager.default.attributesOfItem(atPath: directory.path)
        guard attributes[.type] as? FileAttributeType == .typeDirectory,
              (attributes[.posixPermissions] as? NSNumber)?.intValue == 0o700,
              (attributes[.ownerAccountID] as? NSNumber)?.uint32Value == getuid() else { throw Failure.unsafeConfiguration }
        return directory
    }

    static func pasteboard(directory: URL) -> NSPasteboard {
        NSPasteboard(name: NSPasteboard.Name("corral.acceptance." + directory.lastPathComponent))
    }

    init(directory: URL, coordinator: CorralApplicationCoordinator) {
        self.directory = directory
        self.coordinator = coordinator
    }

    func start() {
        task = Task { @MainActor [weak self] in
            while let self, !Task.isCancelled {
                let commandURL = directory.appendingPathComponent("command.json")
                if FileManager.default.fileExists(atPath: commandURL.path) {
                    do {
                        let data = try Data(contentsOf: commandURL)
                        let command = try JSONSerialization.jsonObject(with: data) as? [String: Any] ?? [:]
                        try record("received", fields: ["command": command])
                        try FileManager.default.removeItem(at: commandURL)
                        let origin = ["scroll": "hit-tested-scroll-handler", "ime": "NSTextInputClient",
                                      "hover": "drag-destination-handler", "drop": "drag-destination-handler"][command["op"] as? String ?? ""] ?? "appkit-synthetic"
                        var reply: [String: Any] = ["id": command["id"] ?? "", "origin": origin]
                        do {
                            try await perform(command)
                            try await Task.sleep(for: .milliseconds(150))
                            reply["ok"] = true
                        } catch {
                            reply["ok"] = false
                            reply["error"] = String(describing: error)
                        }
                        try record("completed", fields: ["id": command["id"] ?? "", "ok": reply["ok"] ?? false, "error": reply["error"] ?? NSNull()])
                        reply["state"] = try snapshot(looks: command["op"] as? String == "looks", marks: command["op"] as? String == "marks")
                        let output = try JSONSerialization.data(withJSONObject: reply, options: [.prettyPrinted, .sortedKeys])
                        try output.write(to: directory.appendingPathComponent("result.json"), options: .atomic)
                    } catch {
                        try? Data(String(describing: error).utf8).write(to: directory.appendingPathComponent("driver-error.txt"), options: .atomic)
                    }
                }
                try? await Task.sleep(for: .milliseconds(30))
            }
        }
    }

    private func record(_ stage: String, fields: [String: Any] = [:]) throws {
        let url = directory.appendingPathComponent("command-receipts.jsonl")
        if !FileManager.default.fileExists(atPath: url.path) {
            guard FileManager.default.createFile(atPath: url.path, contents: nil, attributes: [.posixPermissions: 0o600]) else { throw Failure.unsafeConfiguration }
        }
        var row = fields
        row["stage"] = stage; row["pid"] = getpid(); row["time"] = Date().timeIntervalSince1970
        let handle = try FileHandle(forWritingTo: url)
        defer { try? handle.close() }
        try handle.seekToEnd()
        try handle.write(contentsOf: JSONSerialization.data(withJSONObject: row, options: [.sortedKeys]) + Data([10]))
    }

    private func terminal(_ command: [String: Any]) throws -> CorralNativeTerminalView {
        guard let ref = command["ref"] as? String,
              let view = coordinator.terminalView(for: try SessionReference(ref)) else { throw Failure.missingView }
        return view
    }

    private func perform(_ command: [String: Any]) async throws {
        guard let window = coordinator.windowController.window else { throw Failure.missingView }
        let workspace = coordinator.workspaceView
        window.contentView?.layoutSubtreeIfNeeded()
        switch command["op"] as? String {
        case "state", "looks", "marks": break
        case "resize-window":
            guard let width = command["width"] as? CGFloat, let height = command["height"] as? CGFloat,
                  width > 0, height > 0 else { throw Failure.invalidCommand }
            window.setContentSize(NSSize(width: width, height: height))
        case "sidebar-sequence":
            guard let sessions = command["sessions"] as? [String] else { throw Failure.invalidCommand }
            switchSamples = []
            for session in sessions {
                let preparationStarted = ProcessInfo.processInfo.systemUptime
                try await perform(["op": "sidebar", "session": session])
                // Locating/scrolling a test row is fixture preparation. Start
                // the response clock where the actual mouse-down is delivered.
                let started = lastMouseDownDispatchUptime
                while coordinator.workspaceState.visibleSessionID?.rawValue != session,
                      ProcessInfo.processInfo.systemUptime - started < 0.1 {
                    try await Task.sleep(for: .milliseconds(1))
                }
                let observed = ProcessInfo.processInfo.systemUptime
                switchSamples.append(["requested": session, "visible": coordinator.workspaceState.visibleSessionID?.rawValue ?? "",
                                      "milliseconds": (observed - started) * 1000,
                                      "preparationMilliseconds": (started - preparationStarted) * 1000,
                                      "totalMilliseconds": (observed - preparationStarted) * 1000,
                                      "dispatchUptime": started, "observedUptime": observed])
                try await Task.sleep(for: .milliseconds(30))
            }
        case "sidebar":
            guard let session = command["session"] as? String,
                  let row = workspace.sidebar.agents.firstIndex(where: { $0.sessionID?.rawValue == session }) else { throw Failure.missingView }
            let table = workspace.sidebar.agentsTable
            table.scrollRowToVisible(row)
            let rect = table.rect(ofRow: row)
            let point = CGPoint(x: rect.midX, y: rect.midY)
            if command["count"] as? Int == 2 {
                try click(table, point: point)
                try await Task.sleep(for: .milliseconds(60))
                try click(table, point: point, count: 2)
            } else {
                try click(table, point: point, jitter: command["jitter"] as? CGFloat ?? 0)
            }
        case "new-tab": try click(workspace.tabBar.createButton)
        case "exit-preview": try click(workspace.previewExitButton)
        case "rename-tab":
            // What the Tab's inline title editor commits.
            guard let id = command["tab"] as? String, let uuid = UUID(uuidString: id), let title = command["title"] as? String else { throw Failure.invalidCommand }
            workspace.tabBar.onRenameTab?(uuid, title)
        case "tab":
            guard let id = command["tab"] as? String, let uuid = UUID(uuidString: id),
                  let index = workspace.tabBar.tabs.firstIndex(where: { $0.id == uuid }) else { throw Failure.invalidCommand }
            let items = descendants(workspace.tabBar).filter { $0.accessibilityIdentifier() == "corral.tab" }
            guard items.indices.contains(index) else { throw Failure.missingView }
            items[index].scrollToVisible(items[index].bounds)
            try click(items[index])
        case "close-tab":
            guard let id = command["tab"] as? String, let uuid = UUID(uuidString: id),
                  let index = workspace.tabBar.tabs.firstIndex(where: { $0.id == uuid }) else { throw Failure.invalidCommand }
            let items = descendants(workspace.tabBar).filter { $0.accessibilityIdentifier() == "corral.tab" }
            guard items.indices.contains(index), let button = descendants(items[index]).first(where: { $0.accessibilityIdentifier() == "corral.tab.close" }) as? NSButton else { throw Failure.missingView }
            button.performClick(nil)
        case "adapt", "terminal-gui":
            // The real "适应当前窗口" / "切换为 GUI 模式" item from the menu a right-click on this Pane opens.
            let title = command["op"] as? String == "adapt" ? "适应当前窗口" : "切换为 GUI 模式"
            let view = try terminal(command)
            guard let window = view.window,
                  let event = NSEvent.mouseEvent(with: .rightMouseDown, location: view.convert(NSPoint(x: view.bounds.midX, y: view.bounds.midY), to: nil),
                                                 modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                                                 context: nil, eventNumber: 0, clickCount: 1, pressure: 1),
                  let menu = view.menu(for: event), // items only weakly reference their menu target
                  let item = menu.items.first(where: { $0.title == title }), let action = item.action,
                  NSApp.sendAction(action, to: item.target, from: item) else { throw Failure.missingView }
            withExtendedLifetime(menu) {}
        case "terminal-click":
            let view = try terminal(command)
            try click(view, point: CGPoint(x: command["x"] as? CGFloat ?? 60, y: command["y"] as? CGFloat ?? 80))
        case "terminal-drag":
            // A held-button drag paced like a real pointer: one event per tick, delivered as it is
            // produced, so the app's own event, input and network work competes the way it does live.
            let view = try terminal(command)
            guard let seconds = command["seconds"] as? Double, let rate = command["rate"] as? Double,
                  seconds > 0, rate > 0, let path = command["path"] as? [Double], path.count == 4 else { throw Failure.invalidCommand }
            // `column` pins x to one terminal cell (negative counts from the right), never the scroller gutter.
            let columnX = (command["column"] as? Int).flatMap { column in
                view.terminalCellMetrics.map { (CGFloat(column < 0 ? view.terminal.cols + column : column) + 0.5) * $0.width }
            }
            func point(_ progress: Double) -> CGPoint {
                let x = path[0] + (path[2] - path[0]) * progress, y = path[1] + (path[3] - path[1]) * progress
                return view.convert(CGPoint(x: columnX ?? view.bounds.width * x, y: view.bounds.height * (1 - y)), to: nil)
            }
            func send(_ type: NSEvent.EventType, _ location: CGPoint) throws {
                guard let event = NSEvent.mouseEvent(with: type, location: location, modifierFlags: [],
                    timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
                    eventNumber: 0, clickCount: 1, pressure: type == .leftMouseUp ? 0 : 1) else { throw Failure.invalidCommand }
                window.sendEvent(event)
            }
            // `cycles` sweeps start -> end -> start that many times (a full-amplitude scrollbar shake).
            let cycles = command["cycles"] as? Double ?? 0
            func progress(_ t: Double) -> Double {
                guard cycles > 0 else { return t }
                let phase = (t * cycles).truncatingRemainder(dividingBy: 1)
                return phase < 0.5 ? phase * 2 : 2 - phase * 2
            }
            let count = Int(seconds * rate)
            let started = Date().timeIntervalSince1970
            try send(.leftMouseDown, point(0))
            for index in 1...count {
                try await Task.sleep(for: .seconds(1 / rate))
                try send(.leftMouseDragged, point(progress(Double(index) / Double(count))))
            }
            try send(.leftMouseUp, point(progress(1)))
            lastDrag = ["events": count, "startedWall": started, "releasedWall": Date().timeIntervalSince1970]
        case "scroll":
            let view = try terminal(command)
            // NSEvent has no public scroll constructor without CGEvent. Exercise
            // the hit-tested responder's scroll handler; this is not OS wheel evidence.
            let event = AcceptanceScrollEvent(window: window, location: view.convert(CGPoint(x: 60, y: 80), to: nil),
                delta: command["delta"] as? CGFloat ?? 0, precise: command["precise"] as? Bool ?? true)
            guard let content = window.contentView,
                  content.hitTest(content.convert(event.locationInWindow, from: nil)) === view else { throw Failure.missingView }
            view.scrollWheel(with: event)
        case "key":
            let flags = NSEvent.ModifierFlags(rawValue: command["modifiers"] as? UInt ?? 0)
            let text = command["text"] as? String ?? ""
            guard let event = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: flags,
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
                characters: text, charactersIgnoringModifiers: command["plain"] as? String ?? text,
                isARepeat: false, keyCode: command["code"] as? UInt16 ?? 0) else { throw Failure.invalidCommand }
            // A background test window is intentionally not the app's key window.
            // Route exactly to its shortcut chain and first responder, without activation.
            if !flags.contains(.command) || !window.performKeyEquivalent(with: event) {
                lastKeyDispatchTime = Date().timeIntervalSince1970
                window.sendEvent(event)
            }
        case "ime":
            let view = try terminal(command)
            view.setMarkedText(command["marked"] as? String ?? "", selectedRange: NSRange(location: 1, length: 0), replacementRange: NSRange(location: NSNotFound, length: 0))
            if let committed = command["commit"] as? String { view.insertText(committed, replacementRange: NSRange(location: NSNotFound, length: 0)) }
        case "clipboard":
            let pasteboard = Self.pasteboard(directory: directory)
            pasteboard.clearContents()
            if let text = command["text"] as? String { pasteboard.setString(text, forType: .string) }
            if let path = command["file"] as? String { pasteboard.writeObjects([URL(fileURLWithPath: path) as NSURL]) }
            if let path = command["image"] as? String { pasteboard.setData(try Data(contentsOf: URL(fileURLWithPath: path)), forType: .png) }
        case "hover", "drop":
            let stage = workspace.stageContainer
            let point = CGPoint(x: command["x"] as? CGFloat ?? 0, y: command["y"] as? CGFloat ?? 0)
            guard let session = command["session"] as? String,
                  let source = workspace.sidebar.agents.first(where: { $0.sessionID?.rawValue == session })?.sessionID else { throw Failure.invalidCommand }
            let drag = AcceptanceDraggingInfo(window: window, location: stage.splitView.convert(point, to: nil), source: source)
            self.drag = drag
            guard stage.draggingUpdated(drag) == .move else { throw Failure.invalidCommand }
            if command["op"] as? String == "drop", !stage.performDragOperation(drag) { throw Failure.invalidCommand }
        case "cancel-drop": workspace.stageContainer.draggingExited(drag); drag = nil
        case "close-pane":
            guard let session = command["session"] as? String,
                  let button = workspace.stageContainer.splitView.closeButtons[SessionID(session)] else { throw Failure.missingView }
            button.performClick(nil)
        case "splitter":
            let overlay = workspace.stageContainer.splitView
            guard let path = command["path"] as? String,
                  let divider = overlay.projection.dividers.first(where: { $0.path == path }) else { throw Failure.invalidCommand }
            let point = CGPoint(x: divider.frame.midX, y: divider.frame.midY)
            let offset = command["delta"] as? CGFloat ?? 0
            let final = CGPoint(x: point.x + (divider.direction == .horizontal ? offset : 0), y: point.y + (divider.direction == .vertical ? offset : 0))
            try events(in: overlay, points: [(.leftMouseDown, point), (.leftMouseDragged, final), (.leftMouseUp, final)])
        case "preferences":
            var preferences = coordinator.userPreferences
            if let family = command["font"] as? String { preferences.fontFamily = family }
            if let size = command["size"] as? Int { preferences.fontSize = size }
            if let theme = command["theme"] as? String { preferences.theme = ThemePreference(rawValue: theme) ?? preferences.theme }
            if let mode = command["piOpenMode"] as? String { preferences.piOpenMode = PiOpenMode(rawValue: mode) ?? preferences.piOpenMode }
            if let layout = command["sidebarLayout"] as? String { preferences.sidebarLayout = SidebarLayout(rawValue: layout) ?? preferences.sidebarLayout }
            if let order = command["sidebarOrder"] as? String { preferences.sidebarOrder = SidebarOrder(rawValue: order) ?? preferences.sidebarOrder }
            try await coordinator.updateUserPreferences(preferences)
        case "new-agent-dialog": coordinator.showNewAgentDialog()
        case "settings": workspace.onSettings?()
        case "click-ax":
            // Clicks the first visible view with this accessibility identifier (dialogs are searched first).
            guard let identifier = command["identifier"] as? String, let content = window.contentView else { throw Failure.invalidCommand }
            let candidates = descendants(content).reversed().filter { $0.accessibilityIdentifier() == identifier && !$0.isHiddenOrHasHiddenAncestor }
            guard let target = candidates.first else { throw Failure.missingView }
            if command["native"] as? Bool == true {
                // A window-routed press and release at the control's centre, as a real click would hit-test it.
                let center = target.convert(CGPoint(x: target.bounds.midX, y: target.bounds.midY), to: nil)
                guard window.contentView?.hitTest(center) === target else { throw HitTestMismatch(description: "\(identifier) is covered at \(center)") }
                try click(target)
            } else if let button = target as? NSButton { button.performClick(nil) } else { try click(target) }
        case "pointer":
            // Moves an app-local pointer through window points, dwelling `ms` at each: every tracking area on the
            // workspace, its chrome icon controls and its table rows whose rectangle a move crosses gets the enter/exit
            // AppKit would send. Not OS cursor tracking.
            guard let path = command["path"] as? [[CGFloat]], path.allSatisfy({ $0.count == 3 }) else { throw Failure.invalidCommand }
            for step in path {
                let point = CGPoint(x: step[0], y: step[1])
                let owners: [NSView] = [workspace] + descendants(workspace).filter { $0 is CorralChromeIconButton || $0 is NSTableRowView }
                for view in owners {
                    for area in view.trackingAreas {
                        let rect = view.convert(area.options.contains(.inVisibleRect) ? view.visibleRect : area.rect, to: nil)
                        let was = lastPointer.map(rect.contains) ?? false, now = rect.contains(point) && !view.isHiddenOrHasHiddenAncestor
                        guard was != now, let owner = area.owner as? NSResponder,
                              let event = NSEvent.enterExitEvent(with: now ? .mouseEntered : .mouseExited, location: point, modifierFlags: [],
                                                                 timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                                                                 context: nil, eventNumber: 0, trackingNumber: 0, userData: nil) else { continue }
                        lastPointerEventUptime = ProcessInfo.processInfo.systemUptime
                        if now { owner.mouseEntered(with: event) } else { owner.mouseExited(with: event) }
                    }
                }
                lastPointer = point
                if step[2] > 0 { try await Task.sleep(for: .milliseconds(Int(step[2]))) }
            }
        case "cursor-source":
            // What the floating sidebar reads as the cursor when a lock ends: this app-local pointer, or the real cursor.
            switch command["source"] as? String {
            case "pointer": workspace.overrideSidebarCursor { [weak self] in self?.lastPointer }
            case "point":
                guard let x = command["x"] as? CGFloat, let y = command["y"] as? CGFloat else { throw Failure.invalidCommand }
                workspace.overrideSidebarCursor { CGPoint(x: x, y: y) }
            case "real": workspace.overrideSidebarCursor(nil)
            default: throw Failure.invalidCommand
            }
        case "batch":
            // Sub-commands back to back inside the app, each after its own `waitMs`, for timings tighter than one round trip.
            guard let steps = command["commands"] as? [[String: Any]] else { throw Failure.invalidCommand }
            for step in steps {
                if let wait = step["waitMs"] as? Int, wait > 0 { try await Task.sleep(for: .milliseconds(wait)) }
                try await perform(step)
            }
        case "row-action":
            // A sidebar row's accessibility press, or one of its context-menu items by title, as VoiceOver performs them.
            let sidebar = workspace.sidebar
            let (table, row): (NSTableView, Int?) = if let space = command["space"] as? String {
                (sidebar.spacesTable, sidebar.spaces.firstIndex { $0.id.uuidString == space })
            } else {
                (sidebar.agentsTable, sidebar.agents.firstIndex { $0.sessionID?.rawValue == command["session"] as? String })
            }
            guard let row, let cell = table.view(atColumn: 0, row: row, makeIfNecessary: true) else { throw Failure.missingView }
            if let title = command["title"] as? String {
                guard let action = cell.accessibilityCustomActions()?.first(where: { $0.name == title }), action.handler?() == true else { throw Failure.missingView }
            } else if !cell.accessibilityPerformPress() { throw Failure.missingView }
        case "agent-events":
            // Presses, drags and releases on the Agents list at window points, in order, as the table receives them.
            guard let steps = command["events"] as? [[Any]] else { throw Failure.invalidCommand }
            let table = workspace.sidebar.agentsTable
            let kinds: [String: NSEvent.EventType] = ["down": .leftMouseDown, "drag": .leftMouseDragged, "up": .leftMouseUp]
            try events(in: table, points: steps.map { step -> (NSEvent.EventType, CGPoint) in
                guard step.count == 3, let kind = (step[0] as? String).flatMap({ kinds[$0] }),
                      let x = step[1] as? CGFloat, let y = step[2] as? CGFloat else { throw Failure.invalidCommand }
                return (kind, table.convert(CGPoint(x: x, y: y), from: nil))
            })
        case "agent-menu":
            // The Agents list's right-click menu at a window point; `title` performs the item starting with it, and `keep`
            // holds the menu for "fire-kept-menu". `width`×`height` resizes the window right after, in the same turn, before
            // anything the item queued has run.
            guard let x = command["x"] as? CGFloat, let y = command["y"] as? CGFloat,
                  let event = NSEvent.mouseEvent(with: .rightMouseDown, location: CGPoint(x: x, y: y), modifierFlags: [],
                                                 timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                                                 context: nil, eventNumber: 0, clickCount: 1, pressure: 1) else { throw Failure.invalidCommand }
            let menu = workspace.sidebar.agentsTable.menu(for: event)
            menu?.update()
            lastMenu = menu?.items.map { ["title": $0.title, "enabled": $0.isEnabled] } ?? []
            if command["keep"] as? Bool == true { keptMenu = menu }
            if let prefix = command["title"] as? String {
                guard let item = menu?.items.first(where: { $0.title.hasPrefix(prefix) }), item.isEnabled, let action = item.action,
                      NSApp.sendAction(action, to: item.target, from: item) else { throw Failure.missingView }
                lastMenu = lastMenu.map { $0.merging(["firedOnStage": workspace.stageContainer.splitView.bounds.width]) { $1 } }
                if let width = command["width"] as? CGFloat, let height = command["height"] as? CGFloat {
                    window.setContentSize(NSSize(width: width, height: height))
                }
            }
            withExtendedLifetime(menu) {}
        case "agent-menu-live":
            // The Agents list's right-click menu really tracking (NSMenu.popUp's modal loop). While it is open the window
            // takes `width`×`height`; `ms` later the item starting with `title` is chosen, still open, and tracking ends.
            guard let x = command["x"] as? CGFloat, let y = command["y"] as? CGFloat, let width = command["width"] as? CGFloat,
                  let height = command["height"] as? CGFloat, let ms = command["ms"] as? Int, let prefix = command["title"] as? String,
                  let event = NSEvent.mouseEvent(with: .rightMouseDown, location: CGPoint(x: x, y: y), modifierFlags: [],
                                                 timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                                                 context: nil, eventNumber: 0, clickCount: 1, pressure: 1),
                  let menu = workspace.sidebar.agentsTable.menu(for: event) else { throw Failure.invalidCommand }
            keptMenu = menu
            lastMenuLive = ["tracking": false]
            let began = Date()
            let tracking = NotificationCenter.default.addObserver(forName: NSMenu.didBeginTrackingNotification, object: menu, queue: nil) { [weak self] _ in
                MainActor.assumeIsolated { self?.lastMenuLive["tracking"] = true }
            }
            defer { NotificationCenter.default.removeObserver(tracking) }
            let resize = Timer(timeInterval: 0.3, repeats: false) { [weak self] _ in
                MainActor.assumeIsolated { self?.coordinator.windowController.window?.setContentSize(NSSize(width: width, height: height)) }
            }
            let choose = Timer(timeInterval: 0.3 + Double(ms) / 1000, repeats: false) { [weak self] _ in
                MainActor.assumeIsolated {
                    guard let self, let menu = self.keptMenu else { return }
                    if let index = menu.items.firstIndex(where: { $0.title.hasPrefix(prefix) }) {
                        self.lastMenuLive["enabledWhileOpen"] = menu.items[index].isEnabled
                        self.lastMenuLive["chosenAfter"] = Date().timeIntervalSince(began)
                        menu.performActionForItem(at: index)
                    }
                    menu.cancelTracking()
                }
            }
            RunLoop.main.add(resize, forMode: .common)
            RunLoop.main.add(choose, forMode: .common)
            menu.popUp(positioning: nil, at: workspace.sidebar.agentsTable.convert(CGPoint(x: x, y: y), from: nil), in: workspace.sidebar.agentsTable)
            lastMenuLive["trackedSeconds"] = Date().timeIntervalSince(began)
        case "fire-kept-menu":
            // An item of the kept menu fired later, as a menu left open across a change fires it: without validating it again.
            guard let prefix = command["title"] as? String, let item = keptMenu?.items.first(where: { $0.title.hasPrefix(prefix) }),
                  let action = item.action, NSApp.sendAction(action, to: item.target, from: item) else { throw Failure.missingView }
        case "drag-source":
            // "record" notes a card dragged out of the Agents column instead of starting AppKit's drag session (the window
            // server's drag cannot follow synthetic events); "real" restores it. A recorded card is dropped with "drop".
            workspace.sidebar.overrideAgentDragOut(command["source"] as? String == "record" ? { [weak self] id in self?.lastDragOut = id.rawValue } : nil)
        case "agent-press":
            // One half of a press on an agent row, so a held press can be observed between the two.
            guard let session = command["session"] as? String, let phase = command["phase"] as? String,
                  let row = workspace.sidebar.agents.firstIndex(where: { $0.sessionID?.rawValue == session }) else { throw Failure.invalidCommand }
            let table = workspace.sidebar.agentsTable, rect = table.rect(ofRow: row)
            try events(in: table, points: [(phase == "down" ? .leftMouseDown : .leftMouseUp, CGPoint(x: rect.midX, y: rect.midY))])
        case "create-agent":
            // The coordinator path the New Agent dialog submits, anchored at the given session's workspace.
            guard let provider = command["provider"] as? String, let name = command["name"] as? String,
                  let anchor = command["anchor"] as? String,
                  let descriptor = coordinator.sessionDescriptor(referenceID: anchor) else { throw Failure.invalidCommand }
            _ = try await coordinator.createAgent(workspace: descriptor.workingDirectory, anchorReference: descriptor.key.reference,
                                                  provider: provider, name: name, bypass: false, deviceID: descriptor.key.deviceID)
        case "close-agent-dialog":
            // The sidebar row's real "关闭 agent-cli" menu item, as a right-click would offer it.
            guard let session = command["session"] as? String,
                  let agent = workspace.sidebar.agents.first(where: { $0.sessionID?.rawValue == session }),
                  let menu = workspace.sidebar.agentContextMenu(for: agent.id),
                  let item = menu.items.first(where: { $0.title == "关闭 agent-cli" }), let action = item.action,
                  NSApp.sendAction(action, to: item.target, from: item) else { throw Failure.missingView }
        case "dialog-button":
            // A button of the presented dialog, by title or identifier (e.g. "取消", a provider tile, the bypass switch).
            guard let name = command["button"] as? String, let content = window.contentView,
                  let button = descendants(content).compactMap({ $0 as? NSButton }).first(where: { $0.title == name || $0.identifier?.rawValue == name }) else { throw Failure.missingView }
            button.performClick(nil)
        case "conversation-scroll":
            // Scrolls the structured transcript's own clip view (not OS wheel input).
            let pane = try conversationPane(command)
            let clip = pane.transcript.scrollView.contentView
            let target = command["to"] as? String
            let y: CGFloat = target == "top" ? 0 : target == "bottom" ? max(0, (pane.transcript.scrollView.documentView?.frame.height ?? 0) - clip.bounds.height)
                : clip.bounds.minY + (command["delta"] as? CGFloat ?? 0)
            clip.scroll(to: NSPoint(x: 0, y: max(0, y)))
            pane.transcript.scrollView.reflectScrolledClipView(clip)
        case "conversation-click":
            // Clicks a structured row control (disclosure, tool header, retry) through the window like a pointer.
            let pane = try conversationPane(command)
            guard let identifier = command["identifier"] as? String else { throw Failure.invalidCommand }
            let index = command["index"] as? Int ?? 0
            // Only controls actually on screen; overscan rows outside the clip view are not clickable.
            let matches = descendants(pane).filter { $0.accessibilityIdentifier() == identifier && !$0.isHiddenOrHasHiddenAncestor && !$0.visibleRect.isEmpty }
                .sorted { $0.convert($0.bounds, to: nil).maxY > $1.convert($1.bounds, to: nil).maxY }
            guard matches.indices.contains(index) else { throw Failure.missingView }
            let target = matches[index]
            let point = target.convert(CGPoint(x: target.bounds.midX, y: target.bounds.midY), to: nil)
            guard let content = window.contentView, let hit = content.hitTest(content.convert(point, from: nil)),
                  hit === target || hit.isDescendant(of: target) else {
                throw HitTestMismatch(description: String(describing: window.contentView?.hitTest(window.contentView!.convert(point, from: nil))))
            }
            try click(target)
        case "composer-edit", "composer-ime":
            // App-local NSTextInputClient path; this does not certify the OS candidate-window UI.
            let pane = try conversationPane(command)
            let editor = pane.composer.editor
            guard !editor.isHiddenOrHasHiddenAncestor, editor.window === window else { throw Failure.missingView }
            window.makeFirstResponder(editor)
            if command["replace"] as? Bool == true { editor.setSelectedRange(NSRange(location: 0, length: (editor.string as NSString).length)) }
            if command["op"] as? String == "composer-ime" {
                let marked = command["marked"] as? String ?? ""
                editor.setMarkedText(marked, selectedRange: NSRange(location: (marked as NSString).length, length: 0), replacementRange: NSRange(location: NSNotFound, length: 0))
                if let text = command["commit"] as? String { editor.insertText(text, replacementRange: NSRange(location: NSNotFound, length: 0)) }
            } else { editor.insertText(command["text"] as? String ?? "", replacementRange: NSRange(location: NSNotFound, length: 0)) }
        case "composer-action":
            let pane = try conversationPane(command)
            try click(pane.composer.actionButton)
        case "conversation-model-picker", "conversation-model-select", "conversation-thinking-select":
            guard let ref = command["ref"] as? String,
                  let controller = coordinator.conversationControllers.first(where: { $0.key.reference.rawValue == ref }) else { throw Failure.missingView }
            if command["op"] as? String == "conversation-model-picker" { try click(controller.header.modelButton) }
            else {
                guard let picker = controller.modelPicker, let value = command["value"] as? String else { throw Failure.missingView }
                // Clicks the chip or segment through the popover window, like a pointer.
                let button: NSButton? = command["op"] as? String == "conversation-model-select"
                    ? picker.chips.first { $0.choice.id == value && $0.choice.provider == command["provider"] as? String }
                    : picker.thinkingControl?.buttons.first { $0.identifier?.rawValue == value }
                guard let button, button.isEnabled else { throw Failure.missingView }
                try click(button)
            }
        case "composer-attachment-fixture":
            // Explicit post-picker callback fixture, NOT a claim of OS OpenPanel file selection.
            guard let ref = command["ref"] as? String, let names = command["files"] as? [String],
                  let controller = coordinator.conversationControllers.first(where: { $0.key.reference.rawValue == ref }) else { throw Failure.missingView }
            let root = directory.resolvingSymlinksInPath()
            let urls = try names.map { name -> URL in
                let file = directory.appendingPathComponent(name).resolvingSymlinksInPath()
                guard name == (name as NSString).lastPathComponent, file.deletingLastPathComponent() == root else { throw Failure.unsafeConfiguration }
                return file
            }
            try record("attachment_selection_fixture", fields: ["files": names])
            controller.addAttachments(urls)
        case "composer-library-edit":
            guard let content = window.contentView,
                  let title = descendants(content).compactMap({ $0 as? NSTextField }).first(where: { $0.accessibilityIdentifier() == "corral.prompts.title" }),
                  let editor = descendants(content).compactMap({ $0 as? NSTextView }).first(where: { $0.accessibilityIdentifier() == "corral.prompts.editor" }) else { throw Failure.missingView }
            title.stringValue = command["title"] as? String ?? ""
            window.makeFirstResponder(editor)
            editor.insertText(command["text"] as? String ?? "", replacementRange: NSRange(location: 0, length: editor.string.utf16.count))
        case "composer-attachment-cancel":
            guard let ref = command["ref"] as? String, let panel = coordinator.conversationControllers.first(where: { $0.key.reference.rawValue == ref })?.attachmentPanel else { throw Failure.missingView }
            panel.cancel(nil)
        case "action-edit":
            guard let ref = command["ref"] as? String, let text = command["text"] as? String,
                  let controller = coordinator.conversationControllers.first(where: { $0.key.reference.rawValue == ref }) else { throw Failure.missingView }
            let editor: NSTextView
            if controller.header.isRenaming {
                window.makeFirstResponder(controller.header.renameField)
                guard let fieldEditor = controller.header.renameField.currentEditor() as? NSTextView else { throw Failure.missingView }
                editor = fieldEditor
            } else {
                guard let panel = controller.operations.panel, panel.action == .compact else { throw Failure.missingView }
                editor = panel.instructions; window.makeFirstResponder(editor)
            }
            editor.setSelectedRange(NSRange(location: 0, length: (editor.string as NSString).length))
            editor.insertText(text, replacementRange: NSRange(location: NSNotFound, length: 0))
        case "action-select":
            guard let ref = command["ref"] as? String, let choice = command["choice"] as? String,
                  let panel = coordinator.conversationControllers.first(where: { $0.key.reference.rawValue == ref })?.operations.panel,
                  panel.selectChoice(choice) else { throw Failure.missingView }
        case "action-save":
            // Native remote save button (not unimplemented NSSavePanel.ok:); no host keyboard/mouse.
            guard let ref = command["ref"] as? String,
                  let panel = coordinator.conversationControllers.first(where: { $0.key.reference.rawValue == ref })?.operations.panel?.savePanel else { throw Failure.missingView }
            if command["cancel"] as? Bool == true { panel.cancel(nil) }
            else {
                guard panel.directoryURL?.resolvingSymlinksInPath() == directory, panel.nameFieldStringValue == "exported-session.html" else { throw Failure.unsafeConfiguration }
                try record("save_press_requested", fields: ["id": command["id"] ?? ""])
                guard let prompt = panel.prompt else { throw Failure.missingView }
                try await MainActor.run { try CorralAcceptanceSavePanel.press(prompt: prompt) }
                try record("save_press_returned", fields: ["id": command["id"] ?? ""])
            }
        case "conversation-action":
            // Native menu item target/action, without entering NSMenu's modal pointer-tracking loop.
            guard let ref = command["ref"] as? String, let raw = command["action"] as? String,
                  let action = CorralActionID(rawValue: raw),
                  let controller = coordinator.conversationControllers.first(where: { $0.key.reference.rawValue == ref }),
                  !controller.header.moreButton.isHiddenOrHasHiddenAncestor,
                  let menu = controller.header.makeActionMenu?(), menu.performAction(action) else { throw Failure.missingView }
            if action == .export {
                controller.operations.panel?.savePanelPresenter = { [weak self] panel, window, completion in
                    guard let self, let window else { completion(.cancel, nil); return }
                    // Configure before presenting: post-presentation setters do not update the remote panel.
                    panel.directoryURL = self.directory
                    panel.nameFieldStringValue = "exported-session.html"
                    panel.prompt = "保存 HTML"
                    panel.beginSheetModal(for: window) { response in
                        try? self.record("save_panel_completed", fields: ["response": response.rawValue, "filename": panel.url?.lastPathComponent ?? ""])
                        completion(response, panel.url)
                    }
                    try? self.record("save_panel_presented")
                }
            }
        case "conversation-mode":
            // Presses the viewport header's GUI/terminal segment through the window, like a pointer click.
            guard let ref = command["ref"] as? String, let mode = command["mode"] as? String,
                  let controller = coordinator.conversationControllers.first(where: { $0.key.reference.rawValue == ref }),
                  let button = controller.header.modeControl.buttons.first(where: { $0.identifier?.rawValue == mode }),
                  !button.isHiddenOrHasHiddenAncestor else { throw Failure.missingView }
            try click(button)
        case "quit":
            await coordinator.stop()
            NSApp.terminate(nil)
        default: throw Failure.invalidCommand
        }
        window.contentView?.layoutSubtreeIfNeeded()
        window.displayIfNeeded()
    }

    private func click(_ view: NSView, point: CGPoint? = nil, jitter: CGFloat = 0, count: Int = 1) throws {
        let point = point ?? CGPoint(x: view.bounds.midX, y: view.bounds.midY)
        let end = CGPoint(x: point.x + jitter, y: point.y)
        var points: [(NSEvent.EventType, CGPoint)] = [(.leftMouseDown, point)]
        if jitter != 0 { points.append((.leftMouseDragged, end)) }
        points.append((.leftMouseUp, end))
        try events(in: view, points: points, count: count)
    }

    private func events(in view: NSView, points: [(NSEvent.EventType, CGPoint)], count: Int = 1) throws {
        guard let window = view.window else { throw Failure.missingView }
        let events = try points.map { type, point in
            guard let event = NSEvent.mouseEvent(with: type, location: view.convert(point, to: nil), modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
                eventNumber: 0, clickCount: count, pressure: type == .leftMouseUp ? 0 : 1) else { throw Failure.invalidCommand }
            return event
        }
        // The sidebar's custom table does not nest a tracking loop. Posting its
        // synthetic drag events can coalesce and alter a precise 4pt gesture.
        if view is NSTableView {
            if events[0].type == .leftMouseDown { lastMouseDownDispatchUptime = ProcessInfo.processInfo.systemUptime }
            for event in events { window.sendEvent(event) }
            return
        }
        for event in events.dropFirst() { NSApp.postEvent(event, atStart: false) }
        if events[0].type == .leftMouseDown { lastMouseDownDispatchUptime = ProcessInfo.processInfo.systemUptime }
        window.sendEvent(events[0])
        while let event = NSApp.nextEvent(matching: [.leftMouseDragged, .leftMouseUp], until: .distantPast, inMode: .default, dequeue: true) { window.sendEvent(event) }
    }

    private func conversationPane(_ command: [String: Any]) throws -> CorralConversationPaneView {
        guard let ref = command["ref"] as? String,
              let controller = coordinator.conversationControllers.first(where: { $0.key.reference.rawValue == ref }) else { throw Failure.missingView }
        return controller.pane
    }

    private func conversationSnapshot(window: NSWindow) -> [[String: Any]] {
        coordinator.conversationControllers.map { controller in
            let pane = controller.pane
            let state = controller.paneState()
            let rows: [[String: Any]] = state.rows.map { row in
                var kind: String
                switch row.kind {
                case .user: kind = "user"
                case .assistant: kind = "assistant"
                case .reasoning: kind = "reasoning"
                case .tool: kind = "tool"
                case .notice: kind = "notice"
                case let .other(value): kind = value
                }
                return ["id": row.id, "kind": kind, "revision": row.revision, "text": String(row.text.prefix(400)),
                        "textBytes": row.text.utf8.count, "body": String(describing: row.body), "streaming": row.streaming,
                        "toolName": row.toolName ?? "", "toolPhase": row.toolPhase ?? "", "expanded": pane.transcript.expanded.contains(row.id),
                        "toolOutput": row.toolOutput.map { String($0.prefix(400)) } ?? NSNull()]
            }
            let frame = pane.convert(pane.bounds, to: nil)
            let clip = pane.transcript.scrollView.contentView.bounds
            return [
                "ref": controller.key.reference.rawValue, "presented": controller.presentsConversation, "hidden": pane.isHiddenOrHasHiddenAncestor,
                "header": [
                    "visible": !controller.header.isHiddenOrHasHiddenAncestor && controller.header.superview != nil,
                    "frame": rect(controller.header.convert(controller.header.bounds, to: nil)),
                    "mode": controller.header.state.mode.rawValue, "pendingMode": controller.header.state.pendingMode?.rawValue ?? NSNull(),
                    "canSwitch": controller.header.state.canSwitch.map { $0 as Any } ?? NSNull(),
                    "switcherVisible": !controller.header.modeControl.isHidden,
                    "actionsVisible": !controller.header.moreButton.isHidden,
                    "actions": controller.actionMenu()?.entries.map { ["id": $0.spec.id.rawValue, "title": $0.title, "availability": String(describing: $0.availability)] } ?? [],
                    "status": controller.header.statusLabel.stringValue, "notice": controller.header.state.notice ?? NSNull()
                ] as [String: Any],
                "actionPanel": controller.operations.panel.map { panel in
                    ["action": panel.action.rawValue, "visible": panel.presentedWindow != nil, "busy": panel.busy,
                     "status": panel.statusLabel.stringValue, "completed": panel.completed, "requiresForce": panel.requiresForce,
                     "savePanelVisible": panel.savePanel?.isVisible ?? false,
                     "choices": panel.choices.map { ["id": $0.id, "title": $0.title, "detail": $0.detail, "current": $0.current] as [String: Any] }
                    ] as [String: Any]
                } ?? [:],
                "modelPicker": ["visible": controller.modelPicker.map { $0.isViewLoaded && $0.view.window?.isVisible == true } ?? false,
                    "size": controller.modelPicker.map { [$0.preferredContentSize.width, $0.preferredContentSize.height] } ?? [],
                    "selected": controller.modelPicker?.chips.first(where: \.isSelected).map { $0.choice.provider + "/" + $0.choice.id } ?? NSNull(),
                    "level": controller.modelPicker?.thinkingControl?.selectedID ?? NSNull(),
                    "models": controller.controls.models.map { ["id": $0.id, "provider": $0.provider, "name": $0.name] },
                    "levels": controller.controls.levels, "pending": controller.controls.settingsPending,
                    "status": controller.controls.modelStatus] as [String: Any],
                "renaming": controller.header.isRenaming,
                "nativeSessionID": controller.sessionID ?? "",
                "composer": [
                    "text": pane.composer.draft, "marked": pane.composer.editor.hasMarkedText(),
                    "ready": pane.composer.state.ready, "sending": pane.composer.state.sending, "stopping": pane.composer.state.stopping,
                    "actionEnabled": pane.composer.actionButton.isEnabled,
                    "actionLabel": pane.composer.actionButton.accessibilityLabel() ?? "",
                    "stopVisible": !pane.composer.stopButton.isHidden, "stopEnabled": pane.composer.stopButton.isEnabled,
                    "attachmentPanelVisible": controller.attachmentPanel?.isVisible ?? false,
                    "attachments": pane.composer.attachments.map { ["id": $0.id.uuidString, "name": $0.url.lastPathComponent, "image": $0.isImage] as [String: Any] },
                    "suggestions": pane.composer.suggestions.map { ["id": $0.id, "title": $0.title, "detail": $0.detail] },
                    "status": pane.composer.statusLabel.stringValue,
                    "focused": window.firstResponder === pane.composer.editor,
                    "frame": rect(pane.composer.convert(pane.composer.bounds, to: nil))
                ] as [String: Any],
                "usage": controller.usageDashboard.map { dashboard in
                    ["visible": dashboard.presentedWindow != nil,
                     "labels": dashboard.isViewLoaded ? descendants(dashboard.view).compactMap { view -> [String: String]? in
                         guard let field = view as? NSTextField else { return nil }
                         return ["id": field.accessibilityIdentifier() ?? "", "text": field.stringValue]
                     } : []] as [String: Any]
                } ?? [:],
                "lane": controller.lane == .windowed ? "windowed" : "control", "nativeMode": String(describing: controller.nativeMode),
                "managed": controller.managed, "unavailable": controller.unavailable,
                "phase": String(describing: controller.phase), "viewID": controller.transcript?.viewID ?? "",
                "liveSeq": controller.transcript?.liveSeq ?? 0, "snapshotSeq": controller.ready?.snapshotSeq ?? 0,
                "windowed": controller.windowed, "stream": controller.projection.stream ?? NSNull(), "streamSeq": controller.projection.lastSeq,
                "title": state.title, "model": state.modelLabel ?? "", "running": state.running.map { $0 as Any } ?? NSNull(),
                "older": String(describing: state.older), "rows": rows, "rowCount": rows.count,
                "focused": (window.firstResponder as? NSView)?.isDescendant(of: pane) == true,
                "followsTail": pane.transcript.followsTail, "scrollY": clip.minY, "viewportHeight": clip.height,
                "documentHeight": pane.transcript.scrollView.documentView?.frame.height ?? 0,
                "frame": rect(frame), "pixelROI": rect(CGRect(x: frame.minX * window.backingScaleFactor,
                    y: (window.frame.height - frame.maxY) * window.backingScaleFactor,
                    width: frame.width * window.backingScaleFactor, height: frame.height * window.backingScaleFactor))
            ]
        }
    }

    private func descendants(_ view: NSView) -> [NSView] { view.subviews.flatMap { [$0] + descendants($0) } }

    /// Every provider mark on screen as it is drawn: where it sits (a Tab, by title, or the Agents list), what it says,
    /// its opacity and tint, whether it is the circled-letter fallback, the identities of it and its Tab, and its alpha
    /// mask at 2x (normalised by its own opacity, so idle and working masks compare) with the colour of its solid ink.
    private func providerMarks(_ workspace: CorralWorkspaceView, in window: NSWindow) -> [[String: Any]] {
        func hex(_ color: NSColor?) -> String {
            guard let color = color?.usingColorSpace(.sRGB) else { return "" }
            return String(format: "%02X%02X%02X", Int((color.redComponent * 255).rounded()), Int((color.greenComponent * 255).rounded()), Int((color.blueComponent * 255).rounded()))
        }
        return descendants(workspace).compactMap { $0 as? CorralProviderIconView }.filter { !$0.isHiddenOrHasHiddenAncestor && $0.window === window }.map { icon in
            let tab = sequence(first: icon as NSView, next: \.superview).first { $0.accessibilityIdentifier() == "corral.tab" }
            let pixels = Int(icon.bounds.width * 2)
            var mask: [UInt8] = [], ink: [CGFloat] = [0, 0, 0], solid: CGFloat = 0
            if pixels > 0, let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels, bitsPerSample: 8, samplesPerPixel: 4,
                                                      hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) {
                rep.size = icon.bounds.size
                icon.cacheDisplay(in: icon.bounds, to: rep)
                for y in 0..<pixels {
                    for x in 0..<pixels {
                        guard let color = rep.colorAt(x: x, y: y)?.usingColorSpace(.sRGB) else { mask.append(0); continue }
                        let coverage = min(1, color.alphaComponent / max(icon.alphaValue, 0.01))
                        mask.append(UInt8((coverage * 255).rounded()))
                        if coverage > 0.99 { ink[0] += color.redComponent; ink[1] += color.greenComponent; ink[2] += color.blueComponent; solid += 1 }
                    }
                }
            }
            return ["place": tab != nil ? "tab" : icon.isDescendant(of: workspace.sidebar.agentsTable) ? "agents" : "other",
                    "tab": tab?.accessibilityLabel() ?? "", "provider": icon.provider, "label": icon.accessibilityLabel() ?? "",
                    "size": [icon.bounds.width, icon.bounds.height], "alpha": icon.alphaValue, "tint": hex(icon.contentTintColor),
                    "fallback": icon.image?.representations.contains { $0 is NSCustomImageRep } ?? true,
                    "identity": String(describing: ObjectIdentifier(icon)), "host": tab.map { String(describing: ObjectIdentifier($0)) } ?? "",
                    "maskSize": pixels, "mask": Data(mask).base64EncodedString(),
                    "ink": solid > 0 ? hex(NSColor(srgbRed: ink[0] / solid, green: ink[1] / solid, blue: ink[2] / solid, alpha: 1)) : ""] as [String: Any]
        }
    }

    /// The sidebar's presentation and the state it shows, for comparing a floating sidebar with the docked one.
    private func sidebarChromeSnapshot(_ workspace: CorralWorkspaceView) -> [String: Any] {
        let sidebar = workspace.sidebar
        let controls = descendants(workspace).compactMap { $0 as? CorralChromeIconButton }
        let window = workspace.window
        let responder = window?.firstResponder
        let keyboard = ((responder as? NSTextView)?.delegate as? NSView ?? responder as? NSView)?.accessibilityIdentifier() ?? ""
        return [
            "dialogPresented": CorralDialogViewController.isPresented(over: window), "keyboard": keyboard,
            "realCursor": window.map { [$0.mouseLocationOutsideOfEventStream.x, $0.mouseLocationOutsideOfEventStream.y] } ?? [],
            "collapsed": workspace.isSidebarCollapsed, "floating": workspace.isSidebarFloating,
            "tabBarFrame": rect(workspace.tabBar.convert(workspace.tabBar.bounds, to: nil)),
            "stageWindowFrame": rect(workspace.stageContainer.convert(workspace.stageContainer.bounds, to: nil)),
            "cardsAboveStage": (workspace.subviews.firstIndex { $0 === workspace.sidebarCard } ?? 0) > (workspace.subviews.firstIndex { $0 === workspace.stageContainer } ?? 0),
            "cards": [workspace.sidebarCard, workspace.sessionCard].map { card in
                ["frame": rect(card.convert(card.bounds, to: nil)), "hidden": card.isHiddenOrHasHiddenAncestor, "alpha": card.alphaValue,
                 "floating": card.isFloating, "withinWindow": card.material.blendingMode == .withinWindow] as [String: Any]
            },
            "controls": controls.map { ["id": $0.accessibilityIdentifier(), "frame": rect($0.convert($0.bounds, to: nil)),
                                         "hidden": $0.isHiddenOrHasHiddenAncestor, "hovered": $0.isHovered, "plate": $0.showsPlate] as [String: Any] },
            "twoColumn": sidebar.isTwoColumn, "order": sidebar.order.rawValue,
            "spaces": sidebar.spaces.map { ["id": $0.id.uuidString, "name": $0.name, "pinned": $0.isPinned] as [String: Any] },
            "selectedSpace": sidebar.selectedSpaceID.uuidString, "selectedSpaceRow": sidebar.spacesTable.selectedRow,
            "agentOrder": sidebar.agents.map { $0.sessionID?.rawValue ?? "" }, "selectedAgentRow": sidebar.agentsTable.selectedRow,
            "agentRows": sidebar.agents.map { ["id": $0.sessionID?.rawValue ?? "", "active": $0.isActive, "favorite": $0.isFavorite, "status": "\($0.status)"] as [String: Any] },
            "picked": sidebar.pickedSessionIDs.map(\.rawValue), "selectedAgentRows": Array(sidebar.agentsTable.selectedRowIndexes),
            "agentRowFrames": sidebar.agents.indices.map { rect(sidebar.agentsTable.convert(sidebar.agentsTable.rect(ofRow: $0), to: nil)) },
            "agentsColumn": sidebar.agentsTable.enclosingScrollView.map { rect($0.convert($0.bounds, to: nil)) } ?? []
        ]
    }
    private func rect(_ frame: CGRect) -> [CGFloat] { [frame.minX, frame.minY, frame.width, frame.height] }

    /// Each listed agent row, hashed so one row can be compared across states: as its table draws it (row fill,
    /// selection, hover and cell), as the window's committed layer tree composites it (everything over and under it
    /// but backdrop blur), and the row view's own appearance.
    private func agentRowLooks(_ sidebar: CorralSidebarView, in window: NSWindow) -> [[String: Any]] {
        let table = sidebar.agentsTable, scale = window.backingScaleFactor
        func digest(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }
        func composite(_ frame: CGRect) -> String {
            let width = Int(frame.width * scale), height = Int(frame.height * scale)
            guard let layer = window.contentView?.layer, let space = CGColorSpace(name: CGColorSpace.sRGB),
                  let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4, space: space,
                                          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue), let bytes = context.data else { return "" }
            context.scaleBy(x: scale, y: scale)
            context.translateBy(x: -frame.minX, y: -frame.minY)
            layer.render(in: context)
            return digest(Data(bytes: bytes, count: width * height * 4))
        }
        return sidebar.agents.indices.compactMap { index in
            let bounds = table.rect(ofRow: index)
            guard let row = table.rowView(atRow: index, makeIfNecessary: false),
                  let bitmap = table.bitmapImageRepForCachingDisplay(in: bounds), let bytes = bitmap.bitmapData else { return nil }
            table.cacheDisplay(in: bounds, to: bitmap)
            let pixels = Data(bytes: bytes, count: bitmap.bytesPerRow * bitmap.pixelsHigh)
            let frame = table.convert(bounds, to: nil)
            return ["id": sidebar.agents[index].sessionID?.rawValue ?? "",
                    "pixels": digest(pixels), "composite": composite(frame),
                    "selected": row.isSelected, "emphasized": row.isEmphasized, "alpha": row.alphaValue, "hidden": row.isHiddenOrHasHiddenAncestor,
                    "layerFill": row.layer?.backgroundColor?.components ?? [], "sublayers": row.layer?.sublayers?.count ?? 0,
                    "frame": rect(frame)]
        }
    }

    private func snapshot(looks: Bool = false, marks: Bool = false) throws -> [String: Any] {
        guard let window = coordinator.windowController.window else { throw Failure.missingView }
        let workspace = coordinator.workspaceView
        let state = coordinator.workspaceState
        let views = descendants(workspace).compactMap { $0 as? CorralNativeTerminalView }
        var panes: [[String: Any]] = []
        for view in views {
            let terminal = view.getTerminal()
            let frame = view.convert(view.bounds, to: nil)
            // Hidden Tabs are checked when selected. Reading every hidden cell
            // on every probe would make the observer itself a UI workload.
            let rows = view.isHidden ? [] : (0..<terminal.rows).compactMap { terminal.getLine(row: $0)?.translateToString(trimRight: true) }
            let inverseRanges: [[Int]] = view.isHidden ? [] : (0..<terminal.rows).compactMap { row in
                guard let line = terminal.getLine(row: row) else { return nil }
                let columns = (0..<terminal.cols).filter { line[$0].attribute.style.contains(.inverse) }
                guard let first = columns.first, let last = columns.last else { return nil }
                return [row, first, last + 1]
            }
            panes.append([
                "inverseRanges": inverseRanges, "nativeSelection": view.isHidden ? "" : view.selection.getSelectedText(),
                "hidden": view.isHidden, "focused": window.firstResponder === view,
                "hitTestMatches": window.contentView?.hitTest(view.convert(CGPoint(x: 60, y: 80), to: window.contentView)) === view,
                "ref": coordinator.terminalKey(for: view)?.reference.rawValue ?? "",
                "viewIdentity": String(describing: ObjectIdentifier(view)),
                "frame": rect(frame), "pixelROI": rect(CGRect(x: frame.minX * window.backingScaleFactor,
                    y: (window.frame.height - frame.maxY) * window.backingScaleFactor,
                    width: frame.width * window.backingScaleFactor, height: frame.height * window.backingScaleFactor)),
                "rows": rows, "cols": terminal.cols, "font": view.font.fontName,
                "pointSize": view.font.pointSize, "contentsScale": view.layer?.contentsScale ?? 0,
                "markedText": view.hasMarkedText(), "scrollPosition": view.scrollPosition,
                "mouseMode": String(describing: terminal.mouseMode)
            ])
        }
        return [
            "pid": ProcessInfo.processInfo.processIdentifier, "windowID": window.windowNumber,
            "windowFrame": rect(window.frame), "backingScale": window.backingScaleFactor,
            "workspaceFrame": rect(workspace.frame), "sidebarFrame": rect(workspace.sidebarCard.frame),
            "stageFrame": rect(workspace.stageContainer.frame),
            "sidebarChrome": sidebarChromeSnapshot(workspace),
            "agentRowLooks": looks ? agentRowLooks(workspace.sidebar, in: window) : [],
            "connected": coordinator.connected, "lastError": coordinator.lastConnectionError ?? "",
            "lastKeyDispatchTime": lastKeyDispatchTime,
            "switchSamples": switchSamples,
            "lastDrag": lastDrag,
            "lastPointerEventUptime": lastPointerEventUptime, "lastMouseDownUptime": lastMouseDownDispatchUptime,
            "lastDragOut": lastDragOut, "lastMenu": lastMenu, "lastMenuLive": lastMenuLive,
            "providerMarks": marks ? providerMarks(workspace, in: window) : [],
            "inputAckSequence": coordinator.lastInputAcknowledgement?.sequence ?? 0,
            "inputAckSucceeded": coordinator.lastInputAcknowledgement?.succeeded ?? false,
            "workspace": try JSONSerialization.jsonObject(with: JSONEncoder().encode(state)),
            "subscribed": coordinator.subscribedSessionIDs, "panes": panes, "conversations": conversationSnapshot(window: window),
            "previewUID": state.previewUID?.rawValue ?? "",
            "previewBannerVisible": descendants(workspace).contains { $0.identifier?.rawValue == "corral.preview.banner" && !$0.isHiddenOrHasHiddenAncestor },
            "visibleSessionID": state.visibleSessionID?.rawValue ?? "",
            "agents": workspace.sidebar.agents.map { ["name": $0.name, "id": $0.sessionID?.rawValue ?? ""] },
            "stageSize": [workspace.stageContainer.bounds.width, workspace.stageContainer.bounds.height],
            "dropVisible": !workspace.stageContainer.dropZone.isHidden,
            "dropFrame": rect(workspace.stageContainer.splitView.convert(workspace.stageContainer.dropZone.frame, from: workspace.stageContainer)),
            "dropZone": workspace.stageContainer.dropTarget?.edge.rawValue ?? "",
            "projection": workspace.stageContainer.splitView.projection.panes.map { ["id": $0.sessionID.rawValue, "frame": rect($0.frame)] },
            "projectionWindow": workspace.stageContainer.splitView.projection.panes.map {
                ["id": $0.sessionID.rawValue, "frame": rect(workspace.stageContainer.splitView.convert($0.frame, to: nil))]
            }
        ]
    }
}

private struct HitTestMismatch: Error, CustomStringConvertible { let description: String }

@MainActor
private final class AcceptanceScrollEvent: NSEvent {
    private let target: NSWindow
    private let location: NSPoint
    private let amount: CGFloat
    private let precise: Bool
    private let number: Int
    init(window: NSWindow, location: NSPoint, delta: CGFloat, precise: Bool) {
        target = window; number = window.windowNumber
        self.location = location; amount = delta; self.precise = precise
        super.init()
    }
    required init?(coder: NSCoder) { fatalError("app-local event") }
    override var type: NSEvent.EventType { .scrollWheel }
    override var window: NSWindow? { target }
    override var windowNumber: Int { number }
    override var locationInWindow: NSPoint { location }
    override var modifierFlags: NSEvent.ModifierFlags { [] }
    override var deltaY: CGFloat { amount }
    override var scrollingDeltaY: CGFloat { amount }
    override var hasPreciseScrollingDeltas: Bool { precise }
}

/// App-local destination events. This is explicitly not evidence of OS drag tracking/HID.
@MainActor
private final class AcceptanceDraggingInfo: NSObject, @preconcurrency NSDraggingInfo {
    let draggingDestinationWindow: NSWindow?
    let draggingLocation: NSPoint
    let draggingPasteboard = NSPasteboard(name: NSPasteboard.Name("corral.acceptance.drag." + UUID().uuidString))
    init(window: NSWindow, location: NSPoint, source: SessionID) {
        draggingDestinationWindow = window
        draggingLocation = location
        super.init()
        draggingPasteboard.setString(source.rawValue, forType: CorralWorkspaceStageView.sessionPasteboardType)
    }
    var draggingSourceOperationMask: NSDragOperation { .move }
    var draggedImageLocation: NSPoint { draggingLocation }
    var draggedImage: NSImage? { nil }
    var draggingSource: Any? { nil }
    var draggingSequenceNumber: Int { 1 }
    func slideDraggedImage(to screenPoint: NSPoint) {}
    var draggingFormation: NSDraggingFormation = .default
    var animatesToDestination = false
    var numberOfValidItemsForDrop = 1
    func enumerateDraggingItems(options enumOpts: NSDraggingItemEnumerationOptions = [], for view: NSView?, classes classArray: [AnyClass], searchOptions: [NSPasteboard.ReadingOptionKey: Any] = [:], using block: (NSDraggingItem, Int, UnsafeMutablePointer<ObjCBool>) -> Void) {}
    var springLoadingHighlight: NSSpringLoadingHighlight { .none }
    func resetSpringLoading() {}
}
#endif
