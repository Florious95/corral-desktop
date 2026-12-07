import AppKit
import CorralContracts
import CorralProtocol
import CorralServices
import CorralUI
import Foundation
import Network
@preconcurrency import SwiftTerm

public protocol DeviceCredentialVault: Sendable {
    func store(_ secret: String, for handle: CredentialHandle) async throws
    func resolve(_ handle: CredentialHandle) async throws -> String?
    func delete(_ handle: CredentialHandle) async throws
}

public struct CorralApplicationTelemetry: Codable, Equatable, Sendable {
    public let pid: Int32
    public let connected: Bool
    public let sessionCount: Int
    public let subscribedSessionIDs: [String]
    public let terminalViewCount: Int
    public let visiblePaneCount: Int
    public let nonEmptyLineCount: Int
    public let discardedAutoReplyByteCount: Int
    public let pointerMotion: PointerMotionStatistics
    /// Sessions whose PTY grid another device owns; the desktop keeps it, anchored bottom-left.
    public let remoteGridSessionIDs: [String]
}

/// Mouse-tracking TUIs (Pi runs with 1003 any-event + SGR) receive one report per pointer move.
public struct PointerMotionStatistics: Codable, Equatable, Sendable {
    /// Motion reports the terminals produced.
    public var produced = 0
    /// Motion input messages written to the socket.
    public var sent = 0
    /// Reports replaced by a newer position before they were sent.
    public var superseded = 0
    /// Reports identical to the previous one for the same session.
    public var duplicates = 0
    /// Longest send-to-input_ack turnaround of one motion message: the server-side input backlog.
    public var maximumAckMilliseconds = 0.0
    /// Deepest ordered input queue observed.
    public var maximumQueuedInputs = 0
}

@MainActor
public final class CorralApplicationCoordinator: @preconcurrency TerminalViewDelegate {
    public let windowController: CorralWindowController
    public let workspaceView: CorralWorkspaceView
    public let backgroundMode: Bool
    private let terminalStageView: NativeTerminalStageView
    private let terminalRegistry = TerminalSessionRegistry()
    public let workspaceStore: CorralWorkspaceStore
    public let userPreferencesStore: UserPreferencesStore

    public private(set) var workspaceState: CorralWorkspaceState
    public private(set) var userPreferences: UserPreferences
    /// At least one selected host holds an authenticated link.
    public var connected: Bool { deviceLinks.values.contains { $0.connected } }
    public private(set) var sessionCount = 0
    public private(set) var subscribedSessionIDs: [String] = []
    public private(set) var lastConnectionError: String?
    public private(set) var discardedAutoReplyByteCount = 0
    private(set) var devicesCardPanel: CorralAnchoredCardPanel?
    /// Set by the interactive app only; nil keeps every dial as is (tests, explicit endpoints, acceptance).
    var localServiceAssurance: LocalServiceAssurance?

    private struct TabPresentation {
        let title: String
        let descriptor: SessionDescriptor?
        let status: CorralStatusIndicatorView.Status
    }

    private struct RuntimeSession {
        var descriptor: SessionDescriptor
        var subscribed = false
        var subscriptionPending = false
        var awaitingSnapshot = false
        var lastAppliedReceiveOrdinal = ReceiveOrdinal(0)
        var desiredGrid: GridSize?
        /// Catalog sizes can lag commands already written to the socket.
        var requestedGrid: GridSize?
        var hasMobile = false
        /// Desktop resizing is allowed only after this subscription's presence confirms ownership.
        var presenceKnown = false
        var mobileCount: UInt32 = 0
        var desktopCount: UInt32 = 0
        /// A phone's grid remains leased across presence loss until the user explicitly fits it.
        var followsRemoteGrid: Bool { hasMobile || remoteGrid != nil }
        /// The phone's grid as the catalog last reported a change to it. Until then the desktop keeps
        /// its current grid: a catalog that has not yet caught up must not be mistaken for the phone's.
        var remoteGrid: GridSize?
        /// Last catalog grid at a desktop request, advanced when that request is observed.
        /// A different grid may be the phone's even if the desktop grid was never echoed.
        var catalogBaselineGrid: GridSize?
        /// A post-presence scan is authoritative even if the phone chose the previous catalog grid.
        var mobileGridRequestID: UInt32?
        /// Core lists this pane as a managed structured conversation (`conversation_subscribe` allowed).
        var conversationCapable = false
    }

    private struct ConnectionConfiguration {
        let endpoint: ApprovedEndpoint
        let token: String
        let deviceID: DeviceID
        let deviceName: String
        /// Every route to the host in dial order; empty means `endpoint` is the only one.
        var routes: [ApprovedEndpoint] = []
        var dialRoutes: [ApprovedEndpoint] { routes.isEmpty ? [endpoint] : routes }
    }

    /// A link and its one event consumer. A link's event stream can be claimed only once, so a
    /// released host's link is disconnected and kept for the next host instead of being thrown away.
    @MainActor
    private final class LinkSlot {
        let link: any SessionLinkProtocol
        var streamClaimed = false
        var consumer: Task<Void, Never>?
        /// The stream ended: nothing can arrive through this link again.
        var dead = false
        init(link: any SessionLinkProtocol) { self.link = link }
    }

    /// One selected host's live connection. Its catalog, input sequence, launchers and conversation
    /// capabilities belong to that host alone; nothing another host sends is applied here.
    @MainActor
    private final class DeviceLink {
        let deviceID: DeviceID
        let slot: LinkSlot
        let inputRouter: SessionLinkInputRouter
        var configuration: ConnectionConfiguration?
        var connection: AuthenticatedConnection?
        var connected = false
        var activeRoute: ApprovedEndpoint?
        var listingSequence: UInt64 = 0
        var listingRequestedEpoch: ConnectionEpoch?
        var conversationCapabilities: (epoch: ConnectionEpoch, values: Set<String>)?
        var launchers: [AgentLauncher] = []
        var highestAcknowledgedInputSequence: UInt32 = 0
        var pendingConnects = 0
        var connectGeneration = 0
        /// Deselected while a connect was in flight; that connect returns the slot.
        var released = false
        var link: any SessionLinkProtocol { slot.link }

        init(deviceID: DeviceID, slot: LinkSlot) {
            self.deviceID = deviceID
            self.slot = slot
            self.inputRouter = SessionLinkInputRouter(sessionLink: slot.link)
        }
    }

    private struct PendingCreateAgent {
        let request: CreateAgentRequest
        let deviceID: DeviceID
        var result: CreateAgentResult?
    }

    private struct PendingCloseSession {
        let request: CloseSessionRequest
        let session: SessionKey
        var result: CloseSessionResult?
        var removedFromListing = false
    }

    private struct SessionOpenIntent {
        let key: SessionKey
        let gesture: SessionOpenGesture
    }

    private let deviceRepository: any DeviceRepositoryProtocol
    private let credentialVault: any DeviceCredentialVault
    /// Links for further hosts. Without it only the injected link exists: one host at a time.
    private let makeSessionLink: (@MainActor () -> any SessionLinkProtocol)?
    /// Free links, the injected one first. A released host's link comes back here.
    private var spareSlots: [LinkSlot]
    /// Every selected host keeps its own authenticated link, concurrently.
    private var deviceLinks: [DeviceID: DeviceLink] = [:]
    /// The host most recently connected on purpose (startup, add, re-pair).
    private var primaryDeviceID: DeviceID?
    private let hostIdentityProbe: HostIdentityProbe
    private let makeNearbyHostDiscovery: @MainActor () -> NearbyHostDiscovery
    private var nearbyHostDiscovery: NearbyHostDiscovery?
    private var nearbyHostsDialog: NearbyHostsDialogViewController?
    private var nearbyScanIndicator: Task<Void, Never>?
    /// The route the focused host's connection runs over (Tailscale, LAN or loopback).
    public var activeRoute: ApprovedEndpoint? { focusedDeviceLink?.activeRoute }
    private let deviceSessionLifecycle: CoordinatorDeviceSessionLifecycle
    private let environment: [String: String]
    private let promptDefaults: UserDefaults
    private let telemetryURL: URL?
    private let telemetryWriter = AtomicTelemetryWriter()
    private let maximumVisiblePanes: Int
    private let noResizeMode: Bool
    private var sidebarDeviceIDs: [DeviceID: UUID] = [:]
    private var activeWorkspaceTabID: UUID
    private var lastActivatedWindowSizes: [UUID: NSSize] = [:]
    private var telemetryTask: Task<Void, Never>?
    private var lastTelemetryWrite: TimeInterval = -.infinity
    private var cachedDevices: [DeviceRecord] = []
    private var spaceIDsByDirectory: [String: UUID] = [:]
    private var directoriesBySpaceID: [UUID: String] = [:]
    /// Live divider-drag layout: moves Metal viewports without resizing any server pane until the ratio commits.
    private var layoutPreview: WorkspaceLayoutNode?
    /// The next SwiftTerm size callback for this view must reach the PTY even at an unchanged grid.
    private var forcedResizeSessionKeys = Set<SessionKey>()
    /// Explicit "适应当前窗口": the PTY must really change size so its program re-lays out (SIGWINCH).
    private var relayoutSessionKeys = Set<SessionKey>()
    private var sessionUIIDs: [SessionID: UUID] = [:]
    private var sessionUIIDsByIdentity: [WorkspaceSessionIdentity: UUID] = [:]
    private var selectedSidebarSpaceID = CorralSidebarSpace.allSpacesID
    private var lastSidebarSelectionTabID: UUID?
    private var lastSidebarSelectionSessionID: SessionID?
    private var lastSidebarSelectionSpaceID: UUID?
    private var sidebarSessionSelectionPending = false
    private var selectedDeviceIDs = Set<DeviceID>()
    private var hasDeviceSelectionFilter = false
    private var activeDialog: CorralDialogViewController?
    private var settingsDialog: SettingsDialogViewController?
    private var newAgentDialog: NewAgentDialogViewController?
    private var addDeviceDialog: AddDeviceDialogViewController?
    private var isAddingDevice = false
    private var closingSessionKeys = Set<SessionKey>()
    private var started = false
    private var sequence = 0
    private var hasReconciledInitialListing = false
    private var nextRequestID: UInt32 = 1
    private var pendingCreateAgentRequests: [UInt32: PendingCreateAgent] = [:]
    private var pendingCloseSessionRequests: [UInt32: PendingCloseSession] = [:]
    private var actionTimeoutTasks: [UInt32: Task<Void, Never>] = [:]
    public var onAgentCreated: ((SessionKey) -> Void)?
    public var onAgentCreationFailed: ((String) -> Void)?
    public var onAgentClosed: ((SessionKey) -> Void)?
    public var onAgentCloseFailed: ((SessionKey, String) -> Void)?
    public var onAgentRemoteCloseUnsupported: ((SessionKey) -> Void)?
    public private(set) var lastCreatedSessionKey: SessionKey?
    public var availableAgentLaunchers: [AgentLauncher] { focusedDeviceLink?.launchers ?? [] }
    public private(set) var lastCreateAgentResult: CreateAgentResult?
    public private(set) var lastCloseSessionResult: CloseSessionResult?
    private(set) var lastInputAcknowledgement: (sequence: UInt32, succeeded: Bool)?
    private var sessionOrder: [SessionKey] = []
    private var sessions: [SessionKey: RuntimeSession] = [:]
    private var uiSessionKeys: [UUID: SessionKey] = [:]
    private var pendingSessionOpenIntents: [SessionOpenIntent] = []
    private var drainingSessionOpenIntents = false
    private var subscriptionTask: Task<Void, Never>?
    private var subscriptionUpdateRequested = false
    private var pendingUnsubscriptions = Set<SessionKey>()
    /// One initial snapshot in flight per host: a slow host never holds back another host's panes.
    private var subscriptionSnapshotTimeouts: [DeviceID: Task<Void, Never>] = [:]
    private var activeSession: SessionKey?
    /// Structured views of managed Pi panes, multiplexed over their host's link. Core allows eight per connection.
    private var conversations: [SessionKey: ConversationSessionController] = [:]
    /// Drafts outlive viewport subscriptions (preview replacement / eight-view budget), scoped by device + ref.
    private var conversationDrafts: [SessionKey: [String: ConversationSessionController.Draft]] = [:]
    private let conversationHistoryClient = ConversationHistoryClient()
    private let conversationExportClient = ConversationExportClient()
    private let conversationUploadClient = ConversationUploadClient()
    private static let maximumConversationViews = 8
    /// CLI providers whose managed structured launch follows the Pi default open mode.

    private struct PendingInput {
        let session: SessionKey
        let connection: AuthenticatedConnection
        let bytes: Data
        let isScrollWheel: Bool
        var isPointerMotion = false
        var remoteScrollDelta: Int32?
    }
    private struct BufferedScrollWheelInput {
        let session: SessionKey
        let connection: AuthenticatedConnection
        var bytes: Data
    }
    private var pendingInput: [PendingInput] = []
    private var pendingScrollWheelInput: [BufferedScrollWheelInput] = []
    private var scrollWheelFlushTask: Task<Void, Never>?
    private var pendingInputBytes = 0
    private var drainingInput = false
    /// Pointer motion is a position, not a stream. At most one motion message waits for the
    /// server's input_ack; newer positions replace the one held here, so a fast drag cannot
    /// queue stale positions that the PTY would replay after the hand stops.
    private var pendingPointerMotion: PendingInput?
    private var lastPointerMotion: (session: SessionKey, bytes: Data)?
    /// Input sequences are per link: the gate waits for the ack of the host the motion went to.
    private enum PointerMotionGate { case queued, sent(DeviceID, UInt32, ContinuousClock.Instant) }
    private var pointerMotionGate: PointerMotionGate?
    private var pointerMotionGateGeneration = 0
    public private(set) var pointerMotionStatistics = PointerMotionStatistics()

    public init(
        deviceRepository: any DeviceRepositoryProtocol,
        credentialVault: any DeviceCredentialVault,
        sessionLink: any SessionLinkProtocol,
        deviceSessionLifecycle: CoordinatorDeviceSessionLifecycle,
        workspaceStore: CorralWorkspaceStore,
        userPreferencesStore: UserPreferencesStore,
        initialWorkspaceState: CorralWorkspaceState,
        initialUserPreferences: UserPreferences,
        promptDefaults: UserDefaults = .standard,
        environment: [String: String] = ProcessInfo.processInfo.environment,
        maximumVisiblePanes: Int = .max,
        hostIdentityProbe: HostIdentityProbe = HostIdentityProbe(),
        nearbyHostDiscovery: (@MainActor () -> NearbyHostDiscovery)? = nil,
        makeSessionLink: (@MainActor () -> any SessionLinkProtocol)? = nil
    ) {
        precondition(maximumVisiblePanes > 0)
        self.deviceRepository = deviceRepository
        self.credentialVault = credentialVault
        self.spareSlots = [LinkSlot(link: sessionLink)]
        self.makeSessionLink = makeSessionLink
        self.hostIdentityProbe = hostIdentityProbe
        self.makeNearbyHostDiscovery = nearbyHostDiscovery ?? { NearbyHostDiscovery() }
        self.deviceSessionLifecycle = deviceSessionLifecycle
        self.workspaceStore = workspaceStore
        self.userPreferencesStore = userPreferencesStore
        self.workspaceState = initialWorkspaceState
        self.userPreferences = initialUserPreferences
        self.activeWorkspaceTabID = initialWorkspaceState.activeTabID
        self.environment = environment
        self.promptDefaults = promptDefaults
        self.maximumVisiblePanes = maximumVisiblePanes
        self.noResizeMode = environment["CORRAL_NATIVE_NO_RESIZE"] == "1"
        self.backgroundMode = environment["CORRAL_NATIVE_BACKGROUND"] == "1"
        if let output = environment["CORRAL_NATIVE_TELEMETRY_OUT"], !output.isEmpty {
            telemetryURL = URL(fileURLWithPath: output).standardizedFileURL
        } else {
            telemetryURL = nil
        }

        let tabs = initialWorkspaceState.tabs.map { state in
            CorralTab(
                id: state.id,
                title: state.title.isEmpty ? "Terminal" : state.title,
                contentView: TerminalTabPlaceholderView(),
                isPinned: state.pinned,
                isCustomTitle: state.isCustomTitle,
                isBlankWorkspace: state.isBlank
            )
        }
        let workspaceView = CorralWorkspaceView(tabs: tabs)
        let terminalStageView = NativeTerminalStageView(frame: .zero)
        terminalStageView.maximumVisiblePanes = maximumVisiblePanes
        terminalStageView.translatesAutoresizingMaskIntoConstraints = false
        workspaceView.stageContainer.addTabContent(terminalStageView)
        NSLayoutConstraint.activate([
            terminalStageView.leadingAnchor.constraint(equalTo: workspaceView.stageContainer.leadingAnchor),
            terminalStageView.trailingAnchor.constraint(equalTo: workspaceView.stageContainer.trailingAnchor),
            terminalStageView.topAnchor.constraint(equalTo: workspaceView.stageContainer.topAnchor),
            terminalStageView.bottomAnchor.constraint(equalTo: workspaceView.stageContainer.bottomAnchor)
        ])
        self.terminalStageView = terminalStageView
        self.workspaceView = workspaceView
        self.windowController = CorralWindowController(workspaceView: workspaceView)
        workspaceView.selectTab(id: initialWorkspaceState.activeTabID)
        applyPreferences(initialUserPreferences, initial: true)
        workspaceView.onEffectiveAppearanceChanged = { [weak self] in
            guard let self else { return }
            self.applyTerminalStageAppearance()
            let isDark = self.isDarkTerminalTheme
            for (_, view) in self.terminalRegistry.allViews { view.applyTerminalTheme(isDark: isDark) }
            for controller in self.conversations.values { controller.pane.refreshTheme(); controller.header.refreshTheme() }
        }
        (windowController.window as? CorralWindow)?.focusActivePane = { [weak self] in self?.focusVisibleTerminal(force: true) }
        workspaceView.tabBar.onSelectTab = { [weak self] id in
            Task { @MainActor in await self?.selectWorkspaceTab(id: id) }
        }
        workspaceView.tabBar.onCloseTab = { [weak self] id in
            Task { @MainActor in await self?.closeWorkspaceTab(id: id) }
        }
        workspaceView.onCreateTab = { [weak self] in
            Task { @MainActor in await self?.createWorkspaceTab() }
        }
        workspaceView.onClosePreview = { [weak self] in
            guard let self, let previewID = self.workspaceState.previewUID else { return }
            Task { @MainActor in await self.closeWorkspacePane(previewID) }
        }
        workspaceView.onCreateAgent = { [weak self] spaceID in
            self?.presentNewAgentDialog(for: spaceID)
        }
        workspaceView.onSettings = { [weak self] in self?.presentSettingsDialog() }
        workspaceView.onToggleSidebar = { [weak self] in
            guard let self else { return }
            Task { @MainActor in await self.persistSidebarPreferences() }
        }
        workspaceView.onSetSidebarOrder = { [weak self] _ in
            guard let self else { return }
            Task { @MainActor in await self.persistSidebarPreferences() }
        }
        workspaceView.onSetSidebarLayout = { [weak self] _ in
            guard let self else { return }
            Task { @MainActor in await self.persistSidebarPreferences() }
        }
        workspaceView.onDevices = { [weak self] in self?.presentDevicesPopover() }
        workspaceView.onSelectAgent = { [weak self] sessionID, gesture in
            self?.enqueueSessionOpen(sessionID, gesture: gesture)
        }
        workspaceView.onFocusSession = { [weak self] id, tabID in
            guard let self, let key = self.uiSessionKeys[id] else { return }
            let sessionID = self.workspaceSessionID(for: key)
            Task { @MainActor in await self.focusWorkspacePane(sessionID, in: tabID) }
        }
        workspaceView.sidebar.onSelectSpace = { [weak self] id in self?.selectedSidebarSpaceID = id }
        workspaceView.sidebar.onSetSpacePinned = { [weak self] id, pinned in
            // A Space ID names one directory for the whole run (`spaceIDsByDirectory` never reassigns it).
            guard let self, let directory = self.directoriesBySpaceID[id] else { return }
            Task { @MainActor in await self.setDirectoryPinned(directory, pinned: pinned) }
        }
        workspaceView.sidebar.onToggleFavorite = { [weak self] id, isFavorite in
            guard let self, let key = self.uiSessionKeys[id], let descriptor = self.sessions[key]?.descriptor else { return }
            Task { @MainActor in await self.setWorkspaceFavorite(self.favoriteKey(for: descriptor), isFavorite: isFavorite) }
        }
        workspaceView.sidebar.onCloseAgent = { [weak self] id in self?.confirmCloseAgent(id: id) }
        workspaceView.sidebar.canAddAgentToCurrentTab = { [weak self] id in
            guard let self, let key = self.uiSessionKeys[id] else { return false }
            return self.canAddToActiveTab(key)
        }
        workspaceView.sidebar.onAddAgentToCurrentTab = { [weak self] id in
            guard let self, let key = self.uiSessionKeys[id], self.canAddToActiveTab(key) else { return }
            let accepts = self.stageAccepts
            Task { @MainActor in await self.splitWorkspacePane(key, target: nil, edge: .right, accepting: accepts) }
        }
        workspaceView.sidebar.canOpenSideBySide = { [weak self] count in
            guard let self, let layout = WorkspaceLayoutNode.equalColumns((0..<count).map { .session(SessionID("column-\($0)")) }) else { return false }
            return self.stageAccepts(layout)
        }
        workspaceView.sidebar.onOpenSideBySide = { [weak self] ids in
            guard let self else { return }
            let descriptors = ids.compactMap { self.sessionKey(for: $0).flatMap { self.sessions[$0]?.descriptor } }
            guard descriptors.count == ids.count else { return }
            Task { @MainActor in await self.openWorkspaceSideBySide(descriptors) }
        }
        workspaceView.sidebar.onRenameAgent = { [weak self] id in self?.presentRenameAgent(id: id) }
        workspaceView.tabBar.onRenameTab = { [weak self] id, title in
            Task { @MainActor in await self?.renameWorkspaceTab(id, to: title) }
        }
        workspaceView.tabBar.onReorderTabs = { [weak self] id, index in
            guard let self, let source = self.workspaceState.tabs.firstIndex(where: { $0.id == id }) else { return }
            Task { @MainActor in await self.reorderWorkspaceTabs(from: source, to: index) }
        }
        workspaceView.tabBar.onContextAction = { [weak self] id, action in
            Task { @MainActor in await self?.handleTabContextAction(id, action: action) }
        }
        let stage = workspaceView.stageContainer
        stage.onDropSession = { [weak self] source, target, edge in
            guard let self, let key = self.sessionKey(for: source) else { return }
            let accepts = self.stageAccepts
            Task { @MainActor in await self.splitWorkspacePane(key, target: target, edge: edge, accepting: accepts) }
        }
        stage.sessionForTab = { [weak self] id in self?.workspaceState.tabs.first { $0.id == id }?.activeSessionID }
        stage.onDropTab = { [weak self] source, target, edge in
            Task { @MainActor in await self?.dropTab(source, onto: target, edge: edge) }
        }
        stage.splitView.onFocusPane = { [weak self] id in
            Task { @MainActor in await self?.focusWorkspacePane(id) }
        }
        stage.splitView.onClosePane = { [weak self] id in
            Task { @MainActor in await self?.closeWorkspacePane(id) }
        }
        stage.splitView.onLayoutPreview = { [weak self] preview in
            guard let self else { return }
            self.layoutPreview = preview
            self.updateTerminalStage()
        }
        stage.splitView.onRatioChange = { [weak self] path, ratio in
            Task { @MainActor in await self?.updateWorkspaceSplitRatio(path: path, ratio: ratio) }
        }
        onAgentCreated = { [weak self] key in
            guard let self else { return }
            self.dismissNewAgentDialog()
            // The new agent's pane opened behind the dialog; give it the keyboard the dialog just released.
            self.focusVisibleTerminal(force: true)
            self.showToast("Agent 已创建：\(self.sessions[key]?.descriptor.name ?? key.reference.rawValue)", kind: .success)
        }
        onAgentCreationFailed = { [weak self] message in
            self?.newAgentDialog?.isLoading = false
            self?.showToast(message, kind: .error)
        }
        onAgentClosed = { [weak self] key in
            guard let self else { return }
            self.closingSessionKeys.remove(key)
            self.updateSidebar(devices: self.cachedDevices)
            self.showToast("Agent 已关闭", kind: .success)
        }
        onAgentCloseFailed = { [weak self] key, message in
            self?.closingSessionKeys.remove(key)
            self?.updateSidebar(devices: self?.cachedDevices ?? [])
            self?.showToast(message, kind: .error)
        }
        onAgentRemoteCloseUnsupported = { [weak self] key in
            self?.closingSessionKeys.remove(key)
            self?.updateSidebar(devices: self?.cachedDevices ?? [])
            self?.showToast("远端不支持关闭 Agent；本地工作区保持不变", kind: .warning)
        }
    }

