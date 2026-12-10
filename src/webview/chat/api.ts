// 채팅 웹뷰의 VS Code API. acquireVsCodeApi는 한 번만 부를 수 있어 여기서만 얻는다.

import type { ChatToExtension } from '../../shared/chat';

declare function acquireVsCodeApi(): { postMessage(msg: unknown): void; getState(): unknown; setState(state: unknown): void };

export const api = acquireVsCodeApi();
export const send = (msg: ChatToExtension) => api.postMessage(msg);
