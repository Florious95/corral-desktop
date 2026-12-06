import AppKit

public struct CorralModelChoice: Equatable, Sendable {
    public let id, provider, name: String
    /// The native catalog marks reasoning models; shown as a spark, never used to route.
    public let reasoning: Bool
    public init(id: String, provider: String, name: String, reasoning: Bool = false) {
        self.id = id; self.provider = provider; self.name = name; self.reasoning = reasoning
    }
}
public struct CorralCommandChoice: Equatable, Sendable {
    public let name, detail, source: String
    public init(name: String, detail: String, source: String) { self.name = name; self.detail = detail; self.source = source }
}
public struct CorralPromptTemplate: Codable, Equatable, Sendable {
    public let id: UUID
    public var title, text: String
    public init(id: UUID = UUID(), title: String, text: String) { self.id = id; self.title = title; self.text = text }
}
public struct CorralComposerAttachment: Equatable, Sendable {
    public let id: UUID
    public let url: URL
    public let isImage: Bool
    public var remotePath: String?
    public var preview: Data?
    public init(id: UUID = UUID(), url: URL, isImage: Bool, remotePath: String? = nil, preview: Data? = nil) {
        self.id = id; self.url = url; self.isImage = isImage; self.remotePath = remotePath; self.preview = preview
    }
}

/// Model and thinking strength exactly as the current native session reports them: provider-grouped model chips over
/// a thinking segmented control, in a popover that hugs its content. A choice moves only once the native state
/// confirms it; until then the requested chip or segment carries a spinner.
@MainActor
public final class CorralModelPickerController: NSViewController {
    public static let width: CGFloat = 392
    static let inset: CGFloat = 16
    static let chipHeight: CGFloat = 34
    static let chipGap: CGFloat = 8
    /// About seven rows of chips; a longer catalog scrolls inside the popover instead of growing it.
    static let maximumModelsHeight: CGFloat = 290
    /// The thinking slot is always a regular `CorralSegmentedControl` tall, whether it holds the bar or a note,
    /// so levels arriving after the models never resize the popover.
    static let thinkingHeight: CGFloat = 38

    public let statusLabel = NSTextField(wrappingLabelWithString: "")
    /// The catalog's chips, in provider-group order.
    public private(set) var chips: [CorralModelChip] = []
    /// nil while the current model offers fewer than two thinking levels.
    public private(set) var thinkingControl: CorralSegmentedControl?
    public var onModel: ((CorralModelChoice) -> Void)?
    public var onLevel: ((String) -> Void)?
    public var onRefresh: (() -> Void)?
    private var popover: NSPopover?
    private struct Snapshot: Equatable {
        let models: [CorralModelChoice]; let levels: [String]
        let provider, model, level: String?
        let enabled, pending, modelsLoading, levelsLoading: Bool
        let status: String
    }
    private var snapshot: Snapshot?
    private var shown: (models: [CorralModelChoice], levels: [String]) = ([], [])
    /// The model the shown levels belong to.
    private var shownLevelsOwner: String?
    private var requestedModel: CorralModelChoice?
    private var requestedLevel: String?
    private var groups: [(provider: String, label: NSTextField?, chips: [CorralModelChip])] = []
    private let heading = NSTextField(labelWithString: "模型与思考")
    private let refresh = CorralGlyphButton(glyph: .refresh, size: 13, label: "重新读取模型与思考选项")
    private let modelsHeading = NSTextField(labelWithString: "模型")
    private let levelsHeading = NSTextField(labelWithString: "思考强度")
    private let modelsScroll = NSScrollView()
    private let modelsDocument = CorralFlippedView()
    private let modelsNote = NSTextField(wrappingLabelWithString: "")
    private let levelsTrack = NSView()
    private let levelsNote = NSTextField(labelWithString: "")
    private let divider = NSView()