    public func start(bootstrapToken: String? = nil) async {
        guard !started else { return }
        started = true
        await deviceSessionLifecycle.configure(
            disconnect: { [weak self] id in try await self?.disconnectSessions(on: id) },
            remove: { [weak self] id in try await self?.removeSessions(on: id) }
        )
        applyPreferences(await userPreferencesStore.snapshot())
        await applyWorkspaceState(await workspaceStore.snapshot())
        startTelemetryTimer()
        let hasExplicitEndpoint = environment["CORRAL_NATIVE_ENDPOINT"].flatMap { $0.isEmpty ? nil : $0 } != nil
        do {
            var devices = try await deviceRepository.listDevices()
            var localToken = bootstrapToken
            let preferLocal = environment["CORRAL_NATIVE_PREFER_LOCAL"] == "1"
            let selectedDevice = selectedDeviceIDs.count == 1
                ? devices.first(where: { selectedDeviceIDs.contains($0.id) })
                : nil
            if !hasExplicitEndpoint, selectedDevice == nil || preferLocal {
                if devices.isEmpty || preferLocal {
                    let local = try await prepareLocalDevice(in: devices)
                    devices = local.devices
                    localToken = local.token
                    selectedDeviceIDs = [LocalDaemonTokenDiscovery.deviceID]
                } else {
                    selectedDeviceIDs = Set(devices.prefix(1).map(\.id))
                }
            }
            cachedDevices = devices
            updateSidebar(devices: devices)
            // A down local daemon is started before the first dial, and before its token is read. If it does
            // not come up, its own notice has said why; the quiet per-host pass below still retries it.
            var localServiceReady = true
            if localServiceAssurance != nil, let startupHost = primaryDevice(in: devices), Self.isLocalService(startupHost.endpoint) {
                localServiceReady = await assureLocalService(announce: true)
                // The daemon's file is its credential; one started just now wrote it after the discovery above.
                localToken = LocalDaemonTokenDiscovery.fileToken(environment: environment) ?? localToken
            }
            if localServiceReady {
                guard let configuration = try await connectionConfiguration(devices: devices, localToken: localToken) else {
                    await writeTelemetry()
                    return
                }
                try await connect(configuration: configuration)
                primaryDeviceID = configuration.deviceID
            }
            await writeTelemetry()
        } catch {
            lastConnectionError = String(describing: error)
            updateSidebar(devices: cachedDevices)
            await writeTelemetry()
        }
        // Until the Devices card narrows it, the selection is every saved host, and each one
        // is dialed on its own link next to the one above. An explicit endpoint stays alone.
        if !hasExplicitEndpoint { requestDeviceLinks(Set(cachedDevices.map(\.id)), announceFailures: false) }
    }

    public func stop() async {
        telemetryTask?.cancel()
        telemetryTask = nil
        devicesCardPanel?.orderOut(nil)
        devicesCardPanel = nil
        terminalRegistry.removeAll()
        resetPointerMotion()
        scrollWheelFlushTask?.cancel()
        scrollWheelFlushTask = nil
        pendingScrollWheelInput.removeAll()
        pendingInput.removeAll()
        pendingInputBytes = 0
        actionTimeoutTasks.values.forEach { $0.cancel() }
        actionTimeoutTasks.removeAll()
        pendingCreateAgentRequests.removeAll()
        pendingCloseSessionRequests.removeAll()
        deviceSelectionPump?.cancel()
        deviceSelectionPump = nil
        desiredDeviceLinks = nil
        subscriptionTask?.cancel()
        subscriptionTask = nil
        subscriptionSnapshotTimeouts.values.forEach { $0.cancel() }
        subscriptionSnapshotTimeouts.removeAll()
        subscriptionUpdateRequested = false
        pendingUnsubscriptions.removeAll()
        conversations.values.forEach { $0.stop() }
        conversations.removeAll()
        let links = Array(deviceLinks.values)
        deviceLinks.removeAll()
        for device in links {
            device.slot.consumer?.cancel()
            await device.link.disconnect()
            await deviceSessionLifecycle.markDisconnected(device.deviceID)
        }
        spareSlots.forEach { $0.consumer?.cancel() }
        await writeTelemetry()
    }

    public func selectSidebarSession(id: UUID) {
        guard let key = uiSessionKeys[id], sessions[key] != nil else { return }
        let sessionID = workspaceSessionID(for: key)
        let tabID = workspaceState.tabIndex(holding: sessionID).map { workspaceState.tabs[$0].id }
        Task { @MainActor [weak self] in
            guard let self else { return }
            if let tabID {
                await self.focusWorkspacePane(sessionID, in: tabID)
            } else {
                await self.openSession(key, gesture: .singleClick)
            }
        }
    }

    private func enqueueSessionOpen(_ sessionID: SessionID, gesture: SessionOpenGesture) {
        guard let key = sessionKey(for: sessionID) else {
            lastConnectionError = "The selected Agent no longer maps to a live session."
            showToast("无法打开会话：Agent 状态已过期，请刷新列表", kind: .error)
            return
        }
        pendingSessionOpenIntents.append(SessionOpenIntent(key: key, gesture: gesture))
        guard !drainingSessionOpenIntents else { return }
        drainingSessionOpenIntents = true
        Task { @MainActor [weak self] in await self?.drainSessionOpenIntents() }
    }

    private func drainSessionOpenIntents() async {
        while !pendingSessionOpenIntents.isEmpty {
            let intent = pendingSessionOpenIntents.removeFirst()
            await openSession(intent.key, gesture: intent.gesture)
        }
        drainingSessionOpenIntents = false
    }

    public func openSession(
        _ key: SessionKey,
        gesture: SessionOpenGesture = .singleClick,
        in tabID: UUID? = nil
    ) async {
        guard let descriptor = sessions[key]?.descriptor else {
            lastConnectionError = "The selected session is no longer in the device listing."
            showToast("无法打开会话：会话已从设备列表移除", kind: .warning)
            return
        }
        do {
            var targetTabWasStale = false
            if let tabID {
                let state = try await workspaceStore.switchTab(tabID)
                targetTabWasStale = state.activeTabID != tabID
            }
            _ = try await workspaceStore.smartOpenSession(descriptor, gesture: gesture)
            await applyWorkspaceState(await workspaceStore.snapshot())
            if targetTabWasStale {
                lastConnectionError = "The requested workspace Tab no longer exists; opened in the active Tab."
                showToast("目标标签页已失效，会话已在当前标签页打开", kind: .warning)
            }
        } catch {
            lastConnectionError = String(describing: error)
            showToast("会话打开失败：\(error)", kind: .error)
            await writeTelemetry()
        }
    }

    public func createWorkspaceTab() async {
        do {
            _ = try await workspaceStore.createTab()
            hasReconciledInitialListing = true
            await applyWorkspaceState(await workspaceStore.snapshot())
        } catch { lastConnectionError = String(describing: error) }
    }

    public func selectWorkspaceTab(id: UUID) async {
        do {
            let state = try await workspaceStore.switchTab(id)
            await applyWorkspaceState(state)
        } catch { lastConnectionError = String(describing: error) }
    }

    public func closeWorkspaceTab(id: UUID) async {
        do {
            let state = try await workspaceStore.closeTab(id)
            await applyWorkspaceState(state)
        } catch { lastConnectionError = String(describing: error) }
    }

    public func closeWorkspacePane(_ sessionID: SessionID) async {
        do {
            let state = try await workspaceStore.closePane(sessionID)
            await applyWorkspaceState(state)
        } catch { lastConnectionError = String(describing: error) }
    }

    public func focusWorkspacePane(_ sessionID: SessionID) async {
        await focusWorkspacePane(sessionID, in: nil)
    }

    private func focusWorkspacePane(_ sessionID: SessionID, in tabID: UUID?) async {
        do {
            if let tabID, workspaceState.activeTabID != tabID { _ = try await workspaceStore.switchTab(tabID) }
            await applyWorkspaceState(try await workspaceStore.focusPane(sessionID))
        } catch { lastConnectionError = String(describing: error) }
    }

    public func closeOtherWorkspaceTabs(keeping id: UUID) async {
        do { await applyWorkspaceState(try await workspaceStore.closeOtherTabs(keeping: id)) }
        catch { lastConnectionError = String(describing: error) }
    }

    public func closeWorkspaceTabsToRight(of id: UUID) async {
        do { await applyWorkspaceState(try await workspaceStore.closeRightTabs(of: id)) }
        catch { lastConnectionError = String(describing: error) }
    }

    public func removeSessionFromWorkspace(_ key: SessionKey) async {
        do {
            let state = try await workspaceStore.removeClosedSession(workspaceSessionID(for: key))
            await applyWorkspaceState(state)
        } catch { lastConnectionError = String(describing: error) }
    }

    public func renameWorkspaceTab(_ id: UUID, to title: String) async {
        do { await applyWorkspaceState(try await workspaceStore.renameTab(id, to: title)) }
        catch { lastConnectionError = String(describing: error) }
    }

    public func pinWorkspaceTab(_ id: UUID, pinned: Bool) async {
        do { await applyWorkspaceState(try await workspaceStore.pinTab(id, pinned: pinned)) }
        catch { lastConnectionError = String(describing: error) }
    }

    public func reorderWorkspaceTabs(from source: Int, to destination: Int) async {
        do { await applyWorkspaceState(try await workspaceStore.reorderTabs(from: source, to: destination)) }
        catch { lastConnectionError = String(describing: error) }
    }

    public func updateWorkspaceSplitRatio(tabID: UUID? = nil, path: String, ratio: Double) async {
        do {
            let state = try await workspaceStore.updateSplitRatio(tabID: tabID, path: path, ratio: ratio)
            layoutPreview = nil
            await applyWorkspaceState(state)
            for key in visibleSessionKeys() {
                if let grid = sessions[key]?.desiredGrid { await resizeSessionIfNeeded(key, to: grid) }
            }
        } catch {
            layoutPreview = nil
            lastConnectionError = String(describing: error)
            updateTerminalStage()
        }
    }

    public func setDirectoryPinned(_ directory: String, pinned: Bool) async {
        do { await applyWorkspaceState(try await workspaceStore.setDirectoryPinned(directory, pinned: pinned)) }
        catch { lastConnectionError = String(describing: error) }
    }

    public func setWorkspaceFavorite(_ key: String, isFavorite: Bool) async {
        do { await applyWorkspaceState(try await workspaceStore.setFavorite(key, isFavorite: isFavorite)) }
        catch { lastConnectionError = String(describing: error) }
    }

    /// "添加到当前标签页" splits right of the focused pane only when the active Tab lacks the session and every
    /// resulting pane keeps the drag-and-drop minimum on the current stage.
    private func canAddToActiveTab(_ key: SessionKey) -> Bool {
        guard let sessionID = sessions[key]?.descriptor.id, workspaceState.activeTab?.root?.contains(sessionID) != true,
              let layout = workspaceState.layoutAfterSplitting(sessionID, edge: .right) else { return false }
        return stageAccepts(layout)
    }

    /// The drag-and-drop pane minimum on the current stage. Splits pass it to the store, which judges it on its latest
    /// layout, so adds queued behind each other cannot overfill the Tab.
    private var stageAccepts: @Sendable (WorkspaceLayoutNode) -> Bool {
        let bounds = workspaceView.stageContainer.splitView.bounds
        return { SplitLayout.fits($0, in: bounds) }
    }

    /// "在右侧新标签页并排打开": the picked sessions, in list order, as the columns of a new Tab right of the active one.
    /// The store asks, as it commits, whether they are still the picks and their columns fit the stage laid out as it is
    /// then (nothing frozen when the item fired); refused, nothing changes and the picks stay.
    public func openWorkspaceSideBySide(_ sessions: [SessionDescriptor]) async {
        let ids = sessions.map(\.id), previous = workspaceState.activeTabID
        do {
            let state = try await workspaceStore.openSideBySide(sessions) { [weak self] root in
                guard let self, self.workspaceView.sidebar.pickedSessionIDs == ids else { return false }
                self.workspaceView.window?.contentView?.layoutSubtreeIfNeeded()
                return self.stageAccepts(root)
            }
            guard state.activeTabID != previous, state.activeTab?.sessionIDs == ids else { return }
            await applyWorkspaceState(state)
            workspaceView.sidebar.endPicking()
        } catch { lastConnectionError = String(describing: error) }
    }

    public func splitWorkspacePane(_ session: SessionKey, target: SessionID?, edge: WorkspaceDropZone,
                                   accepting: (@Sendable (WorkspaceLayoutNode) -> Bool)? = nil) async {
        guard let descriptor = sessions[session]?.descriptor else { return }
        do {
            let state = try await workspaceStore.splitSession(descriptor, target: target, edge: edge, accepting: accepting)
            await applyWorkspaceState(state)
        } catch { lastConnectionError = String(describing: error) }
    }

    public func updateUserPreferences(_ preferences: UserPreferences) async throws {
        let stored = try await userPreferencesStore.update(preferences)
        applyPreferences(stored)
        await writeTelemetry()
    }

    private func applyPreferences(_ preferences: UserPreferences, initial: Bool = false) {
        let previous = userPreferences
        userPreferences = preferences
        if initial || previous.sidebarCollapsed != preferences.sidebarCollapsed {
            workspaceView.setSidebarCollapsed(preferences.sidebarCollapsed)
        }
        if initial || previous.sidebarOrder != preferences.sidebarOrder { workspaceView.sidebar.setOrder(preferences.sidebarOrder) }
        if initial || previous.sidebarLayout != preferences.sidebarLayout { workspaceView.setSidebarLayout(preferences.sidebarLayout) }
        if initial || previous.fontFamily != preferences.fontFamily || previous.fontSize != preferences.fontSize {
            for (_, view) in terminalRegistry.allViews {
                view.setTerminalFont(family: preferences.fontFamily, size: preferences.fontSize)
            }
        }
        guard initial || previous.theme != preferences.theme else { return }
        let appearance = workspaceAppearanceOverride
        windowController.window?.appearance = appearance
        workspaceView.appearance = appearance
        workspaceView.setTheme(CorralThemeMode(rawValue: preferences.theme.rawValue) ?? .system)
        applyTerminalStageAppearance()
        for (_, view) in terminalRegistry.allViews { view.applyTerminalTheme(isDark: isDarkTerminalTheme) }
        for controller in conversations.values { controller.pane.refreshTheme(); controller.header.refreshTheme() }
    }

    private var workspaceAppearanceOverride: NSAppearance? {
        switch userPreferences.theme {
        case .dark: NSAppearance(named: .darkAqua)
        case .light: NSAppearance(named: .aqua)
        case .system: nil
        }
    }

    private var isDarkTerminalTheme: Bool {
        switch userPreferences.theme {
        case .dark: return true
        case .light: return false
        case .system:
            let appearance = windowController.window?.effectiveAppearance ?? NSApp.effectiveAppearance
            return appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        }
    }

    private var terminalStageBackground: NSColor {
        isDarkTerminalTheme ? CorralNativeTerminalView.defaultBackgroundColor : CorralNativeTerminalView.lightBackgroundColor
    }

    /// The stage is canvas; each session card is filled with the terminal background beneath the (clear) shared
    /// terminal stage, so a grid and its card padding read as one surface.
    private func applyTerminalStageAppearance() {
        let stage = workspaceView.stageContainer
        stage.appearance = workspaceAppearanceOverride
        stage.wantsLayer = true
        stage.layer?.backgroundColor = CorralAestheticTokens.canvas.cgColor
        stage.splitView.backdrop.fillColor = terminalStageBackground
        terminalStageView.appearance = workspaceAppearanceOverride
        terminalStageView.wantsLayer = true
        terminalStageView.layer?.backgroundColor = nil
    }

    private func applyWorkspaceState(_ state: CorralWorkspaceState) async {
        guard state.isValid else { return }
        let activeTabChanged = state.activeTabID != workspaceState.activeTabID
        let visibleSessionChanged = state.visibleSessionID != workspaceState.visibleSessionID
        let windowSize = workspaceView.bounds.size
        let needsWindowAdaptation = activeTabChanged && lastActivatedWindowSizes[state.activeTabID].map { $0 != windowSize } == true
        let tabIDs = Set(state.tabs.map(\.id))
        lastActivatedWindowSizes = lastActivatedWindowSizes.filter { tabIDs.contains($0.key) }
        lastActivatedWindowSizes[state.activeTabID] = windowSize
        workspaceState = state
        activeWorkspaceTabID = state.activeTabID
        let oldTabs = Dictionary(uniqueKeysWithValues: workspaceView.tabs.map { ($0.id, $0) })
        let tabs = state.tabs.map { stateTab in
            let presentation = tabPresentation(for: stateTab, in: state)
            let descriptor = presentation.descriptor
            let tab = oldTabs[stateTab.id] ?? CorralTab(
                id: stateTab.id,
                title: presentation.title,
                contentView: TerminalTabPlaceholderView(),
                status: presentation.status,
                isPinned: stateTab.pinned,
                isCustomTitle: stateTab.isCustomTitle,
                isBlankWorkspace: stateTab.isBlank,
                provider: descriptor?.provider
            )
            tab.title = presentation.title
            tab.status = presentation.status
            tab.provider = descriptor?.provider
            tab.isPinned = stateTab.pinned
            tab.isCustomTitle = stateTab.isCustomTitle
            tab.sessionIDs = Set(stateTab.sessionIDs.map(uiSessionID(for:)))
            tab.activeSessionID = stateTab.activeSessionID.map(uiSessionID(for:))
            tab.isBlankWorkspace = stateTab.isBlank
            return tab
        }
        workspaceView.synchronizeWorkspaceTabs(
            tabs,
            selectedTabID: state.activeTabID,
            previewSessionID: state.previewUID.map(uiSessionID(for:))
        )
        workspaceView.stageContainer.splitView.update(root: state.visibleRoot, focusedSessionID: state.visibleSessionID)
        activeSession = state.visibleSessionID.flatMap(sessionKey(for:))
        scheduleSubscriptionUpdate()
        updateSidebar(devices: cachedDevices)
        updateWorkspaceTitle(count: sessionCount)
        if needsWindowAdaptation { reflowAndResizeVisibleSessions(visibleSessionKeys()) }
        else if activeTabChanged { reflowCurrentWindow() }
        // A prewarmed view can become visible without another size callback.
        for key in visibleSessionKeys() {
            if let grid = sessions[key]?.desiredGrid {
                Task { @MainActor [weak self] in await self?.resizeSessionIfNeeded(key, to: grid) }
            }
        }
        focusVisibleTerminal(force: activeTabChanged || visibleSessionChanged)
    }

