#!/usr/bin/env node

import { startBoxBridge } from './box-side.js'
import { runLaptopBridge } from './laptop-side.js'
import { parseLoopbackEndpoint } from './protocol.js'

const usage =
  'Usage: ocbox-bridge [--protocol-version | listen <127.0.0.1:port> | connect <127.0.0.1:port>]\n'
const [command, endpoint, ...extra] = process.argv.slice(2)

if (command === '--protocol-version' && endpoint === undefined && extra.length === 0) {
  process.stdout.write('1\n')
} else if (
  (command !== 'listen' && command !== 'connect') ||
  endpoint === undefined ||
  extra.length !== 0
) {
  process.stderr.write(usage)
  process.exitCode = 125
} else {
  try {
    const address = parseLoopbackEndpoint(endpoint)
    if (command === 'listen') {
      const bridge = await startBoxBridge({
        input: process.stdin,
        output: process.stdout,
        listen: address,
      })
      await bridge.done
    } else {
      await runLaptopBridge({ input: process.stdin, output: process.stdout, target: address })
    }
  } catch {
    process.stderr.write('Bridge session failed\n')
    process.exitCode = 1
  }
}
