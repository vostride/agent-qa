import { expectTypeOf, test } from 'vitest'
import type {
  BrowserConfig as FileBrowserConfig,
  DeviceConfig as FileDeviceConfig,
  PlatformBase,
  TimeoutConfig as FileTimeoutConfig,
} from '@vostride/agent-qa-schema'
import type { BrowserConfig, DeviceConfig, PlatformConfig, TimeoutConfig } from '../platform.js'
import type {
  RemoteBrowserConfig,
  RemoteDeviceConfig,
  RemotePluginBrowserConfig,
  RemotePluginDeviceConfig,
} from '../remote.js'

test("the runtime timeout config is the schema's", () => {
  expectTypeOf<TimeoutConfig>().toEqualTypeOf<FileTimeoutConfig>()
})

test("the platform config's base fields are the schema's platform base", () => {
  expectTypeOf<Pick<PlatformConfig, keyof PlatformBase>>().toEqualTypeOf<PlatformBase>()
})

test("the runtime browser config is the schema's plus a resolved remote", () => {
  expectTypeOf<Omit<BrowserConfig, 'remote'>>().toEqualTypeOf<FileBrowserConfig>()
  expectTypeOf<BrowserConfig['remote']>().toEqualTypeOf<
    RemoteBrowserConfig | RemotePluginBrowserConfig | undefined
  >()
})

test("the runtime device config is the schema's with a resolved remote and here", () => {
  expectTypeOf<Omit<DeviceConfig, 'remote' | 'here'>>().toEqualTypeOf<
    Omit<FileDeviceConfig, 'remote'>
  >()
  expectTypeOf<DeviceConfig['remote']>().toEqualTypeOf<
    RemoteDeviceConfig | RemotePluginDeviceConfig | undefined
  >()
  expectTypeOf<string>().not.toExtend<DeviceConfig['remote']>()
  expectTypeOf<DeviceConfig['here']>().toEqualTypeOf<
    { udid?: string; avd?: string; name?: string; os?: string } | undefined
  >()
})

test('the platform config carries the runtime browser and device and the schema timeouts', () => {
  expectTypeOf<PlatformConfig['browser']>().toEqualTypeOf<BrowserConfig | undefined>()
  expectTypeOf<PlatformConfig['device']>().toEqualTypeOf<DeviceConfig | undefined>()
  expectTypeOf<PlatformConfig['timeouts']>().toEqualTypeOf<FileTimeoutConfig | undefined>()
})