    private func ensureTerminalView(for key: SessionKey) -> CorralNativeTerminalView? {
        guard sessions[key] != nil else { return nil }
        if let view = terminalRegistry.view(for: key) { return view }
        let view: CorralNativeTerminalView
#if DEBUG
        if let directory = try? CorralAcceptanceDriver.directory(environment: environment) {
            view = CorralNativeTerminalView(frame: .zero, pasteboard: CorralAcceptanceDriver.pasteboard(directory: directory))
        } else {
            view = CorralNativeTerminalView(frame: .zero)
        }
#else
        view = CorralNativeTerminalView(frame: .zero)
#endif
        view.terminalDelegate = self
        view.onEmptyScrollbackScroll = { [weak self, weak view] lines in
            guard let view else { return }
            self?.scrollRemoteHistory(source: view, lines: lines)
        }
        view.onFocus = { [weak self] in
            guard let self, let id = self.sessions[key]?.descriptor.id,
                  self.workspaceState.visibleSessionID != id else { return }
            Task { @MainActor in await self.focusWorkspacePane(id) }
        }
        view.onDiscardedAutomaticReply = { [weak self] byteCount in
            self?.discardedAutoReplyByteCount += byteCount
        }
        view.workspaceContextMenuActions = { [weak self] in
            guard let self,
                  let runtime = self.sessions[key],
                  self.terminalStageView.visibleSessionIDs.contains(runtime.descriptor.id) else { return nil }
            return CorralTerminalContextMenu.WorkspaceActions(
                onAdapt: { [weak self] in self?.adaptTerminalWindow(for: key) },
                onClosePane: { [weak self] in
                    guard let self, let paneID = self.sessions[key]?.descriptor.id else { return }
                    Task { @MainActor in await self.closeWorkspacePane(paneID) }
                },
                // Same path as the header segment (its terminal IME guard included); opening the menu sends nothing.
                onSwitchToGUI: self.conversations[key].flatMap { controller in
                    controller.headerState().canSwitch == nil ? nil : { [weak controller] in
                        controller?.header.onFocus?()
                        controller?.header.onSelectMode?(.gui)
                    }
                }
            )
        }
        view.setTerminalFont(family: userPreferences.fontFamily, size: userPreferences.fontSize)
        view.applyTerminalTheme(isDark: isDarkTerminalTheme)
        terminalRegistry.insert(view, for: key)
        applyGridOwnership(key)
        return view
    }

    private func reflowCurrentWindow() {
        windowController.window?.layoutIfNeeded()
        workspaceView.needsLayout = true
        workspaceView.layoutSubtreeIfNeeded()
        workspaceView.stageContainer.needsLayout = true
        workspaceView.stageContainer.layoutSubtreeIfNeeded()
        workspaceView.stageContainer.splitView.update(root: layoutPreview ?? workspaceState.visibleRoot, focusedSessionID: workspaceState.visibleSessionID)
        updateTerminalStage()
    }

    private func adaptTerminalWindow(for key: SessionKey) {
        guard var runtime = sessions[key], runtime.presenceKnown, !runtime.hasMobile,
              terminalStageView.visibleSessionIDs.contains(runtime.descriptor.id) else { return }
        runtime.remoteGrid = nil
        runtime.requestedGrid = nil
        sessions[key] = runtime
        applyGridOwnership(key)
        relayoutSessionKeys.insert(key)
        reflowAndResizeVisibleSessions([key])
    }

    private func reflowAndResizeVisibleSessions(_ keys: [SessionKey]) {
        let visibleKeys = keys.filter { key in
            guard let runtime = sessions[key] else { return false }
            return terminalStageView.visibleSessionIDs.contains(runtime.descriptor.id)
        }
        for key in visibleKeys { forcedResizeSessionKeys.insert(key) }
        reflowCurrentWindow()
        for key in visibleKeys where forcedResizeSessionKeys.contains(key) {
            guard let view = terminalRegistry.view(for: key), !view.isHidden,
                  view.terminal.cols > 0, view.terminal.rows > 0 else {
                forcedResizeSessionKeys.remove(key)
                relayoutSessionKeys.remove(key)
                continue
            }
            // Explicit adaptation resends the measured grid without resetting terminal modes.
            sizeChanged(source: view, newCols: view.terminal.cols, newRows: view.terminal.rows)
        }
    }

    private func updateTerminalStage() {
        var views: [SessionID: CorralNativeTerminalView] = [:]
        for (key, view) in terminalRegistry.allViews {
            if let runtime = sessions[key] { views[runtime.descriptor.id] = view }
        }
        var conversationViews: [SessionID: CorralConversationPaneView] = [:]
        var headers: [SessionID: CorralViewportHeaderView] = [:]
        // The header is GUI chrome: a terminal pane, however managed, keeps its whole frame.
        for (key, controller) in conversations where controller.presentsConversation {
            guard let runtime = sessions[key] else { continue }
            conversationViews[runtime.descriptor.id] = controller.pane
            headers[runtime.descriptor.id] = controller.header
        }
        terminalStageView.update(
            root: layoutPreview ?? workspaceState.visibleRoot,
            focusedSessionID: workspaceState.visibleSessionID,
            views: views,
            backgroundRoots: workspaceState.tabs.compactMap(\.root),
            conversationViews: conversationViews,
            headers: headers
        )
        workspaceView.showsPreviewBanner = workspaceState.previewUID.flatMap(sessionKey(for:)).map(presentsConversation) ?? false
        applyTerminalStageAppearance()
    }

    private func focusVisibleTerminal(force: Bool = false) {
        // Listing, status and presentation updates arrive while a dialog is typed into; even a forced
        // tab/session change waits for the dialog, which restores focus itself when it closes.
        guard !CorralDialogViewController.isPresented(over: windowController.window) else { return }
        guard force || !workspaceView.tabBar.hasActiveTitleEditor else { return }
        if let sessionID = workspaceState.visibleSessionID, let key = sessionKey(for: sessionID),
           let controller = conversations[key], controller.presentsConversation {
            let pane = controller.pane
            if let responder = windowController.window?.firstResponder as? NSView, responder.isDescendant(of: pane), !force { return }
            windowController.window?.makeFirstResponder(pane.preferredFirstResponder)
            return
        }
        guard let sessionID = workspaceState.visibleSessionID,
              let key = sessionKey(for: sessionID),
              let view = terminalRegistry.view(for: key), !view.isHidden else {
            if windowController.window?.firstResponder is TerminalView {
                windowController.window?.makeFirstResponder(nil)
            }
            return
        }
        windowController.window?.makeFirstResponder(view)
    }

    private func sessionKey(for sessionID: SessionID) -> SessionKey? {
        sessions.first(where: { $0.value.descriptor.id == sessionID })?.key
    }

    private func uiSessionID(for sessionID: SessionID) -> UUID {
        if let existing = sessionUIIDs[sessionID] {
            if let key = sessionKey(for: sessionID), let descriptor = sessions[key]?.descriptor {
                sessionUIIDsByIdentity[WorkspaceSessionIdentity(descriptor)] = existing
                uiSessionKeys[existing] = key
            }
            return existing
        }
        let id: UUID
        if let key = sessionKey(for: sessionID), let descriptor = sessions[key]?.descriptor {
            let identity = WorkspaceSessionIdentity(descriptor)
            let currentID = sessionUIIDsByIdentity[identity]
            if let currentID, uiSessionKeys[currentID] == nil || uiSessionKeys[currentID] == key {
                id = currentID
            } else {
                id = UUID()
            }
            sessionUIIDsByIdentity[identity] = id
            uiSessionKeys[id] = key
        } else {
            id = UUID()
        }
        sessionUIIDs[sessionID] = id
        return id
    }

    private func statusIndicator(for descriptor: SessionDescriptor?) -> CorralStatusIndicatorView.Status {
        guard let descriptor else { return .idle }
        return switch descriptor.activity?.lowercased() {
        case "working": .working
        case "blocked": .blocked
        case "done": .done
        case "idle": descriptor.state == .done || descriptor.state == .exited ? .done : .idle
        case "unknown": .unknown
        default:
            switch descriptor.state {
            case .running: .unknown
            case .done, .exited: .done
            case .unknown: .unknown
            }
        }
    }

    private func favoriteKey(for descriptor: SessionDescriptor) -> String {
        let device = descriptor.key.deviceID.rawValue
        let directory = descriptor.workingDirectory
        let name = descriptor.name
        return "\(device.utf8.count):\(device)\(directory.utf8.count):\(directory)\(name.utf8.count):\(name)"
    }

    /// The agent starts on the anchor's host; `deviceID` names it when references repeat across hosts.
    @discardableResult
    public func createAgent(workspace: String, anchorReference: SessionReference?, provider: String, name: String, bypass: Bool,
                            deviceID: DeviceID? = nil) async throws -> UInt32 {
        guard connected else { throw SessionLinkFailure.disconnected }
        guard let anchorReference else {
            throw SessionLinkFailure.protocolViolation("create_agent requires an active anchor")
        }
        let hostID = deviceID
            ?? activeSession.flatMap { $0.reference == anchorReference ? $0.deviceID : nil }
            ?? sessionOrder.first { $0.reference == anchorReference }?.deviceID
            ?? focusedDeviceLink?.deviceID
        guard let hostID, let device = deviceLinks[hostID], device.connected else { throw SessionLinkFailure.disconnected }
        let requestID = try allocateRequestID()
        let request = CreateAgentRequest(requestID: requestID, workspace: workspace, anchorReference: anchorReference, provider: provider, name: name, bypass: bypass)
        pendingCreateAgentRequests[requestID] = PendingCreateAgent(request: request, deviceID: hostID)
        // Always launch the terminal. Historical GUI preferences must not opt new sessions into RPC.
        do {
            let receipt = try await device.link.send(.createAgent(request))
            guard receipt.socketWritten else { throw SessionLinkFailure.disconnected }
            if pendingCreateAgentRequests[requestID] != nil { scheduleActionTimeout(requestID, seconds: 10) }
            return requestID
        } catch {
            pendingCreateAgentRequests.removeValue(forKey: requestID)
            throw error
        }
    }

    @discardableResult
    public func closeAgent(_ session: SessionKey) async throws -> UInt32 {
        guard let device = deviceLinks[session.deviceID], device.connected else { throw SessionLinkFailure.disconnected }
        guard !pendingCloseSessionRequests.values.contains(where: { $0.session == session }) else {
            throw SessionLinkFailure.protocolViolation("close request already pending")
        }
        let requestID = try allocateRequestID()
        let request = CloseSessionRequest(requestID: requestID, reference: session.reference)
        pendingCloseSessionRequests[requestID] = PendingCloseSession(request: request, session: session)
        do {
            let receipt = try await device.link.send(.closeSession(request))
            guard receipt.socketWritten else { throw SessionLinkFailure.disconnected }
            if pendingCloseSessionRequests[requestID] != nil { scheduleActionTimeout(requestID) }
            return requestID
        } catch {
            pendingCloseSessionRequests.removeValue(forKey: requestID)
            throw error
        }
    }

    public func flushTelemetry() async { await writeTelemetry(force: true) }

    var activeTerminalSessionKey: SessionKey? { activeSession }

    func terminalView(for key: SessionKey) -> CorralNativeTerminalView? { terminalRegistry.view(for: key) }
    var conversationControllers: [ConversationSessionController] { sessionOrder.compactMap { conversations[$0] } }
    func sessionDescriptor(referenceID: String) -> SessionDescriptor? {
        sessionOrder.first { $0.reference.rawValue == referenceID }.flatMap { sessions[$0]?.descriptor }
    }
    func terminalKey(for view: TerminalView) -> SessionKey? { terminalRegistry.key(for: view) }

    func terminalView(for reference: SessionReference) -> CorralNativeTerminalView? {
        guard let key = sessionOrder.first(where: { $0.reference == reference }) else { return nil }
        return terminalRegistry.view(for: key)
    }

    public var telemetry: CorralApplicationTelemetry {
        let visibleViews = visibleSessionKeys().compactMap { terminalRegistry.view(for: $0) }
        return CorralApplicationTelemetry(
            pid: ProcessInfo.processInfo.processIdentifier,
            connected: connected,
            sessionCount: sessionCount,
            subscribedSessionIDs: subscribedSessionIDs,
            terminalViewCount: terminalRegistry.count,
            visiblePaneCount: terminalStageView.visibleSessionIDs.count,
            nonEmptyLineCount: Self.nonEmptyLineCount(in: visibleViews),
            discardedAutoReplyByteCount: discardedAutoReplyByteCount,
            pointerMotion: pointerMotionStatistics,
            remoteGridSessionIDs: sessionOrder.compactMap { terminalRegistry.view(for: $0)?.pinnedGrid == nil ? nil : $0.reference.rawValue }
        )
    }

    private func persistSidebarPreferences() async {
        var preferences = userPreferences
        preferences.sidebarCollapsed = workspaceView.isSidebarCollapsed
        preferences.sidebarOrder = workspaceView.sidebar.order
        preferences.sidebarLayout = workspaceView.sidebarLayout
        do { try await updateUserPreferences(preferences) }
        catch { showToast("偏好设置保存失败：\(error)", kind: .error) }
    }

    private func presentSettingsDialog() {
        settingsDialog?.dismiss()
        let values = CorralSettingsValues(
            theme: CorralThemeMode(rawValue: userPreferences.theme.rawValue) ?? .system,
            fontFamily: userPreferences.fontFamily,
            fontSize: Double(userPreferences.fontSize),
            directoryTracking: userPreferences.followDirectory,
            piOpenMode: userPreferences.piOpenMode
        )
        let dialog = SettingsDialogViewController(values: values, onChange: { [weak self] values in
            guard let self else { return }
            var preferences = self.userPreferences
            preferences.theme = ThemePreference(rawValue: values.theme.rawValue) ?? .system
            preferences.fontFamily = values.fontFamily
            preferences.fontSize = Int(values.fontSize.rounded())
            preferences.followDirectory = values.directoryTracking
            preferences.piOpenMode = values.piOpenMode
            Task { @MainActor in
                do { try await self.updateUserPreferences(preferences) }
                catch { self.showToast("偏好设置保存失败：\(error)", kind: .error) }
            }
        }, onClose: { [weak self] in
            self?.settingsDialog = nil
            self?.activeDialog = nil
        })
        settingsDialog = dialog
        activeDialog = dialog
        dialog.present(over: windowController.window)
    }

    public func showNewAgentDialog() {
        windowController.showWindow(nil)
        windowController.window?.makeKeyAndOrderFront(nil)
        guard newAgentDialog == nil else { return }
        presentNewAgentDialog(for: selectedSidebarSpaceID)
    }

    /// A Space's agent starts on the host of a live session in that directory, else the active session's host.
    private func newAgentAnchor(in directory: String?) -> SessionDescriptor? {
        directory.flatMap { target in
            sessionOrder.compactMap { sessions[$0]?.descriptor }.first {
                $0.workingDirectory == target && deviceLinks[$0.key.deviceID]?.connected == true
            }
        } ?? activeSession.flatMap { sessions[$0]?.descriptor }
    }

    private func presentNewAgentDialog(for spaceID: UUID?) {
        guard connected else { showToast("请先连接开发设备", kind: .warning); return }
        let directory = spaceID.flatMap { directoriesBySpaceID[$0] }
        let hostLaunchers = newAgentAnchor(in: directory).flatMap { deviceLinks[$0.key.deviceID]?.launchers } ?? availableAgentLaunchers
        guard !hostLaunchers.isEmpty else { showToast("当前设备未提供可用 Agent 启动器", kind: .warning); return }
        let spaceName = directory.map { URL(fileURLWithPath: $0).lastPathComponent } ?? "All Spaces"
        let launchers = hostLaunchers.map {
            CorralAgentLauncher(provider: $0.provider, displayName: $0.displayName, supportsBypass: $0.supportsBypass)
        }
        let dialog = NewAgentDialogViewController(spaceName: spaceName, launchers: launchers, onCreate: { [weak self] request in
            guard let self else { return }
            let anchor = self.newAgentAnchor(in: directory)
            guard let anchor else {
                self.showToast("新建 Agent 需要先选择一个活动 Agent", kind: .warning)
                return
            }
            let workspace = directory ?? anchor.workingDirectory
            guard !workspace.isEmpty else { self.showToast("无法确定目标 Space", kind: .error); return }
            self.newAgentDialog?.isLoading = true
            Task { @MainActor in
                do {
                    _ = try await self.createAgent(
                        workspace: workspace,
                        anchorReference: anchor.key.reference,
                        provider: request.provider,
                        name: request.name,
                        bypass: request.bypass,
                        deviceID: anchor.key.deviceID
                    )
                    self.showToast("正在创建 Agent…", kind: .info)
                } catch {
                    self.newAgentDialog?.isLoading = false
                    self.showToast("创建 Agent 失败：\(error)", kind: .error)
                }
            }
        }, onCancel: { [weak self] in
            self?.dismissNewAgentDialog()
        })
        // Legacy `.chr-scrim` + centred `.chr-dialog`, like every other workspace dialog; not a titled sheet.
        newAgentDialog = dialog
        activeDialog = dialog
        dialog.present(over: windowController.window)
    }

    private func dismissNewAgentDialog() {
        guard let dialog = newAgentDialog else { return }
        dialog.dismiss()
        newAgentDialog = nil
        if activeDialog === dialog { activeDialog = nil }
    }

    private func presentAddDeviceDialog() {
        let dialog = AddDeviceDialogViewController(onSubmit: { [weak self] request in
            guard let self else { return }
            Task { @MainActor in await self.addDevice(request) }
        }, onCancel: { [weak self] in
            self?.addDeviceDialog = nil
            self?.activeDialog = nil
        })
        dialog.onDiscoverNearby = { [weak self] in self?.presentNearbyHostsDialog() }
        addDeviceDialog = dialog
        activeDialog = dialog
        dialog.present(over: windowController.window)
    }

    func presentNearbyHostsDialog() {
        guard nearbyHostsDialog == nil else { return }
        if let addDeviceDialog { addDeviceDialog.dismiss(); self.addDeviceDialog = nil; activeDialog = nil }
        let dialog = NearbyHostsDialogViewController(pairedHostIDs: Set(cachedDevices.compactMap(\.endpoint.pairingHostID)))
        let discovery = makeNearbyHostDiscovery()
        discovery.onUpdate = { [weak dialog] hosts in dialog?.update(hosts: hosts) }
        dialog.onRescan = { [weak self] in self?.startNearbyScan() }
        dialog.onAddManually = { [weak self] in
            self?.dismissNearbyHostsDialog()
            self?.presentAddDeviceDialog()
        }
        dialog.onCancel = { [weak self] in self?.dismissNearbyHostsDialog() }
        dialog.onConnect = { [weak self] host, token in
            Task { @MainActor in await self?.connectNearbyHost(host, token: token) }
        }
        nearbyHostDiscovery = discovery
        nearbyHostsDialog = dialog
        activeDialog = dialog
        dialog.present(over: windowController.window)
        startNearbyScan()
    }

    /// Bonjour keeps browsing while the dialog is open; the "searching" state covers the first seconds.
    private func startNearbyScan() {
        guard let discovery = nearbyHostDiscovery, let dialog = nearbyHostsDialog else { return }
        discovery.start()
        dialog.update(hosts: [])
        dialog.isScanning = true
        nearbyScanIndicator?.cancel()
        nearbyScanIndicator = Task { [weak self] in
            try? await Task.sleep(for: .seconds(6))
            guard !Task.isCancelled else { return }
            self?.nearbyHostsDialog?.isScanning = false
        }
    }

    private func dismissNearbyHostsDialog() {
        nearbyScanIndicator?.cancel()
        nearbyScanIndicator = nil
        nearbyHostDiscovery?.stop()
        nearbyHostDiscovery = nil
        guard let dialog = nearbyHostsDialog else { return }
        dialog.dismiss()
        nearbyHostsDialog = nil
        if activeDialog === dialog { activeDialog = nil }
    }

