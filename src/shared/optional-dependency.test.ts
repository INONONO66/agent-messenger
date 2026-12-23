import { afterAll, beforeAll, expect, it } from 'bun:test'
import { cp, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import pkg from '../../package.json' with { type: 'json' }

const root = join(import.meta.dir, '..', '..')
const optional = new Set(Object.keys(pkg.peerDependencies))
let install: string

// A consumer's install: these sources beside every package except the optional peers.
beforeAll(async () => {
  install = await realpath(await mkdtemp(join(tmpdir(), 'agent-messenger-install-')))
  await cp(join(root, 'src'), join(install, 'src'), { recursive: true })
  for (const file of ['package.json', 'tsconfig.json']) await cp(join(root, file), join(install, file))
  const modules = join(root, 'node_modules')
  await mkdir(join(install, 'node_modules'))
  for (const entry of await readdir(modules)) {
    const names = entry.startsWith('@')
      ? (await readdir(join(modules, entry))).map((name) => `${entry}/${name}`)
      : [entry]
    if (entry.startsWith('@')) await mkdir(join(install, 'node_modules', entry))
    for (const name of names) {
      if (!optional.has(name)) await symlink(join(modules, name), join(install, 'node_modules', name))
    }
  }
})

afterAll(() => rm(install, { recursive: true, force: true }))

async function runInstalled(script: string): Promise<unknown> {
  await writeFile(join(install, 'script.ts'), script)
  const child = Bun.spawn([process.execPath, '--no-install', 'script.ts'], {
    cwd: install,
    env: { ...process.env, AGENT_MESSENGER_CONFIG_DIR: join(install, 'config') },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (code !== 0) throw new Error(err)
  return JSON.parse(out)
}

it('imports every platform without the optional packages', async () => {
  const platforms = Object.keys(pkg.exports)
    .filter((path) => path !== '.' && path !== './package.json')
    .map((path) => path.slice(2))
  const script = `
    const loaded = []
    for (const name of ${JSON.stringify(platforms)}) {
      await import('./src/platforms/' + name + '/index.ts')
      loaded.push(name)
    }
    console.log(JSON.stringify(loaded))
  `

  expect(await runInstalled(script)).toEqual(platforms)
})

it('names the missing packages when a feature that needs them is used', async () => {
  const script = `
    import { DiscordBotClient, DiscordBotListener, joinVoice } from './src/platforms/discordbot/index.ts'
    import { LineClient } from './src/platforms/line/index.ts'
    import { WebexListener } from './src/platforms/webex/index.ts'
    import { WebexEncryptionService } from './src/platforms/webex/encryption.ts'
    import { KmsKeyProvider } from './src/platforms/webex/kms-key-provider.ts'
    import { WhatsAppClient } from './src/platforms/whatsapp/index.ts'

    globalThis.fetch = Object.assign(() => { throw new Error('network reached') }, { preconnect() {} })
    const listener = Object.assign(new DiscordBotListener(new DiscordBotClient()), { botUserId: () => 'bot' })
    const attempts = {
      voice: () => joinVoice('guild', 'channel', { listener, speakerId: 'speaker' }),
      line: () => new LineClient().login({ account_id: 'u1', auth_token: 'token', device: 'DESKTOPMAC' }),
      whatsapp: async () => (await new WhatsAppClient().login({ authDir: './auth' })).connect(),
      webexListener: () => new WebexListener({ getToken: () => 'token' }).start(),
      webexKeys: () => new KmsKeyProvider({ token: 'token' }).fetchKey('kms://key'),
      webexText: () => new WebexEncryptionService(new Map([['kms://key', '{"jwk":{}}']])).decryptText('kms://key', 'x'),
    }
    const result = {}
    for (const [name, attempt] of Object.entries(attempts)) {
      const error = await attempt().then(() => null, (error) => error)
      const missing = name === 'voice' ? error?.cause : error
      result[name] = { code: error?.code, missing: missing?.code, packages: missing?.packages }
    }
    console.log(JSON.stringify(result))
    process.exit(0)
  `
  const webex = {
    code: 'missing_dependency',
    missing: 'missing_dependency',
    packages: ['webex-message-handler', 'node-jose'],
  }

  expect(await runInstalled(script)).toEqual({
    voice: {
      code: 'voice_dependency_missing',
      missing: 'missing_dependency',
      packages: ['@discordjs/voice', 'prism-media', 'opusscript'],
    },
    line: {
      code: 'missing_dependency',
      missing: 'missing_dependency',
      packages: ['thrift', 'node-int64', 'node-bignumber', 'crypto-js', 'curve25519-js', 'tweetnacl'],
    },
    whatsapp: {
      code: 'missing_dependency',
      missing: 'missing_dependency',
      packages: ['@whiskeysockets/baileys', 'pino'],
    },
    webexListener: webex,
    webexKeys: webex,
    webexText: webex,
  })
})
