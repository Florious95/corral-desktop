import CorralContracts
import CorralUI
import Foundation
import XCTest
@testable import CorralApp

/// Hosts that echo only `conversation_v1` (the Android-compatible protocol) stream Pi's own records; the pane projects them.
@MainActor
final class ConversationPlainStreamTests: XCTestCase {
    private let ref = try! SessionReference("sock\u{1F}%9")
    private var sent: [ClientCommand] = []

    private func makeController() -> ConversationSessionController {
        let controller = ConversationSessionController(key: SessionKey(deviceID: DeviceID("dev"), reference: ref), connectionEpoch: ConnectionEpoch(1))
        controller.windowed = false
        controller.send = { [unowned self] command in self.sent.append(command) }
        controller.fetch = { _ in XCTFail("a plain stream never reads windowed history"); throw ConversationHistoryFailure("network") }
        return controller
    }

    private func settle() async { for _ in 0..<5 { try? await Task.sleep(for: .milliseconds(10)) } }

    private func record(_ seq: UInt64, _ object: [String: Any]) -> ConversationEvent {
        ConversationEvent(reference: ref, viewID: nil, sourceEpoch: nil, event: try! JSONSerialization.data(withJSONObject: object), seq: seq)
    }

    private func commands(_ kind: String) -> [(id: String, object: [String: Any])] {
        sent.compactMap {
            guard case let .conversationCommand(_, id, body) = $0, let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
                  object["type"] as? String == kind else { return nil }
            return (id, object)
        }
    }

    private var streamSubscribes: [(stream: String?, afterSeq: UInt64?)] {
        sent.compactMap { if case let .conversationSubscribeControl(_, stream, after) = $0 { (stream, after) } else { nil } }
    }

    private var windowedSubscribes: Int { sent.filter { if case .conversationSubscribe = $0 { true } else { false } }.count }

    /// One Pi turn: the user prompt, streamed reasoning and text, a tool call that runs, then the final message.
    private func turn(from seq: UInt64) -> [(UInt64, [String: Any])] {
        [(seq, ["type": "agent_start"]),
         (seq + 1, ["type": "message_start", "message": ["role": "user", "content": [["type": "text", "text": "列出文件"]], "timestamp": 7]]),
         (seq + 2, ["type": "message_end", "message": ["role": "user", "content": "列出文件", "timestamp": 7]]),
         (seq + 3, ["type": "message_start", "message": ["role": "assistant"]]),
         (seq + 4, ["type": "message_update", "assistantMessageEvent": ["type": "thinking_start", "contentIndex": 0]]),
         (seq + 5, ["type": "message_update", "assistantMessageEvent": ["type": "thinking_delta", "contentIndex": 0, "delta": "先看目录"]]),
         (seq + 6, ["type": "message_update", "assistantMessageEvent": ["type": "text_start", "contentIndex": 1]]),
         (seq + 7, ["type": "message_update", "assistantMessageEvent": ["type": "text_delta", "contentIndex": 1, "delta": "我来"]]),
         (seq + 8, ["type": "message_update", "assistantMessageEvent": ["type": "text_delta", "contentIndex": 1, "delta": "看看。"]]),
         (seq + 9, ["type": "message_update", "assistantMessageEvent": ["type": "toolcall_start", "contentIndex": 2, "id": "t1", "toolName": "bash"]]),
         (seq + 10, ["type": "message_end", "message": ["role": "assistant", "stopReason": "toolUse", "content": [
            ["type": "thinking", "thinking": "先看目录"], ["type": "text", "text": "我来看看。"],
            ["type": "toolCall", "id": "t1", "name": "bash", "arguments": ["command": "ls"]]]]]),
         (seq + 11, ["type": "tool_execution_start", "toolCallId": "t1", "toolName": "bash", "args": ["command": "ls"]]),
         (seq + 12, ["type": "tool_execution_end", "toolCallId": "t1", "toolName": "bash", "isError": false,
                     "result": ["content": [["type": "text", "text": "a.txt\nb.txt"]]]]),
         (seq + 13, ["type": "agent_settled"])]
    }

