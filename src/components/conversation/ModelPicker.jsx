import { Popover } from './layers.jsx';
import { thinkingLabel } from './reasons.js';

export default function ModelPicker({ anchor, state, controller, onClose }) {
  const { models, session, inputReady, sending, stopping } = state;
  const { items, levels, loading, levelsLoading, pending, status } = models;
  const canSet = inputReady && !sending && !stopping;
  const providers = [...new Set(items.map((m) => m.provider))];
  return (
    <Popover anchor={anchor} align="start" label="模型与思考" className="cv-models" onClose={onClose}>
      <div className="cv-models-head">
        <span>模型与思考</span>
        <button type="button" className="cv-text-btn" disabled={loading || levelsLoading || pending !== null} onClick={() => controller.openModels()}>刷新</button>
      </div>
      <div className="cv-models-list">
        {loading && <div className="cv-models-note">正在读取可用模型…</div>}
        {providers.map((provider) => (
          <div key={provider} role="group" aria-label={provider}>
            <div className="cv-menu-title">{provider}</div>
            <div className="cv-models-grid">
              {items.filter((m) => m.provider === provider).map((m) => {
                const current = session.modelProvider === provider && session.modelId === m.id;
                const waiting = pending?.modelId === m.id && pending.provider === provider;
                return (
                  <button
                    key={m.id}
                    type="button"
                    className={`cv-choice${waiting ? ' is-pending' : ''}`}
                    title={m.id}
                    aria-pressed={current}
                    disabled={!canSet && !current}
                    onClick={() => controller.chooseModel(provider, m.id)}
                  >
                    <span className="cv-ellipsis">{m.name}</span>
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>
      <div role="group" aria-label="思考强度">
        <div className="cv-menu-title">思考强度</div>
        {levels.length > 1 && (
          <div className="cv-levels">
            {levels.map((level) => (
              <button
                key={level}
                type="button"
                className={`cv-choice${pending?.level === level ? ' is-pending' : ''}`}
                aria-pressed={session.thinking === level}
                disabled={!canSet && session.thinking !== level}
                onClick={() => controller.chooseThinking(level)}
              >
                {thinkingLabel(level)}
              </button>
            ))}
          </div>
        )}
        {levels.length <= 1 && !levelsLoading && !status && <div className="cv-models-note">当前模型不支持调节思考强度</div>}
      </div>
      {status && <div className="cv-models-note" role="status">{status}</div>}
    </Popover>
  );
}
