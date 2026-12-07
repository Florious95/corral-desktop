import AppKit
import QuartzCore
import CorralContracts
import CorralServices

@MainActor
public final class CorralTab: Identifiable {
    public let id: UUID
    public var title: String
    public var badge: String?
    public var provider: String?
    public var status: CorralStatusIndicatorView.Status
    public var isPinned: Bool
    public var isPreview = false
    public var isCustomTitle: Bool
    public let defaultTitle: String
    public var sessionIDs: Set<UUID>
    public var activeSessionID: UUID?
    public var isBlankWorkspace: Bool
    public let contentView: NSView
    public var terminalSnapshot: TerminalGridSnapshot?

    public init(id: UUID = UUID(), title: String, badge: String? = nil, contentView: NSView = NSView(), terminalSnapshot: TerminalGridSnapshot? = nil, status: CorralStatusIndicatorView.Status = .idle, isPinned: Bool = false, isCustomTitle: Bool = false, sessionIDs: Set<UUID> = [], activeSessionID: UUID? = nil, isBlankWorkspace: Bool = true, provider: String? = nil) {
        self.id = id
        self.title = title
        self.badge = badge
        self.provider = provider
        self.contentView = contentView
        self.terminalSnapshot = terminalSnapshot
        self.status = status
        self.isPinned = isPinned
        self.isCustomTitle = isCustomTitle
        self.defaultTitle = title
        self.sessionIDs = sessionIDs
        self.activeSessionID = activeSessionID
        self.isBlankWorkspace = isBlankWorkspace
    }
}

@MainActor
public final class CorralTabBarView: NSView {
    public private(set) var tabs: [CorralTab] = []
    public private(set) var selectedTabID: UUID?
    public var hasActiveTitleEditor: Bool {
        guard let selectedTabID else { return false }
        return renderedItems[selectedTabID]?.view.isEditingTitle == true
    }
    public var onSelectTab: ((UUID) -> Void)?
    public var onCreateTab: (() -> Void)?
    public var onCloseTab: ((UUID) -> Void)?
    public var onRenameTab: ((UUID, String) -> Void)?
    public var onToggleSidebar: (() -> Void)?
    public var onReorderTabs: ((UUID, Int) -> Void)?
    public var onContextAction: ((UUID, String) -> Void)?
    /// A lifted Tab over this stage previews a split there instead of a reorder, and drops there on release.
    weak var stageDropTarget: CorralWorkspaceStageView?

    private let itemsStack = NSStackView()
    private struct ItemAppearance: Equatable {
        let title: String
        let provider: String?
        let pinned: Bool
    }
    private var renderedItems: [UUID: (appearance: ItemAppearance, view: CorralTabItemView)] = [:]
    // Visual order only; the canonical tabs remain unchanged until the drop callback.
    private var dragPreview: (tabID: UUID, destination: Int)?
    // The source item keeps the mouse; the lifted card is a replica and the source item is the open slot.
    private var tabDrag: (tabID: UUID, grabOffset: CGFloat, card: NSView)?
    /// Keep every Tab reachable without letting its document widen the window.
    private let tabsLane = NSScrollView()
    private var revealSelectedTab = false
    private var capsuleSelectionAnimationPending = false
    private let activeCapsule = NSView()
    private let trafficLightsSpacer = NSView()
    /// Clicking it pins the sidebar open; resting on it floats the columns over the stage (see `CorralSidebarHoverController`).
    let expandSidebarButton = CorralChromeIconButton()
    private var itemsLeadingConstraint: NSLayoutConstraint!
    private var laneHugsTabs: NSLayoutConstraint!
    private var isMouseInsideTabBar = false
    private var trackingArea: NSTrackingArea?
    private var lockedTabWidth: CGFloat?
    public private(set) var activeCapsuleFrame: NSRect?
    public private(set) var isSidebarCollapsed = false
    public private(set) var sidebarToggleButton = NSButton(title: "▤", target: nil, action: nil)
    public private(set) var devicesButton = NSButton(title: "设备", target: nil, action: nil)
    public let createButton = NSButton(title: "+", target: nil, action: nil)

    public override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.backgroundColor = CorralAestheticTokens.canvas.cgColor
        itemsStack.orientation = .horizontal
        itemsStack.alignment = .centerY
        itemsStack.spacing = 2
        itemsStack.translatesAutoresizingMaskIntoConstraints = true
        activeCapsule.wantsLayer = true
        activeCapsule.layer?.cornerRadius = 6
        activeCapsule.layer?.backgroundColor = CorralAestheticTokens.tabActiveBackground.cgColor
        activeCapsule.layer?.borderColor = CorralAestheticTokens.tabActiveBorder.cgColor
        activeCapsule.layer?.borderWidth = 1
        activeCapsule.layer?.shadowColor = NSColor.black.cgColor
        activeCapsule.layer?.shadowOpacity = 0.06
        activeCapsule.layer?.shadowRadius = 1
        activeCapsule.layer?.shadowOffset = NSSize(width: 0, height: -1)
        activeCapsule.isHidden = true
        itemsStack.addSubview(activeCapsule, positioned: .below, relativeTo: nil)
        tabsLane.clipsToBounds = true
        tabsLane.translatesAutoresizingMaskIntoConstraints = false
        tabsLane.automaticallyAdjustsContentInsets = false
        tabsLane.contentInsets = NSEdgeInsets(top: 0, left: 1, bottom: 0, right: 1)
        tabsLane.drawsBackground = false
        tabsLane.borderType = .noBorder
        tabsLane.hasVerticalScroller = false
        tabsLane.hasHorizontalScroller = false
        tabsLane.horizontalScrollElasticity = .allowed
        tabsLane.documentView = itemsStack
        addSubview(trafficLightsSpacer)
        addSubview(expandSidebarButton)
        addSubview(tabsLane)
        addSubview(createButton)

        trafficLightsSpacer.translatesAutoresizingMaskIntoConstraints = false
        expandSidebarButton.translatesAutoresizingMaskIntoConstraints = false
        expandSidebarButton.isBordered = false
        expandSidebarButton.image = CorralLegacyIcon.image(.sidebar, size: 16)
        expandSidebarButton.imagePosition = .imageOnly
        expandSidebarButton.imageScaling = .scaleProportionallyDown
        expandSidebarButton.contentTintColor = CorralAestheticTokens.icon
        expandSidebarButton.toolTip = "展开侧栏"
        expandSidebarButton.setAccessibilityLabel("展开侧栏"); expandSidebarButton.setAccessibilityIdentifier("corral.sidebar.expand")
        expandSidebarButton.target = self; expandSidebarButton.action = #selector(toggleSidebar)
        expandSidebarButton.isHidden = true

        createButton.isBordered = false
        createButton.title = ""
        createButton.image = CorralLegacyIcon.image(.plus, size: 14)
        createButton.imagePosition = .imageOnly
        createButton.imageScaling = .scaleProportionallyDown
        createButton.contentTintColor = CorralAestheticTokens.icon
        createButton.toolTip = "新建工作台标签页 (⌘T)"
        createButton.setAccessibilityLabel("新建工作台标签页"); createButton.setAccessibilityIdentifier("corral.tab.new")
        createButton.target = self; createButton.action = #selector(createTab)
        createButton.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([createButton.widthAnchor.constraint(equalToConstant: 26), createButton.heightAnchor.constraint(equalToConstant: 26)])

        trafficLightsSpacer.isHidden = true
        itemsLeadingConstraint = tabsLane.leadingAnchor.constraint(equalTo: leadingAnchor, constant: Self.expandedTabsLeading)
        laneHugsTabs = tabsLane.widthAnchor.constraint(equalToConstant: 2)
        laneHugsTabs.priority = NSLayoutConstraint.Priority(490)
        NSLayoutConstraint.activate([
            trafficLightsSpacer.leadingAnchor.constraint(equalTo: leadingAnchor), trafficLightsSpacer.topAnchor.constraint(equalTo: topAnchor), trafficLightsSpacer.bottomAnchor.constraint(equalTo: bottomAnchor), trafficLightsSpacer.widthAnchor.constraint(equalToConstant: 80),
            expandSidebarButton.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 88), expandSidebarButton.centerYAnchor.constraint(equalTo: centerYAnchor), expandSidebarButton.widthAnchor.constraint(equalToConstant: 28), expandSidebarButton.heightAnchor.constraint(equalToConstant: 26),
            itemsLeadingConstraint, tabsLane.centerYAnchor.constraint(equalTo: centerYAnchor), tabsLane.heightAnchor.constraint(equalToConstant: 28), laneHugsTabs,
            createButton.leadingAnchor.constraint(equalTo: tabsLane.trailingAnchor, constant: 8), createButton.centerYAnchor.constraint(equalTo: centerYAnchor),
            createButton.trailingAnchor.constraint(lessThanOrEqualTo: trailingAnchor, constant: -8 - Self.minimumWindowDragWidth)
        ])
    }

    public required init?(coder: NSCoder) { fatalError("CorralTabBarView is created programmatically") }
    /// With the 1px `.tb-tabs-scroll` padding the first capsule starts on the stage card's leading edge (column + gutter);
    /// collapsed adds the 80px lights lane and 28px toggle.
    static let expandedTabsLeading: CGFloat = CorralCardMetrics.gutter - 1
    static let collapsedTabsLeading: CGFloat = 124
    /// Blank chrome right of + stays a roomy window-move handle even when Tabs fill the lane.
    static let minimumWindowDragWidth: CGFloat = 40

    /// Tabs and controls own their clicks; every other point of the bar moves the window.
    public override func hitTest(_ point: NSPoint) -> NSView? {
        guard let hit = super.hitTest(point) else { return nil }
        return hit is NSControl || hit is CorralTabItemView ? hit : self
    }
    public override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true } // like a native titlebar, an inactive window moves too
    public override func mouseDown(with event: NSEvent) { window?.moveFromTitleChrome(with: event) }
    public override func scrollWheel(with event: NSEvent) { tabsLane.scrollWheel(with: event) }

    public func setTabs(_ tabs: [CorralTab], selectedTabID: UUID?) {
        self.tabs = tabs.filter(\.isPinned) + tabs.filter { !$0.isPinned }
        if let drag = tabDrag, !self.tabs.contains(where: { $0.id == drag.tabID }) {
            drag.card.removeFromSuperview()
            tabDrag = nil
        }
        if let preview = dragPreview, !self.tabs.contains(where: { $0.id == preview.tabID }) {
            renderedItems[preview.tabID]?.view.alphaValue = 1
            dragPreview = nil
        }
        let selectionChanged = self.selectedTabID != selectedTabID
        self.selectedTabID = selectedTabID
        let regularCount = self.tabs.filter { !$0.isPinned }.count
        let didUnlock = regularCount <= 1 && lockedTabWidth != nil
        if didUnlock { lockedTabWidth = nil }
        var updated: [UUID: (appearance: ItemAppearance, view: CorralTabItemView)] = [:]
        var ordered: [CorralTabItemView] = []
        for tab in self.tabs {
            let appearance = ItemAppearance(title: tab.title, provider: tab.provider, pinned: tab.isPinned)
            let item: CorralTabItemView
            // A held Tab must keep its view (it owns the mouse); a changed appearance is rebuilt after the drop.
            if let existing = renderedItems[tab.id], existing.appearance == appearance || tabDrag?.tabID == tab.id {
                item = existing.view
                item.tab = tab
                item.updateStatus()
                item.setSelected(tab.id == selectedTabID)
                updated[tab.id] = (existing.appearance, item)
            } else {
                item = CorralTabItemView(tab: tab, selected: tab.id == selectedTabID, owner: self)
                updated[tab.id] = (appearance, item)
            }
            ordered.append(item)
        }
        renderedItems = updated
        if let preview = dragPreview, let source = ordered.firstIndex(where: { $0.tab.id == preview.tabID }) {
            let item = ordered.remove(at: source)
            let pinnedCount = ordered.filter { $0.tab.isPinned }.count
            let lower = item.tab.isPinned ? 0 : pinnedCount
            let upper = item.tab.isPinned ? pinnedCount : ordered.count
            ordered.insert(item, at: min(max(preview.destination, lower), upper))
            item.alphaValue = 0
        }
        if selectionChanged {
            revealSelectedTab = true
            capsuleSelectionAnimationPending = true
            needsLayout = true
        }
        let existing = itemsStack.arrangedSubviews
        guard existing.count != ordered.count || zip(existing, ordered).contains(where: { $0 !== $1 }) else {
            if didUnlock { updateTabWidths(animated: true) }
            return
        }
        for view in existing where !ordered.contains(where: { $0 === view }) {
            itemsStack.removeArrangedSubview(view)
            view.removeFromSuperview()
        }
        for (index, view) in ordered.enumerated() {
            if itemsStack.arrangedSubviews.indices.contains(index), itemsStack.arrangedSubviews[index] === view { continue }
            if view.superview === itemsStack { itemsStack.removeArrangedSubview(view) }
            itemsStack.insertArrangedSubview(view, at: index)
            // Keep accessibility/subview traversal in the same order as the lane.
            itemsStack.addSubview(view, positioned: .above, relativeTo: index == 0 ? activeCapsule : ordered[index - 1])
        }
        updateTabWidths(animated: lockedTabWidth == nil)
        itemsStack.needsLayout = true
        needsLayout = true
    }

    private func updateTabWidths(animated: Bool) {
        let items = itemsStack.arrangedSubviews.compactMap { $0 as? CorralTabItemView }
        guard !items.isEmpty else {
            laneHugsTabs.constant = 2
            itemsStack.setFrameSize(NSSize(width: 0, height: 28))
            return
        }
        let regularItems = items.filter { !$0.tab.isPinned }
        let pinnedCount = items.count - regularItems.count
        let fixedChromeWidth = itemsLeadingConstraint.constant + 8 + 26 + 8 + Self.minimumWindowDragWidth
        let availableForItems = max(0, bounds.width - fixedChromeWidth)
        let gaps = CGFloat(max(0, items.count - 1)) * itemsStack.spacing
        let regularBudget = availableForItems - CGFloat(pinnedCount) * CorralTabItemView.pinnedWidth - gaps
        let naturalWidth = regularItems.isEmpty ? CorralTabItemView.maximumRegularWidth : regularBudget / CGFloat(regularItems.count)
        let adaptiveWidth = min(CorralTabItemView.maximumRegularWidth, max(CorralTabItemView.minimumRegularWidth, naturalWidth))
        let requestedWidth = lockedTabWidth.map {
            min(CorralTabItemView.maximumRegularWidth, max(CorralTabItemView.minimumRegularWidth, $0))
        } ?? adaptiveWidth
        let backingScale = max(window?.backingScaleFactor ?? 1, 1)
        let regularWidth = floor(requestedWidth * backingScale) / backingScale

        for item in items {
            item.setWidth(item.tab.isPinned ? CorralTabItemView.pinnedWidth : regularWidth, animated: animated && lockedTabWidth == nil)
        }
        // fittingSize can still reflect the previous animated widths after a close.
        // The document must match the same target geometry as its arranged Tabs.
        let documentSize = NSSize(width: CGFloat(pinnedCount) * CorralTabItemView.pinnedWidth
            + CGFloat(regularItems.count) * regularWidth + gaps, height: 28)
        // Do not let a stale document frame collapse the lane under the drag region.
        laneHugsTabs.constant = documentSize.width + 2
        if abs(itemsStack.frame.width - documentSize.width) > 0.25 {
            if animated {
                NSAnimationContext.runAnimationGroup { context in
                    context.duration = 0.2
                    context.timingFunction = CAMediaTimingFunction(controlPoints: 0.16, 1, 0.3, 1)
                    context.allowsImplicitAnimation = true
                    itemsStack.animator().setFrameSize(documentSize)
                }
            } else {
                itemsStack.setFrameSize(documentSize)
            }
        }
        itemsStack.needsLayout = true
    }

    public override func layout() {
        updateTabWidths(animated: false)
        super.layout()
        itemsStack.layoutSubtreeIfNeeded()
        if revealSelectedTab, let item = itemsStack.arrangedSubviews.first(where: { ($0 as? CorralTabItemView)?.tab.id == selectedTabID }) {
            item.scrollToVisible(item.bounds)
            revealSelectedTab = false
        }
        // The lifted card carries the selected look; an empty capsule at its slot would read as a second Tab.
        guard let selectedTabID, tabDrag?.tabID != selectedTabID,
              let item = itemsStack.arrangedSubviews.compactMap({ $0 as? CorralTabItemView }).first(where: { $0.tab.id == selectedTabID }), !item.tab.isPinned else {
            activeCapsule.isHidden = true
            activeCapsuleFrame = nil
            capsuleSelectionAnimationPending = false
            return
        }
        let targetFrame = item.frame
        let canSlide = capsuleSelectionAnimationPending && activeCapsuleFrame != nil && !activeCapsule.isHidden
        if canSlide {
            NSAnimationContext.runAnimationGroup { context in
                context.duration = 0.22
                context.timingFunction = CAMediaTimingFunction(controlPoints: 0.18, 0.89, 0.32, 1.12)
                context.allowsImplicitAnimation = true
                activeCapsule.animator().frame = targetFrame
                activeCapsule.animator().alphaValue = 1
            }
        } else if capsuleSelectionAnimationPending {
            activeCapsule.frame = targetFrame
            activeCapsule.alphaValue = 0
            activeCapsule.isHidden = false
            NSAnimationContext.runAnimationGroup { context in
                context.duration = 0.15
                context.timingFunction = CAMediaTimingFunction(name: .easeOut)
                context.allowsImplicitAnimation = true
                activeCapsule.animator().alphaValue = 1
            }
        } else {
            activeCapsule.frame = targetFrame
            activeCapsule.alphaValue = 1
            activeCapsule.isHidden = false
        }
        activeCapsuleFrame = targetFrame
        capsuleSelectionAnimationPending = false
    }
    public func bindSidebarToggleButton(_ button: NSButton) { sidebarToggleButton = button }
    public func bindDevicesButton(_ button: NSButton) { devicesButton = button }
    public func setSidebarCollapsed(_ collapsed: Bool) {
        isSidebarCollapsed = collapsed
        trafficLightsSpacer.isHidden = !collapsed
        expandSidebarButton.isHidden = !collapsed
        expandSidebarButton.toolTip = collapsed ? "展开侧栏" : nil
        itemsLeadingConstraint.constant = collapsed ? Self.collapsedTabsLeading : Self.expandedTabsLeading
        needsLayout = true
    }
    public func refreshTheme() {
        layer?.backgroundColor = CorralAestheticTokens.canvas.cgColor
        activeCapsule.layer?.backgroundColor = CorralAestheticTokens.tabActiveBackground.cgColor
        activeCapsule.layer?.borderColor = CorralAestheticTokens.tabActiveBorder.cgColor
        expandSidebarButton.refreshTheme()
        createButton.contentTintColor = CorralAestheticTokens.icon
        // In place: a Tab keeps its view, and with it its provider mark, across Light and Dark.
        renderedItems.values.forEach { $0.view.refreshTheme() }
    }
    public func rename(_ tabID: UUID) {
        (itemsStack.arrangedSubviews.first { ($0 as? CorralTabItemView)?.tab.id == tabID } as? CorralTabItemView)?.beginRename()
    }

    public override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let trackingArea { removeTrackingArea(trackingArea) }
        let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self, userInfo: nil)
        addTrackingArea(area)
        trackingArea = area
    }

    public override func mouseEntered(with event: NSEvent) {
        isMouseInsideTabBar = true
    }

    public override func mouseExited(with event: NSEvent) {
        guard let window else {
            isMouseInsideTabBar = false
            guard lockedTabWidth != nil else { return }
            lockedTabWidth = nil
            updateTabWidths(animated: true)
            return
        }
        let eventLocation = convert(event.locationInWindow, from: nil)
        let pointerLocation = event.window === window
            ? eventLocation
            : convert(window.mouseLocationOutsideOfEventStream, from: nil)
        guard !bounds.contains(pointerLocation) else {
            isMouseInsideTabBar = true
            return
        }
        isMouseInsideTabBar = false
        guard lockedTabWidth != nil else { return }
        lockedTabWidth = nil
        updateTabWidths(animated: true)
    }

    fileprivate func select(_ id: UUID) { onSelectTab?(id) }
    fileprivate func close(_ id: UUID) { onCloseTab?(id) }
    fileprivate func closeFromButton(_ id: UUID, currentWidth: CGFloat) {
        if tabs.filter({ !$0.isPinned }).count > 1, tabs.first(where: { $0.id == id })?.isPinned == false {
            // A close-button activation proves the pointer is in the tab bar even if
            // AppKit has not delivered the tracking-area enter event yet.
            isMouseInsideTabBar = true
            let width = lockedTabWidth ?? currentWidth
            if width > 0 {
                lockedTabWidth = width
                updateTabWidths(animated: false)
            }
        }
        onCloseTab?(id)
    }
    fileprivate func commitRename(_ id: UUID, _ title: String) { onRenameTab?(id, title) }
    fileprivate func performContextAction(_ id: UUID, _ action: String) { onContextAction?(id, action) }
    @objc private func toggleSidebar() { onToggleSidebar?() }
    @objc private func createTab() { onCreateTab?() }

    fileprivate func beginTabDrag(_ item: CorralTabItemView, from start: NSPoint) {
        guard tabDrag == nil, let source = tabs.firstIndex(where: { $0.id == item.tab.id }) else { return }
        let frame = convert(item.bounds, from: item)
        let card = CorralTabDragCard(tab: item.tab, size: frame.size, owner: self)
        card.frame = frame
        addSubview(card, positioned: .above, relativeTo: tabsLane)
        tabDrag = (item.tab.id, convert(start, from: nil).x - frame.minX, card)
        needsLayout = true // hide the selection capsule under the lifted card
        previewTabDrag(item.tab.id, to: source)
    }

    fileprivate func moveTabDrag(to point: NSPoint) {
        guard let drag = tabDrag else { return }
        var frame = drag.card.frame
        frame.origin.x = min(max(convert(point, from: nil).x - drag.grabOffset, tabsLane.frame.minX), tabsLane.frame.maxX - frame.width)
        drag.card.frame = frame
        // Only a Tab held over the bar previews a reorder. Over the stage, the stage shows where its session would land
        // (if anywhere); everywhere else the bar keeps its order.
        if reordersTabDrag(drag.tabID, at: point, released: false) {
            if let destination = dragDestination(tabID: drag.tabID, cardMinX: itemsStack.convert(frame.origin, from: self).x) {
                previewTabDrag(drag.tabID, to: destination)
            }
        } else if let source = tabs.firstIndex(where: { $0.id == drag.tabID }) {
            previewTabDrag(drag.tabID, to: source)
        }
    }

    /// Lets the stage track the lifted Tab, and tells whether the pointer is over the bar, the only place that reorders.
    /// A release over the stage drops there or cancels; a release anywhere else cancels.
    private func reordersTabDrag(_ tabID: UUID, at point: NSPoint, released: Bool) -> Bool {
        let overStage = (stageDropTarget?.trackTabDrag(tabID, at: point, released: released) ?? .outside) != .outside
        return !overStage && bounds.contains(convert(point, from: nil))
    }

    fileprivate func endTabDrag(at point: NSPoint) {
        guard let drag = tabDrag else { return }
        tabDrag = nil
        let releasedOverBar = reordersTabDrag(drag.tabID, at: point, released: true)
        let source = tabs.firstIndex { $0.id == drag.tabID }
        let destination = dragPreview?.destination
        dragPreview = nil
        let slot = renderedItems[drag.tabID]?.view
        NSAnimationContext.runAnimationGroup({ context in
            context.duration = 0.15
            context.timingFunction = CAMediaTimingFunction(name: .easeOut)
            if let slot { drag.card.animator().frame = convert(slot.bounds, from: slot) }
        }, completionHandler: { [weak self] in
            Task { @MainActor [weak self] in
                drag.card.removeFromSuperview()
                slot?.alphaValue = 1
                guard let self else { return }
                self.setTabs(self.tabs, selectedTabID: self.selectedTabID)
                self.needsLayout = true
            }
        })
        if releasedOverBar, let source, let destination, source != destination { onReorderTabs?(drag.tabID, destination) }
    }

    /// The insertion index whose slot start is nearest the card, so a neighbour gives way once the card covers half of it.
    private func dragDestination(tabID: UUID, cardMinX: CGFloat) -> Int? {
        guard let moving = tabs.first(where: { $0.id == tabID }) else { return nil }
        let remaining = tabs.filter { $0.id != tabID }
        let pinnedCount = remaining.filter(\.isPinned).count
        let allowed = moving.isPinned ? 0...pinnedCount : pinnedCount...remaining.count
        var slotStart = itemsStack.edgeInsets.left
        var best: (index: Int, distance: CGFloat)?
        for index in 0...remaining.count {
            if allowed.contains(index), best.map({ abs(slotStart - cardMinX) < $0.distance }) ?? true {
                best = (index, abs(slotStart - cardMinX))
            }
            if index < remaining.count { slotStart += (renderedItems[remaining[index].id]?.view.frame.width ?? 0) + itemsStack.spacing }
        }
        return best?.index
    }

    private func previewTabDrag(_ id: UUID, to destination: Int) {
        guard dragPreview?.tabID != id || dragPreview?.destination != destination else { return }
        dragPreview = (id, destination)
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.15
            context.allowsImplicitAnimation = true
            setTabs(tabs, selectedTabID: selectedTabID)
            layoutSubtreeIfNeeded()
        }
    }
}

