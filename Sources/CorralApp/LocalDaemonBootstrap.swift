import CorralContracts
import Darwin
import Foundation

/// Resolves the workstation daemon credential without exposing it in device metadata.
enum LocalDaemonTokenDiscovery {
    static let endpoint = try! ApprovedEndpoint(scheme: "ws", host: "127.0.0.1", port: 9900)
    static let deviceID = DeviceID("corral-local-host")
    static let deviceName = "本机"
    static let credentialHandle = CredentialHandle("local-daemon-token-v1")

    static func token(environment: [String: String], credentialVault: any DeviceCredentialVault) async -> String? {
        if let token = nonKeychainToken(environment: environment) { return token }
        return valid(try? await credentialVault.resolve(credentialHandle))
    }

    /// Known credentials must not wait for securityd (even a no-UI query can block).
    static func nonKeychainToken(environment: [String: String]) -> String? {
        valid(environment["CORRAL_NATIVE_TOKEN"])
            ?? fileToken(environment: environment)
            ?? valid(environment["AGENTMIRROR_TOKEN"] ?? environment["CORRAL_TOKEN"])
    }

    static func fileToken(environment: [String: String]) -> String? {
        let home = environment["HOME"].flatMap { $0.isEmpty ? nil : $0 }
            ?? FileManager.default.homeDirectoryForCurrentUser.path
        for relativePath in [
            ".corral/token", ".config/corral/token", ".config/agentmirror/token",
            "Library/Application Support/agentmirror/token", "Library/Application Support/corral/token"
        ] {
            if let token = readToken(at: URL(fileURLWithPath: home).appendingPathComponent(relativePath)) {
                return token
            }
        }

        return nil
    }

    static func valid(_ value: String?) -> String? {
        guard let value else { return nil }
        let token = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !token.isEmpty, token.utf8.count <= 256,
              !token.unicodeScalars.contains(where: { CharacterSet.whitespacesAndNewlines.contains($0) || CharacterSet.controlCharacters.contains($0) }) else {
            return nil
        }
        return token
    }

    private static func readToken(at url: URL) -> String? {
        var info = stat()
        guard lstat(url.path, &info) == 0,
              (info.st_mode & S_IFMT) == S_IFREG,
              info.st_uid == getuid(),
              info.st_size > 0, info.st_size <= 4096,
              let data = try? Data(contentsOf: url),
              let contents = String(data: data, encoding: .utf8) else { return nil }
        return valid(contents)
    }
}

/// Before any dial to the local daemon's port, leaves it accepting. A listening port, the operator's
/// production daemon included, is attached to and never replaced; only this app's own bundled runtime
/// may still upgrade the job it owns, through `BundledRuntime`'s adopt rule. A port that is down is
/// started from a verified runtime as `BundledRuntime`'s LaunchAgent job: all interfaces, the shared
/// state dir, no token on argv, no PATH search, no unverified binary.
actor LocalServiceAssurance {
    enum Outcome: Sendable, Equatable {
        case ready
        /// `message` is the one line the user sees; `detail` keeps the underlying cause for diagnostics.
        case unavailable(message: String, detail: String)
    }

    static let label = "com.corral.native.dev.agentmirrord"

    private let bundledRuntime: URL?
    private let siblingRuntime: URL?
    private let home: URL
    private let support: URL
    private let port: Int
    private let budget: Duration
    private var running: Task<Outcome, Never>?

    init(bundledRuntime: URL?, home: URL, support: URL, port: Int = 9900, budget: Duration = .seconds(10),
         siblingRuntime: URL? = URL(fileURLWithPath: "/Applications/Corral.app/Contents/Resources/Runtime", isDirectory: true)) {
        self.bundledRuntime = bundledRuntime
        self.siblingRuntime = siblingRuntime
        self.home = home
        self.support = support
        self.port = port
        self.budget = budget
    }

    /// Concurrent dials share one attempt, so two of them never race to bootstrap the same job.
    func ensure() async -> Outcome {
        if let running { return await running.value }
        let attempt = Task { await assure() }
        running = attempt
        let outcome = await attempt.value
        running = nil
        return outcome
    }

    private func assure() async -> Outcome {
        let listening = Self.portIsListening(port: port)
        if listening, bundledRuntime == nil { return .ready }
        let deadline = ContinuousClock.now + budget
        var failure = (message: "本机服务未启动：未找到可用的 Corral 运行时", detail: "no verified runtime")
        if let runtime = listening ? bundledRuntime : verifiedRuntime() {
            do {
                _ = try await BundledRuntime.shared.prepare(.init(resources: runtime, home: home, support: support, port: port, label: Self.label))
                return .ready
            } catch BundledRuntime.Failure.foreignJob {
                failure = ("本机服务被其他 launchd 任务占用", "launchd foreign job \(Self.label)")
            } catch BundledRuntime.Failure.notReady {
                failure = ("本机服务启动超时，请稍后重新选择「本机」", "not ready within the startup wait")
            } catch {
                failure = ("本机服务启动失败，请稍后重新选择「本机」", String(describing: error))
            }
        }
        // Another owner (an operator deploy, a launchd KeepAlive restart) may still bring it up in the budget.
        while ContinuousClock.now < deadline {
            if Self.portIsListening(port: port) { return .ready }
            try? await Task.sleep(for: .milliseconds(100))
        }
        return Self.portIsListening(port: port) ? .ready : .unavailable(message: failure.message, detail: failure.detail)
    }

    /// This app's runtime, then the installed Corral.app's, then the newest installed copy; each must verify.
    private func verifiedRuntime() -> URL? {
        let installed = support.appendingPathComponent("runtime", isDirectory: true)
        let copies = (try? FileManager.default.contentsOfDirectory(at: installed, includingPropertiesForKeys: [.contentModificationDateKey],
                                                                    options: .skipsHiddenFiles)) ?? []
        func modified(_ url: URL) -> Date { (try? url.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate ?? .distantPast }
        let candidates = [bundledRuntime, siblingRuntime].compactMap { $0 } + copies.sorted { modified($0) > modified($1) }
        return candidates.first { (try? BundledRuntime.verify($0)) != nil }
    }

    static func portIsListening(port: Int = 9900) -> Bool {
        let descriptor = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard descriptor >= 0 else { return false }
        defer { Darwin.close(descriptor) }

        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = in_port_t(port).bigEndian
        address.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
        return withUnsafePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.connect(descriptor, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) == 0
            }
        }
    }
}