    /// Discovery is only a hint: every route must pass identify under the token before the host is
    /// saved, so a pairing token is never sent over WebSocket to an unproven address.
    private func connectNearbyHost(_ host: NearbyHost, token: String?) async {
        guard let dialog = nearbyHostsDialog else { return }
        if token == nil, let device = cachedDevices.first(where: { $0.endpoint.pairingHostID == host.hostID }) {
            dismissNearbyHostsDialog()
            await selectDevice(device.id)
            return
        }
        guard let token, !token.isEmpty else { return }
        dialog.phase = .verifying
        let probe = hostIdentityProbe
        var proven: [ApprovedEndpoint] = []
        var rejected = false
        await withTaskGroup(of: (ApprovedEndpoint, Error?).self) { group in
            for route in host.routes {
                group.addTask {
                    do { try await probe.verify(route, hostID: host.hostID, token: token); return (route, nil) }
                    catch { return (route, error) }
                }
            }
            for await (route, error) in group {
                if let error { rejected = rejected || error is HostIdentityError } else { proven.append(route) }
            }
        }
        guard nearbyHostsDialog === dialog else { return }
        proven = ApprovedEndpoint.dialOrder(proven)
        guard let primary = proven.first else {
            dialog.phase = .failed(rejected ? "配对 Token 不正确，或该地址不是这台主机。" : "无法连接到「\(host.name)」，请确认网络可达后重试。")
            return
        }
        await addDevice(CorralAddDeviceRequest(name: host.name, url: primary.url.absoluteString, token: token,
                                               candidates: proven.map(\.url.absoluteString), pairingHostID: host.hostID))
        guard nearbyHostsDialog === dialog else { return }
        if cachedDevices.contains(where: { $0.endpoint.pairingHostID == host.hostID }) {
            dismissNearbyHostsDialog()
        } else {
            dialog.phase = .failed("无法保存「\(host.name)」，请稍后重试。")
        }
    }

    private func presentPairingDialog() {
        Task { [weak self] in
            guard let self else { return }
            let sourceConnection = self.focusedDeviceLink?.connection
            do {
                // Pair this Mac, never the remote host selected for the workspace.
                let local = self.cachedDevices.first {
                    $0.id == LocalDaemonTokenDiscovery.deviceID && $0.endpoint.route == .loopback
                }
                let configuredLocal = self.environment["CORRAL_NATIVE_ENDPOINT"].flatMap(URL.init(string:))
                    .flatMap { try? ApprovedEndpoint(url: $0) }.flatMap { $0.route == .loopback ? $0 : nil }
                let localEndpoint = local?.endpoint ?? configuredLocal ?? LocalDaemonTokenDiscovery.endpoint
                var token: String?
                if configuredLocal == localEndpoint {
                    token = LocalDaemonTokenDiscovery.valid(self.environment["CORRAL_NATIVE_TOKEN"])
                        ?? LocalDaemonTokenDiscovery.valid(self.environment["AGENTMIRROR_TOKEN"] ?? self.environment["CORRAL_TOKEN"])
                }
                if token == nil, localEndpoint.port == LocalDaemonTokenDiscovery.endpoint.port {
                    token = LocalDaemonTokenDiscovery.fileToken(environment: self.environment)
                }
                if token == nil {
                    token = LocalDaemonTokenDiscovery.valid(try? await self.credentialVault.resolve(
                        local?.credential ?? LocalDaemonTokenDiscovery.credentialHandle))
                }
                guard let token else {
                    self.showToast("未找到本机配对 Token，请先配置本机服务凭证", kind: .warning)
                    return
                }
                let configuration = ConnectionConfiguration(endpoint: localEndpoint,
                    token: token, deviceID: LocalDaemonTokenDiscovery.deviceID, deviceName: LocalDaemonTokenDiscovery.deviceName)
                var endpoint = URLComponents(url: configuration.endpoint.url, resolvingAgainstBaseURL: false)!
                endpoint.scheme = configuration.endpoint.scheme == "wss" ? "https" : "http"
                endpoint.path = "/pair/whoami"
                var request = URLRequest(url: endpoint.url!)
                request.timeoutInterval = 5
                let session = URLSession(configuration: .ephemeral, delegate: RejectPairingRedirects(), delegateQueue: nil)
                defer { session.invalidateAndCancel() }
                let (data, response) = try await session.data(for: request)
                guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
                let identity = try AgentMirrorHTTPCodec().decodeWhoAmIResponse(data)
                guard identity.hostID.range(of: "^[A-Za-z0-9_-]{8,64}$", options: .regularExpression) != nil else {
                    throw URLError(.badServerResponse)
                }
                var seen = Set<String>()
                let candidates = identity.addresses.compactMap { address -> String? in
                    guard let ip = IPv4Address(address), !ip.isLoopback, !ip.isLinkLocal, !ip.isMulticast,
                          ip != .any, ip != .broadcast else { return nil }
                    var url = URLComponents(url: configuration.endpoint.url, resolvingAgainstBaseURL: false)!
                    url.host = address
                    url.port = Int(identity.port)
                    guard let value = url.string, seen.insert(value).inserted else { return nil }
                    return value
                }
                guard self.activeDialog == nil else { return }
                let payload = CorralPairingPayload(url: candidates.first ?? "", token: configuration.token,
                    name: identity.name, candidates: candidates, hostID: identity.hostID, port: identity.port)
                let dialog = PairingDialogViewController(payload: payload,
                    onCopied: { [weak self] message in self?.showToast(message, kind: .info) },
                    onCancel: { [weak self] in self?.activeDialog = nil })
                self.activeDialog = dialog
                dialog.present(over: self.windowController.window)
            } catch {
                guard self.focusedDeviceLink?.connection == sourceConnection else { return }
                self.showToast("无法获取配对信息，请确认本机服务已连接", kind: .warning)
            }
        }
    }

    private func confirmCloseAgent(id: UUID) {
        guard let key = uiSessionKeys[id], let descriptor = sessions[key]?.descriptor else { return }
        let dialog = CloseAgentDialogViewController(agentName: descriptor.name, onConfirm: { [weak self] in
            guard let self else { return }
            self.activeDialog = nil
            Task { @MainActor in
                self.closingSessionKeys.insert(key)
                self.updateSidebar(devices: self.cachedDevices)
                do {
                    _ = try await self.closeAgent(key)
                    self.showToast("已发送关闭请求；等待设备确认…", kind: .info)
                } catch {
                    self.closingSessionKeys.remove(key)
                    self.updateSidebar(devices: self.cachedDevices)
                    self.showToast("关闭 Agent 失败：\(error)", kind: .error)
                }
            }
        }, onCancel: { [weak self] in self?.activeDialog = nil })
        activeDialog = dialog
        dialog.present(over: windowController.window)
    }

    private func handleTabContextAction(_ id: UUID, action: String) async {
        switch action {
        case "pin":
            let pinned = workspaceState.tabs.first(where: { $0.id == id })?.pinned == false
            await pinWorkspaceTab(id, pinned: pinned)
        case "close": await closeWorkspaceTab(id: id)
        case "closeOthers": await closeOtherWorkspaceTabs(keeping: id)
        case "closeRight": await closeWorkspaceTabsToRight(of: id)
        case "resetTitle":
            do { await applyWorkspaceState(try await workspaceStore.resetTabTitle(id)) }
            catch { showToast("标签标题重置失败：\(error)", kind: .error) }
            updateSidebar(devices: cachedDevices)
        case "reflow":
            if id != workspaceState.activeTabID { await selectWorkspaceTab(id: id) }
            let keys = visibleSessionKeys()
            relayoutSessionKeys.formUnion(keys)
            reflowAndResizeVisibleSessions(keys)
        case "splitRight": await splitWorkspaceTab(id, edge: .right)
        case "splitDown": await splitWorkspaceTab(id, edge: .bottom)
        default: break
        }
    }

    private func splitWorkspaceTab(_ tabID: UUID, edge: WorkspaceDropZone) async {
        guard let sourceTab = workspaceState.tabs.first(where: { $0.id == tabID }),
              let sourceID = sourceTab.activeSessionID ?? sourceTab.sessionIDs.first,
              let targetTab = workspaceState.activeTab else {
            showToast("请先打开另一个会话以创建分屏", kind: .warning)
            return
        }
        let targetID = sourceTab.id == workspaceState.activeTabID
            ? sourceTab.sessionIDs.first(where: { $0 != sourceID })
            : targetTab.activeSessionID ?? targetTab.sessionIDs.first
        guard let targetID, targetID != sourceID, let key = sessionKey(for: sourceID) else {
            showToast("分屏需要两个不同的已打开会话", kind: .warning)
            return
        }
        await splitWorkspacePane(key, target: targetID, edge: edge)
    }

    private func presentRenameAgent(id: UUID) {
        guard let key = uiSessionKeys[id], let runtime = sessions[key] else { return }
        let field = NSTextField(string: runtime.descriptor.name)
        field.frame = NSRect(x: 0, y: 0, width: 280, height: 24)
        field.setAccessibilityIdentifier("corral.renameAgent.name")
        let alert = NSAlert()
        alert.messageText = "Rename Agent"
        alert.informativeText = "This name is saved in the current workspace."
        alert.accessoryView = field
        alert.addButton(withTitle: "Rename").setAccessibilityIdentifier("corral.renameAgent.submit")
        alert.addButton(withTitle: "Cancel")
        alert.window.initialFirstResponder = field
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        Task { @MainActor in await renameAgent(key, to: field.stringValue) }
    }

    func renameAgent(_ key: SessionKey, to proposedTitle: String) async {
        let title = proposedTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty, let runtime = sessions[key] else { return }
        let sessionID = runtime.descriptor.id
        if !workspaceState.tabs.contains(where: { $0.sessionIDs.contains(sessionID) }) {
            await openSession(key, gesture: .doubleClick)
        }
        guard let tab = workspaceState.tabIndex(holding: sessionID).map({ workspaceState.tabs[$0] }) else {
            showToast("无法在工作区中重命名此 Agent", kind: .error)
            return
        }
        await focusWorkspacePane(sessionID, in: tab.id)
        await renameWorkspaceTab(tab.id, to: title)
        updateSidebar(devices: cachedDevices)
    }

    /// A Tab dragged onto a pane adds that Tab's focused session to the visible layout; the source Tab keeps it.
    private func dropTab(_ sourceID: UUID, onto target: SessionID?, edge: WorkspaceDropZone) async {
        guard let sourceSession = workspaceState.tabs.first(where: { $0.id == sourceID })?.activeSessionID,
              let key = sessionKey(for: sourceSession) else { return }
        await splitWorkspacePane(key, target: target, edge: edge, accepting: stageAccepts)
    }

    private func showToast(_ message: String, kind: ToastView.Kind) {
        ToastManager.shared.show(message, kind: kind, in: workspaceView)
    }

    private func devicesChanged(_ devices: [DeviceRecord]) async {
        let retainedHandles = Set(devices.map(\.credential))
        for removed in cachedDevices where !devices.contains(where: { $0.id == removed.id }) && !retainedHandles.contains(removed.credential) {
            try? await credentialVault.delete(removed.credential)
        }
        cachedDevices = devices
        // A deleted host keeps no link. The explicit development endpoint is not a saved host.
        for id in deviceLinks.keys where !devices.contains(where: { $0.id == id }) && id != Self.developmentEndpointID {
            await releaseDeviceLink(id)
        }
        updateSidebar(devices: devices)
    }

    private func addDevice(_ request: CorralAddDeviceRequest) async {
        guard !isAddingDevice else { return }
        isAddingDevice = true
        defer { isAddingDevice = false }
        do {
            guard let url = URL(string: request.url) else { throw EndpointSafetyError.invalidEndpoint }
            let endpoint = try ApprovedEndpoint(url: url, pairingHostID: request.pairingHostID)
            guard !request.token.isEmpty else { throw SessionLinkFailure.protocolViolation("device token is empty") }
            let alternates = request.candidates.compactMap { URL(string: $0).flatMap { try? ApprovedEndpoint(url: $0, pairingHostID: request.pairingHostID) } }
            // The user pairs a host, not an address: re-pairing one host_id updates its device.
            let existing = cachedDevices.first { device in
                if let hostID = endpoint.pairingHostID { return device.endpoint.pairingHostID == hostID }
                return device.endpoint == endpoint
            }
            let deviceID = existing?.id ?? DeviceID(UUID().uuidString)
            let handle = CredentialHandle(UUID().uuidString)
            try await credentialVault.store(request.token, for: handle)
            let device = DeviceRecord(id: deviceID, name: request.name, endpoint: endpoint, credential: handle, alternateEndpoints: alternates)
            do {
                try await deviceRepository.save(device)
            } catch {
                try? await credentialVault.delete(handle)
                throw error
            }
            if let oldHandle = existing?.credential, oldHandle != handle { try? await credentialVault.delete(oldHandle) }
            cachedDevices = try await deviceRepository.listDevices()
            addDeviceDialog?.dismiss()
            addDeviceDialog = nil
            activeDialog = nil
            await selectDevice(deviceID, redial: true)
        } catch {
            showToast("添加设备失败：\(error)", kind: .error)
        }
    }

    private static let developmentEndpointID = DeviceID("corral-native-development-endpoint")

    /// Selection changes made while hosts are still authenticating coalesce into the latest one;
    /// none is dropped, so a host clicked back on during another host's handshake still connects.
    private var desiredDeviceLinks: (ids: Set<DeviceID>, announceFailures: Bool)?
    private var deviceSelectionPump: Task<Void, Never>?

    /// `announceFailures` is for a selection the user just changed; opening the card only retries quietly.
    private func applyDeviceSelection(_ ids: Set<DeviceID>, announceFailures: Bool = true) {
        selectedDeviceIDs = ids
        hasDeviceSelectionFilter = true
        updateSidebar(devices: cachedDevices)
        requestDeviceLinks(ids, announceFailures: announceFailures)
    }

    private func requestDeviceLinks(_ ids: Set<DeviceID>, announceFailures: Bool) {
        desiredDeviceLinks = (ids, announceFailures || desiredDeviceLinks?.announceFailures == true)
        guard deviceSelectionPump == nil else { return }
        deviceSelectionPump = Task { @MainActor [weak self] in await self?.pumpDeviceSelection() }
    }

    private func pumpDeviceSelection() async {
        while let desired = desiredDeviceLinks {
            desiredDeviceLinks = nil
            await reconcileDeviceLinks(desired.ids, announceFailures: desired.announceFailures)
        }
        deviceSelectionPump = nil
    }

    /// Every selected saved host gets its own authenticated link, dialed concurrently; a deselected
    /// one is released. Hosts that are not saved (an explicit endpoint) are not the selection's to drop.
    private func reconcileDeviceLinks(_ ids: Set<DeviceID>, announceFailures: Bool) async {
        let saved = Set(cachedDevices.map(\.id))
        for id in Array(deviceLinks.keys) where saved.contains(id) && !ids.contains(id) {
            await releaseDeviceLink(id)
        }
        let pending = cachedDevices.map(\.id).filter { id in
            ids.contains(id) && deviceLinks[id].map { !$0.connected && $0.pendingConnects == 0 } != false
        }
        await withTaskGroup(of: Void.self) { group in
            for id in pending {
                group.addTask { await self.connectDevice(id, announceFailure: announceFailures) }
            }
        }
    }

    /// Adding, re-pairing or picking a discovered host joins it to the selection and focuses it;
    /// the other selected hosts stay connected.
    private func selectDevice(_ id: DeviceID, redial: Bool = false) async {
        if hasDeviceSelectionFilter { selectedDeviceIDs.insert(id) }
        primaryDeviceID = id
        await connectDevice(id, redial: redial, announceFailure: true, announceSuccess: true)
    }

    private func connectDevice(_ id: DeviceID, redial: Bool = false, announceFailure: Bool, announceSuccess: Bool = false) async {
        guard let device = cachedDevices.first(where: { $0.id == id }) else { return }
        func alreadyDialed() -> Bool { !redial && deviceLinks[id].map { $0.connected || $0.pendingConnects > 0 } == true }
        if alreadyDialed() { return }
        if Self.isLocalService(device.endpoint) {
            guard await assureLocalService(announce: announceFailure) else { return }
            // The wait can outlast a deselection, a deletion or another dial of this host; the newer intent wins.
            guard !alreadyDialed(), cachedDevices.contains(where: { $0.id == id }),
                  !hasDeviceSelectionFilter || selectedDeviceIDs.contains(id) else { return }
        }
        do {
            guard let token = try await credentialForDevice(device), !token.isEmpty else {
                throw SessionLinkFailure.protocolViolation("device credential is unavailable")
            }
            let configuration = ConnectionConfiguration(endpoint: device.endpoint, token: token, deviceID: device.id,
                                                        deviceName: device.name, routes: device.endpoints)
            try await connect(configuration: configuration)
            updateSidebar(devices: cachedDevices)
            if announceSuccess { showToast("已连接设备：\(device.name)", kind: .success) }
        } catch is CancellationError {
            // Deselected or redialed meanwhile; the newer intent owns the outcome.
        } catch {
            lastConnectionError = String(describing: error)
            updateSidebar(devices: cachedDevices)
            if announceFailure { showToast("连接设备失败：\(device.name)：\(error)", kind: .error) }
        }
    }

    /// Leaves the local daemon accepting before a dial to it. Nothing red is shown while it starts; only a
    /// budget that runs out produces one actionable line, never the raw connection-refused error.
    private func assureLocalService(announce: Bool) async -> Bool {
        guard let localServiceAssurance else { return true }
        // Adopting a live daemon is instant; only a real start lasts long enough to show this.
        let notice = announce ? Task { @MainActor [weak self] in
            try await Task.sleep(for: .seconds(1))
            self?.showToast("正在启动本机服务…", kind: .info)
        } : nil
        let outcome = await localServiceAssurance.ensure()
        notice?.cancel()
        guard case let .unavailable(message, detail) = outcome else { return true }
        lastConnectionError = "\(message) (\(detail))"
        if announce { showToast(message, kind: .warning) }
        return false
    }

    /// Only the local daemon's own loopback port can be started from here.
    private static func isLocalService(_ endpoint: ApprovedEndpoint) -> Bool {
        ApprovedEndpoint.route(forHost: endpoint.host) == .loopback && endpoint.port == LocalDaemonTokenDiscovery.endpoint.port
    }

    /// The host a startup dial goes to: the one selected host, else the first saved one.
    private func primaryDevice(in devices: [DeviceRecord]) -> DeviceRecord? {
        let selected = selectedDeviceIDs.count == 1 ? selectedDeviceIDs.first : nil
        return devices.first(where: { $0.id == selected }) ?? devices.first
    }

    /// The host whose link answers app-wide questions (launchers, route): the visible pane's host,
    /// else the host connected on purpose last, else any live host.
    private var focusedDeviceLink: DeviceLink? {
        if let id = activeSession?.deviceID, let device = deviceLinks[id], device.connected { return device }
        if let id = primaryDeviceID, let device = deviceLinks[id], device.connected { return device }
        return cachedDevices.lazy.compactMap { self.deviceLinks[$0.id] }.first(where: \.connected)
            ?? deviceLinks.values.first(where: \.connected)
    }

    /// A free link: a released host's, then the injected one, then a new one.
    private func acquireSlot() -> LinkSlot? {
        spareSlots.removeAll(where: \.dead)
        if !spareSlots.isEmpty { return spareSlots.removeFirst() }
        return makeSessionLink.map { LinkSlot(link: $0()) }
    }

    /// Drops a host's link and its sessions. A connect still in flight finishes the release itself.
    private func releaseDeviceLink(_ id: DeviceID) async {
        guard let device = deviceLinks.removeValue(forKey: id) else { return }
        device.released = true
        device.connected = false
        if primaryDeviceID == id { primaryDeviceID = nil }
        subscriptionSnapshotTimeouts.removeValue(forKey: id)?.cancel()
        pendingInput.removeAll { $0.session.deviceID == id }
        pendingScrollWheelInput.removeAll { $0.session.deviceID == id }
        pendingInputBytes = pendingInput.reduce(0) { $0 + $1.bytes.count } + pendingScrollWheelInput.reduce(0) { $0 + $1.bytes.count }
        for key in conversations.keys where key.deviceID == id { retireConversation(key) }
        let removed = Set(sessions.keys.filter { $0.deviceID == id })
        sessionOrder.removeAll { $0.deviceID == id }
        await discardSessionRuntimes(removed)
        sessionCount = sessionOrder.count
        subscribedSessionIDs = sessionOrder.compactMap { sessions[$0]?.subscribed == true ? $0.reference.rawValue : nil }
        await deviceSessionLifecycle.markDisconnected(id)
        if device.pendingConnects == 0 { await recycle(device.slot) }
        updateWorkspaceTitle(count: sessionCount)
        updateSidebar(devices: cachedDevices)
        updateTerminalStage()
        await writeTelemetry()
    }

    private func recycle(_ slot: LinkSlot) async {
        await slot.link.disconnect()
        if !slot.dead { spareSlots.append(slot) }
    }

    /// Each host's own live state and route, as its link reports it.
    private func publishReadyDevices() {
        guard let controller = devicesCardPanel?.contentViewController as? DevicesPopoverViewController else { return }
        let live = deviceLinks.values.filter(\.connected)
        controller.setReadyDevices(Set(live.map(\.deviceID)), activeRoutes: Dictionary(
            live.compactMap { device in device.activeRoute.map { (device.deviceID, $0) } }, uniquingKeysWith: { first, _ in first }))
    }