/// The lifted Tab: a translucent, non-interactive replica that follows the pointer.
@MainActor
private final class CorralTabDragCard: NSView {
    init(tab: CorralTab, size: NSSize, owner: CorralTabBarView) {
        super.init(frame: NSRect(origin: .zero, size: size))
        wantsLayer = true
        layer?.cornerRadius = 6
        layer?.backgroundColor = CorralAestheticTokens.tabActiveBackground.cgColor
        layer?.borderColor = CorralAestheticTokens.tabActiveBorder.cgColor
        layer?.borderWidth = 1
        layer?.shadowColor = NSColor.black.cgColor
        layer?.shadowOpacity = 0.18
        layer?.shadowRadius = 4
        layer?.shadowOffset = NSSize(width: 0, height: -1)
        alphaValue = 0.5
        let replica = CorralTabItemView(tab: tab, selected: true, owner: owner)
        replica.setWidth(size.width, animated: false)
        replica.frame = bounds
        replica.setAccessibilityElement(false)
        addSubview(replica)
        setAccessibilityIdentifier("corral.tab.dragCard")
    }
    required init?(coder: NSCoder) { nil }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

@MainActor
private final class CorralTabItemView: NSView, NSTextFieldDelegate {
    fileprivate static let minimumRegularWidth: CGFloat = 44
    fileprivate static let maximumRegularWidth: CGFloat = 160
    fileprivate static let pinnedWidth: CGFloat = 32
    private var widthConstraint: NSLayoutConstraint!
    private var minimumWidthConstraint: NSLayoutConstraint!
    var tab: CorralTab
    private weak var owner: CorralTabBarView?
    private let status = CorralStatusIndicatorView()
    private let title = NSTextField(labelWithString: "")
    private let closeButton = NSButton(title: "", target: nil, action: nil)
    private var providerIconView: NSImageView?
    private var statusLeadingConstraint: NSLayoutConstraint?
    private var regularProviderLeadingConstraint: NSLayoutConstraint?
    private var titleLeadingConstraint: NSLayoutConstraint?
    private var compactTitleLeadingConstraint: NSLayoutConstraint?
    private var titleTrailingConstraint: NSLayoutConstraint?
    private var compactTitleTrailingConstraint: NSLayoutConstraint?
    private var closeTrailingConstraint: NSLayoutConstraint?
    private var isCompact = false
    private var isMinimal = false
    private var pendingExpansionWidth: CGFloat?
    private var selected: Bool
    private var hovered = false
    private var editField: CorralInlineRenameField?
    var isEditingTitle: Bool { editField != nil }
    private var dragStart: NSPoint?
    private var isDragging = false

    init(tab: CorralTab, selected: Bool, owner: CorralTabBarView) {
        self.tab = tab
        self.owner = owner
        self.selected = selected
        super.init(frame: .zero)
        wantsLayer = true
        layer?.cornerRadius = 6
        layer?.masksToBounds = true
        setContentCompressionResistancePriority(.required, for: .horizontal)
        status.fillsIdle = true
        status.status = tab.status
        status.translatesAutoresizingMaskIntoConstraints = false
        title.stringValue = tab.title
        title.toolTip = tab.title
        title.font = .systemFont(ofSize: 12)
        title.lineBreakMode = .byTruncatingTail
        title.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        title.setAccessibilityIdentifier("corral.tab.title")
        title.setAccessibilityLabel(tab.title)
        title.translatesAutoresizingMaskIntoConstraints = false
        addSubview(status)
        addSubview(title)
        let providerIcon: NSImageView
        if let provider = tab.provider {
            providerIcon = CorralProviderIconView(provider: provider, size: 15, active: tab.status == .working || tab.status == .blocked)
        } else {
            providerIcon = NSImageView()
            providerIcon.translatesAutoresizingMaskIntoConstraints = false
            providerIcon.image = CorralLegacyIcon.image(.terminal, size: 15)
            providerIcon.contentTintColor = CorralAestheticTokens.textMuted
            providerIcon.setAccessibilityLabel("终端")
            NSLayoutConstraint.activate([
                providerIcon.widthAnchor.constraint(equalToConstant: 15),
                providerIcon.heightAnchor.constraint(equalToConstant: 15)
            ])
        }
        addSubview(providerIcon)
        providerIconView = providerIcon
        closeButton.wantsLayer = true
        closeButton.image = CorralLegacyIcon.image(.close, size: 10, tint: CorralAestheticTokens.textMuted)
        closeButton.imagePosition = .imageOnly
        closeButton.isBordered = false
        closeButton.contentTintColor = CorralAestheticTokens.textMuted
        closeButton.toolTip = "关闭工作台"
        closeButton.setAccessibilityLabel("关闭工作台"); closeButton.setAccessibilityIdentifier("corral.tab.close")
        closeButton.target = self
        closeButton.action = #selector(closeTab)
        closeButton.translatesAutoresizingMaskIntoConstraints = false
        let showsCloseButton = !tab.isPinned
        title.isHidden = tab.isPinned
        if showsCloseButton { addSubview(closeButton) }
        let initialWidth = tab.isPinned ? Self.pinnedWidth : Self.maximumRegularWidth
        widthConstraint = widthAnchor.constraint(equalToConstant: initialWidth)
        minimumWidthConstraint = widthAnchor.constraint(greaterThanOrEqualToConstant: tab.isPinned ? Self.pinnedWidth : Self.minimumRegularWidth)
        NSLayoutConstraint.activate([widthConstraint, minimumWidthConstraint])
        heightAnchor.constraint(equalToConstant: 26).isActive = true
        NSLayoutConstraint.activate([
            status.centerYAnchor.constraint(equalTo: centerYAnchor),
            status.widthAnchor.constraint(equalToConstant: 6),
            status.heightAnchor.constraint(equalToConstant: 6),
            title.centerYAnchor.constraint(equalTo: centerYAnchor)
        ])
        let statusLeading = status.leadingAnchor.constraint(equalTo: leadingAnchor, constant: tab.isPinned ? 3 : 8)
        statusLeadingConstraint = statusLeading
        let providerLeading = providerIcon.leadingAnchor.constraint(equalTo: status.trailingAnchor, constant: tab.isPinned ? 3 : 6)
        regularProviderLeadingConstraint = providerLeading
        providerIcon.centerYAnchor.constraint(equalTo: centerYAnchor).isActive = true
        if tab.isPinned {
            NSLayoutConstraint.activate([statusLeading, providerLeading])
        } else {
            let titleLeading = title.leadingAnchor.constraint(equalTo: providerIcon.trailingAnchor, constant: 5)
            let compactTitleLeading = title.leadingAnchor.constraint(equalTo: status.trailingAnchor, constant: 3)
            let titleTrailing = title.trailingAnchor.constraint(equalTo: closeButton.leadingAnchor, constant: -6)
            let compactTitleTrailing = title.trailingAnchor.constraint(equalTo: closeButton.leadingAnchor, constant: -3)
            let closeTrailing = closeButton.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -6)
            titleLeadingConstraint = titleLeading
            compactTitleLeadingConstraint = compactTitleLeading
            titleTrailingConstraint = titleTrailing
            compactTitleTrailingConstraint = compactTitleTrailing
            closeTrailingConstraint = closeTrailing
            NSLayoutConstraint.activate([
                statusLeading, providerLeading, titleLeading, titleTrailing, closeTrailing,
                closeButton.centerYAnchor.constraint(equalTo: centerYAnchor),
                closeButton.widthAnchor.constraint(equalToConstant: 18),
                closeButton.heightAnchor.constraint(equalToConstant: 18)
            ])
        }
        if !showsCloseButton {
            title.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -8).isActive = true
        }
        toolTip = tab.title
        setAccessibilityElement(true)
        setAccessibilityRole(.button)
        setAccessibilityLabel(tab.title)
        setAccessibilityIdentifier("corral.tab")
        updateSelectionAppearance()
    }
    func setWidth(_ width: CGFloat, animated: Bool) {
        let compact = !tab.isPinned && width < 96
        let minimal = !tab.isPinned && width < 60
        if let pendingExpansionWidth, abs(pendingExpansionWidth - width) <= 0.25 {
            // Keep compact contents clipped/hidden until the width animation finishes.
        } else if animated, isCompact, !compact {
            pendingExpansionWidth = width
        } else {
            pendingExpansionWidth = nil
            setCompactMode(compact, minimal: minimal)
        }
        guard abs(widthConstraint.constant - width) > 0.25 else { return }
        if animated {
            NSAnimationContext.runAnimationGroup({ context in
                context.duration = 0.2
                context.timingFunction = CAMediaTimingFunction(controlPoints: 0.16, 1, 0.3, 1)
                context.allowsImplicitAnimation = true
                widthConstraint.animator().constant = width
            }, completionHandler: { [weak self] in
                Task { @MainActor [weak self] in
                    guard let self, let pending = self.pendingExpansionWidth,
                          abs(pending - width) <= 0.25 else { return }
                    self.pendingExpansionWidth = nil
                    self.setCompactMode(compact, minimal: minimal)
                    self.layoutSubtreeIfNeeded()
                }
            })
        } else {
            widthConstraint.constant = width
        }
    }

    private func setCompactMode(_ compact: Bool, minimal: Bool) {
        guard !tab.isPinned, isCompact != compact || isMinimal != minimal,
              let providerLeading = regularProviderLeadingConstraint,
              let titleLeading = titleLeadingConstraint,
              let compactTitleLeading = compactTitleLeadingConstraint,
              let titleTrailing = titleTrailingConstraint,
              let compactTitleTrailing = compactTitleTrailingConstraint else { return }
        isCompact = compact
        isMinimal = minimal
        providerIconView?.isHidden = compact
        title.isHidden = minimal || editField != nil
        statusLeadingConstraint?.constant = compact ? 3 : 8
        closeTrailingConstraint?.constant = compact ? -4 : -6
        if compact {
            NSLayoutConstraint.deactivate([providerLeading, titleLeading, titleTrailing])
            NSLayoutConstraint.activate([compactTitleLeading, compactTitleTrailing])
        } else {
            NSLayoutConstraint.deactivate([compactTitleLeading, compactTitleTrailing])
            NSLayoutConstraint.activate([providerLeading, titleLeading, titleTrailing])
        }
    }

    func updateStatus() {
        guard status.status != tab.status else { return }
        status.status = tab.status
        (providerIconView as? CorralProviderIconView)?.isActive = tab.status == .working || tab.status == .blocked
    }

    func refreshTheme() {
        status.refreshTheme()
        if let provider = providerIconView as? CorralProviderIconView { provider.refreshTheme() } else { providerIconView?.contentTintColor = CorralAestheticTokens.textMuted }
        closeButton.image = CorralLegacyIcon.image(.close, size: 10, tint: CorralAestheticTokens.textMuted)
        closeButton.contentTintColor = CorralAestheticTokens.textMuted
        editField?.textColor = CorralAestheticTokens.text
        updateSelectionAppearance()
    }

    func setSelected(_ selected: Bool) {
        guard self.selected != selected else { return }
        self.selected = selected
        updateSelectionAppearance()
    }
    private func updateSelectionAppearance(animated: Bool = false) {
        let pinnedSelection = selected && tab.isPinned
        let background = (pinnedSelection ? CorralAestheticTokens.tabActiveBackground : (!selected && hovered ? CorralAestheticTokens.hover : NSColor.clear)).cgColor
        let closeAlpha: CGFloat = selected || hovered ? 0.7 : 0
        if animated {
            let fade = CABasicAnimation(keyPath: "opacity")
            fade.fromValue = closeButton.layer?.presentation()?.opacity ?? Float(closeButton.alphaValue)
            fade.toValue = closeAlpha
            fade.duration = 0.15
            closeButton.layer?.add(fade, forKey: "hoverOpacity")
            let tint = CABasicAnimation(keyPath: "backgroundColor")
            tint.fromValue = layer?.presentation()?.backgroundColor ?? layer?.backgroundColor
            tint.toValue = background
            tint.duration = 0.15
            layer?.add(tint, forKey: "hoverBackground")
        } else {
            closeButton.layer?.removeAnimation(forKey: "hoverOpacity")
            layer?.removeAnimation(forKey: "hoverBackground")
        }
        layer?.backgroundColor = background
        layer?.borderColor = (pinnedSelection ? CorralAestheticTokens.tabActiveBorder : NSColor.clear).cgColor
        layer?.borderWidth = pinnedSelection ? 1 : 0
        title.textColor = selected || hovered ? CorralAestheticTokens.text : CorralAestheticTokens.textSecondary
        closeButton.alphaValue = closeAlpha
        setAccessibilitySelected(selected)
    }
    override func accessibilityPerformPress() -> Bool { owner?.select(tab.id); return true }
    override func accessibilityPerformShowMenu() -> Bool { makeContextMenu().popUp(positioning: nil, at: NSPoint(x: 0, y: bounds.maxY), in: self); return true }
    override func accessibilityCustomActions() -> [NSAccessibilityCustomAction]? { CorralAccessibilityMenuActions.actions(for: makeContextMenu()) }

    required init?(coder: NSCoder) { nil }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? {
        guard let hit = super.hitTest(point) else { return nil }
        if let editField, hit === editField || hit.isDescendant(of: editField) { return hit }
        if closeButton.alphaValue > 0, hit === closeButton || hit.isDescendant(of: closeButton) { return hit }
        return self
    }
    override func mouseDown(with event: NSEvent) {
        isDragging = false
        if event.clickCount == 2 { dragStart = nil; beginRename(); return }
        dragStart = event.locationInWindow
    }
    override func mouseDragged(with event: NSEvent) { trackDrag(to: event.locationInWindow) }
    /// More than 4pt from the press is a drag; no hold delay, so quick and coalesced drags still reorder.
    private func trackDrag(to point: NSPoint) {
        guard let dragStart else { return }
        if !isDragging {
            guard hypot(point.x - dragStart.x, point.y - dragStart.y) > 4 else { return }
            isDragging = true
            owner?.beginTabDrag(self, from: dragStart)
        }
        owner?.moveTabDrag(to: point)
    }
    override func mouseUp(with event: NSEvent) {
        defer { dragStart = nil; isDragging = false }
        trackDrag(to: event.locationInWindow) // a release can carry movement no drag event reported
        if isDragging { owner?.endTabDrag(at: event.locationInWindow); return }
        guard dragStart != nil, bounds.contains(convert(event.locationInWindow, from: nil)) else { return }
        owner?.select(tab.id)
    }
    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self, userInfo: nil))
    }
    override func mouseEntered(with event: NSEvent) {
        hovered = true
        updateSelectionAppearance(animated: true)
    }
    override func mouseExited(with event: NSEvent) {
        hovered = false
        updateSelectionAppearance(animated: true)
    }
    override func rightMouseDown(with event: NSEvent) { NSMenu.popUpContextMenu(makeContextMenu(), with: event, for: self) }
    private func makeContextMenu() -> NSMenu {
        let menu = NSMenu(title: tab.title)
        addMenuItem(menu, title: "适应当前窗口", action: "reflow")
        if tab.isCustomTitle { addMenuItem(menu, title: "恢复自动标题", action: "resetTitle") }
        addMenuItem(menu, title: tab.isPinned ? "取消固定" : "固定到最左", action: "pin")
        menu.addItem(.separator())
        addMenuItem(menu, title: "关闭工作台", action: "close")
        let unpinnedCount = owner?.tabs.filter { !$0.isPinned }.count ?? 0
        let others = addMenuItem(menu, title: "关闭其他工作台", action: "closeOthers"); others.isEnabled = unpinnedCount > 1 && !tab.isPinned
        let right = addMenuItem(menu, title: "关闭右侧所有工作台", action: "closeRight"); right.isEnabled = (owner?.tabs.firstIndex(where: { $0.id == tab.id }) ?? 0) < (owner?.tabs.count ?? 1) - 1
        menu.autoenablesItems = false
        return menu
    }
    @discardableResult
    private func addMenuItem(_ menu: NSMenu, title: String, action: String) -> NSMenuItem {
        let item = menu.addItem(withTitle: title, action: #selector(contextAction(_:)), keyEquivalent: "")
        item.target = self; item.representedObject = action
        let icon: CorralLegacyIcon? = switch action {
        case "reflow": .reflow
        case "resetTitle": .edit
        case "pin": .pin
        case "splitRight", "splitDown": .split
        case "close": .close
        case "closeOthers": .closeLeft
        case "closeRight": .closeRight
        default: nil
        }
        if let icon { item.image = CorralLegacyIcon.image(icon, size: 15) }
        return item
    }
    @objc private func contextAction(_ item: NSMenuItem) { owner?.performContextAction(tab.id, item.representedObject as? String ?? "") }
    @objc private func closeTab() { owner?.closeFromButton(tab.id, currentWidth: bounds.width) }
    @objc private func renameFromMenu() { beginRename() }
    @objc private func togglePin() { owner?.performContextAction(tab.id, "pin") }
    func beginRename() {
        guard editField == nil else { return }
        let field = CorralInlineRenameField(string: tab.title)
        field.beginEditing()
        field.focusRingType = .none
        field.isBezeled = false; field.isBordered = false; field.drawsBackground = false
        field.textColor = CorralAestheticTokens.text; field.font = .systemFont(ofSize: 12); field.delegate = self
        field.onCommit = { [weak self] text in self?.finishRename(text) }
        field.onCancel = { [weak self] in self?.removeEditor() }
        field.translatesAutoresizingMaskIntoConstraints = false
        addSubview(field); title.isHidden = true; editField = field
        NSLayoutConstraint.activate([
            field.leadingAnchor.constraint(equalTo: title.leadingAnchor),
            field.trailingAnchor.constraint(equalTo: title.trailingAnchor),
            field.centerYAnchor.constraint(equalTo: centerYAnchor),
            field.heightAnchor.constraint(equalToConstant: 18)
        ])
        layoutSubtreeIfNeeded()
        field.selectText(nil)
    }
    func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        guard let field = editField, control === field else { return false }
        if commandSelector == #selector(NSResponder.insertNewline(_:)) {
            guard CorralInlineRenameField.shouldCommitReturn(hasMarkedText: textView.hasMarkedText()) else { return false }
            field.finish(commit: true)
            return true
        }
        if commandSelector == #selector(NSResponder.cancelOperation(_:)) {
            field.finish(commit: false)
            return true
        }
        return false
    }
    func controlTextDidEndEditing(_ notification: Notification) {
        guard let field = editField, (field.currentEditor() as? NSTextView)?.hasMarkedText() != true else { return }
        field.finish(commit: true)
    }
    private func finishRename(_ value: String) {
        if !value.isEmpty { tab.title = value }
        removeEditor()
        if !value.isEmpty { owner?.commitRename(tab.id, value) }
    }
    private func removeEditor() {
        let field = editField
        editField = nil
        if let field { field.window?.endEditing(for: field); field.removeFromSuperview() }
        title.stringValue = tab.title
        title.toolTip = tab.title
        title.setAccessibilityLabel(tab.title)
        toolTip = tab.title
        setAccessibilityLabel(tab.title)
        title.isHidden = tab.isPinned || isMinimal
    }
}

