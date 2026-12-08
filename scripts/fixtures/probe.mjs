// Loaded into the real DSH by smoke-dsh.mjs: calls DSH's own session methods for the test, like its web page does.
import { once } from 'node:events'
import { createServer } from 'node:http'

export const name = 'code-checker-smoke-probe'
export const inject = ['typertGateway', 'connection']

export async function apply(ctx, config) {
  const peer = ctx.connection.createPeer({ principal: { kind: 'owner' } })
  ctx.effect(() => () => peer.dispose())
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${config.token}`) return response.writeHead(401).end()
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    try {
      const result = await ctx.typertGateway.invoke({ ...JSON.parse(Buffer.concat(chunks).toString()), peer, signal: AbortSignal.timeout(30_000) })
      response.end(JSON.stringify(result ?? null))
    } catch (error) {
      response.writeHead(500).end(String(error))
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  console.log(`Smoke probe: http://127.0.0.1:${server.address().port}`)
  ctx.effect(() => () => new Promise(resolve => server.close(resolve)))
}
