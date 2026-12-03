// Welcome 与 设置-智能体 共用的平台相关默认值：建议目录与服务地址都按「用户机器」的系统和端口约定给出
// （外部引擎服务就装在本机）。只描述建议，不做存在性检查——目录校验由服务负责。

/** 是否 Windows（userAgentData.platform 优先，userAgent 兜底）。 */
export function platformIsWindows(): boolean {
  const hint = (navigator as { userAgentData?: { platform?: string } }).userAgentData?.platform ?? navigator.userAgent;
  return /Win/i.test(hint);
}

/** 是否 macOS（同上的两级判断）。 */
export function platformIsMac(): boolean {
  const hint = (navigator as { userAgentData?: { platform?: string } }).userAgentData?.platform ?? navigator.userAgent;
  return /Mac/i.test(hint);
}

/** 项目目录的平台建议示例：品牌命名的工作目录（Windows 数据盘、macOS 用户目录、Linux 临时目录）。 */
export function suggestedDirectory(): string {
  const dir = '.agent-on-browser';
  if (platformIsWindows()) return `D:\\${dir}\\workspace`;
  if (platformIsMac()) return `/Users/<username>/${dir}/workspace`;
  return `/tmp/${dir}/workspace`;
}

/** 外部引擎服务的默认地址：Windows 与 macOS/Linux 的端口约定不同。 */
export function defaultServiceUrl(): string {
  return platformIsWindows() ? 'http://127.0.0.1:45281' : 'http://127.0.0.1:4096';
}