public enum CorralSidebarSpaceKind: String, Sendable { case allSpaces, favorites, workspace }

@MainActor
public struct CorralSidebarSpace: Identifiable, Sendable, Equatable {
    public static let allSpacesID = UUID(uuidString: "00000000-0000-0000-0000-000000000001")!
    public static let favoritesID = UUID(uuidString: "00000000-0000-0000-0000-000000000002")!
    public let id: UUID
    public var name: String
    public var workingCount: Int
    public var agentCount: Int
    public var kind: CorralSidebarSpaceKind
    /// A pinned directory leads the directory rows.
    public var isPinned: Bool
    public var isVirtual: Bool { kind != .workspace }
    public var isBranchWorkspace: Bool {
        name.lowercased().split(whereSeparator: { $0 == "/" || $0 == "\\" }).contains {
            $0 == "branch" || $0 == "feature" || $0.hasPrefix("branch-") || $0.hasPrefix("feature-")
        }
    }
    public init(id: UUID = UUID(), name: String, workingCount: Int = 0, agentCount: Int = 0, isVirtual: Bool = false, kind: CorralSidebarSpaceKind = .workspace, isPinned: Bool = false) {
        self.id = id; self.name = name; self.workingCount = workingCount; self.agentCount = agentCount; self.isPinned = isPinned
        self.kind = isVirtual ? (name == "收藏" ? .favorites : .allSpaces) : kind
    }
}

@MainActor
public struct CorralSidebarAgent: Identifiable, Sendable, Equatable {
    public let id: UUID
    public var name: String
    public var status: CorralStatusIndicatorView.Status
    public var provider: String?
    public var deviceName: String?
    public var spaceID: UUID?
    public var isFavorite: Bool
    public var isActive: Bool
    public var isClosing: Bool
    /// The real device-scoped session this row drags onto the stage.
    public var sessionID: SessionID?
    public init(id: UUID = UUID(), name: String, status: CorralStatusIndicatorView.Status = .idle, provider: String? = nil, deviceName: String? = nil, spaceID: UUID? = nil, isFavorite: Bool = false, isActive: Bool = false, isClosing: Bool = false, sessionID: SessionID? = nil) {
        self.id = id; self.name = name; self.status = status; self.provider = provider; self.deviceName = deviceName; self.spaceID = spaceID; self.isFavorite = isFavorite; self.isActive = isActive; self.isClosing = isClosing; self.sessionID = sessionID
    }
}

@MainActor
public final class CorralSidebarSession: Identifiable, Sendable {
    public let id: UUID
    public let name: String
    public init(id: UUID = UUID(), name: String) { self.id = id; self.name = name }
}

@MainActor
public final class CorralSidebarDevice: Identifiable, Sendable {
    public let id: UUID
    public let name: String
    public let sessions: [CorralSidebarSession]
    public let isOnline: Bool
    public init(id: UUID = UUID(), name: String, sessions: [CorralSidebarSession] = [], isOnline: Bool = false) { self.id = id; self.name = name; self.sessions = sessions; self.isOnline = isOnline }
}

/// Maps enabled context-menu items to AX custom actions so headless automation never needs a modal menu.
@MainActor
enum CorralAccessibilityMenuActions {
    static func actions(for menu: NSMenu?) -> [NSAccessibilityCustomAction]? {
        menu?.items.filter { !$0.isSeparatorItem && $0.isEnabled && $0.action != nil }.map { item in
            NSAccessibilityCustomAction(name: item.title) { NSApp.sendAction(item.action!, to: item.target, from: item) }
        }
    }
}

/// Sidebar row content: an AX button whose completed click or accessibility press opens/selects the row.
@MainActor
class CorralSidebarCellView: NSTableCellView {
    var onPress: (() -> Void)?
    var menuProvider: (() -> NSMenu?)?
    override func accessibilityPerformPress() -> Bool { performPress() }
    private func performPress() -> Bool {
        guard let onPress else { return false }
        onPress()
        return true
    }
    override func accessibilityPerformShowMenu() -> Bool {
        guard let menu = menuProvider?() else { return false }
        menu.popUp(positioning: nil, at: NSPoint(x: 0, y: bounds.maxY), in: self); return true
    }
    override func accessibilityCustomActions() -> [NSAccessibilityCustomAction]? { CorralAccessibilityMenuActions.actions(for: menuProvider?()) }
}

/// Draws `.spaces-row` / `.agents-row` backgrounds inside the sidebar card: both lists inset 8pt with a 7pt radius,
/// agents keep their 2px vertical gap; ink/white alphas read on the glass. Only the active session and the pointer mark
/// a row: a session other Tabs show looks like one no Tab shows.
@MainActor
final class CorralSidebarRowView: NSTableRowView {
    var isAgentRow = false
    var isActive = false
    private var isHovered = false { didSet { needsDisplay = true; revealHoverControls() } }
    override var isSelected: Bool { didSet { revealHoverControls() } }
    var backgroundRect: NSRect { bounds.insetBy(dx: 8, dy: isAgentRow ? 2 : 0) }
    var backgroundRadius: CGFloat { 7 }
    var fillColor: NSColor? {
        // While sessions are picked the selection shows the picks alone.
        if isSelected || (isActive && (superview as? CorralAgentTableView)?.isPicking != true) { return CorralAestheticTokens.sidebarRowSelected }
        return isHovered ? CorralAestheticTokens.sidebarRowHover : nil
    }
    override func drawBackground(in dirtyRect: NSRect) {
        guard let color = fillColor else { return }
        color.setFill()
        NSBezierPath(roundedRect: backgroundRect, xRadius: backgroundRadius, yRadius: backgroundRadius).fill()
    }
    func animateFavoritePin() {
        wantsLayer = true
        guard let layer else { return }
        let pulse = CALayer()
        pulse.frame = backgroundRect
        pulse.cornerRadius = backgroundRadius
        pulse.backgroundColor = CorralAestheticTokens.warning.withAlphaComponent(0.2).cgColor
        pulse.opacity = 0
        layer.insertSublayer(pulse, at: 0)
        let animation = CAKeyframeAnimation(keyPath: "opacity")
        animation.values = [0, 0.55, 0]
        animation.keyTimes = [0, 0.2, 1]
        animation.duration = 0.38
        animation.timingFunction = CAMediaTimingFunction(controlPoints: 0.2, 0.8, 0.2, 1)
        pulse.add(animation, forKey: "favorite-pin-highlight")
        DispatchQueue.main.asyncAfter(deadline: .now() + animation.duration + 0.03) { [weak pulse] in
            pulse?.removeFromSuperlayer()
        }
    }
    override func drawSelection(in dirtyRect: NSRect) {}
    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self, userInfo: nil))
    }
    override func mouseEntered(with event: NSEvent) { isHovered = true }
    override func mouseExited(with event: NSEvent) { isHovered = false }
    override func didAddSubview(_ subview: NSView) { super.didAddSubview(subview); revealHoverControls() }
    /// `.spaces-row-add` is only visible on hover or selection.
    private func revealHoverControls() {
        let visible = isHovered || isSelected
        func walk(_ view: NSView) { for child in view.subviews { if child.identifier?.rawValue.hasPrefix(Self.hoverControlPrefix) == true { child.alphaValue = visible ? 1 : 0 }; walk(child) } }
        walk(self)
    }
    static let hoverControlPrefix = "hover:"
}

@MainActor
final class CorralSidebarSectionHeader: NSView {
    private let chevron = NSImageView()
    private let titleLabel = NSTextField(labelWithString: "")
    private let workingIndicator = CorralStatusIndicatorView()
    var onToggle: (() -> Void)?
    private(set) var isExpanded = true
    /// A section that cannot fold shows no chevron, and a click on its header does nothing.
    var isFoldable = true { didSet { chevron.isHidden = !isFoldable } }
    /// `.sidebar-group-head` padding 14px 20px 4px around a 20px `.sidebar-group-btn`.
    static let height: CGFloat = 38
    /// `accessory` is a control at the trailing end, on the title's line; the folded-section indicator sits just before it.
    init(title: String, accessory: NSView? = nil) {
        super.init(frame: .zero)
        chevron.image = CorralLegacyIcon.image(.chevronDown, size: 11)
        chevron.contentTintColor = CorralAestheticTokens.textMuted
        chevron.translatesAutoresizingMaskIntoConstraints = false
        titleLabel.stringValue = title
        titleLabel.font = .systemFont(ofSize: 12, weight: .semibold)
        titleLabel.textColor = CorralAestheticTokens.textMuted
        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        titleLabel.translatesAutoresizingMaskIntoConstraints = false
        workingIndicator.status = .working
        workingIndicator.isHidden = true
        workingIndicator.translatesAutoresizingMaskIntoConstraints = false
        addSubview(chevron); addSubview(titleLabel); addSubview(workingIndicator)
        if let accessory {
            accessory.translatesAutoresizingMaskIntoConstraints = false
            addSubview(accessory)
            NSLayoutConstraint.activate([
                accessory.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -14), accessory.centerYAnchor.constraint(equalTo: titleLabel.centerYAnchor),
                accessory.widthAnchor.constraint(equalToConstant: 22), accessory.heightAnchor.constraint(equalToConstant: 22)
            ])
        }
        NSLayoutConstraint.activate([
            chevron.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 20), chevron.centerYAnchor.constraint(equalTo: titleLabel.centerYAnchor), chevron.widthAnchor.constraint(equalToConstant: 11), chevron.heightAnchor.constraint(equalToConstant: 11),
            titleLabel.leadingAnchor.constraint(equalTo: chevron.trailingAnchor, constant: 4), titleLabel.trailingAnchor.constraint(lessThanOrEqualTo: workingIndicator.leadingAnchor, constant: -8), titleLabel.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -6),
            accessory.map { workingIndicator.trailingAnchor.constraint(equalTo: $0.leadingAnchor, constant: -6) } ?? workingIndicator.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -20), workingIndicator.centerYAnchor.constraint(equalTo: titleLabel.centerYAnchor), workingIndicator.widthAnchor.constraint(equalToConstant: 6), workingIndicator.heightAnchor.constraint(equalToConstant: 6)
        ])
        toolTip = title
    }
    required init?(coder: NSCoder) { nil }
    var title: String { titleLabel.stringValue }
    var titleFrame: NSRect { titleLabel.frame }
    func setTitle(_ title: String) { titleLabel.stringValue = title; toolTip = title }
    func update(isExpanded: Bool, hasWorking: Bool) {
        self.isExpanded = isExpanded
        workingIndicator.isHidden = isExpanded || !hasWorking
        // Rotating an Auto Layout-owned view shifted it 11pt left on every fold; swapping the glyph moves nothing.
        chevron.image = CorralLegacyIcon.image(isExpanded ? .chevronDown : .chevronRight, size: 11)
    }
    func refreshTheme() {
        chevron.contentTintColor = CorralAestheticTokens.textMuted
        titleLabel.textColor = CorralAestheticTokens.textMuted
    }
    override func mouseDown(with event: NSEvent) { if isFoldable { onToggle?() } }
}

/// Spaces rows open their context menu on right-click; selecting a Space stays a left-click choice.
@MainActor
final class CorralSpacesTableView: NSTableView {
    var contextMenuForRow: ((Int) -> NSMenu?)?
    override func menu(for event: NSEvent) -> NSMenu? {
        let row = self.row(at: convert(event.locationInWindow, from: nil))
        return row >= 0 ? contextMenuForRow?(row) : nil
    }
}

