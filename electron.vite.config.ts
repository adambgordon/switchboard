import { resolve } from 'node:path'
import { execSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import type { Plugin, Rollup } from 'vite'
import { stableNodePath } from './src/main/install-core'

type OutputChunk = Rollup.OutputChunk

const root = import.meta.dirname

/** Name of the fingerprint file written next to the main bundle (read by src/main/ipc.ts). */
const PARSER_FINGERPRINT_FILE = 'session-parser.fingerprint'

/**
 * Write a fingerprint of the session-parsing code: a hash of the bundled worker and every chunk it
 * imports, i.e. exactly the code that produces cached sidebar metadata. The metadata cache is keyed
 * on it, so a build whose parsers changed re-parses, and a build that changed anything else keeps the
 * cache — with no version number for anyone to remember to bump.
 */
function sessionParserFingerprint(): Plugin {
  return {
    name: 'session-parser-fingerprint',
    generateBundle(_options, bundle) {
      const chunks = Object.values(bundle).filter((o): o is OutputChunk => o.type === 'chunk')
      const byFile = new Map(chunks.map((c) => [c.fileName, c]))
      const entry = chunks.find((c) => c.facadeModuleId?.endsWith('/src/main/sessions/sessionWorker.ts'))
      if (!entry) return this.error('session worker chunk not found in the main bundle')
      const hash = createHash('sha256')
      const seen = new Set<string>()
      const visit = (chunk: OutputChunk): void => {
        if (seen.has(chunk.fileName)) return
        seen.add(chunk.fileName)
        hash.update(chunk.code)
        for (const dep of chunk.imports) {
          const next = byFile.get(dep)
          if (next) visit(next)
        }
      }
      visit(entry)
      this.emitFile({ type: 'asset', fileName: PARSER_FINGERPRINT_FILE, source: hash.digest('hex').slice(0, 32) })
    }
  }
}

// The commit this build was packaged from — baked into the main bundle so the updater can compare it
// with `main`'s tip (src/main/updater.ts). Computed at build time; 'dev' when not
// a git checkout. Runs for `npm run dev` too (yields the working-tree HEAD, but the in-app update is
// gated to the packaged app regardless).
function buildSha(): string {
  try {
    return execSync('git rev-parse HEAD', { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || 'dev'
  } catch {
    return 'dev'
  }
}

/**
 * Write build-info.json, the build's identity on disk. electron-builder copies it to
 * Contents/Resources/, where the installer and a launching copy read the commit, version and clone of a
 * bundle they aren't running (src/main/install-core.ts). It also records the node running this build,
 * which the app's background builds run setup with: a login shell that isn't interactive may not set
 * up the version manager that put this node on PATH. A Homebrew node is recorded by its opt link, which
 * outlives the formula's next upgrade (stableNodePath).
 */
function buildInfoFile(): Plugin {
  return {
    name: 'build-info',
    generateBundle() {
      const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as {
        version: string
        build: { appId: string; productName: string }
      }
      const info = {
        schema: 1,
        sha: buildSha(),
        version: pkg.version,
        appId: pkg.build.appId,
        productName: pkg.build.productName,
        cloneRoot: root,
        nodePath: stableNodePath(process.execPath, (p) => {
          try {
            return realpathSync(p)
          } catch {
            return null
          }
        })
      }
      this.emitFile({ type: 'asset', fileName: 'build-info.json', source: JSON.stringify(info, null, 2) + '\n' })
    }
  }
}

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin(), sessionParserFingerprint(), buildInfoFile()],
    define: { __GIT_SHA__: JSON.stringify(buildSha()) },
    build: {
      rollupOptions: {
        // index.js is the launch-health entry, which loads app.js. Both sit in out/main/, where the app
        // resolves its preload, renderer and parser fingerprint relative to itself.
        input: {
          index: resolve(root, 'src/main/launchHealth.ts'),
          app: resolve(root, 'src/main/index.ts'),
          installer: resolve(root, 'src/main/installer.ts')
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: { index: resolve(root, 'src/preload/index.ts') }
      }
    }
  },
  renderer: {
    root: resolve(root, 'src/renderer'),
    resolve: {
      alias: {
        '@renderer': resolve(root, 'src/renderer'),
        '@shared': resolve(root, 'src/shared')
      }
    },
    build: {
      rollupOptions: {
        input: { index: resolve(root, 'src/renderer/index.html') }
      }
    },
    plugins: [react()]
  }
})