    public override func loadView() {
        view = CorralFlippedView(frame: NSRect(x: 0, y: 0, width: Self.width, height: 160))
        view.setAccessibilityIdentifier("corral.model.picker")
        refresh.target = self; refresh.action = #selector(reload)
        refresh.setAccessibilityIdentifier("corral.model.refresh")
        modelsDocument.setAccessibilityElement(true); modelsDocument.setAccessibilityRole(.group)
        modelsDocument.setAccessibilityLabel("模型"); modelsDocument.setAccessibilityIdentifier("corral.model.choices")
        modelsScroll.documentView = modelsDocument; modelsScroll.drawsBackground = false; modelsScroll.borderType = .noBorder
        modelsScroll.hasVerticalScroller = true; modelsScroll.autohidesScrollers = true; modelsScroll.scrollerStyle = .overlay
        statusLabel.setAccessibilityIdentifier("corral.model.status")
        statusLabel.maximumNumberOfLines = 3; modelsNote.maximumNumberOfLines = 3
        levelsNote.alignment = .center; levelsNote.lineBreakMode = .byTruncatingTail
        divider.wantsLayer = true
        levelsTrack.wantsLayer = true; levelsTrack.layer?.cornerRadius = 8; levelsTrack.layer?.borderWidth = 1; levelsTrack.addSubview(levelsNote)
        for child in [heading, refresh, modelsHeading, modelsScroll, modelsNote, divider, levelsHeading, levelsTrack, statusLabel] as [NSView] { view.addSubview(child) }
        restyle(); relayout()
    }

    public func present(relativeTo source: NSView) {
        guard source.window != nil else { return }
        loadViewIfNeeded(); restyle(); relayout()
        let panel = NSPopover(); panel.behavior = .transient; panel.contentViewController = self
        panel.appearance = source.window?.effectiveAppearance
        panel.contentSize = preferredContentSize; popover = panel
        panel.show(relativeTo: source.bounds, of: source, preferredEdge: .maxY)
    }
    public func close() { popover?.close(); popover = nil }

    /// `modelsLoading` / `levelsLoading` say a catalog read is in flight; `pending` covers a change until the native
    /// state confirms it.
    public func apply(models: [CorralModelChoice], levels: [String], currentProvider: String?, currentModel: String?, currentLevel: String?,
                      enabled: Bool, pending: Bool, status: String, modelsLoading: Bool = false, levelsLoading: Bool = false) {
        loadViewIfNeeded()
        let next = Snapshot(models: models, levels: levels, provider: currentProvider, model: currentModel, level: currentLevel, enabled: enabled,
                            pending: pending, modelsLoading: modelsLoading, levelsLoading: levelsLoading, status: status)
        guard snapshot != next else { return }; snapshot = next
        if !pending { requestedModel = nil; requestedLevel = nil }
        // Re-reading the same session's catalogs keeps the last ones on screen until fresh ones arrive, so opening
        // never collapses and regrows. Levels are kept only while they still belong to the current model.
        let owner = currentProvider.flatMap { provider in currentModel.map { provider + "\u{1F}" + $0 } }
        let visible: (models: [CorralModelChoice], levels: [String]) = (models.isEmpty && modelsLoading ? shown.models : models,
                                                                         levels.isEmpty && levelsLoading && owner == shownLevelsOwner ? shown.levels : levels)
        if visible.models != shown.models { rebuildChips(visible.models) }
        if visible.levels != shown.levels { rebuildThinking(visible.levels) }
        shown = visible; shownLevelsOwner = visible.levels.isEmpty ? nil : owner
        for chip in chips {
            chip.isSelected = chip.choice.id == currentModel && chip.choice.provider == currentProvider
            chip.isPending = pending && chip.choice == requestedModel
            chip.isEnabled = enabled && !pending
        }
        thinkingControl?.selectedID = currentLevel
        thinkingControl?.pendingID = pending ? requestedLevel : nil
        thinkingControl?.isEnabled = enabled && !pending
        modelsNote.stringValue = modelsLoading ? "正在读取可用模型…" : status
        levelsNote.stringValue = visible.levels.count == 1 ? "当前模型不支持调节思考强度" : levelsLoading ? "正在读取…" : "暂无可调整的思考选项"
        statusLabel.stringValue = status
        refresh.isEnabled = enabled && !pending
        relayout()
    }

    public static func levelTitle(_ value: String) -> String {
        switch value { case "off": "关闭"; case "minimal": "最少"; case "low": "低"; case "medium": "中"; case "high": "高"; case "xhigh": "超高"; case "max": "最高"; default: value }
    }