/// One gesture owner for the Agents list. A press that sweeps up or down onto another row inside the list's own column
/// picks the rows it spans (at most `pickLimit`) and stays a sweep to the end of the drag; a press that leaves the column
/// to the right while still on its own row drags that one card out to the stage. While sessions are picked a click
/// toggles a row, a click on no row ends picking, and a right-click offers what to do with the picks.
@MainActor
final class CorralAgentTableView: NSTableView {
    static let pickLimit = 5
    /// The workspace sidebar picks; other hosts of this table only open and drag out.
    var allowsPicking = false
    var sessionIDForRow: ((Int) -> SessionID?)?
    var contextMenuForRow: ((Int) -> NSMenu?)?
    /// The menu while sessions are picked, wherever the right-click lands.
    var pickedContextMenu: (() -> NSMenu?)?
    var onAgentClick: ((SessionID, SessionOpenGesture) -> Void)?
    var onPicksChanged: (() -> Void)?
    /// Hands a dragged-out card to AppKit's drag session; the acceptance driver records it instead.
    lazy var beginSessionDrag: (SessionID, NSDraggingItem, NSEvent) -> Void = { [unowned self] _, item, event in
        self.beginDraggingSession(with: [item], event: event, source: self)
    }
    private(set) var picked: Set<SessionID> = []
    var isPicking: Bool { !picked.isEmpty }
    /// The picks top to bottom, as the list shows them.
    var pickedInListOrder: [SessionID] { (0..<numberOfRows).compactMap { sessionIDForRow?($0) }.filter(picked.contains) }
    private var pressedSessionID: SessionID?
    private var pressedRow = -1
    private var pressedGesture: SessionOpenGesture = .singleClick
    private var pressEvent: NSEvent?
    private var didDrag = false
    private var dragging = false
    private var sweeping = false
    /// A press on a row, or the drag it became, is still in progress.
    var isTrackingPress: Bool { pressEvent != nil }

    func setPicked(_ sessions: Set<SessionID>) {
        guard sessions != picked else { return }
        picked = sessions
        onPicksChanged?()
    }

    override func menu(for event: NSEvent) -> NSMenu? {
        if isPicking { return pickedContextMenu?() }
        let row = self.row(at: convert(event.locationInWindow, from: nil))
        guard row >= 0, let menu = contextMenuForRow?(row) else { return nil }
        selectRowIndexes(IndexSet(integer: row), byExtendingSelection: false)
        return menu
    }

    override func mouseDown(with event: NSEvent) {
        let row = self.row(at: convert(event.locationInWindow, from: nil))
        pressedRow = row
        pressedSessionID = row >= 0 ? sessionIDForRow?(row) : nil
        pressedGesture = event.clickCount >= 2 ? .doubleClick : .singleClick
        pressEvent = event
        didDrag = false
        dragging = false
        sweeping = false
        // Agent rows have coordinator-owned selection. NSTableView's nested drag tracking
        // consumes mouse-up; let this one gesture owner dispatch both clicks and drags.
    }

    override func mouseDragged(with event: NSEvent) {
        guard let pressEvent, !dragging else { return }
        let origin = pressEvent.locationInWindow, point = event.locationInWindow
        if hypot(point.x - origin.x, point.y - origin.y) > 4 { didDrag = true }
        let row = self.row(at: convert(point, from: nil))
        if sweeping {
            if row >= 0 { sweep(to: row) }
            return
        }
        guard let sessionID = pressedSessionID, didDrag else { return }
        let columnView = enclosingScrollView ?? self, column = columnView.convert(columnView.bounds, to: nil)
        if point.x >= column.maxX {
            dragOut(sessionID, from: origin, with: event)
        } else if allowsPicking, point.x >= column.minX, row >= 0, row != pressedRow {
            sweeping = true
            sweep(to: row)
        }
    }

    /// The pressed row and the rows toward `row`, at most `pickLimit` of them.
    private func sweep(to row: Int) {
        let rows = row >= pressedRow ? pressedRow...min(row, pressedRow + Self.pickLimit - 1) : max(row, pressedRow - Self.pickLimit + 1)...pressedRow
        setPicked(Set(rows.compactMap { sessionIDForRow?($0) }))
    }

    private func dragOut(_ sessionID: SessionID, from origin: NSPoint, with event: NSEvent) {
        dragging = true
        let writer = NSPasteboardItem()
        writer.setString(sessionID.rawValue, forType: CorralWorkspaceStageView.sessionPasteboardType)
        let row = self.row(at: convert(origin, from: nil))
        let rect = rect(ofRow: row)
        let image = NSImage(size: rect.size)
        if let bitmap = bitmapImageRepForCachingDisplay(in: rect) {
            cacheDisplay(in: rect, to: bitmap)
            image.addRepresentation(bitmap)
        }
        let item = NSDraggingItem(pasteboardWriter: writer)
        item.setDraggingFrame(rect, contents: image)
        beginSessionDrag(sessionID, item, event)
    }

    override func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation {
        context == .withinApplication ? .move : []
    }

    /// The drag session consumes the release, so no mouse-up follows; the press ends here.
    override func draggingSession(_ session: NSDraggingSession, endedAt screenPoint: NSPoint, operation: NSDragOperation) {
        super.draggingSession(session, endedAt: screenPoint, operation: operation)
        pressedSessionID = nil
        pressEvent = nil
        pressedGesture = .singleClick
        didDrag = false
        dragging = false
        sweeping = false
    }

    override func mouseUp(with event: NSEvent) {
        let row = self.row(at: convert(event.locationInWindow, from: nil))
        let releasedSessionID = row >= 0 ? sessionIDForRow?(row) : nil
        let downSessionID = pressedSessionID
        let gesture = pressedGesture
        let wasDragged = didDrag, wasSweep = sweeping
        pressedSessionID = nil
        pressEvent = nil
        pressedGesture = .singleClick
        didDrag = false
        dragging = false
        sweeping = false
        guard !wasSweep else { return }
        guard isPicking else { return dispatchClickIfCompleted(from: downSessionID, to: releasedSessionID, wasDragged: wasDragged, gesture: gesture) }
        // The second click of a double-click does not undo the first.
        guard !wasDragged, gesture == .singleClick, downSessionID == releasedSessionID else { return }
        guard let releasedSessionID else { return setPicked([]) }
        if picked.contains(releasedSessionID) { setPicked(picked.subtracting([releasedSessionID])) }
        else if picked.count < Self.pickLimit { setPicked(picked.union([releasedSessionID])) }
    }

    func dispatchClickIfCompleted(from pressedSessionID: SessionID?, to releasedSessionID: SessionID?, wasDragged: Bool, gesture: SessionOpenGesture = .singleClick) {
        guard !wasDragged, let pressedSessionID, pressedSessionID == releasedSessionID else { return }
        onAgentClick?(pressedSessionID, gesture)
    }
}

@MainActor
private final class SidebarTableData: NSObject, NSTableViewDataSource, NSTableViewDelegate {
    enum Kind { case spaces, agents }
    let kind: Kind
    weak var sidebar: CorralSidebarView?
    var spaces: [CorralSidebarSpace] = []
    var agents: [CorralSidebarAgent] = []
    var controllers: [UUID: SessionContextMenuController] = [:]
    init(_ kind: Kind) { self.kind = kind }
    func numberOfRows(in tableView: NSTableView) -> Int { kind == .spaces ? spaces.count : agents.count }
    func tableView(_ tableView: NSTableView, heightOfRow row: Int) -> CGFloat { kind == .spaces ? CorralSidebarView.spaceRowHeight : CorralSidebarView.agentRowHeight }
    func tableView(_ tableView: NSTableView, rowViewForRow row: Int) -> NSTableRowView? {
        let rowView = CorralSidebarRowView()
        rowView.isAgentRow = kind == .agents
        if kind == .agents, agents.indices.contains(row) { rowView.isActive = agents[row].isActive }
        return rowView
    }
    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        let cell = CorralSidebarCellView()
        cell.setAccessibilityElement(true)
        cell.setAccessibilityRole(.button)
        if kind == .spaces, spaces.indices.contains(row) {
            let space = spaces[row]
            cell.setAccessibilityIdentifier("corral.sidebar.space"); cell.setAccessibilityLabel(space.name)
            cell.onPress = { [weak self] in self?.sidebar?.selectSpace(id: space.id) }
            cell.menuProvider = { [weak self] in self?.sidebar?.spaceContextMenu(for: space.id) }
        } else if agents.indices.contains(row) {
            let agent = agents[row]
            cell.setAccessibilityIdentifier("corral.sidebar.agent"); cell.setAccessibilityLabel(agent.name)
            cell.onPress = { [weak self] in self?.sidebar?.handleAgentAccessibilityPress(id: agent.id) }
            cell.menuProvider = { [weak self] in self?.sidebar?.agentContextMenu(for: agent.id) }
        }
        let rowStack = NSStackView()
        rowStack.orientation = .horizontal; rowStack.alignment = .centerY; rowStack.spacing = 10; rowStack.translatesAutoresizingMaskIntoConstraints = false
        let contentInset: CGFloat
        if kind == .spaces {
            // `.spaces-row`: 10px list padding + 10px row padding, 13.5px text, counts pushed right.
            contentInset = 20
            let space = spaces[row]
            let isSelected = space.id == sidebar?.selectedSpaceID
            let iconName: CorralLegacyIcon = switch space.kind { case .allSpaces: .grid; case .favorites: .star; case .workspace: space.isBranchWorkspace ? .gitBranch : .folder }
            let icon = NSImageView(image: CorralLegacyIcon.image(iconName, size: 15) ?? NSImage())
            icon.contentTintColor = space.kind == .favorites ? CorralAestheticTokens.warning : CorralAestheticTokens.icon
            let label = NSTextField(labelWithString: space.name)
            label.font = .systemFont(ofSize: 13.5, weight: isSelected ? .semibold : .regular); label.textColor = CorralAestheticTokens.text
            label.lineBreakMode = .byTruncatingTail; label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal); label.setContentHuggingPriority(.init(1), for: .horizontal)
            rowStack.addArrangedSubview(icon); rowStack.addArrangedSubview(label)
            if space.isPinned {
                let pin = NSImageView(image: CorralLegacyIcon.image(.pin, size: 11) ?? NSImage())
                pin.contentTintColor = CorralAestheticTokens.textMuted
                pin.identifier = NSUserInterfaceItemIdentifier("corral.sidebar.space.pinned"); pin.setAccessibilityLabel("已固定")
                rowStack.addArrangedSubview(pin)
            }
            if space.kind == .workspace {
                let add = NSButton(title: "", target: sidebar, action: #selector(CorralSidebarView.createAgentForSpaceButton(_:)))
                add.image = CorralLegacyIcon.image(.plus, size: 13, tint: CorralAestheticTokens.icon); add.imagePosition = .imageOnly; add.imageScaling = .scaleProportionallyDown
                add.isBordered = false; add.contentTintColor = CorralAestheticTokens.icon; add.toolTip = "在 \(space.name) 中新建 Agent"; add.setAccessibilityLabel(add.toolTip ?? "新建 Agent")
                add.identifier = NSUserInterfaceItemIdentifier(CorralSidebarRowView.hoverControlPrefix + space.id.uuidString); add.alphaValue = 0; add.translatesAutoresizingMaskIntoConstraints = false
                add.widthAnchor.constraint(equalToConstant: 20).isActive = true; add.heightAnchor.constraint(equalToConstant: 20).isActive = true
                rowStack.addArrangedSubview(add)
            }
            if space.workingCount > 0 {
                let working = CorralStatusIndicatorView(); working.status = .working; working.translatesAutoresizingMaskIntoConstraints = false
                working.widthAnchor.constraint(equalToConstant: 6).isActive = true; working.heightAnchor.constraint(equalToConstant: 6).isActive = true
                rowStack.addArrangedSubview(working); rowStack.setCustomSpacing(6, after: working)
            }
            let workingCount = NSTextField(labelWithString: "\(space.workingCount)")
            workingCount.font = .monospacedDigitSystemFont(ofSize: 12, weight: space.workingCount > 0 ? .semibold : .regular); workingCount.textColor = space.workingCount > 0 ? CorralAestheticTokens.success : CorralAestheticTokens.textMuted
            let totalCount = NSTextField(labelWithString: "\(space.agentCount)")
            totalCount.font = .monospacedDigitSystemFont(ofSize: 12, weight: .regular); totalCount.textColor = CorralAestheticTokens.textMuted
            rowStack.addArrangedSubview(workingCount); rowStack.setCustomSpacing(8, after: workingCount); rowStack.addArrangedSubview(totalCount)
        } else {
            // `.agents-row`: 10px list padding + 2px border + 12px row padding, 8px dot, 13.5px medium title.
            contentInset = 24
            let agent = agents[row]
            let status = CorralStatusIndicatorView(); status.status = agent.status; status.translatesAutoresizingMaskIntoConstraints = false
            status.widthAnchor.constraint(equalToConstant: 8).isActive = true; status.heightAnchor.constraint(equalToConstant: 8).isActive = true
            let name = NSTextField(labelWithString: agent.name); name.font = .systemFont(ofSize: 13.5, weight: agent.isActive ? .semibold : .medium); name.textColor = CorralAestheticTokens.text; name.lineBreakMode = .byTruncatingTail
            name.setContentCompressionResistancePriority(.defaultLow, for: .horizontal); name.setContentHuggingPriority(.init(1), for: .horizontal)
            rowStack.addArrangedSubview(status)
            if let provider = agent.provider { rowStack.addArrangedSubview(CorralProviderIconView(provider: provider, size: 18, active: agent.status == .working || agent.status == .blocked)) }
            rowStack.addArrangedSubview(name)
            var marks: [NSView] = []
            func mark(_ icon: CorralLegacyIcon, _ tint: NSColor) -> NSImageView { let view = NSImageView(image: CorralLegacyIcon.image(icon, size: 12) ?? NSImage()); view.contentTintColor = tint; return view }
            if agent.status == .done { marks.append(mark(.check, CorralAestheticTokens.success)) }
            if agent.isFavorite { marks.append(mark(.star, CorralAestheticTokens.warning)) }
            if let device = agent.deviceName {
                let badge = CorralDeviceBadgeView(); badge.configure(deviceName: device, deviceCount: sidebar?.devices.count ?? 0)
                marks.append(badge)
            }
            for mark in marks { rowStack.addArrangedSubview(mark); rowStack.setCustomSpacing(5, after: mark) }
            cell.alphaValue = agent.isClosing ? 0.4 : 1
        }
        cell.addSubview(rowStack)
        NSLayoutConstraint.activate([rowStack.leadingAnchor.constraint(equalTo: cell.leadingAnchor, constant: contentInset), rowStack.trailingAnchor.constraint(equalTo: cell.trailingAnchor, constant: -contentInset), rowStack.topAnchor.constraint(equalTo: cell.topAnchor), rowStack.bottomAnchor.constraint(equalTo: cell.bottomAnchor)])
        return cell
    }
    func tableViewSelectionDidChange(_ notification: Notification) {
        guard let table = notification.object as? NSTableView else { return }
        if kind == .spaces, spaces.indices.contains(table.selectedRow) { sidebar?.selectSpace(spaces[table.selectedRow]) }
        // Agent active/highlight state is coordinator-owned; row clicks only emit an intent after mouse-up.
    }
    func tableView(_ tableView: NSTableView, shouldSelectRow row: Int) -> Bool { kind == .spaces }
    func agentClicked(sessionID: SessionID, gesture: SessionOpenGesture) { sidebar?.handleAgentRowClick(sessionID: sessionID, gesture: gesture) }
    func tableView(_ tableView: NSTableView, pasteboardWriterForRow row: Int) -> (any NSPasteboardWriting)? {
        guard kind == .agents, agents.indices.contains(row), let sessionID = agents[row].sessionID else { return nil }
        let item = NSPasteboardItem()
        item.setString(sessionID.rawValue, forType: CorralWorkspaceStageView.sessionPasteboardType)
        return item
    }
}

extension CorralSidebarView: NSMenuItemValidation {
    public func validateMenuItem(_ item: NSMenuItem) -> Bool {
        item.action == #selector(openPickedSideBySide(_:)) ? canOpen(item) : true
    }
}

/// Reports a viewport resize with the distance from the bottom edge it had before, so bottom-up lists keep it.
@MainActor
private final class CorralSidebarScrollView: NSScrollView {
    var onResize: ((_ bottomDistance: CGFloat) -> Void)?
    /// A press on the list's empty space outside its rows: the inset above a short bottom-up list.
    var onBlankPress: (() -> Void)?
    /// That space is the bare clip view; presses there come here, and count in an inactive window as the rows' do.
    override func hitTest(_ point: NSPoint) -> NSView? {
        let hit = super.hitTest(point)
        return hit === contentView ? self : hit
    }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) {
        onBlankPress?()
        super.mouseDown(with: event)
    }
    /// The content below the viewport; a list that has not been laid out yet starts at its anchored edge.
    var bottomDistance: CGFloat {
        guard frame.height > 0, let document = documentView else { return 0 }
        return max(0, document.frame.height - contentView.bounds.maxY)
    }
    override func setFrameSize(_ newSize: NSSize) {
        let distance = bottomDistance, resized = newSize.height != frame.height
        super.setFrameSize(newSize)
        if resized { onResize?(distance) }
    }
}

@MainActor
public final class CorralSidebarView: NSView {
    public let spacesTable: NSTableView = CorralSpacesTableView()
    public let agentsTable: NSTableView = CorralAgentTableView()
    public let deviceBadgeView = CorralDeviceBadgeView()
    public let devicesButton = NSButton(title: "设备", target: nil, action: nil)
    public let settingsButton = CorralSettingsButton()
    public var onSettings: (() -> Void)?
    public var onCreateAgent: ((UUID?) -> Void)?
    public var onCreateSpace: (() -> Void)?
    public var onSelectSpace: ((UUID) -> Void)?
    public var onSetSpacePinned: ((UUID, Bool) -> Void)?
    public var onSelectAgent: ((SessionID, SessionOpenGesture) -> Void)?
    public var onToggleFavorite: ((UUID, Bool) -> Void)?
    public var onRenameAgent: ((UUID) -> Void)?
    public var onOpenAgent: ((UUID) -> Void)?
    public var onCloseAgent: ((UUID) -> Void)?
    /// "添加到当前标签页" is offered only for a session the active Tab does not show yet.
    public var canAddAgentToCurrentTab: ((UUID) -> Bool)?
    public var onAddAgentToCurrentTab: ((UUID) -> Void)?
    /// Opens picked sessions side by side, left to right, in a new Tab; `canOpenSideBySide` says whether that many
    /// columns fit the stage. The host checks the fit again when it commits, and calls `endPicking()` once the Tab exists.
    public var onOpenSideBySide: (([SessionID]) -> Void)?
    public var canOpenSideBySide: ((Int) -> Bool)?
    /// Sessions picked by a sweep up or down the Agents list, then toggled by clicks, in list order; at most five.
    public var pickedSessionIDs: [SessionID] { pickTable?.pickedInListOrder ?? [] }
    private var pickTable: CorralAgentTableView? { agentsTable as? CorralAgentTableView }
    public var onToggleDevices: (() -> Void)?
    public private(set) var spaces: [CorralSidebarSpace] = []
    public private(set) var agents: [CorralSidebarAgent] = []
    public private(set) var devices: [CorralSidebarDevice] = []
    public private(set) var selectedSpaceID = CorralSidebarSpace.allSpacesID
    public private(set) var spacesExpanded = true
    public private(set) var agentsExpanded = true
    /// One direction for both lists; bottom-up is the exact mirror of top-down, anchored to the bottom edge.
    public private(set) var order: SidebarOrder = .topDown
    /// The Agents header and list when the sidebar shows two columns; the host puts it in the second card.
    public let sessionColumn = NSView()
    /// Two columns give each list its own full-height card. Folds are suspended there: both sections show,
    /// and `spacesExpanded` / `agentsExpanded` keep the one-column choice for when it returns.
    public private(set) var isTwoColumn = false
    private var showsSpaces: Bool { spacesExpanded || isTwoColumn }
    private var showsAgents: Bool { agentsExpanded || isTwoColumn }
    private let spaceData = SidebarTableData(.spaces)
    private let agentData = SidebarTableData(.agents)
    /// Brings All Spaces back into view at the list's anchored edge; its arrow points there.
    private let spacesJumpButton = CorralGlyphButton(glyph: .arrowUp, size: 12, label: "回到 Spaces 顶部")
    private lazy var spacesHeader = CorralSidebarSectionHeader(title: "Spaces", accessory: spacesJumpButton)
    private let agentsHeader = CorralSidebarSectionHeader(title: "Agents")
    private let spacesScroll = CorralSidebarScrollView()
    private let agentsScroll = CorralSidebarScrollView()
    private var contextMenuControllers: [UUID: SessionContextMenuController] = [:]
    private var allAgents: [CorralSidebarAgent] = []
    private let footerBorder = NSView()
    private var stack: NSStackView!
    private var spacesHeight: NSLayoutConstraint!
    private var agentsHeight: NSLayoutConstraint!
    public static let spaceRowHeight: CGFloat = 32
    public static let agentRowHeight: CGFloat = 34
    public static let spacesMaximumHeight: CGFloat = 288
    public static let footerHeight: CGFloat = 44

