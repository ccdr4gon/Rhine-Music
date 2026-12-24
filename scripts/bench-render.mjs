// Times the music scenes' renderer against the chain it replaced, on this machine:
//   npm run build && npm run bench:render            opens Safari on macOS, the default browser elsewhere
//   npm run bench:render -- --no-open                only prints the address, to open in any browser
// An empty, temporary data folder and the demonstration's covers: no music, player or setting is read.
import { spawn } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createMusicServer } from './music-server.mjs'

const distDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist')
if (!existsSync(path.join(distDir, 'index.html'))) {
  console.error('没有找到构建结果，请先运行 npm run build。')
  process.exit(1)
}
const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rhine-bench-'))
const { server } = await createMusicServer({ dataDir, distDir, autoScan: false, defaultRoots: [] })
const [app] = server.listeners('request')
server.removeAllListeners('request')
const finish = async (code) => {
  server.close()
  server.closeAllConnections()
  await fs.rm(dataDir, { recursive: true, force: true })
  process.exit(code)
}
server.on('request', (request, response) => {
  if (request.method !== 'POST' || request.url !== '/bench') return app(request, response)
  if (request.headers.origin !== `http://${request.headers.host}`) return response.writeHead(403).end()
  let body = ''
  request.on('data', (chunk) => { if (body.length < 1e6) body += chunk })
  request.on('end', async () => {
    response.writeHead(204).end()
    const { text, failed, ...rest } = JSON.parse(body)
    console.log(`\n${text}\n`)
    if (!failed) {
      const file = path.resolve('bench-render.json')
      await fs.writeFile(file, JSON.stringify({ system: `${os.platform()} ${os.release()} ${os.arch()}`, cpu: os.cpus()[0]?.model, ...rest }, null, 1))
      console.log(`完整数据：${file}`)
    }
    setTimeout(() => finish(failed ? 1 : 0), 300)
  })
})
process.once('SIGINT', () => finish(130))
server.listen(0, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${server.address().port}/?bench`
  console.log(`测量页面：${url}\n大约需要 2 分钟。请保持浏览器窗口在最前面，不要操作。`)
  if (process.argv.includes('--no-open')) return
  const [command, args] = process.platform === 'darwin' ? ['open', ['-a', 'Safari', url]]
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]]
  spawn(command, args, { stdio: 'ignore', detached: true }).unref()
})
