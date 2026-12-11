import { Component, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { send } from './api';
import { ChatApp } from './ChatApp';
import './chat.css';

const report = (message: string) => send({ type: 'diag', message });

// 화면을 못 그려도 빈 화면 대신 원인을 보여 주고 확장 로그에 남긴다.
class Boundary extends Component<{ children: ReactNode }, { error?: Error }> {
  state: { error?: Error } = {};
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error) {
    report(`render error: ${error.stack ?? error.message}`);
  }
  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="crash">
        <strong>AI Chat could not be displayed</strong>
        <pre>{error.stack ?? error.message}</pre>
        <button onClick={() => this.setState({ error: undefined })}>Retry</button>
      </div>
    );
  }
}

window.addEventListener('error', (e) => report(`error: ${e.message} @ ${e.filename}:${e.lineno}`));
window.addEventListener('unhandledrejection', (e) => report(`unhandled rejection: ${String((e as PromiseRejectionEvent).reason)}`));
report(`loaded ${window.innerWidth}x${window.innerHeight}`);

createRoot(document.getElementById('root')!).render(
  <Boundary>
    <ChatApp />
  </Boundary>,
);