    public override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        // The sidebar card's material and tint show through the content.
        wantsLayer = true
        spaceData.sidebar = self; agentData.sidebar = self
        configureTable(spacesTable, data: spaceData); configureTable(agentsTable, data: agentData)
        configureScroll(spacesScroll, table: spacesTable); configureScroll(agentsScroll, table: agentsTable)
        agentsScroll.onBlankPress = { [weak self] in self?.pickTable?.setPicked([]) }
        NotificationCenter.default.addObserver(self, selector: #selector(windowResized(_:)), name: NSWindow.didResizeNotification, object: nil)
        spacesHeader.onToggle = { [weak self] in self?.setSpacesExpanded(!(self?.spacesExpanded ?? true)) }
        spacesJumpButton.setAccessibilityIdentifier("corral.sidebar.spaces.jumpToHead")
        spacesJumpButton.target = self; spacesJumpButton.action = #selector(jumpToAllSpaces)
        agentsHeader.onToggle = { [weak self] in self?.setAgentsExpanded(!(self?.agentsExpanded ?? true)) }
        // The host card shares the footer with the fixed-size settings target.
        let footer = NSView()
        footerBorder.wantsLayer = true; footerBorder.layer?.backgroundColor = CorralAestheticTokens.sidebarFooterSeparator.cgColor; footerBorder.translatesAutoresizingMaskIntoConstraints = false
        devicesButton.title = "查看所有主机"
        devicesButton.target = self; devicesButton.action = #selector(toggleDevices); devicesButton.image = CorralLegacyIcon.image(.layers, size: 15, tint: CorralAestheticTokens.text); devicesButton.imagePosition = .imageLeading; devicesButton.imageHugsTitle = true
        devicesButton.font = .systemFont(ofSize: 13, weight: .semibold); devicesButton.isBordered = false; devicesButton.contentTintColor = CorralAestheticTokens.text; devicesButton.setAccessibilityLabel("查看所有主机"); devicesButton.setAccessibilityIdentifier("corral.sidebar.devices"); devicesButton.wantsLayer = true; devicesButton.layer?.backgroundColor = CorralAestheticTokens.sidebarButtonFill.cgColor; devicesButton.layer?.cornerRadius = 7; devicesButton.layer?.borderWidth = 1; devicesButton.layer?.borderColor = CorralAestheticTokens.sidebarButtonRing.cgColor; devicesButton.translatesAutoresizingMaskIntoConstraints = false
        settingsButton.setAccessibilityIdentifier("corral.sidebar.settings")
        settingsButton.target = self; settingsButton.action = #selector(openSettings); settingsButton.translatesAutoresizingMaskIntoConstraints = false
        for view in [footerBorder, devicesButton, settingsButton] { footer.addSubview(view) }
        NSLayoutConstraint.activate([
            footerBorder.leadingAnchor.constraint(equalTo: footer.leadingAnchor, constant: 8), footerBorder.trailingAnchor.constraint(equalTo: footer.trailingAnchor, constant: -8), footerBorder.topAnchor.constraint(equalTo: footer.topAnchor), footerBorder.heightAnchor.constraint(equalToConstant: 1),
            devicesButton.leadingAnchor.constraint(equalTo: footer.leadingAnchor, constant: 8), devicesButton.centerYAnchor.constraint(equalTo: footer.centerYAnchor), devicesButton.trailingAnchor.constraint(equalTo: settingsButton.leadingAnchor, constant: -4), devicesButton.heightAnchor.constraint(equalToConstant: 32),
            settingsButton.trailingAnchor.constraint(equalTo: footer.trailingAnchor, constant: -8), settingsButton.centerYAnchor.constraint(equalTo: footer.centerYAnchor), settingsButton.widthAnchor.constraint(equalToConstant: 32), settingsButton.heightAnchor.constraint(equalToConstant: 32)
        ])
        let spacer = NSView()
        stack = NSStackView(views: [spacesHeader, spacesScroll, agentsHeader, agentsScroll, spacer, footer])
        stack.orientation = .vertical; stack.alignment = .width; stack.distribution = .fill; stack.spacing = 0; stack.translatesAutoresizingMaskIntoConstraints = false
        stack.setClippingResistancePriority(.defaultLow, for: .vertical)
        addSubview(stack)
        spacesHeight = spacesScroll.heightAnchor.constraint(equalToConstant: 0)
        agentsHeight = agentsScroll.heightAnchor.constraint(equalToConstant: 0)
        let spacerFill = spacer.heightAnchor.constraint(equalToConstant: 10_000)
        spacerFill.priority = .defaultLow
        NSLayoutConstraint.activate([
            footer.widthAnchor.constraint(equalTo: widthAnchor),
            spacesHeader.heightAnchor.constraint(equalToConstant: CorralSidebarSectionHeader.height), agentsHeader.heightAnchor.constraint(equalToConstant: CorralSidebarSectionHeader.height),
            spacesHeight, agentsHeight, spacerFill, footer.heightAnchor.constraint(equalToConstant: Self.footerHeight),
            stack.leadingAnchor.constraint(equalTo: leadingAnchor), stack.trailingAnchor.constraint(equalTo: trailingAnchor), stack.topAnchor.constraint(equalTo: topAnchor), stack.bottomAnchor.constraint(equalTo: bottomAnchor)
        ])
        setSpaces([])
        setDevices([])
    }

