import type { PlatformId, ProviderAdapter } from '../types.js';
import { EXTENSIBLE_PLATFORM_IDS, createExtensibleProvider } from './extensible.js';
import { InstagramProvider } from './instagram.js';
import { getPlatformDefaults, type PlatformDefaults } from './manual-csv.js';
import { ThreadsProvider } from './threads.js';
import { XProvider } from './x.js';
import { YouTubeProvider } from './youtube.js';

export { getPlatformDefaults, type PlatformDefaults };

/** Registry mapping platform identifiers to `ProviderAdapter` implementations. */
export class ProviderRegistry {
  private readonly providers = new Map<string, ProviderAdapter>();

  /** Register or replace a `ProviderAdapter` keyed by `adapter.id`. */
  registerProvider(adapter: ProviderAdapter): void {
    this.providers.set(adapter.id, adapter);
  }

  /** Retrieve a registered `ProviderAdapter` by platform ID, if present. */
  getProvider(id: PlatformId | string): ProviderAdapter | undefined {
    return this.providers.get(id);
  }

  /** List all currently registered `ProviderAdapter` instances. */
  listProviders(): ProviderAdapter[] {
    return Array.from(this.providers.values());
  }

  /** Return true when a provider is registered for `id`. */
  hasProvider(id: PlatformId | string): boolean {
    return this.providers.has(id);
  }
}

/** Create a `ProviderRegistry` pre-seeded with built-in Tier-1 and extensible providers. */
export function createDefaultRegistry(): ProviderRegistry {
  const registry = new ProviderRegistry();
  registry.registerProvider(new YouTubeProvider());
  registry.registerProvider(new InstagramProvider());
  registry.registerProvider(new XProvider());
  registry.registerProvider(new ThreadsProvider());
  for (const id of EXTENSIBLE_PLATFORM_IDS) {
    registry.registerProvider(createExtensibleProvider(id));
  }
  return registry;
}

/** Shared default registry pre-seeded with the built-in manual/CSV and Tier-1 providers. */
export const defaultProviderRegistry = createDefaultRegistry();

/** Register a provider adapter in the shared default registry. */
export function registerProvider(adapter: ProviderAdapter): void {
  defaultProviderRegistry.registerProvider(adapter);
}

/** Look up a provider adapter in the shared default registry. */
export function getProvider(id: PlatformId | string): ProviderAdapter | undefined {
  return defaultProviderRegistry.getProvider(id);
}

/** List all provider adapters in the shared default registry. */
export function listProviders(): ProviderAdapter[] {
  return defaultProviderRegistry.listProviders();
}
