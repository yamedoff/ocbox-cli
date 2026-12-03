import { homedir } from 'node:os'
import { describe, expect, it } from 'vitest'
import { resolveCurrentPlatformPaths, resolvePlatformPaths } from '../../src/platform/index.js'

describe('platform path resolution', () => {
  it('uses native Windows roaming and local roots', () => {
    expect(
      resolvePlatformPaths({
        platform: 'win32',
        homeDirectory: 'C:\\Users\\Ada',
        environment: {
          APPDATA: 'D:\\Roaming',
          LOCALAPPDATA: 'D:\\Local',
        },
        isWsl: false,
      }),
    ).toMatchObject({
      configDirectory: 'D:\\Roaming\\OpenCloudBox',
      stateDirectory: 'D:\\Local\\OpenCloudBox',
      credentialDirectory: 'D:\\Local\\OpenCloudBox\\Credentials',
      hostKind: 'windows',
      fallbacksUsed: [],
    })
  })

  it('documents Windows fallback selection when environment roots are absent', () => {
    const paths = resolvePlatformPaths({
      platform: 'win32',
      homeDirectory: 'C:\\Users\\Ada',
      environment: {},
      isWsl: false,
    })
    expect(paths.configDirectory).toBe('C:\\Users\\Ada\\AppData\\Roaming\\OpenCloudBox')
    expect(paths.fallbacksUsed).toEqual(['APPDATA', 'LOCALAPPDATA'])
  })

  it('uses XDG roots on Linux and documented home fallbacks otherwise', () => {
    const xdg = resolvePlatformPaths({
      platform: 'linux',
      homeDirectory: '/home/ada',
      environment: {
        XDG_CONFIG_HOME: '/srv/config',
        XDG_STATE_HOME: '/srv/state',
        XDG_CACHE_HOME: '/srv/cache',
      },
      isWsl: false,
    })
    expect(xdg).toMatchObject({
      configDirectory: '/srv/config/ocbox',
      stateDirectory: '/srv/state/ocbox',
      cacheDirectory: '/srv/cache/ocbox',
      hostKind: 'linux',
    })

    const fallback = resolvePlatformPaths({
      platform: 'linux',
      homeDirectory: '/home/ada',
      environment: {},
      isWsl: false,
    })
    expect(fallback.stateDirectory).toBe('/home/ada/.local/state/ocbox')
    expect(fallback.fallbacksUsed).toEqual(['XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME'])
  })

  it('distinguishes a WSL Windows mount and disables protected-file credentials there', () => {
    const paths = resolvePlatformPaths({
      platform: 'linux',
      homeDirectory: '/mnt/c/Users/Ada',
      environment: {},
      isWsl: true,
    })
    expect(paths.hostKind).toBe('wsl-windows-mount')
    expect(paths.credentialFallbackSafe).toBe(false)
    expect(paths.credentialDirectory).toBeNull()

    const distroPaths = resolvePlatformPaths({
      platform: 'linux',
      homeDirectory: '/home/ada',
      environment: {},
      isWsl: true,
    })
    expect(distroPaths.hostKind).toBe('wsl')
    expect(distroPaths.credentialFallbackSafe).toBe(true)
  })

  it('uses macOS Application Support and Caches conventions', () => {
    expect(
      resolvePlatformPaths({
        platform: 'darwin',
        homeDirectory: '/Users/ada',
        environment: {},
        isWsl: false,
      }),
    ).toMatchObject({
      configDirectory: '/Users/ada/Library/Application Support/OpenCloudBox',
      stateDirectory: '/Users/ada/Library/Application Support/OpenCloudBox',
      cacheDirectory: '/Users/ada/Library/Caches/OpenCloudBox',
      hostKind: 'macos',
    })
  })
})

describe('current-platform path resolution', () => {
  const win32 = process.platform === 'win32'
  const homeName = win32 ? 'USERPROFILE' : 'HOME'
  // The resolver joins with the host path module, so an isolated home has to be
  // absolute in that platform's own syntax.
  const isolatedHome = win32 ? 'C:\\isolated\\home' : '/isolated/home'

  it('derives the home directory from the supplied environment', () => {
    // Production passes process.env, where these names are exactly what
    // homedir() reads, so an isolated environment must move every path root.
    // Runners set XDG_* (Linux) and APPDATA/LOCALAPPDATA (Windows), which
    // rightly take precedence over the home directory, so drop them here.
    const overrides = new Set([
      'XDG_CONFIG_HOME',
      'XDG_STATE_HOME',
      'XDG_CACHE_HOME',
      'APPDATA',
      'LOCALAPPDATA',
    ])
    const isolated = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !overrides.has(key))),
      [homeName]: isolatedHome,
    }
    const paths = resolveCurrentPlatformPaths(isolated)
    expect(paths.configDirectory.startsWith(isolatedHome)).toBe(true)
    expect(paths.stateDirectory.startsWith(isolatedHome)).toBe(true)
    expect(paths.cacheDirectory.startsWith(isolatedHome)).toBe(true)
    expect(paths.credentialDirectory?.startsWith(isolatedHome)).toBe(true)
  })

  it('matches homedir() when no override is supplied', () => {
    const paths = resolveCurrentPlatformPaths({})
    expect(paths.stateDirectory.startsWith(homedir())).toBe(true)
  })
})