    private func presentDevicesPopover() {
        if let panel = devicesCardPanel {
            if panel.isVisible {
                panel.orderOut(nil)
                devicesCardPanel = nil
                return
            }
            if let lastDismissedAt = panel.lastDismissedAt,
               ProcessInfo.processInfo.systemUptime - lastDismissedAt < 0.3 {
                return
            }
        }
        let controller = DevicesPopoverViewController(repository: deviceRepository,
            selectedDeviceIDs: hasDeviceSelectionFilter ? selectedDeviceIDs : nil)
        controller.onDevicesChanged = { [weak self] devices in
            Task { @MainActor in await self?.devicesChanged(devices) }
        }
        controller.onSelectionChanged = { [weak self] ids in
            self?.applyDeviceSelection(ids)
        }
        controller.onAddDevice = { [weak self] in
            self?.devicesCardPanel?.orderOut(nil)
            self?.devicesCardPanel = nil
            self?.presentAddDeviceDialog()
        }
        controller.onPairMobile = { [weak self] in
            self?.devicesCardPanel?.orderOut(nil)
            self?.devicesCardPanel = nil
            self?.presentPairingDialog()
        }
        controller.onDiscoverHosts = { [weak self] in
            self?.devicesCardPanel?.orderOut(nil)
            self?.devicesCardPanel = nil
            self?.presentNearbyHostsDialog()
        }
        let panel = CorralAnchoredCardPanel(contentViewController: controller, anchoredTo: workspaceView.tabBar.devicesButton)
        devicesCardPanel = panel
        panel.makeKeyAndOrderFront(nil)
        Task { @MainActor in
            do {
                try await controller.reloadDevices()
                self.publishReadyDevices()
                // The card opens with every host checked unless a selection was made: that is a
                // selection too, and each checked host must be dialed, not just shown.
                self.applyDeviceSelection(controller.selectedDeviceIDs, announceFailures: false)
                panel.updateContentSizeAndPosition(anchoredTo: self.workspaceView.tabBar.devicesButton)
            } catch {
                self.showToast("设备列表读取失败：\(error)", kind: .error)
            }
        }
    }

