// V2 引擎的文件写入（POST /api/experimental/fs/write，路径相对 location，父目录自动创建）：
// task 工具用它把子代理定义（.opencode/agent/*.md）写进项目目录。
import { parseLocalServiceUrl, serviceHttpUrl } from './url-policy';
import { serviceRequest, type HttpOptions } from './http';

export async function fsWrite(
  options: HttpOptions & {
    directory: string;
    /** 相对 location 的路径（如 .opencode/agent/browser-sub.md）；父目录缺失会自动创建。 */
    path: string;
    data: string;
    signal?: AbortSignal;
  },
): Promise<void> {
  const base = parseLocalServiceUrl(options.baseUrl);
  const url = serviceHttpUrl(base, 'api/experimental/fs/write');
  url.searchParams.set('path', options.path);
  const body = new TextEncoder().encode(options.data);
  const response = await serviceRequest(options, url, {
    method: 'POST',
    headers: {
      'content-type': 'application/octet-stream',
      // 目录走请求头（location 解析的正式通道），与探针等调用一致。
      ...(options.directory ? { 'x-opencode-directory': encodeURIComponent(options.directory) } : {}),
    },
    body,
    signal: options.signal,
  });
  if (!response.ok && response.status !== 204) throw new Error(`fs.write answered ${response.status}`);
}