    public override func layout() {
        updateScrollHeights()
        super.layout()
        sizeDocumentView(spacesTable, in: spacesScroll, bottomDistance: spacesScroll.bottomDistance)
        sizeDocumentView(agentsTable, in: agentsScroll, bottomDistance: agentsScroll.bottomDistance)
    }
    private func updateScrollHeights() {
        if isTwoColumn {
            // Spaces fills its card above the footer; Agents fills the second card, which is exactly as tall, below its header.
            let spaces = max(0, bounds.height - CorralSidebarSectionHeader.height - Self.footerHeight), agents = max(0, bounds.height - CorralSidebarSectionHeader.height)
            if spacesHeight.constant != spaces { spacesHeight.constant = spaces }
            if agentsHeight.constant != agents { agentsHeight.constant = agents }
            return
        }
        let available = max(0, bounds.height - 2 * CorralSidebarSectionHeader.height - Self.footerHeight)
        let minimumAgentsSpace = agentsExpanded ? min(2 * Self.agentRowHeight, available) : 0
        let spacesLimit = max(0, available - minimumAgentsSpace)
        let spacesContentHeight = CGFloat(spaces.count) * Self.spaceRowHeight
        let spacesHeightValue = spacesExpanded ? min(spacesContentHeight, Self.spacesMaximumHeight, spacesLimit) : 0
        let agentsHeightValue = agentsExpanded ? max(0, available - spacesHeightValue) : 0
        if spacesHeight.constant != spacesHeightValue { spacesHeight.constant = spacesHeightValue }
        if agentsHeight.constant != agentsHeightValue { agentsHeight.constant = agentsHeightValue }
    }
    public required init?(coder: NSCoder) { fatalError("CorralSidebarView is created programmatically") }
    public convenience init(devices: [CorralSidebarDevice]) { self.init(frame: .zero); setDevices(devices) }
    public func setSpaces(_ spaces: [CorralSidebarSpace]) {
        let previous = self.spaces
        let workspaces = spaces.filter { $0.kind == .workspace && !$0.isVirtual }
        // Pinned directories lead; each group keeps the caller's (alphabetical) order.
        let topDown = [
            CorralSidebarSpace(id: CorralSidebarSpace.allSpacesID, name: "All Spaces", kind: .allSpaces),
            CorralSidebarSpace(id: CorralSidebarSpace.favoritesID, name: "收藏", kind: .favorites)
        ] + workspaces.filter(\.isPinned) + workspaces.filter { !$0.isPinned }
        self.spaces = order == .bottomUp ? topDown.reversed() : topDown
        applyAgentCounts()
        guard self.spaces != previous else { return }
        let distance = spacesScroll.bottomDistance
        spaceData.spaces = self.spaces
        let selectionWasRemoved = !self.spaces.contains { $0.id == selectedSpaceID }
        if selectionWasRemoved { selectedSpaceID = CorralSidebarSpace.allSpacesID }
        let previousIDs = previous.map(\.id), currentIDs = self.spaces.map(\.id)
        if previousIDs != currentIDs, previousIDs.count == currentIDs.count, Set(previousIDs) == Set(currentIDs) {
            // A pin toggle slides the rows like a favorite toggle; only the rows whose content changed redraw.
            animateRowMoves(in: spacesTable, from: previousIDs, to: currentIDs)
            let previousByID = Dictionary(uniqueKeysWithValues: previous.map { ($0.id, $0) })
            let changed = IndexSet(self.spaces.indices.filter { previousByID[self.spaces[$0].id] != self.spaces[$0] })
            spacesTable.reloadData(forRowIndexes: changed, columnIndexes: IndexSet(integer: 0))
        } else {
            spacesTable.reloadData()
        }
        updateScrollHeights()
        sizeDocumentView(spacesTable, in: spacesScroll, bottomDistance: distance)
        if let index = self.spaces.firstIndex(where: { $0.id == selectedSpaceID }) { spacesTable.selectRowIndexes(IndexSet(integer: index), byExtendingSelection: false) }
        refreshVisibleAgents()
        updateSectionHeaders()
        if selectionWasRemoved { onSelectSpace?(selectedSpaceID) }
    }
    public func agentContextMenu(for id: UUID) -> NSMenu? {
        guard let agent = agents.first(where: { $0.id == id }) else { return nil }
        let controller = SessionContextMenuBuilder.makeMenu(for: agent.id, isFavorite: agent.isFavorite,
            onAddToCurrentTab: canAddAgentToCurrentTab?(id) == true ? { [weak self] id in self?.onAddAgentToCurrentTab?(id) } : nil,
            onFavorite: { [weak self] id, value in self?.onToggleFavorite?(id, value) },
            onClose: { [weak self] id in self?.onCloseAgent?(id) })
        contextMenuControllers[id] = controller
        return controller.menu
    }
    public func spaceContextMenu(for id: UUID) -> NSMenu? {
        guard let space = spaces.first(where: { $0.id == id && $0.kind == .workspace }) else { return nil }
        let menu = NSMenu(title: space.name)
        let item = menu.addItem(withTitle: "新建 Agent", action: #selector(createAgentForSpace(_:)), keyEquivalent: "")
        item.target = self; item.representedObject = id; item.image = CorralLegacyIcon.image(.plus, size: 14)
        // "固定" rather than "置顶": pinned rows lead the list, which bottom-up order puts at the bottom edge.
        let pinned = !space.isPinned
        let pin = menu.addItem(withTitle: pinned ? "固定" : "取消固定", action: #selector(setPinForSpace(_:)), keyEquivalent: "")
        pin.target = self; pin.representedObject = SpacePinRequest(id: id, pinned: pinned); pin.image = CorralLegacyIcon.image(.pin, size: 14)
        return menu
    }
    /// The target state is fixed when the menu is built, so a menu left open across a change never flips a pin back.
    private struct SpacePinRequest { let id: UUID; let pinned: Bool }
    @objc fileprivate func createAgentForSpace(_ item: NSMenuItem) { if let id = item.representedObject as? UUID { onCreateAgent?(id) } }
    @objc fileprivate func setPinForSpace(_ item: NSMenuItem) {
        guard let request = item.representedObject as? SpacePinRequest else { return }
        onSetSpacePinned?(request.id, request.pinned)
    }
    @objc fileprivate func createAgentForSpaceButton(_ sender: NSButton) {
        guard let raw = sender.identifier?.rawValue, let id = UUID(uuidString: String(raw.dropFirst(CorralSidebarRowView.hoverControlPrefix.count))) else { return }
        onCreateAgent?(id)
    }
    /// Picked rows show the selection; when picking ends the active session's row is selected again.
    fileprivate func applyPicks() {
        guard let pickTable else { return }
        if pickTable.isPicking {
            pickTable.allowsMultipleSelection = true
            pickTable.selectRowIndexes(IndexSet(agents.indices.filter { agents[$0].sessionID.map(pickTable.picked.contains) == true }), byExtendingSelection: false)
        } else {
            if let active = agents.firstIndex(where: \.isActive) { pickTable.selectRowIndexes(IndexSet(integer: active), byExtendingSelection: false) } else { pickTable.deselectAll(nil) }
            pickTable.allowsMultipleSelection = false
        }
        pickTable.enumerateAvailableRowViews { row, _ in row.needsDisplay = true }
    }
    fileprivate func pickedContextMenu() -> NSMenu? {
        let count = pickedSessionIDs.count
        guard count > 0 else { return nil }
        let menu = NSMenu()
        let fits = canOpenSideBySide?(count) ?? true
        let item = menu.addItem(withTitle: fits ? "在右侧新标签页并排打开（\(count)）" : "窗口太窄，放不下 \(count) 列并排",
                                action: fits ? #selector(openPickedSideBySide(_:)) : nil, keyEquivalent: "")
        item.target = self
        item.representedObject = pickedSessionIDs
        pickedMenu = menu
        return menu
    }
    /// The picked rows' menu while it may still be open: a window resize validates it again, so an open menu's item
    /// follows the stage.
    private weak var pickedMenu: NSMenu?
    @objc private func windowResized(_ notification: Notification) {
        guard let pickedMenu, let window, notification.object as? NSWindow === window else { return }
        window.contentView?.layoutSubtreeIfNeeded()
        pickedMenu.update()
    }
    /// The item stands for the picks it was built for, while they still fit: a menu kept across a change re-checks both.
    private func canOpen(_ item: NSMenuItem) -> Bool {
        guard let picks = item.representedObject as? [SessionID], !picks.isEmpty, picks == pickedSessionIDs else { return false }
        return canOpenSideBySide?(picks.count) ?? true
    }
    /// Picking ends only once the host has made the Tab; a refused open leaves the picks as they are.
    @objc private func openPickedSideBySide(_ item: NSMenuItem) {
        guard canOpen(item) else { return }
        onOpenSideBySide?(pickedSessionIDs)
    }
    public func endPicking() { pickTable?.setPicked([]) }
    #if DEBUG
    /// Records a card dragged out of the Agents column instead of starting AppKit's drag session; nil restores it.
    public func overrideAgentDragOut(_ record: ((SessionID) -> Void)?) {
        guard let pickTable else { return }
        pickTable.beginSessionDrag = record.map { record in { id, _, _ in record(id) } }
            ?? { [unowned pickTable] _, item, event in pickTable.beginDraggingSession(with: [item], event: event, source: pickTable) }
    }
    #endif
    func handleAgentRowClick(sessionID: SessionID, gesture: SessionOpenGesture) {
        onSelectAgent?(sessionID, gesture)
    }
    func handleAgentAccessibilityPress(id: UUID) {
        guard let sessionID = agents.first(where: { $0.id == id })?.sessionID else { return }
        onSelectAgent?(sessionID, .singleClick)
    }
    fileprivate func selectSpace(_ space: CorralSidebarSpace) {
        let row = spaces.firstIndex { $0.id == space.id }
        if selectedSpaceID == space.id {
            if let row, spacesTable.selectedRow != row {
                spacesTable.selectRowIndexes(IndexSet(integer: row), byExtendingSelection: false)
                spacesTable.scrollRowToVisible(row)
            }
            return
        }
        selectedSpaceID = space.id
        if let row {
            spacesTable.selectRowIndexes(IndexSet(integer: row), byExtendingSelection: false)
            spacesTable.scrollRowToVisible(row)
        }
        spacesTable.reloadData(forRowIndexes: IndexSet(integersIn: 0..<spacesTable.numberOfRows), columnIndexes: IndexSet(integer: 0))
        refreshVisibleAgents(); updateSectionHeaders()
        onSelectSpace?(space.id)
    }
    public func setAgents(_ agents: [CorralSidebarAgent]) {
        guard allAgents != agents else { return }
        allAgents = agents
        refreshVisibleAgents(); updateSpaceCounts(); updateSectionHeaders()
    }
    public func setSpacesExpanded(_ expanded: Bool) {
        spacesExpanded = expanded
        applySectionExpansion()
    }
    public func selectSpace(id: UUID) {
        guard let space = spaces.first(where: { $0.id == id }) else { return }
        selectSpace(space)
    }
    public func setAgentsExpanded(_ expanded: Bool) {
        agentsExpanded = expanded
        applySectionExpansion()
    }
    /// The sections below a fold slide into place instead of snapping there; headers keep their geometry.
    private func applySectionExpansion() {
        updateSectionHeaders()
        guard window != nil, !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else { updateScrollHeights(); return }
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.18
            context.allowsImplicitAnimation = true
            updateScrollHeights()
            layoutSubtreeIfNeeded()
        }
    }
    public func clearSelectedSession() { if pickTable?.isPicking != true { agentsTable.deselectAll(nil) } }
    @discardableResult
    public func selectSession(id: SessionID) -> Bool {
        // Folding is the user's choice; following the active session selects its row without reopening sections.
        guard let agent = allAgents.first(where: { $0.sessionID == id }) else { return false }
        let spaceID = agent.spaceID.flatMap { id in
            spaces.contains { $0.id == id && $0.kind == .workspace } ? id : nil
        } ?? CorralSidebarSpace.allSpacesID
        selectSpace(id: spaceID)
        guard let row = agents.firstIndex(where: { $0.sessionID == id }) else { return false }
        // Picking owns the selection; the active session's row comes back when it ends.
        guard pickTable?.isPicking != true else { return true }
        agentsTable.selectRowIndexes(IndexSet(integer: row), byExtendingSelection: false)
        agentsTable.scrollRowToVisible(row)
        return true
    }
    public func refreshTheme() {
        layer?.backgroundColor = nil
        spacesTable.backgroundColor = .clear
        agentsTable.backgroundColor = .clear
        footerBorder.layer?.backgroundColor = CorralAestheticTokens.sidebarFooterSeparator.cgColor
        devicesButton.image = CorralLegacyIcon.image(.layers, size: 15, tint: CorralAestheticTokens.text)
        devicesButton.layer?.backgroundColor = CorralAestheticTokens.sidebarButtonFill.cgColor
        devicesButton.layer?.borderColor = CorralAestheticTokens.sidebarButtonRing.cgColor
        spacesHeader.refreshTheme(); agentsHeader.refreshTheme(); spacesJumpButton.refreshTheme()
        settingsButton.refreshTheme()
        spacesTable.reloadData(forRowIndexes: IndexSet(integersIn: 0..<spaces.count), columnIndexes: IndexSet(integer: 0)); agentsTable.reloadData()
        updateSectionHeaders()
    }
    public func setDevices(_ devices: [CorralSidebarDevice]) {
        setDeviceMetadata(devices)
        let sessions = devices.flatMap { device in device.sessions.map { CorralSidebarAgent(id: $0.id, name: $0.name, status: .idle, deviceName: device.name) } }
        setAgents(sessions)
    }
    /// The coordinator supplies full agent identities separately; device metadata must not replace them.
    public func setDeviceMetadata(_ devices: [CorralSidebarDevice]) {
        let badgeVisibilityChanged = (self.devices.count > 1) != (devices.count > 1)
        self.devices = devices
        deviceBadgeView.configure(deviceName: devices.first?.name ?? "", deviceCount: devices.count)
        if badgeVisibilityChanged {
            // Only the cells' badges changed, not the rows or their selection.
            agentsTable.reloadData(forRowIndexes: IndexSet(agents.indices), columnIndexes: IndexSet(integer: 0))
        }
    }
    private func refreshVisibleAgents() {
        let selectedKind = spaces.first(where: { $0.id == selectedSpaceID })?.kind ?? .allSpaces
        let visible: [CorralSidebarAgent] = switch selectedKind {
        case .allSpaces: allAgents
        case .favorites: allAgents.filter(\.isFavorite)
        case .workspace: allAgents.filter { $0.spaceID == selectedSpaceID }
        }
        let topDown = visible.enumerated().sorted { lhs, rhs in
            if lhs.element.isFavorite != rhs.element.isFavorite { return lhs.element.isFavorite }
            return lhs.offset < rhs.offset
        }.map(\.element)
        let updated: [CorralSidebarAgent] = order == .bottomUp ? topDown.reversed() : topDown
        guard updated != agents else { return }
        let distance = agentsScroll.bottomDistance
        let previous = agents
        let oldRow = agentsTable.selectedRow
        let selected = previous.indices.contains(oldRow) ? previous[oldRow].sessionID : nil
        agents = updated
        agentData.agents = agents
        let previousIDs = previous.map(\.id)
        let updatedIDs = agents.map(\.id)
        if previousIDs != updatedIDs {
            if previousIDs.count == updatedIDs.count, Set(previousIDs) == Set(updatedIDs) {
                let previouslyFavorited = Set(previous.filter(\.isFavorite).map(\.id))
                let newlyFavorited = Set(agents.filter(\.isFavorite).map(\.id)).subtracting(previouslyFavorited)
                animateAgentReorder(from: previous, to: agents, highlighting: newlyFavorited)
            } else {
                agentsTable.reloadData()
            }
        } else {
            let changed = IndexSet(agents.indices.filter { previous[$0] != agents[$0] })
            agentsTable.reloadData(forRowIndexes: changed, columnIndexes: IndexSet(integer: 0))
            for index in changed {
                if let row = agentsTable.rowView(atRow: index, makeIfNecessary: false) as? CorralSidebarRowView {
                    row.isActive = agents[index].isActive
                    row.needsDisplay = true
                }
            }
        }
        sizeDocumentView(agentsTable, in: agentsScroll, bottomDistance: distance)
        if let pickTable, pickTable.isPicking {
            // Picks follow their sessions; one that left the list is no longer picked.
            pickTable.setPicked(pickTable.picked.intersection(agents.compactMap(\.sessionID)))
            return applyPicks()
        }
        // Preserve only an explicitly selected, still-visible session across snapshots.
        // Row numbers can change when another host lists, filters or reorders its agents.
        let target = selected.flatMap { id in agents.firstIndex { $0.sessionID == id } }
        if let target, agentsTable.selectedRow != target {
            agentsTable.selectRowIndexes(IndexSet(integer: target), byExtendingSelection: false)
        } else if target == nil, agentsTable.selectedRow != -1 {
            agentsTable.deselectAll(nil)
        }
    }
    /// Mirrors both lists in one step: the same rows and selections, reloaded without row motion and shown from their anchored edge.
    public func setOrder(_ order: SidebarOrder) {
        guard order != self.order else { return }
        let agentRow = agentsTable.selectedRow
        self.order = order
        spaces.reverse(); spaceData.spaces = spaces
        agents.reverse(); agentData.agents = agents
        spacesTable.reloadData(); agentsTable.reloadData()
        if let index = spaces.firstIndex(where: { $0.id == selectedSpaceID }) { spacesTable.selectRowIndexes(IndexSet(integer: index), byExtendingSelection: false) }
        if pickTable?.isPicking == true { applyPicks() }
        else if agents.indices.contains(agentRow) { agentsTable.selectRowIndexes(IndexSet(integer: agents.count - 1 - agentRow), byExtendingSelection: false) }
        for (table, scroll) in [(spacesTable, spacesScroll), (agentsTable, agentsScroll)] { scrollToAnchoredEdge(table, in: scroll) }
        let (glyph, label) = order == .topDown ? (CorralLegacyIcon.arrowUp, "回到 Spaces 顶部") : (.arrowDown, "回到 Spaces 底部")
        spacesJumpButton.image = CorralLegacyIcon.image(glyph, size: 12); spacesJumpButton.toolTip = label; spacesJumpButton.setAccessibilityLabel(label)
    }
    /// Moves the Agents header and list between this view's stack (one column, exactly as before) and `sessionColumn`.
    public func setTwoColumn(_ twoColumn: Bool) {
        guard twoColumn != isTwoColumn else { return }
        isTwoColumn = twoColumn
        for view in [agentsHeader, agentsScroll] { view.removeFromSuperview() } // leaving the stack's subviews leaves its arranged ones too
        if twoColumn {
            agentsHeader.translatesAutoresizingMaskIntoConstraints = false
            sessionColumn.addSubview(agentsHeader); sessionColumn.addSubview(agentsScroll)
            NSLayoutConstraint.activate([
                agentsHeader.topAnchor.constraint(equalTo: sessionColumn.topAnchor), agentsHeader.leadingAnchor.constraint(equalTo: sessionColumn.leadingAnchor), agentsHeader.trailingAnchor.constraint(equalTo: sessionColumn.trailingAnchor),
                agentsScroll.topAnchor.constraint(equalTo: agentsHeader.bottomAnchor), agentsScroll.leadingAnchor.constraint(equalTo: sessionColumn.leadingAnchor), agentsScroll.trailingAnchor.constraint(equalTo: sessionColumn.trailingAnchor)
            ])
        } else {
            stack.insertArrangedSubview(agentsHeader, at: 2); stack.insertArrangedSubview(agentsScroll, at: 3)
        }
        spacesHeader.isFoldable = !twoColumn; agentsHeader.isFoldable = !twoColumn
        updateSectionHeaders(); updateScrollHeights(); needsLayout = true
    }
    /// Scrolls a list to its anchored edge: the first row flush with the top in top-down, the last one with the bottom in bottom-up.
    private func scrollToAnchoredEdge(_ table: NSTableView, in scroll: NSScrollView) {
        sizeDocumentView(table, in: scroll, bottomDistance: 0)
        if order == .topDown { scroll.contentView.scroll(to: .zero); scroll.reflectScrolledClipView(scroll.contentView) }
    }
    /// The Spaces header's jump opens a folded section, then scrolls All Spaces to its anchored edge. It only scrolls:
    /// the selected Space and Agent stay as they are.
    @objc private func jumpToAllSpaces() {
        if !showsSpaces { setSpacesExpanded(true) }
        scrollToAnchoredEdge(spacesTable, in: spacesScroll)
    }
    /// Slides `table`'s rows from `oldIDs` to `newIDs` order (the favorite / pin reorder motion).
    private func animateRowMoves(in table: NSTableView, from oldIDs: [UUID], to newIDs: [UUID]) {
        var order = oldIDs
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.38
            context.timingFunction = CAMediaTimingFunction(controlPoints: 0.2, 0.8, 0.2, 1)
            context.allowsImplicitAnimation = true
            table.beginUpdates()
            for (destination, id) in newIDs.enumerated() {
                guard let source = order.firstIndex(of: id), source != destination else { continue }
                table.moveRow(at: source, to: destination)
                order.insert(order.remove(at: source), at: destination)
            }
            table.endUpdates()
        }
    }
    private func animateAgentReorder(from previous: [CorralSidebarAgent], to updated: [CorralSidebarAgent], highlighting favoriteIDs: Set<UUID>) {
        let newIDs = updated.map(\.id)
        animateRowMoves(in: agentsTable, from: previous.map(\.id), to: newIDs)
        let previousByID = Dictionary(uniqueKeysWithValues: previous.map { ($0.id, $0) })
        let updatedByID = Dictionary(uniqueKeysWithValues: updated.map { ($0.id, $0) })
        let changedIDs = Set(updated.compactMap { previousByID[$0.id] != $0 ? $0.id : nil })
        let changedRows = IndexSet(newIDs.enumerated().compactMap { changedIDs.contains($0.element) ? $0.offset : nil })
        if !changedRows.isEmpty {
            agentsTable.reloadData(forRowIndexes: changedRows, columnIndexes: IndexSet(integer: 0))
        }
        agentsTable.layoutSubtreeIfNeeded()
        for id in favoriteIDs {
            guard let rowIndex = agents.firstIndex(where: { $0.id == id }),
                  let row = agentsTable.rowView(atRow: rowIndex, makeIfNecessary: true) as? CorralSidebarRowView else { continue }
            row.isActive = updatedByID[id]?.isActive ?? row.isActive
            row.animateFavoritePin()
        }
    }
    /// Every row's `working / total` is derived from the agents themselves, including real workspace rows.
    private func applyAgentCounts() {
        for index in spaces.indices {
            let members: [CorralSidebarAgent] = switch spaces[index].kind {
            case .allSpaces: allAgents
            case .favorites: allAgents.filter(\.isFavorite)
            case .workspace: allAgents.filter { $0.spaceID == spaces[index].id }
            }
            spaces[index].agentCount = members.count
            spaces[index].workingCount = members.filter { $0.status == .working }.count
        }
    }
    private func updateSpaceCounts() {
        guard spaces.count >= 2 else { return }
        let previous = spaces
        applyAgentCounts()
        let changed = IndexSet(spaces.indices.filter { previous[$0] != spaces[$0] })
        guard !changed.isEmpty else { return }
        spaceData.spaces = spaces
        spacesTable.reloadData(forRowIndexes: changed, columnIndexes: IndexSet(integer: 0))
    }
    private func updateSectionHeaders() {
        spacesHeader.update(isExpanded: showsSpaces, hasWorking: spaces.contains { $0.workingCount > 0 })
        let selected = spaces.first { $0.id == selectedSpaceID }
        let agentsTitle = switch selected?.kind {
        case .favorites: "收藏的 Agents"
        case .workspace: "\(selected?.name ?? "Space") 的 Agents"
        default: "Agents"
        }
        agentsHeader.setTitle(agentsTitle)
        agentsHeader.update(isExpanded: showsAgents, hasWorking: agents.contains { $0.status == .working })
    }
    private func configureTable(_ table: NSTableView, data: SidebarTableData) {
        table.addTableColumn(NSTableColumn(identifier: NSUserInterfaceItemIdentifier("name")))
        table.headerView = nil; table.rowSizeStyle = .custom; table.intercellSpacing = .zero; table.backgroundColor = .clear; table.style = .plain; table.selectionHighlightStyle = .regular
        table.dataSource = data; table.delegate = data; table.usesAutomaticRowHeights = false
        if data.kind == .spaces, let spacesTable = table as? CorralSpacesTableView {
            spacesTable.contextMenuForRow = { [weak data] row in
                guard let data, data.spaces.indices.contains(row) else { return nil }
                return data.sidebar?.spaceContextMenu(for: data.spaces[row].id)
            }
        }
        if data.kind == .agents, let agentTable = table as? CorralAgentTableView {
            table.setDraggingSourceOperationMask(.move, forLocal: true)
            agentTable.sessionIDForRow = { [weak data] row in
                guard let data, data.agents.indices.contains(row) else { return nil }
                return data.agents[row].sessionID
            }
            agentTable.contextMenuForRow = { [weak data] row in
                guard let data, data.agents.indices.contains(row) else { return nil }
                return data.sidebar?.agentContextMenu(for: data.agents[row].id)
            }
            agentTable.onAgentClick = { [weak data] sessionID, gesture in data?.agentClicked(sessionID: sessionID, gesture: gesture) }
            agentTable.allowsPicking = true
            agentTable.onPicksChanged = { [weak data] in data?.sidebar?.applyPicks() }
            agentTable.pickedContextMenu = { [weak data] in data?.sidebar?.pickedContextMenu() }
        }
    }
    private func configureScroll(_ scroll: CorralSidebarScrollView, table: NSTableView) {
        table.autoresizingMask = [.width]
        scroll.automaticallyAdjustsContentInsets = false
        scroll.onResize = { [weak self, weak scroll] distance in
            guard let self, let scroll, self.order == .bottomUp else { return }
            self.sizeDocumentView(table, in: scroll, bottomDistance: distance)
        }
        scroll.documentView = table; scroll.drawsBackground = false; scroll.hasVerticalScroller = false; scroll.autohidesScrollers = true; scroll.borderType = .noBorder; scroll.translatesAutoresizingMaskIntoConstraints = false
    }
    /// Bottom-up: a short list rests on the bottom edge (see `applyBottomInset`), and a scrollable one keeps `bottomDistance`
    /// — the content below the viewport — so updates never shift the rows the user sees.
    private func sizeDocumentView(_ table: NSTableView, in scroll: NSScrollView, bottomDistance: CGFloat) {
        let rowsHeight = CGFloat(table.numberOfRows) * (table === spacesTable ? Self.spaceRowHeight : Self.agentRowHeight)
        let viewport = scroll.frame.height, inset = applyBottomInset(table, in: scroll)
        let size = NSSize(width: max(1, scroll.contentSize.width), height: max(viewport - inset, rowsHeight))
        if table.frame.size != size { table.setFrameSize(size) }
        guard order == .bottomUp else { return }
        let clip = scroll.contentView
        var bounds = clip.bounds
        bounds.origin.y = size.height - bottomDistance - bounds.height
        clip.scroll(to: clip.constrainBoundsRect(bounds).origin)
        scroll.reflectScrolledClipView(clip)
    }
    /// Bottom-up fills the space above a short list with a top inset. It is measured against the height Auto Layout is
    /// about to apply, never the current frame: a scroll view cannot shrink below its inset, so a stale one would hold it open.
    private func applyBottomInset(_ table: NSTableView, in scroll: NSScrollView) -> CGFloat {
        let (viewport, rowHeight) = table === spacesTable ? (spacesHeight.constant, Self.spaceRowHeight) : (agentsHeight.constant, Self.agentRowHeight)
        let inset = order == .bottomUp ? max(0, viewport - CGFloat(table.numberOfRows) * rowHeight) : 0
        if scroll.contentInsets.top != inset { scroll.contentInsets.top = inset }
        return inset
    }
    @objc private func toggleDevices() { onToggleDevices?() }
    @objc private func openSettings() { onSettings?() }
}

/// Legacy `.dropzone-overlay`: the exact slot the dropped pane will occupy.
@MainActor
public final class SplitDropZoneView: NSView {
    public typealias Edge = WorkspaceDropZone
    public var edge: Edge = .center
    public override func draw(_ dirtyRect: NSRect) {
        let blue = NSColor(srgbRed: 59 / 255, green: 130 / 255, blue: 246 / 255, alpha: 1)
        let outline = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.75, dy: 0.75), xRadius: 6, yRadius: 6)
        blue.withAlphaComponent(0.08).setFill(); outline.fill()
        blue.withAlphaComponent(0.85).setStroke(); outline.lineWidth = 1.5; outline.stroke()
    }
}

