export const DESKTOP_PROFILE = 'agent-hub-desktop'
export const DESKTOP_RUNTIMES = Object.freeze(['codex', 'antigravity'])
export const isDesktopRuntime = runtime => DESKTOP_RUNTIMES.includes(runtime)

export function deviceRuntime(device) {
  return device?.worker_profile === DESKTOP_PROFILE && isDesktopRuntime(device.runtime) ? device.runtime : 'harness'
}

export function hasDesktopProfile(config, runtime) {
  return isDesktopRuntime(runtime) && config?.worker_profile === DESKTOP_PROFILE && config.runtime === runtime &&
    Array.isArray(config.runtimes) && config.runtimes.length === 1 && config.runtimes[0] === runtime
}