    private func scheduleActionTimeout(_ requestID: UInt32, seconds: Double = 10) {
        actionTimeoutTasks[requestID]?.cancel()
        actionTimeoutTasks[requestID] = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(seconds))
            guard !Task.isCancelled else { return }
            await self?.actionRequestTimedOut(requestID)
        }
    }

    private func cancelActionTimeout(_ requestID: UInt32) {
        actionTimeoutTasks.removeValue(forKey: requestID)?.cancel()
    }

    private func actionRequestTimedOut(_ requestID: UInt32) async {
        actionTimeoutTasks.removeValue(forKey: requestID)
        if let pending = pendingCreateAgentRequests.removeValue(forKey: requestID) {
            let message = pending.result == nil ? "Agent 创建请求超时" : "Agent 已创建，但等待会话列表确认超时"
            lastConnectionError = message
            onAgentCreationFailed?(message)
        } else if let pending = pendingCloseSessionRequests.removeValue(forKey: requestID) {
            let message = "关闭请求超时，状态待核"
            lastConnectionError = message
            onAgentCloseFailed?(pending.session, message)
        }
        await writeTelemetry()
    }

    private func resolveCreatedAgents<S: Sequence>(in sessions: S) async where S.Element == SessionKey {
        let available = Set(sessions)
        for (requestID, pending) in Array(pendingCreateAgentRequests) {
            guard let reference = pending.result?.reference else { continue }
            let key = SessionKey(deviceID: pending.deviceID, reference: reference)
            guard available.contains(key), let descriptor = self.sessions[key]?.descriptor else { continue }
            pendingCreateAgentRequests.removeValue(forKey: requestID)
            cancelActionTimeout(requestID)
            do {
                let state = try await workspaceStore.smartOpenSession(descriptor, gesture: .doubleClick)
                await applyWorkspaceState(state)
                lastCreatedSessionKey = key
                onAgentCreated?(key)
            } catch {
                let message = "Agent 已出现在列表，但无法打开工作区：\(error)"
                lastConnectionError = message
                onAgentCreationFailed?(message)
            }
        }
    }

    private func markCloseRequestsRemoved(_ removed: Set<SessionKey>) async {
        for (requestID, var pending) in Array(pendingCloseSessionRequests) where removed.contains(pending.session) {
            pending.removedFromListing = true
            pendingCloseSessionRequests[requestID] = pending
            if pending.result?.ok == true { await finishCloseRequest(requestID) }
        }
    }

    private func finishCloseRequest(_ requestID: UInt32) async {
        guard let pending = pendingCloseSessionRequests.removeValue(forKey: requestID) else { return }
        cancelActionTimeout(requestID)
        do {
            let state = try await workspaceStore.removeClosedSession(workspaceSessionID(for: pending.session))
            await applyWorkspaceState(state)
        } catch {
            lastConnectionError = String(describing: error)
        }
        onAgentClosed?(pending.session)
    }

    private func workspaceSessionID(for key: SessionKey) -> SessionID {
        let deviceID = key.deviceID.rawValue
        return SessionID("\(deviceID.utf8.count):\(deviceID)\(key.reference.rawValue)")
    }

    /// `deviceID` is the host whose catalog just changed; only its first session may be auto-opened.
    private func reconcileWorkspaceListing(for deviceID: DeviceID) async {
        let descriptors = sessionOrder.compactMap { sessions[$0]?.descriptor }
        guard !descriptors.isEmpty else { return }
        do {
            var state = try await workspaceStore.reconcileListing(descriptors)
            let visibleKey = state.visibleSessionID.flatMap(sessionKey(for:))
            let visibleSessionIsLive = visibleKey.map { deviceLinks[$0.deviceID]?.connected == true } ?? false
            // A restored pane of another selected host waits for that host's own catalog.
            let visibleHost = visibleKey?.deviceID ?? state.visibleSessionID.flatMap { id in
                state.sessionBindings.first { $0.sessionID == id }?.identity.deviceID
            }
            let awaitsOtherHost = visibleKey == nil && visibleHost.map { $0 != deviceID && deviceLinks[$0] != nil } == true
            // A user-created empty Tab is waiting for a selection. Periodic catalog
            // updates must not fill it or jump to a previously opened first session.
            let shouldAutoOpen = !hasReconciledInitialListing || state.activeTab?.isImplicitBlank == true || state.visibleSessionID != nil
            hasReconciledInitialListing = true
            if shouldAutoOpen, !visibleSessionIsLive, !awaitsOtherHost,
               let firstSession = descriptors.first(where: { $0.key.deviceID == deviceID }) {
                state = try await workspaceStore.smartOpenSession(firstSession, gesture: .singleClick)
            }
            await applyWorkspaceState(state)
        } catch {
            lastConnectionError = String(describing: error)
        }
    }

    private func allocateRequestID() throws -> UInt32 {
        guard nextRequestID > 0 else { throw SessionLinkFailure.protocolViolation("request id exhausted") }
        let requestID = nextRequestID
        nextRequestID = requestID == UInt32.max ? 0 : requestID + 1
        return requestID
    }

    private func requestListing(on device: DeviceLink) async {
        guard let authenticated = device.connection, device.listingRequestedEpoch != authenticated.connectionEpoch else { return }
        let requestID: UInt32
        do { requestID = try allocateRequestID() }
        catch {
            lastConnectionError = String(describing: error)
            return
        }
        device.listingRequestedEpoch = authenticated.connectionEpoch
        device.listingSequence = 0
        do {
            let receipt = try await device.link.send(.list(requestID: requestID))
            guard receipt.socketWritten else { throw SessionLinkFailure.disconnected }
        } catch {
            device.listingRequestedEpoch = nil
            device.connected = false
            lastConnectionError = String(describing: error)
            updateSidebar(devices: cachedDevices)
        }
    }

    private func refreshMobileGrid(for key: SessionKey) async {
        guard var runtime = sessions[key], runtime.hasMobile, runtime.mobileGridRequestID == nil,
              let device = deviceLinks[key.deviceID] else { return }
        do {
            let requestID = try allocateRequestID()
            runtime.mobileGridRequestID = requestID
            sessions[key] = runtime
            let receipt = try await device.link.send(.list(requestID: requestID))
            guard receipt.socketWritten else { throw SessionLinkFailure.disconnected }
        } catch {
            sessions[key]?.mobileGridRequestID = nil
            lastConnectionError = String(describing: error)
        }
    }

    /// Dials one host on its own link. Other hosts' links are untouched.
    private func connect(configuration: ConnectionConfiguration) async throws {
        let id = configuration.deviceID
        let device: DeviceLink
        if let existing = deviceLinks[id] { device = existing }
        else {
            guard let slot = acquireSlot() else {
                throw SessionLinkFailure.transport("No free session link for another host")
            }
            device = DeviceLink(deviceID: id, slot: slot)
            deviceLinks[id] = device
        }
        resetPointerMotion()
        device.connectGeneration += 1
        let generation = device.connectGeneration
        device.pendingConnects += 1
        device.connected = false
        device.listingRequestedEpoch = nil
        device.listingSequence = 0
        let authenticated: AuthenticatedConnection
        do {
            authenticated = try await device.link.connect(
                toAnyOf: configuration.dialRoutes,
                deviceID: id,
                credential: CredentialHandle(configuration.token)
            )
        } catch {
            device.pendingConnects -= 1
            try await finishFailedConnect(device, generation: generation)
            throw error
        }
        device.pendingConnects -= 1
        // Deselected or redialed while authenticating: the newer intent owns this link.
        if device.released {
            if device.pendingConnects == 0 { await recycle(device.slot) }
            throw CancellationError()
        }
        guard generation == device.connectGeneration else { throw CancellationError() }
        device.connection = authenticated
        device.configuration = configuration
        device.activeRoute = await device.link.activeEndpoint() ?? configuration.dialRoutes.first
        Task { [weak self] in await self?.learnRoutes(for: configuration) }
        device.connected = true
        lastConnectionError = nil
        updateSidebar(devices: cachedDevices)
        await deviceSessionLifecycle.markConnected(id)
        if !device.slot.streamClaimed {
            let stream = try await device.link.eventStream()
            device.slot.streamClaimed = true
            let slot = device.slot
            slot.consumer = Task { [weak self] in await self?.consume(stream, on: slot) }
        }
        await requestListing(on: device)
        await writeTelemetry()
    }

    /// A failed dial leaves no half-open host behind; the newest attempt decides when several overlap.
    private func finishFailedConnect(_ device: DeviceLink, generation: Int) async throws {
        if device.released {
            if device.pendingConnects == 0 { await recycle(device.slot) }
            throw CancellationError()
        }
        guard generation == device.connectGeneration else { throw CancellationError() }
        device.connection = nil
        device.connected = false
        device.activeRoute = nil
        guard deviceLinks[device.deviceID] === device else { return }
        deviceLinks.removeValue(forKey: device.deviceID)
        device.released = true
        if device.pendingConnects == 0 { await recycle(device.slot) }
        await deviceSessionLifecycle.markDisconnected(device.deviceID)
        updateSidebar(devices: cachedDevices)
    }

    /// Learns routes the pairing QR could not carry (the daemon prints it before Tailscale is up): whoami on
    /// the live route lists the host's addresses, and identify must prove each one before it becomes a route.
    private func learnRoutes(for configuration: ConnectionConfiguration) async {
        guard let hostID = configuration.endpoint.pairingHostID,
              let live = deviceLinks[configuration.deviceID]?.activeRoute,
              let identity = try? await hostIdentityProbe.whoami(at: live), identity.hostID == hostID,
              let known = cachedDevices.first(where: { $0.id == configuration.deviceID }) else { return }
        var learned: [ApprovedEndpoint] = []
        for address in identity.addresses {
            guard let route = try? ApprovedEndpoint(scheme: live.scheme, host: address, port: Int(identity.port), pairingHostID: hostID),
                  route.route != .loopback, !known.endpoints.contains(route),
                  (try? await hostIdentityProbe.verify(route, hostID: hostID, token: configuration.token)) != nil else { continue }
            learned.append(route)
        }
        // Re-read the stored record: a re-pair or rename while identify ran must not be overwritten.
        guard !learned.isEmpty,
              let current = try? await deviceRepository.listDevices().first(where: { $0.id == configuration.deviceID }),
              current.credential == known.credential, current.endpoint.pairingHostID == hostID else { return }
        let updated = DeviceRecord(id: current.id, name: current.name, endpoint: current.endpoint, credential: current.credential,
                                   alternateEndpoints: current.alternateEndpoints + learned)
        do { try await deviceRepository.save(updated) } catch { return }
        cachedDevices = cachedDevices.map { $0.id == updated.id ? updated : $0 }
        guard let device = deviceLinks[updated.id], var active = device.configuration else { return }
        active.routes = updated.endpoints
        device.configuration = active
        await device.link.updateRoutes(updated.endpoints)
    }

    private func prepareLocalDevice(in devices: [DeviceRecord]) async throws -> (devices: [DeviceRecord], token: String?) {
        let existing = devices.first(where: { $0.id == LocalDaemonTokenDiscovery.deviceID })
        var token = await LocalDaemonTokenDiscovery.token(environment: environment, credentialVault: credentialVault)
        if token == nil, let existing {
            token = try? await credentialForDevice(existing)
        }
        let credential = token == nil ? (existing?.credential ?? LocalDaemonTokenDiscovery.credentialHandle) : LocalDaemonTokenDiscovery.credentialHandle
        // The daemon-owned file is already durable; caching it through Keychain
        // must not hold the first connection hostage to securityd.
        if let token, token != LocalDaemonTokenDiscovery.fileToken(environment: environment) {
            try await credentialVault.store(token, for: credential)
        }

        let device = DeviceRecord(
            id: LocalDaemonTokenDiscovery.deviceID,
            name: LocalDaemonTokenDiscovery.deviceName,
            endpoint: LocalDaemonTokenDiscovery.endpoint,
            credential: credential
        )
        if existing != device { try await deviceRepository.save(device) }
        return (devices.filter { $0.id != device.id } + [device], token)
    }

    private func connectionConfiguration(devices: [DeviceRecord], localToken: String? = nil) async throws -> ConnectionConfiguration? {
        let endpoint: ApprovedEndpoint
        let device: DeviceRecord?
        if let text = environment["CORRAL_NATIVE_ENDPOINT"], !text.isEmpty {
            guard let url = URL(string: text) else { throw EndpointSafetyError.invalidEndpoint }
            endpoint = try ApprovedEndpoint(url: url)
            device = devices.first { $0.endpoint == endpoint }
        } else {
            guard let stored = primaryDevice(in: devices) else { return nil }
            device = stored
            endpoint = stored.endpoint
        }
        if endpoint.pairingHostID != nil, let device {
            guard let token = LocalDaemonTokenDiscovery.valid(try await credentialVault.resolve(device.credential)) else { return nil }
            return ConnectionConfiguration(endpoint: endpoint, token: token, deviceID: device.id, deviceName: device.name,
                                           routes: device.endpoint == endpoint ? device.endpoints : [])
        }
        var token = LocalDaemonTokenDiscovery.valid(environment["CORRAL_NATIVE_TOKEN"])
            ?? LocalDaemonTokenDiscovery.valid(environment["AGENTMIRROR_TOKEN"])
            ?? LocalDaemonTokenDiscovery.valid(environment["CORRAL_TOKEN"])
            ?? LocalDaemonTokenDiscovery.valid(localToken)
        let isLocalDaemon = (endpoint.host == "127.0.0.1" || endpoint.host == "::1") && endpoint.port == LocalDaemonTokenDiscovery.endpoint.port
        if token == nil, isLocalDaemon {
            token = LocalDaemonTokenDiscovery.nonKeychainToken(environment: environment)
        }
        // A saved handle is only a fallback, not a prerequisite for a token we
        // already have. SecItemCopyMatching can block despite interactionNotAllowed.
        if token == nil, let device {
            token = LocalDaemonTokenDiscovery.valid(try await credentialVault.resolve(device.credential))
        }
        if token == nil, isLocalDaemon, device?.credential != LocalDaemonTokenDiscovery.credentialHandle {
            token = await LocalDaemonTokenDiscovery.token(environment: environment, credentialVault: credentialVault)
        }
        guard let token else { return nil }
        return ConnectionConfiguration(endpoint: endpoint, token: token,
            deviceID: device?.id ?? DeviceID("corral-native-development-endpoint"),
            deviceName: device?.name ?? "Development endpoint")
    }

    /// `corral-local-host` is the local daemon even when its saved endpoint is not port 9900.
    /// The production loopback port remains a second positive identification.
    private func prefersDaemonFileToken(deviceID: DeviceID?, endpoint: ApprovedEndpoint) -> Bool {
        if deviceID == LocalDaemonTokenDiscovery.deviceID { return true }
        let host = endpoint.host
        return (host == "127.0.0.1" || host == "::1") && endpoint.port == LocalDaemonTokenDiscovery.endpoint.port
    }

    /// The daemon file is the credential. When it exists, Keychain must not be consulted:
    /// an ad-hoc signature cannot retain Always Allow, and `interactionNotAllowed` does not
    /// suppress the classic ACL dialog. `CORRAL_NATIVE_TOKEN` is not used here because it may
    /// belong to a different explicit endpoint.
    private func credentialForDevice(_ device: DeviceRecord) async throws -> String? {
        if prefersDaemonFileToken(deviceID: device.id, endpoint: device.endpoint),
           let fileToken = LocalDaemonTokenDiscovery.fileToken(environment: environment) {
            return fileToken
        }
        return LocalDaemonTokenDiscovery.valid(try await credentialVault.resolve(device.credential))
    }

    /// One consumer per link. Each envelope is applied to the host the link currently serves; a
    /// released host's late events are dropped, never applied to the host that reuses the link.
    private func consume(_ stream: any SessionEventStream, on slot: LinkSlot) async {
        do {
            while !Task.isCancelled, let envelope = try await stream.next() {
                guard let device = deviceLinks[envelope.origin.deviceID], device.slot === slot else { continue }
                await receive(envelope, on: device)
            }
            // A finished stream is never handed to another host; its own host keeps its state.
            if !Task.isCancelled { slot.dead = true }
            return
        } catch {
            guard !Task.isCancelled else { return }
            slot.dead = true
            guard let device = deviceLinks.values.first(where: { $0.slot === slot }) else { return }
            await connectionLost(device, failure: error)
        }
    }

    /// The link's stream failed: that host is offline until it is selected again; others are untouched.
    private func connectionLost(_ device: DeviceLink, failure: Error) async {
        await device.link.disconnect()
        guard deviceLinks[device.deviceID] === device else { return }
        deviceLinks.removeValue(forKey: device.deviceID)
        device.released = true
        device.connection = nil
        device.connected = false
        device.activeRoute = nil
        subscriptionSnapshotTimeouts.removeValue(forKey: device.deviceID)?.cancel()
        for key in sessions.keys where key.deviceID == device.deviceID {
            sessions[key]?.subscribed = false
            sessions[key]?.subscriptionPending = false
            sessions[key]?.awaitingSnapshot = false
            sessions[key]?.presenceKnown = false
            applyGridOwnership(key)
        }
        subscribedSessionIDs = sessionOrder.compactMap { sessions[$0]?.subscribed == true ? $0.reference.rawValue : nil }
        pendingInput.removeAll { $0.session.deviceID == device.deviceID }
        pendingInputBytes = pendingInput.reduce(0) { $0 + $1.bytes.count } + pendingScrollWheelInput.reduce(0) { $0 + $1.bytes.count }
        resetPointerMotion()
        lastConnectionError = String(describing: failure)
        await deviceSessionLifecycle.markDisconnected(device.deviceID)
        updateSidebar(devices: cachedDevices)
        await writeTelemetry()
    }

    private func receive(_ envelope: SessionEventEnvelope, on device: DeviceLink) async {
        // A reconnect's auth_ack precedes its authenticatedReady; record what that epoch negotiated.
        if case let .control(.authAck(ok, reason, launchers, capabilities)) = envelope.event,
           device.connection.map({ envelope.origin.connectionEpoch >= $0.connectionEpoch }) ?? true {
            if ok { device.conversationCapabilities = (envelope.origin.connectionEpoch, Set(capabilities)) }
            device.launchers = ok ? launchers : []
            lastConnectionError = ok ? nil : reason
            await writeTelemetry()
            return
        }
        if case let .connectionChanged(state) = envelope.event,
           let current = device.connection,
           envelope.origin.linkInstanceID == current.linkInstanceID {
            switch state {
            case let .authenticatedReady(epoch):
                if epoch != current.connectionEpoch,
                   let updated = try? AuthenticatedConnection(
                    linkInstanceID: envelope.origin.linkInstanceID,
                    deviceID: envelope.origin.deviceID,
                    connectionEpoch: epoch
                   ) {
                    resetPointerMotion()
                    device.connection = updated
                    device.listingRequestedEpoch = nil
                    device.listingSequence = 0
                    rebindConversations(on: device)
                }
                device.connected = true
                device.activeRoute = await device.link.activeEndpoint() ?? device.activeRoute
                await deviceSessionLifecycle.markConnected(device.deviceID)
                await requestListing(on: device)
            case .disconnected, .failed:
                resetPointerMotion()
                device.connected = false
                conversations.filter { $0.key.deviceID == device.deviceID }.values.forEach { $0.connectionLost() }
                device.activeRoute = nil
                await deviceSessionLifecycle.markDisconnected(device.deviceID)
            case .transportOpen, .authenticating:
                if envelope.origin.connectionEpoch != current.connectionEpoch { device.connected = false }
            }
            updateSidebar(devices: cachedDevices)
            await writeTelemetry()
            return
        }
        guard let connection = device.connection, envelope.origin.belongs(to: connection) else { return }
        switch envelope.event {
        case .connectionChanged:
            break
        case let .failed(error):
            resetPointerMotion()
            device.connected = false
            conversations.filter { $0.key.deviceID == device.deviceID }.values.forEach { $0.connectionLost() }
            lastConnectionError = String(describing: error)
            await deviceSessionLifecycle.markDisconnected(device.deviceID)
            updateSidebar(devices: cachedDevices)
            await writeTelemetry()
        case let .control(control):
            switch control {
            case .authAck:
                break
            case let .listing(listing): await applyListing(listing, origin: envelope.origin)
            case let .listDelta(delta): await applyListDelta(delta, origin: envelope.origin)
            case let .createAgentResult(result):
                guard var pending = pendingCreateAgentRequests[result.requestID] else { return }
                lastCreateAgentResult = result
                guard result.ok, let reference = result.reference else {
                    pendingCreateAgentRequests.removeValue(forKey: result.requestID)
                    cancelActionTimeout(result.requestID)
                    let message = "create_agent failed: \(result.reason?.rawValue ?? "missing reference")"
                    lastConnectionError = message
                    onAgentCreationFailed?(message)
                    await writeTelemetry()
                    return
                }
                pending.result = result
                pendingCreateAgentRequests[result.requestID] = pending
                await resolveCreatedAgents(in: sessions.keys)
                await writeTelemetry()
                _ = reference
            case let .closeSessionResult(result):
                guard var pending = pendingCloseSessionRequests[result.requestID] else { return }
                lastCloseSessionResult = result
                guard result.ok else {
                    pendingCloseSessionRequests.removeValue(forKey: result.requestID)
                    cancelActionTimeout(result.requestID)
                    let message = "close_session failed: \(result.reason?.rawValue ?? "unknown")"
                    lastConnectionError = message
                    onAgentCloseFailed?(pending.session, message)
                    await writeTelemetry()
                    return
                }
                pending.result = result
                pendingCloseSessionRequests[result.requestID] = pending
                if pending.removedFromListing { await finishCloseRequest(result.requestID) }
                await writeTelemetry()
            case let .presenceUpdate(reference, hasMobile, mobileCount, desktopCount):
                let key = SessionKey(deviceID: envelope.origin.deviceID, reference: reference)
                if var runtime = sessions[key] {
                    let presenceWasKnown = runtime.presenceKnown
                    if hasMobile, !runtime.hasMobile {
                        // Catalog and presence travel independently. A changed catalog can arrive first;
                        // requiring an echo of our own request would pin the wrong grid forever.
                        let local = terminalRegistry.view(for: key).map { GridSize(rows: $0.terminal.rows, columns: $0.terminal.cols) }
                        let advanced = runtime.catalogBaselineGrid.map { $0 != runtime.descriptor.size } ?? false
                        runtime.remoteGrid = !presenceWasKnown || advanced ? runtime.descriptor.size : (local ?? runtime.descriptor.size)
                    }
                    if hasMobile, !runtime.hasMobile { runtime.requestedGrid = nil } // the PTY is no longer at our request
                    runtime.hasMobile = hasMobile
                    runtime.presenceKnown = true
                    runtime.mobileCount = mobileCount
                    runtime.desktopCount = desktopCount
                    sessions[key] = runtime
                    applyGridOwnership(key)
                    if hasMobile { await refreshMobileGrid(for: key) }
                    else if !presenceWasKnown, let grid = sessions[key]?.desiredGrid {
                        await resizeSessionIfNeeded(key, to: grid)
                    }
                }
                await writeTelemetry()
            case .error(.unsupportedType, let reason):
                // The rejection answers this host's own pending request, never another host's.
                let closes = pendingCloseSessionRequests.filter { $0.value.session.deviceID == device.deviceID }
                let creates = pendingCreateAgentRequests.filter { $0.value.deviceID == device.deviceID }
                if creates.isEmpty,
                   closes.count == 1,
                   let requestID = closes.keys.first {
                    let session = closes[requestID]!.session
                    pendingCloseSessionRequests.removeValue(forKey: requestID)
                    cancelActionTimeout(requestID)
                    lastConnectionError = reason ?? "远端不支持关闭 Agent"
                    onAgentRemoteCloseUnsupported?(session)
                } else if closes.isEmpty,
                          creates.count == 1,
                          let requestID = creates.keys.first {
                    pendingCreateAgentRequests.removeValue(forKey: requestID)
                    cancelActionTimeout(requestID)
                    let message = reason ?? "服务端不支持创建 Agent"
                    lastConnectionError = message
                    onAgentCreationFailed?(message)
                } else {
                    lastConnectionError = reason
                }
                await writeTelemetry()
            case let .error(_, reason):
                lastConnectionError = reason
                await writeTelemetry()
            case let .inputAck(sequence, ok, reason):
                lastInputAcknowledgement = (sequence, ok)
                acknowledgeInput(sequence, on: device)
                if !ok { lastConnectionError = "input_ack failed: \(reason?.rawValue ?? "unknown")" }
                await writeTelemetry()
            case .level2Frame, .level2Heartbeat, .overlayFrame, .paneModeChanged, .conversationIgnored:
                await writeTelemetry()
            case let .conversationReady(ready):
                conversationController(for: ready.reference, origin: envelope.origin)?.handleReady(ready)
            case let .conversationControlReady(reference, mode, running, stream, reset, truncated):
                conversationController(for: reference, origin: envelope.origin)?.handleControlReady(mode: mode, running: running, stream: stream,
                                                                                                    reset: reset, truncated: truncated)
            case let .conversationCreated(created):
                let result = CreateAgentResult(requestID: created.requestID, ok: created.ok, reference: created.reference, name: created.name,
                                               naming: created.ok ? .tmux : nil, reason: created.reason.flatMap(CreateAgentFailureReason.init(rawValue:)))
                guard var pending = pendingCreateAgentRequests[result.requestID] else { return }
                lastCreateAgentResult = result
                guard result.ok, result.reference != nil else {
                    pendingCreateAgentRequests.removeValue(forKey: result.requestID)
                    cancelActionTimeout(result.requestID)
                    let message = "原生 GUI 会话创建失败：\(created.reason ?? "missing reference")"
                    lastConnectionError = message
                    onAgentCreationFailed?(message)
                    await writeTelemetry()
                    return
                }
                pending.result = result
                pendingCreateAgentRequests[result.requestID] = pending
                await resolveCreatedAgents(in: sessions.keys)
                await writeTelemetry()
            case let .conversationUpdate(update):
                conversationController(for: update.reference, origin: envelope.origin)?.handleUpdate(update)
            case let .conversationEvent(event):
                conversationController(for: event.reference, origin: envelope.origin)?.handleEvent(event)
            case let .conversationResync(reference, viewID, _, reason):
                conversationController(for: reference, origin: envelope.origin)?.handleResync(viewID: viewID, reason: reason)
            case let .conversationClosed(reference, reason):
                conversationController(for: reference, origin: envelope.origin)?.handleClosed(reason)
            case let .conversationMalformed(reference, type):
                lastConnectionError = "Malformed \(type) frame; the structured view recovers locally."
                if let reference { conversationController(for: reference, origin: envelope.origin)?.handleMalformed() }
            }
        case let .frame(frame): await applyFrame(frame, origin: envelope.origin)
        }
    }

    private func discardSessionRuntimes(_ keys: Set<SessionKey>) async {
        for key in keys {
            if sessions[key]?.subscribed == true, let device = deviceLinks[key.deviceID], device.connected {
                do {
                    let receipt = try await device.link.send(.unsubscribe(reference: key.reference))
                    if !receipt.socketWritten { lastConnectionError = "unsubscribe was not written for \(key.reference.rawValue)" }
                } catch {
                    lastConnectionError = String(describing: error)
                }
            }
            sessions.removeValue(forKey: key)
            retireConversation(key)
            conversationDrafts.removeValue(forKey: key)
            _ = terminalRegistry.remove(key)
            let removedUIID = sessionUIIDs.removeValue(forKey: workspaceSessionID(for: key))
            if let removedUIID { uiSessionKeys.removeValue(forKey: removedUIID) }
            uiSessionKeys = uiSessionKeys.filter { $0.value != key }
            if activeSession == key { activeSession = nil }
        }
        updateTerminalStage()
    }

    /// A host's catalog replaces that host's sessions only; every other host's sessions stay.
    private func applyListing(_ listing: SessionListing, origin: SessionEventOrigin) async {
        guard listing.isValid, let device = deviceLinks[origin.deviceID] else { return }
        let refreshedKey = sessions.first { $0.key.deviceID == origin.deviceID && $0.value.mobileGridRequestID == listing.requestID }?.key
        if let refreshedKey { sessions[refreshedKey]?.mobileGridRequestID = nil }
        // An explicit scan can legitimately retain its sequence when the grid matches the old catalog.
        guard listing.sequence > device.listingSequence || (listing.sequence == device.listingSequence && refreshedKey != nil) else { return }
        device.listingSequence = listing.sequence
        var order: [SessionKey] = []
        for workspace in listing.workspaces {
            for record in workspace.sessions {
                let key = upsert(record, deviceID: origin.deviceID, origin: origin)
                if key == refreshedKey, var runtime = sessions[key], runtime.followsRemoteGrid {
                    runtime.remoteGrid = runtime.descriptor.size
                    sessions[key] = runtime
                    applyGridOwnership(key)
                }
                if !order.contains(key) { order.append(key) }
            }
        }
        let removedSessions = Set(sessions.keys.filter { $0.deviceID == origin.deviceID }).subtracting(order)
        await markCloseRequestsRemoved(removedSessions)
        await discardSessionRuntimes(removedSessions)
        replaceSessionOrder(of: origin.deviceID, with: order)
        sessionCount = sessionOrder.count
        await reconcileWorkspaceListing(for: origin.deviceID)
        await resolveCreatedAgents(in: order)
        subscribedSessionIDs = sessionOrder.compactMap { sessions[$0]?.subscribed == true ? $0.reference.rawValue : nil }
        updateWorkspaceTitle(count: sessionCount)
        scheduleSubscriptionUpdate()
        updateSidebar(devices: (try? await deviceRepository.listDevices()) ?? [])
        updateTerminalStage()
        await writeTelemetry()
    }

    private func applyListDelta(_ delta: SessionListDelta, origin: SessionEventOrigin) async {
        guard delta.isValid, let device = deviceLinks[origin.deviceID], delta.sequence > device.listingSequence else { return }
        device.listingSequence = delta.sequence
        let removed = Set(delta.removedReferences)
        let removedSessions = Set(removed.map { SessionKey(deviceID: origin.deviceID, reference: $0) })
        var order = sessionOrder.filter { $0.deviceID == origin.deviceID && !removed.contains($0.reference) }
        replaceSessionOrder(of: origin.deviceID, with: order)
        await markCloseRequestsRemoved(removedSessions)
        await discardSessionRuntimes(removedSessions)
        for record in delta.addedSessions + delta.changedSessions + delta.changedWorkspaces.flatMap(\.sessions) {
            let key = upsert(record, deviceID: origin.deviceID, origin: origin)
            if !order.contains(key) { order.append(key) }
        }
        replaceSessionOrder(of: origin.deviceID, with: order)
        sessionCount = sessionOrder.count
        await reconcileWorkspaceListing(for: origin.deviceID)
        await resolveCreatedAgents(in: sessionOrder)
        updateWorkspaceTitle(count: sessionCount)
        scheduleSubscriptionUpdate()
        updateSidebar(devices: (try? await deviceRepository.listDevices()) ?? [])
        updateTerminalStage()
        await writeTelemetry()
    }

    /// Hosts keep their saved order in the sidebar; within a host, its catalog order.
    private func replaceSessionOrder(of deviceID: DeviceID, with keys: [SessionKey]) {
        var rank: [DeviceID: Int] = [:]
        for (index, device) in cachedDevices.enumerated() where rank[device.id] == nil { rank[device.id] = index }
        var grouped = Dictionary(grouping: sessionOrder.filter { $0.deviceID != deviceID }, by: \.deviceID)
        grouped[deviceID] = keys
        sessionOrder = grouped.keys.sorted {
            (rank[$0] ?? .max, $0.rawValue) < (rank[$1] ?? .max, $1.rawValue)
        }.flatMap { grouped[$0] ?? [] }
    }

    private func upsert(_ record: WireSessionRecord, deviceID: DeviceID, origin: SessionEventOrigin) -> SessionKey {
        let key = SessionKey(deviceID: deviceID, reference: record.reference)
        let size = GridSize(rows: Int(record.rows), columns: Int(record.columns))
        let lifecycle: SessionLifecycleState = switch record.state {
        case .working, .idle, .blocked: .running
        case .done: .done
        case .unknown: .unknown
        }
        let descriptor = SessionDescriptor(
            id: workspaceSessionID(for: key), key: key, name: record.name,
            workingDirectory: record.workingDirectory, provider: record.provider, activity: record.activity,
            state: lifecycle, size: size,
            freshness: SessionFreshness(connectionEpoch: origin.connectionEpoch, receiveOrdinal: origin.receiveOrdinal)
        )
        if var runtime = sessions[key] {
            if runtime.descriptor.freshness?.connectionEpoch != origin.connectionEpoch {
                runtime.subscribed = false
                runtime.subscriptionPending = false
                runtime.awaitingSnapshot = false
                runtime.requestedGrid = nil
                runtime.presenceKnown = false
                if runtime.followsRemoteGrid { runtime.remoteGrid = descriptor.size }
                runtime.catalogBaselineGrid = nil
                runtime.mobileGridRequestID = nil
                runtime.lastAppliedReceiveOrdinal = origin.receiveOrdinal
            }
            if runtime.followsRemoteGrid, descriptor.size != runtime.descriptor.size { runtime.remoteGrid = descriptor.size }
            if descriptor.size == runtime.requestedGrid { runtime.catalogBaselineGrid = descriptor.size }
            runtime.descriptor = descriptor
            runtime.lastAppliedReceiveOrdinal = origin.receiveOrdinal
            runtime.conversationCapable = record.conversation
            sessions[key] = runtime
            // A phone that rotates or resizes reaches the desktop as a new catalog grid.
            applyGridOwnership(key)
        } else {
            sessions[key] = RuntimeSession(descriptor: descriptor, lastAppliedReceiveOrdinal: origin.receiveOrdinal, conversationCapable: record.conversation)
        }
        _ = uiSessionID(for: descriptor.id)
        return key
    }

    // MARK: Structured conversations

    /// GUI frames are used once this host's epoch auth_ack echoed `conversation_v1`, as the Android client does.
    private func conversationEnabled(on device: DeviceLink) -> Bool {
        negotiatedConversation(on: device)?.contains(ConversationCapability.conversation) == true
    }

    /// Windowed history is an optional extension; without it each pane projects its plain native stream.
    private func conversationWindowed(on device: DeviceLink) -> Bool {
        negotiatedConversation(on: device)?.contains(ConversationCapability.window) == true
    }

    private func negotiatedConversation(on device: DeviceLink) -> Set<String>? {
        guard let connection = device.connection, let negotiated = device.conversationCapabilities,
              negotiated.epoch == connection.connectionEpoch else { return nil }
        return negotiated.values
    }

    private func presentsConversation(_ key: SessionKey) -> Bool {
        conversations[key]?.presentsConversation == true
    }

    private func conversationController(for reference: SessionReference, origin: SessionEventOrigin) -> ConversationSessionController? {
        let key = SessionKey(deviceID: origin.deviceID, reference: reference)
        guard let controller = conversations[key], controller.connectionEpoch == origin.connectionEpoch else { return nil }
        return controller
    }

    /// Release the wire lane without retaining the closed AppKit controller across the write.
    private func retireConversation(_ key: SessionKey) {
        guard let controller = conversations.removeValue(forKey: key) else { return }
        controller.stop()
        guard let connection = deviceLinks[key.deviceID]?.connection,
              connection.connectionEpoch == controller.connectionEpoch else { return }
        Task { @MainActor [weak self] in
            guard let self, conversations[key] == nil, let device = deviceLinks[key.deviceID],
                  device.connected, device.connection == connection else { return }
            _ = try? await device.link.send(.conversationUnsubscribe(reference: key.reference))
        }
    }

    /// Retained managed-conversation panes get one windowed view each, up to eight per host
    /// connection: visible panes first, then Tab order.
    private func synchronizeConversations() {
        var desired: [SessionKey] = []
        var perHost: [DeviceID: Int] = [:]
        let retained = retainedSessionIDs
        let visible = visibleSessionKeys()
        for key in visible + sessionOrder.filter({ !visible.contains($0) }) {
            guard let device = deviceLinks[key.deviceID], conversationEnabled(on: device),
                  perHost[key.deviceID, default: 0] < Self.maximumConversationViews, !desired.contains(key), let runtime = sessions[key],
                  runtime.conversationCapable, retained.contains(runtime.descriptor.id) else { continue }
            desired.append(key)
            perHost[key.deviceID, default: 0] += 1
        }
        for key in conversations.keys where !desired.contains(key) { retireConversation(key) }
        for key in desired {
            guard let device = deviceLinks[key.deviceID], let connection = device.connection else { continue }
            if let controller = conversations[key] {
                controller.title = sessions[key]?.descriptor.name ?? controller.title
                continue
            }
            let controller = ConversationSessionController(key: key, connectionEpoch: connection.connectionEpoch, promptDefaults: promptDefaults)
            controller.windowed = conversationWindowed(on: device)
            controller.title = sessions[key]?.descriptor.name ?? key.reference.rawValue
            controller.provider = sessions[key]?.descriptor.provider
            controller.restoreDraft(conversationDrafts[key]?[""] ?? .init())
            controller.onLoadDraft = { [weak self] sid in self?.conversationDrafts[key]?[sid] }
            controller.onDraftChange = { [weak self] draft in
                guard let self else { return }
                let sid = draft.sessionID ?? ""
                if draft.sessionID != nil { self.conversationDrafts[key]?.removeValue(forKey: "") }
                self.conversationDrafts[key, default: [:]][sid] = draft.text.isEmpty && draft.attachments.isEmpty && !draft.deliveryUncertain ? nil : draft
                if self.conversationDrafts[key]?.isEmpty == true { self.conversationDrafts.removeValue(forKey: key) }
            }
            // Every call goes to this pane's own host, on the epoch the controller is bound to.
            controller.upload = { [weak self, weak controller] file in
                guard let self, let controller, let device = self.deviceLinks[key.deviceID], device.connected, controller.controlReady,
                      let token = device.configuration?.token else { throw ConversationUploadFailure("unavailable") }
                let epoch = controller.connectionEpoch, sid = controller.sessionID
                guard let route = await device.link.activeEndpoint(), self.deviceLinks[key.deviceID]?.connection?.connectionEpoch == epoch,
                      controller.sessionID == sid else { throw ConversationUploadFailure("stale_session") }
                return try await self.conversationUploadClient.upload(file: file, route: route, token: token)
            }
            controller.exportDownload = { [weak self, weak controller] sid in
                guard let self, let controller, let device = self.deviceLinks[key.deviceID], device.connected, controller.ready?.sessionID == sid,
                      let token = device.configuration?.token else { throw ConversationExportFailure("unavailable") }
                let epoch = controller.connectionEpoch
                guard let route = await device.link.activeEndpoint(), self.deviceLinks[key.deviceID]?.connection?.connectionEpoch == epoch,
                      controller.ready?.sessionID == sid else { throw ConversationExportFailure("stale_session") }
                return try await self.conversationExportClient.download(reference: key.reference, sessionID: sid, route: route, token: token)
            }
            controller.send = { [weak self, weak controller] command in
                guard let self, let controller, self.conversations[key] === controller, let device = self.deviceLinks[key.deviceID], device.connected,
                      device.connection?.connectionEpoch == controller.connectionEpoch else {
                    throw SessionLinkFailure.disconnected
                }
                let receipt = try await device.link.send(command)
                guard receipt.socketWritten else { throw SessionLinkFailure.disconnected }
            }
            controller.fetch = { [weak self, weak controller] request in
                guard let self, let controller, let device = self.deviceLinks[key.deviceID],
                      device.connection?.connectionEpoch == controller.connectionEpoch,
                      let route = await device.link.activeEndpoint(), let token = device.configuration?.token else {
                    throw ConversationHistoryFailure("network")
                }
                return try await self.conversationHistoryClient.fetch(request, route: route, token: token)
            }
            controller.onPresentationChange = { [weak self] in self?.scheduleSubscriptionUpdate() }
            let focus: () -> Void = { [weak self] in
                guard let self, let id = self.sessions[key]?.descriptor.id else { return }
                if self.workspaceState.visibleSessionID != id { Task { @MainActor in await self.focusWorkspacePane(id) } }
                else { self.focusVisibleTerminal() }
            }
            controller.pane.onFocus = focus
            controller.header.onFocus = focus
            controller.header.onSelectMode = { [weak self, weak controller] mode in
                // An unfinished input-method composition is never dropped or sent implicitly: finish it first.
                if let view = self?.terminalRegistry.view(for: key), view.hasMarkedText() {
                    controller?.showSwitchNotice("请先完成输入法组字，再切换模式", tone: .warning)
                    return
                }
                controller?.requestSwitch(to: mode)
            }
            controller.onConsentNeeded = { [weak self, weak controller] target in
                guard let self, let controller else { return }
                self.presentSwitchConsent(for: controller, target: target)
            }
            controller.hostWorking = { [weak self] in
                guard let self else { return false }
                return self.statusIndicator(for: self.sessions[key]?.descriptor) == .working
            }
            conversations[key] = controller
            controller.start()
        }
    }

    /// Busy work stops only after this explicit consent; cancelling writes nothing to the agent.
    private func presentSwitchConsent(for controller: ConversationSessionController, target: CorralViewportHeaderState.Mode) {
        let title = sessions[controller.key]?.descriptor.name ?? "Pi"
        // An RPC worker keeps running under the GUI; only a TUI worker has to be stopped and replaced.
        let viewOnly = target == .gui && controller.nativeMode == .rpc
        let message = target == .tui
            ? "切换到终端会先停止当前任务并清空排队输入，会话内容会保留并在 Pi 终端中继续。"
            : viewOnly ? "会话正在工作中。切换到原生 GUI 不会停止任务，输出将在 GUI 中继续显示。"
            : "Pi 终端中有任务可能仍在运行。切换到原生 GUI 会中断它，并恢复同一会话。"
        let dialog = CorralConfirmDialogViewController(title: "Pi 正在运行任务", subject: "「\(title)」", message: message,
                                                       confirmTitle: viewOnly ? "切换到 GUI" : "停止任务并切换", kind: viewOnly ? .primary : .danger)
        dialog.onConfirm = { [weak self, weak controller] in self?.activeDialog = nil; controller?.confirmSwitch() }
        dialog.onCancel = { [weak self, weak controller] in self?.activeDialog = nil; controller?.cancelSwitch() }
        activeDialog = dialog
        dialog.present(over: windowController.window)
    }

    private func rebindConversations(on device: DeviceLink) {
        guard let connection = device.connection else { return }
        let hosted = conversations.filter { $0.key.deviceID == device.deviceID }
        guard conversationEnabled(on: device) else {
            for key in hosted.keys { retireConversation(key) }
            return
        }
        let windowed = conversationWindowed(on: device)
        for controller in hosted.values { controller.windowed = windowed; controller.rebind(to: connection.connectionEpoch) }
    }

    private func scheduleSubscriptionUpdate() {
        // UI identity and focus never wait for the WebSocket writer. Removed
        // previews leave a release intent even if their subscribe is still in flight.
        let retained = retainedSessionIDs
        synchronizeConversations()
        for (key, view) in terminalRegistry.allViews {
            // A pane presented as a structured conversation owns no terminal view, subscription, grid or input.
            guard let runtime = sessions[key],
                  !retained.contains(runtime.descriptor.id) || presentsConversation(key),
                  terminalRegistry.view(for: key) === view else { continue }
            if runtime.subscribed || runtime.subscriptionPending { pendingUnsubscriptions.insert(key) }
            terminalRegistry.remove(key)
        }
        for key in visibleSessionKeys() where !presentsConversation(key) { _ = ensureTerminalView(for: key) }
        updateTerminalStage()
        focusVisibleTerminal()
        subscriptionUpdateRequested = true
        guard subscriptionTask == nil else { return }
        subscriptionTask = Task { @MainActor [weak self] in
            guard let self else { return }
            while self.subscriptionUpdateRequested, !Task.isCancelled {
                self.subscriptionUpdateRequested = false
                await self.subscribeVisibleSessions()
            }
            self.subscriptionTask = nil
        }
    }

    private func subscribeVisibleSessions() async {
        // A socket write is not a completed server subscription. There is only
        // one initial snapshot in flight per host; intervening preview clicks replace the
        // desired workspace instead of queuing obsolete server reflows. Each host's
        // subscriptions go over that host's own link.
        var waitingHosts = Set(sessions.filter { $0.value.awaitingSnapshot }.map(\.key.deviceID))
        // One reconciler owns all subscribe/unsubscribe ordering. The workspace
        // can advance while it is suspended; each pass reads the latest ownership.
        for key in sessionOrder where !waitingHosts.contains(key.deviceID) {
            guard let device = deviceLinks[key.deviceID], let cleanupConnection = device.connection,
                  let runtime = sessions[key],
                  pendingUnsubscriptions.contains(key) || !retainedSessionIDs.contains(runtime.descriptor.id) else { continue }
            pendingUnsubscriptions.remove(key)
            sessions[key]?.subscribed = false
            sessions[key]?.subscriptionPending = false
            sessions[key]?.requestedGrid = nil
            sessions[key]?.presenceKnown = false
            sessions[key]?.mobileGridRequestID = nil
            if runtime.subscribed || runtime.subscriptionPending {
                do {
                    let receipt = try await device.link.send(.unsubscribe(reference: key.reference))
                    if !receipt.socketWritten { lastConnectionError = "unsubscribe was not written for \(key.reference.rawValue)" }
                } catch { lastConnectionError = String(describing: error) }
            }
            guard deviceLinks[key.deviceID]?.connection == cleanupConnection else { return }
        }
        let visible = visibleSessionKeys()
        let retained = retainedSessionIDs
        let candidates = visible + sessionOrder.filter { key in
            !visible.contains(key) && sessions[key].map { retained.contains($0.descriptor.id) } == true && terminalRegistry.view(for: key) != nil
        }
        for key in candidates where !waitingHosts.contains(key.deviceID) {
            guard let device = deviceLinks[key.deviceID], let connection = device.connection,
                  let runtime = sessions[key], !runtime.subscribed, !runtime.subscriptionPending,
                  let subscribingView = terminalRegistry.view(for: key) else { continue }
            do {
                // Accept an immediate server SNAPSHOT while the WebSocket send receipt is still in flight.
                sessions[key]?.subscriptionPending = true
                sessions[key]?.awaitingSnapshot = true
                // Unknown presence is not permission to reshape a phone's PTY.
                // A reconnect's catalog is newer than the desktop's cached desired grid.
                let initialGrid = runtime.followsRemoteGrid ? (runtime.remoteGrid ?? runtime.descriptor.size) : runtime.descriptor.size
                sessions[key]?.presenceKnown = false
                sessions[key]?.catalogBaselineGrid = runtime.descriptor.size
                startSubscriptionSnapshotTimeout(for: key, connection: connection)
                let receipt = try await device.link.send(.subscribe(reference: key.reference, size: initialGrid))
                guard deviceLinks[key.deviceID]?.connection == connection,
                      sessions[key]?.descriptor.freshness?.connectionEpoch == connection.connectionEpoch else { continue }
                sessions[key]?.subscriptionPending = false
                sessions[key]?.subscribed = receipt.socketWritten
                if receipt.socketWritten, sessions[key]?.followsRemoteGrid == false {
                    sessions[key]?.requestedGrid = initialGrid
                    if sessions[key]?.descriptor.size == initialGrid { sessions[key]?.catalogBaselineGrid = initialGrid }
                }
                if terminalRegistry.view(for: key) !== subscribingView {
                    if receipt.socketWritten { pendingUnsubscriptions.insert(key) }
                    subscriptionUpdateRequested = true
                    break
                }
                scheduleInputDrain()
                guard receipt.socketWritten else { continue }
                if !noResizeMode, let grid = sessions[key]?.desiredGrid { await resizeSessionIfNeeded(key, to: grid) }
                if sessions[key]?.awaitingSnapshot == true { waitingHosts.insert(key.deviceID) }
            } catch {
                guard deviceLinks[key.deviceID]?.connection == connection else { continue }
                sessions[key]?.subscriptionPending = false
                sessions[key]?.awaitingSnapshot = false
                subscriptionSnapshotTimeouts.removeValue(forKey: key.deviceID)?.cancel()
                scheduleInputDrain()
                lastConnectionError = String(describing: error)
            }
        }
        if activeSession == nil {
            activeSession = visibleSessionKeys().first(where: { sessions[$0]?.subscribed == true })
        }
        subscribedSessionIDs = sessionOrder.compactMap { key in sessions[key]?.subscribed == true ? key.reference.rawValue : nil }
        updateTerminalStage()
    }

    private func startSubscriptionSnapshotTimeout(for key: SessionKey, connection: AuthenticatedConnection) {
        subscriptionSnapshotTimeouts[key.deviceID]?.cancel()
        subscriptionSnapshotTimeouts[key.deviceID] = Task { @MainActor [weak self] in
            do { try await Task.sleep(for: .seconds(5)) } catch { return }
            guard let self, self.deviceLinks[key.deviceID]?.connection == connection,
                  self.sessions[key]?.awaitingSnapshot == true else { return }
            self.sessions[key]?.awaitingSnapshot = false
            self.pendingUnsubscriptions.insert(key)
            self.lastConnectionError = "Timed out waiting for the session snapshot."
            self.scheduleSubscriptionUpdate()
        }
    }

    private func applyFrame(_ frame: BinaryFrame, origin: SessionEventOrigin) async {
        let reference: SessionReference
        switch frame {
        case let .snapshot(ref, _), let .delta(ref, _), let .scrollback(ref, _, _): reference = ref
        }
        let key = SessionKey(deviceID: origin.deviceID, reference: reference)
        guard var runtime = sessions[key], runtime.subscribed || runtime.subscriptionPending,
              runtime.descriptor.freshness?.connectionEpoch == origin.connectionEpoch,
              runtime.lastAppliedReceiveOrdinal < origin.receiveOrdinal else { return }
        if case .snapshot = frame, runtime.awaitingSnapshot {
            runtime.awaitingSnapshot = false
            subscriptionSnapshotTimeouts.removeValue(forKey: origin.deviceID)?.cancel()
            subscriptionUpdateRequested = true
        }
        runtime.lastAppliedReceiveOrdinal = origin.receiveOrdinal
        sessions[key] = runtime
        if subscriptionUpdateRequested { scheduleSubscriptionUpdate() }
        guard let view = terminalRegistry.view(for: key) else { return }
        switch frame {
        case let .snapshot(_, bytes): view.replaceSnapshot(bytes)
        case let .delta(_, bytes): view.feedRemoteANSI(Array(bytes)[...])
        case .scrollback: return
        }
        await writeTelemetry()
    }

    private func visibleSessionKeys() -> [SessionKey] {
        guard let root = workspaceState.visibleRoot else { return [] }
        return root.leafIDs.compactMap(sessionKey(for:)).prefix(maximumVisiblePanes).map { $0 }
    }

    private var retainedSessionIDs: Set<SessionID> {
        Set(workspaceState.tabs.flatMap(\.sessionIDs) + (workspaceState.previewUID.map { [$0] } ?? []))
    }

    /// While a phone shares the session the PTY grid is not the desktop's: keep the remote grid
    /// locally and never send a resize for it.
    private func applyGridOwnership(_ key: SessionKey) {
        guard let runtime = sessions[key], let view = terminalRegistry.view(for: key) else { return }
        let pinned = runtime.followsRemoteGrid && !noResizeMode ? runtime.remoteGrid ?? runtime.descriptor.size : nil
        guard view.pinnedGrid != pinned else { return }
        let needsSnapshot = pinned.map { $0 != GridSize(rows: view.terminal.rows, columns: view.terminal.cols) } == true && runtime.subscribed
        view.pinnedGrid = pinned
        terminalStageView.needsLayout = true
        if needsSnapshot {
            // New-grid ANSI may have arrived before the catalog and been decoded on the old grid.
            // Reuse the subscription reconciler to replace it with a snapshot at the phone's size.
            sessions[key]?.subscribed = false
            scheduleSubscriptionUpdate()
        }
    }

    private func resizeSessionIfNeeded(_ key: SessionKey, to grid: GridSize, force: Bool = false, relayout: Bool = false) async {
        guard !noResizeMode, layoutPreview == nil,
              let device = deviceLinks[key.deviceID], let connection = device.connection,
              var runtime = sessions[key], runtime.subscribed, runtime.presenceKnown, !runtime.followsRemoteGrid,
              (force || runtime.requestedGrid != grid),
              terminalStageView.visibleSessionIDs.contains(runtime.descriptor.id) else { return }
        let previous = runtime.requestedGrid
        runtime.requestedGrid = grid
        runtime.desiredGrid = grid
        runtime.catalogBaselineGrid = runtime.descriptor.size
        sessions[key] = runtime
        do {
            if relayout {
                // A same-size resize never reaches the program: the server skips it and the kernel raises SIGWINCH
                // only on a real change. Step one column away first so the PTY settles on `grid` with a fresh layout.
                let nudge = GridSize(rows: grid.rows, columns: grid.columns > 2 ? grid.columns - 1 : grid.columns + 1)
                _ = try await device.link.send(.resize(reference: key.reference, size: nudge))
            }
            guard deviceLinks[key.deviceID]?.connection == connection, sessions[key]?.presenceKnown == true,
                  sessions[key]?.followsRemoteGrid == false else { return }
            let receipt = try await device.link.send(.resize(reference: key.reference, size: grid))
            guard deviceLinks[key.deviceID]?.connection == connection else { return }
            guard receipt.socketWritten else {
                if sessions[key]?.requestedGrid == grid { sessions[key]?.requestedGrid = previous }
                return
            }
        } catch {
            guard deviceLinks[key.deviceID]?.connection == connection else { return }
            if sessions[key]?.requestedGrid == grid { sessions[key]?.requestedGrid = previous }
            lastConnectionError = String(describing: error)
        }
    }

    public func sizeChanged(source: TerminalView, newCols: Int, newRows: Int) {
        guard let key = terminalRegistry.key(for: source) else { return }
        let force = forcedResizeSessionKeys.remove(key) != nil
        let relayout = relayoutSessionKeys.remove(key) != nil
        guard !noResizeMode,
              newCols > 0, newRows > 0,
              newCols <= Int(UInt16.max), newRows <= Int(UInt16.max),
              newRows <= 1_000_000 / newCols,
              var runtime = sessions[key], !runtime.followsRemoteGrid else { return }
        let grid = GridSize(rows: newRows, columns: newCols)
        runtime.desiredGrid = grid
        sessions[key] = runtime
        guard runtime.subscribed, layoutPreview == nil else { return }
        Task { @MainActor [weak self] in await self?.resizeSessionIfNeeded(key, to: grid, force: force, relayout: relayout) }
    }

    private func scrollRemoteHistory(source: TerminalView, lines: Int) {
        guard !noResizeMode, lines != 0,
              let key = terminalRegistry.key(for: source),
              let device = deviceLinks[key.deviceID], let connection = device.connection, device.connected,
              let runtime = sessions[key],
              runtime.descriptor.freshness?.connectionEpoch == connection.connectionEpoch,
              terminalStageView.visibleSessionIDs.contains(runtime.descriptor.id), !source.isHidden else { return }
        lastPointerMotion = nil
        releasePendingPointerMotion()
        flushPendingScrollWheelInput()
        guard pendingInput.count < 1024 else {
            lastConnectionError = "Terminal input queue is full."
            showToast("终端输入队列已满，请等待连接恢复后重试", kind: .error)
            return
        }
        pendingInput.append(PendingInput(session: key, connection: connection, bytes: Data(),
                                         isScrollWheel: false, remoteScrollDelta: Int32(clamping: -lines)))
        scheduleInputDrain()
    }

    public func send(source: TerminalView, data: ArraySlice<UInt8>) {
        let isScrollWheelEvent = Self.isPointerScrollEvent(for: source) || Self.isMouseWheelReport(data)
        guard !noResizeMode, !data.isEmpty,
              let key = terminalRegistry.key(for: source),
              let device = deviceLinks[key.deviceID], let connection = device.connection, device.connected,
              let runtime = sessions[key],
              runtime.descriptor.freshness?.connectionEpoch == connection.connectionEpoch,
              terminalStageView.visibleSessionIDs.contains(runtime.descriptor.id), !source.isHidden,
              isScrollWheelEvent || source.window?.firstResponder === source else { return }
        let bytes = Data(data)
        guard pendingInputBytes + bytes.count <= ProtocolV1.maximumInputBytes else {
            lastConnectionError = "Terminal input queue is full."
            showToast("终端输入队列已满，请等待连接恢复后重试", kind: .error)
            return
        }
        if (source as? CorralNativeTerminalView)?.isSendingEngineReport == true,
           Self.isPointerMotionReport(data) {
            pointerMotionStatistics.produced += 1
            if let last = lastPointerMotion, last.session == key, last.bytes == bytes {
                pointerMotionStatistics.duplicates += 1
                return
            }
            lastPointerMotion = (key, bytes)
            if let held = pendingPointerMotion {
                if held.session == key, held.connection == connection { pointerMotionStatistics.superseded += 1 }
                else { releasePendingPointerMotion() }
            }
            pendingPointerMotion = PendingInput(session: key, connection: connection, bytes: bytes,
                                                isScrollWheel: false, isPointerMotion: true)
            pumpPointerMotion()
            return
        }
        // Presses, releases, wheel and keys are ordering barriers: the newest position goes first.
        lastPointerMotion = nil
        releasePendingPointerMotion()
        if Self.isScrollWheelInput(data) {
            let canMerge = pendingScrollWheelInput.last.map {
                $0.session == key && $0.connection == connection && $0.bytes.count + bytes.count <= 32 * 1024
            } ?? false
            guard canMerge || pendingInput.count + pendingScrollWheelInput.count < 1024 else {
                lastConnectionError = "Terminal input queue is full."
                showToast("终端输入队列已满，请等待连接恢复后重试", kind: .error)
                return
            }
            if canMerge { pendingScrollWheelInput[pendingScrollWheelInput.count - 1].bytes.append(bytes) }
            else { pendingScrollWheelInput.append(BufferedScrollWheelInput(session: key, connection: connection, bytes: bytes)) }
            pendingInputBytes += bytes.count
            scheduleScrollWheelInputFlush()
            return
        }
        flushPendingScrollWheelInput()
        let chunkSize = 32 * 1024
        let chunkCount = (bytes.count + chunkSize - 1) / chunkSize
        guard pendingInput.count + chunkCount <= 1024 else {
            lastConnectionError = "Terminal input queue is full."
            showToast("终端输入队列已满，请等待连接恢复后重试", kind: .error)
            return
        }
        // 32 KiB stays inside the v1 JSON envelope after Base64 encoding. A single
        // drain preserves key/paste order, including keys entered before subscribe returns.
        for offset in stride(from: 0, to: bytes.count, by: chunkSize) {
            let chunk = bytes.subdata(in: offset..<min(bytes.count, offset + chunkSize))
            pendingInput.append(PendingInput(session: key, connection: connection, bytes: chunk, isScrollWheel: false))
        }
        pendingInputBytes += bytes.count
        scheduleInputDrain()
    }

    private func releasePendingPointerMotion() {
        guard let motion = pendingPointerMotion else { return }
        pendingPointerMotion = nil
        // A motion still waiting behind a slow socket/key barrier has not reached
        // the server: replace it too, rather than retaining an obsolete position.
        if let last = pendingInput.last, last.isPointerMotion,
           last.session == motion.session, last.connection == motion.connection {
            pendingInput.removeLast()
            pendingInputBytes -= last.bytes.count
            pointerMotionStatistics.superseded += 1
        }
        pendingInput.append(motion)
        pendingInputBytes += motion.bytes.count
        scheduleInputDrain()
    }

    private func pumpPointerMotion() {
        guard pointerMotionGate == nil, pendingPointerMotion != nil else { return }
        pointerMotionGate = .queued
        pointerMotionGateGeneration += 1
        releasePendingPointerMotion()
        // An elapsed timer is not proof of consumption. Reopening every 250ms
        // recreates backlog on a slow Core. Required v1 input_ack opens this gate;
        // key/button barriers still flush the last position without waiting.
    }

    private func resetPointerMotion() {
        pendingPointerMotion = nil
        lastPointerMotion = nil
        pointerMotionGate = nil
        pointerMotionGateGeneration += 1
        for device in deviceLinks.values { device.highestAcknowledgedInputSequence = 0 }
    }

    private func acknowledgeInput(_ sequence: UInt32, on device: DeviceLink) {
        device.highestAcknowledgedInputSequence = max(device.highestAcknowledgedInputSequence, sequence)
        guard case let .sent(motionHost, motionSequence, sentAt) = pointerMotionGate,
              motionHost == device.deviceID, sequence >= motionSequence else { return }
        let elapsed = ContinuousClock.now - sentAt
        let milliseconds = Double(elapsed.components.seconds) * 1000 + Double(elapsed.components.attoseconds) / 1e15
        pointerMotionStatistics.maximumAckMilliseconds = max(pointerMotionStatistics.maximumAckMilliseconds, milliseconds)
        pointerMotionGate = nil
        pumpPointerMotion()
    }

    private static func isPointerScrollEvent(for source: TerminalView) -> Bool {
        guard let event = NSApp.currentEvent, event.type == .scrollWheel,
              let window = source.window, event.window === window,
              let contentView = window.contentView else { return false }
        let location = contentView.convert(event.locationInWindow, from: nil)
        var hit = contentView.hitTest(location)
        while let view = hit {
            if view === source { return true }
            hit = view.superview
        }
        return false
    }

    private static func isMouseWheelReport(_ data: ArraySlice<UInt8>) -> Bool {
        let bytes = Array(data)
        if bytes.count >= 4, bytes[0] == 0x1b, bytes[1] == 0x5b, bytes[2] == 0x4d {
            return (96...124).contains(Int(bytes[3]))
        }
        guard bytes.count >= 5, bytes[0] == 0x1b, bytes[1] == 0x5b, bytes[2] == 0x3c else { return false }
        var end = 3
        while end < bytes.count, (0x30...0x39).contains(bytes[end]) { end += 1 }
        guard end > 3, end < bytes.count, bytes[end] == 0x3b,
              let button = Int(String(decoding: bytes[3..<end], as: UTF8.self)) else { return false }
        return (button & 0x40) != 0
    }

    /// A pointer position report with the motion bit (SGR, urxvt or X10); never a press, release or wheel.
    private static func isPointerMotionReport(_ data: ArraySlice<UInt8>) -> Bool {
        let bytes = Array(data)
        guard bytes.count >= 6, bytes[0] == 0x1b, bytes[1] == 0x5b else { return false }
        if bytes[2] == 0x4d { return bytes.count == 6 && (64...95).contains(Int(bytes[3])) }
        let sgr = bytes[2] == 0x3c
        guard bytes[bytes.count - 1] == 0x4d else { return false }
        let fields = bytes[(sgr ? 3 : 2)..<(bytes.count - 1)].split(separator: 0x3b, omittingEmptySubsequences: false)
        guard fields.count == 3, fields.allSatisfy({ !$0.isEmpty && $0.allSatisfy { (0x30...0x39).contains($0) } }),
              let code = Int(String(decoding: fields[0], as: UTF8.self)) else { return false }
        let button = sgr ? code : code - 32
        return button & 32 != 0 && button & 64 == 0
    }

    private static func isScrollWheelInput(_ data: ArraySlice<UInt8>) -> Bool {
        let bytes = Array(data)
        if bytes == [0x1b, 0x5b, 0x41] || bytes == [0x1b, 0x5b, 0x42]
            || bytes == [0x1b, 0x4f, 0x41] || bytes == [0x1b, 0x4f, 0x42] {
            return true
        }
        guard bytes.count >= 4, bytes[0] == 0x1b, bytes[1] == 0x5b else { return false }
        if bytes[2] == 0x4d { return (96...124).contains(Int(bytes[3])) }
        let digitsStart = bytes[2] == 0x3c ? 3 : 2
        var separator = digitsStart
        while separator < bytes.count, (0x30...0x39).contains(bytes[separator]) { separator += 1 }
        guard separator > digitsStart, separator < bytes.count, bytes[separator] == 0x3b,
              let button = Int(String(decoding: bytes[digitsStart..<separator], as: UTF8.self)) else { return false }
        return bytes[2] == 0x3c ? (button & 0x40) != 0 : (96...124).contains(button)
    }

    private func scheduleScrollWheelInputFlush() {
        guard scrollWheelFlushTask == nil else { return }
        scrollWheelFlushTask = Task { @MainActor [weak self] in
            do { try await Task.sleep(nanoseconds: 16_000_000) }
            catch { return }
            guard let self, !Task.isCancelled else { return }
            self.flushPendingScrollWheelInput()
        }
    }

    private func flushPendingScrollWheelInput() {
        guard !pendingScrollWheelInput.isEmpty else { return }
        scrollWheelFlushTask?.cancel()
        scrollWheelFlushTask = nil
        pendingInput.append(contentsOf: pendingScrollWheelInput.map {
            PendingInput(session: $0.session, connection: $0.connection, bytes: $0.bytes, isScrollWheel: true)
        })
        pendingScrollWheelInput.removeAll(keepingCapacity: true)
        scheduleInputDrain()
    }

    private func scheduleInputDrain() {
        guard !drainingInput, !pendingInput.isEmpty else { return }
        drainingInput = true
        Task { @MainActor [weak self] in await self?.drainInput() }
    }

    private func drainInput() async {
        defer { drainingInput = false }
        while let input = pendingInput.first {
            // Each input goes to its own host's link, in the order it was typed.
            let device = deviceLinks[input.session.deviceID]
            let current = device?.connection == input.connection
            if current, device?.connected == true,
               let runtime = sessions[input.session], retainedSessionIDs.contains(runtime.descriptor.id),
               !runtime.subscribed || runtime.subscriptionPending { return }
            pointerMotionStatistics.maximumQueuedInputs = max(pointerMotionStatistics.maximumQueuedInputs, pendingInput.count)
            pendingInput.removeFirst()
            pendingInputBytes -= input.bytes.count
            guard current, let device, sessions[input.session]?.subscribed == true else {
                if input.isPointerMotion {
                    if current, case .queued = pointerMotionGate {
                        pointerMotionGate = nil
                        pumpPointerMotion()
                    }
                    continue
                }
                lastConnectionError = "Input cancelled because the session connection changed."
                showToast("会话连接已变化，待发送输入已取消", kind: .warning)
                continue
            }
            if let delta = input.remoteScrollDelta {
                do { _ = try await device.link.send(.scrollWheel(reference: input.session.reference, delta: delta)) }
                catch {
                    lastConnectionError = String(describing: error)
                    showToast("终端历史滚动失败：\(error)", kind: .error)
                }
            } else if input.isScrollWheel {
                var wheelBytes = input.bytes
                var wheelReportCount = 1
                while let next = pendingInput.first, next.isScrollWheel,
                      next.connection == input.connection, next.session == input.session,
                      wheelReportCount < 64, wheelBytes.count + next.bytes.count <= 32 * 1024 {
                    pendingInput.removeFirst()
                    pendingInputBytes -= next.bytes.count
                    wheelBytes.append(next.bytes)
                    wheelReportCount += 1
                }
                do { _ = try await device.inputRouter.routeBytes(wheelBytes, to: input.session) }
                catch {
                    lastConnectionError = String(describing: error)
                    showToast("终端输入发送失败：\(error)", kind: .error)
                }
            } else if input.isPointerMotion {
                let generation = pointerMotionGateGeneration
                let sentAt = ContinuousClock.now
                do {
                    let sequence = try await device.inputRouter.routeBytes(input.bytes, to: input.session)
                    pointerMotionStatistics.sent += 1
                    if device.connection == input.connection, generation == pointerMotionGateGeneration,
                       case .queued = pointerMotionGate {
                        // The ack can overtake this resumption; then the gate is already clear.
                        if device.highestAcknowledgedInputSequence >= sequence { pointerMotionGate = nil; pumpPointerMotion() }
                        else { pointerMotionGate = .sent(device.deviceID, sequence, sentAt) }
                    }
                } catch {
                    if device.connection == input.connection, generation == pointerMotionGateGeneration {
                        resetPointerMotion()
                        lastConnectionError = String(describing: error)
                    }
                }
            } else {
                do { _ = try await device.inputRouter.routeBytes(input.bytes, to: input.session) }
                catch {
                    lastConnectionError = String(describing: error)
                    showToast("终端输入发送失败：\(error)", kind: .error)
                }
            }
        }
    }

    public func setTerminalTitle(source: TerminalView, title: String) {}
    public func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {
        guard userPreferences.followDirectory, let key = terminalRegistry.key(for: source),
              let directory, !directory.isEmpty else { return }
        sessions[key]?.descriptor.workingDirectory = directory
        updateSidebar(devices: cachedDevices)
        updateWorkspaceTitle(count: sessionCount)
    }
    public func scrolled(source: TerminalView, position: Double) {}
    public func requestOpenLink(source: TerminalView, link: String, params: [String: String]) {}
    public func bell(source: TerminalView) {}
    public func clipboardCopy(source: TerminalView, content: Data) {}
    public func clipboardRead(source: TerminalView) -> Data? { nil }
    public func iTermContent(source: TerminalView, content: ArraySlice<UInt8>) {}
    public func rangeChanged(source: TerminalView, startY: Int, endY: Int) {}

    private func updateSidebar(devices: [DeviceRecord]) {
        cachedDevices = devices
        var sidebarDevices = devices.filter { !hasDeviceSelectionFilter || selectedDeviceIDs.contains($0.id) }.map { device in
            let id = self.sidebarDeviceIDs[device.id] ?? UUID()
            self.sidebarDeviceIDs[device.id] = id
            let deviceSessions = sessionOrder.compactMap { key -> CorralSidebarSession? in
                guard key.deviceID == device.id, let runtime = sessions[key] else { return nil }
                return CorralSidebarSession(id: uiSessionID(for: runtime.descriptor.id), name: runtime.descriptor.name)
            }
            let isOnline = deviceLinks[device.id]?.connected == true
            return CorralSidebarDevice(id: id, name: device.name, sessions: deviceSessions, isOnline: isOnline)
        }
        // A host dialed without a saved record (an explicit endpoint).
        for device in deviceLinks.values.sorted(by: { $0.deviceID.rawValue < $1.deviceID.rawValue })
        where !devices.contains(where: { $0.id == device.deviceID })
            && (!hasDeviceSelectionFilter || selectedDeviceIDs.contains(device.deviceID)) {
            let id = sidebarDeviceIDs[device.deviceID] ?? UUID()
            sidebarDeviceIDs[device.deviceID] = id
            let deviceSessions = sessionOrder.compactMap { key -> CorralSidebarSession? in
                guard key.deviceID == device.deviceID, let runtime = sessions[key] else { return nil }
                return CorralSidebarSession(id: uiSessionID(for: runtime.descriptor.id), name: runtime.descriptor.name)
            }
            sidebarDevices.append(CorralSidebarDevice(id: id, name: device.configuration?.deviceName ?? "Development endpoint",
                                                      sessions: deviceSessions, isOnline: device.connected))
        }
        workspaceView.sidebar.setDeviceMetadata(sidebarDevices)

        let liveDescriptors = sessionOrder.filter { !hasDeviceSelectionFilter || selectedDeviceIDs.contains($0.deviceID) }
            .compactMap { sessions[$0]?.descriptor }
        var spacesByDirectory: [String: CorralSidebarSpace] = [:]
        let agents = liveDescriptors.map { descriptor -> CorralSidebarAgent in
            let directory = descriptor.workingDirectory
            let spaceID: UUID?
            if directory.isEmpty { spaceID = nil }
            else {
                let id = spaceIDsByDirectory[directory] ?? UUID()
                spaceIDsByDirectory[directory] = id
                directoriesBySpaceID[id] = directory
                if spacesByDirectory[directory] == nil {
                    let label = URL(fileURLWithPath: directory).lastPathComponent
                    spacesByDirectory[directory] = CorralSidebarSpace(id: id, name: label.isEmpty ? directory : label,
                                                                      isPinned: workspaceState.pinnedDirectories.contains(directory))
                }
                spaceID = id
            }
            let id = uiSessionID(for: descriptor.id)
            return CorralSidebarAgent(
                id: id,
                name: descriptor.name,
                status: statusIndicator(for: descriptor),
                provider: descriptor.provider,
                deviceName: devices.first(where: { $0.id == descriptor.key.deviceID })?.name
                    ?? deviceLinks[descriptor.key.deviceID]?.configuration?.deviceName,
                spaceID: spaceID,
                isFavorite: workspaceState.favorites.contains(favoriteKey(for: descriptor)),
                isActive: workspaceState.visibleSessionID == descriptor.id,
                isClosing: closingSessionKeys.contains(descriptor.key),
                sessionID: descriptor.id
            )
        }
        // Equal names (two paths ending in the same folder, or differing only in case) are ordered by full path, so the
        // rows never follow the dictionary's per-rebuild order.
        let orderedSpaces = spacesByDirectory.sorted { lhs, rhs in
            switch lhs.value.name.localizedCaseInsensitiveCompare(rhs.value.name) {
            case .orderedAscending: true
            case .orderedDescending: false
            case .orderedSame: lhs.key < rhs.key
            }
        }
        workspaceView.sidebar.setSpaces(orderedSpaces.map(\.value))
        workspaceView.sidebar.setAgents(agents)
        // The virtual Spaces always exist; only a directory that left the catalog falls back to All Spaces.
        if ![CorralSidebarSpace.allSpacesID, CorralSidebarSpace.favoritesID].contains(selectedSidebarSpaceID),
           !spacesByDirectory.values.contains(where: { $0.id == selectedSidebarSpaceID }) {
            selectedSidebarSpaceID = CorralSidebarSpace.allSpacesID
        }
        workspaceView.sidebar.selectSpace(id: selectedSidebarSpaceID)
        synchronizeSidebarSelectionIfNeeded()
        publishReadyDevices()
    }

    private func synchronizeSidebarSelectionIfNeeded() {
        let tabID = workspaceState.activeTabID
        let sessionID = workspaceState.visibleSessionID
        let spaceID: UUID?
        if let sessionID, let key = sessionKey(for: sessionID),
           let directory = sessions[key]?.descriptor.workingDirectory {
            spaceID = spaceIDsByDirectory[directory]
        } else {
            spaceID = nil
        }
        guard tabID != lastSidebarSelectionTabID || sessionID != lastSidebarSelectionSessionID
                || spaceID != lastSidebarSelectionSpaceID || sidebarSessionSelectionPending else { return }
        lastSidebarSelectionTabID = tabID
        lastSidebarSelectionSpaceID = spaceID
        guard let sessionID else {
            workspaceView.sidebar.clearSelectedSession()
            lastSidebarSelectionSessionID = nil
            sidebarSessionSelectionPending = false
            return
        }
        let targetSpaceID = spaceID ?? CorralSidebarSpace.allSpacesID
        if workspaceView.sidebar.selectSession(id: sessionID) {
            selectedSidebarSpaceID = targetSpaceID
            lastSidebarSelectionSessionID = sessionID
            sidebarSessionSelectionPending = false
        } else {
            sidebarSessionSelectionPending = true
        }
    }

    private func updateWorkspaceTitle(count: Int) {
        guard let stateTab = workspaceState.activeTab,
              let tab = workspaceView.tabs.first(where: { $0.id == stateTab.id }) else { return }
        let presentation = tabPresentation(for: stateTab, in: workspaceState)
        tab.title = presentation.title
        tab.status = presentation.status
        tab.provider = presentation.descriptor?.provider
        tab.isPinned = stateTab.pinned
        tab.isCustomTitle = stateTab.isCustomTitle
        tab.badge = count > 0 ? String(count) : nil
        workspaceView.tabBar.setTabs(workspaceView.tabs, selectedTabID: workspaceState.activeTabID)
    }

    private func tabPresentation(for tab: WorkspaceTab, in state: CorralWorkspaceState) -> TabPresentation {
        let sessionID = tab.activeSessionID
        let descriptor = sessionID.flatMap(sessionKey(for:)).flatMap { sessions[$0]?.descriptor }
        let savedIdentity = sessionID.flatMap { id in state.sessionBindings.first { $0.sessionID == id }?.identity }
        let customTitle = tab.isCustomTitle ? nonEmpty(tab.title) : nil
        let title = customTitle
            ?? nonEmpty(descriptor?.name)
            ?? nonEmpty(savedIdentity?.name)
            ?? directoryTitle(descriptor?.workingDirectory ?? savedIdentity?.workingDirectory)
            ?? "Terminal"
        let isWorking = tab.sessionIDs.contains { sessionID in
            let leaf = sessionKey(for: sessionID).flatMap { sessions[$0]?.descriptor }
            return statusIndicator(for: leaf) == .working
        }
        return TabPresentation(title: title, descriptor: descriptor,
                               status: isWorking ? .working : statusIndicator(for: descriptor))
    }

    private func nonEmpty(_ value: String?) -> String? {
        guard let value else { return nil }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private func directoryTitle(_ path: String?) -> String? {
        guard let path = nonEmpty(path) else { return nil }
        let component = URL(fileURLWithPath: path).lastPathComponent
        return component == "/" ? nil : nonEmpty(component)
    }

    private func disconnectSessions(on deviceID: DeviceID) async throws {
        await releaseDeviceLink(deviceID)
    }

    private func removeSessions(on deviceID: DeviceID) async throws {
        let removed = sessions.keys.filter { $0.deviceID == deviceID }
        for key in removed {
            sessions.removeValue(forKey: key)
            _ = terminalRegistry.remove(key)
        }
        sessionOrder.removeAll { $0.deviceID == deviceID }
        uiSessionKeys = uiSessionKeys.filter { $0.value.deviceID != deviceID }
        if activeSession?.deviceID == deviceID { activeSession = nil }
        updateTerminalStage()
        sessionCount = sessionOrder.count
        subscribedSessionIDs = sessionOrder.compactMap { sessions[$0]?.subscribed == true ? $0.reference.rawValue : nil }
        updateSidebar(devices: (try? await deviceRepository.listDevices()) ?? [])
        updateTerminalStage()
        await writeTelemetry()
    }

    private func startTelemetryTimer() {
        guard telemetryURL != nil, telemetryTask == nil else { return }
        telemetryTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 500_000_000)
                guard !Task.isCancelled else { return }
                await self?.writeTelemetry()
            }
        }
    }

    private func writeTelemetry(force: Bool = false) async {
        guard let telemetryURL else { return }
        let now = ProcessInfo.processInfo.systemUptime
        guard force || now - lastTelemetryWrite >= 0.5 else { return }
        lastTelemetryWrite = now
        await telemetryWriter.write(telemetry, to: telemetryURL)
    }

    private static func nonEmptyLineCount(in views: [CorralNativeTerminalView]) -> Int {
        views.reduce(0) { count, view in
            count + (0..<view.getTerminal().rows).filter { row in
                guard let line = view.getTerminal().getLine(row: row) else { return false }
                return !line.translateToString(trimRight: true).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            }.count
        }
    }
}

