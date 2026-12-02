import type { PlatformId, ProviderAdapter } from '../types.js';
import { ManualCsvProvider, getPlatformDefaults, type PlatformDefaults } from './manual-csv.js';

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

/** Shared default registry pre-seeded with the built-in manual/CSV adapter. */
export const defaultProviderRegistry = new ProviderRegistry();
defaultProviderRegistry.registerProvider(new ManualCsvProvider());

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
