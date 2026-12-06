import AppKit

/// Window and pane actions only; copying, pasting and selection stay on the keyboard.
@MainActor
public final class CorralTerminalContextMenu: NSMenu {
    @MainActor
    public struct WorkspaceActions {
        public let onAdapt: () -> Void
        public let onClosePane: () -> Void
        /// Offered only for a terminal pane whose agent can also be shown as the structured GUI.
        public let onSwitchToGUI: (() -> Void)?

        public init(onAdapt: @escaping () -> Void, onClosePane: @escaping () -> Void, onSwitchToGUI: (() -> Void)? = nil) {
            self.onAdapt = onAdapt
            self.onClosePane = onClosePane
            self.onSwitchToGUI = onSwitchToGUI
        }
    }

    private let workspaceActions: WorkspaceActions

    public init(_ workspaceActions: WorkspaceActions) {
        self.workspaceActions = workspaceActions
        super.init(title: "Terminal")
        autoenablesItems = false
        addItem("适应当前窗口", action: #selector(adaptCurrentWindow))
        addItem("关闭此分屏", action: #selector(closePane))
        if workspaceActions.onSwitchToGUI != nil {
            addItem(.separator())
            addItem("切换为 GUI 模式", action: #selector(switchToGUI))
        }
    }

    public required init(coder: NSCoder) { fatalError("CorralTerminalContextMenu is created programmatically") }

    private func addItem(_ title: String, action: Selector) {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
        item.target = self
        addItem(item)
    }

    @objc private func adaptCurrentWindow() { workspaceActions.onAdapt() }
    @objc private func closePane() { workspaceActions.onClosePane() }
    @objc private func switchToGUI() { workspaceActions.onSwitchToGUI?() }
}
