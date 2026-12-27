import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { isTauriEnvironment } from "@/utils/browserMock";

const DEVICE_ID_KEY = "myagents_device_id";

let cachedDeviceId: string | null = null;
let deviceIdAuthoritative = false;
let deviceIdLoadPromise: Promise<void> | null = null;

let cachedAppVersion: string | null = null;
let appVersionLoadPromise: Promise<string> | null = null;

let cachedPlatform: string | null = null;
let platformAuthoritative = false;
let platformLoadPromise: Promise<void> | null = null;

let cachedOsVersion: string | null = null;
let osVersionAuthoritative = false;

let cachedDeviceName: string | null = null;
let identityLoadPromise: Promise<void> | null = null;

export interface DeviceIdentity {
  deviceId: string;
  deviceName?: string | null;
  platform: string;
  osVersion?: string | null;
  appVersion: string;
}

export async function preloadDeviceId(): Promise<void> {
  if (deviceIdAuthoritative) return;
  if (!deviceIdLoadPromise) {
    deviceIdLoadPromise = (async () => {
      const { value, authoritative } = await loadDeviceIdAsync();
      if (authoritative) {
        cachedDeviceId = value;
        deviceIdAuthoritative = true;
      }
    })().finally(() => {
      deviceIdLoadPromise = null;
    });
  }
  await deviceIdLoadPromise;
}

export function getDeviceId(): string {
  if (deviceIdAuthoritative && cachedDeviceId) {
    return cachedDeviceId;
  }
  return getDeviceIdFromLocalStorage();
}

export async function preloadPlatform(): Promise<void> {
  if (platformAuthoritative) return;
  if (!platformLoadPromise) {
    platformLoadPromise = (async () => {
      const { value, authoritative } = await detectPlatformAsync();
      if (authoritative) {
        cachedPlatform = value;
        platformAuthoritative = true;
      }
    })().finally(() => {
      platformLoadPromise = null;
    });
  }
  await platformLoadPromise;
}

export function getPlatform(): string {
  if (platformAuthoritative && cachedPlatform) {
    return cachedPlatform;
  }
  return detectPlatformFallback();
}

export async function getAppVersion(): Promise<string> {
  if (cachedAppVersion) {
    return cachedAppVersion;
  }
  if (!appVersionLoadPromise) {
    appVersionLoadPromise = (async () => {
      try {
        cachedAppVersion = isTauriEnvironment() ? await getVersion() : "dev";
      } catch {
        cachedAppVersion = "unknown";
      }
      return cachedAppVersion;
    })().finally(() => {
      appVersionLoadPromise = null;
    });
  }
  return appVersionLoadPromise;
}

export function getAppVersionSync(): string {
  return cachedAppVersion || "unknown";
}

export async function preloadAppVersion(): Promise<void> {
  await getAppVersion();
}

export async function preloadDeviceIdentity(): Promise<void> {
  if (
    deviceIdAuthoritative &&
    platformAuthoritative &&
    osVersionAuthoritative &&
    cachedAppVersion
  ) {
    return;
  }
  if (!identityLoadPromise) {
    identityLoadPromise = (async () => {
      if (isTauriEnvironment()) {
        try {
          const identity = await invoke<DeviceIdentity>("cmd_get_device_identity");
          if (identity.deviceId) {
            cachedDeviceId = identity.deviceId;
            deviceIdAuthoritative = true;
          }
          cachedDeviceName = identity.deviceName ?? null;
          if (identity.platform) {
            cachedPlatform = identity.platform;
            platformAuthoritative = true;
          }
          cachedOsVersion = identity.osVersion ?? null;
          osVersionAuthoritative = true;
          if (identity.appVersion) {
            cachedAppVersion = identity.appVersion;
          }
          return;
        } catch (error) {
          console.warn(
            "[DeviceIdentity] Failed to load full device identity from Rust:",
            error,
          );
        }
      }
      await Promise.all([
        preloadDeviceId(),
        preloadAppVersion(),
        preloadPlatform(),
        preloadOsVersion(),
      ]);
    })().finally(() => {
      identityLoadPromise = null;
    });
  }
  await identityLoadPromise;
}

export async function getDeviceIdentity(): Promise<DeviceIdentity> {
  await preloadDeviceIdentity();
  return {
    deviceId: getDeviceId(),
    deviceName: cachedDeviceName,
    platform: getPlatform(),
    osVersion: getOsVersionSync(),
    appVersion: getAppVersionSync(),
  };
}

async function loadDeviceIdAsync(): Promise<{ value: string; authoritative: boolean }> {
  try {
    if (isTauriEnvironment()) {
      const value = await invoke<string>("cmd_get_device_id");
      if (value) {
        return { value, authoritative: true };
      }
      return { value: getDeviceIdFromLocalStorage(), authoritative: false };
    }
    return { value: getDeviceIdFromLocalStorage(), authoritative: true };
  } catch (error) {
    console.warn("[DeviceIdentity] Failed to load device_id from Rust:", error);
    return { value: getDeviceIdFromLocalStorage(), authoritative: false };
  }
}

function getDeviceIdFromLocalStorage(): string {
  try {
    let id = localStorage.getItem(DEVICE_ID_KEY);
    if (!id) {
      id = crypto.randomUUID();
      localStorage.setItem(DEVICE_ID_KEY, id);
    }
    return id;
  } catch {
    return `temp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }
}

async function detectPlatformAsync(): Promise<{ value: string; authoritative: boolean }> {
  try {
    if (isTauriEnvironment()) {
      const value = await invoke<string>("cmd_get_platform");
      if (value) {
        return { value, authoritative: true };
      }
      return { value: detectPlatformFallback(), authoritative: false };
    }
    return { value: detectPlatformFallback(), authoritative: true };
  } catch {
    return { value: detectPlatformFallback(), authoritative: false };
  }
}

function detectPlatformFallback(): string {
  try {
    const navPlatform = navigator.platform.toLowerCase();
    if (navPlatform.includes("mac") || navPlatform.includes("darwin"))
      return "darwin-x86_64";
    if (navPlatform.includes("win")) return "windows-x86_64";
    if (navPlatform.includes("linux")) return "linux-x86_64";
    return "unknown";
  } catch {
    return "unknown";
  }
}

async function preloadOsVersion(): Promise<void> {
  if (osVersionAuthoritative) return;
  if (!isTauriEnvironment()) {
    cachedOsVersion = detectOsVersionFallback();
    osVersionAuthoritative = true;
  }
}

function getOsVersionSync(): string | null {
  if (osVersionAuthoritative) {
    return cachedOsVersion;
  }
  return detectOsVersionFallback();
}

function detectOsVersionFallback(): string | null {
  try {
    const userAgent = navigator.userAgent.trim();
    if (!userAgent) return null;
    const mac = userAgent.match(/Mac OS X ([0-9_]+)/);
    if (mac?.[1]) return `macOS ${mac[1].replace(/_/g, ".")}`;
    const windows = userAgent.match(/Windows NT ([0-9.]+)/);
    if (windows?.[1]) return `Windows NT ${windows[1]}`;
    const android = userAgent.match(/Android ([0-9.]+)/);
    if (android?.[1]) return `Android ${android[1]}`;
    return null;
  } catch {
    return null;
  }
}
