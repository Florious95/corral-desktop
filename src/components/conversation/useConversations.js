import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ConversationController } from '../../core/conversation/controller.js';
import { selectConversations } from '../../core/conversation/select.js';
import { nativeCapabilities } from '../../core/nativeCapabilities.js';
import { safeRandomUUID } from '../../lib/uuid.js';

const deviceOf = (uid) => uid.slice(0, uid.indexOf('::'));
const refOf = (uid) => uid.slice(uid.indexOf('::') + 2);
const clock = {
  now: () => Date.now(),
  setTimeout: (run, delay) => setTimeout(run, delay),
  clearTimeout: (handle) => clearTimeout(handle),
};

/** One controller and the components that render it. */
function open(dm, uid, initialMode) {
  const listeners = new Set();
  const controller = new ConversationController({
    ref: refOf(uid),
    send: (type, payload) => dm.sendConversation(uid, type, payload),
    connection: () => dm.conversationLink(uid),
    native: nativeCapabilities.conversation,
    storage: globalThis.localStorage,
    clock,
    newId: () => safeRandomUUID(),
    requestSlash: () => dm.requestSlashCommands(uid),
    initialMode,
    onChange: () => { for (const listener of listeners) listener(); },
  });
  return {
    controller,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getState: () => controller.getState(),
  };
}

const nothing = { subscribe: () => () => {}, getState: () => null };

/** The conversation's current snapshot, or null for a pane without one. */
export function useConversationState(conversation) {
  const { subscribe, getState } = conversation ?? nothing;
  return useSyncExternalStore(subscribe, getState);
}

/**
 * Keeps one conversation per open pane whose host offers it, at most eight a host.
 * `relisted` changes when a host's catalog is back on a new link, even one equal to the last.
 * @param {{current:Set<string>}} props.startsInGui sessions just created in their conversation; each counts once
 * @returns {{conversations:Map<string,Object>, onFrame:(e:{uid:string,type:string,payload:Object})=>void}}
 */
export function useConversations({ dm, devices, agentByKey, relisted, openKeys, visibleKeys, startsInGui }) {
  const [conversations, setConversations] = useState(() => new Map());
  const current = useRef(conversations);

  // Before the paint: a pane that opens in its conversation never shows its terminal first.
  useLayoutEffect(() => {
    // Without the desktop shell there is no way to read history, so there is nothing to offer.
    if (nativeCapabilities.environment !== 'tauri') return;
    const next = new Map();
    const opened = new Set(openKeys);
    for (const deviceId of new Set(openKeys.map(deviceOf))) {
      const mine = (uid) => deviceOf(uid) === deviceId;
      if (!dm.hasCatalog(deviceId)) {
        // A lost link keeps its conversations: rows and drafts are still there when it is back.
        for (const [uid, conversation] of current.current) {
          if (!mine(uid) || !opened.has(uid)) continue;
          conversation.controller.disconnected();
          next.set(uid, conversation);
        }
        continue;
      }
      const eligible = openKeys.filter((uid) => mine(uid) && agentByKey.get(uid)?.conversation === true
        && dm.conversationLink(uid)?.capabilities.includes('conversation_v1'));
      for (const uid of selectConversations({ visible: visibleKeys, open: openKeys, eligible })) {
        const conversation = current.current.get(uid) ?? open(dm, uid, startsInGui.current.delete(uid) ? 'gui' : 'terminal');
        const agent = agentByKey.get(uid);
        conversation.controller.connected();
        conversation.controller.sessionState({ activity: agent.state, eligible: true, name: agent.title, provider: agent.provider });
        next.set(uid, conversation);
      }
    }
    let changed = next.size !== current.current.size;
    for (const [uid, conversation] of current.current) {
      if (next.has(uid)) continue;
      changed = true;
      conversation.controller.dispose();
    }
    changed ||= [...next.keys()].some((uid) => !current.current.has(uid));
    if (!changed) return;
    current.current = next;
    setConversations(next);
  }, [dm, devices, agentByKey, relisted, openKeys, visibleKeys, startsInGui]);

  useEffect(() => () => {
    for (const { controller } of current.current.values()) controller.dispose();
    current.current = new Map();
  }, []);

  const onFrame = useCallback(({ uid, type, payload }) => current.current.get(uid)?.controller.frame(type, payload), []);
  return { conversations, onFrame };
}
