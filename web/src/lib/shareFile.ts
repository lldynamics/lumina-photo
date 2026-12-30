// Match the service worker's handoff budget. Older workers can leave larger cached files.
export const SHARE_FILE_LIMIT = 64 * 1024 ** 2;

export async function boundedShareBlob(response: Response, limit = SHARE_FILE_LIMIT): Promise<Blob> {
  const message = '系统分享最多支持 64 MiB，请改用下载或直接选择文件';
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(message);
  }
  if (!response.body) throw new Error('无法读取分享文件，请改用下载');
  const reader = response.body.getReader();
  let remaining = limit;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) return controller.close();
      remaining -= value.byteLength;
      if (remaining < 0) {
        controller.error(new Error(message));
        await reader.cancel();
      } else controller.enqueue(value);
    },
    cancel: reason => reader.cancel(reason),
  });
  return new Response(stream, { headers: response.headers }).blob();
}