actor SessionLinkInputRouter {
    private let sessionLink: any SessionLinkProtocol
    private var sequence: UInt32 = 0

    init(sessionLink: any SessionLinkProtocol) { self.sessionLink = sessionLink }

    func routeBytes(_ bytes: Data, to session: SessionKey) async throws -> UInt32 {
        guard sequence < UInt32.max else { throw SessionLinkFailure.protocolViolation("Input sequence exhausted") }
        sequence += 1
        let request = try ClientInputRequest(sequence: sequence, reference: session.reference, payload: .bytes(bytes))
        let receipt = try await sessionLink.send(.input(request))
        guard receipt.socketWritten else { throw SessionLinkFailure.disconnected }
        return sequence
    }

}

public actor CoordinatorDeviceSessionLifecycle: DeviceSessionLifecycle {
    private let sessionLink: any SessionLinkProtocol
    private var connectedDeviceIDs = Set<DeviceID>()
    private var disconnectAction: (@Sendable (DeviceID) async throws -> Void)?
    private var removeAction: (@Sendable (DeviceID) async throws -> Void)?

    init(sessionLink: any SessionLinkProtocol) { self.sessionLink = sessionLink }

    func configure(
        disconnect: @escaping @Sendable (DeviceID) async throws -> Void,
        remove: @escaping @Sendable (DeviceID) async throws -> Void
    ) {
        disconnectAction = disconnect
        removeAction = remove
    }

    func markConnected(_ deviceID: DeviceID) { connectedDeviceIDs.insert(deviceID) }
    func markDisconnected(_ deviceID: DeviceID) { connectedDeviceIDs.remove(deviceID) }

    public func disconnectSessions(on deviceID: DeviceID) async throws {
        guard connectedDeviceIDs.contains(deviceID) else { return }
        if let disconnectAction { try await disconnectAction(deviceID) }
        else { await sessionLink.disconnect() }
        connectedDeviceIDs.remove(deviceID)
    }

    public func removeSessions(on deviceID: DeviceID) async throws {
        try await removeAction?(deviceID)
    }
}