    private func rebuildChips(_ models: [CorralModelChoice]) {
        modelsDocument.subviews.forEach { $0.removeFromSuperview() }
        var order: [String] = [], grouped: [String: [CorralModelChoice]] = [:]
        for model in models {
            if grouped[model.provider] == nil { order.append(model.provider) }
            grouped[model.provider, default: []].append(model)
        }
        groups = order.map { provider in
            // A single provider needs no group title.
            let label = order.count > 1 ? NSTextField(labelWithString: "") : nil
            let chips = (grouped[provider] ?? []).map { CorralModelChip(choice: $0, target: self, action: #selector(chooseModel(_:))) }
            if let label { modelsDocument.addSubview(label) }
            chips.forEach(modelsDocument.addSubview)
            return (provider, label, chips)
        }
        chips = groups.flatMap(\.chips)
        restyle()
    }

    private func rebuildThinking(_ levels: [String]) {
        thinkingControl?.removeFromSuperview(); thinkingControl = nil
        guard levels.count > 1 else { return }
        let control = CorralSegmentedControl(segments: levels.map { .init(id: $0, title: Self.levelTitle($0)) }, identifier: "corral.thinking.choices")
        control.setAccessibilityLabel("思考强度"); control.tintsSelection = true
        control.onSelect = { [weak self] in self?.chooseLevel($0) }
        view.addSubview(control); thinkingControl = control
    }

    private func restyle() {
        heading.font = .systemFont(ofSize: 14, weight: .semibold); heading.textColor = CorralAestheticTokens.text
        for label in [modelsHeading, levelsHeading] { label.font = .systemFont(ofSize: 11.5, weight: .semibold); label.textColor = CorralAestheticTokens.textSecondary }
        for group in groups {
            group.label?.attributedStringValue = NSAttributedString(string: group.provider.uppercased(), attributes: [
                .font: NSFont.systemFont(ofSize: 10, weight: .medium), .kern: 0.6, .foregroundColor: CorralAestheticTokens.textMuted.withAlphaComponent(0.8)])
            group.label?.lineBreakMode = .byTruncatingTail
        }
        for note in [modelsNote, levelsNote] { note.font = .systemFont(ofSize: 12); note.textColor = CorralAestheticTokens.textMuted }
        levelsTrack.layer?.backgroundColor = CorralAestheticTokens.surface0.cgColor; levelsTrack.layer?.borderColor = CorralAestheticTokens.borderSubtle.cgColor
        statusLabel.font = .systemFont(ofSize: 11); statusLabel.textColor = CorralAestheticTokens.textMuted
        divider.layer?.backgroundColor = CorralAestheticTokens.borderSubtle.cgColor
        chips.forEach { $0.needsDisplay = true }
        thinkingControl?.refreshTheme(); refresh.refreshTheme()
    }

    /// Frames everything top-down and makes the popover exactly as tall as the result.
    private func relayout() {
        let inset = Self.inset, inner = Self.width - inset * 2
        var y: CGFloat = 14
        heading.frame = CGRect(x: inset, y: y + 1, width: inner - 32, height: 18)
        refresh.frame = CGRect(x: Self.width - inset - 20, y: y - 2, width: 24, height: 24)
        y += 20 + 12
        modelsHeading.frame = CGRect(x: inset, y: y, width: inner, height: 15); y += 15 + 8
        modelsScroll.isHidden = chips.isEmpty; modelsNote.isHidden = !chips.isEmpty
        if chips.isEmpty {
            let height = Self.height(of: modelsNote, width: inner)
            modelsNote.frame = CGRect(x: inset, y: y, width: inner, height: height); y += height
        } else {
            let content = layoutChips(width: inner), visible = min(content, Self.maximumModelsHeight)
            modelsScroll.frame = CGRect(x: inset, y: y, width: inner, height: visible)
            modelsDocument.frame = CGRect(x: 0, y: 0, width: inner, height: content)
            y += visible
        }
        y += 14; divider.frame = CGRect(x: inset, y: y, width: inner, height: 1); y += 1 + 14
        levelsHeading.frame = CGRect(x: inset, y: y, width: inner, height: 15); y += 15 + 8
        let slot = CGRect(x: inset, y: y, width: inner, height: Self.thinkingHeight); y += slot.height
        levelsTrack.isHidden = thinkingControl != nil
        if let control = thinkingControl { control.frame = slot; control.needsLayout = true }
        else {
            levelsTrack.frame = slot
            let height = ceil(levelsNote.intrinsicContentSize.height)
            levelsNote.frame = CGRect(x: 12, y: floor((slot.height - height) / 2), width: slot.width - 24, height: height)
        }
        // Without chips the catalog note already carries the status.
        statusLabel.isHidden = chips.isEmpty || statusLabel.stringValue.isEmpty
        if !statusLabel.isHidden {
            y += 12; let height = Self.height(of: statusLabel, width: inner)
            statusLabel.frame = CGRect(x: inset, y: y, width: inner, height: height); y += height
        }
        let size = NSSize(width: Self.width, height: ceil(y + inset))
        guard preferredContentSize != size else { return }
        preferredContentSize = size
        if let popover, popover.isShown { popover.contentSize = size } else { view.setFrameSize(size) }
    }

    private func layoutChips(width: CGFloat) -> CGFloat {
        let column = floor((width - Self.chipGap) / 2)
        var y: CGFloat = 0
        for (index, group) in groups.enumerated() {
            if index > 0 { y += 12 }
            if let label = group.label { label.frame = CGRect(x: 0, y: y, width: width, height: 14); y += 14 + 6 }
            for (offset, chip) in group.chips.enumerated() {
                chip.frame = CGRect(x: offset % 2 == 0 ? 0 : width - column, y: y + CGFloat(offset / 2) * (Self.chipHeight + Self.chipGap), width: column, height: Self.chipHeight)
            }
            let rows = CGFloat((group.chips.count + 1) / 2)
            y += rows * Self.chipHeight + max(0, rows - 1) * Self.chipGap
        }
        return y
    }

    private static func height(of label: NSTextField, width: CGFloat) -> CGFloat {
        guard !label.stringValue.isEmpty else { return 0 }
        label.preferredMaxLayoutWidth = width
        return ceil(label.intrinsicContentSize.height)
    }

    @objc private func chooseModel(_ sender: CorralModelChip) {
        sender.syncState()
        guard sender.isEnabled, !sender.isSelected else { return }
        requestedModel = sender.choice; requestedLevel = nil
        onModel?(sender.choice)
    }
    private func chooseLevel(_ level: String) { requestedLevel = level; requestedModel = nil; onLevel?(level) }
    @objc private func reload() { onRefresh?() }
}

/// One native model in the picker grid: Corral tile chrome (hover, pressed, accent selection ring), a check on the
/// confirmed model, a spinner on the requested one and a spark on reasoning models.
@MainActor
public final class CorralModelChip: NSButton {
    public let choice: CorralModelChoice
    public var isSelected = false { didSet { if oldValue != isSelected { syncState() } } }
    public var isPending = false { didSet { if oldValue != isPending { syncState() } } }
    private var hovering = false { didSet { needsDisplay = true } }
    private let spinner = NSProgressIndicator()

    init(choice: CorralModelChoice, target: AnyObject, action: Selector) {
        self.choice = choice
        super.init(frame: .zero)
        title = choice.name; self.target = target; self.action = action
        isBordered = false; setButtonType(.onOff)
        toolTip = choice.name == choice.id ? "\(choice.provider) · \(choice.id)" : "\(choice.name)\n\(choice.provider) · \(choice.id)"
        setAccessibilityRole(.radioButton); setAccessibilityLabel("\(choice.name)，\(choice.provider)")
        setAccessibilityIdentifier("corral.model.choice.\(choice.provider)/\(choice.id)")
        spinner.style = .spinning; spinner.controlSize = .small; spinner.isDisplayedWhenStopped = false
        addSubview(spinner)
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInActiveApp, .inVisibleRect], owner: self))
        syncState()
    }
    required init?(coder: NSCoder) { nil }

    public override var isFlipped: Bool { true }
    public override var isEnabled: Bool { didSet { if !isEnabled { hovering = false }; syncState() } }
    public override func mouseEntered(with event: NSEvent) { hovering = isEnabled }
    public override func mouseExited(with event: NSEvent) { hovering = false }
    public override func drawFocusRingMask() { NSBezierPath(roundedRect: bounds, xRadius: 8, yRadius: 8).fill() }
    public override var focusRingMaskBounds: NSRect { bounds }
    public override func layout() { super.layout(); spinner.frame = CGRect(x: 10, y: (bounds.height - 16) / 2, width: 16, height: 16) }

    /// The confirmed selection owns `state`, never the click itself.
    func syncState() {
        state = isSelected ? .on : .off
        setAccessibilitySelected(isSelected)
        alphaValue = isEnabled || isPending ? 1 : 0.55
        if isPending { spinner.startAnimation(nil) } else { spinner.stopAnimation(nil) }
        needsDisplay = true
    }

    public override func draw(_ dirtyRect: NSRect) {
        let accent = CorralAestheticTokens.accent, marked = isSelected || isPending
        let ring: CGFloat = isSelected ? 1.5 : 1
        let shape = NSBezierPath(roundedRect: bounds.insetBy(dx: ring / 2, dy: ring / 2), xRadius: 8, yRadius: 8)
        let fill: NSColor = marked ? accent.withAlphaComponent(CorralAestheticTokens.isDark ? 0.18 : 0.10)
            : isHighlighted && isEnabled ? CorralAestheticTokens.hover : hovering ? CorralAestheticTokens.hoverTile : CorralAestheticTokens.hoverSubtle
        fill.setFill(); shape.fill()
        shape.lineWidth = ring
        (isSelected ? accent : isPending ? accent.withAlphaComponent(0.5) : CorralAestheticTokens.ringTile).setStroke(); shape.stroke()
        if isSelected { glyph(.check, x: 12, tint: accent) }
        let x: CGFloat = marked ? 30 : 12, spark: CGFloat = choice.reasoning ? 20 : 0
        let font = NSFont.systemFont(ofSize: 12.5, weight: isSelected ? .semibold : .medium)
        let line = ceil(font.ascender - font.descender + font.leading)
        let style = NSMutableParagraphStyle(); style.lineBreakMode = .byTruncatingTail
        (title as NSString).draw(with: NSRect(x: x, y: (bounds.height - line) / 2, width: max(0, bounds.width - x - 12 - spark), height: line),
                                 options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine],
                                 attributes: [.font: font, .foregroundColor: CorralAestheticTokens.text, .paragraphStyle: style])
        if choice.reasoning { glyph(.sparkles, x: bounds.width - 24, tint: marked ? accent : CorralAestheticTokens.textMuted) }
    }

    private func glyph(_ icon: CorralLegacyIcon, x: CGFloat, tint: NSColor) {
        CorralLegacyIcon.image(icon, size: 12, tint: tint)?.draw(in: NSRect(x: x, y: (bounds.height - 12) / 2, width: 12, height: 12),
                                                                from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
    }
}

