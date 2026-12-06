import AppKit

@MainActor
public final class SessionContextMenuController: NSObject {
    public let sessionID: UUID
    public let menu: NSMenu
    private let favorite: (UUID, Bool) -> Void
    private let close: (UUID) -> Void
    private let isFavorite: Bool
    private let addToCurrentTab: ((UUID) -> Void)?

    public init(
        sessionID: UUID,
        isFavorite: Bool,
        onAddToCurrentTab: ((UUID) -> Void)? = nil,
        onFavorite: @escaping (UUID, Bool) -> Void,
        onClose: @escaping (UUID) -> Void
    ) {
        self.sessionID = sessionID
        self.isFavorite = isFavorite
        addToCurrentTab = onAddToCurrentTab
        favorite = onFavorite
        close = onClose
        menu = NSMenu(title: "Agent")
        super.init()
        menu.autoenablesItems = false
        if onAddToCurrentTab != nil {
            let addItem = menu.addItem(withTitle: "添加到当前标签页", action: #selector(addToActiveTab), keyEquivalent: "")
            addItem.target = self
            addItem.image = CorralLegacyIcon.image(.split, size: 15)
        }
        let favoriteItem = menu.addItem(withTitle: isFavorite ? "取消收藏" : "收藏", action: #selector(toggleFavorite), keyEquivalent: "")
        favoriteItem.target = self
        favoriteItem.image = CorralLegacyIcon.image(isFavorite ? .star : .starOutline, size: 15)
        let closeItem = menu.addItem(withTitle: "关闭 agent-cli", action: #selector(closeSession), keyEquivalent: "")
        closeItem.target = self
        closeItem.image = CorralLegacyIcon.image(.trash, size: 15)
    }

    @objc private func addToActiveTab() { addToCurrentTab?(sessionID) }
    @objc private func toggleFavorite() { favorite(sessionID, !isFavorite) }
    @objc private func closeSession() { close(sessionID) }
}

@MainActor
public enum SessionContextMenuBuilder {
    public static func makeMenu(
        for sessionID: UUID,
        isFavorite: Bool = false,
        onAddToCurrentTab: ((UUID) -> Void)? = nil,
        onFavorite: @escaping (UUID, Bool) -> Void,
        onClose: @escaping (UUID) -> Void
    ) -> SessionContextMenuController {
        SessionContextMenuController(sessionID: sessionID, isFavorite: isFavorite, onAddToCurrentTab: onAddToCurrentTab,
                                     onFavorite: onFavorite, onClose: onClose)
    }
}
