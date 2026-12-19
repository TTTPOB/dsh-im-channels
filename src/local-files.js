// Cordis HTTP 1.6.x passes lowercase 'get' to its case-sensitive file: handler.
// Keep the normal fetch path, including cancellation, size limits and MIME detection.
export function enableLocalUploads(ctx) {
  ctx.on('http/fetch', (url, init, _config, next) => {
    if (url.protocol === 'file:' && init.method === 'get') init.method = 'GET'
    return next()
  }, { prepend: true })
}