@MainActor
public final class CorralWorkspaceStageView: NSView {
    /// Sidebar Agent rows drag their real device-scoped `SessionID` under this type.
    public static let sessionPasteboardType = NSPasteboard.PasteboardType("com.corral.native.session")
    public var onDropSession: ((SessionID, SessionID?, SplitDropZoneView.Edge) -> Void)?
    public var onDropTab: ((UUID, SessionID?, SplitDropZoneView.Edge) -> Void)?
    /// The focused session of a dragged Tab, so its drop preview matches the store result.
    public var sessionForTab: ((UUID) -> SessionID?)?
    public var activeTabID: UUID?
    public let splitView = SplitWorkspaceView()
    public let dropZone = SplitDropZoneView()
    public private(set) var dropTarget: SplitLayout.DropTarget?
    public private(set) var emptyStateLabel: NSTextField?
    public var onCreateAgent: (() -> Void)?
    private var emptyActionButton: NSButton?
    public override init(frame frameRect: NSRect) {
        super.init(frame: frameRect); registerForDraggedTypes([Self.sessionPasteboardType, .string])
        addSubview(splitView.backdrop); addSubview(splitView); dropZone.isHidden = true; addSubview(dropZone)
        wantsLayer = true; layer?.backgroundColor = CorralAestheticTokens.canvas.cgColor
    }
    public required init?(coder: NSCoder) { fatalError("CorralWorkspaceStageView is created programmatically") }
    public override func layout() { super.layout(); splitView.backdrop.frame = bounds; splitView.frame = bounds }
    /// Tab content (and the Metal stage inside it) always sits beneath the pane chrome and drop highlight.
    public func addTabContent(_ view: NSView) { addSubview(view, positioned: .below, relativeTo: splitView) }
    public func showEmptyState(_ show: Bool, action: (() -> Void)?) {
        if let action { onCreateAgent = action }
        guard show else { emptyStateLabel?.removeFromSuperview(); emptyActionButton?.removeFromSuperview(); emptyStateLabel = nil; emptyActionButton = nil; return }
        guard emptyStateLabel == nil else { return }
        let label = NSTextField(labelWithString: "选择 Space 或新建 Agent 开始工作")
        label.font = .systemFont(ofSize: 14); label.textColor = CorralAestheticTokens.textMuted; label.alignment = .center; label.translatesAutoresizingMaskIntoConstraints = false
        let button = NSButton(title: "新建 Agent", target: self, action: #selector(createAgent)); button.bezelStyle = .rounded; button.translatesAutoresizingMaskIntoConstraints = false
        addSubview(label); addSubview(button); NSLayoutConstraint.activate([label.centerXAnchor.constraint(equalTo: centerXAnchor), label.centerYAnchor.constraint(equalTo: centerYAnchor, constant: -22), button.centerXAnchor.constraint(equalTo: centerXAnchor), button.topAnchor.constraint(equalTo: label.bottomAnchor, constant: 12)])
        emptyStateLabel = label; emptyActionButton = button
    }
    @objc private func createAgent() { onCreateAgent?() }
    public override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation { draggingUpdated(sender) }
    public override func draggingUpdated(_ sender: NSDraggingInfo) -> NSDragOperation {
        updateDropPreview(resolveDropTarget(sender))
    }
    func updateDropPreview(_ target: SplitLayout.DropTarget?) -> NSDragOperation {
        dropTarget = target
        guard let dropTarget else { dropZone.isHidden = true; return [] }
        dropZone.edge = dropTarget.edge
        dropZone.frame = convert(dropTarget.previewFrame, from: splitView)
        dropZone.needsDisplay = true
        dropZone.isHidden = false
        return .move
    }
    public override func draggingExited(_ sender: NSDraggingInfo?) { endDropPreview() }
    public override func draggingEnded(_ sender: NSDraggingInfo) { endDropPreview() }
    public override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        defer { endDropPreview() }
        // The release coordinate is authoritative; a refused final position drops nothing.
        guard let target = resolveDropTarget(sender) else { return false }
        let pasteboard = sender.draggingPasteboard
        if let raw = pasteboard.string(forType: Self.sessionPasteboardType) {
            onDropSession?(SessionID(raw), target.target, target.edge)
        } else if let raw = pasteboard.string(forType: .string), let id = UUID(uuidString: raw) {
            onDropTab?(id, target.target, target.edge)
        }
        return true
    }
    private func resolveDropTarget(_ sender: NSDraggingInfo) -> SplitLayout.DropTarget? {
        let pasteboard = sender.draggingPasteboard
        if let raw = pasteboard.string(forType: Self.sessionPasteboardType), !raw.isEmpty {
            return resolveDropTarget(at: sender.draggingLocation, source: SessionID(raw))
        }
        guard let raw = pasteboard.string(forType: .string), let id = UUID(uuidString: raw) else { return nil }
        return resolveTabDropTarget(id, at: sender.draggingLocation)
    }

    /// Another Tab adds its focused session; when the visible layout already shows it, the drop rearranges it instead.
    private func resolveTabDropTarget(_ tabID: UUID, at point: NSPoint) -> SplitLayout.DropTarget? {
        guard tabID != activeTabID else { return nil }
        return resolveDropTarget(at: point, source: sessionForTab?(tabID) ?? SessionID("tab:" + tabID.uuidString))
    }

    enum TabDragPlacement { case outside, refused, accepted }

    /// The tab bar's own Tab drag at a window point: previews the slot while held, and drops there on release.
    /// A refused slot inside the stage highlights nothing and drops nothing.
    @discardableResult
    func trackTabDrag(_ tabID: UUID, at point: NSPoint, released: Bool) -> TabDragPlacement {
        let target = resolveTabDropTarget(tabID, at: point)
        if released { endDropPreview() } else { _ = updateDropPreview(target) }
        guard bounds.contains(convert(point, from: nil)) else { return .outside }
        guard let target else { return .refused }
        if released { onDropTab?(tabID, target.target, target.edge) }
        return .accepted
    }
    func resolveDropTarget(at point: NSPoint, source: SessionID) -> SplitLayout.DropTarget? {
        SplitLayout.dropTarget(at: splitView.convert(point, from: nil), source: source, root: splitView.root, in: splitView.bounds, previous: dropTarget)
    }
    private func endDropPreview() { dropZone.isHidden = true; dropTarget = nil }
}

@MainActor
public final class CorralSidebarTitleBarView: NSView {
    public var onToggleSidebar: (() -> Void)?
    private let trafficLightsSpacer = NSView()
    public let collapseButton = CorralChromeIconButton()
    public let viewOptionsButton = NSButton(title: "", target: nil, action: nil)
    public override init(frame frameRect: NSRect) {
        super.init(frame: frameRect); wantsLayer = true; layer?.backgroundColor = CorralAestheticTokens.canvas.cgColor
        trafficLightsSpacer.translatesAutoresizingMaskIntoConstraints = false
        addSubview(trafficLightsSpacer); addSubview(collapseButton); addSubview(viewOptionsButton)
        // Same borderless chrome as the collapse control beside it.
        viewOptionsButton.image = CorralLegacyIcon.image(.more, size: 16); viewOptionsButton.imagePosition = .imageOnly; viewOptionsButton.imageScaling = .scaleProportionallyDown; viewOptionsButton.isBordered = false; viewOptionsButton.contentTintColor = CorralAestheticTokens.icon; viewOptionsButton.translatesAutoresizingMaskIntoConstraints = false
        viewOptionsButton.toolTip = "视图选项"; viewOptionsButton.setAccessibilityLabel("视图选项"); viewOptionsButton.setAccessibilityIdentifier("corral.sidebar.viewOptions")
        collapseButton.image = CorralLegacyIcon.image(.sidebar, size: 16)
        collapseButton.title = ""; collapseButton.imagePosition = .imageOnly; collapseButton.imageScaling = .scaleProportionallyDown; collapseButton.isBordered = false; collapseButton.contentTintColor = CorralAestheticTokens.icon; collapseButton.translatesAutoresizingMaskIntoConstraints = false
        collapseButton.target = self; collapseButton.action = #selector(toggle); collapseButton.toolTip = "隐藏侧边栏"; collapseButton.setAccessibilityLabel("隐藏侧边栏"); collapseButton.setAccessibilityIdentifier("corral.sidebar.toggle")
        NSLayoutConstraint.activate([
            trafficLightsSpacer.leadingAnchor.constraint(equalTo: leadingAnchor), trafficLightsSpacer.topAnchor.constraint(equalTo: topAnchor), trafficLightsSpacer.bottomAnchor.constraint(equalTo: bottomAnchor), trafficLightsSpacer.widthAnchor.constraint(equalToConstant: 80),
            collapseButton.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -9), collapseButton.centerYAnchor.constraint(equalTo: centerYAnchor), collapseButton.widthAnchor.constraint(equalToConstant: 28), collapseButton.heightAnchor.constraint(equalToConstant: 27),
            viewOptionsButton.trailingAnchor.constraint(equalTo: collapseButton.leadingAnchor, constant: -2), viewOptionsButton.centerYAnchor.constraint(equalTo: centerYAnchor), viewOptionsButton.widthAnchor.constraint(equalToConstant: 28), viewOptionsButton.heightAnchor.constraint(equalToConstant: 27)
        ])
    }
    public required init?(coder: NSCoder) { fatalError("CorralSidebarTitleBarView is created programmatically") }
    /// Everything except the chrome controls moves the window.
    public override func hitTest(_ point: NSPoint) -> NSView? {
        guard let hit = super.hitTest(point) else { return nil }
        return hit is NSControl ? hit : self
    }
    public override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true } // like a native titlebar, an inactive window moves too
    public override func mouseDown(with event: NSEvent) { window?.moveFromTitleChrome(with: event) }
    public func refreshTheme() { layer?.backgroundColor = CorralAestheticTokens.canvas.cgColor; collapseButton.refreshTheme(); viewOptionsButton.contentTintColor = CorralAestheticTokens.icon }
    @objc private func toggle() { onToggleSidebar?() }
}

public typealias CorralTitleBarView = CorralSidebarTitleBarView

@MainActor
public final class TabSwitchTelemetry {
    public private(set) var fitCount = 0
    public private(set) var subscribeCount = 0
    public private(set) var unsubscribeCount = 0
    public private(set) var resizeCount = 0
    public private(set) var resetCount = 0
    public private(set) var isRecordingSwitch = false
    public var allCountsAreZero: Bool { fitCount == 0 && subscribeCount == 0 && unsubscribeCount == 0 && resizeCount == 0 && resetCount == 0 }
    fileprivate func beginSwitch() { fitCount = 0; subscribeCount = 0; unsubscribeCount = 0; resizeCount = 0; resetCount = 0; isRecordingSwitch = true }
    fileprivate func endSwitch() { isRecordingSwitch = false }
    public func recordFit() { if isRecordingSwitch { fitCount += 1 } }
    public func recordSubscribe() { if isRecordingSwitch { subscribeCount += 1 } }
    public func recordUnsubscribe() { if isRecordingSwitch { unsubscribeCount += 1 } }
    public func recordResize() { if isRecordingSwitch { resizeCount += 1 } }
    public func recordReset() { if isRecordingSwitch { resetCount += 1 } }
}

@MainActor
public final class CorralWorkspaceView: NSView {
    public let tabBar = CorralTabBarView()
    public let sidebar: CorralSidebarView
    /// The floating card that hosts `sidebar` inside the sidebar column.
    public let sidebarCard: CorralSidebarCardView
    /// The second column's card, around `sidebar.sessionColumn`; it takes no width while one column shows.
    public let sessionCard: CorralSidebarCardView
    public let stageContainer = CorralWorkspaceStageView()
    public let tabSwitchTelemetry = TabSwitchTelemetry()
    public private(set) var tabs: [CorralTab] = []
    public private(set) var activeTabID: UUID?
    public let titleBar = CorralSidebarTitleBarView()
    private let previewBanner = NSView()
    private let previewLabel = NSTextField(labelWithString: "正在预览")
    public let previewExitButton = NSButton(title: "退出预览", target: nil, action: nil)
    public var onCreateTab: (() -> Void)?
    public var onSettings: (() -> Void)?
    public var onCreateAgent: ((UUID?) -> Void)?
    public var onToggleSidebar: (() -> Void)?
    /// The user picked a list direction in the view-options menu; the sidebar has already flipped.
    public var onSetSidebarOrder: ((SidebarOrder) -> Void)?
    /// The user picked one or two columns in the view-options menu; the sidebar has already changed.
    public var onSetSidebarLayout: ((SidebarLayout) -> Void)?
    public var onSelectAgent: ((SessionID, SessionOpenGesture) -> Void)?
    public var onClosePreview: (() -> Void)?
    public var onOpenSession: ((UUID, UUID?, Bool) -> Void)?
    public var onFocusSession: ((UUID, UUID) -> Void)?
    public var onDevices: (() -> Void)?
    public var onTabContextAction: ((UUID, String) -> Void)?
    public var onEffectiveAppearanceChanged: (() -> Void)?
    public private(set) var previewSessionID: UUID?
    /// The preview control decorates a GUI preview only; a terminal preview stays full-bleed.
    public var showsPreviewBanner = false { didSet { updatePreviewBanner() } }
    public var isSidebarCollapsed: Bool { !sidebarIsVisible }
    /// The collapsed sidebar shown over the stage while the pointer rests on the expand control. It never docks: the
    /// tab bar, stage and terminals keep their frames, and only the cards' own width, visibility and order change.
    public private(set) var isSidebarFloating = false
    /// The sidebar column footprint: the card plus its leading gutter. The column's trailing edge is the card's.
    public static let sidebarWidth: CGFloat = 280
    /// Two cards of at least 180pt and a stage of at least 300pt, with the four gutters between them (684pt);
    /// a narrower window shows one column.
    public static let twoColumnMinimumWidth: CGFloat = 2 * 180 + 300 + 4 * CorralCardMetrics.gutter
    public static let headerHeight: CGFloat = 38
    /// The saved choice; `sidebar.isTwoColumn` is what the window's width allows of it.
    public private(set) var sidebarLayout: SidebarLayout = .singleColumn
    private var sidebarCardLeading: NSLayoutConstraint!
    private var sidebarCardWidth: NSLayoutConstraint!
    private var sessionCardLeading: NSLayoutConstraint!
    private var sessionCardWidth: NSLayoutConstraint!
    private var sidebarIsVisible = true
    /// The docked columns' footprint, zero while collapsed or floating; the tab bar and stage start after it.
    private let dockedColumns = NSLayoutGuide()
    private var dockedColumnsWidth: NSLayoutConstraint!
    lazy var sidebarHover = CorralSidebarHoverController(workspace: self)
    /// The responder before the columns floated; it gets the keyboard back if a click in them took it.
    private weak var responderBeforeFloating: NSView?
    private var lastObservedEffectiveAppearance: NSAppearance.Name?

