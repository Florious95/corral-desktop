import CorralUI
import Foundation

/// Pi RPC records of a plain `conversation_v1` stream → transcript rows, for hosts that do not offer
/// `conversation_window_v1`. A port of the Android client's reducer (ConversationState.kt): every assistant content
/// block is its own row keyed `m<seq>#<index>` (identical across replays), tools are keyed by their call id, and a
/// record at or below the last applied seq is ignored, so a replay that overlaps live delivery is idempotent.
struct ConversationStreamProjection {
    static let maximumItems = 1500
    static let maximumText = 200_000

    private struct Item {
        let key: String
        var kind: CorralConversationRow.Kind
        var text = ""
        var streaming = false
        var imageCount = 0
        var redacted = false
        var timestamp: Int64?
        var toolName: String?
        var toolPhase: String?
        var arguments: String?
        var output: String?
        var revision: UInt64 = 0
        var finishedTool: Bool { ["succeeded", "failed", "interrupted"].contains(toolPhase ?? "") }
    }

    private(set) var stream: String?
    private(set) var lastSeq: UInt64 = 0
    private(set) var running = false
    private(set) var queued = 0
    /// The host dropped older records, or the local bound did.
    private(set) var historyTruncated = false
    private var items: [Item] = []
    /// The assistant message streaming now; `blocks` maps its content index to a row key.
    private var active: (key: String, blocks: [Int: String])?
    private var revision: UInt64 = 0

    var rows: [CorralConversationRow] {
        items.map {
            CorralConversationRow(id: $0.key, revision: $0.revision, kind: $0.kind, text: $0.text, streaming: $0.streaming,
                                  imageCount: $0.imageCount, redacted: $0.redacted, toolName: $0.toolName, toolPhase: $0.toolPhase,
                                  toolArguments: $0.arguments, toolOutput: $0.output)
        }
    }

    /// The worker restarted the stream (or replays it from the start): keep nothing it is about to replay.
    mutating func reset(stream: String, truncated: Bool) {
        let revision = self.revision
        self = ConversationStreamProjection()
        self.stream = stream; self.revision = revision; historyTruncated = truncated
    }

    mutating func adopt(running: Bool) { self.running = running }

    mutating func apply(seq: UInt64, event: [String: Any]) {
        if seq > 0, seq <= lastSeq { return }
        reduce(seq: seq, event)
        lastSeq = max(lastSeq, seq)
    }

    /// Pi confirmed a new session only when it says so and reports it was not cancelled.
    static func isConfirmedNewSession(_ event: [String: Any]) -> Bool {
        event["type"] as? String == "response" && event["command"] as? String == "new_session" && event["success"] as? Bool == true &&
            (event["data"] as? [String: Any])?["cancelled"] as? Bool == false
    }

    // MARK: Records

    private mutating func reduce(seq: UInt64, _ e: [String: Any]) {
        switch e["type"] as? String {
        case "agent_start": running = true
        case "agent_settled": settle()
        case "message_start": messageStart(seq: seq, e["message"] as? [String: Any] ?? [:])
        case "message_update": messageUpdate(e["assistantMessageEvent"] as? [String: Any] ?? [:])
        case "message_end": messageEnd(seq: seq, e["message"] as? [String: Any] ?? [:])
        case "tool_execution_start": toolStart(e)
        case "tool_execution_update": toolUpdate(e)
        case "tool_execution_end": toolEnd(e)
        case "queue_update": queued = ((e["steering"] as? [Any])?.count ?? 0) + ((e["followUp"] as? [Any])?.count ?? 0)
        case "compaction_end": compactionEnd(seq: seq, e)
        case "auto_retry_end":
            if e["success"] as? Bool == false { notice(seq: seq, "多次重试后仍然失败", detail: Self.string(e["finalError"])) }
        case "extension_ui_request":
            switch e["method"] as? String {
            case "notify": notice(seq: seq, Self.string(e["message"]) ?? "扩展提示")
            case let method? where ["confirm", "select", "input", "editor"].contains(method):
                notice(seq: seq, "扩展请求了确认", detail: "「\(Self.string(e["title"]) ?? method)」需要在终端中作答，这里已安全取消。")
            default: break
            }
        case "extension_error": notice(seq: seq, "扩展出错", detail: Self.string(e["error"]))
        case "session_reset": clearSession()
        case "response":
            if Self.isConfirmedNewSession(e) { clearSession() }
            else if e["command"] as? String == "get_state", ((e["data"] as? [String: Any])?["isStreaming"] as? Bool) == true { running = true }
        default: break
        }
    }