    func testProjectionBuildsRowsFromPiRecordsAndIgnoresReplayedSeq() {
        var projection = ConversationStreamProjection()
        projection.reset(stream: "s1", truncated: false)
        for (seq, object) in turn(from: 1) { projection.apply(seq: seq, event: object) }
        XCTAssertEqual(projection.rows.map(\.kind), [.user, .reasoning, .assistant, .tool])
        XCTAssertEqual(projection.rows.map(\.text).prefix(3), ["列出文件", "先看目录", "我来看看。"])
        let tool = projection.rows[3]
        XCTAssertEqual(tool.toolName, "bash"); XCTAssertEqual(tool.toolPhase, "succeeded")
        XCTAssertEqual(tool.toolArguments, #"{"command":"ls"}"#); XCTAssertEqual(tool.toolOutput, "a.txt\nb.txt")
        XCTAssertFalse(projection.rows.contains(where: \.streaming)); XCTAssertFalse(projection.running)

        let before = projection.rows
        for (seq, object) in turn(from: 1) { projection.apply(seq: seq, event: object) }
        XCTAssertEqual(projection.rows, before, "a replay that overlaps applied records changes nothing")

        projection.apply(seq: 20, event: ["type": "agent_start"])
        projection.apply(seq: 21, event: ["type": "tool_execution_start", "toolCallId": "t2", "toolName": "read"])
        projection.apply(seq: 22, event: ["type": "queue_update", "steering": ["x"], "followUp": ["y", "z"]])
        XCTAssertTrue(projection.running); XCTAssertEqual(projection.queued, 3)
        projection.apply(seq: 23, event: ["type": "agent_settled"])
        XCTAssertEqual(projection.rows.last?.toolPhase, "interrupted", "a settled agent leaves no tool spinning")

        projection.apply(seq: 24, event: ["type": "response", "command": "new_session", "success": true, "data": ["cancelled": true]])
        XCTAssertFalse(projection.rows.isEmpty, "a cancelled new session keeps the transcript")
        projection.apply(seq: 25, event: ["type": "response", "command": "new_session", "success": true, "data": ["cancelled": false]])
        XCTAssertTrue(projection.rows.isEmpty, "Pi's confirmed new session clears the view")
        XCTAssertEqual(projection.lastSeq, 25)
    }

    func testStreamingTextAndAStoppedReplyStayVisible() {
        var projection = ConversationStreamProjection()
        projection.reset(stream: "s", truncated: true)
        projection.apply(seq: 1, event: ["type": "message_start", "message": ["role": "assistant"]])
        projection.apply(seq: 2, event: ["type": "message_update", "assistantMessageEvent": ["type": "text_delta", "contentIndex": 0, "delta": "部分"]])
        XCTAssertEqual(projection.rows.first?.text, "部分"); XCTAssertEqual(projection.rows.first?.streaming, true)
        projection.apply(seq: 3, event: ["type": "message_end", "message": ["role": "assistant", "stopReason": "aborted", "content": [["type": "text", "text": "部分"]]]])
        XCTAssertEqual(projection.rows.map(\.kind), [.assistant, .notice])
        XCTAssertEqual(projection.rows.last?.text, "已停止")
        XCTAssertTrue(projection.historyTruncated)
        projection.apply(seq: 4, event: ["type": "message_start", "message": ["role": "user", "content":
            "<skill name=\"review\" location=\"/s/SKILL.md\">\nlong body\n</skill>\n\n帮我审查"]])
        XCTAssertEqual(projection.rows.last?.text, "/skill:review\n\n帮我审查", "a skill expansion shows the skill and the request, not its body")
    }

    func testPlainStreamMountsTheGUIAndResumesAfterTheLastAppliedRecord() async throws {
        let controller = makeController()
        controller.start()
        await settle()
        XCTAssertEqual(streamSubscribes.count, 1); XCTAssertNil(streamSubscribes[0].stream)
        XCTAssertEqual(windowedSubscribes, 0, "no windowed subscription on a host that does not offer it")

        controller.handleControlReady(mode: "rpc", running: false, stream: "s1", reset: true)
        XCTAssertFalse(controller.presentsConversation, "Even a ready plain RPC stream defaults to the terminal")
        controller.requestSwitch(to: .gui)
        for (seq, object) in turn(from: 1) { controller.handleEvent(record(seq, object)) }
        controller.publishNow()
        XCTAssertTrue(controller.presentsConversation)
        XCTAssertEqual(controller.paneState().phase, .ready)
        XCTAssertEqual(controller.pane.state.rows.map(\.kind), [.user, .reasoning, .assistant, .tool])
        XCTAssertTrue(controller.pane.composer.state.ready, "a plain stream owns input like a windowed view")
        await settle()
        let state = try XCTUnwrap(commands("get_state").last)
        controller.handleEvent(record(0, ["type": "response", "id": state.id, "command": "get_state", "success": true,
                                          "data": ["sessionId": "pi-1", "sessionName": "公司", "model": ["id": "m", "provider": "p", "name": "Model"], "thinkingLevel": "high"]]))
        XCTAssertEqual(controller.sessionID, "pi-1")
        XCTAssertEqual(controller.paneState().title, "公司")

        controller.restoreDraft(.init(text: "继续", sessionID: "pi-1"))
        controller.publishNow(); controller.submitPrompt()
        await settle()
        let prompt = try XCTUnwrap(commands("prompt").last)
        XCTAssertEqual(prompt.object["message"] as? String, "继续")
        controller.handleEvent(record(15, ["type": "response", "id": prompt.id, "command": "prompt", "success": true]))
        XCTAssertEqual(controller.draft.text, "", "Pi's own response consumes the draft")

        controller.handleClosed(.lost)
        controller.publishNow()
        XCTAssertFalse(controller.pane.composer.state.ready, "input waits for the resumed stream")
        try await Task.sleep(for: .milliseconds(900))
        XCTAssertEqual(streamSubscribes.last?.stream, "s1"); XCTAssertEqual(streamSubscribes.last?.afterSeq, 15)
        controller.handleControlReady(mode: "rpc", running: false, stream: "s1", reset: false)
        controller.handleEvent(record(14, ["type": "agent_settled"]))
        controller.publishNow()
        XCTAssertEqual(controller.pane.state.rows.count, 4, "a resumed stream keeps its rows and skips what it already applied")
        controller.handleControlReady(mode: "rpc", running: false, stream: "s2", reset: true)
        controller.publishNow()
        XCTAssertTrue(controller.pane.state.rows.isEmpty, "a different stream replays from its own start")
        XCTAssertEqual(windowedSubscribes, 0)
        controller.stop()
    }

    func testModeSwitchStaysOnThePlainStream() async throws {
        let controller = makeController()
        controller.start()
        controller.handleControlReady(mode: "rpc", running: false, stream: "s1", reset: true)
        controller.requestSwitch(to: .gui)
        controller.requestSwitch(to: .tui)
        await settle()
        let switchCommand = try XCTUnwrap(commands("switch_mode").last)
        XCTAssertEqual(switchCommand.object["mode"] as? String, "tui")
        controller.handleEvent(record(3, ["type": "response", "id": switchCommand.id, "command": "switch_mode", "success": true]))
        XCTAssertFalse(controller.presentsConversation, "a confirmed TUI shows the terminal")
        XCTAssertNil(controller.modeSwitch)
        controller.handleEvent(record(4, ["type": "worker_mode", "mode": "rpc"]))
        XCTAssertFalse(controller.presentsConversation, "another client's RPC switch must not select our GUI")
        XCTAssertEqual(windowedSubscribes, 0)
        XCTAssertEqual(streamSubscribes.count, 1, "the stream carries on in either mode; nothing re-subscribes")
        controller.stop()
    }

    func testARunningStreamAsksForConsentBeforeItsGUIIsShown() async throws {
        let controller = makeController()
        var consent: [CorralViewportHeaderState.Mode] = []
        controller.onConsentNeeded = { consent.append($0) }
        controller.start()
        controller.handleControlReady(mode: "rpc", running: true, stream: "s1", reset: true)
        controller.requestSwitch(to: .gui)
        XCTAssertEqual(consent, [.gui], "the stream's own run state is enough to ask")
        controller.handleEvent(record(1, ["type": "worker_mode", "mode": "rpc"]))
        XCTAssertFalse(controller.presentsConversation)
        controller.confirmSwitch()
        await settle()
        XCTAssertTrue(controller.presentsConversation)
        XCTAssertTrue(commands("switch_mode").isEmpty)
        XCTAssertEqual(streamSubscribes.count, 1)
        controller.stop()
    }

    func testEveryActionIsOfferedAndAHostRefusalIsShownInThatActionsUI() async throws {
        let controller = makeController()
        controller.start()
        controller.handleControlReady(mode: "rpc", running: false, stream: "s1", reset: true)
        controller.requestSwitch(to: .gui)
        await settle()
        let state = try XCTUnwrap(commands("get_state").last)
        controller.handleEvent(record(0, ["type": "response", "id": state.id, "command": "get_state", "success": true, "data": ["sessionId": "pi-1"]]))
        let menu = try XCTUnwrap(controller.actionMenu())
        XCTAssertEqual(menu.entries.map(\.spec.id), [.history, .newSession, .rename, .fork, .clone, .compact, .usage, .export, .terminal])
        XCTAssertEqual(menu.entries.filter { $0.availability != .enabled }.map(\.spec.id), [], "a ready plain stream enables every action")

        // A host that does not forward a command answers with its own refusal; the action shows it instead of hiding.
        let refusal = "command is not available from the phone"
        XCTAssertTrue(menu.performAction(.usage))
        await settle()
        let usage = try XCTUnwrap(commands("get_session_stats").last)
        controller.handleEvent(record(0, ["type": "response", "id": usage.id, "command": "get_session_stats", "success": false, "error": refusal]))
        guard case .failed = controller.usageDashboard?.state else { return XCTFail("a refused usage read must end in a visible failure") }
        controller.usageDashboard?.handleEscape()

        XCTAssertTrue(controller.performAction(.history))
        await settle()
        let history = try XCTUnwrap(commands("list_sessions").last)
        controller.handleEvent(record(0, ["type": "response", "id": history.id, "command": "list_sessions", "success": false, "error": refusal]))
        XCTAssertEqual(controller.operations.panel?.statusLabel.stringValue, refusal)
        XCTAssertFalse(controller.operations.isBusy)
        controller.stop()
    }
}
