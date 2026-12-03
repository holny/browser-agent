// 外部 V1 引擎的保活心跳：以 heartbeatTimeout 启动的 serve 进程，300 秒内没有任何 /heartbeat 就自我退出。
// 扩展作为常驻前端，对每个配置的 V1 服务每 30 秒发一次心跳（MV3 worker 的计时器本身也借此保活）。
// 该机制不是每个 V1 后端都有：没有 /heartbeat 的服务，请求 404/405，忽略即可。
import { resolveAgentPassword, agentKeysStorage, agentsStorage } from '@src/store/settings';
import { postHeartbeat } from '@src/opencode-v1';

const BEAT_INTERVAL_MS = 30_000;
const timers = new Map<string, ReturnType<typeof setInterval>>();

let revision = 0;

async function sync(): Promise<void> {
  const current = ++revision;
  const [agents, keys] = await Promise.all([agentsStorage.get(), agentKeysStorage.get()]);
  if (current !== revision) return;
  for (const timer of timers.values()) clearInterval(timer);
  timers.clear();
  for (const agent of agents.filter(a => a.kind === 'opencode-v1' && a.url)) {
    const beat = () => {
      void postHeartbeat({
        baseUrl: agent.url,
        username: agent.username,
        password: resolveAgentPassword(keys, agent),
        signal: AbortSignal.timeout(5000),
      }).catch(() => undefined);
    };
    beat();
    timers.set(agent.id, setInterval(beat, BEAT_INTERVAL_MS));
  }
}

/** Starts following the agent list: every V1 service gets a heartbeat for as long as it stays configured. */
export function startV1Heartbeats(): void {
  const refresh = () => void sync().catch(() => undefined);
  refresh();
  agentsStorage.subscribe(refresh);
  agentKeysStorage.subscribe(refresh);
}