    private mutating func clearSession() {
        items.removeAll(); active = nil; running = false; queued = 0; historyTruncated = false
    }

    private mutating func settle() {
        running = false; active = nil
        for index in items.indices {
            if items[index].kind == .tool, !items[index].finishedTool { change(index) { $0.toolPhase = "interrupted" } }
            else if items[index].streaming { change(index) { $0.streaming = false } }
        }
    }

    private mutating func messageStart(seq: UInt64, _ message: [String: Any]) {
        let key = "m\(seq)"
        switch message["role"] as? String {
        case "user":
            let content = Self.userContent(message["content"])
            append(Item(key: key, kind: .user, text: content.text, imageCount: content.images, timestamp: Self.int64(message["timestamp"])))
        case "assistant": active = (key, [:])
        case "compactionSummary", "branchSummary": notice(seq: seq, "上下文已摘要")
        case "custom":
            if message["display"] as? Bool == true { notice(seq: seq, Self.userContent(message["content"]).text.nonEmpty ?? "扩展消息") }
        default: break
        }
    }

    private mutating func messageUpdate(_ u: [String: Any]) {
        guard let current = active, let index = u["contentIndex"] as? Int else { return }
        let key = current.blocks[index] ?? "\(current.key)#\(index)"
        let delta = u["delta"] as? String ?? ""
        switch u["type"] as? String {
        case "text_start": startBlock(index, key, Item(key: key, kind: .assistant, streaming: true))
        case "text_delta": upsertBlock(index, key, Item(key: key, kind: .assistant, streaming: true)) { Self.append(delta, to: &$0.text) }
        case "text_end":
            let final = u["content"] as? String ?? ""
            upsertBlock(index, key, Item(key: key, kind: .assistant)) { if !final.isEmpty { $0.text = Self.clip(final) }; $0.streaming = false }
        case "thinking_start": startBlock(index, key, Item(key: key, kind: .reasoning, streaming: true))
        case "thinking_delta": upsertBlock(index, key, Item(key: key, kind: .reasoning, streaming: true)) { Self.append(delta, to: &$0.text) }
        case "thinking_end":
            let final = u["content"] as? String ?? ""
            upsertBlock(index, key, Item(key: key, kind: .reasoning)) { if !final.isEmpty { $0.text = Self.clip(final) }; $0.streaming = false }
        case "toolcall_start":
            guard let id = Self.string(u["id"]) else { return }
            let tool = "tool:\(id)"
            startBlock(index, tool, Item(key: tool, kind: .tool, toolName: Self.string(u["toolName"]), toolPhase: "pending", output: ""))
        case "toolcall_delta":
            guard let at = indexOf(key), items[at].kind == .tool, items[at].toolPhase == "pending", !items[at].finishedTool else { return }
            change(at) { tool in var draft = tool.arguments ?? ""; Self.append(delta, to: &draft); tool.arguments = draft }
        case "toolcall_end":
            guard let call = u["toolCall"] as? [String: Any], let id = Self.string(call["id"]) else { return }
            let tool = "tool:\(id)"
            active?.blocks[index] = tool
            upsertTool(tool, name: Self.string(call["name"])) { $0.arguments = Self.json(call["arguments"]) ?? $0.arguments }
        default: break
        }
    }

    private mutating func messageEnd(seq: UInt64, _ message: [String: Any]) {
        switch message["role"] as? String {
        case "user":
            let content = Self.userContent(message["content"]), stamp = Self.int64(message["timestamp"])
            if let at = items.lastIndex(where: { $0.kind == .user }), stamp == nil || items[at].timestamp == stamp {
                change(at) { $0.text = content.text; $0.imageCount = content.images }
            } else { messageStart(seq: seq, message) }
        case "assistant": assistantEnd(seq: seq, message)
        default: break
        }
    }