    public init(tabs: [CorralTab] = [], sidebar: CorralSidebarView = CorralSidebarView()) {
        self.sidebar = sidebar
        sidebarCard = CorralSidebarCardView(content: sidebar)
        sessionCard = CorralSidebarCardView(content: sidebar.sessionColumn)
        super.init(frame: .zero)
        wantsLayer = true; layer?.backgroundColor = CorralAestheticTokens.canvas.cgColor
        sessionCard.isHidden = true
        for view in [titleBar, sidebarCard, sessionCard, tabBar, stageContainer, previewBanner] {
            view.translatesAutoresizingMaskIntoConstraints = false
            addSubview(view)
        }
        let gutter = CorralCardMetrics.gutter
        sidebarCardLeading = sidebarCard.leadingAnchor.constraint(equalTo: leadingAnchor, constant: gutter)
        sidebarCardWidth = sidebarCard.widthAnchor.constraint(equalToConstant: Self.sidebarWidth - gutter)
        sidebarCardWidth.priority = .required
        sessionCardLeading = sessionCard.leadingAnchor.constraint(equalTo: sidebarCard.trailingAnchor)
        sessionCardWidth = sessionCard.widthAnchor.constraint(equalToConstant: 0)
        addLayoutGuide(dockedColumns)
        dockedColumnsWidth = dockedColumns.widthAnchor.constraint(equalToConstant: Self.sidebarWidth)
        previewBanner.wantsLayer = true
        previewBanner.layer?.cornerRadius = 8
        previewBanner.layer?.borderWidth = 1
        previewBanner.identifier = NSUserInterfaceItemIdentifier("corral.preview.banner")
        previewBanner.isHidden = true
        previewLabel.font = .systemFont(ofSize: 12, weight: .medium)
        previewLabel.textColor = CorralAestheticTokens.text
        previewLabel.translatesAutoresizingMaskIntoConstraints = false
        previewExitButton.isBordered = false
        previewExitButton.contentTintColor = CorralAestheticTokens.textSecondary
        previewExitButton.focusRingType = .none
        previewExitButton.setAccessibilityLabel("退出预览")
        previewExitButton.setAccessibilityIdentifier("corral.preview.exit")
        previewExitButton.target = self
        previewExitButton.action = #selector(exitPreview)
        previewExitButton.translatesAutoresizingMaskIntoConstraints = false
        previewBanner.addSubview(previewLabel)
        previewBanner.addSubview(previewExitButton)
        // One gutter frames the sidebar cards and the stage on the canvas; the lanes attach at the last column's boundary.
        // Only a GUI preview shows the banner: it sits below that pane's header, clear of its mode and action controls.
        NSLayoutConstraint.activate([
            sidebarCardLeading, sidebarCardWidth, sessionCardLeading, sessionCardWidth,
            dockedColumns.leadingAnchor.constraint(equalTo: leadingAnchor), dockedColumnsWidth, dockedColumns.topAnchor.constraint(equalTo: topAnchor), dockedColumns.heightAnchor.constraint(equalToConstant: 0),
            titleBar.leadingAnchor.constraint(equalTo: leadingAnchor), titleBar.trailingAnchor.constraint(equalTo: sessionCard.trailingAnchor), titleBar.topAnchor.constraint(equalTo: topAnchor), titleBar.heightAnchor.constraint(equalToConstant: Self.headerHeight),
            sidebarCard.topAnchor.constraint(equalTo: titleBar.bottomAnchor), sidebarCard.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -gutter),
            sessionCard.topAnchor.constraint(equalTo: sidebarCard.topAnchor), sessionCard.bottomAnchor.constraint(equalTo: sidebarCard.bottomAnchor),
            tabBar.leadingAnchor.constraint(equalTo: dockedColumns.trailingAnchor), tabBar.trailingAnchor.constraint(equalTo: trailingAnchor), tabBar.topAnchor.constraint(equalTo: topAnchor), tabBar.heightAnchor.constraint(equalToConstant: Self.headerHeight),
            stageContainer.leadingAnchor.constraint(equalTo: dockedColumns.trailingAnchor, constant: gutter), stageContainer.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -gutter), stageContainer.topAnchor.constraint(equalTo: tabBar.bottomAnchor), stageContainer.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -gutter),
            previewBanner.trailingAnchor.constraint(equalTo: stageContainer.trailingAnchor, constant: -12), previewBanner.topAnchor.constraint(equalTo: stageContainer.topAnchor, constant: CorralViewportHeaderView.height + 12), previewBanner.widthAnchor.constraint(equalToConstant: 196), previewBanner.heightAnchor.constraint(equalToConstant: 34),
            previewLabel.leadingAnchor.constraint(equalTo: previewBanner.leadingAnchor, constant: 10), previewLabel.centerYAnchor.constraint(equalTo: previewBanner.centerYAnchor), previewLabel.trailingAnchor.constraint(lessThanOrEqualTo: previewExitButton.leadingAnchor, constant: -6),
            previewExitButton.trailingAnchor.constraint(equalTo: previewBanner.trailingAnchor, constant: -8), previewExitButton.centerYAnchor.constraint(equalTo: previewBanner.centerYAnchor), previewExitButton.widthAnchor.constraint(greaterThanOrEqualToConstant: 62)
        ])
        previewBanner.layer?.backgroundColor = CorralAestheticTokens.surface2.cgColor
        previewBanner.layer?.borderColor = CorralAestheticTokens.borderSubtle.cgColor
        titleBar.onToggleSidebar = { [weak self] in self?.toggleSidebar() }
        tabBar.onToggleSidebar = { [weak self] in self?.toggleSidebar() }
        tabBar.expandSidebarButton.onHoverChanged = { [weak self] in self?.sidebarHover.controlHoverChanged($0) }
        tabBar.bindSidebarToggleButton(titleBar.collapseButton)
        titleBar.viewOptionsButton.target = self; titleBar.viewOptionsButton.action = #selector(showViewOptions(_:))
        tabBar.bindDevicesButton(sidebar.devicesButton)
        sidebar.onSettings = { [weak self] in self?.onSettings?() }; sidebar.onCreateAgent = { [weak self] in self?.onCreateAgent?($0) }; sidebar.onToggleDevices = { [weak self] in self?.onDevices?() }
        sidebar.onSelectAgent = { [weak self] sessionID, gesture in self?.onSelectAgent?(sessionID, gesture) }
        tabBar.onSelectTab = { [weak self] in self?.selectTab(id: $0) }; tabBar.onCreateTab = { [weak self] in self?.onCreateTab?() }; tabBar.onCloseTab = { [weak self] in self?.closeTab(id: $0) }
        tabBar.onRenameTab = { [weak self] id, title in self?.renameTab(id: id, title: title) }; tabBar.onReorderTabs = { [weak self] id, index in self?.reorderTab(id: id, to: index) }
        tabBar.onContextAction = { [weak self] id, action in self?.performTabContextAction(id, action) }
        tabBar.stageDropTarget = stageContainer
        stageContainer.onCreateAgent = { [weak self] in self?.onCreateAgent?(nil) }
        let orderedTabs = tabs.filter(\.isPinned) + tabs.filter { !$0.isPinned }
        for tab in orderedTabs { attach(tab) }
        self.tabs = orderedTabs; tabBar.setTabs(orderedTabs, selectedTabID: nil); stageContainer.showEmptyState(orderedTabs.isEmpty, action: nil)
        if let first = orderedTabs.first { selectTab(id: first.id) }
    }
    public required init?(coder: NSCoder) { fatalError("CorralWorkspaceView is created programmatically") }
    public override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        let current = NSApp.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) ?? .aqua
        guard current != lastObservedEffectiveAppearance else { return }
        lastObservedEffectiveAppearance = current
        guard CorralAestheticTokens.themeMode == .system else { return }
        setTheme(.system)
        onEffectiveAppearanceChanged?()
    }
    public override func layout() {
        updateSidebarColumns()
        super.layout()
        sidebarHover.refresh()
    }
    /// A resize settles one or two columns before layout, so the Agents list never changes cards mid-pass.
    public override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        updateSidebarColumns()
    }
    private func updateSidebarColumns() {
        // Keep both the sidebar and two minimum-width terminal panes usable in
        // a one-third-width desktop window. Wide windows retain the full sidebar.
        // Two columns split what a 300pt stage and its two gutters leave equally, each card keeping at least 180pt. The
        // cards get the same whole-point width (a half point would round differently at each card's origin on a 1x
        // display); an odd point goes to the stage.
        // A collapsed sidebar keeps the columns the width allows, so floating it never moves the Agents list between cards.
        let twoColumn = sidebarLayout == .twoColumn && bounds.width >= Self.twoColumnMinimumWidth
        let shown = sidebarIsVisible || isSidebarFloating
        sidebar.setTwoColumn(twoColumn)
        sessionCard.isHidden = !(shown && twoColumn)
        let column = twoColumn ? min(Self.sidebarWidth, ((bounds.width - 300) / 2 - 2 * CorralCardMetrics.gutter).rounded(.down) + CorralCardMetrics.gutter) : min(Self.sidebarWidth, max(180, bounds.width - 300))
        applySidebarColumns(shown ? column : 0, second: shown && twoColumn ? column : 0)
        let docked = sidebarIsVisible ? (twoColumn ? 2 * column : column) : 0
        if dockedColumnsWidth.constant != docked { dockedColumnsWidth.constant = docked }
    }
    /// Each column is a card plus its leading gutter. A collapsed or one-column sidebar gives the second column no width
    /// and no gutter, and a collapsed one gives the first none either: the stage then starts one gutter from the edge.
    private func applySidebarColumns(_ column: CGFloat, second: CGFloat) {
        for (value, leading, width) in [(column, sidebarCardLeading!, sidebarCardWidth!), (second, sessionCardLeading!, sessionCardWidth!)] {
            let gutter = value > 0 ? CorralCardMetrics.gutter : 0
            if leading.constant != gutter { leading.constant = gutter }
            if width.constant != max(0, value - gutter) { width.constant = max(0, value - gutter) }
        }
    }
    /// One column, or two when the window is at least `twoColumnMinimumWidth` wide; the choice outlives narrower windows.
    public func setSidebarLayout(_ layout: SidebarLayout) {
        sidebarLayout = layout
        updateSidebarColumns()
        needsLayout = true
    }
    public func addTab(_ tab: CorralTab, select: Bool = true) { guard !tabs.contains(where: { $0.id == tab.id }) else { return }; attach(tab); tabs.append(tab); stageContainer.showEmptyState(false, action: nil); tabBar.setTabs(tabs, selectedTabID: activeTabID); if select || activeTabID == nil { selectTab(id: tab.id) } }
    public func synchronizeWorkspaceTabs(_ tabs: [CorralTab], selectedTabID: UUID, previewSessionID: UUID?) {
        let ordered = tabs.filter(\.isPinned) + tabs.filter { !$0.isPinned }
        let ids = Set(ordered.map(\.id))
        for tab in self.tabs where !ids.contains(tab.id) { tab.contentView.removeFromSuperview() }
        for tab in ordered where !self.tabs.contains(where: { $0.id == tab.id }) { attach(tab) }
        self.tabs = ordered
        activeTabID = selectedTabID
        self.previewSessionID = previewSessionID
        updatePreviewBanner()
        stageContainer.activeTabID = selectedTabID
        for tab in ordered { tab.contentView.isHidden = tab.id != selectedTabID }
        tabBar.setTabs(ordered, selectedTabID: selectedTabID)
    }
    /// Docking (including a click on the expand control while the columns float) ends a hover preview; the saved
    /// preference echoing the same collapsed state back does not.
    public func setSidebarCollapsed(_ collapsed: Bool) {
        let changed = collapsed != isSidebarCollapsed
        sidebarIsVisible = !collapsed
        if changed { isSidebarFloating = false }
        tabBar.setSidebarCollapsed(collapsed)
        titleBar.isHidden = collapsed
        applySidebarPresentation()
        if changed { sidebarHover.reset() }
    }
    /// Floats the collapsed columns over the stage, or puts them away.
    func setSidebarFloating(_ floating: Bool) {
        guard floating != isSidebarFloating, !floating || !sidebarIsVisible else { return }
        let cards = [sidebarCard, sessionCard]
        if floating {
            responderBeforeFloating = window?.firstResponder as? NSView
        } else if let responder = window?.firstResponder as? NSView, cards.contains(where: responder.isDescendant(of:)) {
            if let previous = responderBeforeFloating, previous.window === window, !previous.isHiddenOrHasHiddenAncestor {
                window?.makeFirstResponder(previous)
            } else {
                (window as? CorralWindow)?.focusActivePane?()
            }
        }
        isSidebarFloating = floating
        applySidebarPresentation()
        if floating, !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            cards.forEach { $0.alphaValue = 0 }
            NSAnimationContext.runAnimationGroup { context in
                context.duration = 0.12
                cards.forEach { $0.animator().alphaValue = 1 }
            }
        }
    }
    /// Window-space rectangles that keep floating columns open: the expand control, the bridge from it down to the
    /// columns, and the columns with the gutter between them.
    var sidebarHoverRegion: [NSRect] {
        let control = tabBar.expandSidebarButton.convert(tabBar.expandSidebarButton.bounds, to: nil)
        var columns = sidebarCard.convert(sidebarCard.bounds, to: nil)
        if !sessionCard.isHidden { columns = columns.union(sessionCard.convert(sessionCard.bounds, to: nil)) }
        let minX = min(control.minX, columns.minX), maxX = max(control.maxX, columns.maxX)
        return [control, NSRect(x: minX, y: columns.maxY, width: maxX - minX, height: max(0, control.minY - columns.maxY)), columns]
    }
    /// A dialog, the hosts card, a sheet, a modal, a text edit or a press holds the floating columns open.
    var sidebarOverlayIsBusy: Bool {
        if NSApp.modalWindow != nil || NSEvent.pressedMouseButtons != 0 || (sidebar.agentsTable as? CorralAgentTableView)?.isTrackingPress == true { return true }
        // Dialogs draw over the whole window, not inside the cards; the hosts card is its own panel off the floating footer.
        if let window, CorralDialogViewController.isPresented(over: window) || window.attachedSheet != nil
            || NSApp.windows.contains(where: { ($0 as? CorralAnchoredCardPanel)?.anchorWindow === window && $0.isVisible }) { return true }
        guard let editor = window?.firstResponder as? NSText else { return false }
        return [sidebarCard, sessionCard].contains { editor.isDescendant(of: $0) }
    }
    #if DEBUG
    /// Acceptance runs cannot move the real cursor; they hand the floating sidebar the pointer to read when a lock ends,
    /// or nil to go back to the real cursor.
    public func overrideSidebarCursor(_ location: (() -> NSPoint?)?) {
        sidebarHover.cursorLocation = location ?? { [weak self] in self?.window?.mouseLocationOutsideOfEventStream }
    }
    #endif
    private func applySidebarPresentation() {
        let shown = sidebarIsVisible || isSidebarFloating
        updateSidebarColumns()
        sidebarCard.isHidden = !shown
        sidebar.isHidden = !shown
        for card in [sidebarCard, sessionCard] {
            card.isFloating = isSidebarFloating
            card.alphaValue = 1
        }
        tabBar.expandSidebarButton.isLatched = isSidebarFloating
        orderCards()
        needsLayout = true
    }
    /// Docked cards sit under the stage so their shadows fall on the canvas, never on a pane; floating ones sit over it.
    /// `sortSubviews` reorders without removing the cards, so their constraints, responders and tracking stay intact.
    private func orderCards() {
        let cards: [NSView] = [sidebarCard, sessionCard]
        var desired = subviews.filter { view in !cards.contains { $0 === view } }
        let anchor = isSidebarFloating ? previewBanner : titleBar
        desired.insert(contentsOf: cards, at: (desired.firstIndex { $0 === anchor } ?? desired.count - 1) + 1)
        guard !zip(subviews, desired).allSatisfy({ $0 === $1 }) else { return }
        var ranks = Dictionary(uniqueKeysWithValues: desired.enumerated().map { (ObjectIdentifier($1), $0) })
        withUnsafeMutablePointer(to: &ranks) { pointer in
            sortSubviews({ lhs, rhs, context in
                let ranks = context!.assumingMemoryBound(to: [ObjectIdentifier: Int].self).pointee
                let left = ranks[ObjectIdentifier(lhs)] ?? 0, right = ranks[ObjectIdentifier(rhs)] ?? 0
                return left < right ? .orderedAscending : left > right ? .orderedDescending : .orderedSame
            }, context: pointer)
        }
    }
    public func selectTab(id: UUID) {
        guard tabs.contains(where: { $0.id == id }) else { return }
        tabSwitchTelemetry.beginSwitch(); defer { tabSwitchTelemetry.endSwitch() }
        activeTabID = id; stageContainer.activeTabID = id
        for tab in tabs { tab.contentView.isHidden = tab.id != id }
        tabBar.setTabs(tabs, selectedTabID: id)
        if let selected = tabs.first(where: { $0.id == id }), let focus = firstFocusableView(in: selected.contentView) { window?.makeFirstResponder(focus) }
    }
    public func closeTab(id: UUID) {
        guard let index = tabs.firstIndex(where: { $0.id == id }) else { return }
        tabs[index].contentView.removeFromSuperview(); tabs.remove(at: index)
        let next = activeTabID == id ? tabs.dropFirst(max(0, index - 1)).first?.id ?? tabs.last?.id : activeTabID
        activeTabID = nil; tabBar.setTabs(tabs, selectedTabID: next); stageContainer.showEmptyState(tabs.isEmpty, action: nil)
        if let next { selectTab(id: next) }
    }
    public func view(forTab id: UUID) -> NSView? { tabs.first(where: { $0.id == id })?.contentView }
    public func renameTab(id: UUID, title: String) { guard !title.isEmpty, let tab = tabs.first(where: { $0.id == id }) else { return }; tab.title = title; tab.isCustomTitle = true; tabBar.setTabs(tabs, selectedTabID: activeTabID) }
    fileprivate func performTabContextAction(_ id: UUID, _ action: String) {
        guard let index = tabs.firstIndex(where: { $0.id == id }), let tab = tabs.first(where: { $0.id == id }) else { return }
        switch action {
        case "pin", "splitRight", "splitDown": onTabContextAction?(id, action)
        case "close": tabBar.close(id)
        case "closeOthers": tabs.filter { $0.id != id && !$0.isPinned }.map(\.id).forEach(closeTab(id:))
        case "closeRight": Array(tabs.suffix(from: index + 1)).filter { !$0.isPinned }.map(\.id).forEach(closeTab(id:))
        case "resetTitle": tab.title = tab.defaultTitle; tab.isCustomTitle = false; tabBar.setTabs(tabs, selectedTabID: activeTabID); onTabContextAction?(id, action)
        default: onTabContextAction?(id, action)
        }
    }
    public func reorderTab(id: UUID, to targetIndex: Int) {
        guard let source = tabs.firstIndex(where: { $0.id == id }) else { return }
        var remaining = tabs
        let tab = remaining.remove(at: source)
        let pinnedCount = remaining.filter(\.isPinned).count
        let lowerBound = tab.isPinned ? 0 : pinnedCount
        let upperBound = tab.isPinned ? pinnedCount : remaining.count
        let destination = min(max(targetIndex, lowerBound), upperBound)
        guard source != destination else { return }
        remaining.insert(tab, at: destination)
        tabs = remaining
        tabBar.setTabs(tabs, selectedTabID: activeTabID)
    }
    public func setTheme(_ mode: CorralThemeMode) {
        CorralAestheticTokens.themeMode = mode
        lastObservedEffectiveAppearance = NSApp.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) ?? .aqua
        window?.backgroundColor = CorralAestheticTokens.canvas
        titleBar.refreshTheme(); sidebar.refreshTheme(); tabBar.refreshTheme()
        applyTheme(to: self)
        // Card layers are not view colors, so the recursive remap above cannot reach them.
        sidebarCard.refreshTheme(); sessionCard.refreshTheme(); stageContainer.splitView.refreshTheme()
    }
    public override func performKeyEquivalent(with event: NSEvent) -> Bool {
        guard event.modifierFlags.contains(.command) else { return super.performKeyEquivalent(with: event) }
        guard event.keyCode == 17 else { return super.performKeyEquivalent(with: event) }
        onCreateTab?()
        return true
    }
    private func toggleSidebar() {
        setSidebarCollapsed(sidebarIsVisible)
        onToggleSidebar?()
    }
    /// Drops down below the button. One direction serves both Spaces and Agents; the checks mark the current direction
    /// and the saved column layout.
    @objc private func showViewOptions(_ sender: NSButton) {
        let menu = NSMenu(title: "视图选项")
        for (title, order) in [("自上而下", SidebarOrder.topDown), ("自下往上", SidebarOrder.bottomUp)] {
            let item = menu.addItem(withTitle: title, action: #selector(chooseSidebarOrder(_:)), keyEquivalent: "")
            item.target = self; item.representedObject = order; item.state = sidebar.order == order ? .on : .off
        }
        menu.addItem(.separator())
        for (title, layout) in [("单列", SidebarLayout.singleColumn), ("双列", SidebarLayout.twoColumn)] {
            let item = menu.addItem(withTitle: title, action: #selector(chooseSidebarLayout(_:)), keyEquivalent: "")
            item.target = self; item.representedObject = layout; item.state = sidebarLayout == layout ? .on : .off
        }
        menu.popUp(positioning: nil, at: NSPoint(x: 0, y: sender.bounds.maxY + 4), in: sender)
    }
    @objc private func chooseSidebarOrder(_ item: NSMenuItem) {
        guard let order = item.representedObject as? SidebarOrder, order != sidebar.order else { return }
        sidebar.setOrder(order)
        onSetSidebarOrder?(order)
    }
    @objc private func chooseSidebarLayout(_ item: NSMenuItem) {
        guard let layout = item.representedObject as? SidebarLayout, layout != sidebarLayout else { return }
        setSidebarLayout(layout)
        onSetSidebarLayout?(layout)
    }
    private func attach(_ tab: CorralTab) {
        let view = tab.contentView; view.translatesAutoresizingMaskIntoConstraints = false; view.isHidden = true; stageContainer.addTabContent(view)
        NSLayoutConstraint.activate([view.leadingAnchor.constraint(equalTo: stageContainer.leadingAnchor), view.trailingAnchor.constraint(equalTo: stageContainer.trailingAnchor), view.topAnchor.constraint(equalTo: stageContainer.topAnchor), view.bottomAnchor.constraint(equalTo: stageContainer.bottomAnchor)])
    }
    @objc private func exitPreview() { if previewSessionID != nil { onClosePreview?() } }
    private func updatePreviewBanner() { previewBanner.isHidden = previewSessionID == nil || !showsPreviewBanner }
    private func firstFocusableView(in view: NSView) -> NSView? { if view.acceptsFirstResponder { return view }; for child in view.subviews { if let result = firstFocusableView(in: child) { return result } }; return nil }
    private func applyTheme(to view: NSView) {
        if view === self || view === titleBar || view === tabBar || view === stageContainer { view.layer?.backgroundColor = CorralAestheticTokens.canvas.cgColor }
        if view === sidebar { view.layer?.backgroundColor = nil }
        if let background = view.layer?.backgroundColor, let color = NSColor(cgColor: background) { view.layer?.backgroundColor = CorralAestheticTokens.remap(color).cgColor }
        if let border = view.layer?.borderColor, let color = NSColor(cgColor: border) { view.layer?.borderColor = CorralAestheticTokens.remap(color).cgColor }
        if let shadow = view.layer?.shadowColor, let color = NSColor(cgColor: shadow) { view.layer?.shadowColor = CorralAestheticTokens.remap(color).cgColor }
        if let field = view as? NSTextField {
            if let textColor = field.textColor { field.textColor = CorralAestheticTokens.remap(textColor) }
            if let backgroundColor = field.backgroundColor { field.backgroundColor = CorralAestheticTokens.remap(backgroundColor) }
        }
        if let button = view as? NSButton, let tint = button.contentTintColor { button.contentTintColor = CorralAestheticTokens.remap(tint) }
        if let table = view as? NSTableView { table.backgroundColor = .clear }
        if let badge = view as? CorralDeviceBadgeView { badge.refreshTheme() }
        if let status = view as? CorralStatusIndicatorView { status.refreshTheme() }
        if let provider = view as? CorralProviderIconView { provider.refreshTheme() }
        if let settings = view as? CorralSettingsButton { settings.refreshTheme() }
        view.subviews.forEach { applyTheme(to: $0) }
        view.needsDisplay = true
    }
}
