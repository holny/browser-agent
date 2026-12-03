import { createRoot } from 'react-dom/client';
import '@src/ui/index.css';
import { watchSystemTheme } from '@src/ui/theme';
import { installTestHook } from '@src/side-panel/test-hook';

// 测试钩子诊断：收集渲染/异步错误，check 的 read 可以带回定位页面崩溃。
window.addEventListener('error', e => {
  (window as unknown as Record<string, string>).__nbLastErr = String((e as ErrorEvent).error ?? e.message).slice(0, 400);
  (window as unknown as Record<string, string>).__nbLastStack = String(((e as ErrorEvent).error as { stack?: string } | undefined)?.stack ?? '').slice(0, 800);
});
window.addEventListener('unhandledrejection', e => {
  (window as unknown as Record<string, string>).__nbLastErr = `unhandled: ${String((e as PromiseRejectionEvent).reason).slice(0, 400)}`;
  (window as unknown as Record<string, string>).__nbLastStack = String((e as PromiseRejectionEvent).reason?.stack ?? '').slice(0, 800);
});
import { App } from './App';

const container = document.querySelector('#app-container');
if (!container) throw new Error('Cannot find #app-container');
watchSystemTheme();
installTestHook(0, 'options');
createRoot(container).render(<App />);