    /// message_end is authoritative: this message's rows are rebuilt from its final content.
    private mutating func assistantEnd(seq: UInt64, _ message: [String: Any]) {
        if active == nil { active = ("m\(seq)", [:]) }
        let messageKey = active?.key ?? "m\(seq)"
        var keep = Set<String>()
        for (index, element) in (message["content"] as? [Any] ?? []).enumerated() {
            guard let block = element as? [String: Any] else { continue }
            let key = active?.blocks[index] ?? "\(messageKey)#\(index)"
            switch block["type"] as? String {
            case "text":
                guard let text = Self.string(block["text"]), !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { continue }
                keep.insert(key)
                upsertBlock(index, key, Item(key: key, kind: .assistant)) { $0.text = Self.clip(text); $0.streaming = false }
            case "thinking":
                let text = block["thinking"] as? String ?? "", redacted = block["redacted"] as? Bool == true
                guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || redacted else { continue }
                keep.insert(key)
                upsertBlock(index, key, Item(key: key, kind: .reasoning)) { $0.text = Self.clip(text); $0.streaming = false; $0.redacted = redacted }
            case "toolCall":
                guard let id = Self.string(block["id"]) else { continue }
                let tool = "tool:\(id)"
                keep.insert(tool); active?.blocks[index] = tool
                upsertTool(tool, name: Self.string(block["name"])) { $0.arguments = Self.json(block["arguments"]) ?? $0.arguments }
            default: break
            }
        }
        // Streamed blocks the final message does not contain (an empty text block, say) go away.
        items.removeAll { $0.key.hasPrefix(messageKey + "#") && !keep.contains($0.key) }
        active = nil
        switch message["stopReason"] as? String {
        case "error": notice(seq: seq, "模型返回了错误", detail: Self.string(message["errorMessage"]))
        case "aborted": notice(seq: seq, "已停止")
        case "length": notice(seq: seq, "回复达到输出上限被截断")
        default: break
        }
    }

    private mutating func toolStart(_ e: [String: Any]) {
        guard let id = Self.string(e["toolCallId"]) else { return }
        upsertTool("tool:\(id)", name: Self.string(e["toolName"])) { tool in
            if tool.arguments == nil { tool.arguments = Self.json(e["args"]) }
            tool.toolPhase = "running"
        }
    }

    private mutating func toolUpdate(_ e: [String: Any]) {
        guard let id = Self.string(e["toolCallId"]) else { return }
        upsertTool("tool:\(id)", name: Self.string(e["toolName"])) { tool in
            if tool.arguments == nil { tool.arguments = Self.json(e["args"]) }
            if let partial = e["partialResult"] as? [String: Any] { tool.output = Self.clip(Self.resultText(partial)) }
            if !tool.finishedTool { tool.toolPhase = "running" }
        }
    }

    private mutating func toolEnd(_ e: [String: Any]) {
        guard let id = Self.string(e["toolCallId"]) else { return }
        upsertTool("tool:\(id)", name: Self.string(e["toolName"])) { tool in
            if let result = e["result"] as? [String: Any] { tool.output = Self.clip(Self.resultText(result)) }
            tool.toolPhase = e["isError"] as? Bool == true ? "failed" : "succeeded"
        }
    }

    private mutating func compactionEnd(seq: UInt64, _ e: [String: Any]) {
        if let result = e["result"] as? [String: Any] {
            let before = Self.int64(result["tokensBefore"]), after = Self.int64(result["estimatedTokensAfter"])
            notice(seq: seq, "上下文已压缩", detail: before.flatMap { b in after.map { "\(Self.tokens(b)) → \(Self.tokens($0)) tokens" } })
        } else if e["aborted"] as? Bool != true {
            notice(seq: seq, "压缩失败", detail: Self.string(e["errorMessage"]))
        }
    }

    // MARK: Rows

    private func indexOf(_ key: String) -> Int? { items.lastIndex { $0.key == key } }

    private mutating func change(_ index: Int, _ transform: (inout Item) -> Void) {
        transform(&items[index])
        revision &+= 1; items[index].revision = revision
    }

    private mutating func append(_ item: Item) {
        var item = item
        revision &+= 1; item.revision = revision
        items.append(item)
        if items.count > Self.maximumItems { items.removeFirst(items.count - Self.maximumItems); historyTruncated = true }
    }

    /// A new block ends any reasoning still open in this message.
    private mutating func startBlock(_ index: Int, _ key: String, _ item: Item) {
        if let message = active?.key {
            for at in items.indices where items[at].kind == .reasoning && items[at].streaming && items[at].key.hasPrefix(message + "#") {
                change(at) { $0.streaming = false }
            }
        }
        if indexOf(key) == nil { append(item) }
        active?.blocks[index] = key
    }