public struct AppKitDeviceDeletionConfirmer: DeviceDeletionConfirming {
    public init() {}
    public func confirmFirstDeletion(of device: DeviceRecord) async -> Bool {
        await confirm(device, message: "Disconnect and remove this device?")
    }

    public func confirmFinalDeletion(of device: DeviceRecord) async -> Bool {
        await confirm(device, message: "This permanently removes the device and its local session state. Continue?")
    }

    private func confirm(_ device: DeviceRecord, message: String) async -> Bool {
        await MainActor.run {
            let alert = NSAlert()
            alert.messageText = message
            alert.informativeText = device.name
            alert.alertStyle = .warning
            alert.addButton(withTitle: "Continue")
            alert.addButton(withTitle: "Cancel")
            return alert.runModal() == .alertFirstButtonReturn
        }
    }
}

private final class RejectPairingRedirects: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

private actor AtomicTelemetryWriter {
    func write(_ receipt: CorralApplicationTelemetry, to url: URL) {
        do {
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.sortedKeys]
            try encoder.encode(receipt).write(to: url, options: .atomic)
        } catch {
            // Telemetry is observational and must not interfere with terminal IO or app startup.
        }
    }
}

private extension Collection {
    subscript(safe index: Index) -> Element? { indices.contains(index) ? self[index] : nil }
}