/// Local prompt CRUD; applying a template is always a separate explicit action, never a model send.
@MainActor
public final class CorralPromptLibraryController: CorralDialogViewController, NSTableViewDataSource, NSTableViewDelegate {
    public var onSave: (([CorralPromptTemplate]) -> Bool)?
    public var onUse: ((String) -> Void)?
    public private(set) var templates: [CorralPromptTemplate]
    public let titleField = NSTextField()
    public let editor = NSTextView()
    private let table = NSTableView()
    private let status = NSTextField(labelWithString: "")
    private var editingID: UUID?
    public init(templates: [CorralPromptTemplate]) { self.templates = templates; super.init() }
    public required init?(coder: NSCoder) { nil }
    public override func loadView() {
        view = rootView(size: NSSize(width: 540, height: 490))
        view.setAccessibilityIdentifier("corral.prompts.library")
        let heading = NSTextField(labelWithString: "快捷指令与 Prompt 模板")
        heading.font = .systemFont(ofSize: 19, weight: .semibold)
        let list = NSScrollView(); list.hasVerticalScroller = true; list.documentView = table
        let column = NSTableColumn(identifier: .init("title")); table.addTableColumn(column)
        table.headerView = nil; table.rowHeight = 28; table.dataSource = self; table.delegate = self
        table.setAccessibilityIdentifier("corral.prompts.list")
        titleField.placeholderString = "模板名称"; titleField.setAccessibilityIdentifier("corral.prompts.title")
        editor.isRichText = false; editor.importsGraphics = false; editor.font = .systemFont(ofSize: 13)
        editor.textContainerInset = NSSize(width: 8, height: 8); editor.isHorizontallyResizable = false
        editor.autoresizingMask = [.width]; editor.textContainer?.widthTracksTextView = true
        editor.setAccessibilityIdentifier("corral.prompts.editor")
        let text = NSScrollView(); text.hasVerticalScroller = true; text.documentView = editor
        let add = NSButton(title: "新增", target: self, action: #selector(addTemplate))
        let save = NSButton(title: "保存", target: self, action: #selector(saveTemplate))
        let delete = NSButton(title: "删除", target: self, action: #selector(deleteTemplate))
        let use = NSButton(title: "插入草稿", target: self, action: #selector(useTemplate))
        let close = NSButton(title: "关闭", target: self, action: #selector(closeLibrary))
        for (button, id) in [(add,"add"),(save,"save"),(delete,"delete"),(use,"use"),(close,"close")] { button.setAccessibilityIdentifier("corral.prompts." + id) }
        let buttons = NSStackView(views: [add, save, delete, use, close]); buttons.spacing = 8
        status.font = .systemFont(ofSize: 11); status.textColor = CorralAestheticTokens.textMuted
        let stack = NSStackView(views: [heading, list, titleField, text, status, buttons]); stack.orientation = .vertical; stack.spacing = 12; stack.alignment = .leading
        stack.translatesAutoresizingMaskIntoConstraints = false; view.addSubview(stack)
        NSLayoutConstraint.activate([stack.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 20), stack.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -20), stack.topAnchor.constraint(equalTo: view.topAnchor, constant: 20), list.heightAnchor.constraint(equalToConstant: 108), text.heightAnchor.constraint(equalToConstant: 184)])
        for child in [list, titleField, text, status] as [NSView] { child.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true }
        status.stringValue = "保存在当前客户端；插入只追加草稿，不自动发送。"
    }
    public func numberOfRows(in tableView: NSTableView) -> Int { templates.count }
    public func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? { NSTextField(labelWithString: templates[row].title) }
    public func tableViewSelectionDidChange(_ notification: Notification) {
        guard templates.indices.contains(table.selectedRow) else { return }
        let value = templates[table.selectedRow]; editingID = value.id; titleField.stringValue = value.title; editor.string = value.text
    }
    @objc private func addTemplate() { editingID = nil; table.deselectAll(nil); titleField.stringValue = ""; editor.string = ""; view.window?.makeFirstResponder(titleField) }
    @objc private func saveTemplate() {
        guard !editor.hasMarkedText(), (titleField.currentEditor() as? NSTextView)?.hasMarkedText() != true else { return }
        let name = titleField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, name.count <= 120, !editor.string.isEmpty else { status.stringValue = "请填写名称（最多120字符）与内容。"; return }
        var updated = templates
        let item = CorralPromptTemplate(id: editingID ?? UUID(), title: name, text: editor.string)
        if let i = updated.firstIndex(where: { $0.id == item.id }) { updated[i] = item } else { updated.append(item) }
        guard onSave?(updated) == true else { status.stringValue = "未保存：最多100项、合计1MiB。"; return }
        templates = updated; editingID = item.id; table.reloadData(); status.stringValue = "已保存"
    }
    @objc private func deleteTemplate() {
        guard let editingID else { return }
        let updated = templates.filter { $0.id != editingID }
        guard onSave?(updated) == true else { return }
        templates = updated; table.reloadData(); addTemplate(); status.stringValue = "已删除"
    }
    @objc private func useTemplate() { guard !editor.hasMarkedText(), !editor.string.isEmpty else { return }; onUse?(editor.string); closeDialog() }
    @objc private func closeLibrary() { closeDialog() }
}