    private mutating func upsertBlock(_ index: Int, _ key: String, _ seed: Item, _ transform: (inout Item) -> Void) {
        if let at = indexOf(key) { change(at, transform); return }
        var created = seed; transform(&created)
        append(created)
        active?.blocks[index] = key
    }

    private mutating func upsertTool(_ key: String, name: String?, _ transform: (inout Item) -> Void) {
        if let at = indexOf(key), items[at].kind == .tool {
            change(at) { tool in
                if let name { tool.toolName = name }
                transform(&tool)
            }
            return
        }
        var tool = Item(key: key, kind: .tool, toolName: name, toolPhase: "pending", output: "")
        transform(&tool)
        append(tool)
    }

    private mutating func notice(seq: UInt64, _ title: String, detail: String? = nil) {
        let key = seq > 0 ? "n\(seq)" : "n0-\(revision &+ 1)"
        guard indexOf(key) == nil else { return }
        append(Item(key: key, kind: .notice, text: Self.clip(detail.map { "\(title)：\($0)" } ?? title)))
    }

    // MARK: Values

    private static func string(_ value: Any?) -> String? { (value as? String)?.nonEmpty }
    private static func int64(_ value: Any?) -> Int64? { (value as? NSNumber)?.int64Value }

    /// Streaming tokens append in place; a long message is copied only once it reaches the display bound.
    private static func append(_ delta: String, to text: inout String) {
        guard text.utf8.count <= maximumText else { return }
        text.append(delta)
        if text.utf8.count > maximumText { text = clip(text) }
    }

    private static func clip(_ text: String) -> String {
        guard text.utf8.count > maximumText else { return text }
        return String(decoding: text.utf8.prefix(maximumText), as: UTF8.self) + "\n…"
    }

    private static func tokens(_ count: Int64) -> String { count >= 1000 ? "\(count / 1000)k" : "\(count)" }

    private static func json(_ value: Any?) -> String? {
        guard let value, !(value is NSNull), JSONSerialization.isValidJSONObject(value),
              let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) else { return nil }
        return String(decoding: data, as: UTF8.self)
    }

    /// Tool result text: its text blocks, else a structured `output` field.
    private static func resultText(_ result: [String: Any]) -> String {
        let text = (result["content"] as? [[String: Any]] ?? []).filter { $0["type"] as? String == "text" }.compactMap { $0["text"] as? String }.joined(separator: "\n")
        if !text.isEmpty { return text }
        return (result["structuredContent"] as? [String: Any])?["output"] as? String ?? ""
    }

    /// User content is a string or text/image blocks. Pi's own `/skill:` expansion shows as the skill and the request.
    private static func userContent(_ content: Any?) -> (text: String, images: Int) {
        let raw: String, images: Int
        if let text = content as? String { raw = text; images = 0 }
        else if let blocks = content as? [[String: Any]] {
            raw = blocks.filter { $0["type"] as? String == "text" }.compactMap { $0["text"] as? String }.joined(separator: "\n")
            images = blocks.filter { $0["type"] as? String == "image" }.count
        } else { raw = ""; images = 0 }
        return (clip(skillInvocation(raw) ?? raw), images)
    }

    /// Exactly Pi's whole-text form `<skill name="…" location="…">\n(body)\n</skill>(\n\n(request))?`.
    private static func skillInvocation(_ text: String) -> String? {
        let head = "<skill name=\""
        guard text.hasPrefix(head) else { return nil }
        let start = text.index(text.startIndex, offsetBy: head.count)
        guard let headEnd = text.range(of: "\">\n", range: start..<text.endIndex),
              let nameEnd = text.range(of: "\" location=\"", range: start..<headEnd.lowerBound), nameEnd.lowerBound > start else { return nil }
        let name = String(text[start..<nameEnd.lowerBound])
        var search = headEnd.upperBound..<text.endIndex
        while let close = text.range(of: "\n</skill>", range: search) {
            let tail = text[close.upperBound...]
            if tail.isEmpty { return "/skill:\(name)" }
            if tail.hasPrefix("\n\n"), tail.count > 2 {
                let request = tail.dropFirst(2).trimmingCharacters(in: .whitespacesAndNewlines)
                return request.isEmpty ? "/skill:\(name)" : "/skill:\(name)\n\n\(request)"
            }
            search = close.upperBound..<text.endIndex
        }
        return nil
    }
}

private extension String {
    var nonEmpty: String? { isEmpty ? nil : self }
}
